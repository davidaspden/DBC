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

// ============================================================================
// P14 (`latticePredict`) on the array page: gyro-carried lock positions
//
// When a cell is decoded we store where it really was versus where the gyro projection put it
// (the residual: zero error, stance error, sensor lag). For ~1 s the cell's current pixel position is
// carried as `projection now + residual`. With >= 3 carried locks the P14 lattice is fitted on them and
// gives boxes for unread cells; otherwise unread boxes are the gyro projection shifted by the mean
// residual. Everything lives in pre-allocated arrays.
// ============================================================================

/**
 * @param {object} mapper  pan mapper (cols/rows/pitch)
 * @param {{createLatticePredictor: Function}|null} predictModule  src/motion/predict.js (optional)
 */
export function createLockCarry(mapper, predictModule = null, maxCells = MAX_HINT_CELLS) {
  const n = maxCells;
  const cfg = mapper.cfg;
  const lattice = predictModule && typeof predictModule.createLatticePredictor === 'function' && n <= 32
    ? predictModule.createLatticePredictor({
        cols: cfg.cols,
        rows: cfg.rows,
        wallConfig: { pitchXIn: cfg.pitchXIn, pitchYIn: cfg.pitchYIn, expectedScanDeg: scanThetaDeg(mapper) },
      })
    : null;
  return {
    cols: cfg.cols,
    rows: cfg.rows,
    pitchXIn: cfg.pitchXIn,
    pitchYIn: cfg.pitchYIn,
    labelOrientation: cfg.labelOrientation,
    ttlMs: 1000,
    resU: new Float64Array(n),
    resV: new Float64Array(n),
    tObsMs: new Float64Array(n).fill(-Infinity),
    lattice,
    cellCx: new Float32Array(n),
    cellCy: new Float32Array(n),
    cellW: new Float32Array(n),
    cellH: new Float32Array(n),
    cellTheta: new Float32Array(n),
    latticeParams: { lockedMask: 0, cellCx: null, cellCy: null, cellW: null, cellH: null, cellThetaDeg: null, frameW: 0, frameH: 0 },
    lastMode: 0, // 0 none, 1 gyro projection, 2 residual-shifted, 3 lattice
  };
}

/** True when `carry` was built for the mapper's current grid (else rebuild it). */
export function lockCarryMatches(carry, mapper) {
  const c = mapper.cfg;
  return !!carry && carry.cols === c.cols && carry.rows === c.rows && carry.pitchXIn === c.pitchXIn &&
    carry.pitchYIn === c.pitchYIn && carry.labelOrientation === c.labelOrientation;
}

/** Clears carried locks (wall reset / re-zero). */
export function resetLockCarry(carry) {
  carry.tObsMs.fill(-Infinity);
}

/**
 * Records a decoded cell's image centre. `hints` must hold the projection for that frame's quaternion.
 */
export function recordLockObservation(hints, carry, cell, u, v, tMs) {
  if (cell < 0 || cell >= carry.tObsMs.length || cell >= hints.projU.length) return;
  if (!(Number.isFinite(u) && Number.isFinite(v)) || hints.projLenPx[cell] <= 0) return;
  carry.resU[cell] = u - hints.projU[cell];
  carry.resV[cell] = v - hints.projV[cell];
  carry.tObsMs[cell] = tMs;
}

/**
 * P11 boxes for unread cells using carried locks (see above). `hints` must hold the projection for now.
 * @returns {number} rects written to hints.predRects (stride 5)
 */
export function fillCarriedRois(hints, carry, mapper, cellStates, nowMs, frameW, frameH, opts = null) {
  const padLen = opts && opts.padLen > 0 ? opts.padLen : 1.35;
  const padWidth = opts && opts.padWidth > 0 ? opts.padWidth : 1.6;
  const cfg = mapper.cfg;
  const nCells = Math.min(cfg.rows * cfg.cols, hints.maxCells, carry.tObsMs.length);
  const theta = scanThetaDeg(mapper);
  const widthFrac = cfg.labelLenIn > 0 ? cfg.labelWidthIn / cfg.labelLenIn : 0.5;
  const ttl = carry.ttlMs;
  let mask = 0;
  let nFresh = 0;
  let sumU = 0;
  let sumV = 0;
  for (let i = 0; i < nCells; i++) {
    if (hints.projLenPx[i] > 0 && nowMs - carry.tObsMs[i] <= ttl && nowMs >= carry.tObsMs[i]) {
      const len = hints.projLenPx[i];
      carry.cellCx[i] = hints.projU[i] + carry.resU[i];
      carry.cellCy[i] = hints.projV[i] + carry.resV[i];
      // ladder: label length runs vertically in the image
      carry.cellW[i] = theta === 90 ? len * widthFrac : len;
      carry.cellH[i] = theta === 90 ? len : len * widthFrac;
      carry.cellTheta[i] = theta;
      mask |= 1 << i;
      nFresh++;
      sumU += carry.resU[i];
      sumV += carry.resV[i];
    }
  }
  let k = 0;
  const out = hints.predRects;
  const lat = carry.lattice;
  if (lat && nFresh >= 3) {
    const p = carry.latticeParams;
    p.lockedMask = mask;
    p.cellCx = carry.cellCx;
    p.cellCy = carry.cellCy;
    p.cellW = carry.cellW;
    p.cellH = carry.cellH;
    p.cellThetaDeg = carry.cellTheta;
    p.frameW = frameW;
    p.frameH = frameH;
    lat.update(p);
    if (lat.trusted) {
      const src = lat.outRects;
      for (let j = 0; j < lat.predCount && k < hints.maxCells; j++) {
        const idx = lat.outCellIdx[j];
        const s = cellStates[idx];
        if (s !== 0 && s !== 4) continue;
        const len = hints.projLenPx[idx] > 0 ? hints.projLenPx[idx] : Math.max(src[j * 5 + 2], src[j * 5 + 3]);
        writeRect5(out, k, src[j * 5], src[j * 5 + 1], len, widthFrac, theta, padLen, padWidth);
        k++;
      }
      hints.predCount = k;
      carry.lastMode = 3;
      return k;
    }
  }
  const du = nFresh > 0 ? sumU / nFresh : 0;
  const dv = nFresh > 0 ? sumV / nFresh : 0;
  for (let i = 0; i < nCells && k < hints.maxCells; i++) {
    const s = cellStates[i];
    if (s !== 0 && s !== 4) continue;
    if (hints.projLenPx[i] <= 0) continue;
    const u = hints.projU[i] + du;
    const v = hints.projV[i] + dv;
    if (u < 0 || u > frameW || v < 0 || v > frameH) continue;
    writeRect5(out, k, u, v, hints.projLenPx[i], widthFrac, theta, padLen, padWidth);
    k++;
  }
  hints.predCount = k;
  carry.lastMode = nFresh > 0 ? 2 : 1;
  return k;
}
