/**
 * Unit tests for P6 (`sweepCapture`) — Sweep Capture Profile
 * (`src/capture/exposure.js` + `src/camera.js`).
 *
 *   node tests/sweep-capture.test.js
 */

import assert from 'node:assert/strict';
import {
  A53_CC0F88_DIAG,
  createMockTrack,
  createMockMediaDevices,
  createMockVideoElement,
  installMockBrowserEnv,
} from '../src/sim/mock-track.js';
import { buildSweepCapturePlan } from '../src/capture/exposure.js';
import {
  applySweepCaptureProfile,
  startCamera,
  stopCamera,
} from '../src/camera.js';

let passed = 0;

async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

console.log('Running P6 sweepCapture unit tests...');

await test('buildSweepCapturePlan builds 30fps, <=2ms shutter (100us), ISO comp, EV hint & torch rec on A53 camera 0', async () => {
  const cam0 = createMockTrack(A53_CC0F88_DIAG, { cameraLabel: 'camera 0' });
  const caps = cam0.getCapabilities();

  // Dark scene (meanLuma < 70) -> recommendTorch: true
  const darkPlan = buildSweepCapturePlan(caps, { meanLuma: 48 });
  assert.equal(darkPlan.supported.frameRate, true);
  assert.equal(darkPlan.supported.manualExposure, true);
  assert.equal(darkPlan.supported.iso, true);
  assert.equal(darkPlan.supported.exposureCompensation, true);
  assert.equal(darkPlan.supported.torch, true);
  assert.deepEqual(darkPlan.skipped, []);

  assert.equal(darkPlan.frameRate, 30);
  assert.deepEqual(darkPlan.constraints.frameRate, { ideal: 30, min: 30 });
  assert.equal(darkPlan.exposureMode, 'manual');
  assert.equal(darkPlan.exposureTimeUnit, '100us');
  assert.equal(darkPlan.exposureTime, 19.92);
  assert.ok(darkPlan.exposureTimeMs <= 2.0 && darkPlan.exposureTimeMs > 1.9, `exposureTimeMs=${darkPlan.exposureTimeMs}`);
  assert.ok(Math.abs(darkPlan.exposureTimeSec - 0.001992) < 1e-7);
  // 75% of [50, 3200] = 2413
  assert.equal(darkPlan.iso, 2413);
  assert.equal(darkPlan.exposureCompensation, -0.5);
  assert.equal(darkPlan.recommendTorch, true);
  assert.deepEqual(darkPlan.constraints.manualMode, { advanced: [{ exposureMode: 'manual' }] });
  assert.deepEqual(darkPlan.constraints.manualExposure, { advanced: [{ exposureTime: 19.92, iso: 2413 }] });
  assert.deepEqual(darkPlan.constraints.exposureCompensation, { advanced: [{ exposureCompensation: -0.5 }] });
  assert.deepEqual(darkPlan.constraints.torch, { advanced: [{ torch: true }] });

  // Bright scene (meanLuma >= 70) -> recommendTorch: false
  const brightPlan = buildSweepCapturePlan(caps, { meanLuma: 120 });
  assert.equal(brightPlan.recommendTorch, false);
  assert.equal(brightPlan.constraints.torch, null);

  // Unknown luma (meanLuma === null) -> recommendTorch: false
  const nullLumaPlan = buildSweepCapturePlan(caps);
  assert.equal(nullLumaPlan.recommendTorch, false);
  assert.equal(nullLumaPlan.constraints.torch, null);
});

await test('buildSweepCapturePlan handles ms/s exposure units and clamps custom options', async () => {
  // Millisecond exposureTime units (max < 100 and > 1)
  const msPlan = buildSweepCapturePlan({
    frameRate: { min: 1, max: 24 },
    exposureMode: ['continuous', 'manual'],
    exposureTime: { min: 0.5, max: 33, step: 0.5 },
    iso: { min: 100, max: 1600, step: 100 },
    exposureCompensation: { min: -1, max: 1, step: 0.25 },
    torch: true,
  }, { targetFps: 30, targetExposureMs: 1.8, exposureCompEv: -0.6, meanLuma: 60, lowLumaThreshold: 65 });

  assert.equal(msPlan.frameRate, 24);
  assert.equal(msPlan.exposureTimeUnit, 'ms');
  assert.equal(msPlan.exposureTime, 1.5);
  assert.ok(msPlan.exposureTimeMs <= 1.8);
  assert.equal(msPlan.iso, 1200);
  assert.equal(msPlan.exposureCompensation, -0.5);
  assert.equal(msPlan.recommendTorch, true);

  // Second exposureTime units (max <= 1)
  const secPlan = buildSweepCapturePlan({
    exposureMode: ['manual'],
    exposureTime: { min: 0.0005, max: 0.1, step: 0.0005 },
  }, { targetExposureMs: 2.0 });
  assert.equal(secPlan.exposureTimeUnit, 's');
  assert.equal(secPlan.exposureTime, 0.002);
  assert.equal(secPlan.exposureTimeMs, 2);
});

await test('buildSweepCapturePlan skips unsupported capabilities cleanly on A53 camera 2 and minimal tracks', async () => {
  const cam2 = createMockTrack(A53_CC0F88_DIAG, { cameraLabel: 'camera 2' });
  const plan2 = buildSweepCapturePlan(cam2.getCapabilities(), { meanLuma: 30 });

  assert.equal(plan2.supported.frameRate, true);
  assert.equal(plan2.supported.manualExposure, false);
  assert.equal(plan2.supported.iso, false);
  assert.equal(plan2.supported.exposureCompensation, true);
  assert.equal(plan2.supported.torch, false);
  assert.equal(plan2.frameRate, 30);
  assert.equal(plan2.exposureTime, null);
  assert.equal(plan2.iso, null);
  assert.equal(plan2.exposureCompensation, -0.5);
  assert.equal(plan2.recommendTorch, false);
  assert.ok(plan2.skipped.includes('exposureMode'));
  assert.ok(plan2.skipped.includes('exposureTime'));
  assert.ok(plan2.skipped.includes('iso'));
  assert.ok(plan2.skipped.includes('torch'));

  // Empty / null capabilities do not throw
  const emptyPlan = buildSweepCapturePlan({}, { meanLuma: 20 });
  assert.equal(emptyPlan.frameRate, null);
  assert.equal(emptyPlan.exposureTime, null);
  assert.equal(emptyPlan.iso, null);
  assert.equal(emptyPlan.exposureCompensation, null);
  assert.equal(emptyPlan.recommendTorch, false);
  assert.equal(emptyPlan.constraints.frameRate, null);
  assert.equal(emptyPlan.constraints.manualMode, null);

  const nullPlan = buildSweepCapturePlan(null, { meanLuma: 20 });
  assert.equal(nullPlan.recommendTorch, false);
  assert.ok(nullPlan.skipped.length >= 5);
});

await test('applySweepCaptureProfile applies 30fps, two-step manual shutter, ISO, EV comp and auto-torch on A53 camera 0', async () => {
  // 1. Dark scene -> torch enabled
  const cam0Dark = createMockTrack(A53_CC0F88_DIAG, { cameraLabel: 'camera 0' });
  const resDark = await applySweepCaptureProfile(cam0Dark, { meanLuma: 42 });

  assert.equal(resDark.ok, true);
  assert.equal(resDark.partial, false);
  assert.deepEqual(resDark.failed, []);
  assert.equal(resDark.torchApplied, true);
  assert.ok(resDark.applied.includes('frameRate'));
  assert.ok(resDark.applied.includes('exposureMode'));
  assert.ok(resDark.applied.includes('exposureTime'));
  assert.ok(resDark.applied.includes('iso'));
  assert.ok(resDark.applied.includes('exposureCompensation'));
  assert.ok(resDark.applied.includes('torch'));

  const stDark = cam0Dark.getSettings();
  assert.equal(stDark.frameRate, 30);
  assert.equal(stDark.exposureMode, 'manual');
  assert.equal(stDark.exposureTime, 19.92);
  assert.ok(stDark.exposureTime * 0.1 <= 2.0);
  assert.equal(stDark.iso, 2413);
  assert.equal(stDark.exposureCompensation, -0.5);
  assert.equal(stDark.torch, true);

  // Verify two-step exposureMode -> exposureTime+iso order in history
  const hist = cam0Dark.getHistory();
  const modeIdx = hist.findIndex((h) => h.constraints.advanced && h.constraints.advanced[0].exposureMode === 'manual');
  const expIdx = hist.findIndex((h) => h.constraints.advanced && h.constraints.advanced[0].exposureTime !== undefined);
  assert.ok(modeIdx >= 0 && expIdx === modeIdx + 1, `Expected two-step exposure order, got modeIdx=${modeIdx}, expIdx=${expIdx}`);

  // 2. Bright scene -> torch stays off
  const cam0Bright = createMockTrack(A53_CC0F88_DIAG, { cameraLabel: 'camera 0' });
  const resBright = await applySweepCaptureProfile(cam0Bright, { meanLuma: 140 });
  assert.equal(resBright.ok, true);
  assert.equal(resBright.torchApplied, false);
  assert.equal(cam0Bright.getSettings().torch, false);
  assert.equal(cam0Bright.getSettings().exposureMode, 'manual');
  assert.equal(cam0Bright.getSettings().exposureTime, 19.92);
});

await test('applySweepCaptureProfile handles partial/minimal/null and rejecting tracks without throwing', async () => {
  // A53 camera 2 (aux): applies frameRate + exposureCompensation, skips manual exposure/ISO/torch
  const cam2 = createMockTrack(A53_CC0F88_DIAG, { cameraLabel: 'camera 2' });
  const res2 = await applySweepCaptureProfile(cam2, { meanLuma: 35 });
  assert.equal(res2.ok, true);
  assert.deepEqual(res2.failed, []);
  assert.equal(res2.torchApplied, false);
  assert.deepEqual(res2.applied, ['frameRate', 'exposureCompensation']);
  assert.equal(cam2.getSettings().frameRate, 30);
  assert.equal(cam2.getSettings().exposureCompensation, -0.5);

  // Minimal unsupported track (no capabilities at all)
  const minimalTrack = {
    getCapabilities: () => ({}),
    getSettings: () => ({}),
    applyConstraints: async () => { throw new Error('Should not be called when nothing supported'); },
  };
  const resMin = await applySweepCaptureProfile(minimalTrack, { meanLuma: 20 });
  assert.equal(resMin.ok, false);
  assert.deepEqual(resMin.applied, []);
  assert.deepEqual(resMin.failed, []);
  assert.ok(resMin.skipped.length >= 5);

  // Null track
  const resNull = await applySweepCaptureProfile(null);
  assert.equal(resNull.ok, false);
  assert.deepEqual(resNull.applied, []);

  // Track whose applyConstraints rejects manual exposure & EV comp -> reports failures cleanly without throwing
  const flakyTrack = {
    getCapabilities: () => ({
      frameRate: { min: 1, max: 30 },
      exposureMode: ['continuous', 'manual'],
      exposureTime: { min: 1, max: 1000, step: 1 },
      iso: { min: 100, max: 3200, step: 1 },
      exposureCompensation: { min: -2, max: 2, step: 0.1 },
      torch: true,
    }),
    getSettings: () => ({ frameRate: 30, exposureMode: 'continuous' }),
    applyConstraints: async (c) => {
      if (c.advanced && c.advanced[0].exposureMode === 'manual') {
        throw new Error('HAL manual exposure unsupported');
      }
      if (c.advanced && c.advanced[0].exposureCompensation !== undefined) {
        throw new Error('HAL EV comp rejected');
      }
    },
  };
  const resFlaky = await applySweepCaptureProfile(flakyTrack, { meanLuma: 50 });
  assert.equal(resFlaky.ok, false);
  assert.equal(resFlaky.partial, true);
  assert.ok(resFlaky.applied.includes('frameRate'));
  assert.ok(resFlaky.applied.includes('torch'));
  assert.equal(resFlaky.torchApplied, true);
  assert.equal(resFlaky.failed.length, 2);
  assert.equal(resFlaky.failed[0].constraint, 'manualExposure');
  assert.equal(resFlaky.failed[1].constraint, 'exposureCompensation');
});

await test('startCamera supports sweepCapture: true while keeping default flags-off path unchanged', async () => {
  const md = createMockMediaDevices(A53_CC0F88_DIAG);
  const env = installMockBrowserEnv(md);
  const origInfo = console.info;
  console.info = () => {};
  try {
    // 1. Default flags-off path: untouched
    const vOff = createMockVideoElement();
    const resOff = await startCamera(vOff, { width: 1280, height: 720 });
    assert.deepEqual(md.calls[0].constraints.video.frameRate, { ideal: 30, min: 15 });
    assert.equal(resOff.settings.exposureMode, 'continuous');
    assert.equal(resOff.settings.torch, false);
    assert.equal('sweepProfile' in resOff, false);
    stopCamera(resOff.stream);

    // 2. sweepCapture: true with low luma -> 30 fps, <= 2 ms shutter, ISO comp, EV comp, auto-torch on
    const vOn = createMockVideoElement();
    const resOn = await startCamera(vOn, {
      width: 1280,
      height: 720,
      sweepCapture: true,
      meanLuma: 40,
    });
    assert.deepEqual(md.calls[1].constraints.video.frameRate, { ideal: 30, min: 30 });
    assert.equal(resOn.frameRate, 30);
    assert.equal(resOn.settings.exposureMode, 'manual');
    assert.equal(resOn.settings.exposureTime, 19.92);
    assert.ok(resOn.settings.exposureTime * 0.1 <= 2.0);
    assert.equal(resOn.settings.iso, 2413);
    assert.equal(resOn.settings.exposureCompensation, -0.5);
    assert.equal(resOn.settings.torch, true);
    assert.ok(resOn.sweepProfile);
    assert.equal(resOn.sweepProfile.ok, true);
    assert.equal(resOn.sweepProfile.torchApplied, true);
    stopCamera(resOn.stream);

    // 3. sweepCapture: true with bright scene -> torch stays off
    const vBright = createMockVideoElement();
    const resBright = await startCamera(vBright, {
      width: 1280,
      height: 720,
      sweepCapture: true,
      meanLuma: 150,
    });
    assert.equal(resBright.settings.exposureMode, 'manual');
    assert.equal(resBright.settings.torch, false);
    assert.equal(resBright.sweepProfile.torchApplied, false);
    stopCamera(resBright.stream);
  } finally {
    console.info = origInfo;
    env.restore();
  }
});

console.log(`All ${passed} P6 sweepCapture tests passed.`);
