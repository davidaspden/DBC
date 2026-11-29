/**
 * Unit tests for Commit 1:
 *  - P7 (`fastPoll` worker): `warmupPipeline` & `processFlowOnlyFrame`
 *  - P10 scalars: `result.clusterCount` & `result.medianLabelLenPx`
 *  - P16 (`tiltScale`): pitch forwarding in `prepareWorkerFrameState`
 */
import assert from 'node:assert/strict';
import {
  createPipelineState,
  createPipelineResult,
  warmupPipeline,
  processFlowOnlyFrame,
  processFrame,
  processFrameMulti,
  prepareWorkerFrameState,
} from '../src/worker/scanner.worker.js';
import { FLAG_FLOW_ON, FLAG_TILT_SCALE } from '../src/worker/flagbits.js';
import { synthesizeFixture } from './harness.js';

let passed = 0;
function test(name, fn) {
  fn();
  console.log(`  PASS  ${name}`);
  passed++;
}

function renderTexturedFrame(w, h, shiftX = 0, shiftY = 0) {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const wy = (y - shiftY) * 0.25;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const wx = (x - shiftX) * 0.25;
      const p1 = Math.sin(wx * 0.17 + Math.cos(wy * 0.11) * 1.6) * 42;
      const p2 = Math.cos(wy * 0.19 - Math.sin(wx * 0.13) * 1.4) * 38;
      const p3 = Math.sin((wx * 0.23 - wy * 0.21) + 0.5) * 28;
      let v = Math.round(128 + p1 + p2 + p3);
      if (v < 0) v = 0;
      else if (v > 255) v = 255;
      out[row + x] = v;
    }
  }
  return out;
}

test('P7 warmupPipeline warms pipeline and resets flow, detections, and result scalars', () => {
  const state = createPipelineState(1280, 720);
  const res = createPipelineResult();
  state.flags = FLAG_FLOW_ON;
  state.detCount = 3;
  res.detected = 1;
  res.clusterCount = 5;
  res.medianLabelLenPx = 210;

  warmupPipeline(state, res);

  assert.equal(state.flow.hasPrev, 0, 'warmup must reset flow.hasPrev to 0');
  assert.equal(state.detCount, 0, 'warmup must reset state.detCount to 0');
  assert.equal(state.roi.clusterCount, 0, 'warmup must reset roi.clusterCount to 0');
  assert.equal(res.detected, 0, 'warmup must reset result.detected to 0');
  assert.equal(res.clusterCount, 0, 'warmup must reset result.clusterCount to 0');
  assert.equal(res.medianLabelLenPx, 0, 'warmup must reset result.medianLabelLenPx to 0');
});

test('P7 processFlowOnlyFrame skips decode (0 detections) while computing accurate optical flow', () => {
  const w = 1280;
  const h = 720;
  const state = createPipelineState(w, h);
  const res = createPipelineResult();
  state.flags = FLAG_FLOW_ON;

  // First, verify a frame with a real decodable barcode produces 0 detections in flowOnly mode
  const bcFix = synthesizeFixture({
    name: 'p7_flow_only_bc',
    width: w,
    height: h,
    symbology: 'CODE_128',
    payload: 'tsX77889901A',
    angleDeg: 0,
    modulePx: 2.5,
    barHeightPx: 140,
    centerX: 640,
    centerY: 360,
  });

  const detFlowOnly = processFlowOnlyFrame(bcFix.luma, w, h, state, res, true);
  assert.equal(detFlowOnly, 0, 'processFlowOnlyFrame must return 0 detections');
  assert.equal(res.detected, 0);
  assert.equal(state.detCount, 0);
  assert.equal(state.clustersDecoded, 0, 'must not decode any clusters');
  assert.equal(res.tRoiMs, 0);
  assert.equal(res.tDecodeMs, 0);
  assert.equal(state.flow.hasPrev, 1, 'flow history should be seeded on frame 0');

  // Now verify optical flow accuracy across two shifted textured frames in flowOnly mode
  state.flow.hasPrev = 0;
  const f0 = renderTexturedFrame(w, h, 0, 0);
  const f1 = renderTexturedFrame(w, h, 16, -8); // +16 px X, -8 px Y in full-res
  processFlowOnlyFrame(f0, w, h, state, res, true);
  const det1 = processFlowOnlyFrame(f1, w, h, state, res, true);

  assert.equal(det1, 0);
  assert.ok(res.flowTiles >= 5, `expected >= 5 flow tiles, got ${res.flowTiles}`);
  assert.ok(res.flowConf > 0.25, `expected flowConf > 0.25, got ${res.flowConf}`);
  assert.ok(Math.abs(res.flowDx - 16) <= 1.5, `expected flowDx ~ 16, got ${res.flowDx}`);
  assert.ok(Math.abs(res.flowDy - (-8)) <= 1.5, `expected flowDy ~ -8, got ${res.flowDy}`);
  assert.ok(res.tTotalMs >= 0);

  // When FLAG_FLOW_ON is off, processFlowOnlyFrame clears flow outputs
  state.flags = 0;
  processFlowOnlyFrame(f0, w, h, state, res, true);
  assert.equal(res.flowDx, 0);
  assert.equal(res.flowDy, 0);
  assert.equal(res.flowConf, 0);
  assert.equal(res.flowTiles, 0);
});

test('P10 populates clusterCount and medianLabelLenPx zero-alloc in processFrame and processFrameMulti', () => {
  const w = 1280;
  const h = 720;
  const state = createPipelineState(w, h);
  const res = createPipelineResult();

  const fix = synthesizeFixture({
    name: 'p10_cluster_scalars',
    width: w,
    height: h,
    symbology: 'CODE_128',
    payload: 'tsX12345678B',
    angleDeg: 0,
    modulePx: 2.4,
    barHeightPx: 140,
    centerX: 640,
    centerY: 360,
  });

  const detMulti = processFrameMulti(fix.luma, w, h, state, res, true);
  assert.ok(detMulti >= 1);
  assert.equal(res.clusterCount, state.roi.clusterCount);
  assert.ok(res.clusterCount >= 1, `expected clusterCount >= 1, got ${res.clusterCount}`);

  // Independently compute expected median of roi.clusterMajorLen[0..clusterCount-1]
  const lens = Array.from(state.roi.clusterMajorLen.slice(0, state.roi.clusterCount)).sort((a, b) => a - b);
  const mid = lens.length >> 1;
  const expectedMedian = (lens.length & 1) === 1 ? lens[mid] : 0.5 * (lens[mid - 1] + lens[mid]);
  assert.ok(
    Math.abs(res.medianLabelLenPx - expectedMedian) < 1e-4,
    `medianLabelLenPx ${res.medianLabelLenPx} !== expected ${expectedMedian}`
  );
  assert.ok(res.medianLabelLenPx > 100, `expected medianLabelLenPx > 100 px, got ${res.medianLabelLenPx}`);

  // Also verify single-target processFrame populates the same scalars
  const detSingle = processFrame(fix.luma, w, h, state, res, true);
  assert.equal(detSingle, 1);
  assert.equal(res.clusterCount, state.roi.clusterCount);
  assert.ok(Math.abs(res.medianLabelLenPx - expectedMedian) < 1e-4);

  // Blank frame -> clusterCount === 0, medianLabelLenPx === 0
  const blank = new Uint8Array(w * h).fill(128);
  processFrameMulti(blank, w, h, state, res, true);
  assert.equal(res.clusterCount, 0);
  assert.equal(res.medianLabelLenPx, 0);
});

test('P16 prepareWorkerFrameState forwards pitchRad/tiltCosQ8 only when FLAG_TILT_SCALE is set', () => {
  let state = prepareWorkerFrameState(null, {
    width: 1280,
    height: 720,
    flags: 0,
    pitchRad: Math.PI / 4,
    tiltPerspSlopeQ8: 12,
  });
  assert.equal(state.scanline.tiltPitchRad, 0, 'flags-off must reset tiltPitchRad to 0');
  assert.equal(state.scanline.tiltCosQ8, 256, 'flags-off must reset tiltCosQ8 to 256');
  assert.equal(state.scanline.tiltPerspSlopeQ8, 0, 'flags-off must reset tiltPerspSlopeQ8 to 0');

  // Enable FLAG_TILT_SCALE with 60 deg pitch (cos = 0.5 -> Q8 = 128)
  const pitch60 = Math.PI / 3;
  state = prepareWorkerFrameState(state, {
    width: 1280,
    height: 720,
    flags: FLAG_TILT_SCALE,
    pitchRad: pitch60,
    tiltPerspSlopeQ8: 18,
  });
  assert.ok(Math.abs(state.scanline.tiltPitchRad - pitch60) < 1e-12);
  assert.equal(state.scanline.tiltCosQ8, 128);
  assert.equal(state.scanline.tiltPerspSlopeQ8, 18);

  // Extreme pitch (e.g. 85 deg, cos ~ 0.087 -> 22) must clamp to floor 90
  state = prepareWorkerFrameState(state, {
    width: 1280,
    height: 720,
    flags: FLAG_TILT_SCALE,
    pitchRad: (85 * Math.PI) / 180,
  });
  assert.equal(state.scanline.tiltCosQ8, 90, 'tiltCosQ8 must clamp to min 90');
  assert.equal(state.scanline.tiltPerspSlopeQ8, 0);

  // Non-finite pitchRad must reset to neutral 0 / 256
  state = prepareWorkerFrameState(state, {
    width: 1280,
    height: 720,
    flags: FLAG_TILT_SCALE,
    pitchRad: Number.NaN,
  });
  assert.equal(state.scanline.tiltPitchRad, 0);
  assert.equal(state.scanline.tiltCosQ8, 256);
});

test('Zero-allocation hot loop for processFlowOnlyFrame and P10 scalars', () => {
  const w = 1280;
  const h = 720;
  const state = createPipelineState(w, h);
  const res = createPipelineResult();
  state.flags = FLAG_FLOW_ON | FLAG_TILT_SCALE;
  const f0 = renderTexturedFrame(w, h, 0, 0);
  const f1 = renderTexturedFrame(w, h, 8, -4);

  // Warm up JIT thoroughly so TurboFan tier-up completes before measuring heap
  for (let i = 0; i < 30; i++) {
    processFlowOnlyFrame((i & 1) === 0 ? f0 : f1, w, h, state, res, false);
  }

  if (typeof globalThis.gc === 'function') {
    globalThis.gc();
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < 60; i++) {
      processFlowOnlyFrame((i & 1) === 0 ? f0 : f1, w, h, state, res, false);
    }
    const delta = process.memoryUsage().heapUsed - before;
    assert.ok(delta < 64 * 1024, `expected near-zero heap growth in processFlowOnlyFrame, got ${delta} bytes`);
  }
});

console.log(`All ${passed} fast-poll / P7+P10+P16 tests passed.`);
