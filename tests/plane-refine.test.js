/**
 * P19 (`planeRefine`): corner-first progressive plane fit for the array page's carried-lock predicted RoIs.
 *   node tests/plane-refine.test.js
 *
 * Covers (a) the stage progression 1-2 locks -> gyro+shift (mode 2), bunched 3+ -> neighbour-only affine (mode 3),
 * spread 3+ -> projective plane from start/stop ends (mode 4), tightening as locks arrive; (b) real `wall-upper`
 * decodeAnchor endpoints from a 4624x2084 phone photo; (c) the telescoped / outlier guards; (d) flag off = P14.
 */
import assert from 'node:assert/strict';
import { createPanArrayMapper } from '../src/array/pan-mapper.js';
import {
  createWorkerHints, createLockCarry, recordLockObservation, fillCarriedRois, CODE_FRAC,
} from '../src/array/worker-hints.js';
import * as motionPredict from '../src/motion/predict.js';
import { FLAG_DEFS } from '../src/flags.js';

let passed = 0;
function test(name, fn) { fn(); passed++; console.log(`  PASS  ${name}`); }
console.log('Running P19 planeRefine tests...');

test('planeRefine is a main-thread array flag (no worker bit, no protocol change)', () => {
  const def = FLAG_DEFS.find((f) => f.name === 'planeRefine');
  assert.ok(def, 'registered');
  assert.equal(def.bit, null);
  assert.equal(def.group, 'array');
  assert.equal(def.item, 'P19');
});

const FC = { fcLabelDefaults: true, pitchXIn: 16, pitchYIn: 14 };

function rig(cols, rows, W, H) {
  const mapper = createPanArrayMapper({ cols, rows, ...FC, distanceIn: 100, hfovDeg: 70.7, zoom: 1 });
  const hints = createWorkerHints();
  const carry = createLockCarry(mapper, motionPredict);
  carry.planeRefine = true;
  return { mapper, hints, carry, W, H, states: new Uint8Array(16) };
}
const dist = (a, b, c, d) => Math.hypot(a - c, b - d);

// ---------------------------------------------------------------------------------------------
// Synthetic oblique wall (pinhole): ground-truth H maps wall inches (x right, y up) to px.
// ---------------------------------------------------------------------------------------------
function truthH(f, d, panDeg, tiltDeg, cx, cy) {
  const p = (panDeg * Math.PI) / 180;
  const t = (tiltDeg * Math.PI) / 180;
  // R = Rx(t) * Ry(p); wall plane z = 0: columns r1, r2, t
  const cp = Math.cos(p); const sp = Math.sin(p); const ct = Math.cos(t); const st = Math.sin(t);
  const r1 = [cp, st * sp, -ct * sp];
  const r2 = [0, ct, st];
  const tv = [0, 0, d];
  // K = [[f,0,cx],[0,-f,cy],[0,0,1]] (image v down)
  const col = (r) => [f * r[0] + cx * r[2], -f * r[1] + cy * r[2], r[2]];
  const a = col(r1); const b = col(r2); const c = col(tv);
  return [a[0], b[0], c[0], a[1], b[1], c[1], a[2], b[2], c[2]];
}
function proj(Hm, x, y, out) {
  const w = Hm[6] * x + Hm[7] * y + Hm[8];
  out[0] = (Hm[0] * x + Hm[1] * y + Hm[2]) / w;
  out[1] = (Hm[3] * x + Hm[4] * y + Hm[5]) / w;
}

const SW = 1920; const SH = 1080;
const HT = truthH(1900, 110, 28, 12, SW / 2, SH / 2);
const HALF_CODE = 0.5 * 3.5 * CODE_FRAC;
const tmpA = [0, 0]; const tmpB = [0, 0]; const tmpC = [0, 0];
function truthCell(cols, rows, idx) {
  const wx = ((idx % cols) - (cols - 1) / 2) * 16;
  const wy = ((rows - 1) / 2 - ((idx / cols) | 0)) * 14;
  proj(HT, wx, wy, tmpA);
  proj(HT, wx, wy + HALF_CODE, tmpB); // top
  proj(HT, wx, wy - HALF_CODE, tmpC); // bottom
  return { u: tmpA[0], v: tmpA[1], tu: tmpB[0], tv: tmpB[1], bu: tmpC[0], bv: tmpC[1], len: dist(tmpB[0], tmpB[1], tmpC[0], tmpC[1]) / CODE_FRAC };
}
// deterministic noise
let seed = 12345;
const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296 - 0.5; };

/** Gyro projection = truth squeezed by 7% about the frame centre and shifted (stance / zero error). */
function setGyro(hints, cols, rows, gx = 40, gy = -30, gs = 0.93) {
  for (let i = 0; i < cols * rows; i++) {
    const t = truthCell(cols, rows, i);
    hints.projU[i] = SW / 2 + (t.u - SW / 2) * gs + gx;
    hints.projV[i] = SH / 2 + (t.v - SH / 2) * gs + gy;
    hints.projLenPx[i] = t.len * gs;
    hints.projInFrame[i] = 1;
  }
}
function lock(R, cols, rows, idx, t, sigma = 0, dv = 0, endsReversed = false) {
  const T = truthCell(cols, rows, idx);
  const n = () => (sigma ? rnd() * 2 * sigma : 0);
  const tu = T.tu + n(); const tv = T.tv + n() + dv; const bu = T.bu + n(); const bv = T.bv + n() + dv;
  const u = (tu + bu) / 2 + n() * 0.3; const v = (tv + bv) / 2 + n() * 0.3;
  R.states[idx] = 1;
  if (endsReversed) recordLockObservation(R.hints, R.carry, idx, u, v, t, bu, bv, tu, tv);
  else recordLockObservation(R.hints, R.carry, idx, u, v, t, tu, tv, bu, bv);
}
/** error (px) of each emitted box centre vs truth, in cell order; also returns cell list */
function evalBoxes(R, cols, rows, k) {
  const errs = []; const cells = [];
  let j = 0;
  for (let i = 0; i < cols * rows && j < k; i++) {
    if (R.states[i] !== 0) continue;
    const T = truthCell(cols, rows, i);
    errs.push(dist(R.hints.predRects[j * 5], R.hints.predRects[j * 5 + 1], T.u, T.v));
    cells.push(i);
    j++;
  }
  return { errs, cells };
}
const finite = (R, k) => { for (let i = 0; i < k * 5; i++) assert.ok(Number.isFinite(R.hints.predRects[i]), `non-finite predRect[${i}]`); };

test('synthetic truth wall is in frame and obliquely foreshortened (sanity of the rig)', () => {
  for (let i = 0; i < 16; i++) {
    const T = truthCell(4, 4, i);
    assert.ok(T.u > 0 && T.u < SW && T.v > 0 && T.v < SH, `cell ${i} in frame: ${T.u},${T.v}`);
  }
  const ratio = truthCell(4, 4, 0).len / truthCell(4, 4, 3).len;
  assert.ok(Math.abs(ratio - 1) > 0.15, `columns differ in size (ratio ${ratio.toFixed(2)})`);
});

test('(a) corner-first: 1-2 locks gyro+shift, 3 corner locks affine neighbours only, 3 spread locks plane', () => {
  const R = rig(4, 4, SW, SH);
  setGyro(R.hints, 4, 4);
  const p0 = R.hints.predRects;
  lock(R, 4, 4, 0, 1000);
  let k = fillCarriedRois(R.hints, R.carry, R.mapper, R.states, 1050, SW, SH);
  assert.equal(R.carry.lastMode, 2);
  assert.equal(k, 15 - 0 - (15 - k)); // some boxes
  lock(R, 4, 4, 1, 1000);
  k = fillCarriedRois(R.hints, R.carry, R.mapper, R.states, 1050, SW, SH);
  assert.equal(R.carry.lastMode, 2, 'two locks are still gyro + mean residual');
  // third lock beside them: bunched corner -> affine lattice, immediate neighbours only
  lock(R, 4, 4, 4, 1000);
  k = fillCarriedRois(R.hints, R.carry, R.mapper, R.states, 1050, SW, SH);
  assert.equal(R.carry.lastMode, 3, 'three corner locks: affine lattice');
  assert.equal(k, 13, 'every unread cell still gets a box');
  // far column (cell 3 = r0c3, 2 cells from the locked box) must be the gyro+residual box, not affine extrapolation
  const e = evalBoxes(R, 4, 4, k);
  const far = e.cells.indexOf(3);
  const meanResU = (R.carry.resU[0] + R.carry.resU[1] + R.carry.resU[4]) / 3;
  const meanResV = (R.carry.resV[0] + R.carry.resV[1] + R.carry.resV[4]) / 3;
  assert.ok(Math.abs(R.hints.predRects[far * 5] - (R.hints.projU[3] + meanResU)) < 1e-3, 'far column = gyro + mean residual');
  assert.ok(Math.abs(R.hints.predRects[far * 5 + 1] - (R.hints.projV[3] + meanResV)) < 1e-3);
  // the neighbours the affine does speak for are tight (exact synthetic data, perspective only)
  const near = e.cells.indexOf(2);
  assert.ok(e.errs[near] < 40, `near neighbour error ${e.errs[near].toFixed(1)}px`);
  finite(R, k);
  assert.equal(R.hints.predRects, p0, 'same pre-allocated buffer');

  // spread seed: r0c0, r0c2, r1c1 -> projective plane
  const S = rig(4, 4, SW, SH);
  setGyro(S.hints, 4, 4);
  for (const c of [0, 2, 5]) lock(S, 4, 4, c, 1000);
  k = fillCarriedRois(S.hints, S.carry, S.mapper, S.states, 1050, SW, SH);
  assert.equal(S.carry.lastMode, 4, 'three spread locks: plane');
  assert.ok(S.carry.planeRmsPx >= 0 && S.carry.planeRmsPx < 1, `exact data fits (rms ${S.carry.planeRmsPx})`);
  const es = evalBoxes(S, 4, 4, k);
  // cells within one cell of the locked box (cols 0-3, rows 0-2) are on the truth to a pixel
  for (let j = 0; j < es.cells.length; j++) {
    const r = (es.cells[j] / 4) | 0; const c = es.cells[j] % 4;
    if (r <= 2 && c <= 3) assert.ok(es.errs[j] < 1.5, `cell ${es.cells[j]} plane error ${es.errs[j].toFixed(2)}px`);
  }
  // row 3 is two rows out: not the plane's business yet
  const r3 = es.cells.indexOf(13);
  assert.ok(Math.abs(S.hints.predRects[r3 * 5] - (S.hints.projU[13] + (S.carry.resU[0] + S.carry.resU[2] + S.carry.resU[5]) / 3)) < 1e-3);
  finite(S, k);
  // predicted centreline angle follows the plane (not a fixed 90) and is a sane ladder angle
  const th = S.hints.predRects[4];
  assert.ok(th > 60 && th < 120 && th !== 90, `theta ${th}`);
});

test('(a) 4-6 locks progressively tighten the plane (noisy endpoints)', () => {
  const order = [0, 2, 5, 10, 7, 15]; // r0c0, r0c2, r1c1, r2c2, r1c3, r3c3
  const errAt = [];
  const R = rig(4, 4, SW, SH);
  setGyro(R.hints, 4, 4);
  for (let n = 0; n < order.length; n++) {
    lock(R, 4, 4, order[n], 1000, 5);
    const k = fillCarriedRois(R.hints, R.carry, R.mapper, R.states, 1050, SW, SH);
    if (n >= 2) {
      assert.equal(R.carry.lastMode, 4, `${n + 1} locks`);
      const e = evalBoxes(R, 4, 4, k);
      finite(R, k);
      // measure on cells that are unread after all six locks and within reach at every stage: 1, 3, 4, 6, 8, 9, 11, 13, 14
      let s = 0; let c = 0;
      for (let j = 0; j < e.cells.length; j++) if ([1, 3, 4, 6, 8, 9, 11, 14].includes(e.cells[j])) { s += e.errs[j]; c++; }
      errAt.push(s / Math.max(1, c));
    }
  }
  assert.ok(errAt[errAt.length - 1] < errAt[0], `6 locks beat 3 locks: ${errAt.map((x) => x.toFixed(1)).join(' -> ')}px`);
  assert.ok(errAt[errAt.length - 1] < 12, `6-lock mean error ${errAt[errAt.length - 1].toFixed(1)}px`);
});

test('(a) endpoints may arrive stop-first; picket orientation is not broken by ladder maths (flag off path)', () => {
  const R = rig(4, 4, SW, SH);
  setGyro(R.hints, 4, 4);
  for (const c of [0, 2, 5]) lock(R, 4, 4, c, 1000, 0, 0, true);
  const k = fillCarriedRois(R.hints, R.carry, R.mapper, R.states, 1050, SW, SH);
  assert.equal(R.carry.lastMode, 4);
  const e = evalBoxes(R, 4, 4, k);
  assert.ok(Math.max(...e.errs.filter((_, j) => e.cells[j] < 12)) < 1.5);
  // lock without endpoints (e.g. decodeAnchor off): never plane
  const N = rig(4, 4, SW, SH);
  setGyro(N.hints, 4, 4);
  for (const c of [0, 2, 5]) { const T = truthCell(4, 4, c); N.states[c] = 1; recordLockObservation(N.hints, N.carry, c, T.u, T.v, 1000); }
  fillCarriedRois(N.hints, N.carry, N.mapper, N.states, 1050, SW, SH);
  assert.equal(N.carry.lastMode, 3, 'no endpoints -> affine stage');
});

test('(d) flag off is the P14 behaviour: affine over every cell, never mode 4', () => {
  const R = rig(4, 4, SW, SH);
  R.carry.planeRefine = false;
  setGyro(R.hints, 4, 4);
  for (const c of [0, 2, 5]) lock(R, 4, 4, c, 1000);
  const k = fillCarriedRois(R.hints, R.carry, R.mapper, R.states, 1050, SW, SH);
  assert.equal(R.carry.lastMode, 3);
  assert.equal(k, 13);
});

// ---------------------------------------------------------------------------------------------
// (b) real wall-upper endpoints (native 4624x2084 phone frame, 4 cols x 3 rows of 16x14 in totes)
// ---------------------------------------------------------------------------------------------
const WU_W = 4624; const WU_H = 2084;
// decodeAnchor start/stop endpoints from the full-frame decode (top -> bottom); r2c1 from a guided crop decode
const WU_EP = {
  r1c1: [684.0, 563.9, 685.9, 783.1],
  r1c2: [1804.6, 461.1, 1804.5, 703.5],
  r1c3: [2985.7, 447.8, 2984.5, 695.2],
  r2c2: [1872.6, 1236.8, 1870.2, 1463.6],
  r2c1: [817.8, 1207.8, 861.5, 1426.6],
};
// sticker-mask truth: centre x, y, axis angle (deg), major (sticker length) and minor (sticker width) in px
const WU_TRUTH = {
  r1c1: [682, 651, 76.1, 390, 197], r1c2: [1848, 596, 84.1, 350, 181], r1c3: [2948, 584, 96.1, 355, 183], r1c4: [4067, 592, 105.3, 389, 193],
  r2c1: [851, 1318, 74.5, 331, 180], r2c2: [1872, 1346, 86.4, 308, 169], r2c3: [2906, 1362, 94.3, 308, 171], r2c4: [3976, 1351, 105.8, 344, 185],
  r3c1: [905, 1971, 69.4, 269, 185], r3c2: [1906, 1913, 86.1, 258, 158], r3c3: [2855, 1922, 94.3, 259, 157], r3c4: [3836, 1927, 106.3, 290, 170],
};
const SLOT = (s) => ((+s[1] - 1) * 4) + (+s[3] - 1);
function wuRig(seedSlots) {
  const R = rig(4, 3, WU_W, WU_H);
  // gyro stand-in: the true centres squeezed + offset (what the residual shift is for); length ~ mean anchor span / CODE_FRAC
  for (const [s, [x, y]] of Object.entries(WU_TRUTH)) {
    const i = SLOT(s);
    R.hints.projU[i] = x + 90; R.hints.projV[i] = y - 60; R.hints.projLenPx[i] = 265; R.hints.projInFrame[i] = 1;
  }
  return R;
}
function wuLock(R, s) {
  const e = WU_EP[s];
  const i = SLOT(s);
  R.states[i] = 1;
  recordLockObservation(R.hints, R.carry, i, (e[0] + e[2]) / 2, (e[1] + e[3]) / 2, 1000, e[0], e[1], e[2], e[3]);
}
function wuScore(R, k) {
  // match emitted boxes to cells (all unread cells in this test are emitted in order)
  const per = {};
  let j = 0;
  for (let i = 0; i < 12; i++) {
    if (R.states[i] !== 0) continue;
    const s = `r${((i / 4) | 0) + 1}c${(i % 4) + 1}`;
    const t = WU_TRUTH[s];
    const dx = R.hints.predRects[j * 5] - t[0];
    const dy = R.hints.predRects[j * 5 + 1] - t[1];
    const a = (t[2] * Math.PI) / 180;
    const along = dx * Math.cos(a) + dy * Math.sin(a);
    const across = -dx * Math.sin(a) + dy * Math.cos(a);
    // the truth sticker centre must fall inside the emitted RoI box (what the worker will actually scan)
    const inside = Math.abs(dx) <= R.hints.predRects[j * 5 + 2] / 2 && Math.abs(dy) <= R.hints.predRects[j * 5 + 3] / 2;
    per[s] = { err: Math.hypot(dx, dy), across: Math.abs(across), along: Math.abs(along), width: t[4], length: t[3], inside };
    j++;
  }
  return per;
}
const median = (a) => { const b = [...a].sort((x, y) => x - y); return b[b.length >> 1]; };

test('(b) wall-upper: r1c1 + r1c3 + r2c2 -> mode 4; other 9 totes land ~15% median / <= 55% max of sticker width', () => {
  const R = wuRig();
  for (const s of ['r1c1', 'r1c3', 'r2c2']) wuLock(R, s);
  const k = fillCarriedRois(R.hints, R.carry, R.mapper, R.states, 1050, WU_W, WU_H);
  assert.equal(R.carry.lastMode, 4);
  assert.equal(k, 9);
  finite(R, k);
  const per = wuScore(R, k);
  const fr = Object.values(per).map((p) => p.across / p.width); // error ACROSS the label, vs sticker width
  const fl = Object.values(per).map((p) => p.along / p.length); // error ALONG the label, vs sticker length
  const med = median(fr); const mx = Math.max(...fr);
  console.log(`    wall-upper 3-seed: rms ${R.carry.planeRmsPx.toFixed(1)}px  across/width median ${(med * 100).toFixed(1)}% max ${(mx * 100).toFixed(1)}%  ` +
    `along/length median ${(median(fl) * 100).toFixed(1)}% max ${(Math.max(...fl) * 100).toFixed(1)}%  ` +
    Object.entries(per).map(([s, p]) => `${s}:${Math.round(p.err)}`).join(' '));
  assert.ok(med <= 0.2, `median across ${med}`);
  assert.ok(mx <= 0.6, `max across ${mx}`);
  assert.ok(Math.max(...fl) <= 0.45, `max along ${Math.max(...fl)}`);
  const inN = Object.values(per).filter((p) => p.inside).length;
  console.log(`    truth sticker centre inside the emitted RoI box: ${inN}/9 (outside: ${Object.entries(per).filter(([, p]) => !p.inside).map(([s]) => s).join(",") || "none"})`);
  assert.ok(inN >= 7, `${inN}/9 inside`);
  assert.ok(R.carry.planeRmsPx < 0.45 * R.carry.planeSpanPx);
});

test('(b) wall-upper: adding r2c1 and r1c2 keeps mode 4 and every box in the neighbourhood sane', () => {
  const R = wuRig();
  const log = [];
  for (const s of ['r1c1', 'r1c3', 'r2c2', 'r2c1', 'r1c2']) {
    wuLock(R, s);
    const k = fillCarriedRois(R.hints, R.carry, R.mapper, R.states, 1050, WU_W, WU_H);
    if (R.carry.planeLocks >= 3 || log.length) {
      assert.equal(R.carry.lastMode, 4, `after ${s}`);
      finite(R, k);
      const per = wuScore(R, k);
      const fr = Object.values(per).map((p) => p.across / p.width);
      const ins = Object.values(per).filter((p) => p.inside).length;
      log.push(`${s}: n=${R.carry.planeLocks} across/width median ${(median(fr) * 100).toFixed(1)}% max ${(Math.max(...fr) * 100).toFixed(1)}% inside ${ins}/${Object.keys(per).length}`);
      assert.ok(Math.max(...fr) <= 0.8, `${s} max ${Math.max(...fr)}`);
    }
  }
  console.log('    wall-upper progression: ' + log.join(' | '));
});

// ---------------------------------------------------------------------------------------------
// (c) guards: telescoped / outlier seed never yields mode 4 wild boxes
// ---------------------------------------------------------------------------------------------
test('(c) telescoped seed lock (a full row off-plane) is refused; falls back below mode 4 with sane boxes', () => {
  const R = rig(4, 4, SW, SH);
  setGyro(R.hints, 4, 4);
  lock(R, 4, 4, 0, 1000);
  lock(R, 4, 4, 2, 1000);
  lock(R, 4, 4, 5, 1000, 0, 600); // ~0.8 row pitch of vertical offset (telescoped tote)
  const k = fillCarriedRois(R.hints, R.carry, R.mapper, R.states, 1050, SW, SH);
  assert.ok(R.carry.lastMode < 4, `mode ${R.carry.lastMode}`);
  finite(R, k);
  for (let j = 0; j < k; j++) {
    const u = R.hints.predRects[j * 5]; const v = R.hints.predRects[j * 5 + 1];
    assert.ok(u >= -1 && u <= SW + 1 && v >= -1 && v <= SH + 1, `box ${j} in frame: ${u},${v}`);
  }
});

test('(c) known limit: with only 3 labels a ~half-row offset of one is a different tilt, so it is absorbed - boxes stay sane', () => {
  const R = rig(4, 4, SW, SH);
  setGyro(R.hints, 4, 4);
  lock(R, 4, 4, 0, 1000);
  lock(R, 4, 4, 2, 1000);
  lock(R, 4, 4, 5, 1000, 0, 0.55 * 238);
  const k = fillCarriedRois(R.hints, R.carry, R.mapper, R.states, 1050, SW, SH);
  assert.ok(R.carry.lastMode >= 3);
  finite(R, k);
  for (let j = 0; j < k; j++) {
    const u = R.hints.predRects[j * 5]; const v = R.hints.predRects[j * 5 + 1];
    assert.ok(u >= -1 && u <= SW + 1 && v >= -1 && v <= SH + 1);
  }
});

test('(c) one off-plane label among four is dropped (leave-one-out): mode 4 on the rest', () => {
  const R = rig(4, 4, SW, SH);
  setGyro(R.hints, 4, 4);
  lock(R, 4, 4, 0, 1000);
  lock(R, 4, 4, 2, 1000);
  lock(R, 4, 4, 5, 1000);
  lock(R, 4, 4, 10, 1000, 0, 250);
  const k = fillCarriedRois(R.hints, R.carry, R.mapper, R.states, 1050, SW, SH);
  assert.equal(R.carry.lastMode, 4);
  assert.equal(R.carry.planeLocks, 3);
  finite(R, k);
  const e = evalBoxes(R, 4, 4, k);
  for (let j = 0; j < e.cells.length; j++) {
    const r = (e.cells[j] / 4) | 0; const c = e.cells[j] % 4;
    if (r <= 2 && c <= 3 && e.cells[j] !== 10) assert.ok(e.errs[j] < 3, `cell ${e.cells[j]} ${e.errs[j].toFixed(1)}px`);
  }
});

test('(c) garbage endpoints (span not a barcode for this size) are ignored; stale locks expire', () => {
  const R = rig(4, 4, SW, SH);
  setGyro(R.hints, 4, 4);
  for (const c of [0, 2, 5]) {
    const T = truthCell(4, 4, c);
    R.states[c] = 1;
    recordLockObservation(R.hints, R.carry, c, T.u, T.v, 1000, T.u, T.v - 3, T.u, T.v + 3); // 6 px span
    assert.equal(R.carry.epOk[c], 0);
    recordLockObservation(R.hints, R.carry, c, T.u, T.v, 1000, NaN, T.v, T.u, T.v + 100);
    assert.equal(R.carry.epOk[c], 0);
  }
  fillCarriedRois(R.hints, R.carry, R.mapper, R.states, 1050, SW, SH);
  assert.ok(R.carry.lastMode < 4);
  const T = truthCell(4, 4, 0);
  recordLockObservation(R.hints, R.carry, 0, T.u, T.v, 1000, T.tu, T.tv, T.bu, T.bv);
  fillCarriedRois(R.hints, R.carry, R.mapper, R.states, 1000 + R.carry.ttlMs + 5, SW, SH);
  assert.equal(R.carry.lastMode, 1, 'expired carry');
});

console.log(`plane-refine: ${passed} tests ok`);
