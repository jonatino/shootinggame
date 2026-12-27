'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {createVoxelRuntime}=require('../support/voxel-runtime.cjs');

test('sprite drag survives compaction, slot reuse and time changes without redundant uploads',()=>{
  const runtime=createVoxelRuntime({seed:8103});
  const result=runtime.json(`(()=>{
    const p=subject.__probe,pool=p.createSpritePool(66,false);
    const emit=(life,drag)=>p.emitSprite(pool,0,0,0,3,0,0,1,0,life,1,1,1,1,drag,0);
    for(let i=0;i<65;i++)emit(0.001,1);
    emit(5,1.73);
    const check=dt=>{
      const expected=Array.from(pool.vx,(v,i)=>Math.fround(v*Math.exp(-pool.drag[i]*dt)));
      p.stepSprites(pool,dt);
      for(let i=0;i<pool.count;i++)if(pool.vx[i]!==expected[i])throw Error('drag mismatch at '+i);
      p.refreshSprites(pool);
      const version=pool.stream.version;
      p.refreshSprites(pool);
      if(pool.stream.version!==version)throw Error('duplicate sprite upload');
      return pool.mesh.geometry.instanceCount;
    };
    const counts=[check(1/60),check(1/60)];
    for(let i=0;i<66;i++)emit(5,2.2+i*0.04);
    p.refreshSprites(pool);
    counts.push(pool.mesh.geometry.instanceCount,check(1/60),check(1/120));
    return counts;
  })()`);
  assert.deepEqual(result,[1,1,66,66,66]);
});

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
        for(let i=0;i<g.index.count;i+=3){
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

test('batched layers keep their triangles, tint and normals through a partial release',()=>{
  function replay(batch){
    const runtime=createVoxelRuntime({seed:8110});
    runtime.context.batch=batch;
    return runtime.json(`(()=>{
      const brick=subject.material('brick',0xa06040),glass=subject.material('glass',0x99ccff);
      const st=staticBlock(0,4,0,8,8,0.5,{materialAt:(a,b,c,x,y,z)=>
        y<3?(x===8&&z===0?brick:0):x>23&&y>17?glass:brick});
      if(batch)subject.settleWorld(0);
      function triangles(body){
        const out=[];
        for(const m of body.inner.children){
          const g=m.geometry,attrs=g.attributes;
          for(let i=0;i<g.index.count;i+=3){
            let tri=m.material.opacity+' '+m.visible;
            for(let v=i;v<i+3;v++){
              const k=g.index.array[v]*3;
              for(const a of [attrs.position,attrs.normal,attrs.color])
                tri+=' '+a.array.subarray(k,k+3).join(',');
            }
            out.push(tri);
          }
        }
        return out.sort();
      }
      const draws=st.inner.children.length,before=triangles(st);
      subject.setBodyFaded(st,true);
      const faded=triangles(st);
      subject.carveSphere(new THREE.Vector3(-1.875,0.625,-0.125),0.08,{noise:0,power:1.2});
      subject.syncVisuals();
      const b=subject.chunks[0];
      const indices=Array.from(b.occupied.subarray(0,b.indexCount));
      const aligned=indices.length===b.activeN&&indices.every((i,k)=>b.vox[i]&&(!k||i>indices[k-1]));
      return {draws,before,faded,aligned,standing:triangles(st),falling:triangles(b)};
    })()`);
  }
  const plain=replay(false),packed=replay(true);
  assert.ok(packed.draws<plain.draws);
  assert.ok(packed.aligned&&packed.falling.length>0&&packed.standing.length>0);
  assert.deepEqual({...packed,draws:plain.draws},plain);
});

test('consecutive edits reuse GPU buffers and draw only the current surface',()=>{
  const runtime=createVoxelRuntime({seed:8111});
  const result=runtime.json(`(()=>{
    const st=staticBlock(0,2,0,4,4,0.25);
    function cut(x){
      subject.carveSphere(new THREE.Vector3(x,3.875,0),0.08,{power:1,noise:0});
      subject.syncVisuals();
      return st.inner.children[0].geometry;
    }
    const a=cut(-0.875),position=a.attributes.position,index=a.index;
    const version=position.version;
    const b=cut(-0.625);
    return {same:a===b&&position===b.attributes.position&&index===b.index,
      fresh:position.version>version,vertices:position.count,slots:position.array.length/3,
      size:position.updateRange.count,indexSize:index.updateRange.count,indices:index.count,
      inRange:index.array.subarray(0,index.count).every(i=>i<position.count)};
  })()`);
  assert.ok(result.same&&result.fresh&&result.inRange,JSON.stringify(result));
  assert.ok(result.slots>result.vertices);
  assert.equal(result.size,result.vertices*3);
  assert.equal(result.indexSize,result.indices);
});

test('an edited wall can expose more faces after batching tightens its vertex buffer',()=>{
  const runtime=createVoxelRuntime({seed:8113});
  const result=runtime.json(`(()=>{
    const wall=staticBlock(0,2,0,8,4,0.25);
    function cut(x,y){
      subject.carveSphere(new THREE.Vector3(x,y,0),0.08,{power:1,noise:0});
      subject.syncVisuals();
    }
    for(let j=0;j<5;j++)cut(-3.625+j*0.75,3.875);
    subject.settleWorld(0);
    const part=wall.renderChunks[0],before=part.opaque.geometry;
    const packed=!!part.batch,capacity=before.attributes.position.array.length/3;
    const indexCapacity=before.index.array.length;
    cut(-3.625,3.375);
    const after=part.opaque.geometry;
    return {packed,grew:after.attributes.position.count>capacity,
      indicesFit:after.index.count<=indexCapacity,edited:wall.activeN};
  })()`);
  assert.deepEqual(result,{packed:true,grew:true,indicesFit:true,edited:506});
});

test('an intact floor carries its entire batch when its support fails',()=>{
  const runtime=createVoxelRuntime({seed:8112});
  const result=runtime.json(`(()=>{
    const post=staticBlock(0,1,0,0.5,2,0.5);
    const floor=staticBlock(0,2.125,0,8,0.25,8,{anchorBase:false});
    step(0.1);subject.settleWorld(0);
    const mesh=floor.inner.children[0],geometry=mesh.geometry;
    const parts=floor.renderChunks.filter(c=>c&&c.batch).length;
    subject.setBodyFaded(floor,true);
    subject.carveSphere(new THREE.Vector3(0,1.9,0),0.48,{power:1.2,only:post,noise:0});
    step(1/60);
    const b=subject.chunks.find(c=>c.st===floor);
    const intact=b.inner.children.length===1&&mesh.parent===b.inner&&mesh.geometry===geometry;
    subject.carveSphere(new THREE.Vector3(-2.125,b.pos.y,-2.125),0.1,{power:1,only:b,noise:0});
    subject.syncVisuals();
    return {parts,intact,opaque:mesh.material.opacity===1,separate:b.inner.children.length,
      old:floor.inner.children.length,voxels:b.activeN};
  })()`);
  assert.deepEqual(result,{parts:4,intact:true,opaque:true,separate:4,old:0,voxels:1023});
});

test('a local cut in a falling section preserves its bridge until the last supporting cell breaks',()=>{
  const runtime=createVoxelRuntime({seed:8120});
  const result=runtime.json(`(()=>{
    const material=subject.material('brick',0x995544);
    const b=dropBlock(0,18,0,8.25,8.25,0.5,{materialAt:(a,c,d,x,y,z)=>
      x!==16||y===16&&z===0?material:0});
    function cut(x,y,z){
      const p=new THREE.Vector3((x+0.5)*b.vs,(y+0.5)*b.vs,(z+0.5)*b.vs)
        .sub(b.com).applyQuaternion(b.q).add(b.pos);
      subject.carveSphere(p,0.08,{only:b,power:1.2,noise:0});
    }
    const initial=b.activeN;
    cut(6,6,0);
    const local=[subject.chunks.length,b.activeN];
    cut(16,16,0);
    return {initial,local,split:subject.chunks.map(c=>c.activeN).sort((a,b)=>a-b)};
  })()`);
  assert.deepEqual(result,{initial:2113,local:[1,2112],split:[1055,1056]});
});

test('glass on a moving grid draws in the original order through edits and camera fades',()=>{
  const runtime=createVoxelRuntime({seed:8121});
  const result=runtime.json(`(()=>{
    const glass=subject.material('glass',0x92b9cd),brick=subject.material('brick',0xaa7755);
    const b=dropBlock(0,14,0,8,8,0.25,{materialAt:(a,c,d,x,y,z)=>y%4===0?brick:glass});
    function check(){
      subject.syncVisuals();subject.prepareDraws();
      const panes=b.renderChunks.filter(e=>e&&e.glass).map(e=>e.glass).sort((a,c)=>a.id-c.id);
      const merged=b.windows.geometry;
      let vertex=0,index=0;
      for(const pane of panes){
        if(pane.visible)return false;
        const g=pane.geometry;
        for(const key of ['position','normal','color']){
          const src=g.attributes[key],dst=merged.attributes[key];
          for(let i=0;i<src.count*3;i++)if(src.array[i]!==dst.array[vertex*3+i])return false;
        }
        for(let i=0;i<g.index.count;i++)if(g.index.array[i]+vertex!==merged.index.array[index++])return false;
        vertex+=g.attributes.position.count;
      }
      return b.windows.visible&&vertex===merged.attributes.position.count&&index===merged.index.count;
    }
    function cutFrame(x){
      const p=new THREE.Vector3((x+0.5)*b.vs,4.5*b.vs,b.vs/2)
        .sub(b.com).applyQuaternion(b.q).add(b.pos);
      subject.carveSphere(p,0.08,{noise:0,power:1.2,only:b});
    }
    cutFrame(4);
    const initial=check();
    const old=b.windows,version=old.geometry.index.version;
    subject.setBodyFaded(b,true);
    const hidden=b.inner.children.every(m=>m.material.opacity!==0.38||!m.visible);
    subject.setBodyFaded(b,false);
    for(let i=0;i<15;i++)subject.prepareDraws();
    const stable=b.windows===old&&old.geometry.index.version===version;
    const packed=b.renderChunks.some(e=>e&&e.batch);
    cutFrame(8);
    const edited=check();
    let enclosed=true;
    for(const mesh of b.inner.children){
      const g=mesh.geometry,s=g.boundingSphere,p=g.attributes.position,v=new THREE.Vector3();
      for(let i=0;i<p.count;i++)if(v.fromBufferAttribute(p,i).distanceTo(s.center)>s.radius+1e-6)enclosed=false;
    }
    return {initial,hidden,stable,packed,edited,enclosed,count:b.activeN};
  })()`);
  assert.deepEqual(result,{initial:true,hidden:true,stable:true,packed:true,edited:true,enclosed:true,count:1022});
});

test('damage after an interpolation frame invalidates the prepared contact samples',()=>{
  function replay(prepare){
    const runtime=createVoxelRuntime({seed:8122});
    runtime.context.prepare=prepare;
    return runtime.json(`(()=>{
      const b=dropBlock(0,1.5,0,4,2,2);
      function cut(x){
        const p=new THREE.Vector3((x+0.5)*b.vs,0.125,0.125).sub(b.com)
          .applyQuaternion(b.q).add(b.pos);
        subject.carveSphere(p,0.08,{noise:0,power:1.2,only:b});
      }
      cut(1);
      subject.update(1/120,true);
      subject.syncVisuals(prepare?performance.now():undefined);
      const ready=!b.pointsDirty;
      cut(14);
      const invalidated=b.pointsDirty;
      step(1);
      return {ready,invalidated,points:Array.from(b.points.subarray(0,b.pointCount*3)),
        pose:[...b.pos.toArray(),...b.q.toArray()],contacts:subject.stats().contacts};
    })()`);
  }
  const lazy=replay(false),prepared=replay(true);
  assert.ok(!lazy.ready&&prepared.ready&&prepared.invalidated&&prepared.points.length>0);
  assert.deepEqual({...lazy,ready:true},prepared);
});

test('preparing contacts preserves the live solve and rejects intervening impulses and cuts',()=>{
  function replay(stage){
    const runtime=createVoxelRuntime({seed:8123});
    return runtime.json(`(()=>{
      const floor=staticBlock(0,0.25,0,4,0.5,4);
      const a=dropBlock(0,1.3,0,1,1,1),b=dropBlock(0.1,2.6,0,1,1,1);
      step(0.35);
      const probe=subject.__probe;
      const state=()=>({contacts:probe.contacts(),bodies:subject.chunks.map(m=>
        [m.pos.toArray(),m.vel.toArray(),m.q.toArray(),m.angVel.toArray(),m.sleeping,m.contactCount])});
      const states=[],invalidated=[];
      for(let i=0;i<40;i++){
        const before=JSON.stringify(state());
        if(${stage}){
          probe.stageContacts();
          if(!probe.contactsCurrent()||JSON.stringify(state())!==before)throw Error('staging changed the previous step');
        }
        if(i===3)b.vel.x+=1.5;
        if(i===5)a.angVel.z+=0.4;
        if(i===8)subject.carveSphere(new THREE.Vector3(0.125,0.375,0.125),0.15,{only:floor,power:1.2,noise:0});
        if(i===12)subject.carveSphere(b.pos,0.3,{only:b,power:1.2,noise:0});
        if(${stage}&&!probe.contactsCurrent())invalidated.push(i);
        subject.update(1/60);
        states.push(state());
      }
      return {states,invalidated};
    })()`);
  }
  const baseline=replay(false),staged=replay(true);
  assert.ok(baseline.states.some(s=>s.contacts.length>0));
  assert.deepEqual(staged.invalidated,[3,5,8,12]);
  assert.deepEqual(staged.states,baseline.states);
});

test('a wall edit resamples static supports and preserves valid moving pairs in solver order',()=>{
  function replay(stage){
    const runtime=createVoxelRuntime({seed:8128,allowSleep:false});
    return runtime.json(`(()=>{
      const floor=staticBlock(0,0.25,0,4,0.5,4);
      dropBlock(0,1.3,0,1,1,1);
      dropBlock(0.1,2.6,0,1,1,1);
      step(0.35);
      const probe=subject.__probe,frames=[];
      let reused=0;
      for(let i=0;i<16;i++){
        if(${stage})probe.stageContacts();
        const pairs=probe.stagedPairs();
        if(i%2===0){
          const pt=new THREE.Vector3((i%4-1.5)*0.25,0.375,((i>>2)-1.5)*0.25);
          subject.carveSphere(pt,0.1,{only:floor,power:1.2,noise:0});
          if(probe.contactsCurrent())throw Error('support edit was not detected');
        }
        subject.update(1/60);
        const live=probe.livePairs();
        if(i%2===0&&pairs.length&&pairs.every((p,j)=>live[j]===p))reused++;
        frames.push([probe.contacts(),subject.chunks.map(b=>[
          b.pos.toArray(),b.q.toArray(),b.vel.toArray(),b.angVel.toArray(),b.sleeping
        ])]);
      }
      return {frames,reused};
    })()`);
  }
  const reference=replay(false),prepared=replay(true);
  assert.ok(prepared.reused>0);
  assert.deepEqual(prepared.frames,reference.frames);
});

test('a second fracture reuses aligned surfaces on a moving grid with a nonzero origin',()=>{
  const runtime=createVoxelRuntime({seed:8124});
  const result=runtime.json(`(()=>{
    const brick=subject.material('brick',0x994433);
    // The floating wall has margins in its source grid and a one-cell bridge.
    const b=dropBlock(0,9,0,30,6.5,0.25,{materialAt:(lx,ly,lz,x,y)=>
      x>=19&&y>=2&&(x!==67||y===10)?brick:0});
    subject.syncVisuals();
    const original=new Set(b.renderChunks.filter(e=>e&&e.opaque).map(e=>e.opaque));
    const p=new THREE.Vector3(67.5-b.ox,10.5-b.oy,0.5).multiplyScalar(b.vs)
      .sub(b.com).applyQuaternion(b.q).add(b.pos);
    subject.carveSphere(p,0.08,{only:b,power:1.2,noise:0});
    subject.syncVisuals();subject.prepareDraws();
    const pieces=subject.chunks.map(piece=>{
      let reused=0,area=0;
      for(const e of piece.renderChunks){
        if(!e||!e.opaque)continue;
        if(original.has(e.opaque))reused++;
        const g=e.opaque.geometry,p=g.attributes.position,indices=g.index.array;
        const a=new THREE.Vector3(),c=new THREE.Vector3(),d=new THREE.Vector3();
        for(let i=0;i<g.index.count;i+=3){
          a.fromBufferAttribute(p,indices[i]);
          c.fromBufferAttribute(p,indices[i+1]).sub(a);
          d.fromBufferAttribute(p,indices[i+2]).sub(a);
          area+=c.cross(d).length()/2;
        }
      }
      return {cells:piece.activeN,reused,area,visible:piece.inner.children.length};
    });
    return {origin:[b.ox,b.oy],pieces};
  })()`);
  assert.deepEqual(result.origin,[19,2]);
  assert.equal(result.pieces.length,2);
  for(const [i,width] of [52,48].entries()){
    const p=result.pieces[i];
    assert.equal(p.cells,width*24);
    assert.equal(p.area,2*(width*24+width+24));
    assert.ok(p.reused>0&&p.visible>0);
  }
});

test('a crowded interpolation frame stages the next solve only when it has time',()=>{
  const runtime=createVoxelRuntime({seed:8125});
  const result=runtime.json(`(()=>{
    for(let x=0;x<24;x++)staticBlock(2*x,1.5,0,1,1,1,{anchorBase:false});
    for(let i=0;i<45&&subject.stats().contacts<64;i++)subject.update(1/60);
    const probe=subject.__probe;
    subject.update(1/120,true);
    subject.syncVisuals(performance.now()-10);
    const late=probe.contactsCurrent();
    subject.syncVisuals(performance.now());
    const ready=probe.contactsCurrent();
    subject.update(1/120);
    return {late,ready,afterSolve:probe.contactsCurrent()};
  })()`);
  assert.deepEqual(result,{late:false,ready:true,afterSolve:false});
});

test('row floods match six-neighbor connectivity through bit 31 and defer equal splits',()=>{
  const runtime=createVoxelRuntime({seed:8126});
  const probe=runtime.evaluate('subject.__probe.majorityRemainder');
  const nx=18,ny=12,nz=32,layer=nx*nz;
  let seed=8126;
  for(let trial=0;trial<24;trial++){
    const vox=new Uint8Array(layer*ny),occupied=[];
    for(let i=0;i<vox.length;i++){
      const x=i%nx,y=Math.floor(i/layer),z=Math.floor(i/nx)%nz;
      // Include disconnected equal halves, a bridge at the sign bit,
      // disconnected chips and irregular caves.
      seed=(Math.imul(seed,1664525)+1013904223)>>>0;
      if(trial===0?x!==8&&x!==9:trial===1?x!==8||z===31&&y===5:seed/2**32>0.28){
        vox[i]=1;occupied.push(i);
      }
    }
    const actual=probe({nx,ny,nz,layer,vox,occupied,indexCount:occupied.length,activeN:occupied.length});
    if(!trial){assert.equal(actual,null);continue;}
    if(trial===1)assert.equal(actual.left,0);
    if(!actual)continue; // No strict majority proved, so the engine runs its ordered flood.
    const seedCell=occupied[occupied.length>>1];
    const reached=new Set([seedCell]);
    for(const i of reached){
      const x=i%nx,z=Math.floor(i/nx)%nz;
      for(const j of [x?i-1:-1,x+1<nx?i+1:-1,z?i-nx:-1,z+1<nz?i+nx:-1,i-layer,i+layer])
        if(vox[j])reached.add(j);
    }
    const expected=occupied.filter(i=>!reached.has(i));
    assert.equal(actual.left,expected.length);
    assert.deepEqual(Array.from(actual.cells),expected);
  }
});

test('releasing full-width upper floors leaves a separate anchored shaft in place',()=>{
  const runtime=createVoxelRuntime({seed:8127});
  const result=runtime.json(`(()=>{
    const brick=subject.material('brick',0x884422);
    const st=staticBlock(0,2,0,6,4,2,{materialAt:(lx,ly,lz,x,y,z)=>{
      if(y===0||x===16&&z===4)return brick;
      if(y===1)return x===4&&z===4?brick:0;
      return Math.abs(x-16)<=1&&Math.abs(z-4)<=1?0:brick;
    }});
    const p=st.origin.clone().add(new THREE.Vector3(4.5,1.5,4.5).multiplyScalar(st.vs));
    subject.carveSphere(p,0.08,{only:st,noise:0,power:1.2});
    const b=subject.chunks[0];
    return {base:st.activeN,released:b.activeN,
      anchored:!!st.vox[15*st.layer+4*st.nx+16],hole:!b.vox[4*b.nx+16]};
  })()`);
  assert.deepEqual(result,{base:24*8+15,released:(24*8-9)*14,anchored:true,hole:true});
});

test('a slab with overlapping courses keeps the stump and transfers tint and damage exactly',()=>{
  const runtime=createVoxelRuntime({seed:8131});
  const result=runtime.json(`(()=>{
    const brick=subject.material('brick',0x884422);
    const st=staticBlock(0,2,0,6,4,2,{materialAt:(lx,ly,lz,x,y,z)=>{
      if(!y||x===12&&z===4&&y<=3)return brick;
      if(y===1)return x===4&&z===4?brick:0;
      if(y<=4&&Math.abs(x-12)<=1&&Math.abs(z-4)<=1)return 0;
      return brick;
    }});
    const cut=st.layer+4*st.nx+4;
    st.tint=new Uint8Array(st.count);
    st.dmg=new Uint8Array(st.count);
    for(let i=0;i<st.count;i++)if(st.vox[i]){
      st.tint[i]=i%5;st.dmg[i]=i%91;
    }
    const before=[st.vox.slice(),st.tint.slice(),st.dmg.slice()];
    const p=st.origin.clone().add(new THREE.Vector3(4.5,1.5,4.5).multiplyScalar(st.vs));
    subject.carveSphere(p,0.08,{only:st,noise:0,power:1.2});
    const b=subject.chunks[0];
    let errors=0;
    for(let i=0;i<st.count;i++){
      const j=i-2*st.layer,stump=i%st.layer===4*st.nx+12&&i<4*st.layer;
      for(const [k,name] of ['vox','tint','dmg'].entries()){
        const expected=i===cut?0:before[k][i];
        if(st[name][i]!==((j<0||stump)?expected:0))errors++;
        if(j>=0&&b[name][j]!==(!stump?expected:0))errors++;
      }
    }
    return {base:st.activeN,pieces:subject.chunks.length,released:b.activeN,errors};
  })()`);
  assert.deepEqual(result,{base:24*8+3,pieces:1,released:14*24*8-3*9,errors:0});
});

test('interpolated chip uploads merge adjacent additions until Three consumes them',()=>{
  const runtime=createVoxelRuntime({seed:8132});
  const result=runtime.json(`(()=>{
    const mesh=subject.debrisMesh,attrs=[mesh.instanceMatrix,mesh.instanceColor];
    const add=()=>{
      subject.emitDebris(new THREE.Vector3(1,3,2),new THREE.Vector3(),0.1);
      subject.syncVisuals();
    };
    const ranges=()=>attrs.map(a=>[a.updateRange.offset,a.updateRange.count]);
    add();add();add();
    for(const a of attrs)a.updateRange.count=-1;
    add();const first=ranges();
    add();const both=ranges();
    for(const a of attrs)a.updateRange.count=-1;
    subject.update(1/60);
    return {first,both,stepped:ranges()};
  })()`);
  assert.deepEqual(result.first,[[48,16],[9,3]]);
  assert.deepEqual(result.both,[[48,32],[9,6]]);
  assert.deepEqual(result.stepped,[[0,80],[9,-1]]);
});

test('irregular fracture partitions keep ordered payloads and match a full surface rebuild',()=>{
  const runtime=createVoxelRuntime({seed:8133});
  const result=runtime.json(`(()=>{
    const glass=subject.material('glass',0x99bbcc),brick=subject.material('brick',0xaa4422);
    const grid=subject.registerBuilding({x:0,y:15,z:0,width:16,height:7,depth:5,
      voxelSize:0.25,dynamic:true,simulateLoads:false,
      materialAt:(lx,ly,lz,x,y,z)=>z===0&&y%6===2?glass:brick});
    grid.tint=new Uint8Array(grid.count);
    grid.dmg=new Uint8Array(grid.count);
    for(let i=0;i<grid.count;i++){
      grid.tint[i]=i%7;grid.dmg[i]=i%127;
    }
    const drain=()=>{
      for(let i=0;i<20&&subject.chunks.some(b=>b.renderDirty.length);i++)subject.syncVisuals();
      subject.prepareDraws();
    };
    subject.__probe.invalidateSurfaces(grid);drain();
    const before=grid.vox.slice();
    subject.fractureBody(grid,grid.pos.clone(),4e7);
    drain();
    let errors=0,large=0;
    for(const b of subject.chunks){
      if(b.activeN>=1024)large++;
      if(b.indexCount!==b.activeN||b.renderDirty.length)errors++;
      let last=-1;
      for(let k=0;k<b.indexCount;k++){
        const j=b.occupied[k],x=j%b.nx,y=Math.floor(j/b.layer),z=Math.floor(j/b.nx)%b.nz;
        const i=((y+b.oy)*grid.nz+z+b.oz)*grid.nx+x+b.ox;
        if(j<=last||!b.vox[j]||b.vox[j]!==before[i]||b.tint[j]!==i%7||b.dmg[j]!==i%127)errors++;
        before[i]=0;last=j;
      }
    }
    // Compare active attribute ranges, including the diagonal indices
    // selected by ambient occlusion, ignoring spare buffer capacity.
    const snapshot=()=>subject.chunks.map(b=>b.renderChunks.map(e=>
      ['opaque','glass'].map(key=>{
        if(!e||!e[key])return null;
        const g=e[key].geometry,a=g.attributes;
        return [a.position,a.normal,a.color,g.index].map(attr=>
          attr.array.slice(0,attr.count*attr.itemSize));
      })));
    const partial=snapshot();
    for(const b of subject.chunks)subject.__probe.invalidateSurfaces(b);
    drain();
    const full=snapshot();
    for(let k=0;k<full.length;k++)for(let ci=0;ci<full[k].length;ci++)for(let t=0;t<2;t++){
      const a=partial[k][ci][t],b=full[k][ci][t];
      if(!a||!b){if(a!==b)errors++;continue;}
      if(a.some((v,i)=>v.length!==b[i].length||v.some((n,j)=>n!==b[i][j])))errors++;
    }
    return {errors,large,missing:before.filter(Boolean).length,debris:subject.stats().debris};
  })()`);
  assert.ok(result.large>=2);
  assert.equal(result.missing,result.debris);
  assert.equal(result.errors,0);
});

test('a late solve can borrow one mesh pass without starving later edits',()=>{
  const runtime=createVoxelRuntime({seed:8134});
  const result=runtime.json(`(()=>{
    const b=staticBlock(0,2,0,40,4,16);
    const probe=subject.__probe,initial=subject.stats().remeshes;
    probe.invalidateSurfaces(b);
    // The first pass has 0.75 ms left. A second, even later one must
    // still rebuild queued geometry before we get a full frame again.
    subject.syncVisuals(performance.now()-3.65);
    const first=subject.stats().remeshes-initial;
    subject.syncVisuals(performance.now()-9);
    const second=subject.stats().remeshes-initial;
    subject.syncVisuals(performance.now());
    const recovered=subject.stats().remeshes-initial;
    probe.invalidateSurfaces(b);
    subject.syncVisuals(performance.now());
    return {first,second,recovered,total:b.renderChunks.length,
      next:subject.stats().remeshes-initial-recovered};
  })()`);
  assert.equal(result.first,0);
  assert.ok(result.second>0);
  assert.ok(result.total>32);
  assert.equal(result.recovered,result.total);
  assert.equal(result.next,32);
});

test('point runs retain boundary contacts and source order through a partial final run',()=>{
  const runtime=createVoxelRuntime({seed:8135});
  const overlap=runtime.evaluate('subject.__probe.pointOverlap');
  for(const n of [1,15,16,17,95,96,101,959,960]){
    const points=new Float32Array(n*3);
    const expected=[];
    for(let i=0;i<n;i++){
      const x=i===n-1?1:i<32?-4:i%5-2;
      const y=i===n-1?-2:i%7-3,z=i===n-1?3:i%9-4;
      points.set([x,y,z],i*3);
      if(Math.abs(x)<=1&&Math.abs(y)<=2&&Math.abs(z)<=3)expected.push(i*3);
    }
    for(const runs of [false,true])assert.deepEqual(Array.from(overlap(points,runs)),expected);
  }
});
