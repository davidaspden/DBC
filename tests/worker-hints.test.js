/**
 * Array-page worker hints (P11 `predictRoi` / P13 `skipLocked` wiring): projection must match
 * `mapper.predictLabelPixel`, boxes only for the right cell states, and no per-call allocation of outputs.
 *   node tests/worker-hints.test.js
 */
import assert from 'node:assert/strict';
import { createPanArrayMapper } from '../src/array/pan-mapper.js';
import { quatFromPanTiltRollDeg } from '../src/array/orient.js';
import { createWorkerHints, projectCells, fillPredictedRois, fillLockedRects } from '../src/array/worker-hints.js';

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
console.log('worker-hints: ok');
