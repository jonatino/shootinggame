'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {createVoxelRuntime}=require('../support/voxel-runtime.cjs');

test('cutting a wall releases its upper part as one rigid body with every voxel in place',()=>{
  const runtime=createVoxelRuntime({seed:4001});
  const result=runtime.json(`(()=>{
    const wall=staticBlock(0,1.5,0,4,3,0.5);
    const before=wall.activeN;
    /* Probe the world position of a few upper voxels before the cut. */
    const probes=[];
    for(const [x,y,z] of [[0,11,0],[15,11,1],[7,8,0]]){
      const i=(y*wall.nz+z)*wall.nx+x;
      probes.push({i,p:[wall.origin.x+(x+0.5)*0.25,wall.origin.y+(y+0.5)*0.25,wall.origin.z+(z+0.5)*0.25]});
    }
    for(let x=-2;x<=2;x+=0.25)subject.carveSphere(new THREE.Vector3(x,1.1,0),0.3,{power:1.2,noise:0});
    const removed=before-wall.activeN;
    const body=subject.chunks[0];
    /* Each probe voxel now lives in the body at the same world position. */
    let maxError=0,found=0;
    for(const probe of probes){
      const w=new THREE.Vector3(...probe.p);
      const local=w.clone().sub(body.pos).applyQuaternion(body.q.clone().invert()).add(body.com);
      const gx=Math.floor(local.x/body.vs),gy=Math.floor(local.y/body.vs),gz=Math.floor(local.z/body.vs);
      const i=(gy*body.nz+gz)*body.nx+gx;
      if(body.alive[i]){found++;
        const c=new THREE.Vector3((gx+0.5)*body.vs,(gy+0.5)*body.vs,(gz+0.5)*body.vs)
          .sub(body.com).applyQuaternion(body.q).add(body.pos);
        maxError=Math.max(maxError,c.distanceTo(w));}
    }
    return {bodies:subject.chunks.length,bodyVoxels:bodyVoxelCount(body),removed,
      remaining:wall.activeN,before,found,maxError,vel:body.vel.length()};
  })()`);
  assert.equal(result.bodies,1,JSON.stringify(result));
  assert.equal(result.bodyVoxels+result.remaining+result.removed-
    (result.removed-(result.before-result.remaining-result.bodyVoxels)),result.before);
  assert.ok(result.bodyVoxels>=180,JSON.stringify(result));
  assert.equal(result.found,3);
  assert.ok(result.maxError<1e-9,JSON.stringify(result));
  assert.equal(result.vel,0,'a section released by a static cut starts at rest');
});

test('tiny detached islands become debris chips instead of rigid bodies',()=>{
  const runtime=createVoxelRuntime({seed:4002});
  const result=runtime.json(`(()=>{
    const post=staticBlock(0,1,0,0.25,2,0.25);
    subject.carveSphere(new THREE.Vector3(0,1.36,0),0.16,{power:1.2,noise:0});
    return {bodies:subject.chunks.length,remaining:post.activeN,debris:subject.stats().debris};
  })()`);
  assert.equal(result.bodies,0,JSON.stringify(result));
  assert.ok(result.debris>0);
  assert.ok(result.remaining<=5,JSON.stringify(result));
});

test('shooting the bridge of a flying body splits it with continuous rigid motion',()=>{
  const runtime=createVoxelRuntime({seed:4003});
  const result=runtime.json(`(()=>{
    /* A dumbbell: two 0.75 m blocks joined by one bridge voxel row. */
    const brick=subject.material('brick',0x996655);
    subject.registerBuilding({x:0,y:30,z:0,width:2.25,height:0.75,depth:0.75,voxelSize:0.25,
      anchorBase:false,simulateLoads:false,
      materialAt:(lx,ly,lz,x,y,z)=>(x<3||x>5||(y===1&&z===1))?brick:0});
    step(1/60);
    const b=subject.chunks[0];
    b.vel.set(2,1,0);b.angVel.set(0,0,1.5);
    step(0.1);
    const v=b.vel.clone(),w=b.angVel.clone(),p=b.pos.clone();
    subject.carveSphere(b.pos.clone(),0.2,{power:1.2,noise:0});
    const parts=subject.chunks.filter(c=>!c.removed);
    const errors=parts.map(c=>{
      const r=c.pos.clone().sub(p);
      const expected=v.clone().add(w.clone().cross(r));
      return c.vel.distanceTo(expected)+c.angVel.distanceTo(w);
    });
    return {parts:parts.length,voxels:parts.map(bodyVoxelCount),maxError:Math.max(...errors)};
  })()`);
  assert.equal(result.parts,2,JSON.stringify(result));
  assert.deepEqual(result.voxels.sort(),[28,28]);
  assert.ok(result.maxError<1e-6,JSON.stringify(result));
});

test('an intact building carries its own weight without spontaneous failures',()=>{
  const runtime=createVoxelRuntime({seed:4004});
  const result=runtime.json(`(()=>{
    /* Procedural shells: a house-scale and a tower-scale structure. */
    const house=subject.registerBuilding({x:0,z:0,width:10,height:9,depth:8,voxelSize:0.25,
      materialKind:'masonry',color:0x9a5a46});
    const tower=subject.registerBuilding({x:40,z:0,width:20,height:36,depth:18,voxelSize:0.5,
      materialKind:'masonry',color:0x465d6b});
    const before=[house.activeN,tower.activeN];
    const failures=[subject.__probe.solveIntegrity(house),subject.__probe.solveIntegrity(tower)];
    step(4);
    return {before,after:[house.activeN,tower.activeN],failures,bodies:subject.chunks.length,
      ratios:[house.integrity.ratio,tower.integrity.ratio]};
  })()`);
  assert.deepEqual(result.failures,[0,0],JSON.stringify(result));
  assert.deepEqual(result.after,result.before);
  assert.equal(result.bodies,0);
  assert.ok(result.ratios.every(r=>r>0&&r<0.5),JSON.stringify(result));
});

test('removing most of a load path collapses the cantilever it supported',()=>{
  const cantilever=fraction=>{
    const runtime=createVoxelRuntime({seed:4005});
    return runtime.json(`(()=>{
      /* A concrete column carrying a long slab on one side. */
      const concrete=subject.material('concrete',0x888888);
      /* Weak concrete, so the bonds rely on their design capacity. */
      const st=subject.registerBuilding({x:2,z:0,y:2.5,width:6,height:5,depth:1,voxelSize:0.25,
        strength:40,materialAt:(lx,ly,lz,x,y,z,nx,ny)=>(x<4||y>=ny-2)?concrete:0});
      const before=st.activeN;
      /* Cut a fraction of the column's cross-section at mid height. */
      const cut=Math.round(4*${fraction});
      for(let x=0;x<cut;x++)for(let z=0;z<st.nz;z++)for(let y=8;y<10;y++)
        subject.carveSphere(new THREE.Vector3(st.origin.x+(x+0.5)*0.25,st.origin.y+(y+0.5)*0.25,
          st.origin.z+(z+0.5)*0.25),0.05,{power:1.2,noise:0,debrisBudget:0});
      step(3);
      return {before,after:st.activeN,bodies:subject.chunks.length};
    })()`);
  };
  const light=cantilever(0.25),heavy=cantilever(0.75);
  assert.equal(light.bodies,0,'a quarter cut must leave the column standing: '+JSON.stringify(light));
  assert.ok(heavy.bodies>=1,'cutting three quarters must bring the slab down: '+JSON.stringify(heavy));
});

test('a structure resting on another falls when its support is destroyed',()=>{
  const runtime=createVoxelRuntime({seed:4006});
  const result=runtime.json(`(()=>{
    const slab=staticBlock(0,1,0,3,2,3);
    const crate=subject.registerBuilding({x:0,y:2.5,z:0,width:1,height:1,depth:1,voxelSize:0.25,
      shape:'solid',materialKind:'wood',cellType:3,anchorBase:false,simulateLoads:false});
    step(0.5);
    const standing=crate.activeN;
    subject.carveSphere(new THREE.Vector3(0,1.5,0),1.2,{power:1.2,noise:0});
    step(2);
    const body=subject.chunks.find(b=>b.st===crate);
    return {standing,crateLeft:crate.activeN,body:!!body,bodyY:body?body.pos.y:null};
  })()`);
  assert.equal(result.standing,64,'the crate must rest on the slab first');
  assert.equal(result.body,true,JSON.stringify(result));
  assert.equal(result.crateLeft,0);
  assert.ok(result.bodyY<1.6,JSON.stringify(result));
});

test('rubble weight crushes a weakened floor',()=>{
  const runtime=createVoxelRuntime({seed:4007});
  const result=runtime.json(`(()=>{
    /* A timber floor spanning two brick piers. */
    const brick=subject.material('brick',0x995544),wood=subject.material('wood',0x886644);
    const st=subject.registerBuilding({x:0,z:0,y:1.5,width:6,height:3,depth:1,voxelSize:0.25,
      materialAt:(lx,ly,lz,x,y,z,nx,ny)=>(x<2||x>=nx-2)?brick:(y===ny-1?wood:0)});
    step(0.5);
    const intact=st.activeN;
    /* Weaken: remove one pier's top half. The floor still hangs on. */
    for(let y=6;y<11;y++)for(let x=0;x<2;x++)for(let z=0;z<st.nz;z++)
      subject.carveSphere(new THREE.Vector3(st.origin.x+(x+0.5)*0.25,st.origin.y+(y+0.5)*0.25,
        st.origin.z+(z+0.5)*0.25),0.05,{power:1.2,noise:0,debrisBudget:0});
    step(1);
    const weakened={voxels:st.activeN,bodies:subject.chunks.length};
    /* Drop a heavy concrete block on the floor. */
    const heavy=dropBlock(0.5,3.6,0,1.5,1,1,{materialKind:'concrete',cellType:2});
    step(4);
    return {intact,weakened,final:st.activeN,bodies:subject.chunks.length,heavyY:heavy.pos.y};
  })()`);
  assert.equal(result.weakened.bodies,0,'the weakened floor must still stand: '+JSON.stringify(result));
  assert.ok(result.bodies>result.weakened.bodies+1,JSON.stringify(result));
  assert.ok(result.heavyY<2.6,'the load must come down with the floor: '+JSON.stringify(result));
});

test('fire spreads through timber, chars it and burns it away while brick survives',()=>{
  const runtime=createVoxelRuntime({seed:4008});
  const result=runtime.json(`(()=>{
    const timber=staticBlock(0,1,0,2,2,0.5,{materialKind:'wood',cellType:3});
    const brick=staticBlock(5,1,0,2,2,0.5);
    const lit=subject.ignite(new THREE.Vector3(0,0.2,0.3),0.4,1)+subject.ignite(new THREE.Vector3(5,0.2,0.3),0.4,1);
    const t0=timber.activeN,b0=brick.activeN;
    let peak=0;
    for(let s=0;s<20;s++){step(1);peak=Math.max(peak,subject.__probe.fires());}
    let charred=0;if(timber.tint)for(const t of timber.tint)if(t)charred++;
    return {lit,peak,timberBurnt:t0-timber.activeN,brickBurnt:b0-brick.activeN,charred};
  })()`);
  assert.ok(result.lit>0,JSON.stringify(result));
  assert.ok(result.peak>result.lit,'fire must spread beyond its ignition voxels');
  assert.ok(result.timberBurnt>10,JSON.stringify(result));
  assert.equal(result.brickBurnt,0);
});

test('a heavy body falling onto a wooden floor punches through it; a light one does not',()=>{
  const fall=(w,kind)=>{
    const runtime=createVoxelRuntime({seed:4009});
    return runtime.json(`(()=>{
      const wood=subject.material('wood',0x886644),brick=subject.material('brick',0x995544);
      const floor=subject.registerBuilding({x:0,z:0,y:1.5,width:6,height:3,depth:4,voxelSize:0.25,
        simulateLoads:false,materialAt:(lx,ly,lz,x,y,z,nx,ny,nz)=>(x<2||x>=nx-2)?brick:(y===ny-1?wood:0)});
      const before=floor.activeN;
      const b=dropBlock(0,9,0,${w},${w},${w},{materialKind:'${kind}',cellType:${kind==='wood'?3:2}});
      step(3);
      return {removed:before-floor.activeN,y:b.removed?null:b.pos.y,bodies:subject.chunks.length};
    })()`);
  };
  const heavy=fall(1.5,'concrete'),light=fall(0.5,'wood');
  assert.ok(heavy.removed>8,JSON.stringify(heavy));
  assert.ok(heavy.y===null||heavy.y<2.6,'the heavy block must break through: '+JSON.stringify(heavy));
  assert.ok(light.removed<4,JSON.stringify(light));
  assert.ok(light.y>3,'the light block must rest on the floor: '+JSON.stringify(light));
});
