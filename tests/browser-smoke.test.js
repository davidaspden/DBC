/**
 * R9 — Unit tests for `tools/browser-smoke.mjs` (zero-dep CDP smoke helpers).
 *   node tests/browser-smoke.test.js
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseCliArgs,
  findBrowserBinary,
  createStaticRequestHandler,
  runBrowserSmoke,
} from '../tools/browser-smoke.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

await test('R9 parseCliArgs parses defaults and explicit switches', () => {
  const def = parseCliArgs([]);
  assert.equal(def.preset, 'a53-8-720');
  assert.equal(def.flags, '');
  assert.equal(def.simSec, 4);
  assert.equal(def.skipParity, false);

  const custom = parseCliArgs([
    '--browser', 'C:\\chrome.exe',
    '--preset=tele-30',
    '--flags=vertFallback,cribMatch',
    '--sim-sec=2.5',
    '--skip-parity',
    '--timeout-ms=12000',
    '--json=out.json',
  ]);
  assert.equal(custom.browser, 'C:\\chrome.exe');
  assert.equal(custom.preset, 'tele-30');
  assert.equal(custom.flags, 'vertFallback,cribMatch');
  assert.equal(custom.simSec, 2.5);
  assert.equal(custom.skipParity, true);
  assert.equal(custom.timeoutMs, 12000);
  assert.equal(custom.jsonPath, 'out.json');
});

await test('R9 findBrowserBinary honors explicit path, CHROME_PATH, and returns null if absent', () => {
  assert.equal(findBrowserBinary('none', {}, () => true), null);
  assert.equal(findBrowserBinary('/custom/chrome', {}, (p) => p === '/custom/chrome'), '/custom/chrome');
  assert.equal(findBrowserBinary('/missing/chrome', { CHROME_PATH: '/env/chrome' }, (p) => p === '/env/chrome'), null);
  assert.equal(findBrowserBinary(null, { CHROME_PATH: '/env/chrome' }, (p) => p === '/env/chrome'), '/env/chrome');
  assert.equal(findBrowserBinary(null, {}, () => false), null);
});

await test('R9 runBrowserSmoke degrades cleanly to skipped when no browser is present', async () => {
  const res = await runBrowserSmoke({ browserPath: 'none' });
  assert.equal(res.ok, true);
  assert.equal(res.skipped, true);
  assert.match(res.reason, /no Chrome\/Chromium\/Edge/i);
});

await test('R9 createStaticRequestHandler serves array.html and src/array/app.js cleanly and blocks traversal', () => {
  const handler = createStaticRequestHandler(rootDir);
  const invoke = (url) => {
    let status = 0;
    let headers = {};
    let body = null;
    handler(
      { url },
      {
        writeHead(s, h = {}) { status = s; headers = h; },
        end(data) { body = data; },
      },
    );
    return { status, headers, text: body ? Buffer.from(body).toString('utf8') : '' };
  };

  const htmlRes = invoke('/array.html');
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers['Content-Type'] || '', /text\/html/);
  assert.match(htmlRes.text, /src="\.\/src\/array\/app\.js(?:\?v=\d+)?"/);

  const jsRes = invoke('/src/array/app.js');
  assert.equal(jsRes.status, 200);
  assert.match(jsRes.headers['Content-Type'] || '', /application\/javascript/);

  const travRes = invoke('/..%2Fpackage.json');
  assert.equal(travRes.status, 403);
});

console.log(`All ${passed} R9 browser-smoke unit tests passed.`);
