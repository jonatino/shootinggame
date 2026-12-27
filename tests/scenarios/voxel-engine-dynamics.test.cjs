'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {createVoxelRuntime}=require('../support/voxel-runtime.cjs');

test('a free body follows the ballistic trajectory and an isotropic cube keeps its spin axis',()=>{
  const runtime=createVoxelRuntime({seed:2001});
  const result=runtime.json(`(()=>{
    const b=dropBlock(0,60,0,1,1,1);
    const y0=b.pos.y;b.vel.set(3,0,0);b.angVel.set(0,2,1);
    const axis0=b.angVel.clone().normalize(),spin0=b.angVel.length();
    step(1);
    return {dy:b.pos.y-y0,dx:b.pos.x,vy:b.vel.y,
      axisDot:b.angVel.clone().normalize().dot(axis0),spinRatio:b.angVel.length()/spin0,
      contacts:b.contactCount};
  })()`);
  /* Semi-implicit Euler at 60 Hz drops 9.81*dt^2*n(n+1)/2 over n steps. */
  const n=60,dt=1/60,discrete=-9.81*dt*dt*n*(n+1)/2;
  assert.ok(Math.abs(result.dy-discrete)<0.08,JSON.stringify(result));
  assert.ok(Math.abs(result.dy+4.905)<0.12,JSON.stringify(result));
  assert.ok(Math.abs(result.dx-3)<0.06,JSON.stringify(result));
  assert.ok(result.axisDot>0.99999,'torque-free isotropic spin must not change axis');
  assert.ok(result.spinRatio>0.85&&result.spinRatio<=1,JSON.stringify(result));
  assert.equal(result.contacts,0);
});

test('mass, centre of mass and inertia tensor are integrated from the voxels',()=>{
  const runtime=createVoxelRuntime({seed:2002});
  const result=runtime.json(`(()=>{
    const b=dropBlock(0,40,0,2,0.5,1);
    const I=new THREE.Matrix3().fromArray(Array.from(b.invI));
    const inertia=new THREE.Matrix3().copy(I).invert().elements;
    return {mass:b.mass,inertia:Array.from(inertia),voxels:bodyVoxelCount(b),com:r3(b.com)};
  })()`);
  /* A brick box 2 x 0.5 x 1 m at 1050 kg/m^3. */
  const m=2*0.5*1*1050;
  assert.ok(Math.abs(result.mass-m)<1e-6,JSON.stringify(result));
  assert.equal(result.voxels,64);
  assert.deepEqual(result.com,[1,0.25,0.5]);
  const ix=m*(0.5*0.5+1)/12,iy=m*(4+1)/12,iz=m*(4+0.25)/12;
  assert.ok(Math.abs(result.inertia[0]-ix)<ix*1e-6);
  assert.ok(Math.abs(result.inertia[4]-iy)<iy*1e-6);
  assert.ok(Math.abs(result.inertia[8]-iz)<iz*1e-6);
  assert.ok(Math.abs(result.inertia[1])<1e-6&&Math.abs(result.inertia[2])<1e-6&&Math.abs(result.inertia[5])<1e-6);
});

test('a dropped block comes to rest flat on the ground and sleeps',()=>{
  const runtime=createVoxelRuntime({seed:2003});
  const result=runtime.json(`(()=>{
    const b=dropBlock(0,3,0,1,1,1);
    let sleptAt=-1;
    for(let i=0;i<480;i++){subject.update(1/120);if(sleptAt<0&&b.sleeping)sleptAt=i/120;}
    return {y:b.pos.y,x:b.pos.x,z:b.pos.z,tilt:tiltDegrees(b),sleptAt};
  })()`);
  assert.ok(Math.abs(result.y-0.5)<0.015,JSON.stringify(result));
  assert.ok(Math.abs(result.x)<0.01&&Math.abs(result.z)<0.01,JSON.stringify(result));
  assert.ok(result.tilt<1,JSON.stringify(result));
  assert.ok(result.sleptAt>0&&result.sleptAt<3.5,JSON.stringify(result));
});

test('a tumbling body settles on a face rather than balancing on an edge',()=>{
  const runtime=createVoxelRuntime({seed:2004});
  const result=runtime.json(`(()=>{
    const b=dropBlock(0,3,0,2,0.5,1);
    b.q.setFromEuler(new THREE.Euler(0.5,0.3,0.6));b.angVel.set(1,0.5,-2);
    step(5);
    /* Resting on a face puts the centre at one of the three half extents. */
    const heights=[0.25,0.5,1];
    return {y:b.pos.y,tilt:tiltDegrees(b),sleeping:b.sleeping,
      nearest:Math.min(...heights.map(h=>Math.abs(b.pos.y-h)))};
  })()`);
  assert.equal(result.sleeping,true,JSON.stringify(result));
  assert.ok(result.nearest<0.02,JSON.stringify(result));
  assert.ok(result.tilt<1.5,JSON.stringify(result));
});

test('a stack of blocks loses its motion through contact forces with sleeping disabled',()=>{
  const runtime=createVoxelRuntime({seed:2005,allowSleep:false});
  const result=runtime.json(`(()=>{
    const a=dropBlock(0,0.6,0,1,1,1),b=dropBlock(0.1,1.7,0,1,1,1),c=dropBlock(-0.1,2.8,0.05,1,1,1);
    step(3);
    const p=[a,b,c].map(x=>x.pos.clone());
    step(3);
    return {speed:Math.max(...[a,b,c].map(speedOf)),
      drift:Math.max(...[a,b,c].map((x,i)=>x.pos.distanceTo(p[i]))),
      heights:[a,b,c].map(x=>x.pos.y),sleeping:[a,b,c].map(x=>x.sleeping)};
  })()`);
  assert.deepEqual(result.sleeping,[false,false,false]);
  assert.ok(result.speed<0.05,JSON.stringify(result));
  assert.ok(result.drift<0.03,JSON.stringify(result));
  assert.ok(Math.abs(result.heights[2]-2.5)<0.05,JSON.stringify(result));
});

test('ground friction stops a sliding block at the Coulomb distance',()=>{
  const runtime=createVoxelRuntime({seed:2006});
  const result=runtime.json(`(()=>{
    const b=dropBlock(0,0.6,0,1,0.5,1);
    step(1);b.sleeping=false;b.vel.set(6,0,0);
    const x0=b.pos.x;step(3);
    return {distance:b.pos.x-x0,speed:b.vel.length(),tilt:tiltDegrees(b)};
  })()`);
  /* Brick on the ground: mu = sqrt(0.8 * 0.78). */
  const mu=Math.sqrt(0.8*0.78),expected=36/(2*mu*9.81);
  assert.ok(Math.abs(result.distance-expected)<expected*0.12,JSON.stringify({result,expected}));
  assert.ok(result.speed<0.01);
  assert.ok(result.tilt<1);
});

test('a block resting on a ledge falls when the ledge is shot away',()=>{
  const runtime=createVoxelRuntime({seed:2007});
  const result=runtime.json(`(()=>{
    const ledge=staticBlock(0,0.5,0,2,1,2);
    const b=dropBlock(0.2,2.5,0,1,1,1);
    step(3);
    const rested={y:b.pos.y,sleeping:b.sleeping};
    subject.carveSphere(new THREE.Vector3(0,0.5,0),1.6,{power:1.2,noise:0});
    step(2);
    return {rested,final:b.pos.y,ledge:ledge.activeN};
  })()`);
  assert.ok(Math.abs(result.rested.y-1.5)<0.015,JSON.stringify(result));
  assert.equal(result.rested.sleeping,true);
  assert.ok(result.ledge<64,'the ledge must have been carved');
  assert.ok(result.final<1.2,'removing the support must wake and drop the block');
});

test('a fast body cannot tunnel through a thin wall',()=>{
  const runtime=createVoxelRuntime({seed:2008});
  const result=runtime.json(`(()=>{
    const wall=staticBlock(0,1.5,-3,4,3,0.25,{materialKind:'heavy',strength:5000});
    const b=dropBlock(0,1.4,0,0.5,0.5,0.5);
    step(0.1);b.sleeping=false;b.vel.set(0,1,-40);
    step(1.5);
    return {z:b.pos.z,voxels:wall.activeN};
  })()`);
  assert.ok(result.z>-2.8,JSON.stringify(result));
  assert.equal(result.voxels,192,'heavy material must not be carved by this impact');
});

test('linear momentum is conserved when two airborne bodies collide',()=>{
  const runtime=createVoxelRuntime({seed:2009});
  const result=runtime.json(`(()=>{
    const a=dropBlock(-1.5,30,0,1,1,1),b=dropBlock(1.5,30,0.2,1,1,1,{materialKind:'wood',cellType:3});
    /* Closing below the impact-damage speed: no mass leaves as debris. */
    a.vel.set(1.5,0,0);b.vel.set(-1.5,0,0);
    const px0=a.mass*a.vel.x+b.mass*b.vel.x,pz0=a.mass*a.vel.z+b.mass*b.vel.z;
    let touched=false;
    for(let i=0;i<120;i++){subject.update(1/120);if(subject.stats().contacts)touched=true;}
    const px=a.mass*a.vel.x+b.mass*b.vel.x,pz=a.mass*a.vel.z+b.mass*b.vel.z;
    return {touched,px0,px,pz0,pz,scale:(a.mass+b.mass)*1.5,va:a.vel.x,vb:b.vel.x,
      voxels:[bodyVoxelCount(a),bodyVoxelCount(b)]};
  })()`);
  assert.equal(result.touched,true,JSON.stringify(result));
  assert.ok(Math.abs(result.px-result.px0)<result.scale*0.02,JSON.stringify(result));
  assert.ok(Math.abs(result.pz-result.pz0)<result.scale*0.02,JSON.stringify(result));
  assert.ok(result.va<1.5&&result.vb>-1.5,'the bodies must exchange momentum');
  assert.deepEqual(result.voxels,[64,64],'no impact damage below the threshold');
});

test('blast pressure wakes and throws sleeping rubble away from the epicentre',()=>{
  const runtime=createVoxelRuntime({seed:2010});
  const result=runtime.json(`(()=>{
    const near=dropBlock(1.2,0.45,0,0.5,0.5,0.5),far=dropBlock(30,0.6,0,1,1,1);
    step(3);
    const asleep=near.sleeping&&far.sleeping;
    subject.explode(new THREE.Vector3(0,0.3,0),{radius:1,power:1,fire:0});
    return {asleep,near:{sleeping:near.sleeping,vx:near.vel.x,vy:near.vel.y},
      far:{sleeping:far.sleeping,speed:speedOf(far)}};
  })()`);
  assert.equal(result.asleep,true);
  assert.equal(result.near.sleeping,false);
  assert.ok(result.near.vx>1.5,JSON.stringify(result));
  assert.ok(result.near.vy>0,JSON.stringify(result));
  assert.equal(result.far.sleeping,true,'distant rubble is untouched');
});

test('external OBB bodies such as vehicles push voxel rubble and take the reaction',()=>{
  const runtime=createVoxelRuntime({seed:2011});
  const result=runtime.json(`(()=>{
    const block=dropBlock(0,0.6,-3,1,1,1);
    step(2);
    const mesh=new THREE.Mesh(new THREE.BoxGeometry(2,1.2,4),new THREE.MeshBasicMaterial());
    mesh.position.set(0,0.62,0.6);scene.add(mesh);
    mesh.userData={half:new THREE.Vector3(1,0.6,2),vel:new THREE.Vector3(0,0,-6),
      angVel:new THREE.Vector3(),invMass:1/2000,invInertia:new THREE.Vector3(1/3200,1/3000,1/900),
      friction:0.6,restitution:0.05};
    chunks.push(mesh);
    let maxPush=0;
    for(let i=0;i<60;i++){
      mesh.position.addScaledVector(mesh.userData.vel,1/120);
      subject.update(1/120);
      maxPush=Math.min(maxPush,block.vel.z);
    }
    return {blockZ:block.pos.z,maxPush,pusherVz:mesh.userData.vel.z};
  })()`);
  assert.ok(result.maxPush<-2,JSON.stringify(result));
  assert.ok(result.blockZ<-3.3,JSON.stringify(result));
  assert.ok(result.pusherVz>-6,'the pushing body must lose some speed');
});

test('seeded destruction replays to an identical state',()=>{
  const replay=()=>{
    const runtime=createVoxelRuntime({seed:2012});
    return runtime.json(`(()=>{
      staticBlock(0,1.5,0,4,3,0.5);
      /* Cut a slot across the wall, then blast the released section. */
      for(let x=-2;x<=2;x+=0.25)subject.carveSphere(new THREE.Vector3(x,1.1,0),0.3,{power:1.2});
      subject.explode(new THREE.Vector3(0.6,2,0.4),{radius:0.8,power:0.9});
      step(2);
      return {stats:subject.stats(),bodies:subject.chunks.map(b=>[...r3(b.pos),...r3(b.q)]),
        debris:subject.__probe.debrisState().positions.slice(0,40).map(p=>p.map(v=>Math.round(v*1e4)/1e4))};
    })()`);
  };
  const first=replay(),second=replay();
  assert.ok(first.stats.debris>0&&first.bodies.length>0,JSON.stringify(first.stats));
  assert.deepEqual(second,first);
});
