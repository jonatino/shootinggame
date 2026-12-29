'use strict';

// Browser CPU/render profiling only. Deterministic physics regressions stay in
// the CPU harness. openGamePage always installs the native input guard first.
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {startRenderTrace}=require('./support/render-trace.cjs');
const {openGamePage,fixedReplayLoop}=require('./support/browser-runtime.cjs');

(async()=>{
  const label=process.argv[2]||'current',source=process.argv[3],scenario=process.argv[4]||'chain';
  const realtime=process.argv[5]==='realtime';
  const hz=process.argv[5]==='fixed1000'?1000:process.argv[5]==='fixed120'?120:60;
  assert.match(label,/^[a-zA-Z0-9_-]+$/,'use a filename-safe benchmark label');
  assert.ok(['house','chain','tower'].includes(scenario),'scenario must be house, chain or tower');
  fs.mkdirSync('test-results',{recursive:true});
  /* The engine reports its own solver counters through stats(); copy the
     chosen source so a saved engine can be compared against the current one. */
  const instrumented=fs.readFileSync(source&&source!=='-'?source:'voxel_physics.js','utf8');
  const instrumentedPath=path.resolve('test-results',`collapse-${label}-source.js`);
  fs.writeFileSync(instrumentedPath,instrumented);
  const loopPath=path.resolve('test-results',`collapse-${label}-loop.js`);
  let loopSource=fs.readFileSync(process.argv[6]||'js/game-loop.js','utf8');
  // Fixed-rate CPU profiling measures identical simulated work per sample;
  // real-time mode exercises the production wall-clock catch-up budget too.
  if(!realtime)loopSource=fixedReplayLoop(loopSource);
  fs.writeFileSync(loopPath,loopSource);
  const runtime=await openGamePage({reference:true,seed:scenario==='tower'?804:950,voxelSourcePath:instrumentedPath,gameLoopSourcePath:loopPath});
  try{
    const page=runtime.page;
    await page.setViewportSize({width:1280,height:720});
    await page.evaluate(scenario=>{
      __browserGameTest.pause();
      const tower=scenario==='tower';
      __browserGameTest.placePlayer(tower?{x:48,y:0,z:48}:{x:-13,y:0,z:13});
      updateGuy(0);camera.position.set(-8,5,16);camera.lookAt(-13,3,-6);
      for(const id of ['start','load'])document.getElementById(id).style.display='none';
      const st=tower?voxelPhysics.structures.filter(b=>b.ny*b.sy>30)
        .sort((a,b)=>b.activeN-a.activeN)[0]:houseA.voxelStructure,footings=[];
      const cx=st.origin.x+st.nx*st.sx/2,cz=st.origin.z+st.nz*st.sz/2;
      for(let i=0;i<st.count;i++){
        if(!st.alive[i])continue;
        const y=Math.floor(i/(st.nx*st.nz));
        if(y!==(tower?1:2))continue;
        const x=i%st.nx,z=Math.floor(i/st.nx)%st.nz;
        footings.push(V(st.origin.x+(x+0.5)*st.sx,st.origin.y+(y+0.5)*st.sy,
          st.origin.z+(z+0.5)*st.sz));
      }
      window.__collapsePerf={tick:0,footings,frames:[],structures:voxelPhysics.stats().voxels,
        draw(){renderer.render(scene,camera);},
        step(dt=1/60){
          const start=performance.now();
          __browserGameTest.step(1,dt);
          const simulated=performance.now();
          if(tower){camera.position.set(cx+11,9,cz+38);camera.lookAt(cx,16,cz);}
          else{camera.position.set(-8,5,16);camera.lookAt(-13,3,-6);}
          this.draw();
          const end=performance.now();
          this.frames.push({tick:this.tick,elapsed:dt*1000,cpu:simulated-start,render:end-simulated,
            workMs:end-start,drawCalls:renderer.info.render.calls,
            ...voxelPhysics.stats()});
        }};
      // Schedule damage on fixed ticks in both modes. The real-time run feeds
      // actual animation-frame intervals into the game's normal catch-up loop.
      const originalSimulate=simulate;
      simulate=function(dt){
        const probe=__collapsePerf;
        if(probe.tick%2===0)for(let n=0;n<3&&probe.footings.length;n++)
          voxelPhysics.damageAt(st,probe.footings.pop(),WEAPONS.cannon.structuralPower,V(0,0,-1));
        if(probe.tick<(scenario==='house'?1:240)&&probe.tick%40===0){
          if(tower)explode(V(st.origin.x+st.nx*st.sx*(0.15+0.7*(probe.tick/40)/5),
            st.origin.y+1.1,st.origin.z+st.nz*st.sz));
          else explode(V(-15,1.8,-4));
        }
        originalSimulate(dt);probe.tick++;
      };
    },scenario);
    const cdp=await runtime.context.newCDPSession(page);
    const finishTrace=await startRenderTrace(cdp,page,'__collapsePerf');
    await cdp.send('Profiler.enable');await cdp.send('Profiler.start');
    if(realtime)await page.evaluate(()=>new Promise(resolve=>{
      let previous;
      function frame(now){
        const dt=previous===undefined?1/60:(now-previous)/1000;previous=now;
        __collapsePerf.step(dt);
        if(__collapsePerf.tick>=960)resolve();else requestAnimationFrame(frame);
      }
      requestAnimationFrame(frame);
    }));
    else for(let start=0;start<8*hz;start+=30)await page.evaluate(({rate,count})=>{
      for(let frame=0;frame<count;frame++)__collapsePerf.step(1/rate);
    },{rate:hz,count:Math.min(30,8*hz-start)});
    const {profile}=await cdp.send('Profiler.stop');
    const result=await page.evaluate(()=>({frames:__collapsePerf.frames,stats:voxelPhysics.stats(),
      removed:__collapsePerf.structures-voxelPhysics.stats().voxels,
      safety:__browserInputSafety.state()}));
    if(finishTrace)await finishTrace(result.frames);
    const summary=(frames,key)=>{const values=frames.map(f=>f[key]).sort((a,b)=>a-b);
      return {median:values[Math.floor(values.length/2)],p95:values[Math.floor(values.length*0.95)],
        p99:values[Math.floor(values.length*0.99)],max:values.at(-1)};};
    const collapse=result.frames.filter(f=>f.tick>=240&&f.tick<600);
    result.summary={all:summary(result.frames,'cpu'),collapse:summary(collapse,'cpu'),
      settled:summary(result.frames.filter(f=>f.tick>=720),'cpu'),render:summary(result.frames,'render'),
      workMs:summary(result.frames,'workMs'),drawCalls:summary(result.frames,'drawCalls'),
      overBudget:result.frames.filter(f=>f.workMs>1000/hz).length,budgetMs:1000/hz,samples:result.frames.length};
    if(realtime)result.summary.animationFrameMs=summary(collapse,'elapsed');
    result.scenario=scenario;result.realtime=realtime;
    result.errors=runtime.errors;
    fs.mkdirSync('test-results',{recursive:true});
    fs.writeFileSync(`test-results/collapse-${label}.json`,JSON.stringify(result,null,2));
    fs.writeFileSync(`test-results/collapse-${label}.cpuprofile`,JSON.stringify(profile));
    await page.screenshot({path:path.resolve(`test-results/collapse-${label}.png`)});
    if(!realtime)assert.equal(result.frames.at(-1).tick,960);
    if(scenario==='tower')assert.ok(result.removed>30000,'tower must lose its support');
    assert.equal(result.safety.nativeLocked,false);
    assert.equal(result.safety.requests,0);
    assert.deepEqual(result.errors,[]);
    assert.ok(result.stats.debris>300&&result.removed>1500,'the replay must produce a substantial collapse');
    console.log(JSON.stringify({label,...result.summary,stats:result.stats,removed:result.removed,errors:result.errors}));
  }finally{await runtime.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
