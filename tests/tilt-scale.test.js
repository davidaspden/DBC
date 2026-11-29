/**
 * P16 — `tiltScale` (bit 25, `FLAG_TILT_SCALE`) Unit & Bottom-Row Dip Tests.
 *
 * Runs both with and without `--expose-gc`:
 *   node tests/tilt-scale.test.js
 *   node --expose-gc tests/tilt-scale.test.js
 */

import assert from 'node:assert/strict';
import { FLAG_TILT_SCALE as FLAG_TILT_SCALE_BIT } from '../src/worker/flagbits.js';
import {
  FLAG_TILT_SCALE,
  createScanlineState,
  setScanlineTiltPitch,
  buildScanlinePlan,
  sampleScanlineLuma,
  updateDerivedModuleRangeQ8,
} from '../src/worker/scanline.js';
import {
  createPipelineState,
  createPipelineResult,
  processFrameMulti,
  extractMultiDetections,
} from '../src/worker/scanner.worker.js';
import { createSceneForPreset } from '../src/sim/presets.js';
import { sampleBottomRowPose } from '../src/sim/paths.js';
import { renderFrame, createCpuRenderContext } from '../src/sim/cpu-render.js';

const DEG2RAD = Math.PI / 180;

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

console.log('Running P16 tiltScale tests...');

test('FLAG_TILT_SCALE is re-exported from scanline.js and equals bit 25', () => {
  assert.equal(FLAG_TILT_SCALE, FLAG_TILT_SCALE_BIT);
  assert.equal(FLAG_TILT_SCALE, 1 << 25);
});

test('createScanlineState defaults and setScanlineTiltPitch clamping [90, 256]', () => {
  const s = createScanlineState();
  assert.equal(s.tiltPitchRad, 0);
  assert.equal(s.tiltCosQ8, 256);
  assert.equal(s.tiltPerspSlopeQ8, 0);

  assert.equal(setScanlineTiltPitch(s, 0), 256);
  assert.equal(s.tiltCosQ8, 256);

  assert.equal(setScanlineTiltPitch(s, -30 * DEG2RAD), 222);
  assert.equal(s.tiltCosQ8, 222);

  assert.equal(setScanlineTiltPitch(s, -45 * DEG2RAD), 181);
  assert.equal(s.tiltCosQ8, 181);

  assert.equal(setScanlineTiltPitch(s, -60 * DEG2RAD), 128);
  assert.equal(s.tiltCosQ8, 128);

  // Extreme pitch clamps to 90
  assert.equal(setScanlineTiltPitch(s, -85 * DEG2RAD, 300), 90);
  assert.equal(s.tiltCosQ8, 90);
  assert.equal(s.tiltPerspSlopeQ8, 128);

  assert.equal(setScanlineTiltPitch(s, -85 * DEG2RAD, -300), 90);
  assert.equal(s.tiltPerspSlopeQ8, -128);

  // Non-finite input resets cleanly
  assert.equal(setScanlineTiltPitch(s, NaN, NaN), 256);
  assert.equal(s.tiltPitchRad, 0);
  assert.equal(s.tiltCosQ8, 256);
  assert.equal(s.tiltPerspSlopeQ8, 0);
});

test('Horizontal barcode minor-offset compression stays inside foreshortened bar height', () => {
  const sOff = createScanlineState();
  const sOn = createScanlineState();
  const roi = {
    thetaDeg: 0,
    roiCenterX: 640,
    roiCenterY: 360,
    roiMajorLen: 320,
    roiMinorLen: 60,
  };

  sOff.flags = 0;
  setScanlineTiltPitch(sOff, -45 * DEG2RAD);
  const nOff = buildScanlinePlan(1280, 720, roi, 1, sOff, 11);

  sOn.flags = FLAG_TILT_SCALE;
  setScanlineTiltPitch(sOn, -45 * DEG2RAD);
  const nOn = buildScanlinePlan(1280, 720, roi, 1, sOn, 11);

  assert.equal(nOff, 11);
  assert.equal(nOn, 11);

  // Horizontal scan step unchanged (no horizontal foreshortening on pitch)
  assert.equal(sOn.lineStepXQ16[0], sOff.lineStepXQ16[0]);
  assert.equal(sOn.lineStepYQ16[0], sOff.lineStepYQ16[0]);

  // Minor axis (Y) spread is compressed by cos(-45°) ≈ 0.707
  let minYOff = Infinity, maxYOff = -Infinity;
  let minYOn = Infinity, maxYOn = -Infinity;
  for (let i = 0; i < 11; i++) {
    const yOff = sOff.lineStartYQ16[i] / 65536;
    const yOn = sOn.lineStartYQ16[i] / 65536;
    if (yOff < minYOff) minYOff = yOff;
    if (yOff > maxYOff) maxYOff = yOff;
    if (yOn < minYOn) minYOn = yOn;
    if (yOn > maxYOn) maxYOn = yOn;
  }
  const spanOff = maxYOff - minYOff;
  const spanOn = maxYOn - minYOn;
  const ratio = spanOn / spanOff;
  assert.ok(ratio > 0.65 && ratio < 0.76, `expected minor spread ratio ~0.707, got ${ratio.toFixed(3)}`);
});

test('Vertical barcode sub-pixel oversampling and derived module range adjust only when FLAG_TILT_SCALE is ON', () => {
  const sOff = createScanlineState();
  const sOn = createScanlineState();
  const roi = {
    thetaDeg: 90,
    roiCenterX: 960,
    roiCenterY: 540,
    roiMajorLen: 260,
    roiMinorLen: 160,
  };

  sOff.flags = 0;
  setScanlineTiltPitch(sOff, -45 * DEG2RAD);
  buildScanlinePlan(1920, 1080, roi, 1, sOff, 11);

  sOn.flags = FLAG_TILT_SCALE;
  setScanlineTiltPitch(sOn, -45 * DEG2RAD);
  buildScanlinePlan(1920, 1080, roi, 1, sOn, 11);

  assert.equal(sOff.lineStepYQ16[0], 65536);
  assert.equal(sOn.lineStepYQ16[0], 32768);
  assert.ok(sOn.lineLength[0] > sOff.lineLength[0]);

  // Derived module range in sample space reflects 2x oversampling when activeStepScaleQ8 = 128
  sOff.roiMajorLen = 260;
  sOn.roiMajorLen = 260;
  updateDerivedModuleRangeQ8(sOff.lineLength[0], sOff, 0);
  updateDerivedModuleRangeQ8(sOn.lineLength[0], sOn, 0);
  assert.ok(sOn.derivedMaxModQ8 > sOff.derivedMaxModQ8, 'expected oversampled derivedMaxModQ8 > baseline');

  // Fallback fan (no RoI, activeStepScaleQ8 = 256): tilt lowers minModQ8 floor by cos(pitch)
  sOff.roiMajorLen = 0;
  sOn.roiMajorLen = 0;
  sOn.activeStepScaleQ8 = 256;
  updateDerivedModuleRangeQ8(1000, sOff, 0);
  updateDerivedModuleRangeQ8(1000, sOn, 0);
  assert.ok(sOn.derivedMinModQ8 < sOff.derivedMinModQ8 && sOn.derivedMinModQ8 >= 160);
});

test('Optional perspective step modulation in sampleScanlineLuma is gated by FLAG_TILT_SCALE', () => {
  const W = 256;
  const H = 256;
  const luma = new Uint8Array(W * H);
  // Vertical ramp luma[y, x] = y so we can verify exact warp along Y
  for (let y = 0; y < H; y++) luma.fill(y, y * W, (y + 1) * W);

  const s = createScanlineState();
  s.lineCount = 1;
  s.lineStartXQ16[0] = 128 << 16;
  s.lineStartYQ16[0] = 16 << 16;
  s.lineStepXQ16[0] = 0;
  s.lineStepYQ16[0] = 65536;
  s.lineLength[0] = 200;

  // Flags OFF: tiltPerspSlopeQ8 has zero effect
  s.flags = 0;
  setScanlineTiltPitch(s, -45 * DEG2RAD, 64);
  sampleScanlineLuma(luma, W, s, 0);
  const midOff = s.lumaBank[100];
  assert.equal(midOff, 116);

  // Flags ON with positive slope: step starts smaller and ends larger -> midpoint lags behind linear
  s.flags = FLAG_TILT_SCALE;
  sampleScanlineLuma(luma, W, s, 0);
  const startOn = s.lumaBank[0];
  const midOn = s.lumaBank[100];
  const endOn = s.lumaBank[199];
  assert.equal(startOn, 16);
  assert.ok(midOn < midOff - 2, `expected warped midpoint ${midOn} < linear ${midOff}`);
  assert.ok(Math.abs(endOn - 215) <= 2, `expected endpoint preserved near 215, got ${endOn}`);
});

test('P1 bottom-row-dip poses (-20°, -30°, -45°, -60°): tiltScale improves or holds read rate with 0 FP and bit-identical payloads', () => {
  const W = 1920;
  const H = 1080;
  const frameBuf = new Uint8Array(W * H);
  const renderCtx = createCpuRenderContext(16);
  const state = createPipelineState(W, H);
  const res = createPipelineResult();

  const configs = [
    { presetId: 'fc-bottom-dip-3p5', distanceIn: 20, hfovDeg: 70.7, pitches: [-20, -30, -45, -60] },
    { presetId: 'fc-bottom-dip-2p5', distanceIn: 12, hfovDeg: 70.7, pitches: [-20, -30, -45, -60] },
    { presetId: 'fc-bottom-dip-2p0', distanceIn: 12, hfovDeg: 70.7, pitches: [-20, -30, -45, -60] },
    { presetId: 'fc-bottom-dip-tele-2p0', distanceIn: 30, hfovDeg: 26.0, pitches: [-20, -30, -45, -60] },
  ];

  let totalOff = 0;
  let totalOn = 0;
  let totalFpOff = 0;
  let totalFpOn = 0;
  let reads3045Off = 0;
  let reads3045On = 0;

  for (const cfg of configs) {
    const scene = createSceneForPreset(cfg.presetId);
    const validPayloads = new Set(scene.cells.map((c) => c.payload));
    const bottomCells = scene.cells.filter((c) => c.row === scene.rows - 1);

    for (const pitchDeg of cfg.pitches) {
      let rOff = 0;
      let rOn = 0;
      for (let ci = 0; ci < bottomCells.length; ci++) {
        const cell = bottomCells[ci];
        const pose = sampleBottomRowPose(pitchDeg, 0, {
          distanceIn: cfg.distanceIn,
          targetX: cell.cx,
          targetY: cell.cy,
          scene,
        });
        renderFrame(scene, pose, {
          width: W,
          height: H,
          hfovDeg: cfg.hfovDeg,
          seed: 1000 + ci * 31 + Math.abs(pitchDeg) * 7 + Math.round(scene.label.heightIn * 10),
          ctx: renderCtx,
        }, frameBuf);

        // Baseline: flags OFF, pitch 0
        state.flags = 0;
        setScanlineTiltPitch(state.scanline, 0);
        processFrameMulti(frameBuf, W, H, state, res, false);
        const detsBase = extractMultiDetections(state);

        // Flags OFF with non-zero pitch must be bit-identical to baseline
        setScanlineTiltPitch(state.scanline, pitchDeg * DEG2RAD, 32);
        processFrameMulti(frameBuf, W, H, state, res, false);
        const detsOffPitch = extractMultiDetections(state);
        assert.deepEqual(
          detsOffPitch.map((d) => d.payload),
          detsBase.map((d) => d.payload),
          'flags-off path must be completely unaffected by tiltPitchRad'
        );

        for (const d of detsBase) {
          if (!validPayloads.has(d.payload)) totalFpOff++;
        }
        if (detsBase.some((d) => d.payload === cell.payload)) rOff++;

        // tiltScale ON
        state.flags = FLAG_TILT_SCALE;
        setScanlineTiltPitch(state.scanline, pitchDeg * DEG2RAD, 0);
        processFrameMulti(frameBuf, W, H, state, res, false);
        const detsOn = extractMultiDetections(state);
        for (const d of detsOn) {
          if (!validPayloads.has(d.payload)) totalFpOn++;
        }
        const hitOn = detsOn.find((d) => d.payload === cell.payload);
        if (hitOn) {
          assert.equal(hitOn.payload, cell.payload);
          rOn++;
        }
      }

      assert.ok(
        rOn >= rOff,
        `${cfg.presetId} pitch=${pitchDeg}° regressed: off=${rOff} on=${rOn}`
      );
      totalOff += rOff;
      totalOn += rOn;
      if (pitchDeg === -30 || pitchDeg === -45) {
        reads3045Off += rOff;
        reads3045On += rOn;
      }
    }
  }

  assert.equal(totalFpOff, 0, `expected 0 FP flags-off, got ${totalFpOff}`);
  assert.equal(totalFpOn, 0, `expected 0 FP flags-on, got ${totalFpOn}`);
  assert.ok(
    reads3045On > reads3045Off,
    `expected -30°/-45° read count to improve with tiltScale (off=${reads3045Off}, on=${reads3045On})`
  );
  console.log(`    [info] bottom-row total reads: off=${totalOff} -> on=${totalOn} (-30°/-45°: ${reads3045Off} -> ${reads3045On}), FP=${totalFpOn}`);
});

test('Zero-allocation hot loop for buildScanlinePlan + sampleScanlineLuma under FLAG_TILT_SCALE', () => {
  const W = 640;
  const H = 480;
  const luma = new Uint8Array(W * H);
  for (let i = 0; i < luma.length; i++) luma[i] = (i * 17) & 255;

  const s = createScanlineState();
  s.flags = FLAG_TILT_SCALE;
  setScanlineTiltPitch(s, -45 * DEG2RAD, 24);
  const roi = {
    thetaDeg: 90,
    roiCenterX: 320,
    roiCenterY: 240,
    roiMajorLen: 200,
    roiMinorLen: 100,
  };

  // Warmup V8 TurboFan JIT on all hot functions
  for (let i = 0; i < 250; i++) {
    setScanlineTiltPitch(s, -45 * DEG2RAD, 24);
    const n = buildScanlinePlan(W, H, roi, 1, s, 11);
    for (let k = 0; k < n; k++) sampleScanlineLuma(luma, W, s, k);
    updateDerivedModuleRangeQ8(s.lineLength[0], s, 0);
  }

  if (typeof globalThis.gc === 'function') {
    globalThis.gc();
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < 300; i++) {
      setScanlineTiltPitch(s, -45 * DEG2RAD, 24);
      const n = buildScanlinePlan(W, H, roi, 1, s, 11);
      for (let k = 0; k < n; k++) sampleScanlineLuma(luma, W, s, k);
      updateDerivedModuleRangeQ8(s.lineLength[0], s, 0);
    }
    globalThis.gc();
    const after = process.memoryUsage().heapUsed;
    const bytesPerIter = (after - before) / 300;
    assert.ok(bytesPerIter < 256, `expected near-zero retained heap/iter, got ${bytesPerIter.toFixed(1)} B`);
  }
});

console.log(`All ${passed} P16 tiltScale tests passed.`);
