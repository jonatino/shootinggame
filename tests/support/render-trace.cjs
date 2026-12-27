'use strict';

// Chromium reports a full command buffer separately from synchronous
// replies. These events often nest, so count the union of their spans.
function summarizeSpan(a,b,events){
  const elapsedMs=(b.ts-a.ts)/1000,threadMs=(b.tts-a.tts)/1000;
  let waitEnd=a.ts,gcEnd=a.ts,gcUs=0,waitUs=0;
  for(const e of events){
    if(e.ts>=b.ts)break;
    if(e.pid!==a.pid||e.tid!==a.tid||e.ts+e.dur<=a.ts)continue;
    const end=Math.min(b.ts,e.ts+e.dur);
    if(e.name.endsWith('GC')){
      gcUs+=Math.max(0,end-Math.max(gcEnd,e.ts));
      gcEnd=Math.max(gcEnd,end);
    }else{
      waitUs+=Math.max(0,end-Math.max(waitEnd,e.ts));
      waitEnd=Math.max(waitEnd,end);
    }
  }
  return {elapsedMs,threadMs,offThreadMs:Math.max(0,elapsedMs-threadMs),
    gc:gcUs>0,gcMs:gcUs/1000,commandWait:waitUs>0,commandWaitMs:waitUs/1000};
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
    // Keep only the longest slow call per draw. A pause inside a GL
    // call can also be scheduling or GC, so retain both trace clocks.
    const step=probe.step,draw=probe.draw,gl=renderer.getContext();
    const methods=new Map();
    let drawing=false,slowGL=null;
    for(const key of ['bufferData','bufferSubData','texImage2D','texSubImage2D',
        'bindVertexArray','bindFramebuffer','bindBuffer','useProgram','clear',
        'uniformMatrix4fv','uniformMatrix3fv','uniform1i','uniform3f','uniform3fv',
        'drawElements','drawArrays','drawArraysInstanced','drawElementsInstanced']){
      const original=gl[key];
      if(!original)continue;
      methods.set(key,original);
      gl[key]=function(...args){
        if(!drawing)return original.apply(this,args);
        const start=performance.now();
        const result=original.apply(this,args);
        const ms=performance.now()-start;
        if(ms>=1&&(!slowGL||ms>slowGL.ms))slowGL={method:key,ms};
        return result;
      };
    }
    probe.stopTracing=()=>{
      for(const [key,original] of methods)gl[key]=original;
      probe.step=step;probe.draw=draw;
      delete probe.stopTracing;
    };
    probe.step=function(dt,time){
      const wallStartMs=Date.now();
      performance.mark('game.draw.'+this.frames.length+'.step');
      const result=step.call(this,dt,time);
      const frame=this.frames.at(-1);
      frame.wallStartMs=wallStartMs;
      if(slowGL)frame.slowGL=slowGL;
      return result;
    };
    probe.draw=function(){
      const name='game.draw.'+this.frames.length;
      performance.mark(name);
      slowGL=null;drawing=true;
      try{return draw.call(this);}
      finally{drawing=false;performance.mark(name+'.end');}
    };
  },probeName);
  await cdp.send('Tracing.start',{categories:'-*,blink.user_timing,devtools.timeline,gpu,v8'});
  return async frames=>{
    const complete=new Promise(resolve=>cdp.once('Tracing.tracingComplete',resolve));
    await cdp.send('Tracing.end');
    const {dataLossOccurred}=await complete;
    await page.evaluate(name=>window[name].stopTracing(),probeName);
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
