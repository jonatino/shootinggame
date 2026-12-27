'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createRuntime}=require('../support/game-runtime.cjs');

test('a dispersed fleet reuses the grid and still detects a new vehicle collision',()=>{
  const runtime=createRuntime({gameplay:true,seed:1714});
  try{
    const result=runtime.json(`(()=>{
      const a=createVehicle('car',0,0),b=createVehicle('car',20,0);
      player.pos.set(0,0,0);
      const first=resolveActiveChunkPairs(false,true);
      const separated=activeContactPairsA.length===0&&!getPlayerActiveChunkCandidates().includes(b.mesh);
      b.mesh.position.x+=0.01;
      updateChunkBounds(b.body);
      const reused=resolveActiveChunkPairs(false,true)===first;
      b.mesh.position.x=0.8;
      updateChunkBounds(b.body);
      const moved=resolveActiveChunkPairs(false,true)!==first;
      const hit=activeContactPairsA[0]===a.body&&activeContactPairsB[0]===b.body;
      player.pos.copy(b.mesh.position);
      const visibleToPlayer=getPlayerActiveChunkCandidates().includes(b.mesh);
      chunks.reverse();
      rebuildActiveChunkGrid();
      const reordered=b.body._activeGridIndex===0&&a.body._activeGridIndex===1;
      return {separated,reused,moved,hit,visibleToPlayer,reordered};
    })()`);
    assert.ok(Object.values(result).every(Boolean),JSON.stringify(result));
  }finally{runtime.close();}
});

test('military vehicles render detailed voxel assemblies instead of the old solid models',()=>{
  const runtime=createRuntime({gameplay:true,seed:1713});
  try{
    const result=runtime.json(`['humvee','bradley','abrams','blackhawk','f35'].map(type=>{
      const v=createVehicle(type,0,0);let voxels=0,oldSurfaces=0;const sizes=[];
      v.mesh.traverse(mesh=>{
        if(!mesh.isMesh)return;
        if(mesh.userData.militaryVoxels){voxels+=mesh.count;sizes.push(mesh.userData.voxelSize);}
        else if(mesh.material.visible)oldSurfaces++;
      });
      return {type,voxels,oldSurfaces,maxSize:Math.max(...sizes),count:v.equipment.voxelCount,
        moving:v.equipment.roadWheels.every(w=>w.children.some(m=>m.userData.militaryVoxels))};
    })`);
    for(const model of result){
      assert.ok(model.voxels>6000&&model.voxels<25000,JSON.stringify(model));
      assert.equal(model.voxels,model.count);assert.equal(model.oldSurfaces,0);
      assert.ok(model.maxSize<=0.1);assert.equal(model.moving,true);
    }
  }finally{runtime.close();}
});

test('track belts counter-rotate in a pivot turn and stay attached to the chassis',()=>{
  const runtime=createRuntime({gameplay:true,seed:1712});
  try{
    const result=runtime.json(`(()=>{
      const v=createVehicle('abrams',0,0);v.body.angVel.y=0.5;
      animateMilitaryVehicle(v,0.5,0);
      const eq=v.equipment;
      return {phases:eq.trackPhase,finite:eq.tracks.every(t=>t.mesh.position.toArray().every(Number.isFinite)),
        inside:eq.tracks.every(t=>Math.abs(t.mesh.position.z)<=t.halfLength+t.radius+0.001)};
    })()`);
    assert.ok(result.phases[0]<0&&result.phases[1]>0);
    assert.equal(result.finite,true);assert.equal(result.inside,true);
  }finally{runtime.close();}
});

for(const type of ['blackhawk','f35'])test(`${type} takes off, flies, lands and requires landing before exit`,()=>{
  const runtime=createRuntime({gameplay:true,seed:1710});
  try{
    const result=runtime.json(`(()=>{
      const v=createVehicle('${type}',0,0);drivenVehicle=v;player.mode='vehicle';keys.Space=true;
      for(let i=0;i<240;i++)simulate(1/120);
      const height=v.mesh.position.y;exitVehicle();const blocked=drivenVehicle===v;
      keys.Space=false;keys.KeyW=true;keys.KeyA=true;
      for(let i=0;i<120;i++)simulate(1/120);
      const travel=Math.hypot(v.mesh.position.x,v.mesh.position.z),yaw=v.mesh.quaternion.y;
      const spunUp=v.equipment.spool>0.95,retracted=v.equipment.gear<0.4;
      keys.KeyW=false;keys.KeyA=false;keys.ControlLeft=true;
      for(let i=0;i<600;i++)simulate(1/120);
      const landed=v.body.supported,altitude=v.mesh.position.y-v.body.half.y;
      keys.ControlLeft=false;v.body.vel.set(0,0,0);exitVehicle();
      return {height,blocked,travel,yaw,landed,altitude,spunUp,retracted,deployed:v.equipment.gear>0.95,exited:drivenVehicle===null,
        finite:v.body.vel.toArray().concat(v.mesh.quaternion.toArray()).every(Number.isFinite)};
    })()`);
    assert.ok(result.height>8,JSON.stringify(result));assert.equal(result.blocked,true);
    assert.ok(result.travel>2,JSON.stringify(result));assert.ok(Math.abs(result.yaw)>0.08);
    assert.equal(result.landed,true);assert.ok(result.altitude<0.1,JSON.stringify(result));
    assert.equal(result.exited,true);assert.equal(result.finite,true);
    assert.equal(result.spunUp,true);
    if(type==='f35'){assert.equal(result.retracted,true);assert.equal(result.deployed,true);}
  }finally{runtime.close();}
});

test('aircraft swept collisions stop a fast approach to indestructible walls',()=>{
  const runtime=createRuntime({gameplay:true,seed:1711});
  try{
    const result=runtime.json(`(()=>{
      __gameTest.addBox({center:[0,10,-12],size:[50,20,0.02]});
      const v=createVehicle('f35',0,0);v.mesh.position.y=8;v.body.vel.z=-150;
      drivenVehicle=v;player.mode='vehicle';keys.KeyW=true;
      for(let i=0;i<120;i++)simulate(1/120);
      return {z:v.mesh.position.z,finite:v.body.vel.toArray().every(Number.isFinite)};
    })()`);
    assert.ok(result.z>-12,JSON.stringify(result));assert.equal(result.finite,true);
  }finally{runtime.close();}
});

test('the visible driver stays seated through chassis rotation and holds the steering wheel',()=>{
  const runtime=createRuntime({gameplay:true,seed:1707});
  try{
    const result=runtime.json(`(()=>{
      const errors=[];
      for(const type of Object.keys(VEHICLE_TYPES)){
        const v=createVehicle(type,0,0);drivenVehicle=v;player.mode='vehicle';
        v.mesh.rotation.set(0.15,1.2,-0.1);v.steeringWheel.rotation.z=0.4;
        updateGuy(1/60);
        const hip=pelvis.getWorldPosition(V());v.mesh.worldToLocal(hip);
        const handErrors=[armL,armR].map((arm,i)=>{
          const target=V(i===0?-0.2:0.2,0,0);v.steeringWheel.localToWorld(target);
          return arm.hand.getWorldPosition(V()).distanceTo(target);
        });
        errors.push({seat:hip.distanceTo(v.driverSeat),hands:handErrors,visible:guy.visible,weapon:gunGroup.visible});
      }
      drivenVehicle=null;player.mode='ground';updateGuy(1/60);
      return {errors,restored:guy.visible&&gunGroup.visible&&guy.scale.x===1};
    })()`);
    for(const pose of result.errors){
      assert.ok(pose.seat<1e-6,JSON.stringify(pose));
      assert.ok(pose.hands.every(distance=>distance<0.04),JSON.stringify(pose));
      assert.equal(pose.visible,true);assert.equal(pose.weapon,false);
    }
    assert.equal(result.restored,true);
  }finally{runtime.close();}
});

for(const type of ['car','truck','warthog','humvee','bradley','abrams'])test(`${type} accelerates, steers, brakes and reverses on physical ground`,()=>{
  const runtime=createRuntime({gameplay:true,seed:1701});
  try{
    const result=runtime.json(`(()=>{
      const v=createVehicle('${type}',0,0);drivenVehicle=v;player.mode='vehicle';keys.KeyW=true;
      for(let i=0;i<360;i++)simulate(1/120);
      const forward=v.mesh.position.z,speed=v.body.vel.length();
      keys.KeyA=true;for(let i=0;i<100;i++)simulate(1/120);
      const turn=v.mesh.quaternion.y;keys.KeyA=false;keys.KeyW=false;keys.Space=true;
      for(let i=0;i<240;i++)simulate(1/120);
      const stopped=v.body.vel.length();keys.Space=false;keys.KeyS=true;
      for(let i=0;i<240;i++)simulate(1/120);
      const reverse=v.body.vel.dot(V(0,0,-1).applyQuaternion(v.mesh.quaternion));
      return {forward,speed,turn,stopped,reverse,active:chunks.includes(v.mesh),
        finite:v.mesh.position.toArray().concat(v.body.vel.toArray()).every(Number.isFinite)};
    })()`);
    assert.ok(result.forward<-5,JSON.stringify(result));
    assert.ok(result.speed>4,JSON.stringify(result));
    assert.ok(Math.abs(result.turn)>0.08,JSON.stringify(result));
    assert.ok(result.stopped<0.5,JSON.stringify(result));
    assert.ok(result.reverse<-1,JSON.stringify(result));
    assert.equal(result.active,true);assert.equal(result.finite,true);
  }finally{runtime.close();}
});

test('vehicles fall under gravity without airborne engine thrust',()=>{
  const runtime=createRuntime({gameplay:true,seed:1702});
  try{
    const result=runtime.json(`(()=>{
      const v=createVehicle('warthog',0,0);v.mesh.position.y=15;
      drivenVehicle=v;player.mode='vehicle';keys.KeyW=true;keys.KeyD=true;
      for(let i=0;i<60;i++)simulate(1/120);
      return {y:v.mesh.position.y,vx:v.body.vel.x,vz:v.body.vel.z,vy:v.body.vel.y};
    })()`);
    assert.ok(result.y<14&&result.y>13.5);assert.ok(result.vy<-4);
    assert.equal(result.vx,0);assert.equal(result.vz,0);
  }finally{runtime.close();}
});

test('a fast truck cannot tunnel through a thin indestructible wall',()=>{
  const runtime=createRuntime({gameplay:true,seed:1703});
  try{
    const result=runtime.json(`(()=>{
      __gameTest.addBox({center:[0,2,-5],size:[30,4,0.02]});
      const v=createVehicle('truck',0,0);v.body.vel.z=-100;
      for(let i=0;i<60;i++)simulate(1/120);
      return {z:v.mesh.position.z,speed:v.body.vel.z};
    })()`);
    assert.ok(result.z>-5,JSON.stringify(result));assert.ok(result.speed>-5,JSON.stringify(result));
  }finally{runtime.close();}
});

test('a vehicle impact breaks a real voxel wall and transfers momentum to rubble',()=>{
  const runtime=createRuntime({gameplay:true,seed:1704});
  try{
    const result=runtime.json(`(()=>{
      const d={voxelManaged:true};
      const wall=voxelPhysics.registerBuilding({dObj:d,x:0,z:-7,y:1.5,width:8,height:3,depth:0.5,
        voxelSize:0.5,shape:'solid',strength:40,simulateLoads:false});d.voxelStructure=wall;
      const before=wall.activeN,v=createVehicle('truck',0,0);v.body.vel.z=-22;
      drivenVehicle=v;player.mode='vehicle';keys.KeyW=true;
      // Include the falling lintel clearing the full-height cabin after impact.
      for(let i=0;i<720;i++)simulate(1/120);
      return {removed:before-wall.activeN,z:v.mesh.position.z,debris:voxelPhysics.stats().debris};
    })()`);
    assert.ok(result.removed>=4,JSON.stringify(result));
    assert.ok(result.z<-8,JSON.stringify(result));
    assert.ok(result.debris>0,JSON.stringify(result));
  }finally{runtime.close();}
});

test('entry, safe exit, blocked doors and respawn preserve vehicle ownership',()=>{
  const runtime=createRuntime({gameplay:true,seed:1705});
  try{
    const result=runtime.json(`(()=>{
      const v=createVehicle('car',0,0);__gameTest.setPlayer([2,0,0]);
      const entered=interactVehicle()&&drivenVehicle===v;
      v.body.vel.z=-10;exitVehicle();const movingBlocked=drivenVehicle===v;v.body.vel.set(0,0,0);
      exitVehicle();const exited=drivenVehicle===null&&player.mode==='ground';
      interactVehicle();
      for(const x of [-1.8,1.8])__gameTest.addBox({center:[x,1,0],size:[0.3,2,8]});
      for(const z of [-3,3])__gameTest.addBox({center:[0,1,z],size:[5,2,0.3]});
      exitVehicle();const blocked=drivenVehicle===v;
      respawnPlayer();return {entered,movingBlocked,exited,blocked,reset:drivenVehicle===null};
    })()`);
    for(const [key,value] of Object.entries(result))assert.equal(value,true,key);
  }finally{runtime.close();}
});

test('batched track voxels follow each pivot and vehicle culling bounds contain every cell',()=>{
  const runtime=createRuntime({gameplay:true,seed:1714});
  const result=runtime.json(`(()=>{
    let outside=0,batches=0,checked=0,error=0;
    const matrix=new THREE.Matrix4(),p=V(),expected=V();
    for(const type of ['humvee','bradley','abrams','blackhawk','f35']){
      const v=createVehicle(type,0,0),eq=v.equipment;
      v.body.angVel.y=0.65;
      animateMilitaryVehicle(v,0.42,4.3);v.mesh.updateMatrixWorld(true);
      v.mesh.traverse(mesh=>{
        if(!mesh.userData.militaryVoxels)return;
        const sphere=mesh.geometry.boundingSphere;
        if(!mesh.frustumCulled||!sphere){outside++;return;}
        if(mesh===eq.trackMesh)batches++;
        for(let i=0;i<mesh.count;i++){
          mesh.getMatrixAt(i,matrix);p.setFromMatrixPosition(matrix);
          // Test the actual outermost cube corner. For rotating links use
          // the sphere enclosing the cell throughout the whole turn.
          const half=mesh.userData.voxelSize*0.48,c=sphere.center;
          const far=mesh===eq.trackMesh?p.distanceTo(c)+half*Math.sqrt(3):
            Math.hypot(Math.abs(p.x-c.x)+half,Math.abs(p.y-c.y)+half,Math.abs(p.z-c.z)+half);
          if(far>sphere.radius+1e-5)outside++;
          if(mesh!==eq.trackMesh)continue;
          const cells=eq.trackCells,link=eq.tracks[Math.floor(i/cells.length)];
          expected.copy(cells[i%cells.length]).applyMatrix4(link.mesh.matrixWorld);
          error=Math.max(error,p.applyMatrix4(mesh.matrixWorld).distanceTo(expected));
          checked++;
        }
      });
    }
    return {outside,batches,checked,error};
  })()`);
  assert.equal(result.outside,0);
  assert.equal(result.batches,2);
  assert.ok(result.checked>4000&&result.error<1e-5,JSON.stringify(result));
});

test('an offscreen vehicle remains visible to the shadow pass when its shadow can enter the view',()=>{
  const runtime=createRuntime({gameplay:true,seed:1715});
  const result=runtime.json(`(()=>{
    const car=createVehicle('car',0,0),far=createVehicle('f35',0,80);
    camera.position.set(0,2,0);camera.lookAt(0,2,-10);camera.updateMatrixWorld(true);
    const dir=sun.position.clone().normalize();
    // The elevated car sits on a light ray that hits the centre of the view.
    car.mesh.position.set(0,2,-10).addScaledVector(dir,65);
    const saved=renderer.shadowMap.enabled;
    renderer.shadowMap.enabled=true;
    scene.onBeforeRender(renderer,scene,camera);
    const shadow=[car.mesh.visible,far.mesh.visible];
    scene.onAfterRender();
    const restored=far.mesh.visible;
    renderer.shadowMap.enabled=false;
    scene.onBeforeRender(renderer,scene,camera);
    const unlit=car.mesh.visible;
    scene.onAfterRender();
    renderer.shadowMap.enabled=saved;
    return {shadow,restored,unlit};
  })()`);
  assert.deepEqual(result,{shadow:[true,false],restored:true,unlit:false});
});
