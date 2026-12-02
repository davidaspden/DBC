/**
 * Stage 1: Fast RoI & Angle Estimation (Target: 2–4 ms, Hard Gate: < 5 ms, Angle Error <= ±3°).
 *
 * Pipeline:
 *  1. Adaptive integer box downsample:
 *       - 4x4 box (1280x720 -> 320x180) for HD frames (max dim >= 960), suppressing aliased
 *         1-module waves while preserving unaliased 2–4 module energy at true bar angle.
 *       - 2x2 box (640x480 -> 320x240) for lower-res VGA feeds so narrow 1.7 px bars survive.
 *  2. Fused 3x3 Scharr gradient (Gx, Gy) + 8x8 block 2D Structure Tensor accumulation
 *     (Jxx, Jyy, Jxy) + bipolarity & active-edge counting in pure 32-bit integer arithmetic.
 *  3. Orientation-consistent 8-connected component clustering (zero-allocation BFS) retaining
 *     the Top-K (K=4) highest-coherence candidate clusters so printed text paragraphs or
 *     packaging crimp ridges never mask a real barcode.
 *  4. Coherence-weighted Structure Tensor angle extraction (theta in [0, 180) deg) and
 *     full-resolution RoI bounding box + oriented extent projection.
 *
 * Zero-Allocation Guarantee:
 *  All TypedArrays and Top-K cluster tables are allocated once in `createRoiState()`.
 *  `estimateRoi()` performs strictly zero heap allocations per frame.
 */

const BLOCK_SHIFT = 3; // 8x8 downsampled blocks
const BLOCK_SIZE = 1 << BLOCK_SHIFT;
const RAD_TO_DEG = 180 / Math.PI;
const DEG_TO_RAD = Math.PI / 180;

import {
  FLAG_ROI_SMALL_CODES,
  FLAG_ROI_MULTISCALE,
  FLAG_EARLY_REJECT,
  FLAG_ROI_RANK,
  FLAG_SHEAR_FAILOVER,
} from './flagbits.js';

export const MAX_ROI_CLUSTERS = 24;
export { FLAG_ROI_SMALL_CODES, FLAG_ROI_MULTISCALE, FLAG_EARLY_REJECT, FLAG_ROI_RANK };

/**
 * Default RoI confidence threshold separating real barcode clusters from background clutter.
 */
export const ROI_CONFIDENCE_THRESHOLD = 0.55;

// BL4 (`roiMultiscale`) fast-path thresholds: primary clusters meeting both skip secondary scales.
const WEAK_CONF_THRESHOLD = 0.72;
const WEAK_ENERGY_THRESHOLD = 60000;
const COARSE_STRONG_CONF = 0.65;

function createRoiSubState(width, height, dsShift, cropX0, cropY0, minClusterBlocks, minActivePixels, minTrace) {
  const dsW = width >> dsShift;
  const dsH = height >> dsShift;
  const gridW = dsW >> BLOCK_SHIFT;
  const gridH = dsH >> BLOCK_SHIFT;
  const gridSize = gridW * gridH;

  return {
    width: width | 0,
    height: height | 0,
    dsShift: dsShift | 0,
    activeShift: dsShift | 0,
    dsW: dsW | 0,
    dsH: dsH | 0,
    gridW: gridW | 0,
    gridH: gridH | 0,
    gridSize: gridSize | 0,
    cropX0: cropX0 | 0,
    cropY0: cropY0 | 0,
    flags: 0,
    noRoiStreak: 0,
    minClusterBlocks: minClusterBlocks | 0,
    minActivePixels: minActivePixels | 0,
    minTrace: minTrace | 0,
    minEdgeMag: 28,
    minCoherence: 0.56,
    minBipolarity: 0.26,
    minConfidence: ROI_CONFIDENCE_THRESHOLD,
    multiscaleTriggered: 0,
    lastMultiscaleUsed: 0,
    earlyRejectedClusters: 0,

    // Downsampled luma buffer (320x180 = 57,600 B for 720p; 320x240 = 76,800 B for VGA)
    downsampled: new Uint8Array(dsW * dsH),

    // Per-block 2D Structure Tensor accumulators (Int32 safe: max ~2.66e8 << 2.14e9)
    blockJxx: new Int32Array(gridSize),
    blockJyy: new Int32Array(gridSize),
    blockJxy: new Int32Array(gridSize),

    // Per-block normalized features & BFS state
    blockCoherence: new Float32Array(gridSize),
    blockEnergy: new Float32Array(gridSize),
    blockScore: new Float32Array(gridSize),
    blockDirCos2: new Float32Array(gridSize),
    blockDirSin2: new Float32Array(gridSize),
    blockState: new Uint8Array(gridSize),

    // Zero-allocation BFS queue & cell scratch
    queue: new Int32Array(gridSize),
    curCells: new Int32Array(gridSize),
    bestCells: new Int32Array(gridSize),
    bestCellCount: 0,

    // Pre-allocated Top-K candidate cluster table (sorted descending by rank score)
    clusterCount: 0,
    clusterRankScore: new Float32Array(MAX_ROI_CLUSTERS),
    clusterOrder: new Int32Array(MAX_ROI_CLUSTERS),
    clusterX: new Int32Array(MAX_ROI_CLUSTERS),
    clusterY: new Int32Array(MAX_ROI_CLUSTERS),
    clusterW: new Int32Array(MAX_ROI_CLUSTERS),
    clusterH: new Int32Array(MAX_ROI_CLUSTERS),
    clusterCenterX: new Float32Array(MAX_ROI_CLUSTERS),
    clusterCenterY: new Float32Array(MAX_ROI_CLUSTERS),
    clusterMajorLen: new Float32Array(MAX_ROI_CLUSTERS),
    clusterMinorLen: new Float32Array(MAX_ROI_CLUSTERS),
    clusterThetaDeg: new Float32Array(MAX_ROI_CLUSTERS),
    // R2 (`shearFailover`): spatial (block-centre) PCA major axis of each cluster + extents along/across it
    clusterPcaDeg: new Float32Array(MAX_ROI_CLUSTERS),
    clusterPcaMajor: new Float32Array(MAX_ROI_CLUSTERS),
    clusterPcaMinor: new Float32Array(MAX_ROI_CLUSTERS),
    clusterPcaElong: new Float32Array(MAX_ROI_CLUSTERS),
    clusterConfidence: new Float32Array(MAX_ROI_CLUSTERS),
    clusterEnergy: new Float32Array(MAX_ROI_CLUSTERS),
    small2x: null,
    coarse: null,
  };
}

/**
 * Pre-allocates all Stage 1 buffers once for a given frame resolution.
 * @param {number} width  Full-res luma width (default 1280)
 * @param {number} height Full-res luma height (default 720)
 */
export function createRoiState(width = 1280, height = 720) {
  const dsShift = (width >= 960 || height >= 960) ? 2 : 1; // 4x for 720p+, 2x for VGA
  const state = createRoiSubState(width, height, dsShift, 0, 0, 8, 22, 14000);
  if (dsShift === 2) {
    // W9 (`roiSmallCodes`): pre-allocate center 60% 2x pass once (zero hot-loop allocations)
    const cw = Math.max(64, ((width * 0.6) | 0) & ~15);
    const ch = Math.max(64, ((height * 0.6) | 0) & ~15);
    const cx0 = ((width - cw) >> 1) & ~1;
    const cy0 = ((height - ch) >> 1) & ~1;
    state.small2x = createRoiSubState(cw, ch, 1, cx0, cy0, 6, 18, 10000);
    state.small2x.minCoherence = 0.52;
    state.small2x.minBipolarity = 0.24;
  }
  // BL4 (`roiMultiscale`): pre-allocate one coarser scale (dsShift + 1) once
  const coarseShift = (dsShift + 1) | 0;
  if ((width >> coarseShift) >= 16 && (height >> coarseShift) >= 16) {
    state.coarse = createRoiSubState(width, height, coarseShift, 0, 0, 3, 14, 2400);
    state.coarse.minEdgeMag = 12;
    state.coarse.minCoherence = 0.50;
    state.coarse.minBipolarity = 0.22;
    state.coarse.minConfidence = 0.42;
  }
  return state;
}

/**
 * Pass 1a: 4x4 integer box downscaler (1280x720 -> 320x180).
 */
function downsample4x(luma, width, state) {
  const dsW = state.dsW | 0;
  const dsH = state.dsH | 0;
  const dst = state.downsampled;
  const w = width | 0;
  const w2 = (w << 1) | 0;
  const w3 = (w2 + w) | 0;

  let dstIdx = 0;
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
}

/**
 * Pass 1b: 2x2 integer box downscaler (640x480 -> 320x240) for lower-resolution feeds.
 */
function downsample2x(luma, width, state) {
  const dsW = state.dsW | 0;
  const dsH = state.dsH | 0;
  const dst = state.downsampled;
  const w = width | 0;

  let dstIdx = 0;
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

/**
 * Pass 1c (W9): 2x2 integer box downscaler over a cropped center region `(cropX0, cropY0)`.
 */
function downsample2xRegion(luma, fullWidth, cropX0, cropY0, subState) {
  const dsW = subState.dsW | 0;
  const dsH = subState.dsH | 0;
  const dst = subState.downsampled;
  const w = fullWidth | 0;
  const x0 = cropX0 | 0;
  const y0 = cropY0 | 0;

  let dstIdx = 0;
  for (let dy = 0; dy < dsH; dy++) {
    const row0 = (Math.imul((y0 + (dy << 1)) | 0, w) + x0) | 0;
    const row1 = (row0 + w) | 0;
    for (let dx = 0; dx < dsW; dx++) {
      const sx = dx << 1;
      const sum = (luma[row0 + sx] + luma[row0 + sx + 1] + luma[row1 + sx] + luma[row1 + sx + 1]) | 0;
      dst[dstIdx++] = (sum + 2) >> 2;
    }
  }
}

/**
 * Pass 1d (BL4): 2x2 integer box downscaler from an already-downsampled plane into `dstState`.
 */
function downsample2xFromDownsampled(srcState, dstState) {
  const src = srcState.downsampled;
  const srcW = srcState.dsW | 0;
  const dst = dstState.downsampled;
  const dstW = dstState.dsW | 0;
  const dstH = dstState.dsH | 0;

  let dstIdx = 0;
  for (let dy = 0; dy < dstH; dy++) {
    const row0 = Math.imul(dy << 1, srcW);
    const row1 = (row0 + srcW) | 0;
    for (let dx = 0; dx < dstW; dx++) {
      const sx = dx << 1;
      const sum = (src[row0 + sx] + src[row0 + sx + 1] + src[row1 + sx] + src[row1 + sx + 1]) | 0;
      dst[dstIdx++] = (sum + 2) >> 2;
    }
  }
}

/**
 * Pass 2: Fused 3x3 Scharr gradient & 8x8 block 2D Structure Tensor evaluation.
 */
function computeBlockTensors(state) {
  const img = state.downsampled;
  const dsW = state.dsW | 0;
  const dsH = state.dsH | 0;
  const gridW = state.gridW | 0;
  const gridH = state.gridH | 0;
  const multiscaleOn = (state.flags & FLAG_ROI_MULTISCALE) !== 0;

  const blockJxx = state.blockJxx;
  const blockJyy = state.blockJyy;
  const blockJxy = state.blockJxy;
  const blockCoherence = state.blockCoherence;
  const blockEnergy = state.blockEnergy;
  const blockScore = state.blockScore;
  const blockDirCos2 = state.blockDirCos2;
  const blockDirSin2 = state.blockDirSin2;
  const blockState = state.blockState;

  const maxX = (dsW - 2) | 0;
  const maxY = (dsH - 2) | 0;

  const MIN_EDGE_MAG = state.minEdgeMag | 0;
  const MIN_ACTIVE_PIXELS = state.minActivePixels | 0;
  const MIN_TRACE = state.minTrace | 0;
  const MIN_COHERENCE = state.minCoherence;
  const MIN_BIPOLARITY = state.minBipolarity;

  let bIdx = 0;
  for (let by = 0; by < gridH; by++) {
    let y0 = (by << BLOCK_SHIFT) | 0;
    let y1 = (y0 + BLOCK_SIZE) | 0;
    if (y0 < 1) y0 = 1;
    if (y1 > maxY + 1) y1 = (maxY + 1) | 0;

    for (let bx = 0; bx < gridW; bx++, bIdx++) {
      let x0 = (bx << BLOCK_SHIFT) | 0;
      let x1 = (x0 + BLOCK_SIZE) | 0;
      if (x0 < 1) x0 = 1;
      if (x1 > maxX + 1) x1 = (maxX + 1) | 0;

      let jxx = 0;
      let jyy = 0;
      let jxy = 0;
      let sumGx = 0;
      let sumGy = 0;
      let sumAbsGx = 0;
      let sumAbsGy = 0;
      let activePx = 0;

      for (let y = y0; y < y1; y++) {
        const rPrev = Math.imul(y - 1, dsW);
        const rCurr = (rPrev + dsW) | 0;
        const rNext = (rCurr + dsW) | 0;

        for (let x = x0; x < x1; x++) {
          const xm = (x - 1) | 0;
          const xp = (x + 1) | 0;

          const tl = img[rPrev + xm];
          const tc = img[rPrev + x];
          const tr = img[rPrev + xp];
          const ml = img[rCurr + xm];
          const mr = img[rCurr + xp];
          const bl = img[rNext + xm];
          const bc = img[rNext + x];
          const br = img[rNext + xp];

          const gx = (Math.imul(3, (tr + br - tl - bl) | 0) + Math.imul(10, (mr - ml) | 0)) >> 1;
          const gy = (Math.imul(3, (bl + br - tl - tr) | 0) + Math.imul(10, (bc - tc) | 0)) >> 1;

          const absGx = gx < 0 ? -gx : gx;
          const absGy = gy < 0 ? -gy : gy;
          if (((absGx + absGy) | 0) >= MIN_EDGE_MAG) {
            activePx = (activePx + 1) | 0;
          }

          jxx = (jxx + Math.imul(gx, gx)) | 0;
          jyy = (jyy + Math.imul(gy, gy)) | 0;
          jxy = (jxy + Math.imul(gx, gy)) | 0;
          sumGx = (sumGx + gx) | 0;
          sumGy = (sumGy + gy) | 0;
          sumAbsGx = (sumAbsGx + absGx) | 0;
          sumAbsGy = (sumAbsGy + absGy) | 0;
        }
      }

      blockJxx[bIdx] = jxx;
      blockJyy[bIdx] = jyy;
      blockJxy[bIdx] = jxy;

      const trace = jxx + jyy;
      if (trace < MIN_TRACE || activePx < MIN_ACTIVE_PIXELS) {
        blockCoherence[bIdx] = 0;
        if (multiscaleOn) blockEnergy[bIdx] = 0;
        blockScore[bIdx] = 0;
        blockState[bIdx] = 0;
        continue;
      }

      const diff = jxx - jyy;
      const twoJxy = 2.0 * jxy;
      const mag = Math.sqrt(diff * diff + twoJxy * twoJxy);
      const coherence = mag / trace;

      const absSumG = (sumGx < 0 ? -sumGx : sumGx) + (sumGy < 0 ? -sumGy : sumGy);
      const sumAbsG = sumAbsGx + sumAbsGy;
      const bipolarity = sumAbsG > 0 ? 1.0 - absSumG / sumAbsG : 0.0;

      blockCoherence[bIdx] = coherence;
      if (multiscaleOn) {
        // Major eigenvalue lambda1 = 0.5 * (trace + mag): directional bar-axis energy
        blockEnergy[bIdx] = 0.5 * (trace + mag);
      }

      if (coherence >= MIN_COHERENCE && bipolarity >= MIN_BIPOLARITY && mag > 1e-6) {
        const invMag = 1.0 / mag;
        blockDirCos2[bIdx] = diff * invMag;
        blockDirSin2[bIdx] = twoJxy * invMag;

        // Strong coh^4 exponent favors razor-sharp parallel barcode bars (C ~ 0.95)
        // over multi-line text paragraphs (C ~ 0.65-0.78).
        const c2 = coherence * coherence;
        const fill = activePx * (1.0 / 64.0);
        const energyWeight = Math.log(1.0 + trace * 1e-5);
        blockScore[bIdx] = c2 * c2 * bipolarity * fill * energyWeight;
        blockState[bIdx] = 1;
      } else {
        blockScore[bIdx] = 0;
        blockState[bIdx] = 0;
      }
    }
  }
}

/**
 * Copies candidate cluster slot `clusterIdx` from `roiState` into `result` in-place.
 */
export function selectRoiCluster(roiState, clusterIdx, result) {
  result.roiX = roiState.clusterX[clusterIdx];
  result.roiY = roiState.clusterY[clusterIdx];
  result.roiW = roiState.clusterW[clusterIdx];
  result.roiH = roiState.clusterH[clusterIdx];
  result.roiCenterX = roiState.clusterCenterX[clusterIdx];
  result.roiCenterY = roiState.clusterCenterY[clusterIdx];
  result.roiMajorLen = roiState.clusterMajorLen[clusterIdx];
  result.roiMinorLen = roiState.clusterMinorLen[clusterIdx];
  result.thetaDeg = roiState.clusterThetaDeg[clusterIdx];
  result.roiConfidence = roiState.clusterConfidence[clusterIdx];
  result.roiPcaDeg = roiState.clusterPcaDeg[clusterIdx];
  result.roiPcaMajor = roiState.clusterPcaMajor[clusterIdx];
  result.roiPcaMinor = roiState.clusterPcaMinor[clusterIdx];
  result.roiPcaElong = roiState.clusterPcaElong[clusterIdx];
}

// P8 (`earlyReject`): pre-decode cluster filter constants
const EARLY_MIN_ASPECT = 0.85;
const EARLY_MAX_ASPECT = 16.0;
const EARLY_MIN_MAJOR_PX = 48.0;
const EARLY_EDGE_THRESH = 8;
const EARLY_MIN_BIPOLARITY = 0.28;

// P8: endMeanGradDs passes doubles through typed scratch (double args / return values to a
// non-inlined call are heap-boxed): args [cxDs, cyDs, cosT, sinT, halfSpanDs], result sum.
const endGradArgs = new Float64Array(5);
const endGradSumScratch = new Int32Array(1);

/**
 * Helper for P8 quiet-zone check: sums |dI| over the outer quiet-zone window (up to 10 ds-px at
 * the cluster end, clamped inside the frame) along `(cosT, sinT)`. Writes the sum to
 * `endGradSumScratch[0]` and returns the number of differences (mean = sum / count; 0 when none).
 * Zero allocations; integer Q16 stepping; integer return.
 */
function endMeanGradDs(img, dsW, dsH, sign) {
  const cxDs = endGradArgs[0];
  const cyDs = endGradArgs[1];
  const cosT = endGradArgs[2];
  const sinT = endGradArgs[3];
  const halfSpanDs = endGradArgs[4];
  const maxX = (dsW - 1) | 0;
  const maxY = (dsH - 1) | 0;
  const dx = cosT * sign;
  const dy = sinT * sign;

  // Clamp outer distance `uMax` to stay inside the downsampled frame
  let uMax = halfSpanDs;
  if (dx > 1e-4) {
    const lim = (maxX - cxDs) / dx;
    if (lim < uMax) uMax = lim;
  } else if (dx < -1e-4) {
    const lim = -cxDs / dx;
    if (lim < uMax) uMax = lim;
  }
  if (dy > 1e-4) {
    const lim = (maxY - cyDs) / dy;
    if (lim < uMax) uMax = lim;
  } else if (dy < -1e-4) {
    const lim = -cyDs / dy;
    if (lim < uMax) uMax = lim;
  }

  const u1 = Math.floor(uMax) | 0;
  const winLen = Math.min(10, Math.max(4, Math.floor(halfSpanDs * 0.22))) | 0;
  const u0 = Math.max(1, (u1 - winLen) | 0);
  endGradSumScratch[0] = 0;
  if (u1 <= u0 + 1) return 0;

  const stepXQ16 = Math.round(dx * 65536) | 0;
  const stepYQ16 = Math.round(dy * 65536) | 0;
  let xQ16 = Math.round((cxDs + dx * u0) * 65536) | 0;
  let yQ16 = Math.round((cyDs + dy * u0) * 65536) | 0;

  let prevVal = -1;
  let sumAbs = 0;
  let nDiffs = 0;

  for (let u = u0; u <= u1; u++) {
    const ix = xQ16 >> 16;
    const iy = yQ16 >> 16;
    xQ16 = (xQ16 + stepXQ16) | 0;
    yQ16 = (yQ16 + stepYQ16) | 0;
    if (ix < 0 || ix > maxX || iy < 0 || iy > maxY) {
      prevVal = -1;
      continue;
    }
    const val = img[(Math.imul(iy, dsW) + ix) | 0];
    if (prevVal >= 0) {
      const diff = (val - prevVal) | 0;
      sumAbs = (sumAbs + (diff < 0 ? -diff : diff)) | 0;
      nDiffs++;
    }
    prevVal = val;
  }

  endGradSumScratch[0] = sumAbs;
  return nDiffs | 0;
}

/**
 * P8 (`earlyReject`): Pre-decode false-candidate cluster filter.
 * Rejects text blocks, tote seams/ribs, borders, and crimp ridges before scanline decode
 * using (a) aspect ratio bounds, (b) 1D edge density & bipolarity along `theta` in
 * `roiState.downsampled`, and (c) quiet-zone flatness at both ends along `theta`.
 * Strictly zero heap allocations.
 *
 * @returns {number} 1 to reject cluster, 0 to keep cluster for decode.
 */
export function shouldRejectClusterEarly(roiState, clusterIdx) {
  const major = roiState.clusterMajorLen[clusterIdx];
  const minor = roiState.clusterMinorLen[clusterIdx];
  if (major < EARLY_MIN_MAJOR_PX) return 1;

  // (a) Aspect ratio bounds vs expected 1D Code 128 label geometry
  const safeMinor = minor > 1.0 ? minor : 1.0;
  const aspect = major / safeMinor;
  if (aspect < EARLY_MIN_ASPECT || aspect > EARLY_MAX_ASPECT) return 1;

  // (b) Edge density & bipolarity along dominant theta in downsampled luma
  const img = roiState.downsampled;
  const dsW = roiState.dsW | 0;
  const dsH = roiState.dsH | 0;
  const invScale = 1.0 / (1 << (roiState.dsShift | 0));
  const cxDs = roiState.clusterCenterX[clusterIdx] * invScale;
  const cyDs = roiState.clusterCenterY[clusterIdx] * invScale;
  const halfSpanDs = major * 0.5 * invScale;
  const rad = roiState.clusterThetaDeg[clusterIdx] * DEG_TO_RAD;
  const cosT = Math.cos(rad);
  const sinT = Math.sin(rad);

  const intHalf = Math.max(4, Math.floor(halfSpanDs * 0.78)) | 0;
  const stepXQ16 = Math.round(cosT * 65536) | 0;
  const stepYQ16 = Math.round(sinT * 65536) | 0;
  let xQ16 = Math.round((cxDs - cosT * intHalf) * 65536) | 0;
  let yQ16 = Math.round((cyDs - sinT * intHalf) * 65536) | 0;

  const maxX = (dsW - 1) | 0;
  const maxY = (dsH - 1) | 0;
  let prevVal = -1;
  let posEdges = 0;
  let negEdges = 0;
  let sumGrad = 0;
  let sumAbsGrad = 0;
  let sampleCount = 0;

  const totalSteps = (intHalf << 1) | 0;
  for (let i = 0; i <= totalSteps; i++) {
    const ix = xQ16 >> 16;
    const iy = yQ16 >> 16;
    xQ16 = (xQ16 + stepXQ16) | 0;
    yQ16 = (yQ16 + stepYQ16) | 0;
    if (ix < 0 || ix > maxX || iy < 0 || iy > maxY) {
      prevVal = -1;
      continue;
    }
    const val = img[(Math.imul(iy, dsW) + ix) | 0];
    if (prevVal >= 0) {
      const diff = (val - prevVal) | 0;
      const absD = diff < 0 ? -diff : diff;
      if (diff >= EARLY_EDGE_THRESH) posEdges++;
      else if (diff <= -EARLY_EDGE_THRESH) negEdges++;
      sumGrad = (sumGrad + diff) | 0;
      sumAbsGrad = (sumAbsGrad + absD) | 0;
      sampleCount++;
    }
    prevVal = val;
  }

  if (sampleCount < 6) return 1;
  const totalEdges = (posEdges + negEdges) | 0;
  const minEdges = Math.max(4, (sampleCount * 0.08) | 0);
  if (totalEdges < minEdges || posEdges < 2 || negEdges < 2) return 1;

  const absSumGrad = sumGrad < 0 ? -sumGrad : sumGrad;
  const bipolarity = sumAbsGrad > 0 ? 1.0 - absSumGrad / sumAbsGrad : 0.0;
  if (bipolarity < EARLY_MIN_BIPOLARITY) return 1;

  // (c) Quiet-zone check at both ends along dominant theta in downsampled luma
  const interiorMeanGrad = sumAbsGrad / sampleCount;
  endGradArgs[0] = cxDs;
  endGradArgs[1] = cyDs;
  endGradArgs[2] = cosT;
  endGradArgs[3] = sinT;
  endGradArgs[4] = halfSpanDs;
  const nNeg = endMeanGradDs(img, dsW, dsH, -1);
  const endGradNeg = nNeg > 0 ? endGradSumScratch[0] / nNeg : 0;
  const nPos = endMeanGradDs(img, dsW, dsH, 1);
  const endGradPos = nPos > 0 ? endGradSumScratch[0] / nPos : 0;

  const qzLimit = Math.max(12.0, interiorMeanGrad * 0.65);
  if (endGradNeg > qzLimit && endGradPos > qzLimit) return 1;

  return 0;
}

/**
 * P9 (`roiRank`): Scores each candidate cluster in `roiState` by
 * `contrast (luma range) * sharpness (mean gradient steepness along theta)` in
 * `roiState.downsampled`, writes scores into `roiState.clusterRankScore`, and
 * insertion-sorts `roiState.clusterOrder[0..clusterCount-1]` descending in-place.
 * Strictly zero heap allocations.
 *
 * @returns {number} Number of ranked clusters (`roiState.clusterCount`).
 */
export function rankRoiClusters(roiState) {
  const kCount = roiState.clusterCount | 0;
  if (kCount <= 0) return 0;

  const img = roiState.downsampled;
  const dsW = roiState.dsW | 0;
  const dsH = roiState.dsH | 0;
  const maxX = (dsW - 1) | 0;
  const maxY = (dsH - 1) | 0;
  const invScale = 1.0 / (1 << (roiState.dsShift | 0));

  const scores = roiState.clusterRankScore;
  const order = roiState.clusterOrder;

  for (let c = 0; c < kCount; c++) {
    order[c] = c;
    const cxDs = roiState.clusterCenterX[c] * invScale;
    const cyDs = roiState.clusterCenterY[c] * invScale;
    const halfSpanDs = roiState.clusterMajorLen[c] * 0.5 * invScale;
    const minorOffDs = roiState.clusterMinorLen[c] * 0.22 * invScale;
    const rad = roiState.clusterThetaDeg[c] * DEG_TO_RAD;
    const cosT = Math.cos(rad);
    const sinT = Math.sin(rad);
    const perpX = -sinT;
    const perpY = cosT;

    const intHalf = Math.max(3, Math.floor(halfSpanDs * 0.78)) | 0;
    const totalSteps = (intHalf << 1) | 0;
    const stepXQ16 = Math.round(cosT * 65536) | 0;
    const stepYQ16 = Math.round(sinT * 65536) | 0;

    let minVal = 255;
    let maxVal = 0;
    let sumAbsGrad = 0;
    let nDiffs = 0;

    // Sample 3 parallel lines (-minorOff, 0, +minorOff) along theta in downsampled luma
    for (let line = -1; line <= 1; line++) {
      const off = line * minorOffDs;
      let xQ16 = Math.round((cxDs + perpX * off - cosT * intHalf) * 65536) | 0;
      let yQ16 = Math.round((cyDs + perpY * off - sinT * intHalf) * 65536) | 0;
      let prevVal = -1;

      for (let i = 0; i <= totalSteps; i++) {
        const ix = xQ16 >> 16;
        const iy = yQ16 >> 16;
        xQ16 = (xQ16 + stepXQ16) | 0;
        yQ16 = (yQ16 + stepYQ16) | 0;
        if (ix < 0 || ix > maxX || iy < 0 || iy > maxY) {
          prevVal = -1;
          continue;
        }
        const val = img[(Math.imul(iy, dsW) + ix) | 0];
        if (val < minVal) minVal = val;
        if (val > maxVal) maxVal = val;
        if (prevVal >= 0) {
          const diff = (val - prevVal) | 0;
          sumAbsGrad = (sumAbsGrad + (diff < 0 ? -diff : diff)) | 0;
          nDiffs++;
        }
        prevVal = val;
      }
    }

    const contrast = maxVal > minVal ? (maxVal - minVal) : 0;
    const sharpness = nDiffs > 0 ? (sumAbsGrad / nDiffs) : 0;
    scores[c] = contrast * sharpness;
  }

  // In-place insertion sort of `clusterOrder[0..kCount-1]` descending by `scores[idx]`
  for (let i = 1; i < kCount; i++) {
    const idx = order[i];
    const sc = scores[idx];
    let j = i - 1;
    while (j >= 0 && scores[order[j]] < sc) {
      order[j + 1] = order[j];
      j--;
    }
    order[j + 1] = idx;
  }

  return kCount;
}

/**
 * Pass 3 & 4: Orientation-consistent 8-connected BFS clustering retaining Top-K clusters
 * sorted by barcode-likeness rank score, and coherence-weighted angle estimation.
 */
function extractTopClusters(state, result) {
  const gridW = state.gridW | 0;
  const gridH = state.gridH | 0;
  const gridSize = state.gridSize | 0;
  const fullW = state.width | 0;
  const fullH = state.height | 0;
  const blockPx = BLOCK_SIZE << state.dsShift; // 64 px for 8x, 32 px for 4x, 16 px for 2x
  const padPx = state.dsShift >= 2 ? 24 : 16;
  const multiscaleOn = (state.flags & FLAG_ROI_MULTISCALE) !== 0;
  const shearOn = (state.flags & FLAG_SHEAR_FAILOVER) !== 0;

  const blockJxx = state.blockJxx;
  const blockJyy = state.blockJyy;
  const blockJxy = state.blockJxy;
  const blockCoherence = state.blockCoherence;
  const blockEnergy = state.blockEnergy;
  const blockScore = state.blockScore;
  const blockDirCos2 = state.blockDirCos2;
  const blockDirSin2 = state.blockDirSin2;
  const blockState = state.blockState;
  const queue = state.queue;
  const curCells = state.curCells;
  const bestCells = state.bestCells;

  const clusterRankScore = state.clusterRankScore;
  const clusterX = state.clusterX;
  const clusterY = state.clusterY;
  const clusterW = state.clusterW;
  const clusterH = state.clusterH;
  const clusterCenterX = state.clusterCenterX;
  const clusterCenterY = state.clusterCenterY;
  const clusterMajorLen = state.clusterMajorLen;
  const clusterMinorLen = state.clusterMinorLen;
  const clusterThetaDeg = state.clusterThetaDeg;
  const clusterPcaDeg = state.clusterPcaDeg;
  const clusterPcaMajor = state.clusterPcaMajor;
  const clusterPcaMinor = state.clusterPcaMinor;
  const clusterPcaElong = state.clusterPcaElong;
  const clusterConfidence = state.clusterConfidence;
  const clusterEnergy = state.clusterEnergy;

  // Tighter orientation consistency (±20° -> cos(40°) ≈ 0.766) prevents barcode clusters
  // from bleeding into adjacent perpendicular text or packaging crimp lines.
  const ORIENT_DOT_MIN = 0.76;
  const MIN_CLUSTER_BLOCKS = state.minClusterBlocks | 0;
  const MIN_CONFIDENCE = state.minConfidence;

  let clusterCount = 0;
  state.bestCellCount = 0;

  for (let start = 0; start < gridSize; start++) {
    if (blockState[start] !== 1) continue;

    let qHead = 0;
    let qTail = 0;
    queue[qTail++] = start;
    blockState[start] = 2;

    let cellCount = 0;
    let totalScore = 0;
    let totalEnergy = 0;
    let minBx = gridW;
    let maxBx = 0;
    let minBy = gridH;
    let maxBy = 0;

    let sumCos2 = 0;
    let sumSin2 = 0;
    let sxx = 0;
    let syy = 0;
    let sxy = 0;
    let sumCx = 0;
    let sumCy = 0;
    let weightSum = 0;
    let pSx = 0;
    let pSy = 0;
    let pSxx = 0;
    let pSyy = 0;
    let pSxy = 0;

    while (qHead < qTail) {
      const idx = queue[qHead++];
      curCells[cellCount++] = idx;

      const by = (idx / gridW) | 0;
      const bx = (idx - Math.imul(by, gridW)) | 0;
      if (bx < minBx) minBx = bx;
      if (bx > maxBx) maxBx = bx;
      if (by < minBy) minBy = by;
      if (by > maxBy) maxBy = by;

      const sc = blockScore[idx];
      const coh = blockCoherence[idx];
      totalScore += sc;
      if (multiscaleOn) totalEnergy += blockEnergy[idx];
      sumCos2 += blockDirCos2[idx] * sc;
      sumSin2 += blockDirSin2[idx] * sc;

      const angW = coh * coh * coh;
      sxx += blockJxx[idx] * angW;
      syy += blockJyy[idx] * angW;
      sxy += blockJxy[idx] * angW;

      if (shearOn) { pSx += bx; pSy += by; pSxx += bx * bx; pSyy += by * by; pSxy += bx * by; }
      sumCx += (bx + 0.5) * sc;
      sumCy += (by + 0.5) * sc;
      weightSum += sc;

      const refMag = Math.sqrt(sumCos2 * sumCos2 + sumSin2 * sumSin2);
      const refCos2 = refMag > 1e-6 ? sumCos2 / refMag : blockDirCos2[idx];
      const refSin2 = refMag > 1e-6 ? sumSin2 / refMag : blockDirSin2[idx];

      const ny0 = by > 0 ? by - 1 : 0;
      const ny1 = by < gridH - 1 ? by + 1 : gridH - 1;
      const nx0 = bx > 0 ? bx - 1 : 0;
      const nx1 = bx < gridW - 1 ? bx + 1 : gridW - 1;

      for (let ny = ny0; ny <= ny1; ny++) {
        const rowOff = Math.imul(ny, gridW);
        for (let nx = nx0; nx <= nx1; nx++) {
          const nIdx = (rowOff + nx) | 0;
          if (blockState[nIdx] !== 1) continue;
          const dot = blockDirCos2[nIdx] * refCos2 + blockDirSin2[nIdx] * refSin2;
          if (dot >= ORIENT_DOT_MIN) {
            blockState[nIdx] = 2;
            queue[qTail++] = nIdx;
          }
        }
      }
    }

    if (cellCount < MIN_CLUSTER_BLOCKS || weightSum <= 0) continue;

    // Evaluate cluster coherence & quality-weighted rank score
    const diff = sxx - syy;
    const twoSxy = 2.0 * sxy;
    const trace = sxx + syy;
    const clusterCoherence = trace > 1e-6 ? Math.sqrt(diff * diff + twoSxy * twoSxy) / trace : 0;
    const meanBlockScore = totalScore / cellCount;
    const scoreFactor = totalScore / (totalScore + 2.8);
    const confidence = clusterCoherence * scoreFactor;

    if (confidence < MIN_CONFIDENCE) continue;

    // Rank score favors high-coherence dense barcode clusters over sprawling mediocre text blocks
    const c2 = clusterCoherence * clusterCoherence;
    const rankScore = totalScore * c2 * (0.4 + meanBlockScore);

    // Check if cluster enters Top-K table (insertion sort into fixed size MAX_ROI_CLUSTERS)
    let insertPos = -1;
    if (clusterCount < MAX_ROI_CLUSTERS) {
      insertPos = clusterCount;
      clusterCount++;
    } else if (rankScore > clusterRankScore[MAX_ROI_CLUSTERS - 1]) {
      insertPos = MAX_ROI_CLUSTERS - 1;
    }
    if (insertPos < 0) continue;

    while (insertPos > 0 && rankScore > clusterRankScore[insertPos - 1]) {
      const prev = insertPos - 1;
      clusterRankScore[insertPos] = clusterRankScore[prev];
      clusterX[insertPos] = clusterX[prev];
      clusterY[insertPos] = clusterY[prev];
      clusterW[insertPos] = clusterW[prev];
      clusterH[insertPos] = clusterH[prev];
      clusterCenterX[insertPos] = clusterCenterX[prev];
      clusterCenterY[insertPos] = clusterCenterY[prev];
      clusterMajorLen[insertPos] = clusterMajorLen[prev];
      clusterMinorLen[insertPos] = clusterMinorLen[prev];
      clusterThetaDeg[insertPos] = clusterThetaDeg[prev];
      clusterPcaDeg[insertPos] = clusterPcaDeg[prev];
      clusterPcaMajor[insertPos] = clusterPcaMajor[prev];
      clusterPcaMinor[insertPos] = clusterPcaMinor[prev];
      clusterPcaElong[insertPos] = clusterPcaElong[prev];
      clusterConfidence[insertPos] = clusterConfidence[prev];
      if (multiscaleOn) clusterEnergy[insertPos] = clusterEnergy[prev];
      insertPos = prev;
    }

    let thetaDeg = 0.5 * Math.atan2(twoSxy, diff) * RAD_TO_DEG;
    if (thetaDeg < 0) thetaDeg += 180.0;
    if (thetaDeg >= 180.0) thetaDeg -= 180.0;

    let rx0 = Math.imul(minBx, blockPx) - padPx;
    let ry0 = Math.imul(minBy, blockPx) - padPx;
    let rx1 = Math.imul(maxBx + 1, blockPx) + padPx;
    let ry1 = Math.imul(maxBy + 1, blockPx) + padPx;
    if (rx0 < 0) rx0 = 0;
    if (ry0 < 0) ry0 = 0;
    if (rx1 > fullW) rx1 = fullW;
    if (ry1 > fullH) ry1 = fullH;

    const cx = (sumCx / weightSum) * blockPx;
    const cy = (sumCy / weightSum) * blockPx;

    const rad = thetaDeg * DEG_TO_RAD;
    const cosT = Math.cos(rad);
    const sinT = Math.sin(rad);
    let minU = 1e9;
    let maxU = -1e9;
    let minV = 1e9;
    let maxV = -1e9;
    for (let i = 0; i < cellCount; i++) {
      const cIdx = curCells[i];
      const by = (cIdx / gridW) | 0;
      const bx = (cIdx - Math.imul(by, gridW)) | 0;
      const px = (bx + 0.5) * blockPx - cx;
      const py = (by + 0.5) * blockPx - cy;
      const u = px * cosT + py * sinT;
      const v = -px * sinT + py * cosT;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }

    // R2 (`shearFailover`): 2x2 spatial covariance of the cluster's block centres -> PCA major axis,
    // elongation sqrt(l1/l2) and extents along/across it. O(cells) per cluster; skipped when the flag is off.
    if (shearOn) {
      const nC = cellCount;
      const mx = pSx / nC;
      const my = pSy / nC;
      const cxx = pSxx / nC - mx * mx + 1 / 12;
      const cyy = pSyy / nC - my * my + 1 / 12;
      const cxy = pSxy / nC - mx * my;
      let pd = 0.5 * Math.atan2(2.0 * cxy, cxx - cyy) * RAD_TO_DEG;
      if (pd < 0) pd += 180.0;
      if (pd >= 180.0) pd -= 180.0;
      const tr = cxx + cyy;
      const disc = Math.sqrt((cxx - cyy) * (cxx - cyy) + 4.0 * cxy * cxy);
      const l1 = 0.5 * (tr + disc);
      const l2 = 0.5 * (tr - disc);
      const prad = pd * DEG_TO_RAD;
      const pc = Math.cos(prad);
      const ps = Math.sin(prad);
      let pMinU = 1e9, pMaxU = -1e9, pMinV = 1e9, pMaxV = -1e9;
      for (let i = 0; i < cellCount; i++) {
        const cIdx = curCells[i];
        const by = (cIdx / gridW) | 0;
        const bx = (cIdx - Math.imul(by, gridW)) | 0;
        const px = (bx + 0.5) * blockPx - cx;
        const py = (by + 0.5) * blockPx - cy;
        const u = px * pc + py * ps;
        const v = -px * ps + py * pc;
        if (u < pMinU) pMinU = u;
        if (u > pMaxU) pMaxU = u;
        if (v < pMinV) pMinV = v;
        if (v > pMaxV) pMaxV = v;
      }
      clusterPcaDeg[insertPos] = pd;
      clusterPcaMajor[insertPos] = (pMaxU - pMinU) + blockPx + padPx * 2;
      clusterPcaMinor[insertPos] = (pMaxV - pMinV) + blockPx;
      clusterPcaElong[insertPos] = l2 > 1e-6 ? Math.sqrt(l1 / l2) : 99;
    }

    clusterRankScore[insertPos] = rankScore;
    clusterX[insertPos] = (rx0 + state.cropX0) | 0;
    clusterY[insertPos] = (ry0 + state.cropY0) | 0;
    clusterW[insertPos] = (rx1 - rx0) | 0;
    clusterH[insertPos] = (ry1 - ry0) | 0;
    clusterCenterX[insertPos] = cx + state.cropX0;
    clusterCenterY[insertPos] = cy + state.cropY0;
    clusterMajorLen[insertPos] = (maxU - minU) + blockPx + padPx * 2;
    clusterMinorLen[insertPos] = (maxV - minV) + blockPx;
    clusterThetaDeg[insertPos] = thetaDeg;
    clusterConfidence[insertPos] = confidence;
    if (multiscaleOn) clusterEnergy[insertPos] = totalEnergy / cellCount;

    if (insertPos === 0) {
      state.bestCellCount = cellCount;
      for (let i = 0; i < cellCount; i++) {
        bestCells[i] = curCells[i];
      }
    }
  }

  state.clusterCount = clusterCount;

  if (clusterCount === 0) {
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
    return 0;
  }

  selectRoiCluster(state, 0, result);
  return 1;
}

/**
 * BL4 helper: merges candidate clusters from a secondary scale `srcState` into `dstState`
 * in-place with zero allocations, keeping Top-K sorted descending by scale-normalized rank score.
 */
function mergeClusters(dstState, srcState) {
  const srcCount = srcState.clusterCount | 0;
  if (srcCount <= 0) return;

  const shiftDelta = (srcState.dsShift - dstState.dsShift) | 0;
  const rankScale = shiftDelta > 0 ? 2.5 : (shiftDelta < 0 ? 0.4 : 1.0);

  let dstCount = dstState.clusterCount | 0;
  const dRank = dstState.clusterRankScore;
  const dX = dstState.clusterX;
  const dY = dstState.clusterY;
  const dW = dstState.clusterW;
  const dH = dstState.clusterH;
  const dCx = dstState.clusterCenterX;
  const dCy = dstState.clusterCenterY;
  const dMaj = dstState.clusterMajorLen;
  const dMin = dstState.clusterMinorLen;
  const dTheta = dstState.clusterThetaDeg;
  const dPd = dstState.clusterPcaDeg;
  const dPM = dstState.clusterPcaMajor;
  const dPm = dstState.clusterPcaMinor;
  const dPe = dstState.clusterPcaElong;
  const dConf = dstState.clusterConfidence;
  const dEnergy = dstState.clusterEnergy;

  for (let s = 0; s < srcCount; s++) {
    const scx = srcState.clusterCenterX[s];
    const scy = srcState.clusterCenterY[s];
    const sTheta = srcState.clusterThetaDeg[s];
    const sConf = srcState.clusterConfidence[s];
    const sRank = srcState.clusterRankScore[s] * rankScale;

    // Skip if an existing cluster already covers the same center & angle with equal/better confidence
    let dup = 0;
    for (let d = 0; d < dstCount; d++) {
      if (
        scx >= dX[d] && scx <= dX[d] + dW[d] &&
        scy >= dY[d] && scy <= dY[d] + dH[d]
      ) {
        let angDiff = sTheta - dTheta[d];
        if (angDiff < 0) angDiff = -angDiff;
        if (angDiff > 90) angDiff = 180 - angDiff;
        if (angDiff < 20 && dConf[d] >= sConf) {
          dup = 1;
          break;
        }
      }
    }
    if (dup === 1) continue;

    let insertPos = -1;
    if (dstCount < MAX_ROI_CLUSTERS) {
      insertPos = dstCount;
      dstCount = (dstCount + 1) | 0;
    } else if (sRank > dRank[MAX_ROI_CLUSTERS - 1]) {
      insertPos = MAX_ROI_CLUSTERS - 1;
    }
    if (insertPos < 0) continue;

    while (insertPos > 0 && sRank > dRank[insertPos - 1]) {
      const prev = insertPos - 1;
      dRank[insertPos] = dRank[prev];
      dX[insertPos] = dX[prev];
      dY[insertPos] = dY[prev];
      dW[insertPos] = dW[prev];
      dH[insertPos] = dH[prev];
      dCx[insertPos] = dCx[prev];
      dCy[insertPos] = dCy[prev];
      dMaj[insertPos] = dMaj[prev];
      dMin[insertPos] = dMin[prev];
      dTheta[insertPos] = dTheta[prev];
      dPd[insertPos] = dPd[prev];
      dPM[insertPos] = dPM[prev];
      dPm[insertPos] = dPm[prev];
      dPe[insertPos] = dPe[prev];
      dConf[insertPos] = dConf[prev];
      dEnergy[insertPos] = dEnergy[prev];
      insertPos = prev;
    }

    dRank[insertPos] = sRank;
    dX[insertPos] = srcState.clusterX[s];
    dY[insertPos] = srcState.clusterY[s];
    dW[insertPos] = srcState.clusterW[s];
    dH[insertPos] = srcState.clusterH[s];
    dCx[insertPos] = scx;
    dCy[insertPos] = scy;
    dMaj[insertPos] = srcState.clusterMajorLen[s];
    dMin[insertPos] = srcState.clusterMinorLen[s];
    dTheta[insertPos] = sTheta;
    dPd[insertPos] = srcState.clusterPcaDeg[s];
    dPM[insertPos] = srcState.clusterPcaMajor[s];
    dPm[insertPos] = srcState.clusterPcaMinor[s];
    dPe[insertPos] = srcState.clusterPcaElong[s];
    dConf[insertPos] = sConf;
    dEnergy[insertPos] = srcState.clusterEnergy[s];

    if (insertPos === 0) {
      dstState.activeShift = srcState.dsShift;
    }
  }

  dstState.clusterCount = dstCount;
}

/**
 * Executes Stage 1 (Fast RoI & Angle Estimation) in-place with zero heap allocations.
 * Populates Top-K candidate clusters in `state` and writes the top cluster into `result`.
 */
export function estimateRoi(luma, width, height, state, result) {
  if (state.dsShift === 2) {
    downsample4x(luma, width, state);
  } else {
    downsample2x(luma, width, state);
  }
  state.activeShift = state.dsShift;
  state.lastMultiscaleUsed = 0;
  computeBlockTensors(state);
  const found = extractTopClusters(state, result);

  if ((state.flags & FLAG_ROI_MULTISCALE) === 0) {
    if (found === 1) {
      state.noRoiStreak = 0;
      return 1;
    }

    // W9 (flagged `roiSmallCodes`): after 3 consecutive frames with no 4x ROI, alternate a
    // pre-allocated 2x center-60% pass (MIN_CLUSTER_BLOCKS = 6) to catch small/far labels.
    if ((state.flags & FLAG_ROI_SMALL_CODES) !== 0 && state.small2x !== null) {
      state.noRoiStreak = (state.noRoiStreak + 1) | 0;
      if (state.noRoiStreak >= 3 && (state.noRoiStreak & 1) === 1) {
        const sub = state.small2x;
        downsample2xRegion(luma, width, sub.cropX0, sub.cropY0, sub);
        computeBlockTensors(sub);
        const subFound = extractTopClusters(sub, result);
        if (subFound === 1) {
          const cnt = sub.clusterCount | 0;
          state.clusterCount = cnt;
          for (let i = 0; i < cnt; i++) {
            state.clusterRankScore[i] = sub.clusterRankScore[i];
            state.clusterX[i] = sub.clusterX[i];
            state.clusterY[i] = sub.clusterY[i];
            state.clusterW[i] = sub.clusterW[i];
            state.clusterH[i] = sub.clusterH[i];
            state.clusterCenterX[i] = sub.clusterCenterX[i];
            state.clusterCenterY[i] = sub.clusterCenterY[i];
            state.clusterMajorLen[i] = sub.clusterMajorLen[i];
            state.clusterMinorLen[i] = sub.clusterMinorLen[i];
            state.clusterThetaDeg[i] = sub.clusterThetaDeg[i];
            state.clusterPcaDeg[i] = sub.clusterPcaDeg[i];
            state.clusterPcaMajor[i] = sub.clusterPcaMajor[i];
            state.clusterPcaMinor[i] = sub.clusterPcaMinor[i];
            state.clusterPcaElong[i] = sub.clusterPcaElong[i];
            state.clusterConfidence[i] = sub.clusterConfidence[i];
          }
          state.activeShift = 1;
          return 1;
        }
      }
    }
    return 0;
  }

  // BL4 (`roiMultiscale`): fast exit when primary 8x8 pass already has a strong, high-energy RoI
  if (
    found === 1 &&
    state.clusterConfidence[0] >= WEAK_CONF_THRESHOLD &&
    state.clusterEnergy[0] >= WEAK_ENERGY_THRESHOLD
  ) {
    state.noRoiStreak = 0;
    return 1;
  }

  // Primary clusters missing or weak -> run conditional secondary multi-scale pass
  state.multiscaleTriggered = (state.multiscaleTriggered + 1) | 0;
  let usedMask = 0;
  let bestSecondaryConf = 0;

  // Secondary scale A: coarser grid (dsShift + 1) built from already-downsampled luma
  if (state.coarse !== null) {
    const coarse = state.coarse;
    coarse.flags = state.flags;
    downsample2xFromDownsampled(state, coarse);
    computeBlockTensors(coarse);
    const coarseFound = extractTopClusters(coarse, result);
    usedMask |= 1;
    if (coarseFound === 1) {
      bestSecondaryConf = coarse.clusterConfidence[0];
      mergeClusters(state, coarse);
    }
  }

  // Secondary scale B: finer center-60% 2x grid (`small2x`) if coarse did not yield a strong hit
  if (state.small2x !== null && bestSecondaryConf < COARSE_STRONG_CONF) {
    const sub = state.small2x;
    const prevFlags = sub.flags;
    const prevMinEdge = sub.minEdgeMag;
    const prevMinTrace = sub.minTrace;
    const prevMinConf = sub.minConfidence;
    sub.flags = state.flags;
    sub.minEdgeMag = 16;
    sub.minTrace = 5000;
    sub.minConfidence = 0.45;
    downsample2xRegion(luma, width, sub.cropX0, sub.cropY0, sub);
    computeBlockTensors(sub);
    const subFound = extractTopClusters(sub, result);
    sub.flags = prevFlags;
    sub.minEdgeMag = prevMinEdge;
    sub.minTrace = prevMinTrace;
    sub.minConfidence = prevMinConf;
    usedMask |= 2;
    if (subFound === 1) {
      mergeClusters(state, sub);
    }
  }

  state.lastMultiscaleUsed = usedMask;
  if (state.clusterCount > 0) {
    selectRoiCluster(state, 0, result);
    state.noRoiStreak = 0;
    return 1;
  }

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
  state.noRoiStreak = (state.noRoiStreak + 1) | 0;
  return 0;
}
