/**
 * P12 — Prediction Guard & Flow/Gyro Rect Shifter (`src/motion/predict.js`).
 *
 * Manages predicted barcode RoI slots across frames with strict guardrails:
 *  - Drops all active predictions immediately on inactive guard, clamped flow seed,
 *    low optical-flow confidence, or frame-gap timeout so full-frame sweep resumes.
 *  - Tracks per-slot miss counters and prunes stale predictions after `maxMisses` frames.
 *  - Zero external dependencies and zero per-frame heap allocations in hot methods.
 */

const NO_OPTS = Object.freeze({});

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
