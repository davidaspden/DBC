/**
 * Array page phone layout + capture controls (UI only).
 *   node tests/array-ui.test.js
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resPresetSize, resFallbackLadder, describeGrant, RES_PRESET_ORDER } from '../src/camera.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'array.html'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'src/array/app.js'), 'utf8');
let passed = 0;
function test(name, fn) { fn(); passed++; console.log(`  PASS  ${name}`); }

test('resPresetSize: landscape default, portrait swaps; 4K is 3840x2160 / 2160x3840', () => {
  assert.deepEqual(resPresetSize('4K'), { width: 3840, height: 2160 });
  assert.deepEqual(resPresetSize('4K', 'portrait'), { width: 2160, height: 3840 });
  assert.deepEqual(resPresetSize('1080p', 'landscape'), { width: 1920, height: 1080 });
  assert.deepEqual(resPresetSize('720p', 'portrait'), { width: 720, height: 1280 });
  assert.deepEqual(resPresetSize('bogus'), { width: 1920, height: 1080 });
});

test('resFallbackLadder keeps a portrait ask portrait; landscape ladder unchanged', () => {
  assert.deepEqual(resFallbackLadder(2160, 3840), [[2160, 3840], [1080, 1920], [720, 1280]]);
  assert.deepEqual(resFallbackLadder(3840, 2160), [[3840, 2160], [1920, 1080], [1280, 720]]);
});

test('describeGrant says what was granted and flags a fallback', () => {
  assert.deepEqual(describeGrant('4K', 3840, 2160), { text: 'got 3840\u00d72160 landscape', ok: true, portrait: false });
  const fb = describeGrant('4K', 1080, 1920);
  assert.equal(fb.ok, false);
  assert.ok(fb.text.startsWith('asked 4K, got 1080\u00d71920 portrait') && fb.text.includes('fallback'));
  assert.equal(describeGrant('1080p', 0, 0).text, 'not started');
});

test('array.html: essentials come before the fold-away sections, in order', () => {
  const at = (needle) => { const i = html.indexOf(needle); assert.ok(i > 0, `missing ${needle}`); return i; };
  const order = ['id="cam-stage"', 'id="m-cells"', 'id="btn-start"', 'id="rec-slot"', 'id="seg-res"', 'id="btn-orient"', 'id="btn-zero-tl"', 'id="more-controls"', 'id="map-card"', 'id="settings-card"', 'id="debug-panel-wrap"'];
  let last = -1;
  for (const n of order) { const i = at(n); assert.ok(i > last, `${n} out of order`); last = i; }
  for (const res of ['720p', '1080p', '4K']) assert.ok(html.includes(`data-res="${res}"`));
  assert.deepEqual(RES_PRESET_ORDER, ['720p', '1080p', '4K']);
});

test('array.html: old cycle button gone, ids the app wires still exist, nav links kept in a menu', () => {
  assert.ok(!html.includes('id="btn-res"'));
  for (const id of ['btn-start', 'btn-cal2', 'btn-switch-cam', 'btn-torch', 'btn-shutter', 'btn-dim', 'btn-mode-slide', 'btn-auto-zero', 'btn-undo-zero', 'btn-stand-mode', 'btn-fullbleed', 'btn-fullbleed-exit', 'btn-sound', 'zoom-row', 'rng-zoom', 'lbl-zoom', 'debug-panel-root', 'tape-help-root', 'array-canvas', 'btn-copy-csv', 'btn-reset']) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  }
  const menu = html.slice(html.indexOf('id="page-menu"'), html.indexOf('</header>'));
  for (const href of ['./index.html', './sim.html', './ar.html?sim=arWall', './diag.html']) assert.ok(menu.includes(`href="${href}"`), href);
  assert.ok(!/labs/i.test(html), 'no Labs link on the array page');
});

test('app.js wires the segmented resolution, orientation toggle, presets and inline REC; cache-busters bumped', () => {
  for (const t of ['seg-res', 'btn-orient', 'describeGrant(', 'presets: true', 'fabHost: recSlot', "'dbc.cam'"]) assert.ok(app.includes(t), t);
  assert.ok(!app.includes('cycleResPreset'));
  assert.match(html, /app\.js\?v=21"/);
  assert.ok(app.includes("camera.js?v=10") && app.includes("debug-panel.js?v=21") && app.includes("tape-panel.js?v=21"));
});

console.log(`array-ui tests: ${passed} passed`);
