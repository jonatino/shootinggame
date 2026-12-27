'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {createVoxelRuntime}=require('../support/voxel-runtime.cjs');

test('large wall transfers its clean meshes and exposes the exact cut even across chunk seams',()=>{
  const runtime=createVoxelRuntime({seed:8101});
  const result=runtime.json(`(()=>{
    // The wall starts three courses above ground, on a single breakable stem.
    const pane=subject.material('glass',0x88aacc),brick=subject.material('brick',0x993322);
    const st=staticBlock(0,4.5,0,9,9,0.5,{materialAt:(lx,ly,lz,x,y,z)=>
      y<3?(x===17&&z===0?brick:0):(x>24&&y>24?pane:brick)});
    const initial=new Set(st.inner.children.map(m=>m.geometry));
    const point=(x,y,z)=>new THREE.Vector3(x+0.5,y+0.5,z+0.5).multiplyScalar(st.vs).add(st.origin);
    const cut=(x,y,z)=>subject.carveSphere(point(x,y,z),0.08,{power:1.2,noise:0});
    subject.setBodyFaded(st,true);
    const before=subject.stats().remeshes;
    cut(17,2,0);
    const b=subject.chunks[0];
    const onCut=subject.stats().remeshes-before;
    subject.syncVisuals();
    const reused=b.inner.children.filter(m=>initial.has(m.geometry)).length;
    const restored=b.inner.children.every(m=>m.visible&&m.material.opacity>0.2);
    // Trim two cells where the original grid crossed a render chunk boundary.
    cut(15,16,0);cut(16,16,0);
    subject.syncVisuals();
    function area(body){
      let actual=0,expected=0;
      const a=new THREE.Vector3(),c=new THREE.Vector3(),d=new THREE.Vector3();
      for(const m of body.inner.children){
        const g=m.geometry,p=g.attributes.position,indices=g.index.array;
        for(let i=0;i<indices.length;i+=3){
          a.fromBufferAttribute(p,indices[i]);
          c.fromBufferAttribute(p,indices[i+1]).sub(a);
          d.fromBufferAttribute(p,indices[i+2]).sub(a);
          actual+=c.cross(d).length()/2;
        }
      }
      for(let i=0;i<body.count;i++){
        const p=body.vox[i];if(!p)continue;
        const x=i%body.nx,y=Math.floor(i/body.layer),z=Math.floor(i/body.nx)%body.nz;
        for(const j of [x?i-1:-1,x+1<body.nx?i+1:-1,y?i-body.layer:-1,
          y+1<body.ny?i+body.layer:-1,z?i-body.nx:-1,z+1<body.nz?i+body.nx:-1]){
          if(!body.vox[j]||(p!==pane&&body.vox[j]===pane))expected++;
        }
      }
      return [expected,actual];
    }
    return {onCut,reused,restored,offset:b.oy,areas:[area(st),area(b)]};
  })()`);
  assert.equal(result.onCut,0);
  assert.equal(result.offset,3);
  assert.ok(result.reused>=4,JSON.stringify(result));
  assert.equal(result.restored,true);
  for(const [expected,actual] of result.areas)assert.equal(actual,expected);
});

test('a falling floor immediately loses its static colliders and wakes the cargo above it',()=>{
  const runtime=createVoxelRuntime({seed:8102});
  const result=runtime.json(`(()=>{
    const post=staticBlock(0,1,0,0.5,2,0.5);
    const floor=staticBlock(0,2.125,0,4,0.25,4,{anchorBase:false});
    const cargo=dropBlock(1.2,2.7,0,0.5,0.5,0.5);
    step(2);
    const asleep=cargo.sleeping;
    const geom=floor.inner.children[0].geometry;
    subject.carveSphere(new THREE.Vector3(0,1.9,0),0.48,{power:1.2,only:post,noise:0});
    subject.update(1/60,true);
    const slab=subject.chunks.find(c=>c.st===floor);
    const state={asleep,awake:!cargo.sleeping,remaining:floor.activeN,
      used:floor.collisionChunks.reduce((n,c)=>n+c.used,0),
      moved:slab.inner.children.some(m=>m.geometry===geom)};
    step(1);
    return {...state,height:cargo.pos.y};
  })()`);
  assert.equal(result.asleep,true);
  assert.equal(result.awake,true);
  assert.equal(result.remaining,0);
  assert.equal(result.used,0);
  assert.equal(result.moved,true);
  assert.ok(result.height<2,JSON.stringify(result));
});

test('a loose prop small enough to become chips leaves no static collision box',()=>{
  const runtime=createVoxelRuntime({seed:8109});
  const result=runtime.json(`(()=>{
    const prop=staticBlock(0,2,0,0.5,0.25,0.25,{dynamic:true});
    return {debris:subject.stats().debris,empty:prop.destroyed,boxes:prop.collisionChunks[0].used};
  })()`);
  assert.deepEqual(result,{debris:2,empty:true,boxes:0});
});

test('falling through a hollow frame does not wake unrelated sleeping rubble',()=>{
  const runtime=createVoxelRuntime({seed:8103});
  const result=runtime.json(`(()=>{
    const crate=dropBlock(0,0.5,0,0.5,0.5,0.5);
    step(2);
    const frame=dropBlock(0,1.8,0,3,0.5,3,
      {occupancy:(x,y,z)=>Math.abs(x)>1||Math.abs(z)>1,materialKind:'wood',cellType:3});
    let crossed=false,woken=false;
    for(let i=0;i<45;i++){
      subject.update(1/60);
      if(frame.minY<crate.maxY)crossed=true;
      if(!crate.sleeping)woken=true;
    }
    return {crossed,woken};
  })()`);
  assert.deepEqual(result,{crossed:true,woken:false});
});

test('fire stays on its original timber cell through a break and continues burning',()=>{
  const runtime=createVoxelRuntime({seed:8104});
  const result=runtime.json(`(()=>{
    const beam=staticBlock(0,1.5,0,0.25,3,0.25,{materialKind:'wood',cellType:3});
    subject.ignite(new THREE.Vector3(0,2.625,0),0.08,1);
    step(0.2);
    const f=subject.fires[0],age=f.age;
    subject.carveSphere(new THREE.Vector3(0,1.125,0),0.08,{noise:0,power:1.2});
    const b=subject.chunks[0];
    step(0.2);
    return {tracked:f.body===b,age:f.age-age,cell:f.index,alive:!!b.vox[f.index],
      old:beam.fireCount,active:b.fireCount};
  })()`);
  assert.ok(result.tracked&&result.alive&&result.age>0,JSON.stringify(result));
  assert.equal(result.cell,5);
  assert.equal(result.old,0);
  assert.equal(result.active,1);
});

test('dirty mesh work is bounded per presentation and repeated hits coalesce',()=>{
  const runtime=createVoxelRuntime({seed:8105});
  const deltas=runtime.json(`(()=>{
    const walls=Array.from({length:48},(_,n)=>staticBlock(n*2,0.5,0,1,1,1));
    const before=subject.stats().remeshes;
    for(const b of walls)for(const y of [0.375,0.625,0.875])
      subject.carveSphere(new THREE.Vector3(b.origin.x+0.125,y,0.375),0.08,
        {power:1.2,noise:0,only:b});
    const diffs=[subject.stats().remeshes-before];
    for(let i=0;i<3;i++){subject.syncVisuals();diffs.push(subject.stats().remeshes-before);}
    return diffs;
  })()`);
  assert.deepEqual(deltas,[0,32,48,48]);
});

test('a sliced body shrinks its bounds and retains its remaining cells in world space',()=>{
  const runtime=createVoxelRuntime({seed:8106});
  const result=runtime.json(`(()=>{
    const b=dropBlock(0,20,0,0.25,4,0.25);
    const bottom=b.minY,top=b.maxY;
    subject.carveSphere(new THREE.Vector3(0,bottom+0.375,0),0.36,{power:1.2,noise:0});
    return {n:b.activeN,bottom:b.minY-bottom,top:b.maxY-top};
  })()`);
  assert.deepEqual(result,{n:13,bottom:0.75,top:0});
});

test('one blast gives freshly detached sections the same impulse as loose sections',()=>{
  const runtime=createVoxelRuntime({seed:8107});
  const result=runtime.json(`(()=>{
    // Cut a glass stem under a short, heavy lintel. The second lintel is
    // released first so it receives just the ordinary loose-body pulse.
    const glass=subject.material('glass',0x888888),steel=subject.material('metal',0x666666);
    const launch=(x,loose)=>{
      staticBlock(x,1,0,1.25,2,0.25,{materialAt:(a,b,c,X,Y)=>Y>=5?steel:(X===2?glass:0)});
      const p=new THREE.Vector3(x,0.625,0);
      if(loose)subject.carveSphere(p,0.2,{power:0.2,noise:0});
      subject.explode(p,{power:0.2,impulse:0.1,radius:0.8,fire:0,pressure:false,effects:false});
      return subject.chunks.at(-1).vel.y;
    };
    return [launch(0,false),launch(10,true)];
  })()`);
  assert.ok(result[0]>0&&result[0]<30,JSON.stringify(result));
  assert.ok(Math.abs(result[0]-result[1])<1e-6,JSON.stringify(result));
});

test('debris uploads only live instances and keeps colours unchanged during flight',()=>{
  const runtime=createVoxelRuntime({seed:8108});
  const result=runtime.json(`(()=>{
    const mesh=subject.debrisMesh;
    subject.emitDebris(new THREE.Vector3(0,10,0),new THREE.Vector3(3,1,0),0.1);
    step(1/60);
    const initial=mesh.instanceColor.version,x=mesh.instanceMatrix.array[12];
    step(1/60);
    return {initial,after:mesh.instanceColor.version,moved:mesh.instanceMatrix.array[12]>x,
      matrixFloats:mesh.instanceMatrix.updateRange.count,colorFloats:mesh.instanceColor.updateRange.count};
  })()`);
  assert.equal(result.after,result.initial);
  assert.equal(result.moved,true);
  assert.equal(result.matrixFloats,16);
  assert.equal(result.colorFloats,3);
});
