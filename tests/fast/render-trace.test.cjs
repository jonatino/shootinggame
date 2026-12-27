'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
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
      event('MinorGC',8000,50),event('CommandBufferProxyImpl::WaitForGetOffset',0,15000,3)
    ]});
    session.emit('Tracing.tracingComplete',{});
  };
  const saved=process.env.GAME_TEST_TRACE;
  try{
    process.env.GAME_TEST_TRACE='1';
    const finish=await startRenderTrace(session,{evaluate:async()=>{}},'probe');
    const frames=[{}];
    await finish(frames);
    assert.deepEqual(frames[0].drawTrace,
      {elapsedMs:10,threadMs:1,gc:true,commandWait:true,commandWaitMs:6});
    assert.deepEqual(frames[0].frameTrace,
      {elapsedMs:10.9,threadMs:1.15,gc:true,commandWait:true,commandWaitMs:6.3});
  }finally{
    if(saved===undefined)delete process.env.GAME_TEST_TRACE;
    else process.env.GAME_TEST_TRACE=saved;
  }
});
