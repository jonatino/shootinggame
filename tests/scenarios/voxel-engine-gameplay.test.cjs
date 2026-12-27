'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {createRuntime}=require('../support/game-runtime.cjs');

const helpers=String.raw`
const r3=v=>v.toArray().map(x=>Math.round(x*1000)/1000);
function run(seconds){for(let i=0;i<Math.round(seconds*120);i++)simulate(1/120);}
function dropBody(x,y,z,w,h,d,kind){
  voxelPhysics.registerBuilding({x,z,y,width:w,height:h,depth:d,voxelSize:0.25,shape:'solid',
    materialKind:kind||'masonry',cellType:1,anchorBase:false,simulateLoads:false});
  for(let i=0;i<4;i++)voxelPhysics.update(1/120);
  return voxelPhysics.chunks[voxelPhysics.chunks.length-1];
}`;

test('cached shadow bounds follow a moving, recentered, remeshed or transferred chunk',()=>{
  const runtime=createRuntime({gameplay:true,seed:5106});
  const checks=runtime.json(`(()=>{${helpers}
    const a=dropBody(0,8,0,2,1,1),b=dropBody(4,8,0,1,1,1);
    const surface=a.inner.children.find(m=>m.castShadow);
    function matches(body){
      prepareVoxelPose(body.mesh,body);
      const sphere=prepareVoxelSurface(surface,body);
      const root=new THREE.Matrix4().compose(body.mesh.position,body.mesh.quaternion,body.mesh.scale);
      const world=root.multiply(body.inner.matrix);
      const expected=surface.geometry.boundingSphere.clone().applyMatrix4(world);
      return surface.matrixWorld.equals(world)&&sphere.equals(expected);
    }
    const out=[matches(a)],revision=a.drawPose.revision;
    out.push(matches(a),revision===a.drawPose.revision);
    a.mesh.position.z+=1;
    a.mesh.rotateY(0.7);
    out.push(matches(a));
    a.inner.position.x+=0.5;
    a.inner.updateMatrix();
    a.mesh.updateMatrixWorld(true);
    out.push(matches(a));
    surface.geometry.boundingSphere.radius+=0.25;
    surface.geometry.index.needsUpdate=true;
    out.push(matches(a));
    b.inner.add(surface);
    out.push(matches(b));
    return out;
  })()`);
  assert.ok(checks.every(Boolean),JSON.stringify(checks));
});

test('the player stands on loose rubble and is pushed out of a moving section',()=>{
  const runtime=createRuntime({gameplay:true,seed:5101});
  const result=runtime.json(`(()=>{${helpers}
    const slab=dropBody(0,0.6,0,3,1,3);run(2);
    player.pos.set(0,slab.maxY+0.05,0);player.vel.set(0,0,0);player.onGround=false;player.mode='ground';
    run(1);
    const standing={y:player.pos.y,top:slab.maxY,onGround:player.onGround};
    const wall=dropBody(0,0.6,-6,2,1,2);run(2);
    player.pos.set(0,0,-4.6);player.vel.set(0,0,0);player.mode='ground';
    run(0.25);
    return {standing,pushed:player.pos.z,wallMaxZ:wall.maxZ};
  })()`);
  assert.ok(Math.abs(result.standing.y-result.standing.top)<0.03,JSON.stringify(result));
  assert.equal(result.standing.onGround,true);
  assert.ok(result.pushed>result.wallMaxZ+0.25,JSON.stringify(result));
});

test('a heavy falling section hurts the player it lands on',()=>{
  const runtime=createRuntime({gameplay:true,seed:5102});
  const result=runtime.json(`(()=>{${helpers}
    player.pos.set(0,0,0);player.hp=100;player.respawnShield=0;
    dropBody(0,7,0,1.5,1.5,1.5);run(2);
    const light=dropBody(4,6,0,0.25,0.25,0.25,'wood');
    const hpAfterHeavy=player.hp;
    player.pos.set(4,0,0);run(2);
    return {hpAfterHeavy,hpAfterLight:player.hp};
  })()`);
  assert.ok(result.hpAfterHeavy<60,JSON.stringify(result));
  assert.equal(result.hpAfterLight,result.hpAfterHeavy,'a tiny wooden chip must not injure');
});

test('real weapon rounds drill timber and glass but only chip concrete',()=>{
  const runtime=createRuntime({gameplay:true,seed:5103});
  const result=runtime.json(`(()=>{${helpers}
    const out={};
    [['wood','wood',3],['glass','glass',4],['concrete','masonry',2]].forEach(([name,kind,cell],n)=>{
      const x=n*6;
      const st=voxelPhysics.registerBuilding({x,y:1,z:-3,width:2,height:2,depth:0.5,voxelSize:0.25,
        shape:'solid',materialKind:kind,cellType:cell,simulateLoads:false});
      const before=st.activeN;
      for(const weapon of ['pistol','rifle','shotgun'])
        damageVoxelFromBullet(st.mesh,new THREE.Vector3(x,1.1,-2.74),new THREE.Vector3(0,0,-1),WEAPONS[weapon]);
      out[name]=before-st.activeN;
      const cannonBefore=st.activeN;
      damageVoxelFromBullet(st.mesh,new THREE.Vector3(x+0.5,0.6,-2.74),new THREE.Vector3(0,0,-1),WEAPONS.cannon);
      out[name+'Cannon']=cannonBefore-st.activeN;
    });
    return out;
  })()`);
  assert.ok(result.wood>=3&&result.glass>=3,JSON.stringify(result));
  assert.equal(result.concrete,0,JSON.stringify(result));
  assert.ok(result.concreteCannon>=6,'the 20 mm HEI round must breach concrete: '+JSON.stringify(result));
});

test('an RPG rocket craters a wall, throws its rubble and starts fires in timber',()=>{
  const runtime=createRuntime({gameplay:true,seed:5104});
  const result=runtime.json(`(()=>{${helpers}
    const wall=voxelPhysics.registerBuilding({x:0,y:2,z:-6,width:6,height:4,depth:0.5,voxelSize:0.25,
      shape:'solid',materialKind:'masonry',cellType:1});
    const shed=voxelPhysics.registerBuilding({x:5,y:1,z:-6,width:2,height:2,depth:2,voxelSize:0.25,
      shape:'solid',materialKind:'wood',cellType:3,simulateLoads:false});
    const before=wall.activeN,shedBefore=shed.activeN;
    player.pos.set(0,0,10);
    explode(new THREE.Vector3(0,0.6,-5.7));
    explode(new THREE.Vector3(3.6,1,-5.7));
    run(0.5);
    const s=voxelPhysics.stats();
    return {removed:before-wall.activeN,shed:shedBefore-shed.activeN,bodies:s.bodies,debris:s.debris,fires:s.fires};
  })()`);
  assert.ok(result.removed>60,JSON.stringify(result));
  assert.ok(result.debris>50,JSON.stringify(result));
  assert.ok(result.fires>0,JSON.stringify(result));
  assert.ok(result.bodies>=1,'undercutting the wall must release its upper part: '+JSON.stringify(result));
});

test('demolition charges stick to surfaces, ride loose props and detonate in sequence',()=>{
  const runtime=createRuntime({gameplay:true,seed:5105});
  const result=runtime.json(`(()=>{${helpers}
    const aimAt=(from,to)=>{camera.position.set(...from);camera.lookAt(new THREE.Vector3(...to));camera.updateMatrixWorld(true);};
    const wall=voxelPhysics.registerBuilding({x:0,y:1.5,z:-3,width:4,height:3,depth:0.5,voxelSize:0.25,
      shape:'solid',materialKind:'masonry',cellType:2,simulateLoads:false});
    player.pos.set(0,0,0);player.vel.set(0,0,0);
    setWeapon('charge');
    const planted=[];
    for(const x of [-1,0,1]){aimAt([x,1.5,1.5],[x,1.2,-3]);planted.push(plantCharge());}
    const onFace=charges.every(c=>Math.abs(c.mesh.position.z-(wall.maxZ+0.045))<0.01);
    aimAt([0,1.5,1.5],[0,1.5,12]);
    const missed=plantCharge();
    /* A charge on a loose crate travels with it. */
    const crate=voxelPhysics.registerBuilding({x:6,y:0.25,z:-1,width:0.5,height:0.5,depth:0.5,voxelSize:0.125,
      shape:'solid',materialKind:'wood',cellType:3,dynamic:true,anchorBase:false,simulateLoads:false});
    run(0.5);
    player.pos.set(6,0,1.5);
    aimAt([6,1.2,1.5],[6,0.3,-1]);
    const onCrate=plantCharge();
    const rider=charges[charges.length-1];
    const startZ=rider.mesh.position.z;
    voxelPhysics.applyImpulseAt(crate,crate.pos.x,crate.pos.y,crate.pos.z,0,0,-crate.mass*3);
    run(0.3);
    const rode={crate:crate.pos.z+1,charge:rider.mesh.position.z-startZ};
    const before=wall.activeN,count=charges.length;
    detonateCharges();
    simulate(1/120);
    const afterFirst=charges.length;
    run(0.6);
    return {planted,onFace,missed,onCrate,rode,count,afterFirst,left:charges.length,
      removed:before-wall.activeN,crateGone:!voxelPhysics.isBodyAlive(crate)||crate.activeN<64};
  })()`);
  assert.deepEqual(result.planted,[true,true,true]);
  assert.equal(result.onFace,true,'charges must sit on the struck face');
  assert.equal(result.missed,false,'nothing within reach: no charge');
  assert.equal(result.onCrate,true);
  assert.ok(result.rode.crate<-0.3,JSON.stringify(result));
  assert.ok(Math.abs(result.rode.charge-result.rode.crate)<0.05,'the charge must ride its host: '+JSON.stringify(result));
  assert.equal(result.count,4);
  assert.equal(result.afterFirst,3,'charges fire one after another, not all at once');
  assert.equal(result.left,0);
  assert.ok(result.removed>200,JSON.stringify(result));
  assert.equal(result.crateGone,true,JSON.stringify(result));
});
