'use strict';

const fs=require('node:fs');
const path=require('node:path');
const {createRuntime,projectRoot}=require('./game-runtime.cjs');

/* A fresh engine instance (`subject`) beside the tiny world. Source probes
   exist only in this CPU sandbox; production files carry no test hooks. */
function createVoxelRuntime({seed,allowSleep=true}={}){
  const runtime=createRuntime({seed});
  let source=fs.readFileSync(path.join(projectRoot,'voxel_physics.js'),'utf8');
  if(!allowSleep){
    const gate='  function updateSleep(b,dt){';
    if(!source.includes(gate))
      throw new Error('The no-sleep probe must intercept the shared physical sleep gate.');
    source=source.replace(gate,gate+'\n    b.quiet=false;b.sleepTime=0;return;');
  }
  const api='    get physicsStep(){return PHYSICS_STEP;}';
  if(!source.includes(api))throw new Error('Engine API anchor moved; update the test probe.');
  source=source.replace(api,api+`,
    __probe:{
      createSpritePool,emitSprite,stepSprites,refreshSprites,
      majorityRemainder:b=>{
        reserveFlood(b.activeN);
        const left=findMajority(b);
        if(left<0)return null;
        return {left,cells:Array.from(b.occupied).filter(i=>b.vox[i]&&outsideMajority(b,i))};
      },
      pointOverlap:(points,useRuns)=>{
        const b={},count=points.length/3;
        if(useRuns)pointRuns(b,points,count);
        const hits=overlapPoints(points,count,b.pointRuns,-1,1,-2,2,-3,3);
        return Array.from(pointOffsets.subarray(0,hits));
      },
      invalidateSurfaces:b=>{
        for(let ci=0;ci<b.renderChunks.length;ci++)markRenderChunk(b,ci);
      },
      stageContacts,contactsCurrent,
      stagedPairs:()=>pendingContacts.slice(pendingFirstPair,pendingCount),
      livePairs:()=>contacts.slice(0,contactCount).filter(c=>c.b),
      contacts:()=>contacts.slice(0,contactCount).map(c=>({a:c.a.id,b:c.b?c.b.id:0,
        n:[c.nx,c.ny,c.nz],depth:c.depth,jn:c.jn})),
      solveIntegrity,designIntegrity,kindOf:(b,i)=>palKind[b.vox[i]],
      hardness:k=>kindHardness[k],KIND,debrisState:()=>({count:debrisCount,
        positions:Array.from({length:debrisCount},(_,k)=>[dpx[k],dpy[k],dpz[k]]),
        states:Array.from(dstate.subarray(0,debrisCount))}),
      fires:()=>fires.length,collisionChunks:b=>b.collisionChunks
    }`);
  runtime.evaluate(source);
  runtime.evaluate(String.raw`
const subject=createVoxelDestructionEngine({THREE,scene:new THREE.Scene(),gravity:WORLD_GRAVITY,
  addStaticBox:addPhysicsBox,removeStaticBox:removePhysicsBox,
  getDynamicBodies:()=>chunks,getSettledBodies:()=>settledFragments});
const r3=v=>v.toArray().map(x=>Math.round(x*1000)/1000);
function step(seconds,engine){
  const e=engine||subject;
  for(let i=0;i<Math.round(seconds*120);i++)e.update(1/120);
}
/* A static block that is not anchored becomes a dynamic body on the next
   fixed step: the same path as any island released by destruction. */
function dropBlock(x,y,z,w,h,d,options){
  const before=subject.chunks.length;
  subject.registerBuilding(Object.assign({x,z,y,width:w,height:h,depth:d,voxelSize:0.25,
    shape:'solid',materialKind:'masonry',cellType:1,anchorBase:false,simulateLoads:false},
    options||{}));
  step(1/60);
  return subject.chunks.length>before?subject.chunks[subject.chunks.length-1]:null;
}
function staticBlock(x,y,z,w,h,d,options){
  return subject.registerBuilding(Object.assign({x,z,y,width:w,height:h,depth:d,voxelSize:0.25,
    shape:'solid',materialKind:'masonry',cellType:1,simulateLoads:false},options||{}));
}
/* Angle between world up and the nearest body axis: 0 when resting on a face. */
function tiltDegrees(body){
  let best=0;
  for(const axis of [[1,0,0],[0,1,0],[0,0,1]]){
    const v=new THREE.Vector3(...axis).applyQuaternion(body.q);
    best=Math.max(best,Math.abs(v.y));
  }
  return Math.acos(Math.min(1,best))*180/Math.PI;
}
function speedOf(body){return body.vel.length()+body.angVel.length()*0.5;}
function bodyVoxelCount(body){let n=0;for(const v of body.vox)if(v)n++;return n;}
`);
  return runtime;
}

module.exports={createVoxelRuntime};
