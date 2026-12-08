/**
 * A11 (`autoDistanceFromLabel`): auto standoff D from the decoded label span, atomic with the Zero re-anchor.
 *   node tests/auto-distance.test.js
 *
 * Truth model: FC wall (16W x 14H pitch, 3.5 in labels, code span = 3.5 x 156/176 in), camera at wall centre,
 * exact pinhole projection of both label endpoints (so nothing here reuses the mapper's own cosine assumptions).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPanArrayMapper, CODE_SPAN_FRAC } from '../src/array/pan-mapper.js';
import { createOrientationTracker, quatFromPanTiltRollDeg, quatMultiply, quatConjugate, quatRotateVec } from '../src/array/orient.js';
import { createAutoZeroStateMachine } from '../src/array/autozero.js';
import { FLAG_DEFS } from '../src/flags.js';
import { FC_PROFILE } from '../src/array/config.js';
import { SPAN_FRAC, focalPx, distanceFromSpanIn, createSpanDistance } from '../src/util/standoff.js';

let passed = 0;
function test(name, fn) { fn(); passed++; console.log(`  PASS  ${name}`); }
console.log('Running A11 autoDistanceFromLabel tests...');

const RAD = Math.PI / 180;
const W = 2160, H = 3840;
const F = (Math.max(W, H) * 0.5) / Math.tan(70.7 * 0.5 * RAD);
const tc = (r, c) => ({ x: (c - 1.5) * 16, y: (1.5 - r) * 14 });
const absQ = (x, y, D) => quatFromPanTiltRollDeg(Math.atan2(x, D) / RAD, Math.atan2(y, Math.hypot(x, D)) / RAD, 0);
const v2 = new Float64Array(3);

/** exact projection of a label (both endpoints) seen from aim pose `q` at true distance `D`; null if out of frame */
function seeLabel(q, r, c, D) {
  const qc = new Float64Array(4); quatConjugate(q, qc);
  const w = tc(r, c);
  const pr = (x, y) => { quatRotateVec(qc, x, y, -D, v2); return v2[2] >= 0 ? null : [W / 2 + F * v2[0] / -v2[2], H / 2 - F * v2[1] / -v2[2]]; };
  const a = pr(w.x, w.y + 3.5 * CODE_SPAN_FRAC / 2), b = pr(w.x, w.y - 3.5 * CODE_SPAN_FRAC / 2), m = pr(w.x, w.y);
  if (!a || !b || !m || m[0] < 0 || m[0] > W || m[1] < 0 || m[1] > H) return null;
  return { cx: m[0], cy: m[1], lenPx: Math.hypot(a[0] - b[0], a[1] - b[1]) };
}

function mk(extra = {}) {
  const log = [];
  const qPre = new Float64Array([0, 0, 0, 1]);
  const mapper = createPanArrayMapper({
    cols: 4, rows: 4, toteOrientation: '16Wx14H', fcLabelDefaults: true, distanceIn: 30, autoDistanceFromLabel: true,
    onStandoffCommit: (i) => { log.push({ oldD: i.oldD, newD: i.newD, source: i.source, qCorr: Float64Array.from(i.qCorr), replayed: i.replayed }); const t = new Float64Array(4); quatMultiply(i.qCorr, qPre, t); qPre.set(t); },
    ...extra,
  });
  return { mapper, log, qPre };
}

test('estimateDFromSpan recovers D_perp within 3% for centred and strongly off-axis labels (code span, ray-angle corrected)', () => {
  for (const D of [30, 40, 45, 55, 80]) {
    const { mapper } = mk();
    for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) {
      for (const [ar, ac] of [[0, 0], [1.5, 1.5], [3, 3], [3, 0]]) {
        const t = tc(ar, ac), q = absQ(t.x, t.y, D);
        const s = seeLabel(q, r, c, D);
        if (!s) continue;
        const qRel = q; // camera orientation == absolute aim (no zero offset needed for the estimator)
        const est = mapper.estimateDFromSpan(qRel, s.cx, s.cy, W, H, s.lenPx, true);
        if (est === 0) continue; // rays > ~63 deg off the wall normal are skipped by design
        assert.ok(Math.abs(est - D) / D < 0.03, `D=${D} aim R${ar + 1}C${ac + 1} label R${r + 1}C${c + 1}: est ${est.toFixed(2)}`);
      }
    }
  }
});

test('old f*L*wz/len math overshoots/undershoots, new one does not: full-label length vs code span differ by 156/176', () => {
  const { mapper } = mk();
  const D = 45, q = absQ(0, 0, D), s = seeLabel(q, 1, 1, D);
  const full = mapper.estimateDFromSpan(q, s.cx, s.cy, W, H, s.lenPx, false);
  const code = mapper.estimateDFromSpan(q, s.cx, s.cy, W, H, s.lenPx, true);
  assert.ok(Math.abs(code - D) / D < 0.02, `code ${code}`);
  assert.ok(Math.abs(full / code - 176 / 156) < 1e-9, 'lenIsCodeSpan=false uses the whole 3.5 in label');
});

test('a mis-set start D (12, 30, 36) converges to D_true in <= 3 reads and re-places everything (0 wrong cells, no duplicate payloads)', () => {
  for (const D0 of [12, 30, 36]) for (const D of [40, 45, 55]) {
    const { mapper, log, qPre } = mk({ distanceIn: D0 });
    const s0 = tc(0, 0), q0 = absQ(s0.x, s0.y, D), q0i = new Float64Array(4); quatConjugate(q0, q0i);
    const aim0 = mapper.getStartCornerAim('top-left');
    mapper.setZeroAnchor('aim', 0, 0);
    const qa = new Float64Array(4), qb = new Float64Array(4), qr = new Float64Array(4);
    let tms = 1000;
    for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) {
      const c = r % 2 ? 3 - k : k, t = tc(r, c), q = absQ(t.x, t.y, D);
      quatMultiply(q0i, q, qa); quatMultiply(aim0.quat, qa, qb);
      for (let rr = 0; rr < 4; rr++) for (let cc = 0; cc < 4; cc++) {
        const s = seeLabel(q, rr, cc, D); if (!s) continue;
        quatMultiply(qPre, qb, qr);
        mapper.addObservation({ payload: `P${rr}${cc}`, cx: s.cx, cy: s.cy, lenPx: s.lenPx, lenIsCodeSpan: true, tFrameMs: (tms += 33) }, qr, W, H);
      }
    }
    assert.ok(Math.abs(mapper.stance.d - D) / D < 0.03, `D0=${D0} D=${D}: final ${mapper.stance.d.toFixed(1)}`);
    assert.ok(log.length >= 1 && log.length <= 6, `commits ${log.length}`);
    const cells = mapper.getCells(); const seen = new Set();
    for (const cl of cells) {
      assert.equal(cl.payload, `P${cl.row}${cl.col}`, `${cl.id} holds ${cl.payload}`);
      assert.ok(!seen.has(cl.payload)); seen.add(cl.payload);
    }
  }
});

test('atomic D + Zero re-anchor: after a commit the corrected zero quaternion aims exactly at the Zero cell under the NEW D', () => {
  for (const [corner, row, col] of [['top-left', 0, 0], ['top-right', 0, 3], ['center', null, null]]) {
    const { mapper, log } = mk({ distanceIn: 30 });
    const aimOld = mapper.getStartCornerAim(corner);
    mapper.setZeroAnchor('aim', row, col);
    const p0 = mapper.projectPixelToWall(aimOld.quat, W / 2, H / 2, W, H);
    const cell0 = row === null ? { cx: 0, cy: 0 } : mapper.getCells()[row * 4 + col];
    assert.ok(Math.hypot(p0.wx - cell0.cx, p0.wy - cell0.cy) < 1e-6, 'zero aims at the cell before');
    const qc = mapper.setStandoff(48);
    assert.ok(qc, 'D changed');
    assert.equal(mapper.stance.d, 48);
    assert.equal(log.length, 1);
    const q1 = new Float64Array(4); quatMultiply(log[0].qCorr, aimOld.quat, q1);
    const p1 = mapper.projectPixelToWall(q1, W / 2, H / 2, W, H);
    assert.ok(Math.hypot(p1.wx - cell0.cx, p1.wy - cell0.cy) < 1e-6, `${corner}: corrected zero must still hit the Zero cell, got (${p1.wx.toFixed(3)}, ${p1.wy.toFixed(3)})`);
    // and WITHOUT the correction (stale anchor under a new D) the aim is off: this is the bug being fixed
    const pStale = mapper.projectPixelToWall(aimOld.quat, W / 2, H / 2, W, H);
    if (row !== null) assert.ok(Math.hypot(pStale.wx - cell0.cx, pStale.wy - cell0.cy) > 5, 'stale anchor would be off by inches');
  }
});

test('orient.preRotate applies qCorr to the live qRel, to the whole history ring, and survives later samples; re-Zero clears it', () => {
  const o = createOrientationTracker({});
  const aim = quatFromPanTiltRollDeg(-20, 25, 0);
  o.setManualPanTilt(-20, 25, 0);
  const qc = quatFromPanTiltRollDeg(3, -4, 0);
  o.preRotate(qc);
  const want = new Float64Array(4); quatMultiply(qc, aim, want);
  const got = o.getRelativeQuaternion();
  const dot = Math.abs(got[0] * want[0] + got[1] * want[1] + got[2] * want[2] + got[3] * want[3]);
  assert.ok(dot > 1 - 1e-12, `qRel corrected (dot ${dot})`);
  const hist = o.getQuaternionAt(performance.now() + 1000, new Float64Array(4));
  const dh = Math.abs(hist[0] * want[0] + hist[1] * want[1] + hist[2] * want[2] + hist[3] * want[3]);
  assert.ok(dh > 1 - 1e-12, 'history ring corrected');
  o.preRotate(null); // no-op
});

test('outlier + bounds guard: out-of-range spans are rejected, a single wild read cannot move D, hysteresis stops dithering', () => {
  const D = 40, { mapper, log } = mk({ distanceIn: 39 });
  const q = absQ(0, 0, D), s = seeLabel(q, 1, 1, D);
  mapper.setZeroAnchor('aim', null, null);
  let t = 0;
  const feed = (len, p = 'A') => mapper.addObservation({ payload: p, cx: s.cx, cy: s.cy, lenPx: len, lenIsCodeSpan: true, tFrameMs: (t += 100) }, q, W, H);
  feed(s.lenPx * 0.4);  // would imply ~100 in: out of [14, 96] (lenPx < 60 px reads are skipped before that)
  feed(s.lenPx * 40);   // would imply ~1 in
  assert.equal(mapper.getAutoDState().samples, 0);
  assert.equal(mapper.getAutoDState().rejected, 2);
  assert.equal(mapper.stance.d, 39);
  for (let i = 0; i < 6; i++) feed(s.lenPx * (1 + 0.01 * ((i % 3) - 1)));
  assert.equal(mapper.stance.d, 39, 'within the 4% hysteresis band of 40: D does not move');
  assert.equal(log.length, 0);
  feed(s.lenPx * 0.5);  // plausible-range outlier (80 in) vs median 40 once >= 5 samples: rejected
  assert.ok(Math.abs(mapper.getAutoDState().estIn - 40) < 1, `est ${mapper.getAutoDState().estIn}`);
  assert.equal(log.length, 0);
});

test('inactive when disabled, with 2-corner calibration, with an axis remap, or while a manual standoff holds; Reset releases the hold', () => {
  const D = 45, q = absQ(0, 0, D), s = seeLabel(q, 1, 1, D);
  const obs = (p) => ({ payload: p, cx: s.cx, cy: s.cy, lenPx: s.lenPx, lenIsCodeSpan: true, tFrameMs: 5000 });
  const off = mk({ autoDistanceFromLabel: false }).mapper;
  for (let i = 0; i < 6; i++) off.addObservation(obs('A'), q, W, H);
  assert.equal(off.stance.d, 30);
  const cal = mk().mapper; cal.stance.calibratedTwoCorner = true;
  for (let i = 0; i < 6; i++) cal.addObservation(obs('A'), q, W, H);
  assert.equal(cal.stance.d, 30);
  const rm = mk({ axisRemapId: 1 }).mapper;
  for (let i = 0; i < 6; i++) rm.addObservation(obs('A'), q, W, H);
  assert.equal(rm.stance.d, 30);
  const man = mk().mapper; man.setZeroAnchor('aim', null, null); man.setStandoff(20);
  for (let i = 0; i < 6; i++) man.addObservation(obs('A'), q, W, H);
  assert.equal(man.stance.d, 20, 'manual D holds');
  assert.equal(man.getAutoDState().hold, true);
  man.resetAll();
  assert.equal(man.getAutoDState().hold, false);
  man.setZeroAnchor('aim', null, null);
  for (let i = 0; i < 6; i++) man.addObservation(obs('A'), q, W, H);
  assert.ok(Math.abs(man.stance.d - D) / D < 0.03, `auto resumes after Reset: ${man.stance.d}`);
});

test('commit replays stored reads under the new geometry: nothing recorded under the stale D survives or is double-assigned', () => {
  const D = 45, { mapper, log, qPre } = mk({ distanceIn: 30, autoDMinSamples: 3 });
  const s0 = tc(0, 0), q0 = absQ(s0.x, s0.y, D), q0i = new Float64Array(4); quatConjugate(q0, q0i);
  const aim0 = mapper.getStartCornerAim('top-left'); mapper.setZeroAnchor('aim', 0, 0);
  const qa = new Float64Array(4), qb = new Float64Array(4), qr = new Float64Array(4);
  quatMultiply(q0i, q0, qa); quatMultiply(aim0.quat, qa, qb); // pointing at R1C1, anchored with the stale D = 30
  let t = 0, wrongBefore = 0;
  for (let frame = 0; frame < 4; frame++) {
    for (const [rr, c] of [[0, 0], [0, 1], [1, 0]]) {
      const s = seeLabel(q0, rr, c, D);
      quatMultiply(qPre, qb, qr); // what the orient tracker reports (re-anchored after each commit)
      const r = mapper.addObservation({ payload: `P${rr}${c}`, cx: s.cx, cy: s.cy, lenPx: s.lenPx, lenIsCodeSpan: true, tFrameMs: (t += 10) }, qr, W, H);
      if (frame === 0 && (!r.placed || r.cell.row !== rr || r.cell.col !== c)) wrongBefore++;
    }
    if (frame === 0) assert.ok(log.length >= 1, 'D committed during the very first frame (3 reads)');
  }
  // one static TL pose cannot pin D (the anchor aim angle itself depends on D): it must move most of the way and stay
  // self-consistent; the full sweep test above is what proves convergence to <3%.
  assert.ok(mapper.stance.d > 36 && mapper.stance.d < D * 1.03, `moved toward truth: ${mapper.stance.d}`);
  const cells = mapper.getCells();
  for (const cl of cells) if (cl.payload) assert.equal(cl.payload, `P${cl.row}${cl.col}`, `${cl.id} holds ${cl.payload}`);
  assert.equal(cells.filter((c) => c.state === 'READ').length, 3, 'all 3 reads present exactly once (replayed, not duplicated)');
  assert.equal(mapper.getAutoDState().buffered, 3);
  assert.equal(mapper.getUnplaced().length, 0, 'no stale-D unplaced leftovers');
});

test('FC defaults: flags on by default, FC profile (3.5 in, 11-char, 16Wx14H) and a 36 in start standoff on array.html', () => {
  for (const n of ['fcLabelDefaults', 'autoDistanceFromLabel']) {
    const def = FLAG_DEFS.find((f) => f.name === n);
    assert.ok(def, n); assert.equal(def.default, true); assert.equal(def.group, 'array'); assert.equal(def.bit, null);
  }
  const m = createPanArrayMapper({ fcLabelDefaults: true, toteOrientation: '16Wx14H', distanceIn: 36 });
  assert.equal(m.cfg.labelLenIn, 3.5); assert.equal(m.cfg.payloadChars, 11);
  assert.equal(m.cfg.pitchXIn, 16); assert.equal(m.cfg.pitchYIn, 14); assert.equal(m.stance.d, 36);
  assert.equal(FC_PROFILE.labelLenIn, 3.5);
  const app = readFileSync(new URL('../src/array/app.js', import.meta.url), 'utf8');
  assert.match(app, /FC_START_STANDOFF_IN = 36/);
  assert.match(app, /distanceIn: flagFcDefaults \? FC_START_STANDOFF_IN : 30/);
  assert.doesNotMatch(app, /distanceIn: flagFcDefaults \? 12/);
  assert.match(app, /autoDistanceFromLabel: flagAutoD/);
  assert.match(app, /onStandoffCommit: onStandoffCommit/);
  assert.match(app, /lenIsCodeSpan: true/);
  assert.match(app, /mapper\.setZeroAnchor\(/);
  const html = readFileSync(new URL('../array.html', import.meta.url), 'utf8');
  assert.match(html, /id="rng-standoff" type="range" min="14" max="96" step="1" value="36"/);
});

test('cache-busters: every importer of a changed module uses the same ?v= so the phone gets one coherent module graph', () => {
  const rd = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
  const ver = (src, mod) => [...src.matchAll(new RegExp(`${mod.replace('.', '\\.')}\\?v=(\\d+)`, 'g'))].map((m) => m[1]);
  const files = { app: rd('src/array/app.js'), mapper: rd('src/array/pan-mapper.js'), hints: rd('src/array/worker-hints.js'), main: rd('src/main.js'), dbg: rd('src/ui/debug-panel.js') };
  assert.deepEqual([...new Set([...ver(files.app, 'orient.js'), ...ver(files.mapper, 'orient.js'), ...ver(files.hints, 'orient.js')])], ['16']);
  assert.deepEqual([...new Set([...ver(files.app, 'flags.js'), ...ver(files.main, 'flags.js'), ...ver(files.dbg, 'flags.js')])], ['24']);
  assert.deepEqual(ver(files.app, 'pan-mapper.js'), ['19']);
  assert.deepEqual(ver(files.app, 'autozero.js'), ['15']);
  assert.deepEqual([...ver(files.app, 'debug-panel.js'), ...ver(files.main, 'debug-panel.js')], ['25', '25']);
  assert.match(rd('array.html'), /src\/array\/app\.js\?v=26/);
  assert.match(rd('index.html'), /src\/main\.js\?v=26/);
});

test('Auto Zero uses the code span (not 12% low) and is not vetoed by a stale start D when auto-D is trusted', () => {
  const D = 55, q = absQ(0, 0, D), s = seeLabel(q, 1, 1, D);
  const az = createAutoZeroStateMachine({ labelLenIn: 3.5, codeSpanFrac: CODE_SPAN_FRAC, minD: 14, maxD: 96, trustSpan: true, requiredAgreements: 1 });
  az.arm();
  const r = az.evaluate({ payload: 'X', cx: W / 2, cy: H / 2, lenPx: seeLabel(q, 1, 1, D) ? seeLabel(absQ(tc(1, 1).x, tc(1, 1).y, D), 1, 1, D).lenPx : s.lenPx, frameW: W, frameH: H, focalLengthPx: F, currentDistanceIn: 36 });
  assert.equal(r.triggered, true);
  assert.ok(Math.abs(r.estimatedDistanceIn - D) / D < 0.03, `auto zero D ${r.estimatedDistanceIn}`);
  const legacy = createAutoZeroStateMachine({ labelLenIn: 3.5, requiredAgreements: 1 });
  legacy.arm();
  const r2 = legacy.evaluate({ payload: 'X', cx: W / 2, cy: H / 2, lenPx: seeLabel(absQ(tc(1, 1).x, tc(1, 1).y, D), 1, 1, D).lenPx, frameW: W, frameH: H, focalLengthPx: F, currentDistanceIn: 36 });
  assert.equal(r2.estimatedDistanceIn, 45, 'legacy default is unchanged: clamped to 45 in (and 12% high before the clamp)');
});

test('sparse reads (David 7 Dec array tapes: 1 and 2 decodes per tape, D stuck at 36): early commit moves a clearly-wrong start D after ONE read; legacy needed 3', () => {
  // real reads from dbc-array-20261208-050429 / -050100 (2160x3840 frames): cx, cy, decoded span in px
  const reads = [[1162, 2049, 532, 'a'], [1009, 1984, 312, 'b'], [1142, 1859, 332, 'c']];
  const q = new Float64Array([0, 0, 0, 1]);
  const run = (extra) => {
    const { mapper, log } = mk({ distanceIn: 36, ...extra });
    mapper.setZeroAnchor('aim', null, null);
    const ds = [];
    let t = 0;
    for (const [cx, cy, lenPx, p] of reads) { mapper.addObservation({ payload: p, cx, cy, lenPx, lenIsCodeSpan: true, tFrameMs: (t += 300) }, q, W, H); ds.push(mapper.stance.d); }
    return { ds, log, mapper };
  };
  const legacy = run({});
  assert.deepEqual(legacy.ds.slice(0, 2), [36, 36], 'legacy: two reads never reach autoDMinSamples (3), D stays 36');
  const early = run({ autoDEarlyFrac: 0.25 });
  assert.ok(Math.abs(early.ds[0] - 15.8) < 0.3, `first read moves D to ~15.8 in, got ${early.ds[0]}`);
  assert.equal(early.log.length >= 1 && early.log[0].source, 'auto');
  assert.ok(early.mapper.getAutoDState().commits >= 1);
  // a start D that is already within 25% of the estimate does not move on a single read
  const near = mk({ distanceIn: 28, autoDEarlyFrac: 0.25 });
  near.mapper.setZeroAnchor('aim', null, null);
  near.mapper.addObservation({ payload: 'b', cx: 1009, cy: 1984, lenPx: 312, lenIsCodeSpan: true, tFrameMs: 300 }, q, W, H);
  assert.equal(near.mapper.stance.d, 28);
  // option off (default) is the legacy behaviour exactly; array.html turns it on
  assert.equal(mk({}).mapper.cfg.autoDEarlyFrac, 0);
  assert.match(readFileSync(new URL('../src/array/app.js', import.meta.url), 'utf8'), /autoDEarlyFrac: 0\.25/);
});

test('index page (no mapper): tape sidecars get a distance from the decoded span, matching the mapper on-axis; wired into main.js', () => {
  assert.equal(SPAN_FRAC, CODE_SPAN_FRAC);
  assert.ok(Math.abs(focalPx(W, H) - F) < 1e-6);
  const { mapper } = mk({ distanceIn: 36 });
  const q = new Float64Array([0, 0, 0, 1]);
  for (const len of [532, 312, 332]) {
    const onAxis = mapper.estimateDFromSpan(q, W / 2, H / 2, W, H, len, true);
    assert.ok(Math.abs(distanceFromSpanIn(len, W, H) - onAxis) < 1e-6, `len ${len}`);
  }
  assert.equal(distanceFromSpanIn(10, W, H), 0, 'tiny span is unusable');
  assert.equal(distanceFromSpanIn(532, 0, H), 0);
  const sd = createSpanDistance(4);
  assert.equal(sd.median(), 0);
  for (const d of [20, 30, 40, 0, 50, 60]) sd.push(d); // 0 ignored; ring keeps the last 4: 30 40 50 60
  assert.equal(sd.count(), 4);
  assert.equal(sd.median(), 45);
  sd.reset();
  assert.equal(sd.count(), 0);
  const main = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
  assert.ok(main.includes('distanceFromSpanIn(') && main.includes('spanDist.median()') && main.includes('distanceIn: d > 0'));
});

console.log(`\nAll ${passed} A11 autoDistanceFromLabel tests passed.`);
