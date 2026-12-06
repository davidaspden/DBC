/**
 * ZIG-36 — shared tape panel (`src/ui/tape-panel.js`): session caps / auto-stop, DOM states
 * (REC button, banner + glow while recording, save sheet after stop), share fallback and page wiring.
 *   node tests/tape-panel.test.js
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createTapeSession, mountTapePanel, shareTapeFiles, formatTapeCounter, makeTapeStem, tapeModeHref, TAPE_QUICK_HOWTO,
} from '../src/ui/tape-panel.js';
import { parseTapeBytes } from '../tools/replay.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function mockDoc() {
  const byId = new Map();
  function node(tag) {
    const n = {
      tagName: tag.toUpperCase(), className: '', textContent: '', style: {}, attrs: {}, children: [], parent: null,
      listeners: {}, value: '', checked: false, type: '', id: '',
      classList: {
        add(c) { const s = new Set(n.className.split(' ').filter(Boolean)); s.add(c); n.className = [...s].join(' '); },
        remove(c) { n.className = n.className.split(' ').filter((x) => x && x !== c).join(' '); },
        contains(c) { return n.className.split(' ').includes(c); },
      },
      setAttribute(k, v) { n.attrs[k] = String(v); },
      getAttribute(k) { return k in n.attrs ? n.attrs[k] : null; },
      appendChild(c) { c.parent = n; n.children.push(c); if (c.id) byId.set(c.id, c); return c; },
      remove() { if (n.parent) n.parent.children = n.parent.children.filter((x) => x !== n); n.parent = null; },
      addEventListener(t, f) { (n.listeners[t] ||= []).push(f); },
      click() { for (const f of n.listeners.click || []) f(); },
    };
    return n;
  }
  const doc = { createElement: node, getElementById: (id) => byId.get(id) || null };
  doc.head = node('head');
  doc.body = node('body');
  return doc;
}

function all(n, pred, acc = []) { if (pred(n)) acc.push(n); for (const c of n.children) all(c, pred, acc); return acc; }
function text(n) { return [n.textContent, ...n.children.map(text)].join('\n'); }
const tick = () => new Promise((r) => setTimeout(r, 0));

let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log(`  PASS  ${name}`); }

console.log('Running ZIG-36 tape panel tests...');

function frameMsg(i, w, h, payload) {
  return {
    frameId: i, tFrameMs: i * 33.3, frameW: w, frameH: h, flags: 5, clusterCount: 1,
    detections: payload ? [{ payload, repaired: 0, roiX: 4, roiY: 4, roiW: 40, roiH: 12, roiCenterX: 24, roiCenterY: 10, roiMajorLen: 40, thetaDeg: 1, roiConfidence: 0.9 }] : [],
    tapeRois: Int32Array.of(8, 8, 32, 16),
  };
}

await test('session records frames with live metadata and auto-stops at the frame cap', async () => {
  let capped = null;
  const caps = { full: { maxFrames: 3, maxBytes: 1 << 30, maxDurationMs: 60000 }, compact: { maxFrames: 3, maxBytes: 1 << 30, maxDurationMs: 60000 } };
  const s = createTapeSession({ page: 'index', caps, onCap: (r) => { capped = r; } });
  s.start({ compact: false, meta: { workerFlags: 5 } });
  const w = 64, h = 32;
  const luma = new Uint8Array(w * h).fill(90);
  for (let i = 0; i < 6; i++) { s.offerFrame({ msg: frameMsg(i, w, h, 'tsXabc'), luma }); await tick(); }
  assert.equal(s.isRecording(), false);
  assert.equal(capped, 'frames');
  await s.whenIdle();
  const parsed = parseTapeBytes(s.exportBytes());
  assert.equal(parsed.frames.length, 3);
  assert.equal(parsed.header.meta.workerFlags, 5);
  assert.equal(parsed.frames[0].meta.live.flags, 5);
  assert.equal(parsed.frames[0].meta.live.decodes[0].payload, 'tsXabc');
  assert.deepEqual([...s.payloads], ['tsXabc']);
});

await test('compact session asks the worker for RoIs only while recording', async () => {
  const s = createTapeSession({ page: 'array' });
  assert.equal(s.wantsRois(), false);
  s.start({ compact: true });
  assert.equal(s.wantsRois(), true);
  s.offerFrame({ msg: frameMsg(0, 256, 128, ''), luma: new Uint8Array(256 * 128) });
  s.stop();
  assert.equal(s.wantsRois(), false);
  await s.whenIdle();
  const parsed = parseTapeBytes(s.exportBytes());
  assert.equal(parsed.header.meta.compact, true);
  assert.equal(parsed.frames[0].meta.compact.crops.length, 1);
});

await test('panel: REC -> banner + glow with live counter -> Stop -> save sheet -> Download clears it', async () => {
  const doc = mockDoc();
  const root = doc.createElement('div');
  const toasts = [];
  const downloads = [];
  globalThis.URL.createObjectURL = () => 'blob:x';
  globalThis.URL.revokeObjectURL = () => {};
  const p = mountTapePanel(root, { document: doc, page: 'index', enabled: true, compactDefault: true, onToast: (m) => toasts.push(m), navigator: { userAgent: 'test' } });
  const origCreate = doc.createElement;
  doc.createElement = (t) => { const n = origCreate(t); if (t === 'a') n.click = () => downloads.push(n.download); return n; };
  const howto = text(root);
  for (const line of TAPE_QUICK_HOWTO) assert.ok(howto.includes(line));
  assert.ok(TAPE_QUICK_HOWTO.length <= 3);
  const fab = all(doc.body, (n) => n.className.includes('dbc-tp-fab'))[0];
  assert.ok(fab, 'REC button mounted on body');
  assert.ok(doc.getElementById('dbc-tape-panel-style'), 'styles injected once');
  fab.click();
  assert.equal(p.isRecording(), true);
  assert.equal(p.wantsRois(), true, 'Compact defaults from tapeCompact');
  assert.ok(all(doc.body, (n) => n.className === 'dbc-tp-banner').length === 1);
  assert.ok(all(doc.body, (n) => n.className === 'dbc-tp-glow').length === 1);
  const luma = new Uint8Array(64 * 32);
  for (let i = 0; i < 3; i++) { luma.fill(i * 40); p.offerFrame({ msg: frameMsg(i, 64, 32, 'tsXq'), luma }); await tick(); }
  const stop = all(doc.body, (n) => n.tagName === 'BUTTON' && n.textContent === '■ Stop')[0];
  stop.click();
  assert.equal(p.isRecording(), false);
  assert.equal(all(doc.body, (n) => n.className === 'dbc-tp-banner').length, 0);
  const sheet = all(doc.body, (n) => n.className === 'dbc-tp-sheet')[0];
  assert.ok(sheet && text(sheet).includes('tape ready'));
  assert.ok(text(sheet).includes('1 labels read'));
  const dl = all(sheet, (n) => n.textContent === 'Download')[0];
  dl.click();
  await new Promise((r) => setTimeout(r, 450));
  assert.equal(downloads.length, 2);
  assert.ok(downloads[0].endsWith('.dbct') && downloads[1].endsWith('.json'));
  assert.equal(all(doc.body, (n) => n.className === 'dbc-tp-sheet').length, 0);
});

await test('panel off (no ?tape=1): how-to + "Turn on tape mode" link keeping other query params, no REC button', async () => {
  const doc = mockDoc();
  const root = doc.createElement('div');
  const p = mountTapePanel(root, { document: doc, page: 'array', enabled: false, location: { href: 'https://x/array.html?flags=none' } });
  assert.equal(all(doc.body, (n) => n.className.includes('dbc-tp-fab')).length, 0);
  const link = all(root, (n) => n.tagName === 'A' && n.textContent === 'Turn on tape mode')[0];
  assert.equal(link.href, 'https://x/array.html?flags=none&tape=1');
  assert.equal(p.wantsRois(), false);
  assert.equal(p.offerFrame({ msg: frameMsg(0, 8, 8, ''), luma: new Uint8Array(64) }), false);
  assert.equal(tapeModeHref(null), '?tape=1');
});

await test('shareTapeFiles: native files, then .txt fallback, else unsupported', async () => {
  const shared = [];
  const navTxt = { canShare: ({ files }) => files[0].type === 'text/plain', share: async ({ files }) => { shared.push(files.map((f) => f.name)); } };
  assert.equal(await shareTapeFiles(navTxt, { bytes: new Uint8Array(4), json: '{}', stem: 's' }), 'shared-txt');
  assert.deepEqual(shared[0], ['s.dbct.txt', 's.json.txt']);
  const navAll = { canShare: () => true, share: async () => {} };
  assert.equal(await shareTapeFiles(navAll, { bytes: new Uint8Array(4), json: '{}', stem: 's' }), 'shared');
  const navCancel = { canShare: () => true, share: async () => { const e = new Error('x'); e.name = 'AbortError'; throw e; } };
  assert.equal(await shareTapeFiles(navCancel, { bytes: new Uint8Array(4), json: '{}', stem: 's' }), 'cancelled');
  assert.equal(await shareTapeFiles({}, { bytes: new Uint8Array(4), json: '{}', stem: 's' }), 'unsupported');
});

await test('helpers and page wiring: index + array mount the shared panel, old buttons gone', async () => {
  assert.equal(makeTapeStem('array', new Date(2026, 11, 7, 23, 5, 9)), 'dbc-array-20261207-230509');
  assert.equal(formatTapeCounter({ durationMs: 3200, frameCount: 96, storedBytes: 14.1 * 1048576, maxBytes: 192 * 1048576 }), '3.2 s · 96 fr · 14.1/192 MB');
  for (const [html, js] of [['index.html', 'src/main.js'], ['array.html', 'src/array/app.js']]) {
    const h = fs.readFileSync(path.join(ROOT, html), 'utf8');
    const j = fs.readFileSync(path.join(ROOT, js), 'utf8');
    assert.ok(!h.includes('btn-tape') && !h.includes('tape-sidecar-bar'), `${html} still has old tape controls`);
    assert.ok(j.includes('mountTapePanel(') && j.includes("isOn('tapeCompact')") && j.includes('tapeRois:'), `${js} not wired to the tape panel`);
  }
});

await test('fabHost: REC button mounts inline in the given host, not on the body', async () => {
  const doc = mockDoc();
  const root = doc.createElement('div');
  const host = doc.createElement('div');
  mountTapePanel(root, { document: doc, page: 'array', enabled: true, fabHost: host, navigator: { userAgent: 'test' } });
  const inHost = all(host, (n) => n.className.includes('dbc-tp-fab'));
  assert.equal(inHost.length, 1);
  assert.ok(inHost[0].className.includes('inline'));
  assert.equal(all(doc.body, (n) => n.className.includes('dbc-tp-fab')).length, 0);
});

console.log(`ZIG-36 tape panel tests: ${passed} passed`);
