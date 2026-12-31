'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright-core');
const projectRoot = path.resolve(__dirname, '../..');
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

// Every page uses the packaged Volta game and the same early input guard.
async function openGamePage({browser:sharedBrowser, mobile=false}={}) {
  const server = await startStaticServer(projectRoot);
  let browser=sharedBrowser,context;
  try {
    if(!browser)browser = await chromium.launch({
      executablePath: findBrowserExecutable(),
      headless: true,
      args: browserArgs
    });
    context = await browser.newContext({
      viewport: mobile ? {width:390, height:844} : {width:480, height:270},
      hasTouch: mobile, isMobile: mobile, deviceScaleFactor: mobile ? 2 : 1
    });
    /* This applies to every page/frame and every navigation, before game code.
       Never permit a test to call native pointer lock, including headless runs. */
    await context.addInitScript({path:path.join(projectRoot,'tests','browser','input-safety.js')});
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      if (message.type() === 'error') errors.push(message.text());
    });
    const requests = [];
    const allowed = new Set(['/index.html', '/dist/game.js', '/dist/game_bg.wasm']);
    await context.route('**/*', route => {
      const {origin,pathname} = new URL(route.request().url());
      if (origin !== server.origin || !allowed.has(pathname)) {
        errors.push('Unexpected request for ' + route.request().url());
        return route.abort();
      }
      requests.push(pathname);
      return route.continue();
    });
    await page.goto(server.origin + '/index.html', {waitUntil:'domcontentloaded'});
    await page.waitForFunction(() => {
      const canvas = document.querySelector('canvas');
      return !!canvas && canvas.width > 0 && canvas.height > 0;
    }, null, {timeout: 15000});
    return {
      browser,
      context,
      page,
      server,
      errors,
      requests,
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

module.exports = {openGamePage};
