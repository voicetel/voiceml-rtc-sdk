// CI check for this example: opens index.html in headless Chromium with the
// jsDelivr URL answered by the locally built dist/browser/voiceml-rtc.min.js,
// and the token server by a token minted with made-up credentials. Passes if
// the page loads the global, registers a Device and throws nothing.
//
// Run from the repository root after `npm run build`:
//   node examples/cdn-script-tag/check.mjs
// Every other request, WebSockets included, is refused, so nothing leaves
// the machine.

import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { createAccessToken } from '../token-server/token.mjs';

const here = new URL('./', import.meta.url);
const root = new URL('../../', import.meta.url);
const html = await readFile(new URL('index.html', here), 'utf8');
const { version } = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));

// The page pins a published version, which may be older than this checkout's:
// scripts/cdn-pins.mjs checks which. Here its URL is answered with the local
// bundle, whatever version it names.
const cdn = html.match(/src="(https:\/\/cdn\.jsdelivr\.net\/npm\/@voicetel\.com\/voiceml-rtc@\d[^/"]*\/dist\/browser\/voiceml-rtc\.min\.js)"/)?.[1];
if (!cdn) throw new Error('index.html should load voiceml-rtc.min.js from jsDelivr, at a pinned version');

const token = createAccessToken({
  accountSid: `AC${'0'.repeat(32)}`,
  apiKeySid: `SK${'1'.repeat(32)}`,
  apiKeySecret: 'not-a-real-secret',
  identity: 'alice',
});

const page$ = 'http://example.test/';
const files = {
  [page$]: { type: 'text/html', body: html },
  [`${page$}app.js`]: { type: 'text/javascript', body: await readFile(new URL('app.js', here)) },
  [cdn]: { type: 'text/javascript', body: await readFile(new URL('dist/browser/voiceml-rtc.min.js', root)) },
};

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.route('**/*', (route) => {
    const url = route.request().url();
    if (url.startsWith('http://localhost:3000/api/token')) {
      return route.fulfill({ contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify({ token }) });
    }
    const file = files[url];
    return file ? route.fulfill({ contentType: file.type, body: file.body }) : route.abort();
  });

  // page.route does not see WebSockets: close every one, so the device never
  // reaches the platform with the made-up token.
  let sockets = 0;
  await page.routeWebSocket(/.*/, (socket) => {
    sockets += 1;
    socket.close();
  });

  await page.goto(page$);
  const loaded = await page.evaluate(() => ({
    device: typeof globalThis.VoiceML?.Device,
    version: globalThis.VoiceML?.VERSION,
  }));
  if (loaded.device !== 'function') throw new Error('The bundle did not define VoiceML.Device');
  if (loaded.version !== version) throw new Error(`The bundle is ${loaded.version}, the package ${version}`);

  // Register: the token is fetched and a Device made, which opens its
  // signalling socket. That is closed at once, so it keeps trying; enough.
  await page.click('#register');
  await page.waitForTimeout(1500);
  const log = await page.textContent('#log');
  if (/Failed/.test(log ?? '')) throw new Error(`The page reported: ${log}`);
  if (errors.length) throw new Error(`The page threw: ${errors.join('; ')}`);
  if (sockets === 0) throw new Error('The Device opened no signalling socket');

  console.log(`cdn-script-tag: loaded the local bundle ${loaded.version} and created a Device`);
} finally {
  await browser.close();
}
