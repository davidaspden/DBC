/**
 * Unit tests for P10 standoff estimator & stand-back/close range mode tracker (`src/motion/range.js`).
 * Run with: node tests/range-mode.test.js
 */
import assert from 'node:assert/strict';
import {
  createRangeModeTracker,
  shouldRunFlowInMode,
  extractClusterStatsFromRoi,
} from '../src/motion/range.js';
import { computeFocalLengthPx } from '../src/motion/seed.js';
import { createSceneForPreset } from '../src/sim/presets.js';
import { renderFrame, createCpuRenderContext } from '../src/sim/cpu-render.js';
import { createRoiState, estimateRoi, FLAG_ROI_SMALL_CODES } from '../src/worker/roi.js';
import { createPipelineResult } from '../src/worker/scanner.worker.js';

let passed = 0;
function test(name, fn) {
  fn();
  console.log(`  PASS  ${name}`);
  passed++;
}

test('CPU-rendered sim frames at 12 in, 30 in, and 50 in estimate standoff within 20%', () => {
  const width = 1920;
  const height = 1080;

  // Use canonical 4x4 tote wall scene so Stage 1 sees clean barcode clusters across 12, 30, and 50 in
  const scene = createSceneForPreset('full-wall', {
    shadowStrength: 0.15,
    noiseStrength: 0.01,
    glareStrength: 0.05,
  });
  const labelLengthIn = scene.label.heightIn; // 6 in
  const ctx = createCpuRenderContext();
  const luma = new Uint8Array(width * height);
  const roiState = createRoiState(width, height);
  roiState.flags = FLAG_ROI_SMALL_CODES;
  const pipeResult = createPipelineResult();

  const tracker = createRangeModeTracker({
    fPx: computeFocalLengthPx(width, height, 70.7),
    labelLengthIn,
    pitchIn: scene.pitchXIn,
  });

  // Aim at cell[5] center for close 12 in shot; wall center for 30 in (1x wide) & 50 in (standback tele 40 deg)
  const c5 = scene.cells[5];
  const testCases = [
    { distIn: 12, hfovDeg: 70.7, pose: { x: c5.cx, y: c5.cy, z: 12, yawDeg: 0, pitchDeg: 0, rollDeg: 0 }, expectedMode: 'close' },
    { distIn: 30, hfovDeg: 70.7, pose: { x: 0, y: 0, z: 30, yawDeg: 0, pitchDeg: 0, rollDeg: 0 }, expectedMode: 'standback' },
    { distIn: 50, hfovDeg: 40.0, pose: { x: 0, y: 0, z: 50, yawDeg: 0, pitchDeg: 0, rollDeg: 0 }, expectedMode: 'standback' },
  ];

  for (const tc of testCases) {
    const fPx = computeFocalLengthPx(width, height, tc.hfovDeg);
    tracker.setOptics(fPx, labelLengthIn, scene.pitchXIn);
    renderFrame(scene, tc.pose, { width, height, hfovDeg: tc.hfovDeg, ctx, seed: tc.distIn }, luma);
    const hasRoi = estimateRoi(luma, width, height, roiState, pipeResult);
    assert.equal(hasRoi, 1, `Expected Stage 1 RoI cluster at ${tc.distIn} in`);

    tracker.reset('standback');
    let res;
    for (let f = 0; f < 5; f++) {
      res = tracker.update({ roiState });
    }
    const relErr = Math.abs(res.distanceIn - tc.distIn) / tc.distIn;
    assert.equal(res.source, 'cluster');
    assert.ok(res.clusterCount >= 1, `Expected >= 1 cluster at ${tc.distIn} in`);
    assert.ok(
      relErr <= 0.20,
      `Standoff at ${tc.distIn} in estimated ${res.distanceIn.toFixed(2)} in (err ${(relErr * 100).toFixed(1)}% > 20%, medianLen=${res.medianLabelLenPx.toFixed(1)} px, clusters=${res.clusterCount})`
    );
    assert.equal(res.mode, tc.expectedMode, `Expected mode ${tc.expectedMode} at ${tc.distIn} in, got ${res.mode}`);
  }
});

test('synthetic cluster stats compute exact D = f_px * labelLengthIn / medianLabelLenPx', () => {
  const fPx = 1350;
  const labelLengthIn = 3.5;
  const tracker = createRangeModeTracker({ fPx, labelLengthIn });

  for (const trueD of [12, 24, 30, 50]) {
    const medianLabelLenPx = (fPx * labelLengthIn) / trueD;
    const out = tracker.update({ clusterCount: 4, medianLabelLenPx });
    assert.equal(out.source, 'cluster');
    assert.ok(
      Math.abs(out.distanceIn - trueD) < 1e-9,
      `expected ${trueD}, got ${out.distanceIn}`
    );
  }
});

test('hysteresis band (20-28 in) and 5-frame dwell prevent flapping', () => {
  const fPx = 1000;
  const labelLengthIn = 3.5;
  const tracker = createRangeModeTracker({
    fPx,
    labelLengthIn,
    closeEnterIn: 20,
    standbackEnterIn: 28,
    dwellFrames: 5,
    initialMode: 'standback',
  });

  const stepDist = (d) => tracker.update({ clusterCount: 3, medianLabelLenPx: (fPx * labelLengthIn) / d });

  // Oscillate inside [20, 28] in -> stays 'standback', zero switches
  for (const d of [27, 21, 25, 20.5, 27.5, 22, 24]) {
    const r = stepDist(d);
    assert.equal(r.mode, 'standback');
    assert.equal(r.pendingDwell, 0);
    assert.equal(r.switchCount, 0);
  }

  // 4 consecutive frames below 20 in -> still 'standback' (dwell not met)
  for (let i = 1; i <= 4; i++) {
    const r = stepDist(18);
    assert.equal(r.mode, 'standback');
    assert.equal(r.pendingDwell, i);
    assert.equal(r.switched, 0);
  }

  // Interruption into hysteresis band resets dwell -> zero flapping!
  const mid = stepDist(22);
  assert.equal(mid.mode, 'standback');
  assert.equal(mid.pendingDwell, 0);

  // Now 5 consecutive frames below 20 in -> switches to 'close' on frame 5
  for (let i = 1; i <= 4; i++) {
    const r = stepDist(16);
    assert.equal(r.mode, 'standback');
  }
  const enterClose = stepDist(16);
  assert.equal(enterClose.mode, 'close');
  assert.equal(enterClose.switched, 1);
  assert.equal(enterClose.switchCount, 1);
  assert.equal(enterClose.pendingDwell, 0);

  // Oscillate inside [20, 28] in while in 'close' -> holds 'close', zero switches
  for (const d of [21, 26, 27.9, 23, 25]) {
    const r = stepDist(d);
    assert.equal(r.mode, 'close');
    assert.equal(r.switchCount, 1);
  }

  // 5 consecutive frames above 28 in -> switches back to 'standback' on frame 5
  for (let i = 1; i <= 4; i++) {
    const r = stepDist(30);
    assert.equal(r.mode, 'close');
    assert.equal(r.pendingDwell, i);
  }
  const enterStandback = stepDist(30);
  assert.equal(enterStandback.mode, 'standback');
  assert.equal(enterStandback.switched, 1);
  assert.equal(enterStandback.switchCount, 2);
});

test('locked lattice standoff computes exact D = f_px * pitchIn / pitchPx and overrides immediately', () => {
  const fPx = 1200;
  const pitchIn = 16;
  const tracker = createRangeModeTracker({
    fPx,
    pitchIn,
    labelLengthIn: 3.5,
    dwellFrames: 5,
    initialMode: 'standback',
  });

  // Single locked lattice frame at 14 in -> immediately switches to 'close' (no 5-frame dwell)
  const pitchPxClose = (fPx * pitchIn) / 14;
  const r1 = tracker.update({ latticeLocked: true, pitchPx: pitchPxClose });
  assert.equal(r1.source, 'lattice');
  assert.equal(r1.latticeOverride, 1);
  assert.ok(Math.abs(r1.distanceIn - 14) < 1e-9);
  assert.equal(r1.mode, 'close');
  assert.equal(r1.switched, 1);

  // Single locked lattice frame at 34 in -> immediately switches back to 'standback'
  const pitchPxFar = (fPx * pitchIn) / 34;
  const r2 = tracker.update({ latticeLocked: true, pitchPx: pitchPxFar });
  assert.equal(r2.source, 'lattice');
  assert.equal(r2.latticeOverride, 1);
  assert.ok(Math.abs(r2.distanceIn - 34) < 1e-9);
  assert.equal(r2.mode, 'standback');
  assert.equal(r2.switched, 1);
});

test('shouldRunFlowInMode enforces standback (<35% width) and close (search radius & <10 deg/s) gates', () => {
  // Stand-back: always true below 35% of dsWidth (default 480 => 168 ds-px), even at high gyro rate
  assert.equal(shouldRunFlowInMode('standback', 0, 80), true);
  assert.equal(shouldRunFlowInMode('standback', 120, 65), true);
  assert.equal(shouldRunFlowInMode('standback', -167.5, 45), true);
  assert.equal(shouldRunFlowInMode('standback', 168, 0), false);
  assert.equal(shouldRunFlowInMode('standback', 200, 0), false);
  // Explicit 720p/4x dsWidth = 320 => 35% is 112 ds-px
  assert.equal(shouldRunFlowInMode('standback', 111, 40, { dsWidth: 320 }), true);
  assert.equal(shouldRunFlowInMode('standback', 112, 0, { dsWidth: 320 }), false);

  // Close: only when |predShiftDs| <= searchRadius (6) AND |gyroRateDps| < 10
  assert.equal(shouldRunFlowInMode('close', 0, 0), true);
  assert.equal(shouldRunFlowInMode('close', 6, 9.9), true);
  assert.equal(shouldRunFlowInMode('close', -5.5, -4.0), true);
  assert.equal(shouldRunFlowInMode('close', 6.1, 0), false);   // outside search radius
  assert.equal(shouldRunFlowInMode('close', 2.0, 10.0), false); // gyro >= 10 deg/s
  assert.equal(shouldRunFlowInMode('close', 2.0, -15.0), false);

  // Non-finite or unknown mode -> false
  assert.equal(shouldRunFlowInMode('standback', NaN, 0), false);
  assert.equal(shouldRunFlowInMode('unknown', 0, 0), false);
});

test('zero-allocation pre-allocated output struct reuse', () => {
  const tracker = createRangeModeTracker({ fPx: 1200, labelLengthIn: 3.5 });
  const input = { clusterCount: 4, medianLabelLenPx: 140 };
  const first = tracker.update(input);
  assert.equal(first, tracker.out);
  for (let i = 0; i < 1000; i++) {
    input.medianLabelLenPx = 120 + (i & 31);
    const res = tracker.update(input);
    assert.equal(res, tracker.out);
  }

  // extractClusterStatsFromRoi also reuses caller scratch
  const sortBuf = new Float32Array(24);
  const stats = { clusterCount: 0, medianLabelLenPx: 0 };
  const fakeRoi = {
    clusterCount: 3,
    dsShift: 2,
    activeShift: 2,
    clusterMajorLen: new Float32Array([248, 228, 268]),
  };
  const outStats = extractClusterStatsFromRoi(fakeRoi, sortBuf, stats);
  assert.equal(outStats, stats);
  assert.equal(outStats.clusterCount, 3);
  assert.equal(outStats.medianLabelLenPx, 200); // median of [200, 180, 220] after subtracting 48 px pad
});

console.log(`All ${passed} P10 range mode tests passed.`);
