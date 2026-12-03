/**
 * Debug panel flag-section state, wall matrix model, and flag-tied live visibility.
 *   node tests/debug-panel.test.js
 */
import assert from 'node:assert/strict';
import {
  FLAG_DEFS,
  FLAG_GROUPS,
  WARN_FLAG_NAMES,
  STORAGE_KEY,
  resolveFlags,
  buildFlagSectionModel,
  urlAffectsFlag,
  flagOverrideSource,
} from '../src/flags.js';
import {
  CELL_EMPTY,
  CELL_READ,
  CELL_LOW_CONF,
  CELL_CONFLICT,
  CELL_MISSING,
  WALL_NORTH_STAR_SEC,
  WALL_MILESTONE_SEC,
  WALL_FLOOR_SEC,
  WALL_TARGET_SEC,
  WALL_STRETCH_SEC,
  buildWallMatrixModel,
  classifyWallCell,
  formatMs,
  wallGradeClass,
  mountDebugPanel,
} from '../src/ui/debug-panel.js';
import { describeSimFlags } from '../src/sim/simflags.js';

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

console.log('Running debug-panel unit tests...');

test('every product flag has a known group and the four hurt flags are marked warn', () => {
  const ids = new Set(FLAG_GROUPS.map((g) => g.id));
  for (const def of FLAG_DEFS) {
    assert.ok(ids.has(def.group), `${def.name} missing group`);
  }
  const model = buildFlagSectionModel({});
  const all = model.groups.flatMap((g) => g.flags);
  assert.equal(all.length, FLAG_DEFS.length);
  for (const name of WARN_FLAG_NAMES) {
    const row = all.find((f) => f.name === name);
    assert.ok(row, name);
    assert.equal(row.warn, true);
    assert.equal(row.default, false);
  }
  const defaultsOn = all.filter((f) => f.default).map((f) => f.name).sort();
  assert.deepEqual(defaultsOn, ['autoDistanceFromLabel', 'barBloom', 'decodeAnchor', 'fcLabelDefaults', 'latticePredict', 'overlayAlign', 'planeRefine', 'predictRoi', 'shearFailover']);
});

test('flag source badges: default, localStorage, URL (including none / minus / all)', () => {
  assert.equal(flagOverrideSource('decodeAnchor', { search: '', stored: null }), 'default');
  assert.equal(flagOverrideSource('verticalMode', { search: '', stored: { verticalMode: true } }), 'storage');
  assert.equal(flagOverrideSource('verticalMode', { search: '?flags=verticalMode', stored: { verticalMode: false } }), 'url');
  assert.equal(urlAffectsFlag('decodeAnchor', '?flags=none'), true);
  assert.equal(urlAffectsFlag('requirePrefixStrict', '?flags=all'), false, 'all skips exclusive flags');
  assert.equal(urlAffectsFlag('requirePrefixStrict', '?flags=allStrict'), true);
  assert.equal(urlAffectsFlag('decodeAnchor', '?flags=-decodeAnchor'), true);
  assert.equal(urlAffectsFlag('vertFallback', '?flags=cribMatch'), false);

  const stored = { verticalMode: true, overlayAlign: false };
  const none = buildFlagSectionModel({ search: '?flags=none', stored });
  const dec = none.groups.flatMap((g) => g.flags).find((f) => f.name === 'decodeAnchor');
  const vert = none.groups.flatMap((g) => g.flags).find((f) => f.name === 'verticalMode');
  assert.equal(dec.enabled, false);
  assert.equal(dec.source, 'url');
  assert.equal(vert.enabled, false);
  assert.equal(vert.source, 'url');

  const restored = buildFlagSectionModel({ search: '', stored });
  const dec2 = restored.groups.flatMap((g) => g.flags).find((f) => f.name === 'overlayAlign');
  const vert2 = restored.groups.flatMap((g) => g.flags).find((f) => f.name === 'verticalMode');
  assert.equal(dec2.enabled, false);
  assert.equal(dec2.source, 'storage');
  assert.equal(vert2.enabled, true);
  assert.equal(vert2.source, 'storage');

  // Reset-to-defaults is "clear storage then resolve" — URL still wins.
  const afterReset = buildFlagSectionModel({ search: '', stored: null });
  const dec3 = afterReset.groups.flatMap((g) => g.flags).find((f) => f.name === 'decodeAnchor');
  const vert3 = afterReset.groups.flatMap((g) => g.flags).find((f) => f.name === 'verticalMode');
  assert.equal(dec3.enabled, true);
  assert.equal(dec3.source, 'default');
  assert.equal(vert3.enabled, false);
  assert.equal(vert3.source, 'default');
  assert.equal(STORAGE_KEY, 'dbc.flags');
});

test('reload-needed flags are the page-layout ones, not worker bits (except none)', () => {
  const model = buildFlagSectionModel({});
  const rows = model.groups.flatMap((g) => g.flags);
  for (const f of rows) {
    if (f.bit !== null) assert.equal(f.reload, false, `${f.name} is a worker bit and should apply live`);
  }
  assert.equal(rows.find((f) => f.name === 'tallGuide').reload, true);
  assert.equal(rows.find((f) => f.name === 'hudStats').reload, false);
  assert.equal(rows.find((f) => f.name === 'cropFollowRoi').reload, false);
  assert.equal(rows.find((f) => f.name === 'conflictHysteresis').reload, false);
});

test('4x4 wall matrix counts read / missing / retrying, lists pending re-scan, and grades 1s / 4s / 8s', () => {
  assert.equal(classifyWallCell(CELL_READ), 'read');
  assert.equal(classifyWallCell(CELL_LOW_CONF), 'retrying');
  assert.equal(classifyWallCell(CELL_CONFLICT), 'conflict');
  assert.equal(classifyWallCell(CELL_EMPTY), 'missing');
  assert.equal(classifyWallCell(CELL_MISSING), 'missing');

  const states = new Uint8Array([
    CELL_READ, CELL_READ, CELL_LOW_CONF, CELL_EMPTY,
    CELL_READ, CELL_MISSING, CELL_READ, CELL_READ,
    CELL_READ, CELL_READ, CELL_CONFLICT, CELL_READ,
    CELL_READ, CELL_READ, CELL_READ, CELL_EMPTY,
  ]);
  const pending = [];
  const mid = buildWallMatrixModel({
    rows: 4, cols: 4, states, pendingLabels: pending,
    sweepStartMs: 1000, nowMs: 1000 + 5500, completeMs: -1,
  });
  assert.equal(mid.total, 16);
  assert.equal(mid.read, 11);
  assert.equal(mid.retrying, 1);
  assert.equal(mid.conflict, 1);
  assert.equal(mid.missing, 3);
  assert.equal(mid.pendingCount, 5);
  assert.ok(pending.includes('R1C3') && pending.includes('R1C4'));
  assert.ok(pending.includes('R2C2') && pending.includes('R3C3') && pending.includes('R4C4'));
  assert.equal(mid.grade, 'pending');
  assert.equal(formatMs(mid.elapsedMs), '5.50s');
  assert.equal(WALL_NORTH_STAR_SEC, 1);
  assert.equal(WALL_MILESTONE_SEC, 4);
  assert.equal(WALL_FLOOR_SEC, 8);
  assert.equal(WALL_TARGET_SEC, 8);
  assert.equal(WALL_STRETCH_SEC, 4);

  const northStar = buildWallMatrixModel({
    rows: 4, cols: 4, states: new Uint8Array(16).fill(CELL_READ),
    sweepStartMs: 0, completeMs: 900, nowMs: 900,
  });
  assert.equal(northStar.complete, true);
  assert.equal(northStar.grade, 'north-star');
  assert.equal(northStar.pendingCount, 0);
  assert.equal(wallGradeClass(northStar.grade), 'good');

  const milestone = buildWallMatrixModel({
    rows: 4, cols: 4, states: new Uint8Array(16).fill(CELL_READ),
    sweepStartMs: 0, completeMs: 3000, nowMs: 3000,
  });
  assert.equal(milestone.complete, true);
  assert.equal(milestone.grade, 'milestone');
  assert.equal(wallGradeClass(milestone.grade), 'good');

  const floor = buildWallMatrixModel({
    rows: 4, cols: 4, states: new Uint8Array(16).fill(CELL_READ),
    sweepStartMs: 0, completeMs: 7000, nowMs: 7000,
  });
  assert.equal(floor.complete, true);
  assert.equal(floor.grade, 'floor');
  assert.equal(wallGradeClass(floor.grade), 'good');

  const over = buildWallMatrixModel({
    rows: 4, cols: 4, states: new Uint8Array(16).fill(CELL_READ),
    sweepStartMs: 0, completeMs: 9000, nowMs: 9000,
  });
  assert.equal(over.grade, 'over');
  assert.equal(wallGradeClass(over.grade), 'bad');

  const stillGoingOver = buildWallMatrixModel({
    rows: 4, cols: 4, states, sweepStartMs: 0, nowMs: 9000, completeMs: -1,
  });
  assert.equal(stillGoingOver.grade, 'over');
  assert.equal(stillGoingOver.complete, false);
});

// ---- light fake-DOM mount: live sections hide when their flag is off --------
class FakeEl {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.listeners = {};
    this.style = {};
    this.attributes = {};
    this.className = '';
    this._text = '';
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.hidden = false;
    this.open = false;
    this.type = '';
    this.title = '';
    this.id = '';
  }
  appendChild(c) { this.children.push(c); return c; }
  addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); }
  setAttribute(n, v) { this.attributes[n] = v; if (n === 'id') this.id = v; }
  getAttribute(n) { return this.attributes[n]; }
  set textContent(v) { this._text = v; if (v === '') this.children = []; }
  get textContent() { return this._text; }
  walk(fn) { fn(this); for (const c of this.children) c.walk(fn); }
}
const fakeDoc = {
  head: new FakeEl('head'),
  getElementById: (id) => {
    if (id === 'dbc-debug-panel-css') return fakeDoc._style || null;
    return null;
  },
  createElement: (t) => {
    const e = new FakeEl(t);
    if (t === 'style') fakeDoc._style = e;
    return e;
  },
};

test('mount: flag-tied live rows hide when the flag is off and appear when on', () => {
  const root = new FakeEl('div');
  const panel = mountDebugPanel(root, { document: fakeDoc, showWall: true });
  assert.equal(root.children.length, 1);

  const snap = {
    decodeAnchor: { on: 0, errX: 0, errY: 0, errPx: 0 },
    blurGate: { on: 0, modules: 0, dps: 0, warn: 0, skip: 0 },
    cropFollow: { on: 0, x: 0, y: 0, w: 0, h: 0, srcW: 0, srcH: 0 },
    hudStats: { on: 0, p95: 0, lockMs: 0, ppm: 0, speed: '', zoom: '', exp: '' },
    arWall: { on: 0, state: 'LOST' },
    arCompose: { on: 0, composeMs: 0 },
    wall: { visible: 0, rows: 4, cols: 4, states: new Uint8Array(16), sweepStartMs: -1, completeMs: -1, nowMs: 0 },
  };
  panel.updateLive(snap);
  assert.equal(panel.ui.wallSec.hidden, false, 'showWall keeps the matrix section visible');

  const liveSecs = [];
  panel.root.walk((n) => { if (n.attributes && n.attributes['data-live']) liveSecs.push(n); });
  const byId = Object.fromEntries(liveSecs.map((n) => [n.attributes['data-live'], n]));
  assert.equal(byId.decode.hidden, true);
  assert.equal(byId.camera.hidden, true);
  assert.equal(byId.motion.hidden, true);
  assert.equal(byId.perf.hidden, true);
  assert.equal(byId.ar.hidden, true);

  snap.decodeAnchor = { on: 1, errX: -65, errY: -48, errPx: 80.8 };
  snap.cropFollow = { on: 1, x: 10, y: 20, w: 800, h: 600, srcW: 1280, srcH: 720 };
  snap.blurGate = { on: 1, modules: 0.4, dps: 12, warn: 0, skip: 0 };
  snap.arWall = { on: 1, state: 'LOCKED' };
  snap.arCompose = { on: 1, composeMs: 4.88 };
  snap.wall = { visible: 1, rows: 4, cols: 4, states: new Uint8Array(16).fill(CELL_READ), sweepStartMs: 0, completeMs: 3800, nowMs: 3800 };
  panel.updateLive(snap);
  assert.equal(byId.decode.hidden, false);
  assert.equal(byId.camera.hidden, false);
  assert.equal(byId.motion.hidden, false);
  assert.equal(byId.ar.hidden, false);
  assert.equal(panel.ui.wallSec.hidden, false);
  assert.match(panel.ui.wallRead.textContent, /16 \/ 16/);
  assert.match(panel.ui.wallFinish.textContent, /milestone/);
  const hints = [];
  panel.ui.wallSec.walk((n) => { if (n.className === 'dbg-flag-hint') hints.push(n.textContent); });
  assert.ok(hints.some((t) => t === 'North Star 1s · milestone 4s · floor 8s'), 'wall hint shows 1s/4s/8s tiers');
  assert.equal(byId.perf.hidden, true, 'hudStats still off so perf section stays hidden');
});

test('AT2: AR / Sim live section displays state text when snap.arWall.on = 1 and sim flags appear in AR / Sim group', () => {
  const root = new FakeEl('div');
  const toggled = [];
  const panel = mountDebugPanel(root, {
    document: fakeDoc,
    describeSimFlags,
    setSimFlag: (name, val) => { toggled.push([name, val]); },
    showWall: true,
  });

  // Verify sim flags appear in the AR / Sim flag group
  const flagGroups = [];
  panel.ui.groupMounts.walk((n) => {
    if (n.className === 'dbg-flag-group') flagGroups.push(n);
  });
  const arGroup = flagGroups.find((g) => {
    let text = '';
    g.walk((c) => { text += ` ${c.textContent}`; });
    return text.includes('AR / Sim');
  });
  assert.ok(arGroup, 'AR / Sim flag group should be mounted when describeSimFlags is provided');
  let arGroupText = '';
  arGroup.walk((c) => { arGroupText += ` ${c.textContent}`; });
  assert.ok(arGroupText.includes('arWall'), 'arWall sim flag should appear in AR / Sim group');
  assert.ok(arGroupText.includes('arCompose'), 'arCompose sim flag should appear in AR / Sim group');

  // Verify live AR / Sim section shows state text when snap.arWall.on = 1
  const liveSecs = [];
  panel.root.walk((n) => { if (n.attributes && n.attributes['data-live']) liveSecs.push(n); });
  const arSec = liveSecs.find((n) => n.attributes['data-live'] === 'ar');
  assert.ok(arSec, 'AR / Sim live section should exist');

  const snap = {
    arWall: { on: 1, state: 'COASTING' },
    arCompose: { on: 1, composeMs: 3.25 },
    wall: { visible: 1, rows: 4, cols: 4, states: new Uint8Array(16), sweepStartMs: -1, completeMs: -1, nowMs: 100 },
  };
  panel.updateLive(snap);
  assert.equal(arSec.hidden, false, 'AR / Sim section must be visible when snap.arWall.on = 1');

  let trackNode = null;
  let composeNode = null;
  arSec.walk((n) => {
    if (n.id === 'dbg-live-track') trackNode = n;
    if (n.id === 'dbg-live-compose') composeNode = n;
  });
  assert.ok(trackNode, 'track state readout node exists');
  assert.equal(trackNode.textContent, 'COASTING');
  assert.ok(composeNode, 'compose readout node exists');
  assert.equal(composeNode.textContent, '3.25 ms');
});

test('omitting describeSimFlags hides the AR / Sim flag group; showWall:false keeps the matrix hidden even if wall.visible is 1', () => {
  const root = new FakeEl('div');
  const panel = mountDebugPanel(root, { document: fakeDoc, showWall: false });

  const flagGroups = [];
  panel.ui.groupMounts.walk((n) => {
    if (n.className === 'dbg-flag-group') flagGroups.push(n);
  });
  const arGroup = flagGroups.find((g) => {
    let text = '';
    g.walk((c) => { text += ` ${c.textContent}`; });
    return text.includes('AR / Sim');
  });
  assert.equal(arGroup, undefined, 'AR / Sim group is omitted without describeSimFlags');

  const liveSecs = [];
  panel.root.walk((n) => { if (n.attributes && n.attributes['data-live']) liveSecs.push(n); });
  const arSec = liveSecs.find((n) => n.attributes['data-live'] === 'ar');
  assert.ok(arSec, 'AR live section still exists but stays hidden when flags are off');

  const snap = {
    decodeAnchor: { on: 0, errX: 0, errY: 0, errPx: 0 },
    blurGate: { on: 0, modules: 0, dps: 0, warn: 0, skip: 0 },
    cropFollow: { on: 0, x: 0, y: 0, w: 0, h: 0, srcW: 0, srcH: 0 },
    hudStats: { on: 0, p95: 0, lockMs: 0, ppm: 0, speed: '', zoom: '', exp: '' },
    arWall: { on: 0, state: 'LOST' },
    arCompose: { on: 0, composeMs: 0 },
    wall: { visible: 1, rows: 4, cols: 4, states: new Uint8Array(16).fill(CELL_READ), sweepStartMs: 0, completeMs: 100, nowMs: 100 },
  };
  panel.updateLive(snap);
  assert.equal(arSec.hidden, true, 'always-zero arWall / arCompose stay hidden');
  assert.equal(panel.ui.wallSec.hidden, true, 'showWall:false hides matrix even if wall.visible is 1');
  panel.setWallVisible(true);
  assert.equal(panel.ui.wallSec.hidden, true, 'setWallVisible cannot unhide when showWall is false');
});

test('pipelineSlot is mounted into a visible Pipeline section', () => {
  const root = new FakeEl('div');
  const slot = new FakeEl('div');
  slot.id = 'dbg-pipeline';
  const panel = mountDebugPanel(root, { document: fakeDoc, showWall: false, pipelineSlot: slot });
  assert.equal(panel.ui.pipelineSec.hidden, false);
  let found = false;
  panel.ui.pipelineSec.walk((n) => { if (n === slot) found = true; });
  assert.equal(found, true);
});

test('mount without pipelineSlot keeps the Pipeline section hidden', () => {
  const root = new FakeEl('div');
  const panel = mountDebugPanel(root, { document: fakeDoc, showWall: true });
  assert.equal(panel.ui.pipelineSec.hidden, true);
});

console.log(`All ${passed} debug-panel tests passed.`);
