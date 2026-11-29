/**
 * P12 / P14 — Prediction Guard, Flow/Gyro Rect Shifter & 4x4 Lattice Predictor (`src/motion/predict.js`).
 *
 * Manages predicted barcode RoI slots across frames with strict guardrails:
 *  - P12 (`createPredictionGuard`, `shiftPredictedRects`): drops active predictions
 *    immediately on inactive guard, clamped flow seed, low optical-flow confidence,
 *    or frame-gap timeout, and prunes stale slots after `maxMisses` frames.
 *  - P14 (`createLatticePredictor`, `isClusterOnLattice`): fits a 3-point exact affine
 *    or >=4-point projective homography from locked tote cells and projects unread
 *    cells into a pre-allocated rect buffer with zero hot-loop allocations.
 *  - Zero external dependencies and zero per-frame heap allocations in hot methods.
 */

import { createHomographySolver, project, jacobianScale } from '../ar/homography.js';

const NO_OPTS = Object.freeze({});
const HOMOGRAPHY_FIT_OPTS = Object.freeze({ huberPx: 2.0, iters: 6 });
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

/**
 * Shifts a flat `[cx, cy, w, h, thetaDeg]` rect array in-place by `(dxPx, dyPx)` and
 * compacts out any rect whose centre falls outside `[0, frameW) x [0, frameH)`.
 * Zero allocations.
 *
 * @param {Float32Array} flatRects - Packed stride-5 rects
 * @param {number} count - Number of input rects
 * @param {number} dxPx - Horizontal shift in full-res pixels
 * @param {number} dyPx - Vertical shift in full-res pixels
 * @param {number} frameW - Frame width in pixels (<= 0 disables bounds check)
 * @param {number} frameH - Frame height in pixels (<= 0 disables bounds check)
 * @returns {number} Number of remaining in-bounds rects
 */
export function shiftPredictedRects(flatRects, count, dxPx, dyPx, frameW, frameH) {
  if (!flatRects || count <= 0) return 0;
  const maxRects = (flatRects.length / 5) | 0;
  const n = count < maxRects ? (count | 0) : maxRects;
  const checkBounds = frameW > 0 && frameH > 0;
  let out = 0;

  for (let i = 0; i < n; i++) {
    const srcOff = i * 5;
    const cx = flatRects[srcOff] + dxPx;
    const cy = flatRects[srcOff + 1] + dyPx;
    if (checkBounds && (cx < 0 || cx >= frameW || cy < 0 || cy >= frameH)) {
      continue;
    }
    const dstOff = out * 5;
    flatRects[dstOff] = cx;
    flatRects[dstOff + 1] = cy;
    flatRects[dstOff + 2] = flatRects[srcOff + 2];
    flatRects[dstOff + 3] = flatRects[srcOff + 3];
    flatRects[dstOff + 4] = flatRects[srcOff + 4];
    out++;
  }
  return out;
}

/**
 * Creates a zero-allocation prediction guard tracking up to `maxSlots` predicted barcode RoIs.
 *
 * Slot `source` codes:
 *  - `0`: empty / none
 *  - `1`: detected (confirmed by decoder)
 *  - `2`: lattice (seeded from geometric wall lattice)
 *
 * @param {{
 *   maxSlots?: number,
 *   maxMisses?: number,
 *   minFlowConf?: number,
 *   maxGapMs?: number,
 *   matchRadiusPx?: number,
 * }} [opts]
 */
export function createPredictionGuard({
  maxSlots = 16,
  maxMisses = 3,
  minFlowConf = 0.25,
  maxGapMs = 150,
  matchRadiusPx = 0,
} = {}) {
  const cap = maxSlots > 0 ? (maxSlots | 0) : 16;
  const missLimit = maxMisses > 0 ? (maxMisses | 0) : 3;
  const minConf = Number.isFinite(minFlowConf) ? minFlowConf : 0.25;
  const gapLimitMs = Number.isFinite(maxGapMs) ? maxGapMs : 150;
  const fixedMatchRadius = matchRadiusPx > 0 ? matchRadiusPx : 0;

  const active = new Uint8Array(cap);
  const cx = new Float32Array(cap);
  const cy = new Float32Array(cap);
  const w = new Float32Array(cap);
  const h = new Float32Array(cap);
  const thetaDeg = new Float32Array(cap);
  const misses = new Int32Array(cap);
  const hits = new Int32Array(cap);
  const source = new Uint8Array(cap);
  const cellIdx = new Int32Array(cap);
  const hitThisFrame = new Uint8Array(cap);

  cellIdx.fill(-1);

  const guard = {
    maxSlots: cap,
    maxMisses: missLimit,
    minFlowConf: minConf,
    maxGapMs: gapLimitMs,
    active,
    cx,
    cy,
    w,
    h,
    thetaDeg,
    misses,
    hits,
    source,
    cellIdx,
    activeCount: 0,
    droppedReason: null,
    reset,
    beginFrame,
    markDetected,
    seedLatticeRects,
    pruneExpired,
    packPredictedRects,
  };

  function clearSlot(i) {
    active[i] = 0;
    cx[i] = 0;
    cy[i] = 0;
    w[i] = 0;
    h[i] = 0;
    thetaDeg[i] = 0;
    misses[i] = 0;
    hits[i] = 0;
    source[i] = 0;
    cellIdx[i] = -1;
    hitThisFrame[i] = 0;
  }

  /**
   * Clears all active predictions so full-frame sweep resumes cleanly.
   * @param {string | null} [reason=null]
   */
  function reset(reason = null) {
    active.fill(0);
    misses.fill(0);
    hits.fill(0);
    source.fill(0);
    cellIdx.fill(-1);
    hitThisFrame.fill(0);
    guard.activeCount = 0;
    guard.droppedReason = reason;
  }

  /**
   * Advances predicted slots for a new frame.
   * Immediately drops all predictions if guard is inactive, seed was clamped,
   * optical-flow confidence is below `minFlowConf`, or `frameGapMs > maxGapMs`.
   * Otherwise shifts active centres by `(flowDxPx, flowDyPx)`, drops out-of-bounds
   * slots, and increments miss counters on active slots (cleared when `markDetected` hits).
   *
   * @param {{
   *   flowDxPx?: number,
   *   flowDyPx?: number,
   *   flowConf?: number,
   *   seedClamped?: boolean,
   *   frameGapMs?: number,
   *   frameW?: number,
   *   frameH?: number,
   *   active?: boolean,
   * }} [opts]
   * @returns {number} Active slot count after frame update
   */
  function beginFrame(opts = NO_OPTS) {
    const isActive = opts.active !== undefined ? Boolean(opts.active) : true;
    if (!isActive) {
      reset('inactive');
      return 0;
    }
    if (opts.seedClamped) {
      reset('seedClamped');
      return 0;
    }
    const flowConf = opts.flowConf !== undefined ? opts.flowConf : 1;
    if (!(flowConf >= minConf)) {
      reset('lowFlowConf');
      return 0;
    }
    const frameGapMs = opts.frameGapMs !== undefined ? opts.frameGapMs : 0;
    if (frameGapMs > gapLimitMs) {
      reset('frameGap');
      return 0;
    }

    const flowDxPx = opts.flowDxPx !== undefined ? opts.flowDxPx : 0;
    const flowDyPx = opts.flowDyPx !== undefined ? opts.flowDyPx : 0;
    const frameW = opts.frameW !== undefined ? opts.frameW : 1280;
    const frameH = opts.frameH !== undefined ? opts.frameH : 720;
    const checkBounds = frameW > 0 && frameH > 0;

    guard.droppedReason = null;
    hitThisFrame.fill(0);

    let count = 0;
    for (let i = 0; i < cap; i++) {
      if (active[i] === 0) continue;
      const nx = cx[i] + flowDxPx;
      const ny = cy[i] + flowDyPx;
      if (checkBounds && (nx < 0 || nx >= frameW || ny < 0 || ny >= frameH)) {
        clearSlot(i);
        continue;
      }
      cx[i] = nx;
      cy[i] = ny;
      misses[i] = (misses[i] + 1) | 0;
      if (misses[i] > missLimit) {
        clearSlot(i);
        continue;
      }
      count++;
    }
    guard.activeCount = count;
    return count;
  }

  function findMatchSlot(detCx, detCy, detW, detH, detCellIdx) {
    // 1. Exact cellIdx match when known
    if (detCellIdx >= 0) {
      for (let i = 0; i < cap; i++) {
        if (active[i] !== 0 && cellIdx[i] === detCellIdx) {
          return i;
        }
      }
    }

    // 2. Nearest active slot within match radius
    const minDim = detW < detH ? detW : detH;
    const radius = fixedMatchRadius > 0
      ? fixedMatchRadius
      : (minDim * 0.6 > 24 ? minDim * 0.6 : 24);
    const maxDist2 = radius * radius;
    let bestSlot = -1;
    let bestDist2 = maxDist2;

    for (let i = 0; i < cap; i++) {
      if (active[i] === 0) continue;
      const dx = detCx - cx[i];
      const dy = detCy - cy[i];
      const d2 = dx * dx + dy * dy;
      if (d2 <= bestDist2) {
        bestDist2 = d2;
        bestSlot = i;
      }
    }
    return bestSlot;
  }

  function allocateSlot() {
    for (let i = 0; i < cap; i++) {
      if (active[i] === 0) return i;
    }
    // Evict slot with highest misses, then lowest hits
    let victim = 0;
    for (let i = 1; i < cap; i++) {
      if (misses[i] > misses[victim] || (misses[i] === misses[victim] && hits[i] < hits[victim])) {
        victim = i;
      }
    }
    return victim;
  }

  /**
   * Matches a decoded barcode detection to a nearby predicted slot (resetting its miss
   * count and incrementing hits) or inserts it into a free/evicted slot.
   *
   * @param {number} detCx
   * @param {number} detCy
   * @param {number} detW
   * @param {number} detH
   * @param {number} detThetaDeg
   * @param {number} [detCellIdx=-1]
   * @returns {number} Slot index updated
   */
  function markDetected(detCx, detCy, detW, detH, detThetaDeg, detCellIdx = -1) {
    const cid = detCellIdx | 0;
    let slot = findMatchSlot(detCx, detCy, detW, detH, cid);
    if (slot < 0) {
      slot = allocateSlot();
      if (active[slot] === 0) {
        guard.activeCount = (guard.activeCount + 1) | 0;
      }
      active[slot] = 1;
      hits[slot] = 1;
      cellIdx[slot] = cid;
    } else {
      hits[slot] = (hits[slot] + 1) | 0;
      if (cid >= 0) cellIdx[slot] = cid;
    }

    cx[slot] = detCx;
    cy[slot] = detCy;
    w[slot] = detW;
    h[slot] = detH;
    thetaDeg[slot] = detThetaDeg;
    misses[slot] = 0;
    source[slot] = 1;
    hitThisFrame[slot] = 1;
    return slot;
  }

  /**
   * Loads unread lattice-predicted rects into inactive or clean lattice-sourced slots.
   *
   * @param {Float32Array} flatRects - Packed stride-5 `[cx, cy, w, h, thetaDeg]`
   * @param {number} count - Number of rects in `flatRects`
   * @param {number} [lockedMask=0] - 32-bit bitmask of already-locked cell indices to skip
   * @param {Int32Array | null} [cellIndices=null] - Optional cell index per rect
   * @returns {number} Number of slots seeded or updated
   */
  function seedLatticeRects(flatRects, count, lockedMask = 0, cellIndices = null) {
    if (!flatRects || count <= 0) return 0;
    const maxRects = (flatRects.length / 5) | 0;
    const n = count < maxRects ? (count | 0) : maxRects;
    const mask = lockedMask | 0;
    let seeded = 0;

    for (let k = 0; k < n; k++) {
      const cid = cellIndices ? (cellIndices[k] | 0) : k;
      if (cid >= 0 && cid < 32 && ((mask & (1 << cid)) !== 0)) {
        continue;
      }
      const off = k * 5;
      const rcx = flatRects[off];
      const rcy = flatRects[off + 1];
      const rw = flatRects[off + 2];
      const rh = flatRects[off + 3];
      const rTheta = flatRects[off + 4];

      // Check if an active slot already tracks this cell or position
      const existing = findMatchSlot(rcx, rcy, rw, rh, cid);
      if (existing >= 0) {
        // Refresh clean lattice slots; never overwrite fresh detections or reset missed slots
        if (source[existing] === 2 && misses[existing] === 0) {
          cx[existing] = rcx;
          cy[existing] = rcy;
          w[existing] = rw;
          h[existing] = rh;
          thetaDeg[existing] = rTheta;
          if (cid >= 0) cellIdx[existing] = cid;
          seeded++;
        }
        continue;
      }

      // Find an inactive slot
      let freeSlot = -1;
      for (let i = 0; i < cap; i++) {
        if (active[i] === 0) {
          freeSlot = i;
          break;
        }
      }
      if (freeSlot < 0) break;

      active[freeSlot] = 1;
      cx[freeSlot] = rcx;
      cy[freeSlot] = rcy;
      w[freeSlot] = rw;
      h[freeSlot] = rh;
      thetaDeg[freeSlot] = rTheta;
      misses[freeSlot] = 0;
      hits[freeSlot] = 0;
      source[freeSlot] = 2;
      cellIdx[freeSlot] = cid;
      hitThisFrame[freeSlot] = 0;
      guard.activeCount = (guard.activeCount + 1) | 0;
      seeded++;
    }
    return seeded;
  }

  /**
   * Drops any active slot whose miss count has reached `maxMisses`.
   * @returns {number} Number of slots pruned
   */
  function pruneExpired() {
    let pruned = 0;
    let remaining = 0;
    for (let i = 0; i < cap; i++) {
      if (active[i] === 0) continue;
      if (misses[i] >= missLimit) {
        clearSlot(i);
        pruned++;
      } else {
        remaining++;
      }
    }
    guard.activeCount = remaining;
    if (pruned > 0 && remaining === 0) {
      guard.droppedReason = 'maxMisses';
    }
    return pruned;
  }

  /**
   * Packs active predicted rects into `outFloat32` as `[cx, cy, w, h, thetaDeg]`.
   * Zero allocations.
   *
   * @param {Float32Array} outFloat32 - Caller pre-allocated buffer (length >= maxSlots * 5)
   * @returns {number} Number of rects written
   */
  function packPredictedRects(outFloat32) {
    if (!outFloat32) return 0;
    const maxOut = (outFloat32.length / 5) | 0;
    let out = 0;
    for (let i = 0; i < cap && out < maxOut; i++) {
      if (active[i] === 0) continue;
      const off = out * 5;
      outFloat32[off] = cx[i];
      outFloat32[off + 1] = cy[i];
      outFloat32[off + 2] = w[i];
      outFloat32[off + 3] = h[i];
      outFloat32[off + 4] = thetaDeg[i];
      out++;
    }
    return out;
  }

  return guard;
}

/**
 * Exact closed-form 3-point 2D affine fit mapping `(sx[0..2], sy[0..2]) -> (dx[0..2], dy[0..2])`.
 * Stores directly into row-major `H[0..8]` with `H[6] = 0, H[7] = 0, H[8] = 1`.
 * Returns `true` on success, `false` if collinear / degenerate. Zero allocations.
 *
 * @param {Float64Array} sx
 * @param {Float64Array} sy
 * @param {Float64Array} dx
 * @param {Float64Array} dy
 * @param {Float64Array} Hout
 * @param {Float64Array} scratch - Length >= 8
 * @returns {boolean}
 */
function fitExactAffine3(sx, sy, dx, dy, Hout, scratch) {
  const x0 = sx[0]; const y0 = sy[0];
  const dx1 = sx[1] - x0; const dy1 = sy[1] - y0;
  const dx2 = sx[2] - x0; const dy2 = sy[2] - y0;
  const det = dx1 * dy2 - dy1 * dx2;
  const len1 = Math.sqrt(dx1 * dx1 + dy1 * dy1);
  const len2 = Math.sqrt(dx2 * dx2 + dy2 * dy2);
  if (!(len1 > 1e-9) || !(len2 > 1e-9)) return false;
  if (!(Math.abs(det) > 0.05 * len1 * len2)) return false;

  const u0 = dx[0]; const v0 = dy[0];
  const du1 = dx[1] - u0; const dv1 = dy[1] - v0;
  const du2 = dx[2] - u0; const dv2 = dy[2] - v0;
  const detImg = du1 * dv2 - dv1 * du2;
  const ilen1 = Math.sqrt(du1 * du1 + dv1 * dv1);
  const ilen2 = Math.sqrt(du2 * du2 + dv2 * dv2);
  if (!(ilen1 > 1e-6) || !(ilen2 > 1e-6)) return false;
  if (!(Math.abs(detImg) > 0.05 * ilen1 * ilen2)) return false;

  const invDet = 1.0 / det;
  scratch[0] = (du1 * dy2 - du2 * dy1) * invDet; // m00
  scratch[1] = (dx1 * du2 - dx2 * du1) * invDet; // m01
  scratch[2] = u0 - scratch[0] * x0 - scratch[1] * y0; // tx
  scratch[3] = (dv1 * dy2 - dv2 * dy1) * invDet; // m10
  scratch[4] = (dx1 * dv2 - dx2 * dv1) * invDet; // m11
  scratch[5] = v0 - scratch[3] * x0 - scratch[4] * y0; // ty

  Hout[0] = scratch[0];
  Hout[1] = scratch[1];
  Hout[2] = scratch[2];
  Hout[3] = scratch[3];
  Hout[4] = scratch[4];
  Hout[5] = scratch[5];
  Hout[6] = 0;
  Hout[7] = 0;
  Hout[8] = 1;
  return true;
}

/**
 * Checks 2D non-collinearity of `n` points using covariance determinant ratio.
 * Zero allocations.
 */
function isWellSpread2D(xs, ys, n) {
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < n; i++) {
    cx += xs[i];
    cy += ys[i];
  }
  cx /= n;
  cy /= n;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - cx;
    const dy = ys[i] - cy;
    sxx += dx * dx;
    sxy += dx * dy;
    syy += dy * dy;
  }
  const trace = sxx + syy;
  if (!(trace > 1e-12)) return false;
  const det = sxx * syy - sxy * sxy;
  return det > 1e-4 * trace * trace;
}

/**
 * Creates a zero-allocation geometric lattice predictor for a `cols x rows` tote wall.
 *
 * Fits:
 *  - Exact 3-point 2D affine transform when `n === 3` non-collinear locked cells
 *  - Hartley-normalised Huber-refined projective homography (`solver.fit`) when `n >= 4`
 *    (falling back to least-squares affine if 3 of 4 points are collinear).
 *
 * Projects all visible UNLOCKED cells into `outRects` (`[cx, cy, w, h, thetaDeg]`) and
 * caches all projected cell centres in `predCx` / `predCy` / `predValid` for `isClusterOnLattice`.
 *
 * @param {{
 *   cols?: number,
 *   rows?: number,
 *   wallConfig?: { pitchXIn?: number, pitchYIn?: number, pitchX?: number, pitchY?: number, labelWidthIn?: number, labelLenIn?: number, expectedScanDeg?: number } | null,
 *   trustResidualFrac?: number,
 *   minSpreadPx?: number,
 * }} [opts]
 */
export function createLatticePredictor({
  cols = 4,
  rows = 4,
  wallConfig = null,
  trustResidualFrac = 0.5,
  minSpreadPx = 20,
} = {}) {
  const nCols = cols > 0 ? (cols | 0) : 4;
  const nRows = rows > 0 ? (rows | 0) : 4;
  const totalCells = Math.imul(nCols, nRows);
  const pitchX = (wallConfig && (wallConfig.pitchXIn > 0 || wallConfig.pitchX > 0))
    ? (wallConfig.pitchXIn ?? wallConfig.pitchX)
    : 1.0;
  const pitchY = (wallConfig && (wallConfig.pitchYIn > 0 || wallConfig.pitchY > 0))
    ? (wallConfig.pitchYIn ?? wallConfig.pitchY)
    : 1.0;
  const halfCols = (nCols - 1) * 0.5;
  const halfRows = (nRows - 1) * 0.5;
  const trustFrac = Number.isFinite(trustResidualFrac) && trustResidualFrac > 0 ? trustResidualFrac : 0.5;
  const minSpread = Number.isFinite(minSpreadPx) && minSpreadPx >= 0 ? minSpreadPx : 20;
  const defaultTheta = (wallConfig && Number.isFinite(wallConfig.expectedScanDeg))
    ? wallConfig.expectedScanDeg
    : 90;

  // Pre-allocated correspondence & geometry buffers (zero hot-loop allocs)
  const wallX = new Float64Array(totalCells);
  const wallY = new Float64Array(totalCells);
  const imgU = new Float64Array(totalCells);
  const imgV = new Float64Array(totalCells);
  const H = new Float64Array(9);
  const outRects = new Float32Array(totalCells * 5);
  const outCellIdx = new Int32Array(totalCells);
  const predValid = new Uint8Array(totalCells);
  const predCx = new Float32Array(totalCells);
  const predCy = new Float32Array(totalCells);
  const predW = new Float32Array(totalCells);
  const predH = new Float32Array(totalCells);
  const predThetaDeg = new Float32Array(totalCells);
  const affineScratch = new Float64Array(8);
  const projTmp = new Float64Array(2);
  const residuals = new Float64Array(totalCells);
  const stats = new Float64Array(2).fill(-1); // [residualPx, medianResidualPx] (avoids HeapNumber boxing)
  const solver = createHomographySolver(totalCells > 16 ? totalCells : 16);

  // Precompute wall coordinates of every cell centre once
  const cellWallX = new Float64Array(totalCells);
  const cellWallY = new Float64Array(totalCells);
  for (let r = 0; r < nRows; r++) {
    for (let c = 0; c < nCols; c++) {
      const idx = r * nCols + c;
      cellWallX[idx] = (c - halfCols) * pitchX;
      cellWallY[idx] = (halfRows - r) * pitchY;
    }
  }

  const predictor = {
    cols: nCols,
    rows: nRows,
    totalCells,
    pitchX,
    pitchY,
    wallX,
    wallY,
    imgU,
    imgV,
    H,
    outRects,
    outCellIdx,
    predValid,
    predCx,
    predCy,
    predW,
    predH,
    predThetaDeg,
    trusted: 0,
    fitMode: 0, // 0 = none, 1 = affine3, 2 = homography, 3 = affineLS
    lockedCount: 0,
    predCount: 0,
    get residualPx() { return stats[0]; },
    get medianResidualPx() { return stats[1]; },
    reset,
    update,
  };

  function reset() {
    H.fill(0);
    predValid.fill(0);
    outCellIdx.fill(-1);
    predictor.trusted = 0;
    predictor.fitMode = 0;
    predictor.lockedCount = 0;
    predictor.predCount = 0;
    stats[0] = -1;
    stats[1] = -1;
  }

  /**
   * Fits the wall lattice from locked cells and projects unread cells into `outRects`.
   * Accepts either:
   *  - Packed locked arrays: `{ count|lockedCount, cellIdx | (cols & rows), cx, cy, w?, h?, thetaDeg?, frameW?, frameH?, labelWidthPx?, labelHeightPx?, thetaDegDefault? }`
   *  - Cell-indexed arrays + bitmask: `{ lockedMask, cellCx, cellCy, cellW?, cellH?, cellThetaDeg?, frameW?, frameH?, labelWidthPx?, labelHeightPx?, thetaDegDefault? }`
   *
   * Zero heap allocations inside `update(...)`.
   *
   * @param {object} params
   * @returns {number} Number of unread in-frame cells packed into `outRects` (0 if untrusted)
   */
  function update(params = NO_OPTS) {
    predValid.fill(0);
    predictor.trusted = 0;
    predictor.fitMode = 0;
    predictor.predCount = 0;
    stats[0] = -1;
    stats[1] = -1;

    const frameW = params.frameW !== undefined ? params.frameW : 1280;
    const frameH = params.frameH !== undefined ? params.frameH : 720;
    const checkBounds = frameW > 0 && frameH > 0;
    const fallbackW = params.labelWidthPx > 0 ? params.labelWidthPx : 0;
    const fallbackH = params.labelHeightPx > 0 ? params.labelHeightPx : 0;
    const fallbackTheta = params.thetaDegDefault !== undefined ? params.thetaDegDefault : defaultTheta;

    let n = 0;
    let lockedMask = 0;
    let sumW = 0;
    let sumH = 0;
    let countWH = 0;
    let sumSin2 = 0;
    let sumCos2 = 0;
    let countTheta = 0;

    if (params.cellCx && params.cellCy && params.lockedMask !== undefined) {
      const mask = params.lockedMask | 0;
      const cellCxArr = params.cellCx;
      const cellCyArr = params.cellCy;
      const cellWArr = params.cellW || null;
      const cellHArr = params.cellH || null;
      const cellThetaArr = params.cellThetaDeg || null;
      for (let idx = 0; idx < totalCells; idx++) {
        if ((mask & (1 << idx)) === 0) continue;
        wallX[n] = cellWallX[idx];
        wallY[n] = cellWallY[idx];
        imgU[n] = cellCxArr[idx];
        imgV[n] = cellCyArr[idx];
        lockedMask |= (1 << idx);
        if (cellWArr && cellHArr && cellWArr[idx] > 0 && cellHArr[idx] > 0) {
          sumW += cellWArr[idx];
          sumH += cellHArr[idx];
          countWH++;
        }
        if (cellThetaArr && Number.isFinite(cellThetaArr[idx])) {
          const rad2 = cellThetaArr[idx] * 2 * DEG2RAD;
          sumSin2 += Math.sin(rad2);
          sumCos2 += Math.cos(rad2);
          countTheta++;
        }
        n++;
      }
    } else {
      const rawCount = params.lockedCount !== undefined ? params.lockedCount : (params.count | 0);
      const count = rawCount < totalCells ? (rawCount | 0) : totalCells;
      const cxArr = params.cx || params.imgU;
      const cyArr = params.cy || params.imgV;
      if (!cxArr || !cyArr || count < 3) {
        predictor.lockedCount = count > 0 ? count : 0;
        return 0;
      }
      const idxArr = params.cellIdx || null;
      const colArr = params.cols || null;
      const rowArr = params.rows || null;
      const wArr = params.w || null;
      const hArr = params.h || null;
      const thetaArr = params.thetaDeg || null;

      for (let k = 0; k < count; k++) {
        let idx = -1;
        let wx = 0;
        let wy = 0;
        if (idxArr) {
          idx = idxArr[k] | 0;
          if (idx < 0 || idx >= totalCells) continue;
          wx = cellWallX[idx];
          wy = cellWallY[idx];
        } else if (colArr && rowArr) {
          const c = colArr[k] | 0;
          const r = rowArr[k] | 0;
          if (c < 0 || c >= nCols || r < 0 || r >= nRows) continue;
          idx = r * nCols + c;
          wx = cellWallX[idx];
          wy = cellWallY[idx];
        } else {
          continue;
        }
        wallX[n] = wx;
        wallY[n] = wy;
        imgU[n] = cxArr[k];
        imgV[n] = cyArr[k];
        if (idx < 32) lockedMask |= (1 << idx);
        if (wArr && hArr && wArr[k] > 0 && hArr[k] > 0) {
          sumW += wArr[k];
          sumH += hArr[k];
          countWH++;
        }
        if (thetaArr && Number.isFinite(thetaArr[k])) {
          const rad2 = thetaArr[k] * 2 * DEG2RAD;
          sumSin2 += Math.sin(rad2);
          sumCos2 += Math.cos(rad2);
          countTheta++;
        }
        n++;
      }
    }

    predictor.lockedCount = n;
    if (n < 3) return 0;

    // Image spread check (bounding span in pixels must be >= minSpreadPx)
    let minU = imgU[0]; let maxU = imgU[0];
    let minV = imgV[0]; let maxV = imgV[0];
    let meanWx = 0; let meanWy = 0;
    for (let i = 0; i < n; i++) {
      const u = imgU[i]; const v = imgV[i];
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
      meanWx += wallX[i];
      meanWy += wallY[i];
    }
    meanWx /= n;
    meanWy /= n;
    const spanU = maxU - minU;
    const spanV = maxV - minV;
    if (Math.sqrt(spanU * spanU + spanV * spanV) < minSpread) {
      return 0;
    }

    // Fit geometry
    let fitOk = false;
    if (n === 3) {
      fitOk = fitExactAffine3(wallX, wallY, imgU, imgV, H, affineScratch);
      if (fitOk) predictor.fitMode = 1;
    } else {
      if (!isWellSpread2D(wallX, wallY, n) || !isWellSpread2D(imgU, imgV, n)) {
        return 0;
      }
      const rms = solver.fit(wallX, wallY, imgU, imgV, null, n, H, HOMOGRAPHY_FIT_OPTS);
      if (rms >= 0 && Number.isFinite(rms)) {
        fitOk = true;
        predictor.fitMode = 2;
      } else {
        // Fallback to least-squares affine when e.g. 3 of 4 locked points are collinear
        const affRms = solver.fitAffine(wallX, wallY, imgU, imgV, null, n, H);
        if (affRms >= 0 && Number.isFinite(affRms)) {
          fitOk = true;
          predictor.fitMode = 3;
        }
      }
    }

    if (!fitOk) return 0;

    // Verify finite H and positive projective depth on all locked correspondences
    for (let k = 0; k < 9; k++) {
      if (!Number.isFinite(H[k])) return 0;
    }
    let sumRes = 0;
    for (let i = 0; i < n; i++) {
      const wHom = project(H, wallX[i], wallY[i], projTmp, 0);
      if (!(wHom > 1e-4) || !Number.isFinite(projTmp[0]) || !Number.isFinite(projTmp[1])) {
        return 0;
      }
      const ru = projTmp[0] - imgU[i];
      const rv = projTmp[1] - imgV[i];
      const err = Math.sqrt(ru * ru + rv * rv);
      residuals[i] = err;
      sumRes += err;
    }

    // Insertion-sort residuals[0..n-1] in-place for median (zero alloc, n <= 16)
    for (let i = 1; i < n; i++) {
      const key = residuals[i];
      let j = i - 1;
      while (j >= 0 && residuals[j] > key) {
        residuals[j + 1] = residuals[j];
        j--;
      }
      residuals[j + 1] = key;
    }
    const meanRes = sumRes / n;
    const mid = n >> 1;
    const medianRes = (n & 1) ? residuals[mid] : 0.5 * (residuals[mid - 1] + residuals[mid]);
    stats[0] = meanRes;
    stats[1] = medianRes;

    // Local scale check at locked centroid
    const refAreaScale = jacobianScale(H, meanWx, meanWy);
    if (!(refAreaScale > 1e-6) || !Number.isFinite(refAreaScale)) {
      return 0;
    }
    const refScale = Math.sqrt(refAreaScale);

    // Estimate reference label dimensions & scan angle
    const avgW = countWH > 0
      ? (sumW / countWH)
      : (fallbackW > 0 ? fallbackW : (wallConfig && wallConfig.labelWidthIn > 0 ? refScale * wallConfig.labelWidthIn : 40));
    const avgH = countWH > 0
      ? (sumH / countWH)
      : (fallbackH > 0 ? fallbackH : (wallConfig && wallConfig.labelLenIn > 0 ? refScale * wallConfig.labelLenIn : avgW * 1.75));
    let avgTheta = fallbackTheta;
    if (countTheta > 0 && (sumSin2 * sumSin2 + sumCos2 * sumCos2) > 1e-9) {
      avgTheta = 0.5 * Math.atan2(sumSin2, sumCos2) * RAD2DEG;
      if (avgTheta < 0) avgTheta += 180;
    }

    // Trust gate: residual must be within labelWidthPx * trustResidualFrac
    const refLabelWidthPx = fallbackW > 0 ? fallbackW : avgW;
    if (!(meanRes <= refLabelWidthPx * trustFrac)) {
      return 0;
    }

    predictor.trusted = 1;

    // Project every cell; pack UNLOCKED in-frame cells into outRects
    let outCount = 0;
    const invRefScale = 1.0 / refScale;
    for (let idx = 0; idx < totalCells; idx++) {
      const wx = cellWallX[idx];
      const wy = cellWallY[idx];
      const wHom = project(H, wx, wy, projTmp, 0);
      if (!(wHom > 1e-4) || !Number.isFinite(projTmp[0]) || !Number.isFinite(projTmp[1])) {
        predValid[idx] = 0;
        continue;
      }
      const u = projTmp[0];
      const v = projTmp[1];
      predCx[idx] = u;
      predCy[idx] = v;

      // Perspective-scaled box size at cell (wx, wy) — inline Jacobian det to avoid float boxing
      const nu = H[0] * wx + H[1] * wy + H[2];
      const nv = H[3] * wx + H[4] * wy + H[5];
      const invW2 = 1.0 / (wHom * wHom);
      const dudx = (H[0] * wHom - nu * H[6]) * invW2;
      const dudy = (H[1] * wHom - nu * H[7]) * invW2;
      const dvdx = (H[3] * wHom - nv * H[6]) * invW2;
      const dvdy = (H[4] * wHom - nv * H[7]) * invW2;
      const cellAreaScale = Math.abs(dudx * dvdy - dudy * dvdx);
      let scaleRatio = (cellAreaScale > 1e-6 && Number.isFinite(cellAreaScale))
        ? Math.sqrt(cellAreaScale) * invRefScale
        : 1.0;
      if (scaleRatio < 0.35) scaleRatio = 0.35;
      else if (scaleRatio > 2.8) scaleRatio = 2.8;

      const pw = avgW * scaleRatio;
      const ph = avgH * scaleRatio;
      predW[idx] = pw;
      predH[idx] = ph;
      predThetaDeg[idx] = avgTheta;

      const inFrame = !checkBounds || (u >= 0 && u < frameW && v >= 0 && v < frameH);
      predValid[idx] = inFrame ? 1 : 0;

      if (inFrame && (idx >= 32 || (lockedMask & (1 << idx)) === 0)) {
        const off = outCount * 5;
        outRects[off] = u;
        outRects[off + 1] = v;
        outRects[off + 2] = pw;
        outRects[off + 3] = ph;
        outRects[off + 4] = avgTheta;
        outCellIdx[outCount] = idx;
        outCount++;
      }
    }

    predictor.predCount = outCount;
    return outCount;
  }

  return predictor;
}

/**
 * Returns `true` when image coordinate `(cx, cy)` lies within `tolPx` of any valid
 * projected cell centre on a trusted lattice predictor (used to deprioritize off-lattice clutter).
 * Zero allocations.
 *
 * @param {number} cx
 * @param {number} cy
 * @param {ReturnType<typeof createLatticePredictor>} predictor
 * @param {number} tolPx
 * @returns {boolean}
 */
export function isClusterOnLattice(cx, cy, predictor, tolPx) {
  if (!predictor || predictor.trusted === 0 || !(tolPx >= 0)) return false;
  const tol2 = tolPx * tolPx;
  const total = predictor.totalCells | 0;
  const valid = predictor.predValid;
  const pcx = predictor.predCx;
  const pcy = predictor.predCy;
  for (let i = 0; i < total; i++) {
    if (valid[i] === 0) continue;
    const dx = cx - pcx[i];
    const dy = cy - pcy[i];
    if (dx * dx + dy * dy <= tol2) return true;
  }
  return false;
}

