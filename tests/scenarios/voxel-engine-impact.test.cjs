'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {createVoxelRuntime}=require('../support/voxel-runtime.cjs');

test('repeated chips can buckle a loaded column before a round penetrates it',()=>{
  const runtime=createVoxelRuntime({seed:5000});
  const result=runtime.json(`(()=>{
    const responses=[];
    for(const hits of [4,5]){
      const x=hits*4,st=staticBlock(x,4,0,0.25,8,0.25,{simulateLoads:true});
      const point=new THREE.Vector3(x,0.875,0),dir=new THREE.Vector3(1,0,0);
      const mass=st.integrity.total,bond=st.integrity.bondY[0];
      for(let n=0;n<hits;n++)subject.bore(st,point,dir,{power:0.4,radius:0.02,length:0.05});
      const intact=st.activeN===32&&st.integrity.total===mass;
      const strength=st.integrity.bondY[0]/bond;
      step(0.15);
      responses.push({intact,strength,remaining:st.activeN,failures:st.integrity.failures});
    }
    return responses;
  })()`);
  const [light,heavy]=result;
  assert.ok(light.intact&&heavy.intact);
  assert.ok(0<heavy.strength&&heavy.strength<light.strength&&light.strength<1);
  assert.equal(light.remaining,32);
  assert.ok(heavy.failures>0&&heavy.remaining<32,JSON.stringify(result));
});

test('chipping either side of a shared face charges the lost area only once',()=>{
  const runtime=createVoxelRuntime({seed:5002});
  const result=runtime.json(`(()=>{
    const st=staticBlock(0,1,0,2,2,2,{simulateLoads:true}),I=st.integrity;
    const bonds=()=>[I.bondX[0],I.bondY[0],I.bondZ[0]];
    const hit=(x,power,chip)=>subject.carveSphere(new THREE.Vector3(x+0.02,0.875,-0.125),
      0.065,{power,chip,noise:0});
    // The corner voxel contributes one of sixteen faces on each axis.
    const start=bonds();
    hit(-0.125,0.3,0.8);const chipped=bonds();
    hit(0.125,0.3,0.5);const other=bonds();
    hit(0.125,0.3,0.5);const deeper=bonds();
    hit(-0.125,2,1);
    return {start,chipped,other,deeper,cut:bonds()};
  })()`);
  assert.ok(result.chipped.every((v,i)=>v<result.start[i]));
  assert.deepEqual(result.other,result.chipped);
  assert.ok(result.deeper[0]<result.chipped[0]);
  for(let i=0;i<3;i++)assert.ok(Math.abs(result.cut[i]/result.start[i]-15/16)<1e-10);
});

test('an off-centre fracture separates spinning pieces while preserving momentum',()=>{
  const runtime=createVoxelRuntime({seed:5001});
  const result=runtime.json(`(()=>{
    const b=dropBlock(1,20,-2,3,1.5,1.5);
    b.vel.set(2,-4,3);b.angVel.set(1,-2,0.5);step(0.15);
    const origin=b.pos.clone(),w=b.angVel.clone();
    function total(){
      const p=new THREE.Vector3(),L=new THREE.Vector3();
      let energy=0,cells=0;
      for(const a of subject.chunks){
        const mv=a.vel.clone().multiplyScalar(a.mass),r=a.pos.clone().sub(origin);
        const spin=a.angVel.clone().applyMatrix3(new THREE.Matrix3().fromArray(a.invIW).invert());
        p.add(mv);L.add(r.cross(mv)).add(spin);
        energy+=(a.vel.dot(mv)+a.angVel.dot(spin))*0.5;cells+=a.activeN;
      }
      return {p,L,energy,cells};
    }
    const before=total(),strike=origin.clone().add(new THREE.Vector3(1.5,0.1,0.5));
    subject.fractureBody(b,strike,1e6);
    const after=total();
    return {pieces:subject.chunks.length,cells:after.cells-before.cells,
      linear:after.p.distanceTo(before.p),angular:after.L.distanceTo(before.L),
      energy:after.energy-before.energy,spin:subject.chunks.some(a=>a.angVel.distanceTo(w)>0.1)};
  })()`);
  assert.ok(result.pieces>2&&result.spin,JSON.stringify(result));
  assert.equal(result.cells,0);
  assert.ok(result.linear<1e-7&&result.angular<1e-7,JSON.stringify(result));
  assert.ok(result.energy>0&&result.energy<1e5);
});

test('a blast reaches loose rubble through holes and twists the exposed side',()=>{
  const runtime=createVoxelRuntime({seed:5003});
  const result=runtime.json(`(()=>{
    staticBlock(0,1.5,0,0.25,3,3,{materialKind:'metal'});
    const b=dropBlock(1.5,1,0,0.75,1.5,1.5);step(2);
    const fire=()=>{
      b.vel.set(0,0,0);b.angVel.set(0,0,0);
      subject.explode(new THREE.Vector3(-1.5,0.75,0),
        {radius:2,power:0.05,impulse:0.3,fire:0,effects:false,pressure:false});
      return {sleeping:b.sleeping,speed:b.vel.x,spin:b.angVel.y};
    };
    const cut=z=>subject.carveSphere(new THREE.Vector3(0,0.75,z),0.65,{power:5,noise:0});
    const closed=fire();
    cut(0.375);const partial=fire();
    cut(-0.375);const open=fire();
    return {closed,partial,open};
  })()`);
  const {closed,partial,open}=result;
  assert.deepEqual(closed,{sleeping:true,speed:0,spin:0});
  assert.ok(!partial.sleeping&&partial.speed>0&&open.speed>partial.speed,JSON.stringify(result));
  assert.ok(partial.spin>0.1&&Math.abs(open.spin)<partial.spin*0.25,JSON.stringify(result));
});

test('confined pressure respects a zero impulse outside the direct blast radius',()=>{
  const runtime=createVoxelRuntime({seed:5004});
  const result=runtime.json(`(()=>{
    const steel=subject.material('metal',0x999999);
    staticBlock(0,1.5,0,4,3,3,{materialAt:(a,b,c,x,y,z,nx,ny,nz)=>
      x===0||x===nx-1||y===0||y===ny-1||z===0||z===nz-1?steel:0});
    const b=dropBlock(1,1.5,0,0.75,0.75,0.75);step(2);
    const fire=impulse=>{
      subject.explode(new THREE.Vector3(-1,1,0),{power:0.1,radius:0.5,fire:0,effects:false,impulse});
      return {sleeping:b.sleeping,speed:b.vel.x};
    };
    return [fire(0),fire(1)];
  })()`);
  assert.deepEqual(result[0],{sleeping:true,speed:0});
  assert.ok(!result[1].sleeping&&result[1].speed>0);
});
