/**
 * Pose-constrained wall-plane fit (`src/array/plane-pose.js`), used by the array page's `planeRefine` (P19).
 *
 * Maps wall inches (x right, y up, origin at the wall centre, z = 0) to frame pixels with the camera model
 * `[Xc Yc Zc] = R [x -y 0] + t`, `u = cx + f Xc/Zc`, `v = cy + f Yc/Zc` (principal point = frame centre). That is a plane
 * homography `K [r1 r2 t]` with only 7 degrees of freedom (rotation vector, translation, focal length) instead of the free
 * 8-parameter homography. A free homography fed with a handful of start/stop ends (each tens of px off because the scanline
 * drifts across the label, plus tote depth stagger) runs away in its perspective terms as soon as a label is added; the
 * pose-constrained plane cannot, so every extra lock tightens it instead of throwing the far cells around.
 *
 * Plain damped Levenberg-Marquardt with a forward-difference Jacobian. Every buffer is allocated once in
 * `createPoseFitter`; nothing allocates per call. Hot enough only when the lock set changes (warm-started otherwise).
 */

const NP = 7; // rx, ry, rz, tx, ty, tz, f
const ROT_MAX = 1.25; // rad: refuse a plane seen more obliquely than ~70 degrees
const F_LO = 0.4; // focal length bounds relative to the nominal f0
const F_HI = 4.0;
// start grid for the rotation (pitch, yaw) when there is no warm start
const START_PITCH = [0, -0.3, 0.3];
const START_YAW = [0, -0.45, 0.45];

export function createPoseFitter(maxPts = 32) {
  const m2 = 2 * maxPts;
  const p = new Float64Array(NP); // best pose so far (also the warm start)
  const q = new Float64Array(NP);
  const q2 = new Float64Array(NP);
  const best = new Float64Array(NP);
  const r = new Float64Array(m2);
  const r2 = new Float64Array(m2);
  const J = new Float64Array(NP * m2);
  const A = new Float64Array(NP * NP);
  const B = new Float64Array(NP * NP);
  const g = new Float64Array(NP); // right-hand side (kept)
  const gw = new Float64Array(NP); // working copy that solve7 permutes
  const dx = new Float64Array(NP);
  const R = new Float64Array(9);
  const stats = new Float64Array(4); // [rms, minZ, zRef, iterations]
  // fit inputs (set per call)
  const inp = { wx: null, wy: null, u: null, v: null, n: 0, cx: 0, cy: 0 };
  let fLo = 0;
  let fHi = 0;

  function rodrigues(a, b, c) {
    const th = Math.sqrt(a * a + b * b + c * c);
    if (th < 1e-12) { R[0] = 1; R[1] = 0; R[2] = 0; R[3] = 0; R[4] = 1; R[5] = 0; R[6] = 0; R[7] = 0; R[8] = 1; return; }
    const kx = a / th; const ky = b / th; const kz = c / th;
    const co = Math.cos(th); const si = Math.sin(th); const C = 1 - co;
    R[0] = co + kx * kx * C; R[1] = kx * ky * C - kz * si; R[2] = kx * kz * C + ky * si;
    R[3] = ky * kx * C + kz * si; R[4] = co + ky * ky * C; R[5] = ky * kz * C - kx * si;
    R[6] = kz * kx * C - ky * si; R[7] = kz * ky * C + kx * si; R[8] = co + kz * kz * C;
  }

  /** Sum of squared residuals for pose `pp` (residuals into `rr`), Infinity when a point is behind the camera. */
  function evalRes(pp, rr) {
    if (!(pp[6] >= fLo && pp[6] <= fHi)) return Infinity;
    const rot = Math.sqrt(pp[0] * pp[0] + pp[1] * pp[1] + pp[2] * pp[2]);
    if (!(rot <= ROT_MAX)) return Infinity;
    rodrigues(pp[0], pp[1], pp[2]);
    let c = 0;
    for (let i = 0; i < inp.n; i++) {
      const wx = inp.wx[i];
      const wy = -inp.wy[i];
      const Zc = R[6] * wx + R[7] * wy + pp[5];
      if (!(Zc > 1)) return Infinity;
      const Xc = R[0] * wx + R[1] * wy + pp[3];
      const Yc = R[3] * wx + R[4] * wy + pp[4];
      const ru = inp.cx + (pp[6] * Xc) / Zc - inp.u[i];
      const rv = inp.cy + (pp[6] * Yc) / Zc - inp.v[i];
      rr[2 * i] = ru;
      rr[2 * i + 1] = rv;
      c += ru * ru + rv * rv;
    }
    return c;
  }

  /** Gaussian elimination with partial pivoting on `Bm x = gm` (7x7, in place); result in `dx`. */
  function solve7() {
    for (let c = 0; c < NP; c++) {
      let piv = c;
      let bv = Math.abs(B[c * NP + c]);
      for (let k = c + 1; k < NP; k++) {
        const v = Math.abs(B[k * NP + c]);
        if (v > bv) { bv = v; piv = k; }
      }
      if (!(bv > 1e-14)) return false;
      if (piv !== c) {
        for (let k = 0; k < NP; k++) { const t = B[c * NP + k]; B[c * NP + k] = B[piv * NP + k]; B[piv * NP + k] = t; }
        const t = gw[c]; gw[c] = gw[piv]; gw[piv] = t;
      }
      const inv = 1 / B[c * NP + c];
      for (let k = c + 1; k < NP; k++) {
        const f = B[k * NP + c] * inv;
        if (f === 0) continue;
        for (let j = c; j < NP; j++) B[k * NP + j] -= f * B[c * NP + j];
        gw[k] -= f * gw[c];
      }
    }
    for (let k = NP - 1; k >= 0; k--) {
      let s = gw[k];
      for (let j = k + 1; j < NP; j++) s -= B[k * NP + j] * dx[j];
      dx[k] = s / B[k * NP + k];
    }
    return true;
  }

  /** LM from `p` (modified in place). Returns the final cost, Infinity when it never became finite. */
  function lm(maxIter) {
    const m = 2 * inp.n;
    let cost = evalRes(p, r);
    if (!Number.isFinite(cost)) return Infinity;
    let lambda = 1e-3;
    for (let it = 0; it < maxIter; it++) {
      // forward-difference Jacobian
      for (let k = 0; k < NP; k++) {
        for (let j = 0; j < NP; j++) q[j] = p[j];
        const d = k < 3 ? 1e-5 : (k < 6 ? 1e-4 * (1 + Math.abs(p[k])) : 1e-4 * p[6]);
        q[k] += d;
        const c2 = evalRes(q, r2);
        if (!Number.isFinite(c2)) return cost;
        const inv = 1 / d;
        for (let i = 0; i < m; i++) J[k * m + i] = (r2[i] - r[i]) * inv;
      }
      for (let a = 0; a < NP; a++) {
        let s = 0;
        for (let i = 0; i < m; i++) s += J[a * m + i] * r[i];
        g[a] = -s;
        for (let b = a; b < NP; b++) {
          let t = 0;
          for (let i = 0; i < m; i++) t += J[a * m + i] * J[b * m + i];
          A[a * NP + b] = t;
          A[b * NP + a] = t;
        }
      }
      let accepted = false;
      for (let tries = 0; tries < 10; tries++) {
        for (let a = 0; a < NP * NP; a++) B[a] = A[a];
        for (let a = 0; a < NP; a++) B[a * NP + a] += lambda * A[a * NP + a] + 1e-9;
        for (let a = 0; a < NP; a++) gw[a] = g[a];
        const ok = solve7();
        if (!ok) { lambda *= 10; continue; }
        for (let j = 0; j < NP; j++) q2[j] = p[j] + dx[j];
        const c2 = evalRes(q2, r2);
        if (c2 < cost) {
          let step = 0;
          for (let j = 0; j < NP; j++) { step += Math.abs(dx[j]); p[j] = q2[j]; }
          for (let i = 0; i < m; i++) r[i] = r2[i];
          const rel = (cost - c2) / (cost + 1e-12);
          cost = c2;
          lambda *= 0.3;
          accepted = true;
          if (rel < 1e-9 || step < 1e-9) return cost;
          break;
        }
        lambda *= 5;
      }
      if (!accepted) break;
    }
    return cost;
  }

  const fitter = {
    pose: p,
    stats,
    /** true when `pose` holds a fit that can warm-start the next call */
    warm: false,
    reset() { fitter.warm = false; },
    /**
     * Fits the plane to `n` wall->pixel correspondences.
     * @param {Float64Array} wx wall x (in)   @param {Float64Array} wy wall y (in, up)
     * @param {Float64Array} u frame px       @param {Float64Array} v frame px
     * @param {number} cx principal point px  @param {number} cy
     * @param {number} f0 nominal focal length px (bounds are [0.4, 4] x f0)
     * @param {boolean} forceCold also run the pitch/yaw start grid (the label set changed), keeping the best of all starts
     * @returns {number} RMS reprojection error in px (per point), or -1 on failure
     */
    fit(wx, wy, u, v, n, cx, cy, f0, forceCold) {
      if (n < 4 || n > maxPts || !(f0 > 0)) return -1;
      inp.wx = wx; inp.wy = wy; inp.u = u; inp.v = v; inp.n = n; inp.cx = cx; inp.cy = cy;
      fLo = F_LO * f0;
      fHi = F_HI * f0;
      // data centroid and mean px-per-inch (scale init)
      let mx = 0; let my = 0; let mu = 0; let mv = 0;
      for (let i = 0; i < n; i++) { mx += wx[i]; my += wy[i]; mu += u[i]; mv += v[i]; }
      mx /= n; my /= n; mu /= n; mv /= n;
      let sw = 0; let sp = 0;
      for (let i = 0; i < n; i++) {
        sw += Math.hypot(wx[i] - mx, wy[i] - my);
        sp += Math.hypot(u[i] - mu, v[i] - mv);
      }
      if (!(sw > 1e-9) || !(sp > 1e-9)) return -1;
      const s0 = sp / sw; // px per inch
      let bestCost = Infinity;
      let have = false;
      // 1) warm start from the previous pose
      if (fitter.warm) {
        for (let j = 0; j < NP; j++) q[j] = p[j];
        for (let j = 0; j < NP; j++) best[j] = p[j];
        const c = lm(30);
        if (Number.isFinite(c)) { bestCost = c; have = true; for (let j = 0; j < NP; j++) best[j] = p[j]; }
      }
      // 2) cold starts (no warm pose, or the label set changed): straight-on first, the rest of the pitch/yaw grid unless
      //    that already reproduced the points almost exactly (rms under 1% of their mean spread)
      const goodRms = 0.01 * (sp / n);
      const goodCost = goodRms * goodRms * n;
      if (!have || forceCold) {
        const tz = f0 / s0;
        for (let a = 0; a < START_PITCH.length; a++) {
          for (let b = 0; b < START_YAW.length; b++) {
            if (bestCost <= goodCost) break;
            p[0] = START_PITCH[a]; p[1] = START_YAW[b]; p[2] = 0;
            p[5] = tz; p[6] = f0;
            // centre the wall centroid on the data centroid
            p[3] = ((mu - cx) / f0) * tz - mx;
            p[4] = ((mv - cy) / f0) * tz + my;
            const c = lm(60);
            if (Number.isFinite(c) && c < bestCost) { bestCost = c; have = true; for (let j = 0; j < NP; j++) best[j] = p[j]; }
          }
        }
      }
      if (!have) { fitter.warm = false; return -1; }
      for (let j = 0; j < NP; j++) p[j] = best[j];
      fitter.warm = true;
      const rms = Math.sqrt(bestCost / n);
      stats[0] = rms;
      return rms;
    },
    /** Projects wall (x, y) to px into `out[o], out[o+1]`; returns the camera depth Zc (<= 1: unusable). */
    project(x, y, out, o) {
      rodrigues(p[0], p[1], p[2]);
      const wxx = x;
      const wyy = -y;
      const Zc = R[6] * wxx + R[7] * wyy + p[5];
      const Xc = R[0] * wxx + R[1] * wyy + p[3];
      const Yc = R[3] * wxx + R[4] * wyy + p[4];
      out[o] = inp.cx + (p[6] * Xc) / Zc;
      out[o + 1] = inp.cy + (p[6] * Yc) / Zc;
      return Zc;
    },
  };
  return fitter;
}
