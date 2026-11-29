/**
 * Unit tests for P12 prediction guard & flow/gyro rect shifter (`src/motion/predict.js`).
 * Run with: node --expose-gc tests/predict-guard.test.js
 */
import assert from 'node:assert/strict';
import { createPredictionGuard, shiftPredictedRects } from '../src/motion/predict.js';

let passed = 0;
function test(name, fn) {
  fn();
  console.log(`  PASS  ${name}`);
  passed++;
}

test('corrupted 50 px seed causes misses and drops predictions within <= maxMisses frames', () => {
  const guard = createPredictionGuard({ maxSlots: 16, maxMisses: 3, minFlowConf: 0.25, maxGapMs: 150 });
  const packed = new Float32Array(16 * 5);

  // Frame 0: lock two barcode detections
  guard.markDetected(320, 240, 60, 120, 90, 0);
  guard.markDetected(640, 240, 60, 120, 90, 1);
  assert.equal(guard.activeCount, 2);
  assert.equal(guard.packPredictedRects(packed), 2);

  // Frames 1..3: corrupted +50 px/frame seed shifts predictions off-target -> no detections
  for (let frame = 1; frame <= 3; frame++) {
    guard.beginFrame({
      flowDxPx: 50,
      flowDyPx: 0,
      flowConf: 0.85,
      seedClamped: false,
      frameGapMs: 33,
      frameW: 1280,
      frameH: 720,
      active: true,
    });
    guard.pruneExpired();
    if (frame < 3) {
      assert.equal(guard.activeCount, 2, `slots should still be active at miss ${frame}`);
    }
  }

  // Within <= maxMisses frames, all predictions are dropped and full sweep resumes
  assert.equal(guard.activeCount, 0);
  assert.equal(guard.droppedReason, 'maxMisses');
  assert.equal(guard.packPredictedRects(packed), 0);

  // Full sweep recovers cleanly on next detection
  guard.beginFrame({ flowDxPx: 0, flowDyPx: 0, flowConf: 0.9, frameGapMs: 33, frameW: 1280, frameH: 720 });
  guard.markDetected(325, 242, 60, 120, 90, 0);
  assert.equal(guard.activeCount, 1);
  assert.equal(guard.packPredictedRects(packed), 1);
});

test('clamped seed, low flowConf, frameGapMs > maxGapMs, and inactive drop predictions immediately', () => {
  const guard = createPredictionGuard({ maxSlots: 16, maxMisses: 3, minFlowConf: 0.25, maxGapMs: 150 });
  const packed = new Float32Array(16 * 5);

  // 1. Clamped seed
  guard.markDetected(400, 300, 60, 110, 90, 2);
  assert.equal(guard.activeCount, 1);
  const remClamped = guard.beginFrame({ flowDxPx: 12, flowDyPx: 0, flowConf: 0.9, seedClamped: true, frameGapMs: 33 });
  assert.equal(remClamped, 0);
  assert.equal(guard.activeCount, 0);
  assert.equal(guard.droppedReason, 'seedClamped');
  assert.equal(guard.packPredictedRects(packed), 0);

  // 2. Low flow confidence
  guard.markDetected(400, 300, 60, 110, 90, 2);
  const remLowConf = guard.beginFrame({ flowDxPx: 4, flowDyPx: 0, flowConf: 0.24, seedClamped: false, frameGapMs: 33 });
  assert.equal(remLowConf, 0);
  assert.equal(guard.activeCount, 0);
  assert.equal(guard.droppedReason, 'lowFlowConf');

  // 3. Frame gap > maxGapMs
  guard.markDetected(400, 300, 60, 110, 90, 2);
  const remGap = guard.beginFrame({ flowDxPx: 4, flowDyPx: 0, flowConf: 0.9, seedClamped: false, frameGapMs: 151 });
  assert.equal(remGap, 0);
  assert.equal(guard.activeCount, 0);
  assert.equal(guard.droppedReason, 'frameGap');

  // 4. Inactive guard
  guard.markDetected(400, 300, 60, 110, 90, 2);
  const remInactive = guard.beginFrame({ flowDxPx: 0, flowDyPx: 0, flowConf: 1, frameGapMs: 33, active: false });
  assert.equal(remInactive, 0);
  assert.equal(guard.activeCount, 0);
  assert.equal(guard.droppedReason, 'inactive');
});

test('valid matched slots reset misses, increment hits, and stay active across frames', () => {
  const guard = createPredictionGuard({ maxSlots: 16, maxMisses: 3, minFlowConf: 0.25, maxGapMs: 150 });
  const packed = new Float32Array(16 * 5);

  const slot = guard.markDetected(500, 350, 64, 128, 90, 5);
  assert.equal(guard.hits[slot], 1);
  assert.equal(guard.misses[slot], 0);

  // Simulate 10 frames of steady +6 px/frame motion with small 2 px jitter
  let x = 500;
  let y = 350;
  for (let f = 0; f < 10; f++) {
    guard.beginFrame({ flowDxPx: 6, flowDyPx: -2, flowConf: 0.8, frameGapMs: 33, frameW: 1280, frameH: 720 });
    assert.equal(guard.misses[slot], 1);
    x += 6;
    y -= 2;
    // Matched detection within radius resets misses
    const matchedSlot = guard.markDetected(x + 1.5, y - 1.0, 64, 128, 89.5, 5);
    assert.equal(matchedSlot, slot);
    assert.equal(guard.misses[slot], 0);
    assert.equal(guard.hits[slot], f + 2);
    guard.pruneExpired();
    assert.equal(guard.activeCount, 1);
  }

  const n = guard.packPredictedRects(packed);
  assert.equal(n, 1);
  assert.ok(Math.abs(packed[0] - (x + 1.5)) < 1e-4);
  assert.ok(Math.abs(packed[1] - (y - 1.0)) < 1e-4);
  assert.equal(packed[2], 64);
  assert.equal(packed[3], 128);
  assert.ok(Math.abs(packed[4] - 89.5) < 1e-4);
});

test('out-of-bounds slots are dropped in beginFrame and shiftPredictedRects compacts in-place', () => {
  const guard = createPredictionGuard({ maxSlots: 8, maxMisses: 3 });
  guard.markDetected(15, 200, 50, 100, 90, 0);
  guard.markDetected(600, 200, 50, 100, 90, 1);
  assert.equal(guard.activeCount, 2);

  // Shift left by -20 px -> slot 0 moves to x = -5 (out of bounds), slot 1 stays at 580
  const rem = guard.beginFrame({ flowDxPx: -20, flowDyPx: 0, flowConf: 0.9, frameGapMs: 33, frameW: 1280, frameH: 720 });
  assert.equal(rem, 1);
  assert.equal(guard.activeCount, 1);

  // Standalone shiftPredictedRects
  const rects = new Float32Array([
    10, 100, 40, 80, 90,
    300, 200, 50, 100, 88,
    1275, 400, 45, 90, 91,
  ]);
  const kept = shiftPredictedRects(rects, 3, -15, 10, 1280, 720);
  assert.equal(kept, 2);
  assert.equal(rects[0], 285);
  assert.equal(rects[1], 210);
  assert.equal(rects[2], 50);
  assert.equal(rects[5], 1260);
  assert.equal(rects[6], 410);
});

test('seedLatticeRects skips locked cells and preserves fresh detections', () => {
  const guard = createPredictionGuard({ maxSlots: 16, maxMisses: 3 });
  // Cell 0 already detected
  guard.markDetected(200, 200, 60, 110, 90, 0);

  const latticeRects = new Float32Array([
    202, 201, 58, 108, 90, // cell 0 (locked)
    450, 200, 58, 108, 90, // cell 1 (unread)
    700, 200, 58, 108, 90, // cell 2 (unread)
  ]);
  const lockedMask = 1 << 0;
  const seeded = guard.seedLatticeRects(latticeRects, 3, lockedMask);
  assert.equal(seeded, 2);
  assert.equal(guard.activeCount, 3);
  assert.equal(guard.source[0], 1); // cell 0 remained detected
  assert.equal(guard.cx[0], 200);
});

test('zero-allocation hot loop for beginFrame / markDetected / pruneExpired / packPredictedRects', () => {
  const guard = createPredictionGuard({ maxSlots: 16, maxMisses: 3, minFlowConf: 0.25, maxGapMs: 150 });
  const packed = new Float32Array(16 * 5);
  const lattice = new Float32Array(16 * 5);
  for (let i = 0; i < 4; i++) {
    lattice[i * 5 + 0] = 200 + i * 200;
    lattice[i * 5 + 1] = 300;
    lattice[i * 5 + 2] = 60;
    lattice[i * 5 + 3] = 110;
    lattice[i * 5 + 4] = 90;
  }
  const frameOpts = {
    flowDxPx: 2,
    flowDyPx: -1,
    flowConf: 0.9,
    seedClamped: false,
    frameGapMs: 33,
    frameW: 1280,
    frameH: 720,
    active: true,
  };

  // Warm up JIT
  for (let i = 0; i < 500; i++) {
    guard.beginFrame(frameOpts);
    guard.markDetected(202, 299, 60, 110, 90, 0);
    guard.seedLatticeRects(lattice, 4, 1);
    guard.pruneExpired();
    const n = guard.packPredictedRects(packed);
    shiftPredictedRects(packed, n, 1, 0, 1280, 720);
  }

  if (typeof globalThis.gc === 'function') {
    globalThis.gc();
    globalThis.gc();
    const before = process.memoryUsage().heapUsed;
    const iters = 10000;
    for (let i = 0; i < iters; i++) {
      frameOpts.flowDxPx = (i & 1) ? 2 : -2;
      guard.beginFrame(frameOpts);
      guard.markDetected(202, 299, 60, 110, 90, 0);
      guard.seedLatticeRects(lattice, 4, 1);
      guard.pruneExpired();
      const n = guard.packPredictedRects(packed);
      shiftPredictedRects(packed, n, 1, 0, 1280, 720);
    }
    const rawDeltaPerIter = (process.memoryUsage().heapUsed - before) / iters;
    globalThis.gc();
    globalThis.gc();
    const retainedPerIter = (process.memoryUsage().heapUsed - before) / iters;
    assert.ok(
      retainedPerIter < 16,
      `Hot loop retained ${retainedPerIter.toFixed(2)} B/iter over ${iters} iterations`
    );
    assert.ok(
      rawDeltaPerIter < 256,
      `Hot loop young-gen delta ${rawDeltaPerIter.toFixed(1)} B/iter too high`
    );
  }
});

console.log(`All ${passed} P12 prediction guard tests passed.`);
