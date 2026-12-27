'use strict';

// Chromium reports a full command buffer separately from synchronous
// replies. These events often nest, so count the union of their spans.
function summarizeSpan(a,b,events){
  const trace={elapsedMs:(b.ts-a.ts)/1000,threadMs:(b.tts-a.tts)/1000,
    gc:false,commandWait:false,commandWaitMs:0};
  let end=a.ts;
  for(const e of events){
    if(e.ts>=b.ts)break;
    if(e.pid!==a.pid||e.tid!==a.tid||e.ts+e.dur<=a.ts)continue;
    if(e.name.endsWith('GC')){trace.gc=true;continue;}
    const start=Math.max(end,e.ts);
    end=Math.max(end,Math.min(b.ts,e.ts+e.dur));
    if(end>start)trace.commandWaitMs+=(end-start)/1000;
  }
  trace.commandWait=trace.commandWaitMs>0;
  return trace;
}

const waitEvent=/^(ImplementationBase::WaitForCmd|CommandBufferHelper::WaitFor(?:AvailableEntries\d*|Token)|CommandBufferProxyImpl::WaitFor(?:GetOffset|TokenInRange))$/;

// Optional diagnostic pass. Elapsed time includes periods when the renderer
// thread is blocked or descheduled. Chromium's thread clock excludes both.
// Keep just the frame markers and possible causes, not a whole browser trace.
async function startRenderTrace(cdp,page,probeName){
  if(process.env.GAME_TEST_TRACE!=='1')return null;
  const marks=new Map(),events=[];
  cdp.on('Tracing.dataCollected',({value})=>{
    for(const e of value){
      if(e.cat==='blink.user_timing'&&e.name.startsWith('game.draw.'))marks.set(e.name,e);
      if(e.dur&&(e.name==='MajorGC'||e.name==='MinorGC'||waitEvent.test(e.name)))
        events.push(e);
    }
  });
  // Ignore incidental renders outside the measured replay (e.g. a loading
  // screen refresh) so marker indices always match the sample indices.
  await page.evaluate(probeName=>{
    const probe=window[probeName];
    const step=probe.step;
    probe.step=function(dt,time){
      performance.mark('game.draw.'+this.frames.length+'.step');
      return step.call(this,dt,time);
    };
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
    if(marks.size!==frames.length*3)throw Error('Expected one traced step and draw per replay frame');
    events.sort((a,b)=>a.ts-b.ts);
    for(let i=0;i<frames.length;i++){
      const start=marks.get('game.draw.'+i+'.step');
      const a=marks.get('game.draw.'+i),b=marks.get('game.draw.'+i+'.end');
      if(!start||!a||!b||start.tid!==a.tid||a.tid!==b.tid||
         !Number.isFinite(start.tts)||!Number.isFinite(a.tts)||!Number.isFinite(b.tts))
        throw Error('Chromium did not supply matching render-thread timestamps at frame '+i);
      frames[i].frameTrace=summarizeSpan(start,b,events);
      frames[i].drawTrace=summarizeSpan(a,b,events);
    }
  };
}

module.exports={startRenderTrace};
