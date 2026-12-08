/**
 * Sweep test mode for floor tapes (default off): 1.0 s auto-stop, off / Monday alternation, file names,
 * auto-filled sidecar (flags incl. main-thread, fps, resolution, exposure), no stop sheet, 1080p capture.
 *   node tests/sweep-test.test.js
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mountTapePanel } from '../src/ui/tape-panel.js';
import {
  SWEEP_MS, SWEEP_MAIN_FLAGS, sweepStem, sweepTargets, applySweepConfig, restoreFlags, snapshotFlags,
  createSweepCounter, cameraSnapshot, buildSweepBlock, formatSweepResult,
} from '../src/ui/sweep-test.js';
import { FLAG_DEFS, describe as describeFlags, setFlag, toWorkerMask } from '../src/flags.js';
import { MONDAY_ON } from '../src/ui/flag-presets.js';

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
console.log('Running sweep test mode tests...');

const enabledNames = () => describeFlags().filter((f) => f.enabled).map((f) => f.name).sort();
const memStore = () => { const m = {}; return { getItem: (k) => (k in m ? m[k] : null), setItem: (k, v) => { m[k] = v; }, m }; };
const reloadNames = FLAG_DEFS.filter((d) => d.reload).map((d) => d.name);

await test('file names: dbc-<page>-sweep-<off|mon>-<NN>-<timestamp>', () => {
  const d = new Date(2026, 11, 8, 5, 3, 20);
  assert.equal(sweepStem('index', 'off', 3, d), 'dbc-index-sweep-off-03-20261208-050320');
  assert.equal(sweepStem('array', 'mon', 12, d), 'dbc-array-sweep-mon-12-20261208-050320');
});

await test('configs: off = Baseline (worker mask 0, no main-thread prediction), mon = Monday preset exactly; reload flags untouched; transient', () => {
  const persisted = [];
  const spySet = (n, v, persist) => { persisted.push(persist); return setFlag(n, v, persist); };
  const before = snapshotFlags(describeFlags);
  const deps = { defs: FLAG_DEFS, describeFlags, setFlag: spySet };
  const changedOff = applySweepConfig('off', deps);
  assert.ok(changedOff.length > 0);
  assert.equal(toWorkerMask(), 0, 'worker mask is 0 with flags off');
  const on = enabledNames();
  assert.deepEqual(on.filter((n) => !reloadNames.includes(n)), [], 'only reload-only flags can still be on');
  for (const n of SWEEP_MAIN_FLAGS) assert.equal(snapshotFlags(describeFlags)[n], false, n);
  applySweepConfig('mon', deps);
  const defaultsOn = FLAG_DEFS.filter((d) => d.default && !d.exclusive).map((d) => d.name);
  const want = [...new Set([...defaultsOn.filter((n) => !reloadNames.includes(n)), ...MONDAY_ON])].sort();
  assert.deepEqual(enabledNames().filter((n) => !reloadNames.includes(n)), want, 'Monday = defaults + MONDAY_ON and nothing else');
  for (const n of SWEEP_MAIN_FLAGS) assert.equal(snapshotFlags(describeFlags)[n], true, `${n} on in Monday`);
  assert.ok(persisted.length > 0 && persisted.every((p) => p === false), 'flag changes are in-memory only (never written to localStorage)');
  assert.deepEqual(sweepTargets('zzz', FLAG_DEFS), null);
  for (const cfg of ['off', 'mon']) for (const n of ['tapeRecord', 'tapeCompact', 'requirePrefixStrict', ...reloadNames]) assert.ok(!(n in sweepTargets(cfg, FLAG_DEFS)), `${cfg}: ${n} is never touched`);
  restoreFlags(before, deps);
  assert.deepEqual(snapshotFlags(describeFlags), before, 'restore puts every flag back');
});

await test('counter alternates off/mon, numbers per config, persists, resets', () => {
  const st = memStore();
  const c = createSweepCounter(st);
  const seq = [];
  for (let i = 0; i < 5; i++) { const n = c.peek(); seq.push(`${n.cfg}-${n.run}`); c.complete(); }
  assert.deepEqual(seq, ['off-1', 'mon-1', 'off-2', 'mon-2', 'off-3']);
  assert.deepEqual(createSweepCounter(st).peek(), { cfg: 'mon', run: 3 }, 'survives a reload');
  c.reset();
  assert.deepEqual(c.peek(), { cfg: 'off', run: 1 });
});

await test('camera snapshot picks exposure / ISO / fps / size; sidecar block carries flags, main-thread flags, mask, fps, resolution', () => {
  const track = { getSettings: () => ({ width: 1920, height: 1080, frameRate: 29.9, exposureTime: 120, iso: 400, exposureMode: 'manual', focusMode: 'continuous', deviceId: 'SECRET' }) };
  const cam = cameraSnapshot(track);
  assert.deepEqual([cam.width, cam.height, cam.frameRate, cam.exposureTime, cam.iso, cam.exposureMode], [1920, 1080, 29.9, 120, 400, 'manual']);
  assert.ok(!('deviceId' in cam));
  assert.equal(cameraSnapshot(null).iso, null);
  const flags = snapshotFlags(describeFlags);
  const b = buildSweepBlock({ page: 'array', cfg: 'mon', run: 4, stem: 's', flags, workerMask: 0x80000001, fpsRecorded: 24.5, fpsLive: 25, camera: cam, reads: 9, unique: 4, durationMs: 1012.4, frames: 26, distanceIn: 27.5 });
  assert.deepEqual(Object.keys(b.mainThreadFlags), [...SWEEP_MAIN_FLAGS]);
  assert.equal(b.workerMaskHex, '0x80000001');
  assert.equal(b.resolution.width, 1920);
  assert.equal(b.flags.plateSolve, flags.plateSolve);
  assert.equal(b.targetMs, SWEEP_MS);
  assert.ok(formatSweepResult(b, ['tsXabcd', 'tsXwxyz']).includes('9 reads · 4 unique'));
});

function sweepDeps(log) {
  return {
    defs: FLAG_DEFS, describeFlags, setFlag, toWorkerMask,
    onFlagChange: (n, e) => log.changes.push(`${n}=${e}`),
    getTrack: () => ({ getSettings: () => ({ width: 1920, height: 1080, frameRate: 30, exposureTime: 80, iso: 320 }) }),
    setCapture1080: (on) => log.cap.push(on),
  };
}
function sweepFrame(i, payloads) {
  return {
    msg: {
      frameId: i, tFrameMs: 5000 + i * 100, frameW: 64, frameH: 32, flags: toWorkerMask(), clusterCount: 1,
      detections: payloads.map((p, k) => ({ payload: p, repaired: 0, roiCenterX: 10 + k, roiCenterY: 10, roiMajorLen: 40, thetaDeg: 1, roiConfidence: 0.9 })),
    },
    luma: new Uint8Array(64 * 32).fill(i * 9),
    fps: 11.5,
  };
}

await test('panel: default off; enabling shows the next config on REC; one tap records 1.0 s, stops itself, saves both files, no stop sheet; alternates', async () => {
  const before = snapshotFlags(describeFlags);
  const doc = mockDoc();
  const root = doc.createElement('div');
  const toasts = []; const names = []; const blobs = [];
  globalThis.URL.createObjectURL = (b) => { blobs.push(b); return 'blob:x'; };
  globalThis.URL.revokeObjectURL = () => {};
  const log = { changes: [], cap: [] };
  const store = memStore();
  const p = mountTapePanel(root, { document: doc, page: 'index', enabled: true, storage: store, onToast: (m) => toasts.push(m), navigator: { userAgent: 'UA-test' },
    getSidecarExtras: () => ({ distanceIn: 27.5, orientation: 'ladder' }), sweep: sweepDeps(log) });
  const origCreate = doc.createElement;
  doc.createElement = (t) => { const n = origCreate(t); if (t === 'a') n.click = () => names.push(n.download); return n; };
  const fab = all(doc.body, (n) => n.className.includes('dbc-tp-fab'))[0];
  assert.equal(fab.textContent, '● REC', 'sweep mode is off by default');
  assert.equal(p.sweepActive(), false);
  const chk = all(root, (n) => n.tagName === 'INPUT' && n.type === 'checkbox').find((n) => !text(n.parent).includes('Compact'));
  assert.ok(chk && text(chk.parent).includes('Sweep test'), 'sweep checkbox lives in the tape fold');
  assert.equal(chk.checked, false);
  chk.checked = true; chk.listeners.change[0]();
  assert.equal(p.sweepActive(), true);
  assert.deepEqual(log.cap, [true], 'capture switched to 1080p');
  assert.equal(fab.textContent, '● off #01');
  assert.equal(toWorkerMask(), 0);
  // run 1: off
  fab.click();
  assert.equal(p.isRecording(), true);
  for (let i = 0; i < 14; i++) { p.offerFrame(sweepFrame(i, i % 2 ? ['tsXaaaa', 'tsXbbbb'] : ['tsXaaaa'])); await tick(); }
  assert.equal(p.isRecording(), false, 'auto-stopped after the frame at +1.0 s');
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(all(doc.body, (n) => n.className === 'dbc-tp-sheet').length, 0, 'no stop sheet');
  assert.equal(names.length, 2);
  assert.match(names[0], /^dbc-index-sweep-off-01-\d{8}-\d{6}\.dbct$/);
  assert.match(names[1], /^dbc-index-sweep-off-01-\d{8}-\d{6}\.json$/);
  const side = JSON.parse(await blobs[1].text());
  assert.equal(side.distanceIn, 27.5);
  assert.equal(side.sweep.config, 'off');
  assert.equal(side.sweep.run, 1);
  assert.equal(side.sweep.workerMask, 0);
  assert.equal(side.sweep.frames, 11, 'frames at t0..t0+1.0 s inclusive (100 ms apart)');
  assert.ok(side.sweep.durationMs >= 1000 && side.sweep.durationMs < 1100, `duration ${side.sweep.durationMs}`);
  assert.equal(side.sweep.reads, 16, 'reads = decodes summed over frames (6x1 + 5x2... = 16)');
  assert.equal(side.sweep.uniqueIds, 2);
  assert.equal(side.sweep.fpsRecorded, 10);
  assert.equal(side.sweep.fpsLive, 11.5);
  assert.equal(side.sweep.camera.iso, 320);
  assert.equal(side.sweep.camera.exposureTime, 80);
  assert.equal(side.sweep.resolution.width, 1920);
  for (const n of SWEEP_MAIN_FLAGS) assert.equal(side.sweep.mainThreadFlags[n], false, `${n} off in the off run`);
  assert.equal(side.notes, 'sweep off #01');
  assert.equal(side.tapeFilename, names[0]);
  // result strip + next config live
  const strip = all(doc.body, (n) => n.className === 'dbc-tp-sweep-res')[0];
  assert.ok(strip && text(strip).includes('off #01') && text(strip).includes('16 reads') && text(strip).includes('2 unique'));
  assert.equal(fab.textContent, '● mon #01');
  for (const n of SWEEP_MAIN_FLAGS) assert.equal(snapshotFlags(describeFlags)[n], true, `${n} on for the Monday run`);
  // run 2: mon (same 1 s rule, abort path keeps the number)
  fab.click();
  p.offerFrame(sweepFrame(0, []));
  fab.click(); // abort
  assert.equal(p.isRecording(), false);
  assert.equal(fab.textContent, '● mon #01', 'aborted run keeps its number');
  fab.click();
  for (let i = 0; i < 12; i++) { p.offerFrame(sweepFrame(i, ['tsXcccc'])); await tick(); }
  await new Promise((r) => setTimeout(r, 600));
  assert.match(names[2], /^dbc-index-sweep-mon-01-/);
  const side2 = JSON.parse(await blobs[3].text());
  assert.equal(side2.sweep.config, 'mon');
  for (const n of SWEEP_MAIN_FLAGS) assert.equal(side2.sweep.mainThreadFlags[n], true);
  assert.notEqual(side2.sweep.workerMask, 0);
  assert.equal(fab.textContent, '● off #02');
  // switch off: flags restored, 1080p released, label back
  chk.checked = false; chk.listeners.change[0]();
  assert.deepEqual(log.cap, [true, false]);
  assert.equal(fab.textContent, '● REC');
  assert.deepEqual(snapshotFlags(describeFlags), before, 'flags restored when the mode is switched off');
  assert.ok(log.changes.length > 0);
});

await test('sweep needs the tape panel enabled and is absent without opts.sweep; pages wire it; 1080p + restore hooks exist', () => {
  const doc = mockDoc();
  const root = doc.createElement('div');
  mountTapePanel(root, { document: doc, page: 'index', enabled: true, navigator: { userAgent: 'x' } });
  assert.ok(!text(root).includes('Sweep test'));
  const root2 = doc.createElement('div');
  mountTapePanel(root2, { document: doc, page: 'index', enabled: false, sweep: sweepDeps({ changes: [], cap: [] }) });
  assert.ok(!text(root2).includes('Sweep test'));
  const main = fs.readFileSync(path.join(ROOT, 'src/main.js'), 'utf8');
  const arr = fs.readFileSync(path.join(ROOT, 'src/array/app.js'), 'utf8');
  for (const [name, src] of [['main.js', main], ['array/app.js', arr]]) {
    assert.ok(src.includes('sweep: {') && src.includes('setCapture1080: setSweepCapture') && src.includes("'1080p'") && src.includes('FLAG_DEFS'), name);
    assert.ok(src.includes('getTrack:'), name);
  }
  assert.ok(arr.includes('applyArrayFlagLive(name, enabled)') && main.includes('applyLiveFlagSideEffects(name, enabled)'));
});

console.log(`sweep test mode: ${passed} passed`);
