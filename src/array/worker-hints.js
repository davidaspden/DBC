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

import { quatConjugate, quatRotateVec } from './orient.js?v=16';
import { createPoseFitter } from './plane-pose.js?v=14';

export const MAX_HINT_CELLS = 16;
/** Start..Stop bar extent as a fraction of the printed label length (156 of 176 modules; quiet zones excluded). */
export const CODE_FRAC = 156 / 176;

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
function writeRect5(out, k, u, v, lenPx, widthFrac, thetaDeg, padLen, padWidth, ladder) {
  const len = lenPx * padLen;
  const wid = lenPx * widthFrac * padWidth;
  const o = k * 5;
  out[o] = u;
  out[o + 1] = v;
  // `ladder` (optional) says the label length runs vertically even when `thetaDeg` is a tilted 90 (plane stage)
  if (ladder === undefined ? thetaDeg === 90 : ladder) {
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
  const wallX = new Float64Array(n);
  const wallY = new Float64Array(n);
  const halfC = (cfg.cols - 1) * 0.5;
  const halfR = (cfg.rows - 1) * 0.5;
  for (let i = 0; i < n && i < cfg.rows * cfg.cols; i++) {
    wallX[i] = ((i % cfg.cols) - halfC) * cfg.pitchXIn;
    wallY[i] = (halfR - ((i / cfg.cols) | 0)) * cfg.pitchYIn;
  }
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
    labelLenIn: cfg.labelLenIn,
    labelWidthIn: cfg.labelWidthIn,
    // P19 (`planeRefine`): set by the page each frame from the flag; off = byte-for-byte the P14 behaviour
    planeRefine: false,
    cellWallX: wallX,
    cellWallY: wallY,
    epHx: new Float64Array(n), // half start->stop vector at lock time (toward larger v for ladder / larger u for picket)
    epHy: new Float64Array(n),
    epLenPx: new Float64Array(n), // gyro projLenPx at lock time (scales the half vector as the label grows/shrinks)
    epOk: new Uint8Array(n),
    plane: createPlaneScratch(n),
    planeRmsPx: -1,
    planeLocks: 0,
    planeSpanPx: 0,
    planeFailMask: -1,
    planeFitMask: -1,
    meanRes: new Float64Array(2),
    cellCx: new Float32Array(n),
    cellCy: new Float32Array(n),
    cellW: new Float32Array(n),
    cellH: new Float32Array(n),
    cellTheta: new Float32Array(n),
    latticeParams: { lockedMask: 0, cellCx: null, cellCy: null, cellW: null, cellH: null, cellThetaDeg: null, frameW: 0, frameH: 0 },
    lastMode: 0, // 0 none, 1 gyro projection, 2 residual-shifted, 3 lattice (affine), 4 plane (projective, P19)
  };
}

/** True when `carry` was built for the mapper's current grid (else rebuild it). */
export function lockCarryMatches(carry, mapper) {
  const c = mapper.cfg;
  return !!carry && carry.cols === c.cols && carry.rows === c.rows && carry.pitchXIn === c.pitchXIn &&
    carry.pitchYIn === c.pitchYIn && carry.labelOrientation === c.labelOrientation &&
    carry.labelLenIn === c.labelLenIn && carry.labelWidthIn === c.labelWidthIn;
}

/** Clears carried locks (wall reset / re-zero). */
export function resetLockCarry(carry) {
  carry.tObsMs.fill(-Infinity);
  carry.epOk.fill(0);
  carry.planeFailMask = -1;
  carry.planeFitMask = -1;
  carry.plane.fitter.reset();
}

/**
 * Records a decoded cell's image centre. `hints` must hold the projection for that frame's quaternion.
 */
export function recordLockObservation(hints, carry, cell, u, v, tMs, x0, y0, x1, y1) {
  if (cell < 0 || cell >= carry.tObsMs.length || cell >= hints.projU.length) return;
  if (!(Number.isFinite(u) && Number.isFinite(v)) || hints.projLenPx[cell] <= 0) return;
  carry.resU[cell] = u - hints.projU[cell];
  carry.resV[cell] = v - hints.projV[cell];
  carry.tObsMs[cell] = tMs;
  carry.planeFailMask = -1; // a new observation re-opens a failed plane fit
  // P19: carry the decodeAnchor start/stop endpoints (worker detection `x0,y0,x1,y1`, full-frame px) as a half vector
  carry.epOk[cell] = 0;
  if (x0 === undefined || y0 === undefined || x1 === undefined || y1 === undefined) return;
  let hx = (x1 - x0) * 0.5;
  let hy = (y1 - y0) * 0.5;
  if (!(Number.isFinite(hx) && Number.isFinite(hy))) return;
  // orient toward larger v (ladder: top -> bottom) or larger u (picket: left -> right)
  if (carry.labelOrientation === 'picket' ? hx < 0 : hy < 0) { hx = -hx; hy = -hy; }
  const span = 2 * Math.hypot(hx, hy);
  const expect = hints.projLenPx[cell] * CODE_FRAC;
  // the anchor span must look like a start..stop code span for the projected size, else it is junk (or telescoped/zoomed)
  if (!(span > 0.3 * expect && span < 1.8 * expect)) return;
  carry.epHx[cell] = hx;
  carry.epHy[cell] = hy;
  carry.epLenPx[cell] = hints.projLenPx[cell];
  carry.epOk[cell] = 1;
}

// ---------------------------------------------------------------------------
// P19 (`planeRefine`): corner-first progressive plane fit
//
// Stage by what the carried locks span (cells, from the locked bounding box):
//   1-2 locks                      gyro projection + mean residual shift          lastMode 2
//   3+ locks, bunched              P14 affine lattice, immediate neighbours only  lastMode 3
//   3+ locks, spanning (see wide)  projective plane from ALL start/stop ends      lastMode 4
// The plane is refitted on every frame from every carried lock, so each new lock tightens it. Every
// guard failure falls back one stage down (4 -> 3 -> 2) without ever emitting a wild box.
// ---------------------------------------------------------------------------

const PLANE_RMS_FRAC = 0.45; // endpoint RMS must stay below this x mean start..stop span
const PLANE_Z_MIN = 0.1; // camera depth of every projected point relative to the locked centroid (> 0.1x, < 10x)
const PLANE_SCALE_MIN = 0.35; // projected label length vs mean locked label length
const PLANE_SCALE_MAX = 2.8;
const PLANE_THETA_TOL_DEG = 40; // projected centreline vs nominal scan angle
const RAD2DEG = 180 / Math.PI;

function createPlaneScratch(n) {
  const m = 2 * n;
  return {
    fitter: createPoseFitter(m),
    wx: new Float64Array(m),
    wy: new Float64Array(m),
    iu: new Float64Array(m),
    iv: new Float64Array(m),
    cell: new Int32Array(n), // cell index of each used label
    use: new Uint8Array(n),
    err: new Float64Array(n), // per-label endpoint RMS
    pj: new Float64Array(2),
    pj2: new Float64Array(2),
    pj3: new Float64Array(2),
    zRef: 1,
  };
}

/**
 * Fits the plane homography (wall inches -> frame px) from the carried endpoints of the labels flagged in
 * `plane.use` (all of `plane.cell[0..nLab)`). Returns the endpoint RMS in px, or -1 on any degeneracy.
 */
function fitPlaneOnce(carry, hints, nLab, frameW, frameH, f0) {
  const pl = carry.plane;
  const ladder = carry.labelOrientation !== 'picket';
  const halfCode = 0.5 * carry.labelLenIn * CODE_FRAC;
  let m = 0;
  let nUse = 0;
  let spanUsed = 0;
  for (let k = 0; k < nLab; k++) {
    if (pl.use[k] === 0) continue;
    const i = pl.cell[k];
    let sc = hints.projLenPx[i] / carry.epLenPx[i];
    if (!(sc > 0.5)) sc = 0.5;
    else if (sc > 2) sc = 2;
    const hx = carry.epHx[i] * sc;
    const hy = carry.epHy[i] * sc;
    const cx = carry.cellCx[i];
    const cy = carry.cellCy[i];
    const wx = carry.cellWallX[i];
    const wy = carry.cellWallY[i];
    // start/top end is `centre - half`, stop/bottom end is `centre + half`
    pl.iu[m] = cx - hx; pl.iv[m] = cy - hy;
    pl.wx[m] = ladder ? wx : wx - halfCode;
    pl.wy[m] = ladder ? wy + halfCode : wy;
    m++;
    pl.iu[m] = cx + hx; pl.iv[m] = cy + hy;
    pl.wx[m] = ladder ? wx : wx + halfCode;
    pl.wy[m] = ladder ? wy - halfCode : wy;
    m++;
    spanUsed += 2 * Math.hypot(hx, hy);
    nUse++;
  }
  if (nUse < 3) return -1;
  const fitter = pl.fitter;
  let labMask = 0;
  for (let k = 0; k < nLab; k++) if (pl.use[k] !== 0) labMask |= 1 << pl.cell[k];
  const cold = labMask !== carry.planeFitMask; // label set changed: also try the start grid
  const rms = fitter.fit(pl.wx, pl.wy, pl.iu, pl.iv, m, frameW * 0.5, frameH * 0.5, f0, cold);
  carry.planeFitMask = labMask;
  if (!(rms >= 0) || !Number.isFinite(rms)) return -1;
  // every correspondence in front of the camera at a sane depth relative to the locked centroid
  let mx = 0;
  let my = 0;
  for (let j = 0; j < m; j++) { mx += pl.wx[j]; my += pl.wy[j]; }
  const zC = fitter.project(mx / m, my / m, pl.pj, 0);
  if (!(zC > 1)) return -1;
  pl.zRef = zC;
  for (let j = 0; j < m; j++) {
    const z = fitter.project(pl.wx[j], pl.wy[j], pl.pj, 0);
    if (!(z > PLANE_Z_MIN * zC && z < zC / PLANE_Z_MIN)) return -1;
  }
  // per-label endpoint residuals (for leave-one-out) while checking the RMS bound
  for (let k = 0, q = 0; k < nLab; k++) {
    if (pl.use[k] === 0) { pl.err[k] = 0; continue; }
    let e = 0;
    for (let t = 0; t < 2; t++, q++) {
      fitter.project(pl.wx[q], pl.wy[q], pl.pj, 0);
      const du = pl.pj[0] - pl.iu[q];
      const dv = pl.pj[1] - pl.iv[q];
      e += du * du + dv * dv;
    }
    pl.err[k] = Math.sqrt(e * 0.5);
  }
  carry.planeSpanPx = spanUsed / nUse;
  carry.planeLocks = nUse;
  if (!(rms <= PLANE_RMS_FRAC * carry.planeSpanPx)) return -(rms + 2); // < -2: fit ran but the residual guard failed
  return rms;
}

/** True when the labels flagged in `plane.use` span enough of the wall for a projective plane (cells, not px). */
function planeSpans(carry, nLab, cols) {
  const pl = carry.plane;
  let r0 = 1e9; let r1 = -1; let c0 = 1e9; let c1 = -1; let n = 0;
  for (let k = 0; k < nLab; k++) {
    if (pl.use[k] === 0) continue;
    const r = (pl.cell[k] / cols) | 0;
    const c = pl.cell[k] % cols;
    if (r < r0) r0 = r;
    if (r > r1) r1 = r;
    if (c < c0) c0 = c;
    if (c > c1) c1 = c;
    n++;
  }
  if (n < 3) return false;
  const cs = c1 - c0;
  const rs = r1 - r0;
  return (cs >= 2 && rs >= 1) || (rs >= 2 && cs >= 1) || (n >= 4 && cs >= 1 && rs >= 1);
}

/**
 * Plane stage. Returns the box count (>= 0) when the plane was trusted, -1 to fall back.
 * `fresh` is the bit mask of carried locks, `bb*` their bounding box in grid cells.
 */
function fillPlaneRois(hints, carry, mapper, cellStates, fresh, minR, maxR, minC, maxC, frameW, frameH, padLen, padWidth) {
  const cfg = mapper.cfg;
  const pl = carry.plane;
  // endpoint-bearing locks
  let nLab = 0;
  for (let i = 0; i < carry.tObsMs.length; i++) {
    if ((fresh & (1 << i)) !== 0 && carry.epOk[i] === 1) {
      pl.cell[nLab] = i;
      pl.use[nLab] = 1;
      nLab++;
    }
  }
  if (nLab < 3) return -1;
  if (!planeSpans(carry, nLab, cfg.cols)) return -1;
  // a fit that already failed for exactly these labels is not retried (cold starts are the costly part)
  let labMask = 0;
  for (let k = 0; k < nLab; k++) labMask |= 1 << pl.cell[k];
  if (carry.planeFailMask === labMask) return -1;
  const f0 = mapper.getFocalLengthPx(frameW, frameH);
  let rms = fitPlaneOnce(carry, hints, nLab, frameW, frameH, f0);
  if (rms < -2 && nLab >= 4) {
    // residual guard failed: one outlier label (telescoped tote, bad anchor)? Refit without each label in turn, keep the
    // leave-one-out set that passes with the lowest RMS (the largest residual is not reliable: the plane spreads it).
    let bestK = -1;
    let bestRms = Infinity;
    for (let k = 0; k < nLab; k++) {
      pl.use[k] = 0;
      if (planeSpans(carry, nLab, cfg.cols)) {
        const r = fitPlaneOnce(carry, hints, nLab, frameW, frameH, f0);
        if (r >= 0 && r < bestRms) { bestRms = r; bestK = k; }
      }
      pl.use[k] = 1;
    }
    if (bestK >= 0) {
      pl.use[bestK] = 0;
      rms = fitPlaneOnce(carry, hints, nLab, frameW, frameH, f0);
    }
  }
  if (!(rms >= 0)) {
    carry.planeRmsPx = -1;
    carry.planeFailMask = labMask;
    pl.fitter.warm = false;
    return -1;
  }
  carry.planeRmsPx = rms;

  const ladder = carry.labelOrientation !== 'picket';
  const theta0 = ladder ? 90 : 0;
  const halfCode = 0.5 * carry.labelLenIn * CODE_FRAC;
  const widthFrac = cfg.labelLenIn > 0 ? cfg.labelWidthIn / cfg.labelLenIn : 0.5;
  const refLen = carry.planeSpanPx / CODE_FRAC;
  const fitter = pl.fitter;
  const zC = pl.zRef;
  const reach = carry.planeLocks >= 5 ? 2 : 1; // cells beyond the locked box the plane may speak for
  const nCells = Math.min(cfg.rows * cfg.cols, hints.maxCells, carry.tObsMs.length);
  const out = hints.predRects;
  meanResidual(carry, nCells, fresh);
  let k = 0;
  for (let i = 0; i < nCells && k < hints.maxCells; i++) {
    const s = cellStates[i];
    if (s !== 0 && s !== 4) continue;
    const r = (i / cfg.cols) | 0;
    const c = i % cfg.cols;
    const dr = r < minR ? minR - r : (r > maxR ? r - maxR : 0);
    const dc = c < minC ? minC - c : (c > maxC ? c - maxC : 0);
    if ((dr > dc ? dr : dc) <= reach) {
      const wx = carry.cellWallX[i];
      const wy = carry.cellWallY[i];
      const zc = fitter.project(wx, wy, pl.pj, 0);
      const u = pl.pj[0];
      const v = pl.pj[1];
      if (zc > PLANE_Z_MIN * zC && zc < zC / PLANE_Z_MIN && u >= 0 && u <= frameW && v >= 0 && v <= frameH) {
        const z0 = fitter.project(ladder ? wx : wx - halfCode, ladder ? wy + halfCode : wy, pl.pj2, 0);
        const z1 = fitter.project(ladder ? wx : wx + halfCode, ladder ? wy - halfCode : wy, pl.pj3, 0);
        if (z0 > PLANE_Z_MIN * zC && z1 > PLANE_Z_MIN * zC) {
          const du = pl.pj3[0] - pl.pj2[0];
          const dv = pl.pj3[1] - pl.pj2[1];
          const len = Math.hypot(du, dv) / CODE_FRAC;
          if (len > 4 && len >= PLANE_SCALE_MIN * refLen && len <= PLANE_SCALE_MAX * refLen) {
            let theta = Math.atan2(dv, du) * RAD2DEG;
            if (theta < 0) theta += 180;
            else if (theta >= 180) theta -= 180;
            let dev = theta - theta0;
            if (dev < 0) dev = -dev;
            if (dev > 90) dev = 180 - dev;
            if (dev <= PLANE_THETA_TOL_DEG) {
              writeRect5(out, k, u, v, len, widthFrac, theta, padLen, padWidth, ladder);
              k++;
              continue;
            }
          }
        }
      }
    }
    // the plane did not speak for this cell: gyro projection + mean residual, exactly the stage-2 box
    k = writeShiftedBox(hints, carry, i, k, frameW, frameH, padLen, padWidth, widthFrac, theta0);
  }
  hints.predCount = k;
  carry.lastMode = 4;
  return k;
}

/** Mean residual of the carried locks (u, v) into `carry.meanRes`. */
function meanResidual(carry, nCells, fresh) {
  let sumU = 0; let sumV = 0; let n = 0;
  for (let i = 0; i < nCells; i++) {
    if ((fresh & (1 << i)) === 0) continue;
    sumU += carry.resU[i];
    sumV += carry.resV[i];
    n++;
  }
  carry.meanRes[0] = n > 0 ? sumU / n : 0;
  carry.meanRes[1] = n > 0 ? sumV / n : 0;
}

/** Writes the stage-2 box (gyro + mean residual) for cell `i` at slot `k`; returns the next slot. */
function writeShiftedBox(hints, carry, i, k, frameW, frameH, padLen, padWidth, widthFrac, theta) {
  if (hints.projLenPx[i] <= 0) return k;
  const u = hints.projU[i] + carry.meanRes[0];
  const v = hints.projV[i] + carry.meanRes[1];
  if (u < 0 || u > frameW || v < 0 || v > frameH) return k;
  writeRect5(hints.predRects, k, u, v, hints.projLenPx[i], widthFrac, theta, padLen, padWidth);
  return k + 1;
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
  let minR = 1e9; let maxR = -1; let minC = 1e9; let maxC = -1; // bounding box of carried locks, in grid cells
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
      const r = (i / cfg.cols) | 0;
      const c = i % cfg.cols;
      if (r < minR) minR = r;
      if (r > maxR) maxR = r;
      if (c < minC) minC = c;
      if (c > maxC) maxC = c;
    }
  }
  let k = 0;
  const out = hints.predRects;
  const lat = carry.lattice;
  const plane = carry.planeRefine === true;
  if (plane && nFresh >= 3) {
    const kp = fillPlaneRois(hints, carry, mapper, cellStates, mask, minR, maxR, minC, maxC, frameW, frameH, padLen, padWidth);
    if (kp >= 0) return kp;
  }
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
      if (plane) {
        // bunched / failed-plane stage: the affine lattice only speaks for cells next to the locked box,
        // every other unread cell keeps the stage-2 box. Emitted in cell order.
        meanResidual(carry, nCells, mask);
        let j = 0;
        for (let idx = 0; idx < nCells && k < hints.maxCells; idx++) {
          const st = cellStates[idx];
          if (st !== 0 && st !== 4) continue;
          while (j < lat.predCount && lat.outCellIdx[j] < idx) j++;
          const r = (idx / cfg.cols) | 0;
          const c = idx % cfg.cols;
          const dr = r < minR ? minR - r : (r > maxR ? r - maxR : 0);
          const dc = c < minC ? minC - c : (c > maxC ? c - maxC : 0);
          if (j < lat.predCount && lat.outCellIdx[j] === idx && (dr > dc ? dr : dc) <= 1) {
            const len = hints.projLenPx[idx] > 0 ? hints.projLenPx[idx] : Math.max(src[j * 5 + 2], src[j * 5 + 3]);
            writeRect5(out, k, src[j * 5], src[j * 5 + 1], len, widthFrac, theta, padLen, padWidth);
            k++;
          } else {
            k = writeShiftedBox(hints, carry, idx, k, frameW, frameH, padLen, padWidth, widthFrac, theta);
          }
        }
        hints.predCount = k;
        carry.lastMode = 3;
        return k;
      }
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
