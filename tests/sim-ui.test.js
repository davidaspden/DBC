/**
 * Sim page phone layout, shared flag/debug card and 720/1080/4K + orientation controls (UI only).
 *   node tests/sim-ui.test.js
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resPresetSize, RES_PRESET_ORDER } from '../src/camera.js';
import { mountLabsPanel } from '../src/sim/labs-panel.js';
import { describe as describeFlags, setFlag, toWorkerMask } from '../src/flags.js';
import { describeSimFlags, setSimFlag } from '../src/sim/simflags.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'sim.html'), 'utf8');
const script = /<script type="module">([\s\S]*?)<\/script>/.exec(html)[1];
let passed = 0;
function test(name, fn) { fn(); passed++; console.log(`  PASS  ${name}`); }

const at = (needle) => { const i = html.indexOf(needle); assert.ok(i > 0, `missing ${needle}`); return i; };

test('sim.html: essentials come first, fold-away cards after, in order', () => {
  const order = ['id="viewport-shell"', 'id="m-cov"', 'id="btn-play"', 'id="sel-preset"', 'id="sel-path"', 'id="rng-speed"', 'id="seg-res"', 'id="btn-orient"', 'id="optics-card"', 'id="blur-card"', 'id="more-controls"', 'id="debug-panel-wrap"'];
  let last = -1;
  for (const n of order) { const i = at(n); assert.ok(i > last, `${n} out of order`); last = i; }
  // the matrix card is a fold; everything below the key controls is a <details>
  for (const id of ['matrix-card', 'optics-card', 'blur-card', 'more-controls', 'debug-panel-wrap', 'labs-panel']) {
    assert.match(html, new RegExp(`<details[^>]*id="${id}"`), `${id} should be a <details>`);
  }
  // collapsed by default: only the matrix card opens itself
  for (const id of ['optics-card', 'blur-card', 'more-controls', 'debug-panel-wrap', 'labs-panel']) {
    assert.ok(!new RegExp(`<details[^>]*id="${id}"[^>]*\\bopen\\b`).test(html), `${id} must start collapsed`);
  }
});

test('sim.html: old Labs card and tick-box clutter are gone from the first screen; Pages menu replaces the nav strip', () => {
  assert.ok(!/<details id="labs-panel" class="card"/.test(html));
  assert.ok(!html.includes('id="sel-res"'), 'resolution select replaced by the 720|1080|4K segmented control');
  assert.ok(!html.includes('data-preset="'), 'preset chip wall replaced by one preset select');
  const menu = html.slice(html.indexOf('id="page-menu"'), html.indexOf('</header>'));
  for (const href of ['./index.html', './array.html', './ar.html?sim=arWall', './diag.html']) assert.ok(menu.includes(`href="${href}"`), href);
});

test('sim.html: 720 / 1080 / 4K with a portrait/landscape toggle, using the shared camera sizes', () => {
  for (const res of RES_PRESET_ORDER) assert.ok(html.includes(`data-res="${res}"`), res);
  assert.deepEqual(resPresetSize('4K', 'portrait'), { width: 2160, height: 3840 });
  assert.match(script, /import \{ resPresetSize \} from '\.\/src\/camera\.js\?v=10'/);
  assert.ok(script.includes('resPresetSize(resKey, resOrient)'));
  // portrait frames must not be stretched by the height cap
  assert.ok(script.includes('canvasFrame.style.width'));
});

test('sim.html: every preset still resolves to applyResolution and no preset code touches the removed select', () => {
  assert.ok(!script.includes('selRes'));
  const presetBlock = html.slice(html.indexOf('id="sel-preset"'), html.indexOf('id="sel-path"'));
  const ids = [...presetBlock.matchAll(/<option value="([a-z0-9-]+)"/g)].map((m) => m[1]);
  assert.equal(ids.length, 10);
  for (const id of ids) assert.ok(script.includes(`name === '${id}'`), id);
  assert.ok(html.includes('id="sel-shake"'));
  for (const lv of ['off', 'mild', 'rough', 'brutal']) assert.ok(html.includes(`value="${lv}"`), lv);
  assert.match(script, /import \{[^}]*sampleCameraPose[^}]*\} from '\.\/src\/sim\/paths\.js\?v=1'/);
});

test('sim.html: shared flag presets + debug card wired to the sim worker output', () => {
  assert.match(script, /import \{ mountDebugPanel \} from '\.\/src\/ui\/debug-panel\.js\?v=22'/);
  assert.match(script, /import \{[^}]*renderDebugPipeline[^}]*\} from '\.\/src\/ui\/debug-pipeline\.js\?v=13'/);
  for (const t of ['presets: true', 'pipelineSlot', 'summaryEl: debugSummary', 'renderDebugPipeline(debugPipelineView, msg, state.width, state.height)', 'workerFlags: false']) assert.ok(script.includes(t), t);
  // debug snapshot only while the card is open; default closed
  assert.match(script, /debug: debugOpen\(\)/);
  assert.ok(script.includes('function debugOpen() { return !!(debugPanelWrap && debugPanelWrap.open); }'));
  assert.match(html, /<details id="debug-panel-wrap" class="card fold-card">/);
  assert.ok(!script.includes('debug: true'));
});

test('sim.html: worker posts still carry the flag mask, one frame site, cache-busted modules', () => {
  assert.equal((script.match(/worker\.postMessage\(\s*\{\s*type:\s*'frame'/g) || []).length, 1);
  assert.ok(script.includes('flags: toWorkerMask()'));
  assert.match(script, /labs-panel\.js\?v=3'/);
});

// ---- labs-panel compact mode (workerFlags: false) with a fake DOM -------------------------------
class FakeEl {
  constructor(tag) { this.tag = tag; this.children = []; this.listeners = {}; this.style = {}; this._text = ''; this.value = ''; this.checked = false; this.disabled = false; }
  appendChild(c) { this.children.push(c); return c; }
  addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); }
  set textContent(v) { this._text = v; if (v === '') this.children = []; }
  get textContent() { return this._text; }
  walk(fn) { fn(this); for (const c of this.children) c.walk(fn); }
}
const fakeDoc = { createElement: (t) => new FakeEl(t) };
const checkboxCount = (root) => { let n = 0; root.walk((x) => { if (x.tag === 'input' && x.type === 'checkbox') n++; }); return n; };
const mount = (extra) => {
  const root = new FakeEl('details');
  const state = { pathId: 'snake-h', distanceIn: 10, hfovDeg: 70.7, speedInPerSec: 18, fpsCap: 13, shutterMs: 2, jitter: 0.15, width: 640, height: 360, fcMode: false, labelHeightIn: 6 };
  const api = mountLabsPanel(root, { document: fakeDoc, describeFlags, setFlag, toWorkerMask, describeSimFlags, setSimFlag, getState: () => state, getPresetId: () => 'a53-8-720', download() {}, yieldFn: null, ...extra });
  return { root, api };
};

test('labs-panel: default still lists worker + sim flags; workerFlags:false lists only the sim flags', () => {
  const full = mount({});
  const compact = mount({ workerFlags: false });
  const nSim = describeSimFlags().length;
  assert.equal(checkboxCount(compact.root), nSim);
  assert.equal(checkboxCount(full.root), nSim + describeFlags().length);
  assert.ok(compact.root.children[0].children[0].textContent.startsWith('Sim tools'));
  assert.ok(full.root.children[0].children[0].textContent.startsWith('Labs'));
});

test('labs-panel: compact reset only clears sim flags, never the worker flags', () => {
  const before = toWorkerMask();
  const { api } = mount({ workerFlags: false });
  api.resetAll();
  assert.equal(toWorkerMask(), before);
  assert.equal(api.ui.reset.textContent, 'Reset sim flags OFF');
});

console.log(`sim-ui tests: ${passed} passed`);
