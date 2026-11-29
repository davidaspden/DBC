/**
 * Unit tests for P3 gyro flow seed & tilt-vs-translation splitter (`src/motion/seed.js`).
 * Run with: node --expose-gc tests/motion-seed.test.js
 */
import assert from 'node:assert/strict';
import { createFlowSeedEstimator, computeFocalLengthPx } from '../src/motion/seed.js';

const DEG_TO_RAD = Math.PI / 180;

let passed = 0;
function test(name, fn) {
  fn();
  console.log(`  PASS  ${name}`);
  passed++;
}

test('pan & pitch angular rates produce exact ds-px flow seed via f_px * tan(omega * dt) / dsScale', () => {
  const fPx = computeFocalLengthPx(1920, 1080, 70.7);
  const dsScale = 4;
  const est = createFlowSeedEstimator({ fPx, dsScale, camSensorOffsetMs: 50 });

  const panRightDps = 30; // panning right -> image moves left (-x)
  const pitchUpDps = 15;  // pitching up -> image moves down (+y)
  const dtMs = 33.333333333333336;
  const dtSec = dtMs * 0.001;

  const out = est.predict({
    tFrameMs: 1000,
    dtMs,
    gyroPanDps: panRightDps,
    gyroPitchDps: pitchUpDps,
  });

  const expectedDxDs = (fPx * Math.tan((-panRightDps * DEG_TO_RAD) * dtSec)) / dsScale;
  const expectedDyDs = (fPx * Math.tan((pitchUpDps * DEG_TO_RAD) * dtSec)) / dsScale;

  assert.equal(out.source, 'gyro');
  assert.equal(out.tSensorMs, 950);
  assert.ok(Math.abs(out.predDxDs - expectedDxDs) < 1e-9, `dx mismatch: ${out.predDxDs} vs ${expectedDxDs}`);
  assert.ok(Math.abs(out.predDyDs - expectedDyDs) < 1e-9, `dy mismatch: ${out.predDyDs} vs ${expectedDyDs}`);

  // Ring buffer lookup timed with camSensorOffsetMs = 50 ms
  est.reset();
  est.pushGyroDps(900, 0, 0);
  est.pushGyroDps(933.3333333333334, 40, -10);
  est.pushGyroDps(966.6666666666666, 40, -10);
  const ringOut = est.predict({ tFrameMs: 1000, dtMs: 33.333333333333336 });
  const expRingDx = (fPx * Math.tan((-40 * DEG_TO_RAD) * dtSec)) / dsScale;
  const expRingDy = (fPx * Math.tan((-10 * DEG_TO_RAD) * dtSec)) / dsScale;
  assert.equal(ringOut.source, 'gyro');
  assert.ok(Math.abs(ringOut.predDxDs - expRingDx) < 1e-6);
  assert.ok(Math.abs(ringOut.predDyDs - expRingDy) < 1e-6);
});

test('subtracts crop-offset delta (cropX - prevCropX) / dsScale across frames', () => {
  const est = createFlowSeedEstimator({ fPx: 1200, dsScale: 4 });

  // Frame 1 establishes initial crop origin (100, 40)
  const r1 = est.predict({
    tFrameMs: 100,
    dtMs: 33,
    gyroRadX: 0,
    gyroRadY: 0,
    cropX: 100,
    cropY: 40,
  });
  assert.equal(r1.cropDeltaDsX, 0);
  assert.equal(r1.cropDeltaDsY, 0);
  assert.equal(r1.predDxDs, 0);
  assert.equal(r1.predDyDs, 0);

  // Frame 2 shifts crop by (+48, -20) full-res px => (+12, -5) ds-px subtracted from seed
  const r2 = est.predict({
    tFrameMs: 133,
    dtMs: 33,
    gyroRadX: 0,
    gyroRadY: 0,
    cropX: 148,
    cropY: 20,
  });
  assert.equal(r2.cropDeltaDsX, 12);
  assert.equal(r2.cropDeltaDsY, -5);
  assert.equal(r2.predDxDs, -12);
  assert.equal(r2.predDyDs, 5);

  // Explicit prevCrop override also works on a single call
  const r3 = est.predict({
    tFrameMs: 166,
    dtMs: 33,
    gyroRadX: 0,
    gyroRadY: 0,
    cropX: 200,
    cropY: 100,
    prevCropX: 160,
    prevCropY: 80,
  });
  assert.equal(r3.cropDeltaDsX, 10);
  assert.equal(r3.cropDeltaDsY, 5);
  assert.equal(r3.predDxDs, -10);
  assert.equal(r3.predDyDs, -5);
});

test('fallback chain transitions cleanly: gyro -> flow (constant velocity) -> zero', () => {
  const est = createFlowSeedEstimator({ fPx: 1000, dsScale: 4, maxFlowAgeMs: 200 });

  // 1. Fresh estimator with no gyro and no flow -> 'zero'
  const z0 = est.predict({ tFrameMs: 100, dtMs: 33, gyroValid: false });
  assert.equal(z0.source, 'zero');
  assert.equal(z0.predDxDs, 0);
  assert.equal(z0.predDyDs, 0);

  // 2. Gyro available -> 'gyro'
  const g1 = est.predict({ tFrameMs: 133, dtMs: 33, gyroRadY: 0.2, gyroRadX: -0.1 });
  assert.equal(g1.source, 'gyro');

  // Record a valid measured flow (+8 ds-px over 40 ms => +200 ds-px/s)
  est.splitFlow({ tFrameMs: 133, dtMs: 40, flowDxDs: 8, flowDyDs: -4, flowConf: 0.85 });

  // 3. Gyro drops out -> falls back to constant-velocity 'flow' scaled by dt (20 ms => +4, -2)
  const f1 = est.predict({ tFrameMs: 153, dtMs: 20, gyroValid: false });
  assert.equal(f1.source, 'flow');
  assert.ok(Math.abs(f1.predDxDs - 4.0) < 1e-9, `expected 4.0, got ${f1.predDxDs}`);
  assert.ok(Math.abs(f1.predDyDs - (-2.0)) < 1e-9, `expected -2.0, got ${f1.predDyDs}`);

  // 4. Flow ages past maxFlowAgeMs (200 ms) -> falls back to 'zero'
  const z1 = est.predict({ tFrameMs: 400, dtMs: 33, gyroValid: false });
  assert.equal(z1.source, 'zero');
  assert.equal(z1.predDxDs, 0);
  assert.equal(z1.predDyDs, 0);
});

test('synthetic tilt-only yields residual translation transIn ≈ 0 and motionType = tilt', () => {
  const fPx = 1350;
  const dsScale = 4;
  const D = 30;
  const dtMs = 33.333333333333336;
  const dtSec = dtMs * 0.001;
  const est = createFlowSeedEstimator({ fPx, dsScale, distanceIn: D });

  const gyroRadY = -0.45; // pan right
  const gyroRadX = 0.25;  // tilt up
  const seed = est.predict({ tFrameMs: 500, dtMs, gyroRadX, gyroRadY });

  // Measured optical flow equals exact gyro-induced pixel shift (zero translation)
  const flowDxDs = (fPx * Math.tan(gyroRadY * dtSec)) / dsScale;
  const flowDyDs = (fPx * Math.tan(gyroRadX * dtSec)) / dsScale;
  assert.ok(Math.abs(seed.predDxDs - flowDxDs) < 1e-9);

  const split = est.splitFlow({ flowDxDs, flowDyDs, distanceIn: D, flowConf: 0.9 });
  assert.ok(Math.abs(split.transXIn) < 1e-6, `expected transXIn ≈ 0, got ${split.transXIn}`);
  assert.ok(Math.abs(split.transYIn) < 1e-6, `expected transYIn ≈ 0, got ${split.transYIn}`);
  assert.equal(split.motionType, 'tilt');
});

test('synthetic slide-only yields gyro rotation ≈ 0 and exact transIn matching wallmap.js signs', () => {
  const fPx = 1200;
  const dsScale = 4;
  const D = 24;
  const dtMs = 50;
  const est = createFlowSeedEstimator({ fPx, dsScale, distanceIn: D });

  // Pure camera translation: +1.5 in right (+X), +0.8 in up (+Y), zero gyro
  const trueTransXIn = 1.5;
  const trueTransYIn = 0.8;
  // wallmap.js convention: camera moving right (+X) shifts image left (-flowDx);
  // camera moving up (+Y) shifts image down (+flowDy).
  const flowDxFull = -(trueTransXIn * fPx) / D;
  const flowDyFull = (trueTransYIn * fPx) / D;

  est.predict({ tFrameMs: 200, dtMs, gyroRadX: 0, gyroRadY: 0 });
  const split = est.splitFlow({
    flowDxDs: flowDxFull / dsScale,
    flowDyDs: flowDyFull / dsScale,
    distanceIn: D,
    flowConf: 0.92,
  });

  assert.equal(split.gyroPxX, 0);
  assert.equal(split.gyroPxY, 0);
  assert.equal(split.gyroAngleXRad, 0);
  assert.equal(split.gyroAngleYRad, 0);
  assert.ok(Math.abs(split.transXIn - trueTransXIn) < 1e-9, `transXIn ${split.transXIn} vs ${trueTransXIn}`);
  assert.ok(Math.abs(split.transYIn - trueTransYIn) < 1e-9, `transYIn ${split.transYIn} vs ${trueTransYIn}`);
  assert.equal(split.motionType, 'slide');
});

test('P14 lattice perspective cross-check hook invokes cleanly without allocations', () => {
  const est = createFlowSeedEstimator({ fPx: 1200, dsScale: 4, distanceIn: 30 });
  est.predict({ tFrameMs: 100, dtMs: 33, gyroRadX: 0, gyroRadY: 0 });
  est.splitFlow({ flowDxDs: -5, flowDyDs: 0, distanceIn: 30 });

  // Before registration -> inactive
  const inactive = est.applyLatticeCrossCheck({ deltaXIn: 0.5, deltaYIn: 0 });
  assert.equal(inactive.active, 0);
  assert.equal(est.splitOut.crossCheckAgree, 0);

  // Register P14 cross-checker
  est.setLatticePerspectiveCheck((pose, split, out) => {
    const err = Math.hypot(pose.deltaXIn - split.transXIn, pose.deltaYIn - split.transYIn);
    out.mode = split.motionType;
    out.residualDiscrepancyIn = err;
    out.slideConfidence = err < 0.25 ? 0.95 : 0.1;
    out.agrees = err < 0.25 ? 1 : 0;
  });

  const checked = est.applyLatticeCrossCheck({ deltaXIn: 0.5, deltaYIn: 0 });
  assert.equal(checked, est.crossCheckOut);
  assert.equal(checked.active, 1);
  assert.equal(checked.agrees, 1);
  assert.equal(est.splitOut.crossCheckAgree, 1);
  assert.ok(checked.residualDiscrepancyIn < 1e-9);
});

test('zero per-frame heap allocations on hot path (predict + splitFlow + crossCheck)', () => {
  const est = createFlowSeedEstimator({ fPx: 1350, dsScale: 4, distanceIn: 30 });
  est.setLatticePerspectiveCheck((pose, split, out) => {
    out.mode = split.motionType;
    out.agrees = 1;
    out.residualDiscrepancyIn = 0;
  });

  const predictIn = {
    tFrameMs: 0,
    dtMs: 33.333333333333336,
    gyroRadX: 0.05,
    gyroRadY: -0.12,
    cropX: 0,
    cropY: 0,
  };
  const splitIn = {
    tFrameMs: 0,
    dtMs: 33.333333333333336,
    flowDxDs: -2.5,
    flowDyDs: 1.0,
    flowConf: 0.8,
    distanceIn: 30,
  };
  const pose = { deltaXIn: 0.1, deltaYIn: 0.0 };

  // Warm up JIT
  for (let i = 0; i < 500; i++) {
    predictIn.tFrameMs = i * 33;
    splitIn.tFrameMs = i * 33;
    const s = est.predict(predictIn);
    const sp = est.splitFlow(splitIn);
    const cc = est.applyLatticeCrossCheck(pose);
    assert.equal(s, est.seedOut);
    assert.equal(sp, est.splitOut);
    assert.equal(cc, est.crossCheckOut);
  }

  if (typeof global.gc === 'function') {
    global.gc();
    global.gc();
    const before = process.memoryUsage().heapUsed;
    const iters = 10000;
    for (let i = 0; i < iters; i++) {
      predictIn.tFrameMs = 20000 + i * 33;
      predictIn.cropX = (i & 3) * 8;
      splitIn.tFrameMs = predictIn.tFrameMs;
      est.pushGyroSample(predictIn.tFrameMs - 50, 0.05, -0.12);
      est.predict(predictIn);
      est.splitFlow(splitIn);
      est.applyLatticeCrossCheck(pose);
    }
    const rawDeltaPerIter = (process.memoryUsage().heapUsed - before) / iters;
    global.gc();
    global.gc();
    const retainedPerIter = (process.memoryUsage().heapUsed - before) / iters;
    assert.ok(
      retainedPerIter < 16,
      `Hot loop retained ${retainedPerIter.toFixed(2)} B/iter over ${iters} iterations`
    );
    assert.ok(
      rawDeltaPerIter < 256,
      `Hot loop young-gen delta ${rawDeltaPerIter.toFixed(1)} B/iter too high (possible object allocation)`
    );
  }
});

console.log(`All ${passed} P3 motion seed tests passed.`);
