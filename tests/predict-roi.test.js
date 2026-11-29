/**
 * Unit tests for Commit 2: P11 (`predictRoi`, bit 21 `FLAG_PREDICT_ROI`)
 * in `src/worker/scanner.worker.js`.
 */
import assert from 'node:assert/strict';
import {
  createPipelineState,
  createPipelineResult,
  setPredictedRois,
  prepareWorkerFrameState,
  processFrameMulti,
  extractMultiDetections,
} from '../src/worker/scanner.worker.js';
import { FLAG_PREDICT_ROI } from '../src/worker/flagbits.js';
import { createScene } from '../src/sim/scene.js';
import { renderFrame } from '../src/sim/cpu-render.js';

let passed = 0;
function test(name, fn) {
  fn();
  console.log(`  PASS  ${name}`);
  passed++;
}

function renderSimWallFrame(width = 1280, height = 720) {
  const scene = createScene({
    fcMode: false,
    pitchXIn: 10,
    pitchYIn: 14,
    toteOrientation: 'custom',
    toteWidthIn: 10,
    toteHeightIn: 14,
  });
  // Camera aimed at row y=+7 so two adjacent vertical labels at x=-5 and x=+5 are both
  // squarely framed at >= 2.3 px/module in 1280x720.
  const pose = {
    x: 0,
    y: 7,
    z: 13.5,
    yawDeg: 0,
    pitchDeg: 0,
    rollDeg: 0,
  };
  const luma = new Uint8Array(width * height);
  renderFrame(
    scene,
    pose,
    {
      width,
      height,
      hfovDeg: 56,
      shadowStrength: 0.15,
      noiseStrength: 0.005,
      glareStrength: 0.0,
      seed: 11,
    },
    luma
  );
  return luma;
}

function collectPayloadByteMap(state) {
  const dets = extractMultiDetections(state);
  const map = new Map();
  for (let d = 0; d < dets.length; d++) {
    const pOff = d * 128;
    const pLen = state.detPayloadLens[d];
    map.set(dets[d].payload, Array.from(state.detPayloadBytes.slice(pOff, pOff + pLen)));
  }
  return { dets, map };
}

test('P11 decodes shifted predicted rects BEFORE Top-K with bit-identical payload bytes and skips overlapping Top-K', () => {
  const w = 1280;
  const h = 720;
  const luma = renderSimWallFrame(w, h);

  // Baseline flags-off run
  const baseState = createPipelineState(w, h);
  const baseRes = createPipelineResult();
  const baseCount = processFrameMulti(luma, w, h, baseState, baseRes, true);
  assert.ok(baseCount >= 2, `expected >= 2 baseline sim wall detections, got ${baseCount}`);
  const baseClustersDecoded = baseState.clustersDecoded;
  const { dets: baseDets, map: baseMap } = collectPayloadByteMap(baseState);

  // Build slightly shifted predicted rects from the baseline detections
  const predCount = Math.min(baseDets.length, 4);
  const flatRects = new Float32Array(predCount * 5);
  for (let i = 0; i < predCount; i++) {
    const d = baseDets[i];
    const padW = Math.max(d.roiW + 24, 90);
    const padH = Math.max(d.roiH + 24, 90);
    flatRects[i * 5 + 0] = d.roiCenterX + (i % 2 === 0 ? 6 : -6);
    flatRects[i * 5 + 1] = d.roiCenterY + (i % 2 === 0 ? -8 : 8);
    flatRects[i * 5 + 2] = padW;
    flatRects[i * 5 + 3] = padH;
    flatRects[i * 5 + 4] = d.thetaDeg;
  }

  // Run with FLAG_PREDICT_ROI enabled via prepareWorkerFrameState
  let predState = prepareWorkerFrameState(null, {
    width: w,
    height: h,
    flags: FLAG_PREDICT_ROI,
    predictedRois: flatRects,
    predictedRoiCount: predCount,
  });
  const predRes = createPipelineResult();
  const predDetCount = processFrameMulti(luma, w, h, predState, predRes, true);

  assert.equal(predState.predictedClustersDecoded, predCount, 'all predicted RoIs should be attempted');
  assert.ok(predState.predictedDecodedMask[0] !== 0, 'predictedDecodedMask must have decoded bits set');
  assert.ok(
    predState.predictedSkippedTopK >= 1,
    `expected >= 1 overlapping Top-K cluster skipped, got ${predState.predictedSkippedTopK}`
  );
  assert.ok(
    predState.clustersDecoded < baseClustersDecoded,
    `expected fewer Top-K clusters decoded (${predState.clustersDecoded} < ${baseClustersDecoded})`
  );

  // Verify every baseline payload is present with bit-identical bytes
  const { map: predMap } = collectPayloadByteMap(predState);
  assert.ok(predDetCount >= baseCount, `expected >= ${baseCount} detections, got ${predDetCount}`);
  for (const [payload, bytes] of baseMap.entries()) {
    assert.ok(predMap.has(payload), `missing baseline payload ${payload}`);
    assert.deepEqual(predMap.get(payload), bytes, `payload bytes mismatch for ${payload}`);
  }
});

test('P11 flags-off ignores predictedRois and stays 100% bit-identical to baseline', () => {
  const w = 1280;
  const h = 720;
  const luma = renderSimWallFrame(w, h);

  const stateA = createPipelineState(w, h);
  const resA = createPipelineResult();
  const countA = processFrameMulti(luma, w, h, stateA, resA, false);

  const stateB = createPipelineState(w, h);
  const resB = createPipelineResult();
  const dummyPred = new Float32Array([640, 360, 120, 260, 90, 320, 360, 120, 260, 90]);
  const stored = setPredictedRois(stateB, dummyPred, 2);
  assert.equal(stored, 2);
  // flags = 0 (FLAG_PREDICT_ROI OFF)
  const countB = processFrameMulti(luma, w, h, stateB, resB, false);

  assert.equal(countB, countA);
  assert.equal(stateB.predictedClustersDecoded, 0, 'flags-off must not decode predicted RoIs');
  assert.equal(stateB.predictedDecodedMask[0], 0);
  assert.equal(stateB.predictedSkippedTopK, 0);
  assert.equal(stateB.clustersDecoded, stateA.clustersDecoded);
  assert.deepEqual(
    collectPayloadByteMap(stateB).map,
    collectPayloadByteMap(stateA).map
  );
});

test('P11 missed predicted rect does not block Top-K fallback decoding', () => {
  const w = 1280;
  const h = 720;
  const luma = renderSimWallFrame(w, h);

  const state = createPipelineState(w, h);
  const res = createPipelineResult();
  state.flags = FLAG_PREDICT_ROI;

  // Point predicted rect at a tiny empty corner (guaranteed miss)
  const missRect = new Float32Array([20, 20, 24, 24, 90]);
  setPredictedRois(state, missRect, 1);

  const detCount = processFrameMulti(luma, w, h, state, res, false);
  assert.equal(state.predictedClustersDecoded, 1);
  assert.equal(state.predictedDecodedMask[0], 0, 'missed predicted rect must not set decoded bit');
  assert.equal(state.predictedSkippedTopK, 0, 'missed predicted rect must not skip any Top-K cluster');
  assert.ok(detCount >= 2, `Top-K must still decode wall labels, got ${detCount}`);
});

test('P11 zero-allocation hot loop under FLAG_PREDICT_ROI', () => {
  const w = 1280;
  const h = 720;
  const luma = renderSimWallFrame(w, h);
  const state = createPipelineState(w, h);
  const res = createPipelineResult();

  // Seed predicted rects from first decode
  processFrameMulti(luma, w, h, state, res, false);
  const dets = extractMultiDetections(state);
  const flatRects = new Float32Array(Math.min(dets.length, 4) * 5);
  const nPred = Math.min(dets.length, 4);
  for (let i = 0; i < nPred; i++) {
    flatRects[i * 5 + 0] = dets[i].roiCenterX;
    flatRects[i * 5 + 1] = dets[i].roiCenterY;
    flatRects[i * 5 + 2] = Math.max(dets[i].roiW + 24, 90);
    flatRects[i * 5 + 3] = Math.max(dets[i].roiH + 24, 90);
    flatRects[i * 5 + 4] = dets[i].thetaDeg;
  }

  state.flags = FLAG_PREDICT_ROI;
  setPredictedRois(state, flatRects, nPred);

  // Warm up JIT thoroughly before measuring heap
  for (let i = 0; i < 40; i++) {
    processFrameMulti(luma, w, h, state, res, false);
  }

  if (typeof globalThis.gc === 'function') {
    const N = 60;
    globalThis.gc();
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < N; i++) {
      processFrameMulti(luma, w, h, state, res, false);
    }
    globalThis.gc();
    const bytesPerFrame = (process.memoryUsage().heapUsed - before) / N;
    assert.ok(
      bytesPerFrame < 1536,
      `expected near-zero heap growth in P11 hot loop, got ${bytesPerFrame.toFixed(1)} B/frame`
    );
  }
});

console.log(`All ${passed} P11 predictRoi tests passed.`);
