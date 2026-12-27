'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {createRuntime}=require('../support/game-runtime.cjs');

test('camera retracts before a thin wall immediately and returns smoothly to open space',()=>{
  const runtime=createRuntime({gameplay:true,seed:905});
  const result=runtime.json(`(()=>{
    gameSettings.cameraMotion=0;camYaw=targetYaw=camPitch=targetPitch=0;
    camZoom=1;heldDist=5.6;
    const wall=__addBox({center:[0,2,0.65],size:[5,4,0.05]});
    updateCam(1/144);const blocked=camera.position.z;
    removeOccluder(wall);removePhysicsBox(boxes[0]);
    updateCam(1/144);const returning=camera.position.z;
    for(let i=0;i<120;i++)updateCam(1/120);
    return {blocked,returning,clear:camera.position.z};
  })()`);
  assert.ok(result.blocked<0.625,`camera went through the wall: ${result.blocked}`);
  assert.ok(result.returning>result.blocked&&result.returning<1);
  assert.ok(result.clear>5);
});

test('walkable surface probes reject steep faces but accept moderate slopes',()=>{
  const runtime=createRuntime({seed:906});
  const result=runtime.json(`(()=>{
    const slope=__addBox({center:[0,2,0],size:[4,0.1,4]});
    slope.rotation.x=Math.PI/3;slope.updateMatrixWorld(true);
    const steep=groundBelow(0,0,4);
    slope.rotation.x=Math.PI/6;slope.updateMatrixWorld(true);
    return {steep,walkable:groundBelow(0,0,4)};
  })()`);
  assert.equal(result.steep,0);
  assert.ok(result.walkable>2&&result.walkable<2.1);
});

test('enabling audio leaves gameplay randomness unchanged and reuses noise buffers',()=>{
  function run(enabled){
    const runtime=createRuntime({gameplay:true,seed:907});
    return runtime.json(`(()=>{
      let allocations=0;
      const parameter=()=>({setValueAtTime(){},exponentialRampToValueAtTime(){},setTargetAtTime(){}});
      const node=()=>({connect(){},start(){},stop(){},gain:parameter(),frequency:parameter()});
      window.AudioContext=class {
        constructor(){this.sampleRate=8000;this.currentTime=0;this.state='running';this.destination={};}
        createGain(){return node();}createOscillator(){return node();}
        createBiquadFilter(){return node();}createBufferSource(){return node();}
        createBuffer(channels,len){allocations++;return {getChannelData:()=>new Float32Array(len)};}
      };
      Sfx.setMuted(${!enabled});
      for(let i=0;i<60;i++)Sfx.cannon();
      return {allocations,next:[Math.random(),Math.random(),Math.random()]};
    })()`);
  }
  const muted=run(false),audible=run(true);
  assert.deepEqual(audible.next,muted.next);
  assert.equal(audible.allocations,1);
  assert.equal(muted.allocations,0);
});

test('enemy projectiles have reusable visible tracers that are removed on impact or expiry',()=>{
  const runtime=createRuntime({gameplay:true,seed:908});
  const result=runtime.json(`(()=>{
    enemyShoot({pos:V(4,0,0)},V(0,0,-1));
    updateEnemyBullets(1/120);syncEnemyBulletVisuals(0.5);
    const first=enemyBullets[0].mesh;
    const visible=first.parent===scene&&first.visible&&first.geometry===geoBullet;
    const color=first.material.color.getHex();
    enemyBullets[0].life=0;updateEnemyBullets(1/120);
    const released=first.parent===null&&bulletEffectPools.enemyTracer.includes(first);
    enemyShoot({pos:V(4,0,0)},V(0,0,-1));
    updateEnemyBullets(1/120);syncEnemyBulletVisuals(1);
    const reused=enemyBullets[0].mesh===first;
    __addBox({center:[4,1.5,-0.5],size:[2,2,0.05]});
    for(let i=0;i<12;i++)updateEnemyBullets(1/120);
    return {visible,color,released,reused,remaining:enemyBullets.length,
      pooled:bulletEffectPools.enemyTracer.length,attached:first.parent!==null};
  })()`);
  assert.deepEqual(result,{visible:true,color:0xff6a35,released:true,reused:true,
    remaining:0,pooled:1,attached:false});
});

test('health pickups require physical reach and are preserved at full health',()=>{
  const runtime=createRuntime({gameplay:true,seed:909});
  const result=runtime.json(`(()=>{
    const pickup={alive:true,kind:'health',pos:V(0,0,-1),group:new THREE.Group(),respawn:0};
    pickups.push(pickup);tryPickup();const preserved=pickup.alive;
    player.hp=45;player.pos.y=4;tryPickup();const otherFloor=player.hp;
    player.pos.y=0;
    const wall=__addBox({center:[0,1,-0.5],size:[3,2,0.05]});
    tryPickup();const behindWall=player.hp;
    removeOccluder(wall);removePhysicsBox(boxes[0]);
    for(let i=0;i<60;i++)updateHint(1/60);
    const prompt=hintEl.textContent;
    tryPickup();return {preserved,otherFloor,behindWall,prompt,hp:player.hp,
      consumed:!pickup.alive,hidden:!pickup.group.visible,respawn:pickup.respawn};
  })()`);
  assert.deepEqual(result,{preserved:true,otherFloor:45,behindWall:45,
    prompt:'E — restore health',hp:85,consumed:true,hidden:true,respawn:12});
});

test('stepping up beneath a low ceiling cannot raise the capsule into the roof',()=>{
  const runtime=createRuntime({seed:910});
  const result=runtime.json(`(()=>{
    __addBox({center:[0,0.18,-0.9],size:[2,0.36,0.8]});
    __addBox({center:[0,1.92,-0.8],size:[4,0.08,4]});
    let maxY=0;
    for(let i=0;i<120;i++){__stepGround(1,[0,0,-1]);maxY=Math.max(maxY,player.pos.y);}
    return {maxY,state:__playerState()};
  })()`);
  assert.ok(result.maxY<0.18,`step put the player's head through the ceiling: ${result.maxY}`);
  assert.ok(result.state.pos[2]>-0.5);
});

test('a resting chip cannot regenerate a full destroyed building voxel',()=>{
  const runtime=createRuntime({seed:911});
  const result=runtime.json(`(()=>{
    const st=voxelPhysics.registerBuilding({x:0,y:1,z:0,width:2,height:2,depth:2,
      voxelSize:0.5,shape:'solid',simulateLoads:false});
    const index=(3*st.nz+2)*st.nx+2;
    voxelPhysics.damageAt(st,V(0.25,1.75,0.25),10,V(0,1,0));
    const removed=!st.alive[index];
    voxelPhysics.emitDebris(V(0.25,1.58,0.25),V(),0.08);
    for(let i=0;i<400;i++)voxelPhysics.update(1/120);
    return {removed,regenerated:!!st.alive[index],voxels:st.activeN};
  })()`);
  assert.equal(result.removed,true);
  assert.equal(result.regenerated,false);
  assert.ok(result.voxels<64);
});

test('long diagonal shots keep every occluder on the ray and skip the corners of its enclosing rectangle',()=>{
  const runtime=createRuntime({seed:916});
  const result=runtime.json(`(()=>{
    const targets=[];
    for(let x=-4;x<=4;x++)for(let z=-4;z<=4;z++)
      targets.push(__addBox({center:[8*x,1,8*z],size:[1.5,2,1.5]}));
    const ray=new THREE.Raycaster();
    let missed=0,hits=0,peak=0;
    for(let n=0;n<48;n++){
      const angle=n*Math.PI/24;
      const from=V(Math.cos(angle)*60,1,Math.sin(angle)*60);
      const dir=V(-from.x,0,-from.z).normalize();
      ray.set(from,dir);ray.far=120;
      const candidates=getCameraOccluderCandidates(from,dir,ray.far);
      const reference=ray.intersectObjects(targets,false);
      hits+=reference.length;
      for(const h of reference)if(!candidates.includes(h.object))missed++;
      peak=Math.max(peak,candidates.length);
    }
    return {hits,missed,peak};
  })()`);
  assert.ok(result.hits>120,JSON.stringify(result));
  assert.equal(result.missed,0);
  assert.ok(result.peak<50,JSON.stringify(result));
});

test('releasing rubble preserves the static camera grid and rays follow physics between renders',()=>{
  const runtime=createRuntime({seed:917});
  const result=runtime.json(`(()=>{
    const st=voxelPhysics.registerBuilding({x:0,y:10,z:0,width:1,height:1,depth:1,
      voxelSize:0.25,shape:'solid',anchorBase:false,simulateLoads:false});
    getCameraOccluderCandidates(V(0,10,4),V(0,0,-1),10);
    voxelPhysics.update(1/60,true);
    const clean=!cameraOccluderGridDirty,b=voxelPhysics.chunks[0];
    voxelPhysics.syncVisuals();b.vel.x=24;
    for(let i=0;i<10;i++)voxelPhysics.update(1/60,true);
    const dir=V(0,0,-1),from=b.pos.clone().add(V(0,0,4));
    const nearby=getCameraOccluderCandidates(from,dir,10);
    const ray=new THREE.Raycaster(from,dir,0,10);
    return {clean,empty:!st.activeN,travel:b.pos.x-b.mesh.position.x,
      hit:ray.intersectObjects(nearby,false).some(h=>h.object===b.mesh)};
  })()`);
  assert.ok(result.clean&&result.empty&&result.travel>3&&result.hit,JSON.stringify(result));
});

test('rapid fire retains every live impact and muzzle particle in two instanced draws',()=>{
  const runtime=createRuntime({gameplay:true,seed:918});
  const result=runtime.json(`(()=>{
    const p=V(3,10,5);
    for(let i=0;i<20;i++){
      spawnMuzzle(p,V(0,0,-1));spawnImpact(p,UP,i%2?0xff0000:0x00ff00);
    }
    updateParticles(1/120);
    const counts=[muzzleBatch.mesh.count,impactBatch.mesh.count];
    const colors=impactBatch.colors.array,matrices=impactBatch.mesh.instanceMatrix.array;
    const matched=particles.filter(p=>p.batch===impactBatch).reverse().every((p,i)=>
      Math.abs(p.position.y-matrices[i*16+13])<1e-5&&Math.abs(p.scale.x-matrices[i*16])<1e-5&&
      Math.abs(p.userData.life/p.userData.lifeMax*0.7-colors[4*i+3])<1e-5&&
      colors[i*4]===p.color.r&&colors[i*4+1]===p.color.g);
    updateParticles(1);
    const expired=[particles.length,muzzleBatch.mesh.count,impactBatch.mesh.count,flashPool.length];
    for(let i=0;i<50;i++)spawnImpact(p,UP,0xffaa00);
    updateParticles(1/120);
    return {counts,matched,expired,live:impactBatch.mesh.count,upload:impactBatch.colors.updateRange.count};
  })()`);
  assert.deepEqual(result,{counts:[60,120],matched:true,expired:[0,0,0,180],live:260,upload:1040});
});

test('voxel culling keeps offscreen casters whose shadows reach the camera and restores other meshes',()=>{
  const runtime=createRuntime({gameplay:true,seed:919});
  const result=runtime.json(`(()=>{
    camera.position.set(0,2,0);camera.lookAt(0,2,-10);camera.updateMatrixWorld(true);
    function block(p){
      return voxelPhysics.registerBuilding({x:p.x,y:p.y,z:p.z,width:1,height:1,depth:1,
        voxelSize:0.25,shape:'solid',anchorBase:true,simulateLoads:false}).inner.children[0];
    }
    const shadow=block(V(0,2,-10).addScaledVector(sun.position.clone().normalize(),65));
    const behind=block(V(0,2,110));
    renderer.shadowMap.enabled=true;
    scene.onBeforeRender(renderer,scene,camera);
    const during=[shadow.visible,behind.visible];
    scene.onAfterRender();
    return {during,after:[shadow.visible,behind.visible]};
  })()`);
  assert.deepEqual(result,{during:[true,false],after:[true,true]});
});

test('camera ray bounds follow mixed moving bodies and preserve registration order',()=>{
  const runtime=createRuntime({seed:920});
  const result=runtime.json(`(()=>{
    const from=V(0,10,40),dir=V(0,0,-1);
    const query=()=>getCameraOccluderCandidates(from,dir,80)
      .filter(m=>m===legacy||m.userData.voxelChunk).map(m=>m.id);
    const legacy=new THREE.Mesh();
    legacy.userData={vehicle:true,minX:8,maxX:9,minZ:-1,maxZ:1};
    for(let i=0;i<20;i++){
      voxelPhysics.registerBuilding({x:i<16?7:0,y:10,z:i*2,width:1,height:1,depth:1,
        voxelSize:0.25,shape:'solid',anchorBase:false,simulateLoads:false});
      if(i===16){voxelPhysics.update(1/60,true);addOccluder(legacy);}
    }
    voxelPhysics.update(1/60,true);
    const first=query();
    legacy.userData.minX=-1;legacy.userData.maxX=1;
    const mixed=query();
    const b=voxelPhysics.chunks[0];
    b.vel.x=-24;
    for(let i=0;i<17;i++)voxelPhysics.update(1/60,true);
    const moved=query();
    removeOccluder(legacy);
    const removed=query();
    return {first:first.length,mixed:mixed.length,legacy:mixed.indexOf(legacy.id),
      moved:moved[0]===b.mesh.id,removed:!removed.includes(legacy.id)&&removed.length===moved.length-1};
  })()`);
  assert.deepEqual(result,{first:4,mixed:5,legacy:1,moved:true,removed:true});
});
