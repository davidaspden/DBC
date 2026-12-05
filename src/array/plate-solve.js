/**
 * AS2 — Plate solving (`src/array/plate-solve.js`, flag `plateSolve`, default off).
 *
 * Astronomers pin a whole star field by matching a few stars to a catalogue. Our catalogue is the tote lattice at a
 * known pitch (FC 16 W x 14 H in). The locked totes (P14 lock carry: where each READ cell really was in the image vs
 * the gyro projection, carried ~1 s) are the matched stars. The solve fits the gyro projection's error field over
 * the wall from those locks and gives every cell's predicted image position for the current frame:
 *
 *   1 lock    constant shift (zero / aim error)                                stage 1
 *   2 locks   shift + similarity (rotation & scale error, e.g. wrong D)        stage 2 (exact)
 *   3+ locks  shift + affine, least squares, if the locks are not collinear    stage 3 (rms residual + confidence)
 *
 * The model is fitted on the residual (observed - gyro projection), so the projection's own perspective is kept and a
 * wrong standoff / FOV shows up as the scale term. Each new decode is then assigned to the nearest solved cell (instead
 * of the raw gyro ray), and at stage 3 with a tight fit a read that lands off every cell is rejected (0 FP guard).
 *
 * All buffers preallocated in `createPlateSolver`; `plateSolve` / `plateAssign` allocate nothing.
 */

/** Stage 3 fit is "tight" (confidence 0.9, rejection allowed) when the lock RMS is under this x pitch. */
export const PLATE_TIGHT_RMS_FRAC = 0.15;
/** A read further than this x pitch from its nearest solved cell is inconsistent with the solution. */
export const PLATE_REJECT_FRAC = 0.45;
/** Assign to the solved cell only when it is this much (x pitch) closer than the runner-up. */
export const PLATE_MARGIN_FRAC = 0.1;
/** A read may become a lock (and a lock stays in the fit) only within this x pitch of its solved cell. */
export const PLATE_LOCK_FRAC = 0.12;
/** Stage 0 (no locks yet): the mapper snap error must be under this x the smaller pitch for a first lock. */
export const PLATE_FIRST_LOCK_FRAC = 0.25;
/** Reads may be rejected from this stage up (2 = two locks give a similarity lattice). */
export const PLATE_REJECT_MIN_STAGE = 1;

export function createPlateSolver(maxCells = 16) {
  const n = maxCells | 0;
  return {
    n,
    predU: new Float64Array(n),
    predV: new Float64Array(n),
    predOk: new Uint8Array(n),
    lockIdx: new Int32Array(n),
    stage: 0,
    nLocks: 0,
    rmsPx: 0,
    pitchPx: 0,
    conf: 0,
    // last assignment
    outCell: -1,
    outDistPx: 0,
    // counters (debug HUD)
    nSolves: 0,
    nAssigned: 0,
    nReassigned: 0,
    nRejected: 0,
    nOutliers: 0,
    outlierCell: -1,
    // lattice step vectors in px (one column right, one row down) for the same-frame relative check
    exU: 0, exV: 0, eyU: 0, eyV: 0,
    detU: new Float64Array(32),
    detV: new Float64Array(32),
    detFlag: new Uint8Array(32), // 0 alone in frame, 1 lattice-consistent with another read, 2 inconsistent with all
    nFrameInconsistent: 0,
  };
}

/**
 * Solves the lattice for the frame whose gyro projection is in `hints` (projectCells for that frame's quaternion).
 * @returns {number} stage 0..3
 */
export function plateSolve(ps, hints, carry, nowMs, frameW, frameH) {
  const nCells = Math.min(ps.n, carry.tObsMs.length, hints.maxCells, carry.cols * carry.rows);
  const ttl = carry.ttlMs;
  let n = 0;
  for (let i = 0; i < nCells; i++) {
    ps.predOk[i] = hints.projLenPx[i] > 0 ? 1 : 0;
    if (hints.projLenPx[i] > 0 && nowMs - carry.tObsMs[i] <= ttl && nowMs >= carry.tObsMs[i]) ps.lockIdx[n++] = i;
  }
  ps.nLocks = n;
  ps.stage = 0;
  ps.rmsPx = 0;
  ps.conf = 0;
  if (n === 0) {
    for (let i = 0; i < nCells; i++) { ps.predU[i] = hints.projU[i]; ps.predV[i] = hints.projV[i]; }
    latticeSteps(ps, carry, nCells, frameW, frameH);
    return 0;
  }
  ps.nSolves++;
  let stage = fitLocks(ps, hints, carry, n, nCells, frameW, frameH);
  // robust pass: when the 3+ lock fit is loose, refit leaving each lock out in turn (the largest residual is not reliable,
  // LS spreads an outlier) and keep the leave-one-out set if it more than halves the RMS
  if (stage === 3 && n >= 4 && ps.pitchPx > 0 && ps.rmsPx > 0.5 * PLATE_LOCK_FRAC * ps.pitchPx) {
    const rms0 = ps.rmsPx;
    let bestJ = -1; let bestRms = Infinity;
    for (let j = 0; j < n; j++) {
      let t = ps.lockIdx[j]; ps.lockIdx[j] = ps.lockIdx[n - 1]; ps.lockIdx[n - 1] = t;
      if (fitLocks(ps, hints, carry, n - 1, nCells, frameW, frameH) === 3 && ps.rmsPx < bestRms) { bestRms = ps.rmsPx; bestJ = j; }
      t = ps.lockIdx[j]; ps.lockIdx[j] = ps.lockIdx[n - 1]; ps.lockIdx[n - 1] = t;
    }
    if (bestJ >= 0 && bestRms < 0.5 * rms0) {
      const t = ps.lockIdx[bestJ]; ps.lockIdx[bestJ] = ps.lockIdx[n - 1]; ps.lockIdx[n - 1] = t;
      ps.outlierCell = t;
      ps.nOutliers++;
      n--;
    }
    stage = fitLocks(ps, hints, carry, n, nCells, frameW, frameH);
  }
  ps.nLocks = n;
  ps.stage = stage;
  ps.conf = stage === 1 ? 0.35 : (stage === 2 ? 0.6 : (ps.pitchPx > 0 && ps.rmsPx < PLATE_TIGHT_RMS_FRAC * ps.pitchPx ? 0.9 : 0.5));
  return stage;
}

function fitLocks(ps, hints, carry, n, nCells, frameW, frameH) {
  const X = carry.cellWallX;
  const Y = carry.cellWallY;
  // centroid of the locks (wall in; residual px)
  let mx = 0; let my = 0; let mu = 0; let mv = 0;
  for (let j = 0; j < n; j++) { const i = ps.lockIdx[j]; mx += X[i]; my += Y[i]; mu += carry.resU[i]; mv += carry.resV[i]; }
  mx /= n; my /= n; mu /= n; mv /= n;
  // residual model r(X, Y') = c + [p0 p1; p2 p3] (X - mx, Y' - my'), Y' = -Y (image v grows down)
  let p0 = 0; let p1 = 0; let p2 = 0; let p3 = 0;
  let stage = 1;
  if (n >= 2) {
    // similarity part (always available from two locks)
    let sxx = 0; let sa = 0; let sb = 0;
    for (let j = 0; j < n; j++) {
      const i = ps.lockIdx[j];
      const xc = X[i] - mx; const yc = -(Y[i] - my);
      const uc = carry.resU[i] - mu; const vc = carry.resV[i] - mv;
      sxx += xc * xc + yc * yc;
      sa += xc * uc + yc * vc;
      sb += xc * vc - yc * uc;
    }
    if (sxx > 1e-6) {
      const a = sa / sxx; const b = sb / sxx;
      p0 = a; p1 = -b; p2 = b; p3 = a;
      stage = 2;
    }
    if (n >= 3) {
      // affine on centred coords: 2x2 normal equations for u and v separately
      let xx = 0; let xy = 0; let yy = 0; let xu = 0; let yu = 0; let xv = 0; let yv = 0;
      for (let j = 0; j < n; j++) {
        const i = ps.lockIdx[j];
        const xc = X[i] - mx; const yc = -(Y[i] - my);
        const uc = carry.resU[i] - mu; const vc = carry.resV[i] - mv;
        xx += xc * xc; xy += xc * yc; yy += yc * yc;
        xu += xc * uc; yu += yc * uc; xv += xc * vc; yv += yc * vc;
      }
      const det = xx * yy - xy * xy;
      const tr = 0.5 * (xx + yy);
      // non-collinear locks only (normalised det; 0 = all on one line)
      if (det > 0.05 * tr * tr) {
        p0 = (yy * xu - xy * yu) / det; p1 = (xx * yu - xy * xu) / det;
        p2 = (yy * xv - xy * yv) / det; p3 = (xx * yv - xy * xv) / det;
        stage = 3;
      }
    }
  }
  for (let i = 0; i < nCells; i++) {
    if (ps.predOk[i] === 0) continue;
    const xc = X[i] - mx; const yc = -(Y[i] - my);
    ps.predU[i] = hints.projU[i] + mu + p0 * xc + p1 * yc;
    ps.predV[i] = hints.projV[i] + mv + p2 * xc + p3 * yc;
  }
  latticeSteps(ps, carry, nCells, frameW, frameH);
  let e2 = 0;
  for (let j = 0; j < n; j++) {
    const i = ps.lockIdx[j];
    const du = ps.predU[i] - (hints.projU[i] + carry.resU[i]);
    const dv = ps.predV[i] - (hints.projV[i] + carry.resV[i]);
    e2 += du * du + dv * dv;
  }
  ps.rmsPx = Math.sqrt(e2 / n);
  return stage;
}

/**
 * Column / row step vectors and the mean pitch in px from the solved positions, local to the frame: only steps with an
 * end inside the frame grown by half its size count (cells far off-frame project with huge, meaningless steps); with
 * none, the step nearest the frame centre is used.
 */
function latticeSteps(ps, carry, nCells, frameW, frameH) {
  const x0 = -0.5 * frameW; const x1 = 1.5 * frameW; const y0 = -0.5 * frameH; const y1 = 1.5 * frameH;
  const cx = 0.5 * frameW; const cy = 0.5 * frameH;
  let xu = 0; let xv = 0; let nx = 0; let yu = 0; let yv = 0; let ny = 0;
  let bx = -1; let bxd = Infinity; let by = -1; let byd = Infinity;
  for (let i = 0; i < nCells; i++) {
    if (ps.predOk[i] === 0) continue;
    const u = ps.predU[i]; const v = ps.predV[i];
    const inside = u >= x0 && u <= x1 && v >= y0 && v <= y1;
    const dc = Math.abs(u - cx) + Math.abs(v - cy);
    const c = i % carry.cols;
    if (c + 1 < carry.cols && ps.predOk[i + 1] === 1) {
      const j = i + 1;
      if (inside || (ps.predU[j] >= x0 && ps.predU[j] <= x1 && ps.predV[j] >= y0 && ps.predV[j] <= y1)) { xu += ps.predU[j] - u; xv += ps.predV[j] - v; nx++; }
      if (dc < bxd) { bxd = dc; bx = i; }
    }
    if (i + carry.cols < nCells && ps.predOk[i + carry.cols] === 1) {
      const j = i + carry.cols;
      if (inside || (ps.predU[j] >= x0 && ps.predU[j] <= x1 && ps.predV[j] >= y0 && ps.predV[j] <= y1)) { yu += ps.predU[j] - u; yv += ps.predV[j] - v; ny++; }
      if (dc < byd) { byd = dc; by = i; }
    }
  }
  if (nx === 0 && bx >= 0) { xu = ps.predU[bx + 1] - ps.predU[bx]; xv = ps.predV[bx + 1] - ps.predV[bx]; nx = 1; }
  if (ny === 0 && by >= 0) { const j = by + carry.cols; yu = ps.predU[j] - ps.predU[by]; yv = ps.predV[j] - ps.predV[by]; ny = 1; }
  ps.exU = nx > 0 ? xu / nx : 0; ps.exV = nx > 0 ? xv / nx : 0;
  ps.eyU = ny > 0 ? yu / ny : 0; ps.eyV = ny > 0 ? yv / ny : 0;
  const a = Math.hypot(ps.exU, ps.exV); const b = Math.hypot(ps.eyU, ps.eyV);
  ps.pitchPx = nx > 0 && ny > 0 ? 0.5 * (a + b) : (nx > 0 ? a : b);
}

/** Same-frame reads must sit a whole number of lattice steps apart within this fraction of a step. */
export const PLATE_FRAME_FRAC = 0.3;

/**
 * Same-frame relative check (stage >= 2, so the lattice scale comes from the locks, not from the dialled D): two labels decoded in one frame must be an
 * integer number of columns / rows apart. Fill `ps.detU/detV[0..n)` first; writes `ps.detFlag`.
 * @returns {number} number of reads consistent with at least one other read
 */
export function plateFrameCheck(ps, n) {
  const m = n < ps.detU.length ? n : ps.detU.length;
  const det = ps.exU * ps.eyV - ps.exV * ps.eyU;
  let nCons = 0;
  for (let i = 0; i < m; i++) ps.detFlag[i] = 0;
  // scale must come from locks: at stage 0/1 the steps are the gyro projection's, wrong by the standoff error
  if (m < 2 || ps.stage < 2 || !(Math.abs(det) > 1e-6)) return 0;
  const inv = 1 / det;
  for (let i = 0; i < m; i++) {
    let ok = 0; let bad = 0;
    for (let j = 0; j < m; j++) {
      if (j === i) continue;
      const su = ps.detU[j] - ps.detU[i];
      const sv = ps.detV[j] - ps.detV[i];
      const a = (su * ps.eyV - sv * ps.eyU) * inv; // columns
      const b = (ps.exU * sv - ps.exV * su) * inv; // rows
      const fa = Math.abs(a - Math.round(a));
      const fb = Math.abs(b - Math.round(b));
      if (Math.round(a) === 0 && Math.round(b) === 0) continue; // same label twice
      if (fa <= PLATE_FRAME_FRAC && fb <= PLATE_FRAME_FRAC) ok++; else bad++;
    }
    ps.detFlag[i] = ok > 0 ? 1 : (bad > 0 ? 2 : 0);
    if (ok > 0) nCons++;
  }
  return nCons;
}

/**
 * True when the last read may become a lock (feed the carry), so a foreign label cannot poison the solve:
 *  - never when the same-frame check found it off-lattice from every other read in that frame (`frameFlag` 2);
 *  - no solution yet (stage 0): the mapper's own snap error `errIn` must be under PLATE_FIRST_LOCK_FRAC x the smaller pitch;
 *  - otherwise the read must sit within PLATE_LOCK_FRAC x pitch of the solved cell it was assigned to.
 */
export function plateLockOk(ps, errIn, minPitchIn, frameFlag = 0) {
  if (frameFlag === 2) return false; // off-lattice relative to another label in the same frame
  if (ps.stage === 0) return errIn >= 0 && errIn <= PLATE_FIRST_LOCK_FRAC * minPitchIn;
  return ps.outCell >= 0 && ps.outDistPx <= PLATE_LOCK_FRAC * ps.pitchPx;
}

/**
 * Assigns a decoded label centre (u, v) to a solved cell.
 * @returns {number} -1 no opinion (no solution / ambiguous), 0..n-1 the cell, -2 reject (inconsistent, tight stage-3 fit only)
 */
export function plateAssign(ps, u, v) {
  ps.outCell = -1;
  ps.outDistPx = 0;
  if (ps.stage === 0 || !(ps.pitchPx > 0)) return -1;
  let b1 = -1; let d1 = Infinity; let d2 = Infinity;
  for (let i = 0; i < ps.n; i++) {
    if (ps.predOk[i] === 0) continue;
    const d = Math.hypot(ps.predU[i] - u, ps.predV[i] - v);
    if (d < d1) { d2 = d1; d1 = d; b1 = i; } else if (d < d2) d2 = d;
  }
  if (b1 < 0) return -1;
  ps.outDistPx = d1;
  if (d1 > PLATE_REJECT_FRAC * ps.pitchPx) {
    if (ps.stage >= PLATE_REJECT_MIN_STAGE) { ps.nRejected++; return -2; }
    return -1;
  }
  if (d2 - d1 < PLATE_MARGIN_FRAC * ps.pitchPx) return -1;
  ps.outCell = b1;
  ps.nAssigned++;
  return b1;
}
