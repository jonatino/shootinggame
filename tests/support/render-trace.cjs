'use strict';

// Optional diagnostic pass. Elapsed time includes periods when the renderer
// thread is blocked or descheduled. Chromium's thread clock excludes both.
// Keep just the frame markers and possible causes, not a whole browser trace.
async function startRenderTrace(cdp,page,probeName){
  if(process.env.GAME_TEST_TRACE!=='1')return null;
  const marks=new Map(),events=[];
  cdp.on('Tracing.dataCollected',({value})=>{
    for(const e of value){
      if(e.cat==='blink.user_timing'&&e.name.startsWith('game.draw.'))marks.set(e.name,e);
      if(e.dur&&(e.name==='MajorGC'||e.name==='MinorGC'||e.name==='ImplementationBase::WaitForCmd'))
        events.push(e);
    }
  });
  // Ignore incidental renders outside the measured replay (e.g. a loading
  // screen refresh) so marker indices always match the sample indices.
  await page.evaluate(probeName=>{
    const probe=window[probeName];
    probe.draw=function(){
      const name='game.draw.'+this.frames.length;
      performance.mark(name);
      renderer.render(scene,camera);
      performance.mark(name+'.end');
    };
  },probeName);
  await cdp.send('Tracing.start',{categories:'-*,blink.user_timing,devtools.timeline,gpu,v8'});
  return async frames=>{
    const complete=new Promise(resolve=>cdp.once('Tracing.tracingComplete',resolve));
    await cdp.send('Tracing.end');
    const {dataLossOccurred}=await complete;
    if(dataLossOccurred)throw Error('Incomplete Chromium trace');
    if(marks.size!==frames.length*2)throw Error('Expected one traced draw per replay frame');
    for(let i=0;i<frames.length;i++){
      const a=marks.get('game.draw.'+i),b=marks.get('game.draw.'+i+'.end');
      if(!a||!b||a.tid!==b.tid||!Number.isFinite(a.tts)||!Number.isFinite(b.tts))
        throw Error('Chromium did not supply matching render-thread timestamps at frame '+i);
      const threadMs=(b.tts-a.tts)/1000;
      const trace=frames[i].drawTrace={elapsedMs:(b.ts-a.ts)/1000,threadMs,gc:false,commandWait:false};
      for(const e of events){
        if(e.pid!==a.pid||e.tid!==a.tid||e.ts>=b.ts||e.ts+e.dur<=a.ts)continue;
        if(e.name.endsWith('GC'))trace.gc=true;
        else trace.commandWait=true;
      }
    }
  };
}

module.exports={startRenderTrace};
