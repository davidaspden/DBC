/**
 * P10 — Standoff Estimator & Stand-Back / Close Range Mode Tracker (`src/motion/range.js`).
 *
 * Pre-allocated, zero-allocation hot-path tracker that:
 *  1. Estimates camera-to-wall standoff distance `D` (inches) from Stage 1 RoI cluster stats
 *     (`clusterCount`, `medianLabelLenPx`) via `D = f_px * labelLengthIn / medianLabelLenPx`,
 *     switching to exact `D = f_px * pitchIn / pitchPx` whenever a locked lattice pitch is
 *     supplied.
 *  2. Runs a hysteresis + dwell state machine between `'standback'` and `'close'`:
 *       - Enters `'close'` below `closeEnterIn` (~20 in).
 *       - Enters `'standback'` above `standbackEnterIn` (~28 in).
 *       - Holds current mode inside `[20, 28]` in (zero flapping).
 *       - Requires `dwellFrames` (default 5) consecutive frames before switching on cluster
 *         estimates, while allowing a locked lattice standoff to override immediately.
 *  3. Exposes `shouldRunFlowInMode(mode, predShiftDs, gyroRateDps, opts)` to gate optical
 *     flow safely in `'standback'` vs `'close'` modes.
 */

import { FC_PROFILE } from '../array/config.js';
import { MAX_ROI_CLUSTERS } from '../worker/roi.js';
import { SEARCH_RADIUS } from '../worker/flow.js';
import { computeFocalLengthPx } from './seed.js';

export const DEFAULT_CLOSE_ENTER_IN = 20;
export const DEFAULT_STANDBACK_ENTER_IN = 28;
export const DEFAULT_DWELL_FRAMES = 5;
export const DEFAULT_CLOSE_MAX_GYRO_DPS = 10;
export const DEFAULT_STANDBACK_MAX_WIDTH_FRAC = 0.35;

/**
 * Insertion-sort median over `n` floats in `buf[0..n-1]` (in-place, zero allocations).
 */
function medianInPlace(buf, n) {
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
  if ((n & 1) === 1) return buf[mid];
  return 0.5 * (buf[mid - 1] + buf[mid]);
}

/**
 * Extracts `(clusterCount, medianLabelLenPx)` from a Stage 1 `roiState` (`src/worker/roi.js`)
 * into `outStats` using pre-allocated `sortBuf` (zero allocations).
 *
 * Subtracts `2 * padPx` added by `extractTopClusters()` (`padPx = activeShift >= 2 ? 24 : 16`)
 * so `medianLabelLenPx` reflects the unpadded barcode extent in full-res pixels.
 */
export function extractClusterStatsFromRoi(roiState, sortBuf, outStats) {
  if (!roiState || !(roiState.clusterCount > 0)) {
    outStats.clusterCount = 0;
    outStats.medianLabelLenPx = 0;
    return outStats;
  }

  const rawCount = roiState.clusterCount | 0;
  const maxN = rawCount < sortBuf.length ? rawCount : sortBuf.length;
  const shift = (roiState.activeShift | 0) > 0 ? (roiState.activeShift | 0) : (roiState.dsShift | 0);
  const padTotalPx = shift >= 2 ? 48 : 32; // 2 * padPx in src/worker/roi.js
  const majorLens = roiState.clusterMajorLen;
  const minorLens = roiState.clusterMinorLen || null;

  let valid = 0;
  for (let i = 0; i < maxN; i++) {
    const len = majorLens[i] - padTotalPx;
    if (len <= 4) continue;
    // Reject narrow perpendicular seam/rim clutter (e.g. tote bevels where minor >> major)
    if (minorLens !== null && minorLens[i] > len * 1.05) continue;
    sortBuf[valid++] = len;
  }

  outStats.clusterCount = valid;
  outStats.medianLabelLenPx = valid > 0 ? medianInPlace(sortBuf, valid) : 0;
  return outStats;
}

/**
 * Determines whether optical flow should run in the given range mode.
 *
 * - `'standback'`: always `true` when `|predShiftDs| < 0.35 * dsWidth` (35% of downsampled width).
 * - `'close'`: `true` only when `|predShiftDs| <= searchRadiusDs` (default `SEARCH_RADIUS = 6`)
 *   AND `|gyroRateDps| < closeMaxGyroDps` (default `10` deg/s).
 *
 * @param {'standback' | 'close'} mode
 * @param {number} predShiftDs      Predicted shift magnitude (or signed shift) in ds-px
 * @param {number} gyroRateDps      Angular rate in deg/s
 * @param {{ dsWidth?: number, searchRadiusDs?: number, closeMaxGyroDps?: number }} [opts]
 * @returns {boolean}
 */
export function shouldRunFlowInMode(mode, predShiftDs, gyroRateDps, opts) {
  if (!Number.isFinite(predShiftDs) || !Number.isFinite(gyroRateDps)) return false;
  const absShift = predShiftDs < 0 ? -predShiftDs : predShiftDs;
  const absGyro = gyroRateDps < 0 ? -gyroRateDps : gyroRateDps;

  if (mode === 'standback') {
    const dsWidth = (opts && opts.dsWidth > 0) ? opts.dsWidth : 480;
    return absShift < dsWidth * DEFAULT_STANDBACK_MAX_WIDTH_FRAC;
  }

  if (mode === 'close') {
    const searchRadiusDs = (opts && opts.searchRadiusDs > 0) ? opts.searchRadiusDs : SEARCH_RADIUS;
    const maxGyroDps = (opts && opts.closeMaxGyroDps > 0)
      ? opts.closeMaxGyroDps
      : DEFAULT_CLOSE_MAX_GYRO_DPS;
    return absShift <= searchRadiusDs && absGyro < maxGyroDps;
  }

  return false;
}

/**
 * Creates a zero-allocation standoff estimator & stand-back/close range mode tracker.
 *
 * @param {object} [opts]
 */
export function createRangeModeTracker(opts) {
  const cfg = opts || {};
  const defaultFrameW = cfg.frameW > 0 ? cfg.frameW : 1920;
  const defaultFrameH = cfg.frameH > 0 ? cfg.frameH : 1080;
  const defaultHfovDeg = cfg.hfovDeg > 0 ? cfg.hfovDeg : 70.7;

  const closeEnterIn = cfg.closeEnterIn > 0 ? cfg.closeEnterIn : DEFAULT_CLOSE_ENTER_IN;
  const standbackEnterIn = cfg.standbackEnterIn > closeEnterIn
    ? cfg.standbackEnterIn
    : DEFAULT_STANDBACK_ENTER_IN;
  const dwellFrames = (cfg.dwellFrames | 0) > 0 ? (cfg.dwellFrames | 0) : DEFAULT_DWELL_FRAMES;
  const minClusterLenPx = cfg.minClusterLenPx > 0 ? cfg.minClusterLenPx : 16;
  const minDistanceIn = cfg.minDistanceIn > 0 ? cfg.minDistanceIn : 4;
  const maxDistanceIn = cfg.maxDistanceIn > minDistanceIn ? cfg.maxDistanceIn : 120;
  const emaAlpha = (cfg.emaAlpha > 0 && cfg.emaAlpha <= 1) ? cfg.emaAlpha : 1.0;
  const initialMode = cfg.initialMode === 'close' ? 'close' : 'standback';

  // Scalar float state in TypedArray (zero V8 closure-slot HeapNumber boxing)
  // fState: [0]=defaultFPx, [1]=labelLengthIn, [2]=pitchIn, [3]=distanceIn, [4]=rawDistanceIn
  const fState = new Float64Array(5);
  fState[0] = cfg.fPx > 0 ? cfg.fPx : computeFocalLengthPx(defaultFrameW, defaultFrameH, defaultHfovDeg);
  fState[1] = cfg.labelLengthIn > 0 ? cfg.labelLengthIn : FC_PROFILE.labelLenIn; // 3.5 in
  fState[2] = cfg.pitchIn > 0 ? cfg.pitchIn : FC_PROFILE.pitchXIn;               // 16 in
  fState[3] = cfg.initialDistanceIn > 0
    ? cfg.initialDistanceIn
    : (initialMode === 'close' ? 12 : 30);
  fState[4] = fState[3];

  // Pre-allocated median scratch & roi stats struct
  const sortBuf = new Float32Array(MAX_ROI_CLUSTERS);
  const roiStatsScratch = { clusterCount: 0, medianLabelLenPx: 0 };

  let mode = initialMode;
  let pendingMode = initialMode;
  let pendingDwell = 0;
  let hasEstimate = 0;
  let switchCount = 0;

  // Pre-allocated output struct (mutated in-place, zero allocations per update)
  const out = {
    mode: initialMode,       // 'standback' | 'close'
    distanceIn: fState[3],   // smoothed/active standoff estimate (inches)
    rawDistanceIn: fState[4],// unsmoothed current-frame standoff estimate (inches)
    source: 'hold',          // 'lattice' | 'cluster' | 'hold'
    clusterCount: 0,
    medianLabelLenPx: 0,
    pendingDwell: 0,
    switched: 0,             // 1 on the frame a mode transition occurred, else 0
    switchCount: 0,
    latticeOverride: 0,      // 1 if locked lattice standoff drove this frame
  };

  function clampDistance(d) {
    if (d < minDistanceIn) return minDistanceIn;
    if (d > maxDistanceIn) return maxDistanceIn;
    return d;
  }

  /**
   * Updates standoff estimate and range mode state machine for the current frame.
   * Mutates and returns pre-allocated `out` (strictly zero allocations).
   */
  function update(input) {
    const inp = input || null;
    const fPx = (inp && inp.fPx > 0) ? inp.fPx : fState[0];
    const labelLengthIn = (inp && inp.labelLengthIn > 0) ? inp.labelLengthIn : fState[1];
    const pitchIn = (inp && inp.pitchIn > 0) ? inp.pitchIn : fState[2];

    let clusterCount = 0;
    let medianLabelLenPx = 0;
    if (inp && inp.roiState) {
      extractClusterStatsFromRoi(inp.roiState, sortBuf, roiStatsScratch);
      clusterCount = roiStatsScratch.clusterCount;
      medianLabelLenPx = roiStatsScratch.medianLabelLenPx;
    } else if (inp) {
      clusterCount = (inp.clusterCount | 0) > 0 ? (inp.clusterCount | 0) : 0;
      medianLabelLenPx = inp.medianLabelLenPx > 0 ? inp.medianLabelLenPx : 0;
    }

    const hasLatticePitch = Boolean(inp && inp.pitchPx > 0 && inp.latticeLocked !== false);
    const hasLatticeDist = Boolean(inp && inp.latticeLocked && inp.latticeDistanceIn > 0);
    const latticeOverride = (hasLatticePitch || hasLatticeDist) ? 1 : 0;

    let source = 'hold';
    let rawD = fState[4];
    let switched = 0;

    if (latticeOverride === 1) {
      rawD = hasLatticeDist
        ? clampDistance(inp.latticeDistanceIn)
        : clampDistance((fPx * pitchIn) / inp.pitchPx);
      fState[4] = rawD;
      fState[3] = rawD;
      hasEstimate = 1;
      source = 'lattice';

      // Locked lattice standoff overrides hysteresis dwell immediately
      if (rawD < closeEnterIn && mode !== 'close') {
        mode = 'close';
        switched = 1;
        switchCount++;
      } else if (rawD > standbackEnterIn && mode !== 'standback') {
        mode = 'standback';
        switched = 1;
        switchCount++;
      }
      pendingMode = mode;
      pendingDwell = 0;
    } else if (clusterCount > 0 && medianLabelLenPx >= minClusterLenPx) {
      rawD = clampDistance((fPx * labelLengthIn) / medianLabelLenPx);
      fState[4] = rawD;
      if (hasEstimate === 0 || emaAlpha >= 1.0) {
        fState[3] = rawD;
      } else {
        fState[3] = fState[3] + emaAlpha * (rawD - fState[3]);
      }
      hasEstimate = 1;
      source = 'cluster';

      const estD = fState[3];
      let wantMode = mode;
      if (mode === 'standback' && estD < closeEnterIn) {
        wantMode = 'close';
      } else if (mode === 'close' && estD > standbackEnterIn) {
        wantMode = 'standback';
      }

      if (wantMode !== mode) {
        if (wantMode === pendingMode) {
          pendingDwell++;
        } else {
          pendingMode = wantMode;
          pendingDwell = 1;
        }
        if (pendingDwell >= dwellFrames) {
          mode = wantMode;
          pendingDwell = 0;
          switched = 1;
          switchCount++;
        }
      } else {
        pendingMode = mode;
        pendingDwell = 0;
      }
    } else {
      // No valid measurement this frame: hold mode and reset dwell streak
      pendingMode = mode;
      pendingDwell = 0;
    }

    out.mode = mode;
    out.distanceIn = fState[3];
    out.rawDistanceIn = fState[4];
    out.source = source;
    out.clusterCount = clusterCount;
    out.medianLabelLenPx = medianLabelLenPx;
    out.pendingDwell = pendingDwell;
    out.switched = switched;
    out.switchCount = switchCount;
    out.latticeOverride = latticeOverride;
    return out;
  }

  function shouldRunFlow(predShiftDs, gyroRateDps, flowOpts) {
    return shouldRunFlowInMode(mode, predShiftDs, gyroRateDps, flowOpts);
  }

  function setOptics(fPx, labelLengthIn, pitchIn) {
    if (fPx > 0) fState[0] = fPx;
    if (labelLengthIn > 0) fState[1] = labelLengthIn;
    if (pitchIn > 0) fState[2] = pitchIn;
  }

  function reset(nextMode) {
    mode = nextMode === 'close' ? 'close' : (nextMode === 'standback' ? 'standback' : initialMode);
    pendingMode = mode;
    pendingDwell = 0;
    hasEstimate = 0;
    switchCount = 0;
    fState[3] = mode === 'close' ? 12 : 30;
    fState[4] = fState[3];

    out.mode = mode;
    out.distanceIn = fState[3];
    out.rawDistanceIn = fState[4];
    out.source = 'hold';
    out.clusterCount = 0;
    out.medianLabelLenPx = 0;
    out.pendingDwell = 0;
    out.switched = 0;
    out.switchCount = 0;
    out.latticeOverride = 0;
  }

  return {
    update,
    shouldRunFlow,
    setOptics,
    reset,
    out,
  };
}
