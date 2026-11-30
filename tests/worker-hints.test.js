/**
 * Array-page worker hints (P11 `predictRoi` / P13 `skipLocked` wiring): projection must match
 * `mapper.predictLabelPixel`, boxes only for the right cell states, and no per-call allocation of outputs.
 *   node tests/worker-hints.test.js
 */
import assert from 'node:assert/strict';
import { createPanArrayMapper } from '../src/array/pan-mapper.js';
import { quatFromPanTiltRollDeg } from '../src/array/orient.js';
import {
  createWorkerHints, projectCells, fillPredictedRois, fillLockedRects,
  createLockCarry, lockCarryMatches, resetLockCarry, recordLockObservation, fillCarriedRois,
} from '../src/array/worker-hints.js';
import * as motionPredict from '../src/motion/predict.js';

const mapper = createPanArrayMapper({ cols: 4, rows: 4, pitchXIn: 14, pitchYIn: 16, distanceIn: 50, hfovDeg: 70.7, zoom: 3 });
const W = 1920, H = 1080;
const hints = createWorkerHints();
const pred0 = hints.predRects, lock0 = hints.lockedRects;
for (const [pan, tilt] of [[0, 0], [-20, 22], [15, -10]]) {
  const q = quatFromPanTiltRollDeg(pan, tilt, 0);
  projectCells(hints, mapper, q, W, H);
  for (let i = 0; i < 16; i++) {
    const p = mapper.predictLabelPixel(q, i >> 2, i & 3, W, H);
    assert.equal(!!hints.projInFrame[i], p.ok && p.inFrame, `inFrame cell ${i}`);
    if (p.ok) {
      assert.ok(Math.abs(hints.projU[i] - p.uPx) < 1e-6 && Math.abs(hints.projV[i] - p.vPx) < 1e-6, `uv cell ${i}`);
      assert.ok(Math.abs(hints.projLenPx[i] - p.expectedLenPx) < 1e-6, `len cell ${i}`);
    }
  }
}
// Aim at R1C1: it is in frame; READ cells go to locked, EMPTY/MISSING to predicted
const q = quatFromPanTiltRollDeg(-20, 22, 0);
projectCells(hints, mapper, q, W, H);
const states = new Uint8Array(16);
let nIn = 0;
for (let i = 0; i < 16; i++) nIn += hints.projInFrame[i];
assert.ok(hints.projInFrame[0] === 1 && nIn >= 1);
assert.equal(fillPredictedRois(hints, mapper, states, W, H), nIn);
assert.equal(fillLockedRects(hints, mapper, states, W, H), 0);
states[0] = 1;
assert.equal(fillPredictedRois(hints, mapper, states, W, H), nIn - 1);
assert.equal(fillLockedRects(hints, mapper, states, W, H), 1);
const r = hints.lockedRects; // [x,y,w,h] around the projected centre
assert.ok(r[0] < hints.projU[0] && r[0] + r[2] > hints.projU[0] && r[1] < hints.projV[0] && r[1] + r[3] > hints.projV[0]);
states[0] = 3; // CONFLICT: neither decode-first nor skipped
assert.equal(fillPredictedRois(hints, mapper, states, W, H), nIn - 1);
assert.equal(fillLockedRects(hints, mapper, states, W, H), 0);
assert.equal(hints.predRects, pred0);
assert.equal(hints.lockedRects, lock0);

// P14 lock carry: a constant image offset on the locks must move the unread boxes by the same offset
{
  const qc = quatFromPanTiltRollDeg(0, 0, 0); // wall centre, wide lens: all 16 cells in frame
  const mapper = createPanArrayMapper({ cols: 4, rows: 4, pitchXIn: 14, pitchYIn: 16, distanceIn: 100, hfovDeg: 70.7, zoom: 1 });
  const st = new Uint8Array(16);
  const carry = createLockCarry(mapper, motionPredict);
  assert.ok(lockCarryMatches(carry, mapper));
  projectCells(hints, mapper, qc, W, H);
  const base = new Float32Array(16 * 5);
  const nBase = fillPredictedRois(hints, mapper, st, W, H);
  base.set(hints.predRects.subarray(0, nBase * 5));
  const DX = 37, DY = -21;
  for (const [c, nLocks] of [[0, 1], [3, 2], [12, 3], [15, 4]]) {
    st[c] = 1;
    recordLockObservation(hints, carry, c, hints.projU[c] + DX, hints.projV[c] + DY, 1000);
    const k = fillCarriedRois(hints, carry, mapper, st, 1100, W, H);
    assert.equal(k, 16 - nLocks);
    assert.equal(carry.lastMode, nLocks >= 3 ? 3 : 2);
    // first unread cell is cell 1 in every case (cells 0,3,12,15 locked)
    assert.ok(Math.abs(hints.predRects[0] - (base[5] + DX)) < 0.5, `cx shift (${nLocks} locks)`);
    assert.ok(Math.abs(hints.predRects[1] - (base[6] + DY)) < 0.5, `cy shift (${nLocks} locks)`);
  }
  // stale after the TTL: back to the raw gyro projection
  fillCarriedRois(hints, carry, mapper, st, 1000 + carry.ttlMs + 1, W, H);
  assert.equal(carry.lastMode, 1);
  assert.ok(Math.abs(hints.predRects[0] - base[5]) < 1e-3);
  resetLockCarry(carry);
  fillCarriedRois(hints, carry, mapper, st, 1100, W, H);
  assert.equal(carry.lastMode, 1);
}
console.log('worker-hints: ok');
