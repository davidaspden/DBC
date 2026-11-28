/**
 * Unit tests for M8 — AR Tape Recording (`src/ar/tape.js` + `tools/replay.mjs` + `src/ar/layout.js`).
 *   node tests/ar-tape.test.js
 */

import assert from 'node:assert/strict';
import {
  AR_TAPE_MAX_BYTES_CEILING,
  createArTapeRecorder,
  extractCameraMeta,
  serializeTrackerMeta,
  serializePhotometryMeta,
  parseArFrameMeta,
  estimateArTapeSize,
} from '../src/ar/tape.js';
import { createArLayout, deserializeArLayout } from '../src/ar/layout.js';
import { TRACK_LOCKED, TRACK_COASTING, TRACK_LOST } from '../src/ar/tracker.js';
import { createPoseResult } from '../src/ar/pose.js';
import { parseTapeBytes, replayTape, describeTapeCamera } from '../tools/replay.mjs';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

function makeWallFrame(w, h, dotVal = 25) {
  const luma = new Uint8Array(w * h);
  luma.fill(215);
  const cx = w >> 1;
  const cy = h >> 1;
  for (let y = cy - 10; y <= cy + 10; y++) {
    for (let x = cx - 10; x <= cx + 10; x++) {
      const dx = x - cx;
      const dy = y - cy;
      if (dx * dx + dy * dy <= 64) luma[y * w + x] = dotVal;
    }
  }
  return luma;
}

console.log('Running M8 AR tape recording unit tests...');

await test('serializeTrackerMeta & serializePhotometryMeta match M8 schema and stay JSON-safe', () => {
  const pose = createPoseResult();
  pose.C[0] = 32.125;
  pose.C[1] = 28.5;
  pose.C[2] = -36.25;
  pose.yawDeg = 1.75;
  pose.pitchDeg = -2.25;
  pose.rollDeg = 0.5;

  const H = new Float64Array([12.5, 0.01, 320, -0.02, 12.4, 240, 1e-5, -2e-5, 1]);
  const liveStatus = {
    state: TRACK_LOCKED,
    dots: 18,
    inliers: 15,
    rmsPx: 0.43219,
    poseValid: true,
    pose,
    H,
  };

  const tr = serializeTrackerMeta(liveStatus, { row: 1, col: 2 });
  assert.equal(tr.state, 'LOCKED');
  assert.equal(tr.nDots, 18);
  assert.equal(tr.inliers, 15);
  assert.equal(tr.rmsPx, 0.4322);
  assert.equal(Array.isArray(tr.H), true);
  assert.equal(tr.H.length, 9);
  assert.equal(tr.H[6], 1e-5);
  assert.deepEqual(tr.pose, {
    x: 32.125,
    y: 28.5,
    z: -36.25,
    yaw: 1.75,
    pitch: -2.25,
    roll: 0.5,
  });
  assert.deepEqual(tr.truthCell, { row: 1, col: 2 });

  // Idempotent when called on already-serialized tracker meta
  assert.deepEqual(serializeTrackerMeta(tr), tr);

  // Invalid pose or NaN values are sanitized cleanly
  const lost = serializeTrackerMeta({
    state: TRACK_LOST,
    dots: 2,
    inliers: 0,
    rmsPx: Number.NaN,
    poseValid: false,
    pose,
    H: new Float64Array([NaN, 0, 0, 0, 0, 0, 0, 0, 1]),
  }, null);
  assert.equal(lost.state, 'LOST');
  assert.equal(lost.rmsPx, null);
  assert.equal(lost.H, null);
  assert.equal(lost.pose, null);
  assert.equal(lost.truthCell, null);

  // Photometry serializer
  const ph = serializePhotometryMeta({
    valid: true,
    enabled: true,
    whitePoint: 214.5678,
    blackPoint: 23.4567,
    shadingGx: -0.041234,
    shadingGy: 0.025678,
    noiseSigma: 2.34567,
    psfSigmaPx: 0.87654,
    psfSigmaMin: 0.81234,
    psfSigmaMax: 0.94567,
    cleanBlocks: 92,
    psfDots: 12,
  });
  assert.deepEqual(ph, {
    valid: true,
    whitePoint: 214.568,
    blackPoint: 23.457,
    shadingGx: -0.04123,
    shadingGy: 0.02568,
    noiseSigma: 2.3457,
    psfSigmaPx: 0.8765,
    psfSigmaMin: 0.8123,
    psfSigmaMax: 0.9457,
  });
  assert.equal(serializeTrackerMeta(null), null);
  assert.equal(serializePhotometryMeta(null), null);
});

await test('.dbct v1 round-trip preserves meta.ar (tracker, photometry, camera) and replays in tools/replay.mjs', async () => {
  const layout = createArLayout({
    cols: 4,
    rows: 4,
    pitchX: 16,
    pitchY: 14,
    tier: 'A',
  });
  const rec = createArTapeRecorder({
    layout,
    device: 'Galaxy-A53',
    lighting: 'warehouse',
    notes: 'M8 round-trip',
    compress: true,
  });

  const w = 160;
  const h = 120;
  const luma = makeWallFrame(w, h);
  const pose = createPoseResult();
  pose.C[0] = 32;
  pose.C[1] = 28;
  pose.C[2] = -40;
  pose.yawDeg = 3.5;
  pose.pitchDeg = -1.2;
  pose.rollDeg = 0.4;

  const trackerStatus = {
    state: TRACK_LOCKED,
    dots: 22,
    inliers: 19,
    rmsPx: 0.38,
    poseValid: true,
    pose,
    H: new Float64Array([10, 0, 80, 0, 10, 60, 0, 0, 1]),
  };
  const photometry = {
    valid: true,
    whitePoint: 215.0,
    blackPoint: 25.0,
    shadingGx: -0.02,
    shadingGy: 0.01,
    noiseSigma: 1.8,
    psfSigmaPx: 0.75,
    psfSigmaMin: 0.7,
    psfSigmaMax: 0.82,
  };

  rec.start(1000);
  const ok1 = await rec.pushFrame({
    frameId: 1,
    tFrameMs: 0,
    width: w,
    height: h,
    luma,
    camera: { exposureTime: 40, iso: 200, fps: 30, width: w, height: h, zoom: 1.2, focusDistance: 0.4 },
    tracker: trackerStatus,
    truthCell: { row: 2, col: 1 },
    photometry,
    sensorSample: { q: [0, 0, 0, 1], wPanDps: 0.5, wPitchDps: -0.2 },
  });
  const ok2 = await rec.pushFrame({
    frameId: 2,
    tFrameMs: 33.33,
    width: w,
    height: h,
    luma,
    camera: { exposureTime: 40, iso: 200, fps: 30, width: w, height: h, zoom: 1.2, focusDistance: 0.4 },
    ar: {
      tracker: { ...trackerStatus, state: TRACK_COASTING, inliers: 0 },
      truthCell: { row: 2, col: 2 },
      photometry,
    },
  });
  assert.equal(ok1, true);
  assert.equal(ok2, true);
  rec.stop(1067);

  const bytes = rec.exportBytes();
  const parsed = parseTapeBytes(bytes);

  assert.equal(parsed.header.version, 1);
  assert.equal(parsed.header.meta.mode, 'ar-raw');
  assert.equal(parsed.header.meta.composited, false);
  assert.equal(parsed.header.meta.layoutId, layout.layoutId);
  assert.equal(parsed.frames.length, 2);

  // Verify meta.ar round-trip on frame 0
  const m0 = parseArFrameMeta(parsed.frames[0].meta);
  assert.equal(m0.hasAr, true);
  assert.equal(m0.layoutId, layout.layoutId);
  assert.equal(m0.composited, false);
  assert.equal(m0.tracker.state, 'LOCKED');
  assert.equal(m0.tracker.nDots, 22);
  assert.equal(m0.tracker.inliers, 19);
  assert.equal(m0.tracker.rmsPx, 0.38);
  assert.deepEqual(m0.tracker.H, [10, 0, 80, 0, 10, 60, 0, 0, 1]);
  assert.deepEqual(m0.tracker.pose, { x: 32, y: 28, z: -40, yaw: 3.5, pitch: -1.2, roll: 0.4 });
  assert.deepEqual(m0.tracker.truthCell, { row: 2, col: 1 });
  assert.equal(m0.photometry.valid, true);
  assert.equal(m0.photometry.whitePoint, 215);
  assert.equal(m0.photometry.blackPoint, 25);
  assert.equal(m0.photometry.psfSigmaPx, 0.75);
  assert.equal(m0.camera.exposureTime, 40);
  assert.equal(m0.camera.iso, 200);
  assert.equal(m0.camera.fps, 30);

  // Frame 1 coasting
  const m1 = parseArFrameMeta(parsed.frames[1].meta);
  assert.equal(m1.tracker.state, 'COASTING');
  assert.deepEqual(m1.tracker.truthCell, { row: 2, col: 2 });

  // Replay through tools/replay.mjs without error
  const rep = replayTape(parsed, 0);
  assert.equal(rep.pass, true);
  assert.equal(rep.frameCount, 2);
  assert.equal(rep.goldenTotal, 0);

  // describeTapeCamera compatibility
  const camDesc = describeTapeCamera(parsed);
  assert.equal(camDesc.fps, 30);
  assert.equal(camDesc.exposureTimeRaw, 40);
  assert.equal(camDesc.iso, 200);
  assert.equal(camDesc.width, w);
  assert.equal(camDesc.height, h);
});

await test('Missing PP2 camera fields (exposureTime/iso/fps) and legacy non-AR frames are tolerated cleanly', async () => {
  // Missing Image Capture keys in extractCameraMeta
  const cam = extractCameraMeta({ getSettings: () => ({ width: 1280, height: 720 }) });
  assert.equal(cam.exposureTime, null);
  assert.equal(cam.iso, null);
  assert.equal(cam.fps, null);
  assert.equal(cam.width, 1280);
  assert.equal(cam.height, 720);

  // Push frame with no camera, no tracker, no photometry
  const rec = createArTapeRecorder({ layoutId: 'ar-minimal', compress: false });
  const luma = makeWallFrame(64, 48);
  rec.start();
  await rec.pushFrame({ frameId: 1, tFrameMs: 0, width: 64, height: 48, luma });
  rec.stop();

  const parsed = parseTapeBytes(rec.exportBytes());
  const meta = parseArFrameMeta(parsed.frames[0].meta);
  assert.equal(meta.hasAr, true);
  assert.equal(meta.composited, false);
  assert.equal(meta.tracker, null);
  assert.equal(meta.photometry, null);
  assert.equal(meta.camera.exposureTime, null);
  assert.equal(meta.camera.iso, null);
  assert.equal(meta.camera.fps, null);
  assert.equal(meta.camera.width, 64);
  assert.equal(meta.camera.height, 48);

  // Legacy non-AR frame meta (no `ar`, no `camera`)
  const legacy = parseArFrameMeta({ frameId: 5, tFrameMs: 166, width: 1280, height: 720 });
  assert.equal(legacy.hasAr, false);
  assert.equal(legacy.layoutId, null);
  assert.equal(legacy.composited, false);
  assert.equal(legacy.tracker, null);
  assert.equal(legacy.photometry, null);
  assert.equal(legacy.camera.width, 1280);
  assert.equal(legacy.camera.height, 720);
  assert.equal(legacy.camera.exposureTime, null);
  assert.equal(legacy.camera.iso, null);
  assert.equal(legacy.camera.fps, null);

  // Null / undefined input never throws
  const empty = parseArFrameMeta(null);
  assert.equal(empty.hasAr, false);
  assert.equal(empty.camera.fps, null);
});

await test('Raw (composited: false) default vs opt-in composited: true (recorder-wide and per-frame)', async () => {
  const w = 64;
  const h = 48;
  const luma = makeWallFrame(w, h);

  // 1. Recorder-wide composited: true
  const recGlobal = createArTapeRecorder({ layoutId: 'ar-comp-global', composited: true, compress: false });
  recGlobal.start();
  await recGlobal.pushFrame({ frameId: 1, tFrameMs: 0, width: w, height: h, luma });
  recGlobal.stop();
  const parsedGlobal = parseTapeBytes(recGlobal.exportBytes());
  assert.equal(parsedGlobal.header.meta.composited, true);
  assert.equal(parsedGlobal.header.meta.mode, 'ar-composited');
  assert.equal(parsedGlobal.frames[0].meta.ar.composited, true);
  assert.equal(recGlobal.buildSidecar().composited, true);

  // 2. Per-frame composited: true on a default raw recorder
  const recPerFrame = createArTapeRecorder({ layoutId: 'ar-comp-frame', compress: false });
  recPerFrame.start();
  await recPerFrame.pushFrame({ frameId: 1, tFrameMs: 0, width: w, height: h, luma });
  await recPerFrame.pushFrame({ frameId: 2, tFrameMs: 33, width: w, height: h, luma, composited: true });
  recPerFrame.stop();
  const parsedMixed = parseTapeBytes(recPerFrame.exportBytes());
  assert.equal(parsedMixed.header.meta.composited, true);
  assert.equal(parsedMixed.frames[0].meta.ar.composited, false);
  assert.equal(parsedMixed.frames[1].meta.ar.composited, true);
  assert.equal(recPerFrame.buildSidecar().composited, true);

  // 3. Disabled via enabled: false or respectFlag: true (arRecordRaw defaults OFF)
  const recDisabled = createArTapeRecorder({ layoutId: 'ar-off', respectFlag: true, compress: false });
  recDisabled.start();
  const accepted = await recDisabled.pushFrame({ frameId: 1, tFrameMs: 0, width: w, height: h, luma });
  assert.equal(accepted, false);
  assert.equal(recDisabled.getStats().enabled, false);
  assert.equal(recDisabled.getStats().frameCount, 0);
});

await test('.layout.json sidecar includes layout + measured overrides and round-trips via deserializeArLayout', async () => {
  const layout = createArLayout({
    cols: 4,
    rows: 4,
    pitchX: 16,
    pitchY: 14,
    tier: 'A',
    measured: {
      xs: [0, 16.05, 32.12, 48.08, 64.15],
      ys: [0, 14.02, 28.0, 42.1, 56.05],
      dots: [{ id: 'label-r0-c0', x: 5.65, y: 7.05 }],
    },
  });

  const rec = createArTapeRecorder({ layout, device: 'A53', lighting: 'dim', notes: 'sidecar test' });
  const sidecar = rec.buildSidecar({ tapeFilename: 'wall-01.dbct' });

  assert.equal(sidecar.version, 1);
  assert.equal(sidecar.kind, 'dbc-ar-tape-sidecar');
  assert.equal(sidecar.tapeFilename, 'wall-01.dbct');
  assert.equal(sidecar.layoutId, layout.layoutId);
  assert.equal(sidecar.composited, false);
  assert.ok(sidecar.layout);

  // Round-trip through JSON string + deserializeArLayout
  const jsonText = JSON.stringify(sidecar);
  const parsedSidecar = JSON.parse(jsonText);
  const restored = deserializeArLayout(parsedSidecar.layout);

  assert.equal(restored.layoutId, layout.layoutId);
  assert.deepEqual(restored.measured.xs, layout.measured.xs);
  assert.deepEqual(restored.measured.ys, layout.measured.ys);
  assert.deepEqual(restored.measured.dots, layout.measured.dots);
  assert.equal(restored.dots.length, layout.dots.length);

  const restoredDot = restored.dots.find((d) => d.id === 'label-r0-c0');
  assert.equal(restoredDot.x, 5.65);
  assert.equal(restoredDot.y, 7.05);
});

await test('Size estimate & 400 MiB ceiling check for 60 s 1080x1920 guidance', async () => {
  assert.equal(AR_TAPE_MAX_BYTES_CEILING, 400 * 1024 * 1024);

  // Full 1080x1920 at 30 fps for 60 s with typical 0.35 gzip ratio exceeds 400 MiB -> recommends crop or 720p
  const full1080 = estimateArTapeSize({ width: 1080, height: 1920, fps: 30, durationSec: 60, gzipRatio: 0.35 });
  assert.equal(full1080.frames, 1800);
  assert.equal(full1080.ceilingMb, 400);
  assert.equal(full1080.withinCeiling, false);
  assert.ok(full1080.recommendation.includes('720p'));
  assert.ok(full1080.recommendation.includes('crop'));

  // 720p at 30 fps for 60 s at 0.20 matte-wall gzip ratio fits comfortably under 400 MiB
  const hd720 = estimateArTapeSize({ width: 1280, height: 720, fps: 30, durationSec: 60, gzipRatio: 0.20 });
  assert.equal(hd720.withinCeiling, true);
  assert.ok(hd720.estimatedMb < 400);

  // 1080x1920 cropped to 60% guide band (648x1152) at everyNth=2 fits comfortably under 400 MiB
  const cropped1080 = estimateArTapeSize({ width: 648, height: 1152, fps: 30, durationSec: 60, everyNth: 2, gzipRatio: 0.35 });
  assert.equal(cropped1080.withinCeiling, true);
  assert.ok(cropped1080.estimatedMb < 400);
});

console.log(`All ${passed} M8 AR tape recording tests passed.`);
