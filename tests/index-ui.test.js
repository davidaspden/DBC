/**
 * Index page phone layout (stats fold, Tools fold, REC in the control row), fold memory and the
 * REC Share fixes (UI only; decoder, worker and flag defaults are untouched).
 *   node tests/index-ui.test.js
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rememberFold, closeFoldOnAction, FOLD_KEY } from '../src/ui/fold-memory.js';
import { shareTapeFiles, SHARE_MAX_BYTES } from '../src/ui/tape-panel.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const main = fs.readFileSync(path.join(ROOT, 'src/main.js'), 'utf8');
let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log(`  PASS  ${name}`); }

const idCount = (id) => (html.match(new RegExp(`id="${id}"`, 'g')) || []).length;

await test('every element main.js looks up by id still exists exactly once', () => {
  const ids = new Set();
  for (const m of main.matchAll(/getElementById\('([^']+)'\)/g)) ids.add(m[1]);
  assert.ok(ids.size > 40);
  for (const id of ids) {
    if (id === 'dbg-pipeline' || id === 'debug-panel-root' || id === 'tape-help-root' || id === 'rec-slot') assert.equal(idCount(id), 1, id);
    else assert.equal(idCount(id), 1, `#${id} should appear once in index.html`);
  }
});

await test('stats collapse into one live line; tiles sit inside the closed fold', () => {
  const fold = /<details id="stats-fold"[^>]*>([\s\S]*?)<\/details>/.exec(html);
  assert.ok(fold && !/\sopen[\s>]/.test(fold[0].split('>')[0] + '>'), 'stats fold exists and is closed by default');
  const summary = /<summary[\s\S]*?<\/summary>/.exec(fold[1])[0];
  for (const id of ['hud-t-total', 'hud-agree', 'hud-theta']) assert.ok(summary.includes(`id="${id}"`), `${id} in the summary line`);
  const body = fold[1].slice(fold[1].indexOf('</summary>'));
  for (const id of ['hud-t-capture', 'hud-t-roi', 'hud-t-decode', 'hud-res', 'hud-focus', 'hud-path', 'hud-stats-row', 'hud-ppm', 'hud-lens']) assert.ok(body.includes(`id="${id}"`), `${id} in the expanded tiles`);
});

await test('Tools fold holds the rarely used buttons; the daily ones stay in the control row', () => {
  const tools = /<details id="tools-fold"[\s\S]*?<\/details>/.exec(html)[0];
  for (const id of ['btn-debug', 'btn-inventbar', 'btn-uboat', 'btn-synth', 'btn-file', 'btn-capture', 'btn-lens-probe', 'tape-help-root']) assert.ok(tools.includes(`id="${id}"`), `${id} belongs in Tools`);
  const rest = html.replace(tools, '');
  for (const id of ['btn-start', 'btn-res', 'btn-shutter', 'btn-sound', 'btn-torch', 'rec-slot']) assert.ok(rest.includes(`id="${id}"`), `${id} stays handy`);
  assert.ok(!/id="tools-fold"[^>]*\sopen/.test(html), 'Tools closed by default');
  assert.ok(!html.includes('Floor tape</b>') && !html.includes('btn-tape'));
  assert.ok(main.includes("fabHost: document.getElementById('rec-slot')") && main.includes('initFolds(document)'));
});

await test('nav links collapse behind the Menu pill and the cache-buster moved', () => {
  assert.match(html, /#nav-links \{ display: none;/);
  assert.match(html, /src\/main\.js\?v=24/);
  assert.ok(main.includes("tape-panel.js?v=23") && main.includes("fold-memory.js?v=1"));
});

function fakeDetails(id) {
  const l = {};
  return { id, open: false, addEventListener: (t, f) => { (l[t] ||= []).push(f); }, fire: (t, e) => (l[t] || []).forEach((f) => f(e)) };
}
const memStore = () => { const m = {}; return { getItem: (k) => (k in m ? m[k] : null), setItem: (k, v) => { m[k] = v; }, m }; };

await test('fold memory restores and saves open state; close-on-action closes after a button tap', () => {
  const st = memStore();
  const a = fakeDetails('tools-fold');
  assert.equal(rememberFold(a, { storage: st }), true);
  assert.equal(a.open, false, 'no saved value keeps the default');
  a.open = true; a.fire('toggle');
  assert.deepEqual(JSON.parse(st.m[FOLD_KEY]), { 'tools-fold': true });
  const b = fakeDetails('tools-fold');
  rememberFold(b, { storage: st });
  assert.equal(b.open, true, 'restored');
  b.open = false; b.fire('toggle');
  assert.deepEqual(JSON.parse(st.m[FOLD_KEY]), { 'tools-fold': false });
  assert.equal(rememberFold(fakeDetails(''), { storage: st }), false);
  assert.equal(rememberFold(fakeDetails('x'), { storage: { getItem() { throw new Error('no'); }, setItem() {} } }), true, 'bad storage never throws');
  const c = fakeDetails('c'); c.open = true; closeFoldOnAction(c);
  c.fire('click', { target: { closest: (s) => (s === 'button' ? null : null) } });
  assert.equal(c.open, true, 'a tap that is not on a button leaves it open');
  c.fire('click', { target: { closest: () => ({}) } });
  assert.equal(c.open, false);
});

await test('shareTapeFiles: ONE share call with [dbct, json]; >50 MiB never calls share; errors are reported', async () => {
  const calls = [];
  const nav = { canShare: () => true, share: async (d) => { calls.push(d.files.map((f) => f.name)); } };
  assert.equal(await shareTapeFiles(nav, { bytes: new Uint8Array(8), json: '{}', stem: 's' }), 'shared');
  assert.deepEqual(calls, [['s.dbct', 's.json']]);
  const big = { canShare: () => true, share: async () => { calls.push('BIG'); } };
  assert.equal(await shareTapeFiles(big, { bytes: { byteLength: SHARE_MAX_BYTES + 1 }, json: '{}', stem: 's' }), 'too-large');
  assert.ok(!calls.includes('BIG'));
  const denied = { canShare: () => true, share: async () => { const e = new Error('x'); e.name = 'NotAllowedError'; throw e; } };
  const out = {};
  assert.equal(await shareTapeFiles(denied, { bytes: new Uint8Array(8), json: '{}', stem: 's' }, out), 'failed');
  assert.equal(out.error, 'NotAllowedError');
  // share is invoked synchronously from the caller (no await first), so the tap's user activation is intact
  let sync = false;
  const p = shareTapeFiles({ canShare: () => true, share: async () => { sync = true; } }, { bytes: new Uint8Array(8), json: '{}', stem: 's' });
  assert.equal(sync, true);
  await p;
});

console.log(`index-ui tests: ${passed} passed`);
