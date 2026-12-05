/**
 * AS1 — Lucky frames (`src/array/lucky.js`, flag `luckyFrames`, default off).
 *
 * Astronomy's "lucky imaging": only spend effort on the frames where the mount was steadiest. Here the
 * mount is the gyro. For ladder labels (bars horizontal, scan vertical) pan smears ALONG the bars and is
 * harmless; tilt smears ACROSS the bars and kills the read. The general rule uses the scan angle, so picket
 * labels and planeRefine's tilted boxes are handled the same way.
 *
 * Two decisions, both main-thread, both zero-allocation (state and scratch preallocated):
 *  1. Frame level (replaces the fixed B1 skip when the flag is on): defer a frame whose across-bar smear is
 *     above LUCKY_DEFER_MODULES when the gyro says the next frame will be clearly sharper (tilt decelerating,
 *     e.g. the bottom of a dip), or skip it outright when the smear is above LUCKY_HOPELESS_MODULES. Both are
 *     bounded (at most LUCKY_MAX_DEFER / LUCKY_MAX_HOPELESS frames in a row) so a steady tilt never starves
 *     the decoder. Point: a 4K frame keeps the A53 worker busy for ~2-3 camera frames, so decoding a smeared
 *     frame is what makes the sharp frame behind it get dropped.
 *  2. Per predicted tote: compute each predicted RoI's own across-bar smear (pan/tilt translation plus the
 *     roll component at that box's radius, along that box's scan angle), drop boxes that are hopeless unless
 *     the tote is about to leave the frame, and order the rest sharpest first.
 *
 * Thresholds come from real 4K crops (grid-3x3 3840, grid-2x4 2160) blurred across the bars with a box PSF
 * plus sigma-3 noise: decode rate 1.00 at <= 0.5 module, 0.67 at 1, 0.20 at 1.5-2, 0.00 at >= 2.5 modules.
 */

const DEG = Math.PI / 180;

/** Smear (modules) above which a frame is worth deferring if a sharper one is predicted. */
export const LUCKY_DEFER_MODULES = 1.2;
/** Smear (modules) above which a frame / box is not worth decoding at all (0 of 37 blurred crops read at >= 2.5). */
export const LUCKY_HOPELESS_MODULES = 2.5;
/** Next-frame across rate must fall below this fraction of the current one to count as "sharper soon". */
export const LUCKY_DECEL_RATIO = 0.8;
/** Max consecutive frames deferred while waiting for a sharper one (~100 ms at 30 fps). */
export const LUCKY_MAX_DEFER = 3;
/** Max consecutive hopeless frames skipped before one is let through anyway (blur model / exposure guard). */
export const LUCKY_MAX_HOPELESS = 6;
/** Look-ahead (frame intervals) for "this tote is about to leave the frame, decode it now". */
export const LUCKY_EXIT_FRAMES = 2;

export function createLuckyState(maxRects = 16) {
  return {
    lastRate: -1, // across-bar angular rate, deg/s (abs)
    lastT: 0,
    dRate: 0, // EMA d(rate)/dt, deg/s^2
    frameDtMs: 33.3, // EMA of the frame interval
    predRate: 0, // predicted rate one frame ahead
    deferRun: 0,
    hopelessRun: 0,
    decision: 0, // 0 send, 1 deferred (sharper soon), 2 hopeless skip, 3 forced send after a run
    // counters for the debug HUD
    nSent: 0,
    nDeferred: 0,
    nHopeless: 0,
    nForced: 0,
    nRoiDropped: 0,
    nRoiReordered: 0,
    roiBlur: new Float32Array(maxRects),
    tmp5: new Float32Array(5),
  };
}

export function resetLucky(st) {
  st.lastRate = -1; st.dRate = 0; st.deferRun = 0; st.hopelessRun = 0; st.decision = 0;
}

/** Feed the across-bar angular rate (deg/s, abs) at frame time `tMs`. */
export function luckyUpdateRate(st, rateDps, tMs) {
  const r = rateDps > 0 ? rateDps : 0;
  if (st.lastRate >= 0) {
    let dt = tMs - st.lastT;
    if (dt > 4 && dt < 250) {
      st.frameDtMs += 0.2 * (dt - st.frameDtMs);
      const d = ((r - st.lastRate) * 1000) / dt;
      st.dRate += 0.6 * (d - st.dRate);
    } else if (dt >= 250) {
      st.dRate = 0;
    }
  }
  st.lastRate = r;
  st.lastT = tMs;
  const p = r + (st.dRate * st.frameDtMs) / 1000;
  st.predRate = p > 0 ? p : 0;
  return st.predRate;
}

/**
 * Frame-level decision for the current smear `modules` (along the scan axis, i.e. across the bars).
 * @returns {number} 0 send, 1 defer (sharper frame predicted), 2 skip (hopeless), 3 send (forced after a run)
 */
export function luckyFrameDecision(st, modules) {
  let dec = 0;
  if (modules > LUCKY_HOPELESS_MODULES) {
    if (st.hopelessRun < LUCKY_MAX_HOPELESS) { dec = 2; st.hopelessRun++; } else { dec = 3; st.hopelessRun = 0; }
    st.deferRun = 0;
  } else if (modules > LUCKY_DEFER_MODULES && st.lastRate > 0 && st.predRate < LUCKY_DECEL_RATIO * st.lastRate) {
    if (st.deferRun < LUCKY_MAX_DEFER) { dec = 1; st.deferRun++; } else { dec = 3; st.deferRun = 0; }
    st.hopelessRun = 0;
  } else {
    st.deferRun = 0;
    st.hopelessRun = 0;
  }
  st.decision = dec;
  if (dec === 0) st.nSent++;
  else if (dec === 1) st.nDeferred++;
  else if (dec === 2) st.nHopeless++;
  else st.nForced++;
  return dec;
}

/**
 * Per-box pass over stride-5 `[cx, cy, w, h, thetaDeg]` predicted RoIs (in place).
 * `p`: { wPanDps, wPitchDps, wRollDps, exposureSec, focalLengthPx, frameW, frameH, padLen, labelModules } (reused object).
 * Drops boxes whose own smear is hopeless unless they are about to leave the frame, sorts the rest sharpest first.
 * @returns {number} new box count
 */
export function luckyFilterRois(st, rects, count, p) {
  const n = count < st.roiBlur.length ? count : st.roiBlur.length;
  if (n <= 0) return 0;
  const exp = p.exposureSec > 0 ? p.exposureSec : 1 / 60;
  const f = p.focalLengthPx;
  const vx = f * p.wPanDps * DEG; // image px/s from pan (u) and tilt (v), as in blur.js
  const vy = f * p.wPitchDps * DEG;
  const wr = Math.abs(p.wRollDps * DEG);
  const cx0 = p.frameW * 0.5;
  const cy0 = p.frameH * 0.5;
  const padLen = p.padLen > 0 ? p.padLen : 1.35;
  const mods = p.labelModules > 0 ? p.labelModules : 176;
  const look = (LUCKY_EXIT_FRAMES * st.frameDtMs) / 1000;
  const blur = st.roiBlur;
  let k = 0;
  for (let i = 0; i < n; i++) {
    const o = i * 5;
    const cx = rects[o]; const cy = rects[o + 1]; const w = rects[o + 2]; const h = rects[o + 3];
    const th = rects[o + 4] * DEG;
    const sx = Math.cos(th); const sy = Math.sin(th);
    const rx = cx - cx0; const ry = cy - cy0;
    // roll moves a point at radius r perpendicular to its radius; take its scan-axis share
    const rollPx = wr * Math.abs(-ry * sx + rx * sy);
    const acrossPx = (Math.abs(vx * sx + vy * sy) + rollPx) * exp;
    const ppm = (w > h ? w : h) / padLen / mods;
    const m = ppm > 0 ? acrossPx / ppm : 0;
    // about to leave the frame? (image speed x look-ahead reaches the nearest edge)
    const speed = Math.sqrt(vx * vx + vy * vy) + wr * Math.sqrt(rx * rx + ry * ry);
    const reach = speed * look;
    let edge = cx; if (p.frameW - cx < edge) edge = p.frameW - cx;
    if (cy < edge) edge = cy; if (p.frameH - cy < edge) edge = p.frameH - cy;
    if (m > LUCKY_HOPELESS_MODULES && reach < edge) { st.nRoiDropped++; continue; }
    if (k !== i) { const q = k * 5; for (let j = 0; j < 5; j++) rects[q + j] = rects[o + j]; }
    blur[k] = m;
    k++;
  }
  // insertion sort, sharpest first (k <= 16)
  const t = st.tmp5;
  let moved = 0;
  for (let i = 1; i < k; i++) {
    const bi = blur[i];
    if (!(bi < blur[i - 1])) continue;
    for (let j = 0; j < 5; j++) t[j] = rects[i * 5 + j];
    let j = i - 1;
    while (j >= 0 && blur[j] > bi) {
      blur[j + 1] = blur[j];
      for (let c = 0; c < 5; c++) rects[(j + 1) * 5 + c] = rects[j * 5 + c];
      j--;
    }
    blur[j + 1] = bi;
    for (let c = 0; c < 5; c++) rects[(j + 1) * 5 + c] = t[c];
    moved = 1;
  }
  if (moved) st.nRoiReordered++;
  return k;
}
