/** AS2 (`plateSolve`): src/array/plate-solve.js lattice solve, read assignment, rejection and the mapper hook. */
import assert from 'node:assert/strict';
import {
  createPlateSolver, plateSolve, plateAssign, plateLockOk, plateFrameCheck,
} from '../src/array/plate-solve.js';
import { createPanArrayMapper } from '../src/array/pan-mapper.js';
import { quatFromPanTiltRollDeg } from '../src/array/orient.js';
import { FLAG_DEFS } from '../src/flags.js';

let passed = 0;
function test(name, fn) { fn(); console.log(`  PASS  ${name}`); passed++; }

// 4x4 FC wall, 16 W x 14 H. "Gyro projection" = 50 px/in lattice centred at (1080, 1920); the true image is that
// projection plus an error field (shift / scale+rotation / affine) the solver has to recover from the locks.
const COLS = 4; const ROWS = 4; const PX = 16; const PY = 14; const S = 50;
function world() {
  const n = 16;
  const hints = { maxCells: 16, projU: new Float64Array(n), projV: new Float64Array(n), projLenPx: new Float64Array(n).fill(150) };
  const carry = {
    cols: COLS, rows: ROWS, ttlMs: 1000, tObsMs: new Float64Array(n).fill(-Infinity),
    resU: new Float64Array(n), resV: new Float64Array(n), cellWallX: new Float64Array(n), cellWallY: new Float64Array(n),
  };
  for (let i = 0; i < n; i++) {
    carry.cellWallX[i] = ((i % COLS) - 1.5) * PX;
    carry.cellWallY[i] = (1.5 - ((i / COLS) | 0)) * PY;
    hints.projU[i] = 1080 + carry.cellWallX[i] * S;
    hints.projV[i] = 1920 - carry.cellWallY[i] * S;
  }
  return { hints, carry };
}
// true image position for a given error model
function truth(w, i, m) {
  const X = w.carry.cellWallX[i]; const Yp = -w.carry.cellWallY[i];
  return [w.hints.projU[i] + m.tu + m.a * X + m.b * Yp, w.hints.projV[i] + m.tv + m.c * X + m.d * Yp];
}
function lock(w, i, m, t = 500) {
  const [u, v] = truth(w, i, m);
  w.carry.resU[i] = u - w.hints.projU[i];
  w.carry.resV[i] = v - w.hints.projV[i];
  w.carry.tObsMs[i] = t;
}
function maxErr(ps, w, m) {
  let e = 0;
  for (let i = 0; i < 16; i++) { const [u, v] = truth(w, i, m); e = Math.max(e, Math.hypot(ps.predU[i] - u, ps.predV[i] - v)); }
  return e;
}

test('flag registered, default off', () => {
  const d = FLAG_DEFS.find((f) => f.name === 'plateSolve');
  assert.ok(d && d.default === false && d.bit === null);
});

test('1 lock: constant shift (stage 1)', () => {
  const w = world(); const ps = createPlateSolver(); const m = { tu: 40, tv: -25, a: 0, b: 0, c: 0, d: 0 };
  lock(w, 5, m);
  assert.equal(plateSolve(ps, w.hints, w.carry, 600, 2160, 3840), 1);
  assert.ok(maxErr(ps, w, m) < 1e-6);
});

test('2 locks: wrong standoff (25% scale) + 3 deg rotation recovered exactly (stage 2)', () => {
  const w = world(); const ps = createPlateSolver();
  const k = 0.25 * S; const r = 3 * Math.PI / 180 * S * 1.25;
  const m = { tu: 12, tv: 8, a: k, b: -r, c: r, d: k };
  lock(w, 0, m); lock(w, 5, m);
  assert.equal(plateSolve(ps, w.hints, w.carry, 600, 2160, 3840), 2);
  assert.ok(maxErr(ps, w, m) < 1e-6, `max err ${maxErr(ps, w, m)}`);
});

test('collinear 3 locks stay similarity; L-shaped 3 locks give the affine (stage 3) exactly', () => {
  const w = world(); const ps = createPlateSolver();
  const m = { tu: 5, tv: -9, a: 6, b: 2, c: -1, d: 11 }; // anisotropic: only an affine can hold it
  lock(w, 0, m); lock(w, 1, m); lock(w, 2, m);
  assert.equal(plateSolve(ps, w.hints, w.carry, 600, 2160, 3840), 2);
  lock(w, 4, m);
  assert.equal(plateSolve(ps, w.hints, w.carry, 600, 2160, 3840), 3);
  assert.ok(maxErr(ps, w, m) < 1e-6);
  assert.ok(ps.rmsPx < 1e-6);
});

test('a poisoned 5th lock (half a pitch off) is left out of the stage-3 fit', () => {
  const w = world(); const ps = createPlateSolver(); const m = { tu: 5, tv: -9, a: 6, b: 2, c: -1, d: 11 };
  for (const i of [0, 1, 4, 5]) lock(w, i, m);
  lock(w, 10, m); w.carry.resU[10] += 0.5 * PX * S; // foreign label locked as cell 10
  assert.equal(plateSolve(ps, w.hints, w.carry, 600, 2160, 3840), 3);
  assert.equal(ps.outlierCell, 10);
  assert.ok(maxErr(ps, w, m) < 1e-6);
});

test('expired locks are ignored', () => {
  const w = world(); const ps = createPlateSolver(); const m = { tu: 40, tv: 0, a: 0, b: 0, c: 0, d: 0 };
  lock(w, 5, m, 0);
  assert.equal(plateSolve(ps, w.hints, w.carry, 1500, 2160, 3840), 0);
});

test('assign: genuine read -> its cell (lockable); half-pitch read -> rejected; between cells -> no opinion', () => {
  const w = world(); const ps = createPlateSolver(); const m = { tu: 30, tv: 20, a: 4, b: 0, c: 0, d: 4 };
  lock(w, 0, m); lock(w, 5, m);
  plateSolve(ps, w.hints, w.carry, 600, 2160, 3840);
  const [u, v] = truth(w, 10, m);
  assert.equal(plateAssign(ps, u + 10, v - 6), 10);
  assert.ok(plateLockOk(ps, -1, 14, 0));
  const pitch = ps.pitchPx;
  assert.equal(plateAssign(ps, u + 0.5 * PX * (S + 4), v + 0.5 * PY * (S + 4)), -2);
  assert.ok(pitch > 780 && pitch < 840, `pitch ${pitch}`); // (16 + 14) / 2 in x 54 px/in
});

test('stage 0 first lock needs a small mapper snap error', () => {
  const ps = createPlateSolver();
  assert.equal(plateLockOk(ps, 2, 14, 0), true);
  assert.equal(plateLockOk(ps, 6, 14, 0), false);
  assert.equal(plateLockOk(ps, 2, 14, 2), false, 'off-lattice within its frame never locks');
});

test('same-frame check: whole-lattice separations agree, a half-pitch label does not (stage >= 2)', () => {
  const w = world(); const ps = createPlateSolver(); const m = { tu: 0, tv: 0, a: 0, b: 0, c: 0, d: 0 };
  lock(w, 0, m); lock(w, 5, m);
  plateSolve(ps, w.hints, w.carry, 600, 2160, 3840);
  const p = (i) => truth(w, i, m);
  [ps.detU[0], ps.detV[0]] = p(5); [ps.detU[1], ps.detV[1]] = p(6); [ps.detU[2], ps.detV[2]] = p(9);
  ps.detU[3] = ps.detU[0] + 0.5 * PX * S; ps.detV[3] = ps.detV[0] + 0.5 * PY * S;
  assert.equal(plateFrameCheck(ps, 4), 3);
  assert.deepEqual([...ps.detFlag.subarray(0, 4)], [1, 1, 1, 2]);
});

test('mapper: plateCell places the read in that cell, outside the snap tolerance; absent = unchanged', () => {
  const mapper = createPanArrayMapper({ cols: 4, rows: 4, pitchXIn: 16, pitchYIn: 14, distanceIn: 36, hfovDeg: 70.7, labelLenIn: 3.5 });
  const q = quatFromPanTiltRollDeg(0, 0, 0);
  const base = mapper.addObservation({ payload: 'tsXAAAAAAAA', cx: 1080, cy: 1920, tFrameMs: 10 }, q, 2160, 3840);
  const forced = mapper.addObservation({ payload: 'tsXBBBBBBBB', cx: 1080, cy: 1920, tFrameMs: 20, plateCell: 15 }, q, 2160, 3840);
  assert.equal(forced.placed, true);
  assert.equal(forced.cell.index, 15);
  assert.equal(forced.plateMoved, base.placed ? base.cell.index !== 15 : true);
});

console.log(`plate-solve: ${passed} passed`);
