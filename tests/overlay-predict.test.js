/**
 * Unit tests for P15 motion-compensated overlay predictor (`overlayPredict` flag)
 * in `src/ui/frame-map.js`.
 */
import assert from 'node:assert/strict';
import {
  createOverlayMotionPredictor,
  resetOverlayMotionPredictor,
  pushOverlayMotionSample,
  computeOverlayShift,
  shiftBoxInPlace,
  shiftQuadInPlace,
} from '../src/ui/frame-map.js';
import { resolveFlags } from '../src/flags.js';

let passed = 0;
function test(name, fn) {
  fn();
  console.log(`  PASS  ${name}`);
  passed++;
}

test('overlayPredict, flowSeed, and fastPoll feature flags all default to false', () => {
  const def = resolveFlags({ search: '', stored: null });
  assert.equal(def.overlayPredict, false);
  assert.equal(def.flowSeed, false);
  assert.equal(def.fastPoll, false);

  const enabled = resolveFlags({ search: '?flags=overlayPredict,flowSeed,fastPoll', stored: null });
  assert.equal(enabled.overlayPredict, true);
  assert.equal(enabled.flowSeed, true);
  assert.equal(enabled.fastPoll, true);
});

test('Constant gyro pan/pitch velocity integrates to exact omega * focalPx * dt', () => {
  const pred = createOverlayMotionPredictor({ maxShiftPx: 240, maxAgeMs: 250 });
  const focalPx = 1000;
  const omegaYRad = 0.5;   // yaw CCW -> +dx = +omegaYRad * focalPx * dt
  const omegaXRad = -0.25; // pitch down -> -dy = +omegaXRad * focalPx * dt

  // Push 4 samples at 60 Hz (~16 ms spacing) across [1000, 1048]
  for (let i = 0; i < 4; i++) {
    pushOverlayMotionSample(pred, {
      tsMs: 1000 + i * 16,
      omegaXRad,
      omegaYRad,
      focalPx,
    });
  }

  const out = { dx: 99, dy: 99 };
  const dtMs = 50; // 0.05 s
  const res = computeOverlayShift(pred, 1000, 1000 + dtMs, out);
  assert.equal(res, out, 'must mutate and return outOffset in-place');

  const expectedDx = omegaYRad * focalPx * (dtMs * 0.001); // 25 px
  const expectedDy = omegaXRad * focalPx * (dtMs * 0.001); // -12.5 px
  assert.ok(Math.abs(out.dx - expectedDx) < 1e-9, `expected dx=${expectedDx}, got ${out.dx}`);
  assert.ok(Math.abs(out.dy - expectedDy) < 1e-9, `expected dy=${expectedDy}, got ${out.dy}`);
});

test('Flow velocity and flow displacement integrate accurately when gyro is absent', () => {
  // Flow velocity in px/s
  const predVel = createOverlayMotionPredictor({ maxShiftPx: 240, maxAgeMs: 250 });
  pushOverlayMotionSample(predVel, { tsMs: 200, flowVxPxPerSec: -400, flowVyPxPerSec: 200 });
  pushOverlayMotionSample(predVel, { tsMs: 233, flowVxPxPerSec: -400, flowVyPxPerSec: 200 });

  const out = { dx: 0, dy: 0 };
  computeOverlayShift(predVel, 200, 260, out); // dt = 60 ms = 0.06 s
  assert.ok(Math.abs(out.dx - (-24)) < 1e-9, `expected dx=-24, got ${out.dx}`);
  assert.ok(Math.abs(out.dy - 12) < 1e-9, `expected dy=12, got ${out.dy}`);

  // Flow displacement + dtMs
  const predDisp = createOverlayMotionPredictor({ maxShiftPx: 240, maxAgeMs: 250 });
  pushOverlayMotionSample(predDisp, { tsMs: 500, flowDxPx: 12, flowDyPx: -6, dtMs: 30 }); // 400 px/s, -200 px/s
  computeOverlayShift(predDisp, 500, 545, out); // dt = 45 ms = 0.045 s -> 18 px, -9 px
  assert.ok(Math.abs(out.dx - 18) < 1e-9, `expected dx=18, got ${out.dx}`);
  assert.ok(Math.abs(out.dy - (-9)) < 1e-9, `expected dy=-9, got ${out.dy}`);
});

test('Stale capture timestamps (> maxAgeMs), negative/zero dt, and empty ring yield 0, 0', () => {
  const pred = createOverlayMotionPredictor({ maxShiftPx: 240, maxAgeMs: 200 });
  const out = { dx: 10, dy: -10 };

  // Empty ring
  computeOverlayShift(pred, 100, 140, out);
  assert.equal(out.dx, 0);
  assert.equal(out.dy, 0);

  pushOverlayMotionSample(pred, { tsMs: 100, omegaYRad: 1.0, focalPx: 1000 });

  // Stale dt (> maxAgeMs)
  out.dx = 5;
  out.dy = 5;
  computeOverlayShift(pred, 100, 350, out);
  assert.equal(out.dx, 0);
  assert.equal(out.dy, 0);

  // Zero dt
  out.dx = 5;
  out.dy = 5;
  computeOverlayShift(pred, 100, 100, out);
  assert.equal(out.dx, 0);
  assert.equal(out.dy, 0);

  // Negative dt
  out.dx = 5;
  out.dy = 5;
  computeOverlayShift(pred, 150, 120, out);
  assert.equal(out.dx, 0);
  assert.equal(out.dy, 0);

  // Stale ring relative to capture window (sample at t=100, capture at t=400 -> 300ms > 200ms)
  out.dx = 5;
  out.dy = 5;
  computeOverlayShift(pred, 400, 440, out);
  assert.equal(out.dx, 0);
  assert.equal(out.dy, 0);

  // Reset clears ring
  resetOverlayMotionPredictor(pred);
  assert.equal(pred.count, 0);
  computeOverlayShift(pred, 100, 140, out);
  assert.equal(out.dx, 0);
  assert.equal(out.dy, 0);
});

test('Clamping at +/- maxShiftPx and ring wraparound work cleanly', () => {
  const pred = createOverlayMotionPredictor({ maxShiftPx: 120, maxAgeMs: 250 });
  const out = { dx: 0, dy: 0 };

  // Push > 64 samples to exercise ring buffer wraparound
  for (let i = 0; i < 80; i++) {
    pushOverlayMotionSample(pred, {
      tsMs: 1000 + i * 10,
      omegaYRad: 3.0,   // +3000 px/s -> +300 px over 100 ms -> clamped to +120
      omegaXRad: -4.0,  // -4000 px/s -> -400 px over 100 ms -> clamped to -120
      focalPx: 1000,
    });
  }
  assert.equal(pred.count, pred.cap);

  computeOverlayShift(pred, 1700, 1800, out);
  assert.equal(out.dx, 120);
  assert.equal(out.dy, -120);
});

test('shiftBoxInPlace and shiftQuadInPlace mutate in-place accurately', () => {
  const box = { x: 100, y: 200, w: 80, h: 40 };
  const retBox = shiftBoxInPlace(box, 12.5, -7.5);
  assert.equal(retBox, box);
  assert.deepEqual(box, { x: 112.5, y: 192.5, w: 80, h: 40 });

  const flatQuad = new Float32Array([10, 20, 30, 20, 30, 40, 10, 40]);
  const retFlat = shiftQuadInPlace(flatQuad, 5, -10);
  assert.equal(retFlat, flatQuad);
  assert.deepEqual(Array.from(flatQuad), [15, 10, 35, 10, 35, 30, 15, 30]);

  const objQuad = [{ x: 1, y: 2 }, { x: 3, y: 4 }, { x: 5, y: 6 }, { x: 7, y: 8 }];
  const retObj = shiftQuadInPlace(objQuad, -1, 2);
  assert.equal(retObj, objQuad);
  assert.deepEqual(objQuad, [{ x: 0, y: 4 }, { x: 2, y: 6 }, { x: 4, y: 8 }, { x: 6, y: 10 }]);
});

test('Zero-allocation hot-loop check on pushOverlayMotionSample + computeOverlayShift', () => {
  const pred = createOverlayMotionPredictor({ maxShiftPx: 240, maxAgeMs: 250 });
  const sample = {
    tsMs: 0,
    omegaXRad: 0.15,
    omegaYRad: -0.35,
    focalPx: 1050,
    flowVxPxPerSec: 0,
    flowVyPxPerSec: 0,
    flowDxPx: 0,
    flowDyPx: 0,
    dtMs: 0,
  };
  const out = { dx: 0, dy: 0 };

  // Warmup JIT
  for (let i = 0; i < 2000; i++) {
    sample.tsMs = i * 16;
    pushOverlayMotionSample(pred, sample);
    computeOverlayShift(pred, i * 16 - 30, i * 16 + 10, out);
  }

  if (typeof globalThis.gc === 'function') {
    globalThis.gc();
    const before = process.memoryUsage().heapUsed;
    let acc = 0;
    const N = 10000;
    for (let i = 2000; i < 2000 + N; i++) {
      sample.tsMs = i * 16;
      pushOverlayMotionSample(pred, sample);
      computeOverlayShift(pred, i * 16 - 30, i * 16 + 10, out);
      acc += out.dx + out.dy;
    }
    globalThis.gc();
    const after = process.memoryUsage().heapUsed;
    const bytesPerCall = (after - before) / N;
    assert.ok(Number.isFinite(acc));
    assert.ok(bytesPerCall < 16, `expected zero hot-loop heap growth, got ${bytesPerCall.toFixed(2)} B/call`);
  }
});

console.log(`All ${passed} overlay prediction tests passed.`);
