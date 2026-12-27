'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {createVoxelRuntime}=require('../support/voxel-runtime.cjs');

test('a tool removes only materials softer than its power and chips harder ones',()=>{
  const runtime=createVoxelRuntime({seed:3001});
  const result=runtime.json(`(()=>{
    const kinds=['wood','glass','brick','concrete','metal'];
    const out={};
    kinds.forEach((kind,n)=>{
      const st=staticBlock(n*3,1,0,1,2,0.5,{materialKind:kind,cellType:kind==='glass'?4:1});
      const before=st.activeN;
      subject.bore(st,new THREE.Vector3(n*3,1.1,0.26),new THREE.Vector3(0,0,-1),
        {power:0.3,radius:0.08,length:0.4,maxVoxels:4});
      let chipped=0;if(st.dmg)for(const v of st.dmg)if(v)chipped++;
      out[kind]={removed:before-st.activeN,chipped};
    });
    /* Sustained small-arms fire eventually breaks brick. */
    const brick=staticBlock(30,1,0,1,2,0.5);
    const start=brick.activeN;let shots=0;
    while(brick.activeN===start&&shots<60){
      subject.bore(brick,new THREE.Vector3(30.05,1.1,0.26),new THREE.Vector3(0,0,-1),
        {power:0.3,radius:0.08,length:0.4,maxVoxels:4});shots++;
    }
    out.brickShots=shots;
    return out;
  })()`);
  assert.ok(result.wood.removed>0&&result.glass.removed>0,JSON.stringify(result));
  for(const kind of ['brick','concrete','metal']){
    assert.equal(result[kind].removed,0,`${kind} must resist a 0.3-power round`);
    assert.ok(result[kind].chipped>0,`${kind} must record chip damage`);
  }
  assert.ok(result.brickShots>2&&result.brickShots<40,JSON.stringify(result));
});

test('explosion craters shrink with material hardness and scorch the surviving rim',()=>{
  const runtime=createVoxelRuntime({seed:3002});
  const result=runtime.json(`(()=>{
    const kinds=['glass','wood','brick','concrete','metal','heavy'];
    const out=[];
    kinds.forEach((kind,n)=>{
      const st=staticBlock(n*8,1.5,0,3,3,3,{materialKind:kind,cellType:kind==='glass'?4:1});
      const before=st.activeN;
      /* The crater alone: no confined blast wave or rim ejecta. */
      subject.explode(new THREE.Vector3(n*8,1.5,1.5),{radius:1.6,power:1,fire:0,effects:false,pressure:false});
      let scorched=0;if(st.tint)for(const t of st.tint)if(t)scorched++;
      out.push({kind,removed:before-st.activeN,scorched});
    });
    return out;
  })()`);
  /* Glass shatters whole panes, so it is at least as large as timber. */
  assert.ok(result[0].removed>=result[1].removed,JSON.stringify(result));
  for(let i=2;i<result.length;i++)
    assert.ok(result[i].removed<result[i-1].removed,JSON.stringify(result));
  assert.ok(result[0].removed>40,JSON.stringify(result));
  assert.ok(result.at(-1).removed<result[0].removed/4,JSON.stringify(result));
  for(const r of result.slice(1))assert.ok(r.scorched>0,`${r.kind} rim must be scorched`);
});

test('merged colliders always match voxel occupancy without growing the collider pool',()=>{
  const runtime=createVoxelRuntime({seed:3003});
  const result=runtime.json(`(()=>{
    const st=staticBlock(0,2,0,4,4,4);
    const check=()=>{
      const boxesFor=[];
      for(const chunk of subject.__probe.collisionChunks(st)){
        if(!chunk)continue;
        for(let k=0;k<chunk.used;k++)boxesFor.push(chunk.boxes[k]);
      }
      const p=new THREE.Vector3();
      let uncovered=0,overlapped=0,emptyCovered=0;
      for(let i=0;i<st.count;i++){
        const x=i%st.nx,z=Math.floor(i/st.nx)%st.nz,y=Math.floor(i/(st.nx*st.nz));
        p.set(st.origin.x+(x+0.5)*st.vs,st.origin.y+(y+0.5)*st.vs,st.origin.z+(z+0.5)*st.vs);
        let n=0;for(const b of boxesFor)if(b.active!==false&&b.containsPoint(p))n++;
        if(st.alive[i]){if(n===0)uncovered++;if(n>1)overlapped++;}
        else if(n)emptyCovered++;
      }
      return {uncovered,overlapped,emptyCovered,boxes:boxesFor.length};
    };
    const initial=check();
    let pooled=0;
    for(const chunk of subject.__probe.collisionChunks(st))if(chunk)pooled+=chunk.boxes.length;
    const before=boxes.length;
    for(let n=0;n<12;n++){
      subject.carveSphere(new THREE.Vector3(-1.5+(n%4),0.6+Math.floor(n/4)*1.2,2),0.7,{power:1.2});
    }
    const carved=check();
    return {initial,carved,growth:boxes.length-before,pooled};
  })()`);
  assert.deepEqual([result.initial.uncovered,result.initial.overlapped,result.initial.emptyCovered],[0,0,0]);
  assert.deepEqual([result.carved.uncovered,result.carved.overlapped,result.carved.emptyCovered],[0,0,0],
    JSON.stringify(result));
  assert.ok(result.initial.boxes<=8,'a solid block merges into a handful of boxes');
  assert.ok(result.growth<=result.carved.boxes*2,'pooled colliders are reused, not re-allocated per edit');
});

test('grid ray queries match an exhaustive voxel test for static and rotated bodies',()=>{
  const runtime=createVoxelRuntime({seed:3004});
  const result=runtime.json(`(()=>{
    const st=staticBlock(0,2,0,3,4,2);
    subject.carveSphere(new THREE.Vector3(0.5,2.4,1),0.9,{power:1.2});
    const body=dropBlock(8,6,0,2,1,1.5);
    body.q.setFromEuler(new THREE.Euler(0.4,0.9,-0.3));
    body.angVel.set(0,0,0);body.vel.set(0,0,0);
    /* One fixed step refreshes the body's rotation matrix from q. */
    step(1/60);subject.syncVisuals();
    body.mesh.updateMatrixWorld(true);
    const box=new THREE.Box3(),hit=new THREE.Vector3(),rc=new THREE.Raycaster();
    const exhaustive=(b,ray)=>{
      let best=Infinity,index=-1;
      for(let i=0;i<b.count;i++){
        if(!b.alive[i])continue;
        const x=i%b.nx,z=Math.floor(i/b.nx)%b.nz,y=Math.floor(i/(b.nx*b.nz));
        box.min.set(x*b.vs,y*b.vs,z*b.vs);box.max.set((x+1)*b.vs,(y+1)*b.vs,(z+1)*b.vs);
        /* Local ray of the body grid. */
        if(ray.intersectBox(box,hit)){const d=hit.distanceTo(ray.origin);if(d<best){best=d;index=i;}}
      }
      return {distance:best,index};
    };
    let compared=0,mismatches=0,maxError=0;
    for(const b of [st,body]){
      for(let s=0;s<60;s++){
        const a=s*2.399963,target=new THREE.Vector3();
        if(b.isStatic)target.set(b.origin.x+b.nx*b.vs*(0.2+0.6*((s*37)%11)/11),
          b.origin.y+b.ny*b.vs*(0.2+0.6*((s*53)%13)/13),b.origin.z+b.nz*b.vs*0.5);
        else target.copy(b.pos);
        const origin=target.clone().add(new THREE.Vector3(Math.cos(a)*9,3*Math.sin(a*1.7),Math.sin(a)*9));
        const dir=target.clone().sub(origin).normalize();
        rc.set(origin,dir);rc.near=0;rc.far=40;
        const fast=[];b.mesh.raycast(rc,fast);
        const local=new THREE.Ray();
        if(b.isStatic)local.set(origin.clone().sub(b.origin),dir.clone());
        else{
          const inv=b.q.clone().invert();
          local.set(origin.clone().sub(b.pos).applyQuaternion(inv).add(b.com),dir.clone().applyQuaternion(inv));
        }
        const ref=exhaustive(b,local);
        if(!fast.length&&ref.index<0)continue;
        compared++;
        if(!fast.length||ref.index<0){mismatches++;continue;}
        const error=Math.abs(fast[0].distance-ref.distance);
        /* A ray through a shared edge has two equally near voxels. */
        if(fast[0].voxelIndex!==ref.index&&error>1e-9){mismatches++;continue;}
        maxError=Math.max(maxError,error);
      }
    }
    return {compared,mismatches,maxError};
  })()`);
  assert.ok(result.compared>80,JSON.stringify(result));
  assert.equal(result.mismatches,0,JSON.stringify(result));
  assert.ok(result.maxError<1e-6,JSON.stringify(result));
});

test('a bore stops at the first voxel it cannot remove and respects its voxel cap',()=>{
  const runtime=createVoxelRuntime({seed:3005});
  const result=runtime.json(`(()=>{
    /* Wood, then a metal plate, then wood again along the bore. */
    const metal=subject.material('metal',0x445566),wood=subject.material('wood',0x886644);
    const st=subject.registerBuilding({x:0,y:1,z:0,width:0.5,height:1,depth:2,voxelSize:0.25,
      simulateLoads:false,materialAt:(lx,ly,lz,x,y,z)=>z===4?metal:wood});
    const before=st.activeN;
    subject.bore(st,new THREE.Vector3(0,1.1,1.01),new THREE.Vector3(0,0,-1),
      {power:0.5,radius:0.05,length:2,maxVoxels:50});
    let farRemoved=0;
    for(let z=0;z<4;z++)for(let y=0;y<4;y++)for(let x=0;x<2;x++)
      if(!st.alive[(y*st.nz+z)*st.nx+x])farRemoved++;
    const capped=staticBlock(5,1,0,1,1,2,{materialKind:'wood',cellType:3});
    const cb=capped.activeN;
    subject.bore(capped,new THREE.Vector3(5,1,1.01),new THREE.Vector3(0,0,-1),
      {power:1,radius:0.4,length:2,maxVoxels:7});
    return {removed:before-st.activeN,farRemoved,capped:cb-capped.activeN};
  })()`);
  assert.ok(result.removed>0,JSON.stringify(result));
  assert.equal(result.farRemoved,0,'voxels behind the metal plate must survive');
  assert.equal(result.capped,7);
});

test('repeated blasts keep bodies, debris, sprites and fires within their budgets',()=>{
  const runtime=createVoxelRuntime({seed:3006});
  const result=runtime.json(`(()=>{
    for(let i=0;i<6;i++)staticBlock(i*6,3,0,4,6,4,{materialKind:i%2?'wood':'brick',cellType:i%2?3:1});
    /* Fires reach their cap by the 4th blast, debris and sprites by the 29th;
       the remaining blasts and the settle press against the full pools. */
    for(let n=0;n<40;n++){
      subject.explode(new THREE.Vector3((n%6)*6+(n%3-1),0.5+(n%5),2),{radius:2.2,power:1,fire:0.5});
      step(0.05);
    }
    step(1);
    const s=subject.stats();
    const finite=subject.chunks.every(b=>b.pos.toArray().concat(b.vel.toArray()).every(Number.isFinite))&&
      Array.from(subject.debrisMesh.instanceMatrix.array).every(Number.isFinite);
    return {s,finite};
  })()`);
  assert.equal(result.finite,true);
  assert.ok(result.s.bodies<=420,JSON.stringify(result.s));
  assert.ok(result.s.debris<=4500,JSON.stringify(result.s));
  assert.ok(result.s.fires<=200,JSON.stringify(result.s));
  assert.ok(result.s.sprites<=2900,JSON.stringify(result.s));
});

test('fast debris chips cannot cross a thin wall and fall under gravity',()=>{
  for(const z of [0,1.3]){
    const runtime=createVoxelRuntime({seed:3007});
    const result=runtime.json(`(()=>{
      staticBlock(0,1,0,0.25,2,2,{materialKind:'heavy',strength:1e9});
      subject.emitDebris(new THREE.Vector3(-1,1,${z}),new THREE.Vector3(240,0,0),0.08);
      step(1/60);
      const fall=subject.__probe.debrisState().positions[0];
      return {x:fall[0],y:fall[1]};
    })()`);
    if(z===0)assert.ok(result.x<-0.12,`a chip crossed the wall: ${result.x}`);
    else assert.ok(result.x>2,`a near miss was blocked: ${result.x}`);
  }
  const runtime=createVoxelRuntime({seed:3008});
  const fall=runtime.json(`(()=>{
    subject.emitDebris(new THREE.Vector3(0,30,0),new THREE.Vector3(),0.2);
    step(1);
    return subject.__probe.debrisState().positions[0][1];
  })()`);
  assert.ok(Math.abs(fall-(30-4.905))<0.2,`free fall ended at ${fall}`);
});
