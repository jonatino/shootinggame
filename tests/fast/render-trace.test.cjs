'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const vm=require('node:vm');
const {startRenderTrace}=require('../support/render-trace.cjs');

test('draw trace counts nested command-buffer stalls once and clips them to the draw',async()=>{
  const session=new EventEmitter();
  const event=(name,ts,dur,tid=2)=>({name,ts,dur,pid:1,tid,cat:'gpu'});
  const mark=(name,ts,tts)=>({...event('game.draw.0'+name,ts),tts,cat:'blink.user_timing'});
  session.send=async method=>{
    if(method!=='Tracing.end')return;
    session.emit('Tracing.dataCollected',{value:[
      mark('.step',100,50),mark('',1000,200),mark('.end',11000,1200),
      event('CommandBufferProxyImpl::WaitForGetOffset',50,350),
      event('CommandBufferProxyImpl::WaitForGetOffset',2100,4800),
      event('CommandBufferHelper::WaitForAvailableEntries1',2000,5000),
      event('ImplementationBase::WaitForCmd',10000,3000),
      event('CommandBufferHelper::Flush',7000,3000),
      event('MinorGC',8000,50),event('MajorGC',8010,20),
      event('CommandBufferProxyImpl::WaitForGetOffset',0,15000,3)
    ]});
    session.emit('Tracing.tracingComplete',{});
  };
  const saved=process.env.GAME_TEST_TRACE;
  try{
    process.env.GAME_TEST_TRACE='1';
    let now=0;
    const gl={uniformMatrix4fv(){now+=3;},drawElements(){now++;}},original=gl.uniformMatrix4fv;
    const probe={frames:[],step(){this.draw();this.frames.push({});},
      draw(){gl.uniformMatrix4fv();gl.drawElements();}};
    const world=vm.createContext({window:{probe},renderer:{getContext:()=>gl},
      performance:{now:()=>now,mark(){}},Date:{now:()=>12345}});
    const page={evaluate:(fn,name)=>vm.runInContext('('+fn+')('+JSON.stringify(name)+')',world)};
    const finish=await startRenderTrace(session,page,'probe');
    probe.step();
    const {frames}=probe;
    await finish(frames);
    assert.equal(gl.uniformMatrix4fv,original);
    assert.equal(frames[0].wallStartMs,12345);
    assert.deepEqual({...frames[0].slowGL},{method:'uniformMatrix4fv',ms:3});
    assert.deepEqual(frames[0].drawTrace,
      {elapsedMs:10,threadMs:1,offThreadMs:9,gc:true,gcMs:0.05,commandWait:true,commandWaitMs:6});
    assert.deepEqual(frames[0].frameTrace,
      {elapsedMs:10.9,threadMs:1.15,offThreadMs:9.75,gc:true,gcMs:0.05,commandWait:true,commandWaitMs:6.3});
  }finally{
    if(saved===undefined)delete process.env.GAME_TEST_TRACE;
    else process.env.GAME_TEST_TRACE=saved;
  }
});
