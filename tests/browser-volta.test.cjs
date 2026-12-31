'use strict';

const assert = require('node:assert/strict');
const {openGamePage} = require('./support/browser-runtime.cjs');

function waitFrames(page,n) {
  return page.evaluate(n => new Promise(resolve => {
    const frame = () => --n <= 0 ? resolve() : requestAnimationFrame(frame);
    requestAnimationFrame(frame);
  }),n);
}

// The engine imports the legacy .v1 key once, then debounces writes to this slot.
async function waitForSettings(page,expected) {
  await page.waitForFunction(expected => {
    const saved = JSON.parse(localStorage.getItem('proxy-climb.settings'));
    return Object.keys(expected).every(key => saved?.[key] === expected[key]);
  },expected);
}

// The production game has no debug API. Check the packaged WASM through
// rendered pixels, preferences and the guarded simulated lock state.
async function checkVolta({page, errors, requests}) {
  await page.setViewportSize({width:960,height:600});
  const frames = n => waitFrames(page,n);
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
  await waitForSettings(page,{invertY:true,quality:'balanced'});

  await page.reload({waitUntil:'domcontentloaded'});
  await page.waitForSelector('canvas');
  await frames(14);
  await click(470,385);
  await click(608,334);
  await waitForSettings(page,{invertY:false,quality:'balanced'});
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

async function checkTouch({page,errors}) {
  const touch = (...events) => page.evaluate(events => {
    const canvas = document.querySelector('canvas');
    for (const [phase,id,x,y] of events) {
      canvas.dispatchEvent(new PointerEvent('pointer'+phase,{
        bubbles:true, pointerType:'touch', pointerId:id, isPrimary:id===2,
        button:0, buttons:phase==='down'||phase==='move'?1:0, clientX:x, clientY:y
      }));
    }
  },events);
  const tap = async (x,y) => {
    await touch(['down',2,x,y],['up',2,x,y]);
    await waitFrames(page,4);
  };
  // Read the gold highlight itself. The scene behind the buttons moves.
  const highlighted = async (x,y) => {
    const png = await page.screenshot({clip:{x,y,width:2,height:2}});
    return page.evaluate(async bytes => {
      const image = await createImageBitmap(new Blob([new Uint8Array(bytes)],{type:'image/png'}));
      const ctx = new OffscreenCanvas(1,1).getContext('2d');
      ctx.drawImage(image,0,0,1,1);
      const [r,g,b] = ctx.getImageData(0,0,1,1).data;
      return r > 215 && g > 165 && b < 155;
    },Array.from(png));
  };
  await waitFrames(page,14);
  // Portrait settings, including a drag that ends outside the slider.
  await tap(110,513);
  await touch(['down',2,252,351],['move',2,320,356],['up',2,370,380]);
  await waitFrames(page,4);
  await tap(295,398);
  await tap(316,305);
  await waitForSettings(page,{invertY:true,sensitivity:2.5,quality:'balanced'});
  await tap(195,450);
  const view = () => page.screenshot({clip:{x:180,y:120,width:160,height:180}});
  const before = await view();
  await touch(['down',2,245,390],['move',2,325,390],['up',2,325,390]);
  await waitFrames(page,5);
  assert.ok(!before.equals(await view()),'touch look should rotate the camera');

  await page.setViewportSize({width:844,height:390});
  await waitFrames(page,6);
  // Select charges, then steer and drag the trigger with separate fingers.
  await tap(766,32);
  const trigger = () => highlighted(705,265);
  assert.equal(await trigger(),false);
  await touch(['down',2,85,301],['move',2,85,241],['down',3,726,276],['move',3,682,274]);
  await waitFrames(page,5);
  assert.equal(await trigger(),true,'held trigger should light up');
  await touch(['cancel',3,0,0],['up',2,85,241]);
  await waitFrames(page,4);
  assert.equal(await trigger(),false,'cancellation should release the trigger');

  // Landscape pause and resume must work without any pointer-lock requests.
  await tap(811,32);
  assert.equal(await highlighted(275,226),true,'pause should show the resume button');
  await tap(331,290);
  await tap(520,170);
  await tap(550,68);
  await tap(422,226);
  await waitForSettings(page,{invertY:false});
  const state = await page.evaluate(() => window.__browserInputSafety.state());
  assert.equal(state.requests,0);
  assert.equal(state.nativeLocked,false);
  assert.deepEqual(errors,[]);
}

module.exports = {checkVolta,checkTouch};
if (require.main === module) {
  require('node:test')('Volta browser input', async t => {
    const runtime = await openGamePage();
    try {
      await t.test('desktop settings, lock loss and right drag', () => checkVolta(runtime));
      await runtime.context.close();
      const mobile = await openGamePage({browser:runtime.browser,mobile:true});
      try {
        await t.test('touch controls, rotation and pause', () => checkTouch(mobile));
      } finally {
        await mobile.close();
      }
    } finally {
      await runtime.close();
    }
  });
}
