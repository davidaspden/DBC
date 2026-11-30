/**
 * Array-page worker hints (`src/array/worker-hints.js`).
 *
 * Builds the optional per-frame inputs the scanner worker already understands but array.html never sent:
 *  - `lockedRects`     (P13 `skipLocked`) full-frame boxes around cells that are already READ
 *  - `predictedRois`   (P11 `predictRoi`) boxes around unread cells, decoded before the Top-K sweep
 *
 * Cell positions come from the same gyro projection as `mapper.predictLabelPixel` (same maths, but
 * written into pre-allocated typed arrays so nothing is allocated per frame). Main-thread code only.
 */

import { quatConjugate, quatRotateVec } from './orient.js?v=6';

export const MAX_HINT_CELLS = 16;

/** Pre-allocated hint buffers (one per page). */
export function createWorkerHints(maxCells = MAX_HINT_CELLS) {
  const n = maxCells | 0;
  return {
    maxCells: n,
    projU: new Float64Array(n),
    projV: new Float64Array(n),
    projLenPx: new Float64Array(n),
    projInFrame: new Uint8Array(n),
    predRects: new Float32Array(n * 5),
    predCount: 0,
    lockedRects: new Float32Array(n * 4),
    lockedCount: 0,
    qConj: new Float64Array(4),
    v3: new Float64Array(3),
  };
}

/**
 * Projects every cell centre into the frame for orientation `qRel` (mirrors `predictLabelPixel`).
 * @returns {number} number of cells whose centre lands inside the frame
 */
export function projectCells(hints, mapper, qRel, frameW, frameH) {
  const cfg = mapper.cfg;
  const stance = mapper.stance;
  const cells = mapper.getCells();
  const n = cells.length < hints.maxCells ? cells.length : hints.maxCells;
  const fPx = mapper.getFocalLengthPx(frameW, frameH);
  const v3 = hints.v3;
  quatConjugate(qRel, hints.qConj);
  let inFrame = 0;
  for (let i = 0; i < n; i++) {
    const cell = cells[i];
    const wx = (cell.cx - stance.px) / (stance.scaleX || 1);
    const wy = (cell.cy - stance.py) / (stance.scaleY || 1);
    const rxW = cfg.invertPan ? -wx : wx;
    const ryW = cfg.invertTilt ? -wy : wy;
    quatRotateVec(hints.qConj, rxW, ryW, -stance.d, v3);
    const camZ = -v3[2];
    hints.projInFrame[i] = 0;
    hints.projLenPx[i] = 0;
    if (camZ < 2.0) continue;
    const u = frameW * 0.5 + (v3[0] / camZ) * fPx;
    const v = frameH * 0.5 - (v3[1] / camZ) * fPx;
    const panRad = Math.atan2(wx, stance.d);
    const tiltRad = Math.atan2(wy, Math.hypot(wx, stance.d));
    const ct = Math.cos(tiltRad);
    hints.projU[i] = u;
    hints.projV[i] = v;
    hints.projLenPx[i] = (fPx * cfg.labelLenIn * ct * ct * Math.cos(panRad)) / Math.max(4, stance.d);
    if (u >= 0 && u <= frameW && v >= 0 && v <= frameH) {
      hints.projInFrame[i] = 1;
      inFrame++;
    }
  }
  return inFrame;
}

/** Scan angle the worker uses for a label orientation ('ladder' = vertical scan). */
export function scanThetaDeg(mapper) {
  return mapper.cfg.labelOrientation === 'picket' ? 0 : 90;
}

/**
 * Writes one stride-5 `[cx, cy, w, h, thetaDeg]` box for cell `i` at (u, v) into `out` at slot `k`.
 * Length along the scan is padded for quiet zones; width covers the label plus aim error.
 */
function writeRect5(out, k, u, v, lenPx, widthFrac, thetaDeg, padLen, padWidth) {
  const len = lenPx * padLen;
  const wid = lenPx * widthFrac * padWidth;
  const o = k * 5;
  out[o] = u;
  out[o + 1] = v;
  if (thetaDeg === 90) {
    out[o + 2] = wid;
    out[o + 3] = len;
  } else {
    out[o + 2] = len;
    out[o + 3] = wid;
  }
  out[o + 4] = thetaDeg;
}

/**
 * P11: boxes around in-frame cells whose state is EMPTY (0) or MISSING (4), from the last `projectCells`.
 * @param {Uint8Array} cellStates - `mapper.getCellStateSnapshot` codes
 * @returns {number} predicted box count
 */
export function fillPredictedRois(hints, mapper, cellStates, frameW, frameH, opts = null) {
  const padLen = opts && opts.padLen > 0 ? opts.padLen : 1.35;
  const padWidth = opts && opts.padWidth > 0 ? opts.padWidth : 1.6;
  const widthFrac = mapper.cfg.labelWidthIn / mapper.cfg.labelLenIn;
  const theta = scanThetaDeg(mapper);
  const n = mapper.getCells().length < hints.maxCells ? mapper.getCells().length : hints.maxCells;
  let k = 0;
  for (let i = 0; i < n; i++) {
    if (hints.projInFrame[i] === 0) continue;
    const s = cellStates[i];
    if (s !== 0 && s !== 4) continue;
    if (!(hints.projLenPx[i] > 4)) continue;
    writeRect5(hints.predRects, k, hints.projU[i], hints.projV[i], hints.projLenPx[i], widthFrac, theta, padLen, padWidth);
    k++;
  }
  hints.predCount = k;
  return k;
}

/**
 * P13: `[x0, y0, x1, y1]` boxes around in-frame cells already READ (state 1), from the last `projectCells`.
 * Boxes are a little larger than the label so a Top-K cluster centre on that label falls inside.
 * @returns {number} locked box count
 */
export function fillLockedRects(hints, mapper, cellStates, frameW, frameH, opts = null) {
  const pad = opts && opts.pad > 0 ? opts.pad : 0.6;
  const widthFrac = mapper.cfg.labelWidthIn / mapper.cfg.labelLenIn;
  const ladder = scanThetaDeg(mapper) === 90;
  const n = mapper.getCells().length < hints.maxCells ? mapper.getCells().length : hints.maxCells;
  const out = hints.lockedRects;
  let k = 0;
  for (let i = 0; i < n; i++) {
    if (hints.projInFrame[i] === 0 || cellStates[i] !== 1) continue;
    const len = hints.projLenPx[i];
    if (!(len > 4)) continue;
    const halfAlong = len * pad;
    const halfAcross = len * widthFrac * pad;
    const hx = ladder ? halfAcross : halfAlong;
    const hy = ladder ? halfAlong : halfAcross;
    const o = k * 4;
    out[o] = hints.projU[i] - hx;
    out[o + 1] = hints.projV[i] - hy;
    out[o + 2] = hints.projU[i] + hx;
    out[o + 3] = hints.projV[i] + hy;
    k++;
  }
  hints.lockedCount = k;
  return k;
}
