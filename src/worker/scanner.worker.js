/**
 * Dedicated Web Worker Pipeline Orchestrator & Pre-Allocated TypedArray Pool (Code 128).
 *
 * Ties together Stages 1–5 with strictly zero per-frame heap allocations inside `processFrame()`
 * and `processFrameMulti()`:
 *  - Stage 1 (`roi.js`): 4x/2x downscale, 3x3 Scharr + 8x8 Structure Tensor, Top-12 RoI & theta
 *  - Stage 2 (`scanline.js`): 11 parallel oriented scanlines (or 12-line fallback fan)
 *  - Stage 3 (`scanline.js`): 1D first-derivative peak + local adaptive zero-crossing edges
 *  - Stage 4 (`consensus.js` + `decoders/code128.js`): Soft decoding & 3-tier consensus voting
 *  - Stage 5 (`decoders/code128.js`): Modulo 103 mathematical checksum gate + >= 2 agreement
 *
 * Supports both single-target fast lock (`processFrame`) and multi-barcode U-boat sweep
 * decoding (`processFrameMulti`, decoding up to 12 simultaneous Code 128 labels per frame).
 */

import {
  createRoiState,
  estimateRoi,
  selectRoiCluster,
  shouldRejectClusterEarly,
  rankRoiClusters,
  MAX_ROI_CLUSTERS,
} from './roi.js';
import {
  FLAG_VERT_FALLBACK,
  FLAG_VERTICAL_MODE,
  FLAG_FLOW_ON,
  FLAG_DECODE_ANCHOR,
  FLAG_FLOW_TENSOR_TILES,
  FLAG_PREDICT_ROI,
  FLAG_SKIP_LOCKED,
  FLAG_EARLY_REJECT,
  FLAG_ROI_RANK,
  FLAG_TILT_SCALE,
  FLAG_SHEAR_FAILOVER,
} from './flagbits.js';
import {
  createScanlineState,
  MAX_SCANLINE_LEN,
  buildScanlinePlan,
  sampleScanlineLuma,
  extractRunsFromScanline,
} from './scanline.js';
import {
  createConsensusState,
  runScanlineConsensus,
  runScanlineConsensusMulti,
  resetConsensusPartials,
  MIN_CONSENSUS_AGREEMENT,
  SYMBOLOGY_NONE,
  slotEffectiveRepairTag,
  slotLocked,
} from './consensus.js';
import { MAX_CODE128_PAYLOAD, MAX_CODE128_SYMBOLS, REPAIR_MAX_PER_FRAME, GAP_MAX_PER_FRAME, TB_MAX_PER_FRAME, TB_MAX_HARVEST_PER_FRAME, TB_MAX_SCAN_PER_FRAME } from './decoders/code128.js';
import { createFlowState, resetFlowState, computeOpticalFlow, selectTensorFlowTiles } from './flow.js';

export const MAX_DETECTIONS = MAX_ROI_CLUSTERS;
export const MAX_PREDICTED_ROIS = 16;

/**
 * Pre-allocates the complete Stage 1–5 pipeline memory pool once for `(width, height)`.
 */
export function createPipelineState(width = 1280, height = 720) {
  const roi = createRoiState(width, height);
  const scanline = createScanlineState();
  // P16 (`tiltScale`): pre-initialize tilt scalars on scanline state for monomorphic shape
  scanline.tiltPitchRad = 0;
  scanline.tiltCosQ8 = 256;
  scanline.tiltPerspSlopeQ8 = 0;
  return {
    width: width | 0,
    height: height | 0,
    flags: 0,
    predFlowDxDs: 0,
    predFlowDyDs: 0,
    hasCropOffset: 0,
    prevCropX: 0,
    prevCropY: 0,
    cropDeltaX: 0,
    cropDeltaY: 0,
    earlyRejectedClusters: 0,
    // R2 (`shearFailover`): gating for the sheared-label PCA failover (see `shearFailoverScan`)
    shearMinDiffDeg: 6,    // |thetaBar - thetaPca| band: below = bar-normal already ~along the sticker axis
    shearMaxDiffDeg: 45,   // above = merged/stacked blob artifacts, not a single sheared label
    shearMinElong: 1.5,    // sqrt(l1/l2) of the block-centre covariance
    shearMinConf: 0.85,    // structure-tensor coherence
    shearMaxTries: 4,      // failover attempts per frame (clusters arrive best-rank first)
    shearLines: 7,         // parallel scanlines per failover attempt (5 loses r2c1 at 4K on oblique-2; 3 loses all)
    shearTried: 0,
    shearHits: 0,
    // P9 (`roiRank`): decode at most this many ranked clusters per frame (deterministic; no clock reads)
    rankMaxClusters: 8,
    rankBudgetStopped: 0,
    clustersDecoded: 0,
    roi,
    scanline,
    consensus: createConsensusState(),
    flow: createFlowState(roi.dsW, roi.dsH),

    // P10: pre-allocated scratch for median Stage-1 cluster major length (zero allocations)
    clusterLenScratch: new Float32Array(MAX_ROI_CLUSTERS),

    // P11 (`predictRoi`): pre-allocated predicted RoIs: 16 x [cx, cy, w, h, thetaDeg] (degrees in [0, 180))
    predictedRois: new Float32Array(MAX_PREDICTED_ROIS * 5),
    predictedRoiCount: 0,
    predictedDecodedMask: new Uint16Array(1),
    predictedClustersDecoded: 0,
    predictedSkippedTopK: 0,

    // P13 (`skipLocked`): pre-allocated locked cell rects 16 x [x0, y0, x1, y1] + per-rect skip counters
    lockedRects: new Float32Array(MAX_PREDICTED_ROIS * 4),
    lockedSkipCounts: new Uint16Array(MAX_PREDICTED_ROIS),
    lockedRectCount: 0,
    lockedRecheckEvery: 10,
    skippedLockedClusters: 0,

    // Pre-allocated multi-barcode per-frame detection bank (zero hot-loop allocations)
    detCount: 0,
    detPayloadBytes: new Uint8Array(MAX_DETECTIONS * MAX_CODE128_PAYLOAD),
    detPayloadLens: new Uint16Array(MAX_DETECTIONS),
    detSymbolBytes: new Uint8Array(MAX_DETECTIONS * MAX_CODE128_SYMBOLS),
    detSymbolCounts: new Uint8Array(MAX_DETECTIONS),
    detRoiX: new Int32Array(MAX_DETECTIONS),
    detRoiY: new Int32Array(MAX_DETECTIONS),
    detRoiW: new Int32Array(MAX_DETECTIONS),
    detRoiH: new Int32Array(MAX_DETECTIONS),
    detCenterX: new Float32Array(MAX_DETECTIONS),
    detCenterY: new Float32Array(MAX_DETECTIONS),
    detMajorLen: new Float32Array(MAX_DETECTIONS),
    detThetaDeg: new Float32Array(MAX_DETECTIONS),
    detConfidence: new Float32Array(MAX_DETECTIONS),
    detAgreeCount: new Uint16Array(MAX_DETECTIONS),
    // R3 (`checksumRepair`): repair tag per detection (0 plain, 1 single-erasure, 2 list decode) + changed symbol positions
    detRepaired: new Uint8Array(MAX_DETECTIONS),
    detRepairPos0: new Int8Array(MAX_DETECTIONS),
    detRepairPos1: new Int8Array(MAX_DETECTIONS),
  };
}

/**
 * Allocates a single reusable ScanResult struct mutated in-place by `processFrame()`.
 */
export function createPipelineResult() {
  return {
    detected: 0,
    roiX: 0,
    roiY: 0,
    roiW: 0,
    roiH: 0,
    roiCenterX: 0,
    roiCenterY: 0,
    roiMajorLen: 0,
    roiMinorLen: 0,
    roiConfidence: 0,
    thetaDeg: 0,
    // R2 (`shearFailover`): spatial PCA axis of the selected cluster (0 unless the flag is on)
    roiPcaDeg: 0,
    roiPcaMajor: 0,
    roiPcaMinor: 0,
    roiPcaElong: 0,
    consensusCount: 0,
    // R3 (`checksumRepair`): 0 = plain read, 1 = single-erasure solve, 2 = list decode; repaired symbol indices (-1 none)
    repaired: 0,
    repairPos0: -1,
    repairPos1: -1,
    symbologyId: SYMBOLOGY_NONE,
    payloadLen: 0,
    payloadBytes: new Uint8Array(MAX_CODE128_PAYLOAD),
    symbolCount: 0,
    symbolBytes: new Uint8Array(MAX_CODE128_SYMBOLS),
    tRoiMs: 0,
    tScanMs: 0,
    tDecodeMs: 0,
    tFlowMs: 0,
    tTotalMs: 0,
    flowDx: 0,
    flowDy: 0,
    flowConf: 0,
    flowTiles: 0,
    clusterCount: 0,
    medianLabelLenPx: 0,
  };
}

/**
 * Stores a decoded cluster result into `state`'s pre-allocated multi-detection bank
 * if its payload has not already been recorded in the current frame.
 */
function storeUniqueFrameDetection(state, result) {
  const len = result.payloadLen | 0;
  if (len <= 0) return;

  const count = state.detCount | 0;
  const bank = state.detPayloadBytes;
  const lens = state.detPayloadLens;
  const pBytes = result.payloadBytes;

  // Deduplicate identical payload within the same frame
  for (let d = 0; d < count; d++) {
    if (lens[d] !== len) continue;
    const base = Math.imul(d, MAX_CODE128_PAYLOAD);
    let same = 1;
    for (let k = 0; k < len; k++) {
      if (bank[(base + k) | 0] !== pBytes[k]) {
        same = 0;
        break;
      }
    }
    if (same === 1) return;
  }

  if (count >= MAX_DETECTIONS) return;

  const pBase = Math.imul(count, MAX_CODE128_PAYLOAD);
  for (let k = 0; k < len; k++) {
    bank[(pBase + k) | 0] = pBytes[k];
  }
  lens[count] = len;

  const symCount = result.symbolCount | 0;
  const sBase = Math.imul(count, MAX_CODE128_SYMBOLS);
  for (let k = 0; k < symCount; k++) {
    state.detSymbolBytes[(sBase + k) | 0] = result.symbolBytes[k];
  }
  state.detSymbolCounts[count] = symCount;

  state.detRoiX[count] = result.roiX;
  state.detRoiY[count] = result.roiY;
  state.detRoiW[count] = result.roiW;
  state.detRoiH[count] = result.roiH;
  state.detCenterX[count] = result.roiCenterX;
  state.detCenterY[count] = result.roiCenterY;
  state.detMajorLen[count] = result.roiMajorLen;
  state.detThetaDeg[count] = result.thetaDeg;
  state.detConfidence[count] = result.roiConfidence;
  state.detAgreeCount[count] = result.consensusCount;
  state.detRepaired[count] = result.repaired | 0;
  state.detRepairPos0[count] = result.repairPos0;
  state.detRepairPos1[count] = result.repairPos1;

  state.detCount = (count + 1) | 0;
}

/**
 * P7: Pure-int32 box downscaler mirroring `roi.js` (`downsample4x` / `downsample2x`) so
 * `processFlowOnlyFrame` populates `roiState.downsampled` bit-identically without running
 * Stage 1 structure tensors or BFS clustering. Zero allocations.
 */
function downsampleLumaToRoi(luma, width, roiState) {
  const dsW = roiState.dsW | 0;
  const dsH = roiState.dsH | 0;
  const dst = roiState.downsampled;
  const w = width | 0;
  let dstIdx = 0;

  if ((roiState.dsShift | 0) === 2) {
    const w2 = (w << 1) | 0;
    const w3 = (w2 + w) | 0;
    for (let dy = 0; dy < dsH; dy++) {
      const row0 = Math.imul(dy << 2, w);
      const row1 = (row0 + w) | 0;
      const row2 = (row0 + w2) | 0;
      const row3 = (row0 + w3) | 0;
      for (let dx = 0; dx < dsW; dx++) {
        const sx = dx << 2;
        const sum =
          (luma[row0 + sx] + luma[row0 + sx + 1] + luma[row0 + sx + 2] + luma[row0 + sx + 3] +
           luma[row1 + sx] + luma[row1 + sx + 1] + luma[row1 + sx + 2] + luma[row1 + sx + 3] +
           luma[row2 + sx] + luma[row2 + sx + 1] + luma[row2 + sx + 2] + luma[row2 + sx + 3] +
           luma[row3 + sx] + luma[row3 + sx + 1] + luma[row3 + sx + 2] + luma[row3 + sx + 3]) | 0;
        dst[dstIdx++] = (sum + 8) >> 4;
      }
    }
  } else {
    for (let dy = 0; dy < dsH; dy++) {
      const row0 = Math.imul(dy << 1, w);
      const row1 = (row0 + w) | 0;
      for (let dx = 0; dx < dsW; dx++) {
        const sx = dx << 1;
        const sum = (luma[row0 + sx] + luma[row0 + sx + 1] + luma[row1 + sx] + luma[row1 + sx + 1]) | 0;
        dst[dstIdx++] = (sum + 2) >> 2;
      }
    }
  }
}

/**
 * P10: Populates `result.clusterCount` and `result.medianLabelLenPx` from `state.roi`
 * using the pre-allocated `state.clusterLenScratch` Float32Array (zero allocations).
 */
function populateClusterScalars(state, result) {
  const roi = state.roi;
  const kCount = roi.clusterCount | 0;
  result.clusterCount = kCount;
  if (kCount <= 0) {
    result.medianLabelLenPx = 0;
    return;
  }
  const buf = state.clusterLenScratch;
  const n = kCount < buf.length ? kCount : buf.length;
  const maj = roi.clusterMajorLen;
  for (let i = 0; i < n; i++) {
    buf[i] = maj[i];
  }
  // Insertion sort in-place on tiny n (<= 24)
  for (let i = 1; i < n; i++) {
    const v = buf[i];
    let j = i - 1;
    while (j >= 0 && buf[j] > v) {
      buf[j + 1] = buf[j];
      j--;
    }
    buf[j + 1] = v;
  }
  const mid = n >> 1;
  result.medianLabelLenPx = (n & 1) === 1 ? buf[mid] : 0.5 * (buf[mid - 1] + buf[mid]);
}

/**
 * P7: Runs a single warm-up pass across the pipeline to JIT-compile hot loops before
 * the first real camera frame, then cleanly resets flow history, detection bank, and result.
 */
export function warmupPipeline(state, result) {
  const w = state.width | 0;
  const h = state.height | 0;
  const nPx = Math.imul(w, h);
  const synth = new Uint8Array(nPx);
  // Paint a minimal striped block in the center so Stage 1–4 loops all execute once
  const x0 = Math.max(0, (w >> 1) - 64);
  const x1 = Math.min(w, (w >> 1) + 64);
  const y0 = Math.max(0, (h >> 1) - 32);
  const y1 = Math.min(h, (h >> 1) + 32);
  for (let y = y0; y < y1; y++) {
    const row = Math.imul(y, w);
    for (let x = x0; x < x1; x++) {
      synth[row + x] = ((x >> 2) & 1) === 0 ? 20 : 235;
    }
  }

  processFrameMulti(synth, w, h, state, result, true);

  // Cleanly reset transient state so warm-up leaves no residual flow/detection artifacts
  resetFlowState(state.flow);
  state.roi.noRoiStreak = 0;
  state.roi.clusterCount = 0;
  state.detCount = 0;
  state.earlyRejectedClusters = 0;
  state.roi.earlyRejectedClusters = 0;
  state.rankBudgetStopped = 0;
  state.clustersDecoded = 0;
  result.detected = 0;
  result.payloadLen = 0;
  result.symbolCount = 0;
  result.consensusCount = 0;
  result.symbologyId = SYMBOLOGY_NONE;
  result.roiX = 0;
  result.roiY = 0;
  result.roiW = 0;
  result.roiH = 0;
  result.roiCenterX = 0;
  result.roiCenterY = 0;
  result.roiMajorLen = 0;
  result.roiMinorLen = 0;
  result.roiConfidence = 0;
  result.thetaDeg = 0;
  result.clusterCount = 0;
  result.medianLabelLenPx = 0;
  result.flowDx = 0;
  result.flowDy = 0;
  result.flowConf = 0;
  result.flowTiles = 0;
  result.tRoiMs = 0;
  result.tScanMs = 0;
  result.tDecodeMs = 0;
  result.tFlowMs = 0;
  result.tTotalMs = 0;
}

/**
 * P7 (`fastPoll`): Lightweight flow-only frame pass — downscales luma and runs
 * `computeOpticalFlow` when `FLAG_FLOW_ON` is enabled, skipping Stage 1 tensors,
 * RoI clustering, scanline extraction, consensus, and decoding. Zero allocations.
 *
 * @returns {number} Always `0` (no detections produced).
 */
export function processFlowOnlyFrame(luma, width, height, state, result, measureStages = true) {
  const t0 = measureStages ? performance.now() : 0;
  const activeFlags = state.flags | 0;

  state.detCount = 0;
  state.clustersDecoded = 0;
  state.earlyRejectedClusters = 0;
  state.roi.earlyRejectedClusters = 0;
  state.rankBudgetStopped = 0;

  result.detected = 0;
  result.payloadLen = 0;
  result.symbolCount = 0;
  result.consensusCount = 0;
  result.symbologyId = SYMBOLOGY_NONE;
  result.clusterCount = 0;
  result.medianLabelLenPx = 0;
  result.tRoiMs = 0;
  result.tScanMs = 0;
  result.tDecodeMs = 0;

  downsampleLumaToRoi(luma, width, state.roi);

  if ((activeFlags & FLAG_FLOW_ON) !== 0) {
    const tensorTilesOn = (activeFlags & FLAG_FLOW_TENSOR_TILES) !== 0;
    const flowOk = computeOpticalFlow(
      state.roi.downsampled,
      state.roi.dsW,
      state.roi.dsH,
      state.roi.dsShift,
      state.predFlowDxDs,
      state.predFlowDyDs,
      state.flow,
      measureStages,
      tensorTilesOn
    );
    if (flowOk === 1 && (state.cropDeltaX !== 0 || state.cropDeltaY !== 0)) {
      state.flow.dxFullPx += state.cropDeltaX;
      state.flow.dyFullPx += state.cropDeltaY;
    }
    result.flowDx = state.flow.dxFullPx;
    result.flowDy = state.flow.dyFullPx;
    result.flowConf = state.flow.conf;
    result.flowTiles = state.flow.tilesAccepted;
    result.tFlowMs = state.flow.tFlowMs;
  } else {
    result.flowDx = 0;
    result.flowDy = 0;
    result.flowConf = 0;
    result.flowTiles = 0;
    result.tFlowMs = 0;
  }

  if (measureStages) {
    result.tTotalMs = performance.now() - t0;
  }
  return 0;
}

/**
 * Executes Stages 1–5 (single-barcode fast early-exit mode) with zero heap allocations.
 */
export function processFrame(luma, width, height, state, result, measureStages = false) {
  const activeFlags = state.flags | 0;
  state.consensus.c128.repairBudget = REPAIR_MAX_PER_FRAME;
  state.consensus.c128.gapBudget = GAP_MAX_PER_FRAME; // GR (`gapRepair`)
  state.consensus.c128.tbBudget = TB_MAX_PER_FRAME; // TB (`twoBanks`)
  state.consensus.c128.tbHarvestBudget = TB_MAX_HARVEST_PER_FRAME;
  state.consensus.c128.tbScanBudget = TB_MAX_SCAN_PER_FRAME;
  const roiRankOn = (activeFlags & FLAG_ROI_RANK) !== 0;
  const t0 = measureStages ? performance.now() : 0;
  state.scanline.flags = activeFlags;
  state.scanline.linesEvaluated = 0;
  state.scanline.linesRejectedEarly = 0;
  state.scanline.matchLinesEvaluated = 0;
  state.scanline.matchLinesRejected = 0;
  state.roi.flags = activeFlags;
  state.earlyRejectedClusters = 0;
  state.roi.earlyRejectedClusters = 0;
  state.rankBudgetStopped = 0;
  state.clustersDecoded = 0;
  result.clusterCount = 0;
  result.medianLabelLenPx = 0;

  const hasRoi = estimateRoi(luma, width, height, state.roi, result);
  populateClusterScalars(state, result);
  if ((activeFlags & FLAG_FLOW_ON) !== 0) {
    const tensorTilesOn = (activeFlags & FLAG_FLOW_TENSOR_TILES) !== 0;
    const flowOk = computeOpticalFlow(
      state.roi.downsampled,
      state.roi.dsW,
      state.roi.dsH,
      state.roi.dsShift,
      state.predFlowDxDs,
      state.predFlowDyDs,
      state.flow,
      measureStages,
      tensorTilesOn
    );
    if (flowOk === 1 && (state.cropDeltaX !== 0 || state.cropDeltaY !== 0)) {
      state.flow.dxFullPx += state.cropDeltaX;
      state.flow.dyFullPx += state.cropDeltaY;
    }
    if (tensorTilesOn) {
      selectTensorFlowTiles(state.roi, state.flow);
    }
    result.flowDx = state.flow.dxFullPx;
    result.flowDy = state.flow.dyFullPx;
    result.flowConf = state.flow.conf;
    result.flowTiles = state.flow.tilesAccepted;
    result.tFlowMs = state.flow.tFlowMs;
  }
  const t1 = measureStages ? performance.now() : 0;

  let decoded = 0;
  if (hasRoi === 1) {
    const kCount = state.roi.clusterCount | 0;
    const earlyRejectOn = (activeFlags & FLAG_EARLY_REJECT) !== 0;
    if (roiRankOn) {
      rankRoiClusters(state.roi);
    }
    const order = state.roi.clusterOrder;
    const rankMax = state.rankMaxClusters | 0;
    for (let i = 0; i < kCount; i++) {
      const c = roiRankOn ? order[i] : i;
      if (earlyRejectOn && shouldRejectClusterEarly(state.roi, c) === 1) {
        state.earlyRejectedClusters = (state.earlyRejectedClusters + 1) | 0;
        state.roi.earlyRejectedClusters = state.earlyRejectedClusters;
        continue;
      }
      if (roiRankOn && state.clustersDecoded >= rankMax && rankMax > 0) {
        state.rankBudgetStopped = 1;
        break;
      }
      selectRoiCluster(state.roi, c, result);
      state.clustersDecoded = (state.clustersDecoded + 1) | 0;
      decoded = runScanlineConsensus(
        luma,
        width,
        height,
        1,
        state.scanline,
        state.consensus,
        result
      );
      if (decoded === 1) break;
    }
    if (decoded === 0 && state.rankBudgetStopped === 0) {
      decoded = runScanlineConsensus(
        luma,
        width,
        height,
        0,
        state.scanline,
        state.consensus,
        result
      );
      if (decoded === 0 && kCount > 1) {
        selectRoiCluster(state.roi, 0, result);
      }
    }
  } else {
    decoded = runScanlineConsensus(
      luma,
      width,
      height,
      0,
      state.scanline,
      state.consensus,
      result
    );
  }
  if (decoded === 1) {
    state.roi.noRoiStreak = 0;
  }
  const t2 = measureStages ? performance.now() : 0;

  if (measureStages) {
    result.tRoiMs = t1 - t0;
    result.tDecodeMs = t2 - t1;
    result.tTotalMs = t2 - t0;
  }

  return decoded;
}

/**
 * Collects all slots from `state.consensus` that reached >= MIN_CONSENSUS_AGREEMENT into
 * `state.det*`, assigning each barcode its own tight individual bounding box along the scanline.
 */
function collectMultiConsensusSlots(state, result, width, height) {
  const cState = state.consensus;
  const sCount = cState.slotCount | 0;
  for (let s = 0; s < sCount; s++) {
    const votes = cState.slotVotes[s] | 0;
    if (!slotLocked(cState, s)) continue;

    const pLen = cState.slotLens[s] | 0;
    const pBase = Math.imul(s, MAX_CODE128_PAYLOAD);
    for (let k = 0; k < pLen; k++) {
      result.payloadBytes[k] = cState.slotPayloads[(pBase + k) | 0];
    }
    const symLen = cState.slotSymCounts[s] | 0;
    const sBase = Math.imul(s, MAX_CODE128_SYMBOLS);
    for (let k = 0; k < symLen; k++) {
      result.symbolBytes[k] = cState.slotSymbols[(sBase + k) | 0];
    }

    // Build tight individual bbox around this specific barcode (handles merged carton columns!)
    let x0 = Math.floor(cState.slotMinX[s]) - 12;
    let y0 = Math.floor(cState.slotMinY[s]) - 12;
    let x1 = Math.ceil(cState.slotMaxX[s]) + 12;
    let y1 = Math.ceil(cState.slotMaxY[s]) + 12;
    if (x0 < 0) x0 = 0;
    if (y0 < 0) y0 = 0;
    if (x1 > width) x1 = width;
    if (y1 > height) y1 = height;

    result.detected = 1;
    result.payloadLen = pLen;
    result.symbolCount = symLen;
    result.consensusCount = votes;
    const repTag = slotEffectiveRepairTag(cState, s);
    result.repaired = repTag;
    result.repairPos0 = repTag !== 0 ? cState.slotRepairPos0[s] : -1;
    result.repairPos1 = repTag !== 0 ? cState.slotRepairPos1[s] : -1;
    result.roiX = x0;
    result.roiY = y0;
    result.roiW = (x1 - x0) | 0;
    result.roiH = (y1 - y0) | 0;
    result.roiCenterX = (x0 + x1) * 0.5;
    result.roiCenterY = (y0 + y1) * 0.5;
    result.roiMajorLen = cState.slotSpanSum[s] / votes;
    // B8 (`decodeAnchor`): report the mean midpoint of the decoded start-stop spans as the label centre
    const midN = cState.slotMidN[s] | 0;
    if ((state.flags & FLAG_DECODE_ANCHOR) !== 0 && midN > 0) {
      result.roiCenterX = cState.slotMidSumX[s] / midN;
      result.roiCenterY = cState.slotMidSumY[s] / midN;
    }

    storeUniqueFrameDetection(state, result);
  }
}

/**
 * P11 (`predictRoi`): Copies up to `MAX_PREDICTED_ROIS` (16) predicted barcode rects
 * into `state.predictedRois` (zero allocations).
 *
 * Flat layout per rect (stride 5): `[cx, cy, w, h, thetaDeg]`, where `(cx, cy)` is the
 * predicted label center in full-res pixels, `(w, h)` is the axis-aligned rect size in
 * full-res pixels, and `thetaDeg` is the bar-scan orientation angle in degrees (`[0, 180)`).
 *
 * @returns {number} Number of predicted RoIs stored (`0..16`).
 */
export function setPredictedRois(state, flatRects, count) {
  if (!flatRects) {
    state.predictedRoiCount = 0;
    state.predictedDecodedMask[0] = 0;
    return 0;
  }
  const maxAvail = Math.floor(flatRects.length / 5) | 0;
  let n = count === undefined ? maxAvail : (count | 0);
  if (n < 0) n = 0;
  if (n > maxAvail) n = maxAvail;
  if (n > MAX_PREDICTED_ROIS) n = MAX_PREDICTED_ROIS;

  const dst = state.predictedRois;
  const total = Math.imul(n, 5);
  for (let i = 0; i < total; i++) {
    dst[i] = flatRects[i];
  }
  state.predictedRoiCount = n;
  state.predictedDecodedMask[0] = 0;
  return n;
}

/**
 * P11 (`predictRoi`): Decodes predicted RoIs FIRST using the exact same Stage 2–5
 * `runScanlineConsensusMulti` + `collectMultiConsensusSlots` path as Stage 1 Top-K.
 * Sets bit `p` in `state.predictedDecodedMask[0]` for each predicted RoI that yields
 * a validated detection. Zero hot-loop allocations.
 *
 * @returns {number} Bitmask of predicted RoI indices that decoded.
 */
function decodePredictedRois(luma, width, height, state, result) {
  const nPred = state.predictedRoiCount | 0;
  const rects = state.predictedRois;
  let mask = 0;

  for (let p = 0; p < nPred; p++) {
    const off = Math.imul(p, 5);
    const cx = rects[off];
    const cy = rects[off + 1];
    const rw = rects[off + 2];
    const rh = rects[off + 3];
    const thetaDeg = rects[off + 4];
    if (!(rw > 0 && rh > 0)) continue;

    const rad = (thetaDeg * Math.PI) / 180;
    const ac = Math.abs(Math.cos(rad));
    const as = Math.abs(Math.sin(rad));
    const majorLen = rw * ac + rh * as;
    const minorLen = rw * as + rh * ac;

    let x0 = Math.floor(cx - rw * 0.5) | 0;
    let y0 = Math.floor(cy - rh * 0.5) | 0;
    if (x0 < 0) x0 = 0;
    if (y0 < 0) y0 = 0;
    let wi = Math.round(rw) | 0;
    let hi = Math.round(rh) | 0;
    if (wi < 1) wi = 1;
    if (hi < 1) hi = 1;

    result.roiX = x0;
    result.roiY = y0;
    result.roiW = wi;
    result.roiH = hi;
    result.roiCenterX = cx;
    result.roiCenterY = cy;
    result.roiMajorLen = majorLen;
    result.roiMinorLen = minorLen;
    result.thetaDeg = thetaDeg;
    result.roiConfidence = 0.9;
    result.detected = 0;
    result.payloadLen = 0;
    result.symbolCount = 0;
    result.consensusCount = 0;

    state.predictedClustersDecoded = (state.predictedClustersDecoded + 1) | 0;
    const hits = runScanlineConsensusMulti(
      luma,
      width,
      height,
      1,
      state.scanline,
      state.consensus,
      result
    );
    if (hits > 0) {
      collectMultiConsensusSlots(state, result, width, height);
      mask |= (1 << p);
    }
  }

  state.predictedDecodedMask[0] = mask;
  return mask;
}

/**
 * P11 (`predictRoi`): Returns 1 if Stage 1 Top-K cluster `c`'s center `(cx, cy)` falls
 * inside any predicted RoI rect whose bit is set in `decodedMask`. Zero allocations.
 */
function isClusterInsideDecodedPredicted(state, c, decodedMask) {
  const cx = state.roi.clusterCenterX[c];
  const cy = state.roi.clusterCenterY[c];
  const nPred = state.predictedRoiCount | 0;
  const rects = state.predictedRois;
  for (let p = 0; p < nPred; p++) {
    if ((decodedMask & (1 << p)) === 0) continue;
    const off = Math.imul(p, 5);
    const halfW = rects[off + 2] * 0.5;
    const halfH = rects[off + 3] * 0.5;
    const pcx = rects[off];
    const pcy = rects[off + 1];
    if (cx >= pcx - halfW && cx <= pcx + halfW && cy >= pcy - halfH && cy <= pcy + halfH) {
      return 1;
    }
  }
  return 0;
}

/**
 * P13 (`skipLocked`): stores up to 16 locked cell rects `[x0, y0, x1, y1]` (full-res px) into
 * `state.lockedRects` (zero allocations) and resets the per-rect skip counters.
 * @returns {number} Number of locked rects stored.
 */
export function setLockedRects(state, flatRects, count, recheckEvery = 10) {
  let re = recheckEvery | 0;
  if (re < 1) re = 1;
  state.lockedRecheckEvery = re;
  if (!flatRects) {
    state.lockedRectCount = 0;
    return 0;
  }
  const maxAvail = Math.floor(flatRects.length / 4) | 0;
  let n = count === undefined ? maxAvail : (count | 0);
  if (n < 0) n = 0;
  if (n > maxAvail) n = maxAvail;
  if (n > MAX_PREDICTED_ROIS) n = MAX_PREDICTED_ROIS;
  const dst = state.lockedRects;
  const total = Math.imul(n, 4);
  for (let i = 0; i < total; i++) dst[i] = flatRects[i];
  // keep counters for unchanged slots; clear any slot beyond n
  for (let i = n; i < MAX_PREDICTED_ROIS; i++) state.lockedSkipCounts[i] = 0;
  state.lockedRectCount = n;
  return n;
}

/**
 * P13: returns 1 when Stage 1 cluster `c` should be skipped because its center is inside a locked
 * rect that is not yet due for its periodic re-check. Updates the rect's skip counter.
 */
function shouldSkipLockedCluster(state, c) {
  const cx = state.roi.clusterCenterX[c];
  const cy = state.roi.clusterCenterY[c];
  const n = state.lockedRectCount | 0;
  const rects = state.lockedRects;
  for (let j = 0; j < n; j++) {
    const off = Math.imul(j, 4);
    if (cx >= rects[off] && cx <= rects[off + 2] && cy >= rects[off + 1] && cy <= rects[off + 3]) {
      if (state.lockedSkipCounts[j] < state.lockedRecheckEvery - 1) {
        state.lockedSkipCounts[j] = (state.lockedSkipCounts[j] + 1) | 0;
        return 1;
      }
      state.lockedSkipCounts[j] = 0;
      return 0;
    }
  }
  return 0;
}

/**
 * Copies detection #0 from `state.det*` into `result` for backwards-compatible callers.
 */
function populatePrimaryResultFromDet0(state, result) {
  const pLen = state.detPayloadLens[0];
  for (let k = 0; k < pLen; k++) result.payloadBytes[k] = state.detPayloadBytes[k];
  const sCount = state.detSymbolCounts[0];
  for (let k = 0; k < sCount; k++) result.symbolBytes[k] = state.detSymbolBytes[k];
  result.detected = 1;
  result.payloadLen = pLen;
  result.symbolCount = sCount;
  result.roiX = state.detRoiX[0];
  result.roiY = state.detRoiY[0];
  result.roiW = state.detRoiW[0];
  result.roiH = state.detRoiH[0];
  result.roiCenterX = state.detCenterX[0];
  result.roiCenterY = state.detCenterY[0];
  result.roiMajorLen = state.detMajorLen[0];
  result.thetaDeg = state.detThetaDeg[0];
  result.roiConfidence = state.detConfidence[0];
  result.consensusCount = state.detAgreeCount[0];
  result.repaired = state.detRepaired[0];
  result.repairPos0 = state.detRepairPos0[0];
  result.repairPos1 = state.detRepairPos1[0];
}

/**
 * R2 (`shearFailover`): quick failover for sheared labels. Called ONLY for a cluster whose normal bar-normal scan
 * decoded nothing. Viewed obliquely, the sticker's long axis (spatial PCA) and the bar-normal (structure tensor)
 * diverge, so the bar-normal scanline exits the sticker before the stop pattern. Re-scans once along the PCA axis
 * with `state.shearLines` lines, averaging 3 taps along the bar tangent (+ sharpen) so bars are not smeared.
 *
 * Gates (all cheap scalar compares): shear band `shearMinDiffDeg..shearMaxDiffDeg`, elongation, coherence, and a
 * per-frame attempt cap. Restores `result` / scanline state on a miss. Zero allocations.
 *
 * @returns {number} consensus hits (0 = nothing found or not eligible)
 */
function shearFailoverScan(luma, width, height, state, result) {
  if ((state.shearTried | 0) >= (state.shearMaxTries | 0)) return 0;
  if (result.roiConfidence < state.shearMinConf || result.roiPcaElong < state.shearMinElong) return 0;
  const thetaBar = result.thetaDeg;
  const thetaPca = result.roiPcaDeg;
  let d = thetaBar - thetaPca;
  if (d < 0) d = -d;
  if (d >= 180) d -= 180;
  if (d > 90) d = 180 - d;
  if (d < state.shearMinDiffDeg || d > state.shearMaxDiffDeg) return 0;

  const sMajor = result.roiMajorLen;
  const sMinor = result.roiMinorLen;
  const sc = state.scanline;
  const rad = thetaBar * Math.PI / 180;
  sc.shearTanXQ16 = Math.round(-Math.sin(rad) * 65536) | 0;
  sc.shearTanYQ16 = Math.round(Math.cos(rad) * 65536) | 0;
  sc.shearAvg = 1;
  sc.shearLines = state.shearLines | 0;
  result.thetaDeg = thetaPca;
  result.roiMajorLen = result.roiPcaMajor;
  result.roiMinorLen = result.roiPcaMinor;
  result.detected = 0;
  result.payloadLen = 0;
  result.symbolCount = 0;
  result.consensusCount = 0;
  state.shearTried = (state.shearTried + 1) | 0;

  const hits = runScanlineConsensusMulti(luma, width, height, 1, sc, state.consensus, result);

  sc.shearAvg = 0;
  sc.shearLines = 0;
  if (hits > 0) {
    state.shearHits = (state.shearHits + 1) | 0;
    return hits;
  }
  result.thetaDeg = thetaBar;
  result.roiMajorLen = sMajor;
  result.roiMinorLen = sMinor;
  return 0;
}

/**
 * Executes Stages 1–5 in Multi-Barcode Sweep Mode: decodes ALL visible Code 128 clusters
 * AND ALL stacked/adjacent Code 128 barcodes crossed along merged columns (up to 24 per frame).
 * Zero heap allocations per frame.
 *
 * @returns {number} Number of distinct Code 128 barcodes decoded in this frame (`state.detCount`)
 */
export function processFrameMulti(luma, width, height, state, result, measureStages = false) {
  const activeFlags = state.flags | 0;
  state.consensus.c128.repairBudget = REPAIR_MAX_PER_FRAME;
  state.consensus.c128.gapBudget = GAP_MAX_PER_FRAME; // GR (`gapRepair`)
  state.consensus.c128.tbBudget = TB_MAX_PER_FRAME; // TB (`twoBanks`)
  state.consensus.c128.tbHarvestBudget = TB_MAX_HARVEST_PER_FRAME;
  state.consensus.c128.tbScanBudget = TB_MAX_SCAN_PER_FRAME;
  const roiRankOn = (activeFlags & FLAG_ROI_RANK) !== 0;
  const t0 = measureStages ? performance.now() : 0;
  state.detCount = 0;
  state.scanline.flags = activeFlags;
  state.scanline.linesEvaluated = 0;
  state.scanline.linesRejectedEarly = 0;
  state.scanline.matchLinesEvaluated = 0;
  state.scanline.matchLinesRejected = 0;
  state.roi.flags = activeFlags;
  state.earlyRejectedClusters = 0;
  state.roi.earlyRejectedClusters = 0;
  state.rankBudgetStopped = 0;
  state.clustersDecoded = 0;
  state.shearTried = 0;
  state.shearHits = 0;
  // P18 (`candidateLock`): best partial read of this frame across all clusters
  if (state.consensus.capturePartials === true) resetConsensusPartials(state.consensus);
  state.predictedDecodedMask[0] = 0;
  state.predictedClustersDecoded = 0;
  state.predictedSkippedTopK = 0;
  state.skippedLockedClusters = 0;
  result.clusterCount = 0;
  result.medianLabelLenPx = 0;

  // W10 (flagged `verticalMode`): try 11-line vertical plan BEFORE estimateRoi (skips t_roi on decode!)
  const useVertFast = (activeFlags & FLAG_VERTICAL_MODE) !== 0 && (state.scanline.mode | 0) === 1;
  if (useVertFast) {
    const savedFlags = state.scanline.flags;
    state.scanline.flags = savedFlags | FLAG_VERT_FALLBACK;
    result.detected = 0;
    result.payloadLen = 0;
    result.symbolCount = 0;
    result.consensusCount = 0;
    result.thetaDeg = 90;
    const fastHits = runScanlineConsensusMulti(
      luma,
      width,
      height,
      0,
      state.scanline,
      state.consensus,
      result
    );
    state.scanline.flags = savedFlags;
    if (fastHits > 0) {
      collectMultiConsensusSlots(state, result, width, height);
      if (state.detCount > 0) {
        const pLen = state.detPayloadLens[0];
        for (let k = 0; k < pLen; k++) result.payloadBytes[k] = state.detPayloadBytes[k];
        const sCount = state.detSymbolCounts[0];
        for (let k = 0; k < sCount; k++) result.symbolBytes[k] = state.detSymbolBytes[k];
        result.detected = 1;
        result.payloadLen = pLen;
        result.symbolCount = sCount;
        result.roiX = state.detRoiX[0];
        result.roiY = state.detRoiY[0];
        result.roiW = state.detRoiW[0];
        result.roiH = state.detRoiH[0];
        result.roiCenterX = state.detCenterX[0];
        result.roiCenterY = state.detCenterY[0];
        result.roiMajorLen = state.detMajorLen[0];
        result.thetaDeg = 90;
        result.roiConfidence = state.detConfidence[0];
        result.consensusCount = state.detAgreeCount[0];
        result.repaired = state.detRepaired[0];
        result.repairPos0 = state.detRepairPos0[0];
        result.repairPos1 = state.detRepairPos1[0];
        if (measureStages) {
          const tEnd = performance.now();
          result.tRoiMs = 0;
          result.tDecodeMs = tEnd - t0;
          result.tTotalMs = tEnd - t0;
        }
        return state.detCount;
      }
    }
  }

  const hasRoi = estimateRoi(luma, width, height, state.roi, result);
  populateClusterScalars(state, result);
  if ((activeFlags & FLAG_FLOW_ON) !== 0) {
    const tensorTilesOn = (activeFlags & FLAG_FLOW_TENSOR_TILES) !== 0;
    const flowOk = computeOpticalFlow(
      state.roi.downsampled,
      state.roi.dsW,
      state.roi.dsH,
      state.roi.dsShift,
      state.predFlowDxDs,
      state.predFlowDyDs,
      state.flow,
      measureStages,
      tensorTilesOn
    );
    if (flowOk === 1 && (state.cropDeltaX !== 0 || state.cropDeltaY !== 0)) {
      state.flow.dxFullPx += state.cropDeltaX;
      state.flow.dyFullPx += state.cropDeltaY;
    }
    if (tensorTilesOn) {
      selectTensorFlowTiles(state.roi, state.flow);
    }
    result.flowDx = state.flow.dxFullPx;
    result.flowDy = state.flow.dyFullPx;
    result.flowConf = state.flow.conf;
    result.flowTiles = state.flow.tilesAccepted;
    result.tFlowMs = state.flow.tFlowMs;
  }
  const t1 = measureStages ? performance.now() : 0;

  // P11 (`predictRoi`): decode predicted RoIs FIRST before Stage 1 Top-K clusters
  let predDecodedMask = 0;
  if ((activeFlags & FLAG_PREDICT_ROI) !== 0 && (state.predictedRoiCount | 0) > 0) {
    predDecodedMask = decodePredictedRois(luma, width, height, state, result);
  }

  if (hasRoi === 1) {
    const kCount = state.roi.clusterCount | 0;
    const earlyRejectOn = (activeFlags & FLAG_EARLY_REJECT) !== 0;
    const shearOn = (activeFlags & FLAG_SHEAR_FAILOVER) !== 0;
    const lockedSkipOn = (activeFlags & FLAG_SKIP_LOCKED) !== 0 && (state.lockedRectCount | 0) > 0;
    if (roiRankOn) {
      rankRoiClusters(state.roi);
    }
    const order = state.roi.clusterOrder;
    const rankMax = state.rankMaxClusters | 0;
    for (let i = 0; i < kCount; i++) {
      const c = roiRankOn ? order[i] : i;
      if (predDecodedMask !== 0 && isClusterInsideDecodedPredicted(state, c, predDecodedMask) === 1) {
        state.predictedSkippedTopK = (state.predictedSkippedTopK + 1) | 0;
        continue;
      }
      if (lockedSkipOn && shouldSkipLockedCluster(state, c) === 1) {
        state.skippedLockedClusters = (state.skippedLockedClusters + 1) | 0;
        continue;
      }
      if (earlyRejectOn && shouldRejectClusterEarly(state.roi, c) === 1) {
        state.earlyRejectedClusters = (state.earlyRejectedClusters + 1) | 0;
        state.roi.earlyRejectedClusters = state.earlyRejectedClusters;
        continue;
      }
      if (roiRankOn && state.clustersDecoded >= rankMax && rankMax > 0) {
        state.rankBudgetStopped = 1;
        break;
      }
      selectRoiCluster(state.roi, c, result);
      // W10: in verticalMode, reject non-vertical clusters outside 90 +/- 25 deg
      if (useVertFast && (result.thetaDeg < 65 || result.thetaDeg > 115)) {
        continue;
      }
      state.clustersDecoded = (state.clustersDecoded + 1) | 0;
      result.detected = 0;
      result.payloadLen = 0;
      result.symbolCount = 0;
      result.consensusCount = 0;

      let hits = runScanlineConsensusMulti(
        luma,
        width,
        height,
        1,
        state.scanline,
        state.consensus,
        result
      );
      if (hits === 0 && shearOn) {
        hits = shearFailoverScan(luma, width, height, state, result);
      }
      if (hits > 0) {
        collectMultiConsensusSlots(state, result, width, height);
      }
    }

    // Center-strip fallback fan ONLY if none of the predicted or Top-K RoI clusters decoded
    if (state.detCount === 0 && state.rankBudgetStopped === 0) {
      result.detected = 0;
      result.payloadLen = 0;
      result.symbolCount = 0;
      result.consensusCount = 0;
      const hits = runScanlineConsensusMulti(
        luma,
        width,
        height,
        0,
        state.scanline,
        state.consensus,
        result
      );
      if (hits > 0) {
        collectMultiConsensusSlots(state, result, width, height);
      } else if (kCount > 0) {
        selectRoiCluster(state.roi, 0, result);
      }
    } else if (state.detCount > 0) {
      populatePrimaryResultFromDet0(state, result);
    }
  } else {
    if (state.detCount === 0) {
      const hits = runScanlineConsensusMulti(
        luma,
        width,
        height,
        0,
        state.scanline,
        state.consensus,
        result
      );
      if (hits > 0) {
        collectMultiConsensusSlots(state, result, width, height);
      }
    }
    if (state.detCount > 0) {
      populatePrimaryResultFromDet0(state, result);
    }
  }

  if (state.detCount > 0) {
    state.roi.noRoiStreak = 0;
  }
  const t2 = measureStages ? performance.now() : 0;
  if (measureStages) {
    result.tRoiMs = t1 - t0;
    result.tDecodeMs = t2 - t1;
    result.tTotalMs = t2 - t0;
  }

  return state.detCount;
}

// ============================================================================
// Result String / Hex Formatters (Invoked ONLY on Validated Decode Output)
// ============================================================================

const HEX_CHARS = '0123456789ABCDEF';

function toHexByte(b) {
  return HEX_CHARS[(b >> 4) & 15] + HEX_CHARS[b & 15];
}

function bytesSliceToAscii(bytes, offset, len) {
  let out = '';
  for (let i = 0; i < len; i++) {
    out += String.fromCharCode(bytes[offset + i]);
  }
  return out;
}

function bytesSliceToHex(bytes, offset, len) {
  let out = '';
  for (let i = 0; i < len; i++) {
    if (i > 0) out += ' ';
    out += toHexByte(bytes[offset + i]);
  }
  return out;
}

function symbolsSliceToHex(syms, offset, count) {
  if (count < 3) return '';
  const start = syms[offset];
  const startLabel = start === 103 ? 'StartA' : (start === 104 ? 'StartB' : (start === 105 ? 'StartC' : 'Start?'));
  let out = `[${toHexByte(start)}:${startLabel}]`;
  for (let i = 1; i < count - 1; i++) {
    out += ` ${toHexByte(syms[offset + i])}`;
  }
  const chk = syms[offset + count - 1];
  out += ` [${toHexByte(chk)}:Mod103] [6A:Stop]`;
  return out;
}

export function extractPayloadString(result) {
  const len = result.payloadLen | 0;
  if (result.detected !== 1 || len <= 0) return '';
  return bytesSliceToAscii(result.payloadBytes, 0, len);
}

export function extractPayloadHex(result) {
  const len = result.payloadLen | 0;
  if (result.detected !== 1 || len <= 0) return '';
  return bytesSliceToHex(result.payloadBytes, 0, len);
}

export function extractSymbolsHex(result) {
  const count = result.symbolCount | 0;
  if (result.detected !== 1 || count < 3) return '';
  return symbolsSliceToHex(result.symbolBytes, 0, count);
}

/**
 * R3 (`checksumRepair`): cumulative decoder repair counters `[attempted, accepted, ambiguous, rejected, skipped]`
 * (worker message / diagnostics only, never in the decode path).
 */
export function readRepairStats(state) {
  const c = state.consensus.c128;
  return [c.repairAttempted, c.repairAccepted, c.repairAmbiguous, c.repairRejected, c.repairSkipped];
}

/**
 * GR (`gapRepair`): cumulative gap-repair counters `[attempted, accepted, ambiguous, rejected, skipped, candidates]`
 * (diagnostics / offline tools only, never in the decode path).
 */
export function readGapRepairStats(state) {
  const c = state.consensus.c128;
  return [c.gapAttempted, c.gapAccepted, c.gapAmbiguous, c.gapRejected, c.gapSkipped, c.gapCandsTotal];
}

/**
 * TB (`twoBanks`): cumulative counters `[harvested, prefixBanks, suffixBanks, attempted, accepted, ambiguous, rejected,
 * skipped, conflicts, pairsTried, deferred, deferDropped, discarded, prechecked, noAnchor, scanCapped]` (diagnostics / offline tools only, never in the decode path).
 */
export function readTwoBanksStats(state) {
  const c = state.consensus.c128;
  return [c.tbHarvested, c.tbPreBanked, c.tbSufBanked, c.tbAttempted, c.tbAccepted, c.tbAmbiguous, c.tbRejected,
    c.tbSkipped, c.tbConflicts, c.tbPairsTried, c.tbDeferred, c.tbDeferDropped, c.tbDiscarded, c.tbPrechecked, c.tbNoAnchor, c.tbScanCapped];
}

/**
 * Extracts all validated detections from `state` after `processFrameMulti()`.
 */
export function extractMultiDetections(state) {
  const count = state.detCount | 0;
  if (count === 0) return [];
  const out = new Array(count);
  for (let d = 0; d < count; d++) {
    const pOff = d * MAX_CODE128_PAYLOAD;
    const pLen = state.detPayloadLens[d];
    const sOff = d * MAX_CODE128_SYMBOLS;
    const sCount = state.detSymbolCounts[d];
    const payload = bytesSliceToAscii(state.detPayloadBytes, pOff, pLen);
    const cx = state.detCenterX[d];
    const cy = state.detCenterY[d];
    const majorLen = state.detMajorLen[d];
    const thetaDeg = state.detThetaDeg[d];
    const rad = (thetaDeg * Math.PI) / 180;
    const halfDx = Math.cos(rad) * majorLen * 0.5;
    const halfDy = Math.sin(rad) * majorLen * 0.5;
    out[d] = {
      payload,
      payloadHex: bytesSliceToHex(state.detPayloadBytes, pOff, pLen),
      symbolsHex: symbolsSliceToHex(state.detSymbolBytes, sOff, sCount),
      symbology: 'CODE_128',
      prefixOk: payload.startsWith('tsX') ? 1 : 0,
      roiX: state.detRoiX[d],
      roiY: state.detRoiY[d],
      roiW: state.detRoiW[d],
      roiH: state.detRoiH[d],
      roiCenterX: cx,
      roiCenterY: cy,
      roiMajorLen: majorLen,
      x0: cx - halfDx,
      y0: cy - halfDy,
      x1: cx + halfDx,
      y1: cy + halfDy,
      thetaDeg,
      roiConfidence: state.detConfidence[d],
      consensusCount: state.detAgreeCount[d],
      // R3 (`checksumRepair`): 0 plain, 1 single-erasure, 2 list decode, 3 gap repair (`gapRepair`), 4 two-banks stitch (`twoBanks`) (+ changed symbol indices, -1 none)
      repaired: state.detRepaired[d],
      repairPos0: state.detRepairPos0[d],
      repairPos1: state.detRepairPos1[d],
    };
  }
  return out;
}

/**
 * ZIG-36 (`tapeCompact`): this frame's Stage 1 cluster boxes as `Int32Array[x, y, w, h, ...]`
 * (full-frame px). Built only when the main thread asks (`msg.tapeRois === true`) while a compact
 * tape is recording, outside the decode path; it does not touch decode state.
 */
export function extractTapeRois(state) {
  const roi = state.roi;
  const n = roi.clusterCount | 0;
  const out = new Int32Array(n * 4);
  for (let c = 0; c < n; c++) {
    out[c * 4] = roi.clusterX[c];
    out[c * 4 + 1] = roi.clusterY[c];
    out[c * 4 + 2] = roi.clusterW[c];
    out[c * 4 + 3] = roi.clusterH[c];
  }
  return out;
}

/**
 * Builds an intermediate pipeline debug snapshot ONLY when `msg.debug === true`.
 * When multi-barcode detections exist, re-samples Detection #0's exact center scanline
 * (and collects center scanlines across all decoded detections) so Debug View never shows
 * a rejected trailing seam cluster.
 */
function buildDebugSnapshot(luma, width, height, state, result) {
  const roi = state.roi;
  const scan = state.scanline;

  const clusters = [];
  for (let c = 0; c < roi.clusterCount; c++) {
    clusters.push({
      x: roi.clusterX[c],
      y: roi.clusterY[c],
      w: roi.clusterW[c],
      h: roi.clusterH[c],
      cx: roi.clusterCenterX[c],
      cy: roi.clusterCenterY[c],
      thetaDeg: roi.clusterThetaDeg[c],
      conf: roi.clusterConfidence[c],
    });
  }

  const scanlines = [];
  let lineIdx = 0;
  let waveLen = 0;
  let waveOffset = 0;

  if (state.detCount > 0) {
    // Draw the exact center scanline across EVERY decoded detection in the frame
    for (let d = 0; d < state.detCount; d++) {
      const rad = (state.detThetaDeg[d] * Math.PI) / 180;
      const half = Math.max(36, state.detMajorLen[d] * 0.5 + 14);
      const dx = Math.cos(rad) * half;
      const dy = Math.sin(rad) * half;
      scanlines.push({
        x0: state.detCenterX[d] - dx,
        y0: state.detCenterY[d] - dy,
        x1: state.detCenterX[d] + dx,
        y1: state.detCenterY[d] + dy,
        active: d === 0,
      });
    }

    // Re-extract Detection #0's crisp center waveform + runs for Canvas 2–3
    result.roiCenterX = state.detCenterX[0];
    result.roiCenterY = state.detCenterY[0];
    result.roiMajorLen = state.detMajorLen[0];
    result.roiMinorLen = Math.min(state.detRoiW[0], state.detRoiH[0]);
    result.thetaDeg = state.detThetaDeg[0];
    const nLines = buildScanlinePlan(width, height, result, 1, scan, 7);
    if (nLines > 0) {
      lineIdx = 0;
      waveLen = sampleScanlineLuma(luma, width, scan, 0);
      waveOffset = 0;
      extractRunsFromScanline(scan.lumaBank, 0, waveLen, scan, 72, 18);
    }
  } else {
    lineIdx = Math.min(state.consensus.lastLineIdx | 0, Math.max(0, (scan.lineCount | 0) - 1));
    waveLen = scan.lineCount > 0 ? (scan.lineLength[lineIdx] | 0) : 0;
    waveOffset = Math.imul(lineIdx, MAX_SCANLINE_LEN);
    for (let i = 0; i < scan.lineCount; i++) {
      const x0 = scan.lineStartXQ16[i] / 65536;
      const y0 = scan.lineStartYQ16[i] / 65536;
      const len = scan.lineLength[i];
      const x1 = x0 + (scan.lineStepXQ16[i] / 65536) * len;
      const y1 = y0 + (scan.lineStepYQ16[i] / 65536) * len;
      scanlines.push({ x0, y0, x1, y1, active: i === lineIdx });
    }
  }

  return {
    dsW: roi.dsW,
    dsH: roi.dsH,
    dsShift: roi.dsShift,
    downsampled: new Uint8Array(roi.downsampled),
    gridW: roi.gridW,
    gridH: roi.gridH,
    blockCoherence: new Float32Array(roi.blockCoherence),
    blockScore: new Float32Array(roi.blockScore),
    blockDirCos2: new Float32Array(roi.blockDirCos2),
    blockDirSin2: new Float32Array(roi.blockDirSin2),
    blockState: new Uint8Array(roi.blockState),
    clusters,
    scanlines,
    waveLineIdx: lineIdx,
    waveLuma: waveLen > 0 ? new Uint8Array(scan.lumaBank.subarray(waveOffset, waveOffset + waveLen)) : new Uint8Array(0),
    runCount: scan.runCount,
    runWidthsQ8: scan.runCount > 0 ? new Int32Array(scan.runWidthsQ8.subarray(0, scan.runCount)) : new Int32Array(0),
    runIsBar: scan.runCount > 0 ? new Uint8Array(scan.runIsBar.subarray(0, scan.runCount)) : new Uint8Array(0),
  };
}

/**
 * P5: Prepares (or lazily rebuilds) pipeline state for an incoming worker frame message.
 * Only rebuilds state when `(width, height)` changes. On same-size crop moves (`cropX`/`cropY`
 * changed while `width`/`height` stayed equal), preserves `state.flow` history and subtracts
 * the downsampled crop-offset delta from the incoming predicted flow seed so `cropFollowRoi`
 * never resets flow or mistakes crop motion for camera motion.
 */
export function prepareWorkerFrameState(state, msg) {
  const width = msg.width | 0;
  const height = msg.height | 0;

  if (!state || state.width !== width || state.height !== height) {
    state = createPipelineState(width, height);
  }
  if (msg.flags !== undefined) {
    state.flags = msg.flags | 0;
  }
  const activeFlags = state.flags | 0;
  state.scanline.flags = activeFlags;
  state.roi.flags = activeFlags;
  state.scanline.mode = msg.vertical ? 1 : 0;
  state.scanline.blurPx = Number.isFinite(msg.blurPx) ? msg.blurPx : 0;

  // P16 (`tiltScale`): forward camera pitch and cos(pitch) in Q8 when flagged; else reset to neutral
  if ((activeFlags & FLAG_TILT_SCALE) !== 0 && Number.isFinite(msg.pitchRad)) {
    const pitch = msg.pitchRad;
    state.scanline.tiltPitchRad = pitch;
    const cosQ8 = Math.round(Math.cos(pitch) * 256) | 0;
    state.scanline.tiltCosQ8 = cosQ8 < 90 ? 90 : (cosQ8 > 256 ? 256 : cosQ8);
    state.scanline.tiltPerspSlopeQ8 = Number.isFinite(msg.tiltPerspSlopeQ8)
      ? (msg.tiltPerspSlopeQ8 | 0)
      : 0;
  } else {
    state.scanline.tiltPitchRad = 0;
    state.scanline.tiltCosQ8 = 256;
    state.scanline.tiltPerspSlopeQ8 = 0;
  }

  const cropX = msg.cropX | 0;
  const cropY = msg.cropY | 0;
  let dCropX = 0;
  let dCropY = 0;
  if (state.hasCropOffset === 1) {
    dCropX = (cropX - state.prevCropX) | 0;
    dCropY = (cropY - state.prevCropY) | 0;
  }
  state.prevCropX = cropX;
  state.prevCropY = cropY;
  state.hasCropOffset = 1;
  state.cropDeltaX = dCropX;
  state.cropDeltaY = dCropY;

  const rawPredX = Number.isFinite(msg.predFlowDxDs) ? msg.predFlowDxDs : 0;
  const rawPredY = Number.isFinite(msg.predFlowDyDs) ? msg.predFlowDyDs : 0;
  if ((activeFlags & FLAG_FLOW_ON) !== 0 && (dCropX !== 0 || dCropY !== 0)) {
    const dsShift = state.roi.dsShift | 0;
    state.predFlowDxDs = rawPredX - (dCropX >> dsShift);
    state.predFlowDyDs = rawPredY - (dCropY >> dsShift);
  } else {
    state.predFlowDxDs = rawPredX;
    state.predFlowDyDs = rawPredY;
  }

  // P11 (`predictRoi`): copy caller-supplied predicted rects into pre-allocated bank
  if (msg.predictedRois !== undefined) {
    setPredictedRois(state, msg.predictedRois, msg.predictedRoiCount);
  } else if (msg.predictedRoiCount === 0) {
    state.predictedRoiCount = 0;
    state.predictedDecodedMask[0] = 0;
  }
  if (msg.lockedRects !== undefined) {
    setLockedRects(state, msg.lockedRects, msg.lockedRectCount, msg.lockedRecheckEvery);
  } else if (msg.lockedRectCount === 0) {
    state.lockedRectCount = 0;
  }

  // P13 (`skipLocked`): copy caller-supplied locked cell rects into pre-allocated bank
  if (msg.lockedRects !== undefined) {
    setLockedRects(state, msg.lockedRects, msg.lockedRectCount, msg.lockedRecheckEvery === undefined ? 10 : msg.lockedRecheckEvery);
  } else if (msg.lockedRectCount === 0) {
    state.lockedRectCount = 0;
  }

  return state;
}

// ============================================================================
// Web Worker Message Handler (Browser Worker Context Only)
// ============================================================================

if (
  typeof self !== 'undefined' &&
  typeof self.postMessage === 'function' &&
  typeof window === 'undefined'
) {
  let workerState = null;
  const workerResult = createPipelineResult();

  self.onmessage = (event) => {
    const msg = event.data;
    if (!msg) return;

    if (msg.type === 'init') {
      const w = (msg.width | 0) || 1280;
      const h = (msg.height | 0) || 720;
      workerState = createPipelineState(w, h);
      workerState.flags = msg.flags | 0;
      workerState.scanline.flags = workerState.flags;
      workerState.roi.flags = workerState.flags;
      self.postMessage({ type: 'ready', width: w, height: h, flags: workerState.flags });
      return;
    }

    if (msg.type === 'warmup') {
      const w = (msg.width | 0) || (workerState ? workerState.width : 1280);
      const h = (msg.height | 0) || (workerState ? workerState.height : 720);
      if (!workerState || workerState.width !== w || workerState.height !== h) {
        workerState = createPipelineState(w, h);
      }
      if (msg.flags !== undefined) {
        workerState.flags = msg.flags | 0;
        workerState.scanline.flags = workerState.flags;
        workerState.roi.flags = workerState.flags;
      }
      warmupPipeline(workerState, workerResult);
      self.postMessage({ type: 'warmed', width: workerState.width, height: workerState.height });
      return;
    }

    if (msg.type === 'frame') {
      const width = msg.width | 0;
      const height = msg.height | 0;
      const buffer = msg.buffer;

      workerState = prepareWorkerFrameState(workerState, msg);

      workerResult.detected = 0;
      workerResult.consensusCount = 0;
      workerResult.repaired = 0;
      workerResult.repairPos0 = -1;
      workerResult.repairPos1 = -1;
      workerResult.symbologyId = SYMBOLOGY_NONE;
      workerResult.payloadLen = 0;
      workerResult.symbolCount = 0;
      workerResult.tRoiMs = 0;
      workerResult.tDecodeMs = 0;
      workerResult.tFlowMs = 0;
      workerResult.tTotalMs = 0;
      workerResult.flowDx = 0;
      workerResult.flowDy = 0;
      workerResult.flowConf = 0;
      workerResult.flowTiles = 0;
      workerResult.clusterCount = 0;
      workerResult.medianLabelLenPx = 0;

      const luma = new Uint8Array(buffer, msg.byteOffset | 0, Math.imul(width, height));

      if (msg.flowOnly === true) {
        processFlowOnlyFrame(luma, width, height, workerState, workerResult, true);
        self.postMessage(
          {
            type: 'result',
            frameId: msg.frameId | 0,
            tFrameMs: msg.tFrameMs || 0,
            cropX: msg.cropX | 0,
            cropY: msg.cropY | 0,
            frameW: width,
            frameH: height,
            flags: workerState.flags | 0,
            tCaptureMs: msg.tCaptureMs || 0,
            flowOnly: true,
            detected: 0,
            detectionCount: 0,
            detections: null,
            payload: null,
            payloadHex: null,
            symbolsHex: null,
            symbology: null,
            clusterCount: 0,
            medianLabelLenPx: 0,
            tRoiMs: 0,
            tDecodeMs: 0,
            tFlowMs: workerResult.tFlowMs,
            tTotalMs: workerResult.tTotalMs,
            flowDx: workerResult.flowDx,
            flowDy: workerResult.flowDy,
            flowConf: workerResult.flowConf,
            flowTiles: workerResult.flowTiles,
            debug: null,
            buffer,
          },
          [buffer]
        );
        return;
      }

      const useMulti = msg.multi !== false;
      const detCount = useMulti
        ? processFrameMulti(luma, width, height, workerState, workerResult, true)
        : processFrame(luma, width, height, workerState, workerResult, true);

      const decoded = detCount > 0 ? 1 : 0;
      const detections = useMulti ? extractMultiDetections(workerState) : null;
      const payload = decoded === 1 ? extractPayloadString(workerResult) : null;
      const payloadHex = decoded === 1 ? extractPayloadHex(workerResult) : null;
      const symbolsHex = decoded === 1 ? extractSymbolsHex(workerResult) : null;
      const debug = msg.debug ? buildDebugSnapshot(luma, width, height, workerState, workerResult) : null;
      // ZIG-36 (`tapeCompact`): Stage 1 cluster boxes for compact tape crops, only while a compact tape records
      const tapeRois = msg.tapeRois === true ? extractTapeRois(workerState) : null;

      self.postMessage(
        {
          type: 'result',
          frameId: msg.frameId | 0,
          tFrameMs: msg.tFrameMs || 0,
          cropX: msg.cropX | 0,
          cropY: msg.cropY | 0,
          frameW: width,
          frameH: height,
          flags: workerState.flags | 0,
          tCaptureMs: msg.tCaptureMs || 0,
          detected: decoded,
          detectionCount: detCount,
          detections,
          payload,
          payloadHex,
          symbolsHex,
          symbology: decoded === 1 ? 'CODE_128' : null,
          roiX: workerResult.roiX,
          roiY: workerResult.roiY,
          roiW: workerResult.roiW,
          roiH: workerResult.roiH,
          roiCenterX: workerResult.roiCenterX,
          roiCenterY: workerResult.roiCenterY,
          roiMajorLen: workerResult.roiMajorLen,
          roiMinorLen: workerResult.roiMinorLen,
          roiConfidence: workerResult.roiConfidence,
          thetaDeg: workerResult.thetaDeg,
          consensusCount: workerResult.consensusCount,
          repaired: workerResult.repaired,
          repairPos0: workerResult.repairPos0,
          repairPos1: workerResult.repairPos1,
          // R3 (`checksumRepair`): cumulative decoder counters since worker start [attempted, accepted, ambiguous, rejected, skipped]
          repairStats: readRepairStats(workerState),
          clusterCount: workerResult.clusterCount,
          medianLabelLenPx: workerResult.medianLabelLenPx,
          tRoiMs: workerResult.tRoiMs,
          tDecodeMs: workerResult.tDecodeMs,
          tFlowMs: workerResult.tFlowMs,
          tTotalMs: workerResult.tTotalMs,
          flowDx: workerResult.flowDx,
          flowDy: workerResult.flowDy,
          flowConf: workerResult.flowConf,
          flowTiles: workerResult.flowTiles,
          debug,
          tapeRois,
          buffer,
        },
        [buffer]
      );
    }
  };
}
