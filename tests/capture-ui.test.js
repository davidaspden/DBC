/**
 * Unit tests for Wave 2 Streams C & U: C2 (`setZoom`), C3 (`pickBackCameras`, `setManualFocusDistance`),
 * C5 (`computeEvenCropRect`, `offsetDetectionByCrop`), and U4 (`createPauseController`).
 *   node tests/capture-ui.test.js
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { setZoom, setManualFocusDistance, pickBackCameras } from '../src/camera.js';
import {
  computeEvenCropRect,
  offsetDetectionByCrop,
  computePredictedLabelCrop,
  computeTallGuideCropRect,
  computeRoiFollowCropRect,
  createFollowCropController,
} from '../src/capture/crop.js';
import { resolveFlags } from '../src/flags.js';
import { createPauseController } from '../src/ui/pause.js';
import { selectStandbackLens } from '../src/capture/lensprobe.js';
import { createFrameToScreenMapper } from '../src/ui/frame-map.js';
import {
  createPipelineState,
  createPipelineResult,
  processFrameMulti,
  extractMultiDetections,
} from '../src/worker/scanner.worker.js';
import { parsePGM } from './harness.js';
import { encodeCode128B } from '../src/sim/label.js';
import { createSceneForPreset } from '../src/sim/presets.js';
import { renderFrame, createCpuRenderContext } from '../src/sim/cpu-render.js';
import {
  aimPose,
  projectLabelTruth,
  detectInFrame,
  scoreDisplayMapping,
  trueDisplayMap,
  OVERLAY_DISPLAYS,
  hfovForLongAxisDeg,
} from '../src/sim/overlay-truth.js';
import { percentile } from '../src/util/stats.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

console.log('Running Wave 2 Stream C & U unit tests...');

await test('C2 setZoom clamps/steps to capabilities.zoom and re-applies continuous AF', async () => {
  const calls = [];
  const track = {
    getCapabilities: () => ({ zoom: { min: 1, max: 8, step: 0.1 }, focusMode: ['manual', 'continuous'] }),
    applyConstraints: async (c) => { calls.push(c); },
  };
  const r = await setZoom(track, 2.53);
  assert.equal(r.ok, true);
  assert.equal(r.zoom, 2.5);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].advanced[0].zoom, 2.5);
  assert.equal(calls[1].advanced[0].focusMode, 'continuous');
});

await test('C3 pickBackCameras puts camera 0 (main AF+torch) before camera 2 (ultrawide on A53)', async () => {
  const ordered = pickBackCameras([
    { label: 'camera 1, facing front', deviceId: 'f1' },
    { label: 'camera 2, facing back', deviceId: 'uw' },
    { label: 'camera 0, facing back', deviceId: 'main' },
  ]);
  assert.equal(ordered.length, 2);
  assert.equal(ordered[0].deviceId, 'main');
  assert.equal(ordered[1].deviceId, 'uw');

  const calls = [];
  const track = {
    getCapabilities: () => ({ focusMode: ['manual', 'continuous'], focusDistance: { min: 0.1, max: 3.6, step: 0.01 } }),
    applyConstraints: async (c) => { calls.push(c); },
  };
  const fd = await setManualFocusDistance(track, 0.20);
  assert.equal(fd.ok, true);
  assert.equal(fd.distanceM, 0.2);
  assert.equal(calls[0].advanced[0].focusMode, 'manual');
  assert.equal(calls[1].advanced[0].focusDistance, 0.2);
});

await test('C5 computeEvenCropRect produces even/4-aligned coords for 4K portrait (2160x3840) & offsets boxes', async () => {
  const rect = computeEvenCropRect(2160, 3840, { widthFrac: 0.55, heightFrac: 0.65 });
  assert.equal(rect.x % 2, 0);
  assert.equal(rect.y % 2, 0);
  assert.equal(rect.width % 4, 0);
  assert.equal(rect.height % 2, 0);
  assert.ok(rect.x + rect.width <= 2160 && rect.y + rect.height <= 3840);

  const det = offsetDetectionByCrop({ roiX: 100, roiY: 200, roiCenterX: 150, roiCenterY: 250 }, rect.x, rect.y);
  assert.equal(det.roiX, 100 + rect.x);
  assert.equal(det.roiCenterY, 250 + rect.y);
});

await test('U4 pauseCtl pauses on manual hold and after >400ms face-down gravity', async () => {
  const states = [];
  const ctl = createPauseController({ onChange: (s) => states.push(s) });
  assert.equal(ctl.isPaused(), false);
  ctl.setManualHold(true);
  assert.equal(ctl.isPaused(), true);
  ctl.setManualHold(false);
  assert.equal(ctl.isPaused(), false);

  ctl.ingestAccel(0.1, 0.2, -9.7, 1000);
  assert.equal(ctl.isPaused(), false);
  ctl.ingestAccel(0.1, 0.2, -9.7, 1450);
  assert.equal(ctl.isPaused(), true);
  ctl.ingestAccel(0.2, 9.6, 0.4, 1600);
  assert.equal(ctl.isPaused(), false);
});

await test('C6 selectStandbackLens reports no tele on A53 (picks main camera 0) and picks tele when present', async () => {
  const a53Cams = [
    {
      label: 'camera 2, facing back',
      facing: 'environment',
      roleGuess: 'REAR-AUX?',
      capabilities: { width: { max: 4000 }, focusMode: ['manual'], torch: 'n/a', zoom: { min: 1, max: 8 } },
      zoomSweep: { logicalZoomLikely: false },
    },
    {
      label: 'camera 0, facing back',
      facing: 'environment',
      roleGuess: 'MAIN?',
      capabilities: { width: { max: 4624 }, focusMode: ['manual', 'continuous'], torch: true, zoom: { min: 1, max: 8 } },
      zoomSweep: { logicalZoomLikely: false },
    },
  ];
  const a53Res = selectStandbackLens(a53Cams);
  assert.equal(a53Res.hasTele, false);
  assert.equal(a53Res.profile, 'wall');
  assert.equal(a53Res.selectedCamera.label, 'camera 0, facing back');

  const teleCams = [
    ...a53Cams,
    {
      label: 'camera 4, facing back tele',
      facing: 'environment',
      roleGuess: 'TELE?',
      capabilities: { width: { max: 4000 }, focusMode: ['continuous'], focusDistance: { min: 0.3, max: 5 }, zoom: { min: 1, max: 10 } },
    },
  ];
  const teleRes = selectStandbackLens(teleCams);
  assert.equal(teleRes.hasTele, true);
  assert.equal(teleRes.profile, 'standback');
  assert.equal(teleRes.selectedCamera.label, 'camera 4, facing back tele');
});

await test('C7 computePredictedLabelCrop builds even-aligned 4K crop and falls back when stale or out of frame', async () => {
  const okCrop = computePredictedLabelCrop(
    { ok: true, inFrame: true, uPx: 1080, vPx: 1920, expectedLenPx: 420 },
    2160,
    3840,
    { quatAgeMs: 25 }
  );
  assert.equal(okCrop.fallback, false);
  assert.equal(okCrop.rect.x % 2, 0);
  assert.equal(okCrop.rect.y % 2, 0);
  assert.equal(okCrop.rect.width % 4, 0);
  assert.equal(okCrop.rect.height % 2, 0);

  const stale = computePredictedLabelCrop(
    { ok: true, inFrame: true, uPx: 1080, vPx: 1920, expectedLenPx: 420 },
    2160,
    3840,
    { quatAgeMs: 250 }
  );
  assert.equal(stale.fallback, true);
  assert.equal(stale.reason, 'stale-quat');
});

function renderSyntheticLadder(width, height, payload, cx, cy, modPx = 2, barWidthPx = 120) {
  const luma = new Uint8Array(width * height);
  luma.fill(235);
  const enc = encodeCode128B(payload, 10);
  const totalPx = Math.round(enc.totalModules * modPx);
  const yStart = Math.max(0, Math.round(cy - totalPx * 0.5));
  const x0 = Math.max(0, Math.round(cx - barWidthPx * 0.5));
  const x1 = Math.min(width - 1, Math.round(cx + barWidthPx * 0.5));
  for (let m = 0; m < enc.totalModules; m++) {
    const isBar = enc.modules[m] === 1;
    if (!isBar) continue;
    const py0 = yStart + Math.floor(m * modPx);
    const py1 = Math.min(height, yStart + Math.floor((m + 1) * modPx));
    for (let y = Math.max(0, py0); y < py1; y++) {
      const row = y * width;
      for (let x = x0; x <= x1; x++) luma[row + x] = 20;
    }
  }
  return luma;
}

function cropLumaRect(luma, width, rect) {
  const out = new Uint8Array(rect.width * rect.height);
  for (let y = 0; y < rect.height; y++) {
    const srcOff = (rect.y + y) * width + rect.x;
    out.set(luma.subarray(srcOff, srcOff + rect.width), y * rect.width);
  }
  return out;
}

await test('H5 cropFollowRoi flag defaults OFF and tallGuide mode produces even/4-aligned tall crop rect', () => {
  assert.equal(resolveFlags({}).cropFollowRoi, false);
  assert.equal(resolveFlags({ search: '?flags=cropFollowRoi' }).cropFollowRoi, true);

  const ctl = createFollowCropController();
  const r = ctl.nextCropRect(2160, 3840, { tallGuide: true });
  assert.equal(r.mode, 'tall-guide');
  assert.equal(r.reacquire, false);
  assert.ok(r.rect);
  assert.equal(r.rect.x % 2, 0);
  assert.equal(r.rect.y % 2, 0);
  assert.equal(r.rect.width % 4, 0);
  assert.equal(r.rect.height % 2, 0);
  assert.ok(r.rect.height > r.rect.width);
  const fGuideH = 3840 * 0.52;
  const fGuideW = fGuideH / 1.75;
  assert.ok(r.rect.width >= fGuideW * 1.45 && r.rect.height >= fGuideH * 1.45);
});

await test('H5 cropFollowRoi follows drifting off-center label outside 56%x66% box with hysteresis and periodic/loss re-acquire', () => {
  const W = 1280;
  const H = 720;
  const offCenterX = 1130; // well outside fixed C5 56% crop [282..998]
  const fixedRect = computeEvenCropRect(W, H, { widthFrac: 0.56, heightFrac: 0.66, cxFrac: 0.5, cyFrac: 0.5 });
  assert.ok(offCenterX - 60 > fixedRect.x + fixedRect.width, 'fixture label sits completely outside C5 fixed crop');

  const luma = renderSyntheticLadder(W, H, 'tsX07wz7py1', offCenterX, 360, 2, 110);
  const ctl = createFollowCropController({ reacquireEvery: 15, lossFramesBeforeFull: 3, hysteresisPx: 16 });

  // Frame 0: starts with full-frame acquire
  const step0 = ctl.nextCropRect(W, H, { tallGuide: false });
  assert.equal(step0.mode, 'full-reacquire');
  assert.equal(step0.rect, null);

  const stFull = createPipelineState(W, H);
  const resFull = createPipelineResult();
  processFrameMulti(luma, W, H, stFull, resFull, true);
  const detsFull = extractMultiDetections(stFull);
  assert.ok(detsFull.some((d) => d.payload === 'tsX07wz7py1'), 'full frame decodes off-center label');
  ctl.updateFromResult({ detected: true, hasRoi: true, detections: detsFull });

  // Frame 1: follows ROI near right edge + 25% margin
  const step1 = ctl.nextCropRect(W, H, { tallGuide: false });
  assert.equal(step1.mode, 'roi-follow');
  assert.ok(step1.rect && step1.rect.x + step1.rect.width >= offCenterX + 40);
  assert.equal(step1.rect.width % 4, 0);
  assert.equal(step1.rect.height % 2, 0);

  // Cropped decode succeeds and offsets cleanly back to full frame
  const cropImg = cropLumaRect(luma, W, step1.rect);
  const stCrop = createPipelineState(step1.rect.width, step1.rect.height);
  const resCrop = createPipelineResult();
  processFrameMulti(cropImg, step1.rect.width, step1.rect.height, stCrop, resCrop, true);
  const detsCrop = extractMultiDetections(stCrop).map((d) => offsetDetectionByCrop(d, step1.rect.x, step1.rect.y));
  const hitCrop = detsCrop.find((d) => d.payload === 'tsX07wz7py1');
  assert.ok(hitCrop, 'follow-cropped frame decodes off-center label');
  assert.ok(Math.abs(hitCrop.roiCenterX - offCenterX) < 35, `offset roiCenterX ${hitCrop.roiCenterX} near ${offCenterX}`);

  // Hysteresis holds identical rect on small (<= 8 px) shift
  ctl.updateFromResult({ detected: true, hasRoi: true, detections: [{ ...hitCrop, roiX: hitCrop.roiX + 4, x0: hitCrop.x0 + 4, x1: hitCrop.x1 + 4 }] });
  const step2 = ctl.nextCropRect(W, H, { tallGuide: false });
  assert.deepEqual(step2.rect, step1.rect);

  // Remaining cropped steps until periodic full-frame re-acquire at step 15
  for (let i = 2; i < 15; i++) {
    const s = ctl.nextCropRect(W, H, { tallGuide: false });
    assert.equal(s.mode, 'roi-follow');
  }
  const periodic = ctl.nextCropRect(W, H, { tallGuide: false });
  assert.equal(periodic.mode, 'full-reacquire');
  assert.equal(periodic.reacquire, true);
  assert.equal(periodic.rect, null);

  // On-loss re-acquire after 3 consecutive misses
  ctl.updateFromResult({ detected: true, hasRoi: true, detections: [hitCrop] });
  assert.equal(ctl.nextCropRect(W, H, { tallGuide: false }).mode, 'roi-follow');
  ctl.updateFromResult({ detected: false, hasRoi: false, detections: [] });
  ctl.updateFromResult({ detected: false, hasRoi: false, detections: [] });
  ctl.updateFromResult({ detected: false, hasRoi: false, detections: [] });
  const onLoss = ctl.nextCropRect(W, H, { tallGuide: false });
  assert.equal(onLoss.mode, 'full-reacquire');
  assert.equal(onLoss.rect, null);
});

await test('H5 cropFollowRoi passes R8 overlay truth (<= 3 CSS px) and speeds up 1080x2400 real still decode', () => {
  // 1) R8 overlay truth check with follow-crop rect + offsetDetectionByCrop + mapFrameToScreen
  const scene = createSceneForPreset('fc-8-3p5');
  const cam = { width: 1080, height: 1920, hfovDeg: hfovForLongAxisDeg(1080, 1920) };
  const pose = aimPose(
    scene.cells[5].cx + (scene.cells[5].labelOffsetXIn || 0),
    scene.cells[5].cy + (scene.cells[5].labelOffsetYIn || 0),
    8,
  );
  const truth = projectLabelTruth(pose, scene, 5, cam);
  assert.ok(truth && truth.fullyInside);
  const lumaR8 = renderFrame(
    scene,
    pose,
    { width: cam.width, height: cam.height, hfovDeg: cam.hfovDeg, frameSeed: 1, ctx: createCpuRenderContext(scene.cells.length) },
    null,
  );
  const detFullR8 = detectInFrame(lumaR8, cam.width, cam.height, { workerMask: 1 << 14, payload: truth.payload });
  assert.ok(detFullR8, 'full R8 frame decodes');

  const ctlR8 = createFollowCropController();
  ctlR8.updateFromResult({ detected: true, hasRoi: true, detections: [detFullR8] });
  const followR8 = ctlR8.nextCropRect(cam.width, cam.height, { tallGuide: false });
  assert.equal(followR8.mode, 'roi-follow');

  const detFollowR8 = detectInFrame(lumaR8, cam.width, cam.height, {
    workerMask: 1 << 14,
    payload: truth.payload,
    crop: followR8.rect,
  });
  assert.ok(detFollowR8, 'follow-cropped R8 frame decodes');

  let maxCssErr = 0;
  for (const d of OVERLAY_DISPLAYS) {
    const mScore = scoreDisplayMapping(truth, { width: cam.width, height: cam.height }, d);
    maxCssErr = Math.max(maxCssErr, mScore.mappingErrCssPx);
    const mapper = createFrameToScreenMapper({ frameW: cam.width, frameH: cam.height, cssW: d.cssW, cssH: d.cssH, fit: d.fit });
    const a = mapper.mapFrameToScreen(detFollowR8.roiCenterX, detFollowR8.roiCenterY);
    const b = trueDisplayMap(detFollowR8.roiCenterX, detFollowR8.roiCenterY, cam.width, cam.height, d.cssW, d.cssH, d.fit);
    maxCssErr = Math.max(maxCssErr, Math.hypot(a.x - b.x, a.y - b.y));
  }
  assert.ok(maxCssErr <= 3.0, `R8 max CSS px error ${maxCssErr} <= 3.0`);
  const backprojDeltaPx = Math.hypot(detFollowR8.roiCenterX - detFullR8.roiCenterX, detFollowR8.roiCenterY - detFullR8.roiCenterY);
  assert.ok(backprojDeltaPx < 12, `back-projected crop vs full center delta ${backprojDeltaPx.toFixed(2)} px`);

  // 2) Real 1080x2400 still decode speed vs pixel ratio
  const __dir = path.dirname(fileURLToPath(import.meta.url));
  const raw = zlib.gunzipSync(fs.readFileSync(path.join(__dir, 'fixtures-sim', 'tote-tsX07wz7py1-gray.pgm.gz')));
  const { width, height, luma } = parsePGM(raw);

  const stFull = createPipelineState(width, height);
  const resFull = createPipelineResult();
  for (let i = 0; i < 3; i++) processFrameMulti(luma, width, height, stFull, resFull, true);
  const fullSamples = [];
  let fullDets = [];
  for (let i = 0; i < 8; i++) {
    const t0 = performance.now();
    processFrameMulti(luma, width, height, stFull, resFull, true);
    fullSamples.push(performance.now() - t0);
    fullDets = extractMultiDetections(stFull);
  }
  assert.ok(fullDets.some((d) => d.payload === 'tsX07wz7py1'));

  const ctlStill = createFollowCropController();
  ctlStill.updateFromResult({ detected: true, hasRoi: true, detections: fullDets });
  const followStill = ctlStill.nextCropRect(width, height, { tallGuide: false });
  assert.equal(followStill.mode, 'roi-follow');
  const sr = followStill.rect;
  const croppedStill = cropLumaRect(luma, width, sr);

  const stCrop = createPipelineState(sr.width, sr.height);
  const resCrop = createPipelineResult();
  for (let i = 0; i < 3; i++) processFrameMulti(croppedStill, sr.width, sr.height, stCrop, resCrop, true);
  const cropSamples = [];
  let cropDets = [];
  for (let i = 0; i < 8; i++) {
    const t0 = performance.now();
    processFrameMulti(croppedStill, sr.width, sr.height, stCrop, resCrop, true);
    cropSamples.push(performance.now() - t0);
    cropDets = extractMultiDetections(stCrop);
  }
  const hit = cropDets.map((d) => offsetDetectionByCrop(d, sr.x, sr.y)).find((d) => d.payload === 'tsX07wz7py1');
  assert.ok(hit, 'cropped still decodes tsX07wz7py1');

  const fullP50 = percentile(fullSamples, 50);
  const cropP50 = percentile(cropSamples, 50);
  const pixelRatio = (sr.width * sr.height) / (width * height);
  assert.ok(pixelRatio < 0.5, `expected crop pixelRatio < 0.5, got ${pixelRatio.toFixed(3)}`);
  assert.ok(cropP50 < fullP50, `expected follow-crop p50 (${cropP50.toFixed(2)} ms) < full-frame p50 (${fullP50.toFixed(2)} ms)`);
  console.log(`    [H5 1080x2400 still] full=${fullP50.toFixed(2)}ms follow=${cropP50.toFixed(2)}ms (${sr.width}x${sr.height}, pixRatio=${(pixelRatio * 100).toFixed(1)}%, R8maxErr=${maxCssErr.toFixed(3)}px)`);
});

console.log(`All ${passed} Stream C & U tests passed.`);
