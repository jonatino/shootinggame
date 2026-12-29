'use strict';

const assert = require('node:assert/strict');
const {openGamePage} = require('./support/browser-runtime.cjs');

// The production game has no debug API. Check the packaged WASM through
// rendered pixels, preferences and the guarded simulated lock state.
async function checkVolta({page, errors, requests}) {
  await page.setViewportSize({width:960,height:600});
  const frames = n => page.evaluate(n => new Promise(resolve => {
    const frame = () => --n <= 0 ? resolve() : requestAnimationFrame(frame);
    requestAnimationFrame(frame);
  }),n);
  const pointer = (type,x,y,button=0) => page.evaluate(([type,x,y,button]) => {
    document.querySelector('canvas').dispatchEvent(new PointerEvent(type,{
      bubbles:true,pointerType:'mouse',pointerId:1,isPrimary:true,
      button,buttons:type==='pointerup'?0:button===2?2:1,clientX:x,clientY:y
    }));
  },[type,x,y,button]);
  const click = async (x,y) => {
    await pointer('pointerdown',x,y);
    await frames(3);
    await pointer('pointerup',x,y);
    await frames(3);
  };
  const state = () => page.evaluate(() => window.__browserInputSafety.state());
  const view = () => page.screenshot({clip:{x:575,y:160,width:240,height:220}});
  await frames(14);
  assert.equal((await state()).nativeLocked,false);
  assert.deepEqual([...new Set(requests)].sort(), [
    '/dist/game.js', '/dist/game_bg.wasm', '/index.html'
  ]);
  await click(470,385);
  await click(608,334);
  await click(580,450);
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('proxy-climb.settings.v1')));
  assert.equal(saved.invertY,true);
  assert.equal(saved.quality,'balanced');

  await page.reload({waitUntil:'domcontentloaded'});
  await page.waitForSelector('canvas');
  await frames(14);
  await click(470,385);
  await click(608,334);
  const restored = await page.evaluate(() => JSON.parse(localStorage.getItem('proxy-climb.settings.v1')));
  assert.equal(restored.quality,'balanced');
  assert.equal(restored.invertY,false);
  await page.evaluate(() => window.__browserInputSafety.allowSimulatedLock(true));
  await click(480,202);
  assert.equal((await state()).simulatedLocked,true);
  await page.evaluate(() => window.__browserInputSafety.releaseSimulatedLock());
  await frames(5);
  await page.evaluate(() => window.__browserInputSafety.allowSimulatedLock(false));
  await click(480,202);
  const denied = await state();
  assert.equal(denied.requests,2);
  assert.equal(denied.simulatedLocked,false);
  const before = await view();
  await pointer('pointerdown',470,310,2);
  await frames(3);
  await pointer('pointermove',750,310,2);
  await frames(4);
  await pointer('pointerup',750,310,2);
  const after = await view();
  assert.ok(!after.equals(before),'right drag should change the camera view');
  assert.equal((await state()).nativeLocked,false);
  assert.deepEqual(errors,[]);
}

module.exports = {checkVolta};
if (require.main === module) {
  require('node:test')('Volta renders, saves settings, pauses on lock loss and supports right drag', async () => {
    const runtime = await openGamePage();
    try {
      await checkVolta(runtime);
    } finally {
      await runtime.close();
    }
  });
}
