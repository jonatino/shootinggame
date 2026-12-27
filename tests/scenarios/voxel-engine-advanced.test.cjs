'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {createVoxelRuntime}=require('../support/voxel-runtime.cjs');

/* Beyond-Teardown behaviour: confined blast waves, whole-pane shattering,
   chain-reacting explosives, brittle fracture, pancaking, crushed supports,
   loose props, rim ejecta and the light/scorch effects that accompany them. */

const countOf=String.raw`
function countPalette(st,palette){let n=0;for(let i=0;i<st.vox.length;i++)if(st.vox[i]===palette)n++;return n;}`;

test('a blast inside a closed room blows out every window while a pane in the open survives',()=>{
  const runtime=createVoxelRuntime({seed:7001});
  const result=runtime.json(`(()=>{${countOf}
    const brick=subject.material('brick',0x995544),glass=subject.material('glass',0x99bbcc);
    /* A sealed 9 x 3.5 x 9 m brick room with a window band in every wall. */
    const room=subject.registerBuilding({x:0,z:0,y:1.75,width:9,height:3.5,depth:9,voxelSize:0.25,
      materialAt:(lx,ly,lz,x,y,z,nx,ny,nz)=>{
        const wall=x===0||z===0||x===nx-1||z===nz-1,cap=y===0||y===ny-1;
        if(!wall&&!cap)return 0;
        if(wall&&!cap&&y>=4&&y<=8&&((x>=3&&x<=nx-4)||(z>=3&&z<=nz-4)))return glass;
        return brick;
      }});
    /* The same glass at the same 4.5 m stand-off, with nothing to confine the blast. */
    const pane=subject.registerBuilding({x:40,z:-4.5,y:1.5,width:7,height:1.25,depth:0.25,voxelSize:0.25,
      materialAt:()=>glass});
    step(0.2);
    const before={room:countPalette(room,glass),brick:countPalette(room,brick),pane:countPalette(pane,glass)};
    subject.explode(new THREE.Vector3(0,1.5,0),{radius:1.2,power:1,fire:0});
    subject.explode(new THREE.Vector3(40,1.5,0),{radius:1.2,power:1,fire:0});
    step(0.5);
    return {before,after:{room:countPalette(room,glass),brick:countPalette(room,brick),pane:countPalette(pane,glass)}};
  })()`);
  assert.ok(result.before.room>500,JSON.stringify(result));
  assert.ok(result.after.room<result.before.room*0.1,'confined pressure must blow out the windows: '+JSON.stringify(result));
  assert.equal(result.after.pane,result.before.pane,'free-air pressure decays with distance: '+JSON.stringify(result));
  assert.ok(result.after.brick>result.before.brick*0.95,'brick walls must contain the blast: '+JSON.stringify(result));
});

test('shooting a window shatters its whole pane but not the pane beyond the mullion',()=>{
  const runtime=createVoxelRuntime({seed:7002});
  const result=runtime.json(`(()=>{
    const brick=subject.material('brick',0x995544),glass=subject.material('glass',0x99bbcc);
    const st=subject.registerBuilding({x:0,z:0,y:1.5,width:4.5,height:2,depth:0.25,voxelSize:0.25,
      materialAt:(lx,ly,lz,x,y,z,nx,ny)=>(x<1||x>=nx-1||y<1||y>=ny-1||x===Math.floor(nx/2))?brick:glass});
    step(0.1);
    const side=left=>{let n=0;for(let i=0;i<st.vox.length;i++)
      if(st.vox[i]===glass&&((i%st.nx)<st.nx/2)===left)n++;return n;};
    const before=[side(true),side(false)];
    subject.bore(st,new THREE.Vector3(-1,1.5,0.3),new THREE.Vector3(0,0,-1),
      {power:0.3,radius:0.08,length:0.4,maxVoxels:4});
    step(0.1);
    return {before,after:[side(true),side(false)]};
  })()`);
  assert.ok(result.before[0]>30&&result.before[1]>30,JSON.stringify(result));
  assert.equal(result.after[0],0,'one round must break the entire pane: '+JSON.stringify(result));
  assert.equal(result.after[1],result.before[1],'the neighbouring pane must survive: '+JSON.stringify(result));
});

test('an explosive barrel set off by gunfire detonates its neighbour but not one out of reach',()=>{
  const runtime=createVoxelRuntime({seed:7003});
  const result=runtime.json(`(()=>{
    const red=subject.material('metal',0xaa2222);
    const barrel=x=>subject.registerBuilding({x,z:0,y:0.45,width:0.6,height:0.9,depth:0.6,voxelSize:0.1,
      materialAt:()=>red,dynamic:true,anchorBase:false,
      explosive:{radius:2.8,power:1.1,impulse:1.3,fire:0}});
    const barrels=[barrel(0),barrel(1.6),barrel(14)];
    step(1);
    const props=barrels.map(b=>!!b&&!b.isStatic&&b.prop===true);
    subject.bore(barrels[0],barrels[0].pos.clone().add(new THREE.Vector3(0.4,0,0)),
      new THREE.Vector3(-1,0,0),{power:0.6,radius:0.08,length:0.5,maxVoxels:6});
    const alive=()=>barrels.map(b=>!b.removed&&b.activeN>0);
    step(0.05);
    const fused={alive:alive(),pending:subject.stats().detonations};
    step(3);
    return {props,fused,alive:alive(),pending:subject.stats().detonations};
  })()`);
  assert.deepEqual(result.props,[true,true,true],'barrels must start as loose rigid props');
  assert.equal(result.fused.alive[0],true,'a hit arms a short fuse rather than detonating instantly');
  assert.ok(result.fused.pending>=1,JSON.stringify(result));
  assert.deepEqual(result.alive,[false,false,true],JSON.stringify(result));
  assert.equal(result.pending,0);
});

test('a dropped concrete beam fractures into pieces while timber stays whole',()=>{
  const runtime=createVoxelRuntime({seed:7004});
  const result=runtime.json(`(()=>{
    const out={};
    for(const [kind,x] of [['concrete',0],['wood',10]]){
      dropBlock(x,12,0,2,1,1,{materialKind:kind,cellType:kind==='wood'?3:2});
      step(3);
      const pieces=subject.chunks.filter(c=>Math.abs(c.pos.x-x)<6&&c.activeN>3);
      out[kind]={pieces:pieces.length,largest:Math.max(...pieces.map(p=>p.activeN))};
    }
    return out;
  })()`);
  assert.ok(result.concrete.pieces>=3,JSON.stringify(result));
  assert.ok(result.concrete.largest<128*0.6,'no piece may keep most of the beam: '+JSON.stringify(result));
  assert.equal(result.wood.pieces,1,JSON.stringify(result));
  assert.ok(result.wood.largest>100,JSON.stringify(result));
});

test('a hollow section pancakes when dropped from height but survives a short drop',()=>{
  const runtime=createVoxelRuntime({seed:7005});
  const result=runtime.json(`(()=>{
    const concrete=subject.material('concrete',0x888888);
    const out={};
    for(const [drop,x] of [[3,0],[20,30]]){
      /* Four storeys: perimeter walls with a floor slab every 1.5 m. */
      const st=subject.registerBuilding({x,z:0,y:drop+3,width:4,height:6,depth:4,voxelSize:0.25,
        anchorBase:false,simulateLoads:false,
        materialAt:(lx,ly,lz,X,y,z,nx,ny,nz)=>(X===0||z===0||X===nx-1||z===nz-1||y%6===0)?concrete:0});
      step(1/60);
      const body=subject.chunks.find(b=>b.st===st),start=body.activeN;
      step(4);
      let top=0,total=0;
      for(const c of subject.chunks)if(Math.abs(c.pos.x-x)<7){top=Math.max(top,c.maxY);total+=c.activeN;}
      out[drop]={start,total,top};
    }
    return out;
  })()`);
  const short=result[3],tall=result[20];
  assert.ok(short.total>short.start*0.95,'a 3 m drop only chips: '+JSON.stringify(result));
  assert.ok(short.top>5.9,JSON.stringify(result));
  assert.ok(tall.total<tall.start*0.6,'a 20 m drop must crush its storeys: '+JSON.stringify(result));
  assert.ok(tall.top<5,'the crushed remains end lower than the intact section: '+JSON.stringify(result));
});

test('sustained weight crushes slender timber posts but not brick piers',()=>{
  const runtime=createVoxelRuntime({seed:7006});
  const result=runtime.json(`(()=>{
    const out={};
    for(const [kind,x,thick] of [['wood',0,1],['brick',20,2]]){
      const material=subject.material(kind,0x886644);
      /* Corner posts 1 m tall, then a 160 t block set down on them. */
      const posts=subject.registerBuilding({x,z:0,y:0.5,width:6,height:1,depth:6,voxelSize:0.25,simulateLoads:false,
        materialAt:(lx,ly,lz,X,y,z,nx,ny,nz)=>((X<thick||X>=nx-thick)&&(z<thick||z>=nz-thick))?material:0});
      const start=posts.activeN;
      const block=subject.registerBuilding({x,z:0,y:2.55,width:6,height:3,depth:6,voxelSize:0.25,shape:'solid',
        materialKind:'heavy',cellType:1,anchorBase:false,simulateLoads:false,dynamic:true});
      step(3);
      out[kind]={start,posts:posts.activeN,bottom:block.pos.y-1.5,mass:block.mass};
    }
    return out;
  })()`);
  assert.ok(result.wood.mass>1.5e5,JSON.stringify(result));
  assert.ok(result.wood.posts<=4,'timber posts must crush down to their footings: '+JSON.stringify(result));
  assert.ok(result.wood.bottom<0.3,'the block must come down with them: '+JSON.stringify(result));
  assert.equal(result.brick.posts,result.brick.start,'brick piers carry the load: '+JSON.stringify(result));
  assert.ok(result.brick.bottom>0.9,JSON.stringify(result));
});

test('loose props start as resting rigid bodies and a nearby blast throws them',()=>{
  const runtime=createVoxelRuntime({seed:7007});
  const result=runtime.json(`(()=>{
    const table=staticBlock(0,0.4,0,2,0.8,1);
    const before=subject.chunks.length;
    const crate=subject.registerBuilding({x:0,y:1.05,z:0,width:0.5,height:0.5,depth:0.5,voxelSize:0.125,
      shape:'solid',materialKind:'wood',cellType:3,dynamic:true,anchorBase:false,simulateLoads:false});
    const created=subject.chunks.length-before;
    step(2);
    const rest={bottom:crate.pos.y-0.25,top:table.maxY,sleeping:crate.sleeping,voxels:crate.activeN};
    subject.explode(new THREE.Vector3(1.4,1.05,0),{radius:1.2,power:1,fire:0,effects:false});
    step(0.2);
    return {created,isBody:!crate.isStatic,rest,moved:crate.pos.x,speed:crate.vel.length()};
  })()`);
  assert.equal(result.created,1);
  assert.equal(result.isBody,true);
  assert.equal(result.rest.voxels,64);
  assert.equal(result.rest.sleeping,true);
  assert.ok(Math.abs(result.rest.bottom-result.rest.top)<0.03,JSON.stringify(result));
  assert.ok(result.moved<-0.2,'the blast must push the crate away: '+JSON.stringify(result));
});

test('a blast against brittle masonry throws rim fragments as rigid bodies',()=>{
  const runtime=createVoxelRuntime({seed:7008});
  const result=runtime.json(`(()=>{
    const out={};
    for(const [pressure,x] of [[true,0],[false,20]]){
      staticBlock(x,2,0,6,4,0.75,{materialKind:'brick'});
      const before=subject.chunks.length;
      subject.explode(new THREE.Vector3(x,2,0.5),{radius:1.4,power:1,fire:0,effects:false,pressure});
      step(1/30);
      out[pressure?'ejecta':'crater']=subject.chunks.length-before;
    }
    return out;
  })()`);
  assert.equal(result.crater,0,JSON.stringify(result));
  assert.ok(result.ejecta>=3,JSON.stringify(result));
});

test('an explosion flashes a dynamic light and leaves a ground scorch',()=>{
  const runtime=createVoxelRuntime({seed:7009});
  const result=runtime.json(`(()=>{
    const idle=subject.stats();
    subject.explode(new THREE.Vector3(0,0.3,0),{radius:1.5,power:1,fire:0});
    step(1/120);
    const flash=subject.stats();
    step(1.5);
    const later=subject.stats();
    subject.explode(new THREE.Vector3(0,12,0),{radius:1.5,power:1,fire:0});
    step(1/120);
    const airburst=subject.stats();
    return {idle:[idle.lights,idle.scorch],flash:[flash.lights,flash.scorch],
      later:[later.lights,later.scorch],airburst:[airburst.lights,airburst.scorch]};
  })()`);
  assert.deepEqual(result.idle,[0,0]);
  assert.deepEqual(result.flash,[1,1]);
  assert.deepEqual(result.later,[0,1],'the flash decays; the scorch stays');
  assert.deepEqual(result.airburst,[1,1],'an airburst lights the scene but scorches nothing');
});
