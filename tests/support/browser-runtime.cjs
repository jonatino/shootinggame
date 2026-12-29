'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright-core');
const {projectRoot} = require('./game-runtime.cjs');
const {startStaticServer} = require('./static-server.cjs');

const browserCandidates = [
  process.env.GAME_TEST_BROWSER,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/brave',
  '/usr/bin/microsoft-edge',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
].filter(Boolean);

/* Headless Chromium otherwise draws WebGL with SwiftShader on the CPU, where a
   full-world frame or screenshot costs about a second. Use the GPU when one
   exists; SwiftShader remains the fallback. GAME_TEST_GPU=0 forces software. */
const browserArgs = process.env.GAME_TEST_GPU === '0' ? ['--disable-gpu'] :
  ['--enable-gpu', '--enable-unsafe-swiftshader'];

function findBrowserExecutable() {
  const executable = browserCandidates.find(candidate => fs.existsSync(candidate));
  if (!executable) {
    throw new Error('No supported local Chrome or Edge executable was found. Set GAME_TEST_BROWSER.');
  }
  return executable;
}

// The default page runs the packaged Rust build. Only comparisons against
// the previous Three.js implementation should request reference mode.
// Serial comparisons can reuse the browser from a previous run. Each run
// still gets a fresh context, seed, static server and input guard.
async function openGamePage({reference=false,seed,voxelSourcePath,gameLoopSourcePath,scriptSourceRoot,fixedPose=false,
  browser:sharedBrowser}={}) {
  const server = await startStaticServer(projectRoot);
  let browser=sharedBrowser,context;
  try {
    if(!browser)browser = await chromium.launch({
      executablePath: findBrowserExecutable(),
      headless: true,
      args: browserArgs
    });
    context = await browser.newContext({viewport: {width: 480, height: 270}});
    /* This applies to every page/frame and every navigation, before game code.
       Never permit a test to call native pointer lock, including headless runs. */
    await context.addInitScript({path:path.join(projectRoot,'tests','browser','input-safety.js')});
    if(seed!==undefined)await context.addInitScript(seed=>{
      let value=seed>>>0;
      Math.random=()=>{value=(Math.imul(value,1664525)+1013904223)>>>0;return value/4294967296;};
    },seed);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      if (message.type() === 'error') errors.push(message.text());
    });
    const localThree = require.resolve('three/build/three.min.js');
    // Three generates random UUIDs for meshes, buffers and materials. A
    // renderer change must not alter the next shot's spread or fracture
    // seeds in a benchmark. Give the local library its own random stream,
    // as in the CPU harness, leaving gameplay on the seeded page stream.
    const library = seed === undefined ? {path: localThree} : {
      body: `(function(Math) {
        let state = ${seed >>> 0};
        Math.random = () => {
          state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
          return state / 4294967296;
        };
        ${fs.readFileSync(localThree, 'utf8')}
      }).call(window, Object.create(Math));`
    };
    await page.route('https://cdnjs.cloudflare.com/**/three.min.js', route => route.fulfill({
      ...library,
      contentType: 'text/javascript; charset=utf-8'
    }));
    if(scriptSourceRoot)await page.route(`${server.origin}/**/*.js*`,route=>{
      const root=path.resolve(scriptSourceRoot);
      const file=path.resolve(root,new URL(route.request().url()).pathname.slice(1));
      if(file.startsWith(root+path.sep)&&fs.existsSync(file))return route.fulfill({
        path:file,contentType:'text/javascript; charset=utf-8'
      });
      return route.continue();
    });
    if(voxelSourcePath)await page.route('**/voxel_physics.js*',route=>route.fulfill({
      path:path.resolve(voxelSourcePath),contentType:'text/javascript; charset=utf-8'
    }));
    if(gameLoopSourcePath)await page.route('**/js/game-loop.js*',route=>route.fulfill({
      path:path.resolve(gameLoopSourcePath),contentType:'text/javascript; charset=utf-8'
    }));
    if(fixedPose){
      // The gun fires from the animated muzzle. Drive breathing and sway
      // from the replay tick while keeping real CPU and render clocks.
      const rig=fs.readFileSync(path.resolve(scriptSourceRoot||projectRoot,'js/player-character.js'),'utf8');
      const body=rig.replace('const now=performance.now()/1000;', 'const now=simulationTicks/120;');
      if(body===rig)throw new Error('Player animation clock changed. Update the fixed replay.');
      await page.route('**/js/player-character.js*',route=>route.fulfill({
        body,contentType:'text/javascript; charset=utf-8'
      }));
    }
    const startedAt = performance.now();
    await page.goto(`${server.origin}/${reference?'reference.html':'index.html'}`, {waitUntil: 'domcontentloaded'});
    await page.waitForFunction(() => {
      const canvas = document.querySelector('canvas');
      return !!canvas && canvas.width > 0 && canvas.height > 0;
    }, null, {timeout: 15000});
    await page.waitForTimeout(32);
    const readyMs = performance.now() - startedAt;
    if(reference)await page.addScriptTag({path: path.join(projectRoot, 'tests', 'browser', 'direct-control.js')});
    return {
      browser,
      context,
      page,
      server,
      errors,
      readyMs,
      async close() {
        if(sharedBrowser)await context.close();
        else await browser.close();
        await server.close();
      }
    };
  } catch (error) {
    if(sharedBrowser){if(context)await context.close();}
    else if(browser)await browser.close();
    await server.close();
    throw error;
  }
}

// Only fixed-rate profiles disable catch-up shedding. Fail loudly if the
// production loop changes, including when profiling a saved revision.
function fixedReplayLoop(source) {
  const patched=source.replace(/const simulationDeadline=[^;]+;/, 'const simulationDeadline=Infinity;');
  if(patched===source)throw new Error('Could not locate the simulation deadline for fixed replay');
  return patched;
}

module.exports = {findBrowserExecutable, openGamePage, fixedReplayLoop};
