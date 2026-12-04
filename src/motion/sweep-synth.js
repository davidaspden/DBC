/**
 * M1 — Synthetic sweep generator + scorer for the Motion Lab (`src/motion/sweep-synth.js`).
 * Builds a physically consistent phone pose (pan psi, tilt phi, camera position p), differentiates it to get the
 * rotationRate / acceleration / accelerationIncludingGravity a Samsung A53 would report, then adds noise, bias and
 * drift. Used by `tests/motion-sweep.test.js` and the page's "Synthetic demo" button.
 *
 * World: x right, y up, z toward the user, wall at z = -D. Camera rig: R = Ry(-psi) Rx(phi) (see sweep.js header).
 */
import { createMotionRecorder, recorderPush } from './sweep.js';
import { mulberry32 } from '../sim/prng.js';

const D2R = Math.PI / 180;
const IN = 0.0254;

function gauss(rnd) {
  let u = 0;
  while (u < 1e-12) u = rnd();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd());
}

function minJerk(s) { // 0..1 -> 0..1
  if (s <= 0) return 0;
  if (s >= 1) return 1;
  return s * s * s * (10 - 15 * s + 6 * s * s);
}

export const SYNTH_DEFAULTS = Object.freeze({
  cols: 4, rows: 4, durationS: 1.0, // duration of the moving part
  standoffIn: 36, pitchWIn: 16, pitchHIn: 14,
  rotFrac: 1.0, // fraction of the aim travel done by rotating (1 = pure pan/tilt, 0 = pure sidestep/translation)
  armM: 0.45, // camera distance in front of the rotation pivot (wrist/elbow)
  rateHz: 60, jitterMs: 1.0,
  leadInS: 0.7, tailS: 0.4,
  tilt0Deg: 6, // phone held slightly pitched
  gyroNoiseDps: 0.2, gyroBiasDps: 0.5, gyroWalkDpsPerRtS: 0.1,
  accNoise: 0.05, accBias: 0.1, linOUSigma: 0.15, linOUTauS: 0.5, // OS-fused linear accel error model
  tremorDeg: 0.015, tremorHz: 9,
  hasLinear: true, // device reports `acceleration`; false -> only accelerationIncludingGravity
  approach: null, // { startS, durS, deltaIn } (negative = toward the wall)
  noSweep: false, // true = hold the aim still (use with `approach`)
  seed: 1,
});

/** Waypoints (wall inches, x right, y DOWN) of a serpentine over cols x rows, row 0 at the top. */
export function serpentineWaypoints(cols, rows, pitchW, pitchH) {
  const wp = [];
  const xs = (c) => (c - (cols - 1) / 2) * pitchW;
  const ys = (r) => (r - (rows - 1) / 2) * pitchH;
  let leftToRight = true;
  for (let r = 0; r < rows; r++) {
    const a = leftToRight ? 0 : cols - 1, b = leftToRight ? cols - 1 : 0;
    wp.push([xs(a), ys(r)]);
    wp.push([xs(b), ys(r)]);
    leftToRight = !leftToRight;
  }
  return wp;
}

export function generateSweep(userCfg = {}) {
  const c = { ...SYNTH_DEFAULTS, ...userCfg };
  const rnd = mulberry32(c.seed);
  const wp = c.noSweep ? [[0, 0]] : serpentineWaypoints(c.cols, c.rows, c.pitchWIn, c.pitchHIn);
  // legs: wp[i] -> wp[i+1], plus implicit vertical hops between rows (wp[2k+1] -> wp[2k+2])
  const legs = [];
  for (let i = 0; i + 1 < wp.length; i++) {
    const dx = wp[i + 1][0] - wp[i][0], dy = wp[i + 1][1] - wp[i][1];
    legs.push({ x0: wp[i][0], y0: wp[i][1], x1: wp[i + 1][0], y1: wp[i + 1][1], len: Math.hypot(dx, dy), kind: dy === 0 ? 'H' : 'V', dirX: Math.sign(dx), dirY: Math.sign(dy) });
  }
  // time per leg ~ len^0.75 so short vertical hops are quicker but not instantaneous
  let wsum = 0;
  for (const l of legs) { l.w = Math.pow(l.len, 0.75); wsum += l.w; }
  let tc = c.leadInS;
  for (const l of legs) { l.t0 = tc; l.t1 = tc + (c.durationS * l.w) / wsum; tc = l.t1; }
  const tMove0 = c.leadInS, tMove1 = tc;
  const totalS = Math.max(tMove1, c.approach ? c.approach.startS + c.approach.durS : 0) + c.tailS;
  const startX = wp[0][0], startY = wp[0][1];
  const ap = c.approach;

  // aim-target (wall inches) as function of time
  function target(t, o) {
    if (t <= tMove0) { o[0] = startX; o[1] = startY; return; }
    if (!legs.length) { o[0] = startX; o[1] = startY; return; }
    if (t >= tMove1) { const l = legs[legs.length - 1]; o[0] = l.x1; o[1] = l.y1; return; }
    for (let i = 0; i < legs.length; i++) {
      const l = legs[i];
      if (t < l.t1) {
        const s = minJerk((t - l.t0) / (l.t1 - l.t0));
        o[0] = l.x0 + (l.x1 - l.x0) * s; o[1] = l.y0 + (l.y1 - l.y0) * s; return;
      }
    }
  }
  const tg = [0, 0];
  // tremor phases
  const ph1 = rnd() * 6.283, ph2 = rnd() * 6.283;
  const D = c.standoffIn;
  const Dp = D + c.armM * Math.cos(c.tilt0Deg * D2R) / IN; // pivot -> wall: pure rotation about the pivot moves the aim by Dp*tan(angle)
  // pose: psi (pan, + right), phi (tilt, + up, includes tilt0), p = camera position (m)
  function pose(t, o) {
    target(t, tg);
    const x = tg[0], y = tg[1];
    const psi = Math.atan2(c.rotFrac * x, Dp) + c.tremorDeg * D2R * Math.sin(2 * Math.PI * c.tremorHz * t + ph1);
    const phi = c.tilt0Deg * D2R + Math.atan2(-c.rotFrac * y, Dp) + c.tremorDeg * D2R * Math.sin(2 * Math.PI * (c.tremorHz * 1.1) * t + ph2);
    const f0 = Math.cos(phi) * Math.sin(psi), f1 = Math.sin(phi), f2 = -Math.cos(phi) * Math.cos(psi);
    let pz = 0;
    if (ap) pz = (ap.deltaIn * IN) * minJerk((t - ap.startS) / ap.durS);
    // camera sits `arm` in front of the pivot; extra translation covers the non-rotational share of the aim travel
    o[0] = psi; o[1] = phi;
    o[2] = c.armM * f0 + (1 - c.rotFrac) * x * IN;
    o[3] = c.armM * f1 - (1 - c.rotFrac) * y * IN;
    o[4] = c.armM * f2 + pz;
    o[5] = f0; o[6] = f1; o[7] = f2;
  }
  // truth aim point on the wall (inches, y DOWN): ray from p along f onto z = -D (wall fixed; D measured from start p_z)
  const wallZ = -c.armM * Math.cos(c.tilt0Deg * D2R) - D * IN; // wall is D (camera->wall) in front of the resting camera
  const po = new Float64Array(8);
  function aim(t, o) {
    pose(t, po);
    const s = (wallZ - po[4]) / po[7];
    o[0] = (po[2] + s * po[5]) / IN;
    o[1] = -(po[3] + s * po[6]) / IN;
  }

  const rec = createMotionRecorder(Math.ceil(totalS * c.rateHz * 1.5) + 64, 64);
  const h = 0.0005; // 0.5 ms differentiation step
  const pa = new Float64Array(8), pb = new Float64Array(8), pc = new Float64Array(8);
  const gb = [gauss(rnd) * c.gyroBiasDps, gauss(rnd) * c.gyroBiasDps, gauss(rnd) * c.gyroBiasDps];
  const ab = [gauss(rnd) * c.accBias, gauss(rnd) * c.accBias, gauss(rnd) * c.accBias];
  const ou = [0, 0, 0];
  const dtS = 1 / c.rateHz;
  const truth = { t: [], xAim: [], yAim: [], zD: [], xCam: [], pan: [], tilt: [], wx: [], wy: [], wz: [] };
  const tAbs0 = 5000; // arbitrary timebase offset
  const nS = Math.floor(totalS * c.rateHz);
  for (let i = 0; i < nS; i++) {
    const t = i * dtS + (rnd() - 0.5) * 2 * c.jitterMs * 0.001 * (i === 0 ? 0 : 1);
    pose(t - h, pa); pose(t, pb); pose(t + h, pc);
    const psiD = (pc[0] - pa[0]) / (2 * h), phiD = (pc[1] - pa[1]) / (2 * h);
    const acc = [0, 1, 2].map((k) => (pc[2 + k] - 2 * pb[2 + k] + pa[2 + k]) / (h * h));
    const psi = pb[0], phi = pb[1];
    const cs = Math.cos(psi), sn = Math.sin(psi), cf = Math.cos(phi), sf = Math.sin(phi);
    // device-frame vector = Rx(-phi) Ry(psi) w
    const toDev = (vx, vy, vz) => {
      const x1 = vx * cs + vz * sn, z1 = -vx * sn + vz * cs;
      return [x1, vy * cf + z1 * sf, -vy * sf + z1 * cf];
    };
    const lin = toDev(acc[0], acc[1], acc[2]);
    const spec = toDev(acc[0], acc[1] + 9.80665, acc[2]);
    // angular velocity (device): (phiD, -psiD cos(phi), psiD sin(phi)) in rad/s -> dps  [x=beta, y=gamma, z=alpha]
    const wDev = [phiD * 180 / Math.PI, -psiD * cf * 180 / Math.PI, psiD * sf * 180 / Math.PI];
    // noise + bias + drift
    for (let k = 0; k < 3; k++) {
      gb[k] += gauss(rnd) * c.gyroWalkDpsPerRtS * Math.sqrt(dtS);
      ou[k] += (-ou[k] / c.linOUTauS) * dtS + c.linOUSigma * Math.sqrt(2 * dtS / c.linOUTauS) * gauss(rnd);
    }
    const rx = wDev[0] + gb[0] + gauss(rnd) * c.gyroNoiseDps;
    const ry = wDev[1] + gb[1] + gauss(rnd) * c.gyroNoiseDps;
    const rz = wDev[2] + gb[2] + gauss(rnd) * c.gyroNoiseDps;
    const ax = spec[0] + ab[0] + gauss(rnd) * c.accNoise, ay = spec[1] + ab[1] + gauss(rnd) * c.accNoise, az = spec[2] + ab[2] + gauss(rnd) * c.accNoise;
    const lx = c.hasLinear ? lin[0] + ab[0] + ou[0] + gauss(rnd) * c.accNoise : NaN;
    const ly = c.hasLinear ? lin[1] + ab[1] + ou[1] + gauss(rnd) * c.accNoise : NaN;
    const lz = c.hasLinear ? lin[2] + ab[2] + ou[2] + gauss(rnd) * c.accNoise : NaN;
    recorderPush(rec, tAbs0 + t * 1000, ax, ay, az, lx, ly, lz, rx, ry, rz, dtS * 1000);
    aim(t, pc);
    truth.t.push(t); truth.xAim.push(pc[0]); truth.yAim.push(pc[1]);
    truth.zD.push(pb[4] / IN); truth.xCam.push(pb[2] / IN); truth.pan.push(psi / D2R); truth.tilt.push((phi - c.tilt0Deg * D2R) / D2R);
    truth.wx.push(wDev[0]); truth.wy.push(wDev[1]); truth.wz.push(wDev[2]);
  }
  // truth events
  const hLegs = legs.filter((l) => l.kind === 'H');
  const truthEvents = { hStrokes: [], vStrokes: [], reversals: [], rowSwitches: [] };
  for (let i = 0; i < legs.length; i++) {
    const l = legs[i];
    const rec1 = { t0: l.t0, t1: l.t1, tMid: (l.t0 + l.t1) / 2, dirX: l.dirX, dirY: l.dirY };
    if (l.kind === 'H') truthEvents.hStrokes.push(rec1); else truthEvents.vStrokes.push(rec1);
  }
  for (let i = 1; i < hLegs.length; i++) truthEvents.reversals.push({ t: hLegs[i].t0, dirX: hLegs[i].dirX });
  for (const v of truthEvents.vStrokes) truthEvents.rowSwitches.push({ t: v.tMid, dirY: v.dirY });
  return { rec, truth, legs, truthEvents, cfg: c, tAbs0, tMove0, tMove1, totalS, pose, aim };
}

function idxAt(tr, tSec) {
  // first index with tr.t >= tSec (tr.t ascending)
  let lo = 0, hi = tr.t.length - 1;
  while (lo < hi) { const m = (lo + hi) >> 1; if (tr.t[m] < tSec) lo = m + 1; else hi = m; }
  return lo;
}

function rms(a) { let s = 0; for (const v of a) s += v * v; return a.length ? Math.sqrt(s / a.length) : 0; }

/**
 * Scores an `analyseRecording()` result against a `generateSweep()` truth.
 * Returns plain numbers: direction accuracy/latency, reversal & row-switch precision/recall, displacement errors
 * (gyro x D, accel, fused) in inches over the moving window, sigma coverage, approach and blur errors.
 */
export function scoreSweep(sim, an, opts = {}) {
  const { truth, truthEvents: te, tMove0, tMove1, cfg } = sim;
  const tr = an.traces;
  const res = {};
  // ---- direction accuracy inside strokes (skip the first 15% of each stroke: the rate is still ramping up) ----
  let ok = 0, tot = 0, okH = 0, totH = 0, okV = 0, totV = 0;
  const latH = [], latV = [];
  for (const s of te.hStrokes) {
    const want = s.dirX > 0 ? 2 : 1;
    let first = -1;
    for (let i = idxAt(tr, s.t0); i < tr.t.length && tr.t[i] < s.t1; i++) {
      if (first < 0 && tr.dirCode[i] === want) first = tr.t[i];
      if (tr.t[i] >= s.t0 + 0.15 * (s.t1 - s.t0)) { totH++; tot++; if (tr.dirCode[i] === want) { okH++; ok++; } }
    }
    latH.push(first < 0 ? (s.t1 - s.t0) * 1000 : (first - s.t0) * 1000);
  }
  for (const s of te.vStrokes) {
    const want = s.dirY > 0 ? 4 : 3;
    let first = -1;
    for (let i = idxAt(tr, s.t0); i < tr.t.length && tr.t[i] < s.t1; i++) {
      if (first < 0 && tr.dirCode[i] === want) first = tr.t[i];
      if (tr.t[i] >= s.t0 + 0.15 * (s.t1 - s.t0)) { totV++; tot++; if (tr.dirCode[i] === want) { okV++; ok++; } }
    }
    latV.push(first < 0 ? (s.t1 - s.t0) * 1000 : (first - s.t0) * 1000);
  }
  res.dirAccuracy = tot ? ok / tot : 0;
  res.dirAccuracyH = totH ? okH / totH : 0;
  res.dirAccuracyV = totV ? okV / totV : 0;
  res.dirLatencyMs = latH.concat(latV).reduce((a, b) => a + b, 0) / Math.max(1, latH.length + latV.length);

  // ---- reversals ----
  const evs = an.events;
  const revs = [];
  for (let i = 0; i < evs.length; i++) if (evs[i].type === 3) revs.push({ tZero: evs[i].t, tEmit: evs[i].tEmit, dir: evs[i].value });
  // truth windows: from the end of the previous H leg to the start of the next one
  const hs = te.hStrokes;
  let tp = 0; const used = new Set(); const revLat = [];
  for (let k = 1; k < hs.length; k++) {
    const lo = hs[k - 1].t1 - 0.12, hi = hs[k].t0 + 0.12;
    for (let j = 0; j < revs.length; j++) {
      if (used.has(j)) continue;
      if (revs[j].tZero >= lo && revs[j].tZero <= hi && revs[j].dir === (hs[k].dirX > 0 ? 2 : 1)) { used.add(j); tp++; revLat.push((revs[j].tEmit - hs[k].t0) * 1000); break; }
    }
  }
  res.reversalTruth = Math.max(0, hs.length - 1);
  res.reversalDetected = revs.length;
  res.reversalTP = tp;
  res.reversalFP = revs.length - tp;
  res.reversalFN = res.reversalTruth - tp;
  res.reversalConfirmLatencyMs = revLat.length ? revLat.reduce((a, b) => a + b, 0) / revLat.length : NaN;

  // ---- row switches ----
  const rows = evs.filter((e) => e.type === 4);
  let rtp = 0; const usedR = new Set(); let signOk = 0;
  for (const v of te.vStrokes) {
    for (let j = 0; j < rows.length; j++) {
      if (usedR.has(j)) continue;
      if (rows[j].t >= v.t0 - 0.1 && rows[j].t <= v.t1 + 0.15) { usedR.add(j); rtp++; if ((rows[j].value > 0) === (v.dirY > 0)) signOk++; break; }
    }
  }
  res.rowTruth = te.vStrokes.length; res.rowDetected = rows.length; res.rowTP = rtp; res.rowFP = rows.length - rtp; res.rowFN = res.rowTruth - rtp; res.rowSignOk = signOk;

  // ---- displacement over the moving window (relative to the position at motion start) ----
  const i0 = idxAt(tr, tMove0), i1 = idxAt(tr, tMove1);
  const errs = { gyroX: [], accX: [], fuseX: [], gyroY: [], accY: [], fuseY: [], accCamX: [] };
  let inSigma = 0, nSig = 0;
  const x0t = truth.xAim[i0], y0t = truth.yAim[i0], c0t = truth.xCam[i0];
  for (let i = i0; i <= i1 && i < tr.t.length; i++) {
    const tx = truth.xAim[i] - x0t, ty = truth.yAim[i] - y0t, tc = truth.xCam[i] - c0t;
    const ex = (tr.xGyroIn[i] - tr.xGyroIn[i0]) - tx;
    errs.gyroX.push(ex);
    errs.accX.push((tr.xAccIn[i] - tr.xAccIn[i0]) - tx);
    errs.accCamX.push((tr.xAccIn[i] - tr.xAccIn[i0]) - tc);
    errs.fuseX.push((tr.xFuseIn[i] - tr.xFuseIn[i0]) - tx);
    errs.gyroY.push((tr.yGyroIn[i] - tr.yGyroIn[i0]) - ty);
    errs.accY.push((tr.yAccIn ? (tr.yAccIn[i] - tr.yAccIn[i0]) : 0) - ty);
    errs.fuseY.push((tr.yFuseIn[i] - tr.yFuseIn[i0]) - ty);
    nSig++; if (Math.abs((tr.xFuseIn[i] - tr.xFuseIn[i0]) - tx) <= 2 * tr.sigmaXIn[i]) inSigma++;
  }
  for (const k in errs) res['rmsIn_' + k] = rms(errs[k]);
  const last = errs.gyroX.length - 1;
  res.finalErrIn_gyroX = errs.gyroX[last]; res.finalErrIn_accX = errs.accX[last]; res.finalErrIn_fuseX = errs.fuseX[last];
  res.finalErrIn_gyroY = errs.gyroY[last];
  let pl = 0; for (let i = i0 + 1; i <= i1 && i < tr.t.length; i++) pl += Math.abs(truth.xAim[i] - truth.xAim[i - 1]);
  res.pathLenX = pl;
  res.sigmaCoverage2 = nSig ? inSigma / nSig : 0;
  // ---- 1 s window: error accumulated over the first second of motion ----
  const iw = Math.min(idxAt(tr, tMove0 + 1.0), tr.t.length - 1);
  res.err1s_gyroX = (tr.xGyroIn[iw] - tr.xGyroIn[i0]) - (truth.xAim[iw] - x0t);
  res.err1s_accX = (tr.xAccIn[iw] - tr.xAccIn[i0]) - (truth.xAim[iw] - x0t);
  res.err1s_fuseX = (tr.xFuseIn[iw] - tr.xFuseIn[i0]) - (truth.xAim[iw] - x0t);

  // ---- approach (forward/back) ----
  const iEnd = tr.t.length - 1;
  res.dDTruthIn = truth.zD[iEnd] - truth.zD[Math.max(0, i0 - 1)];
  res.dDEstIn = tr.dDIn[iEnd] - tr.dDIn[Math.max(0, i0 - 1)];
  res.dDErrIn = res.dDEstIn - res.dDTruthIn;

  // ---- blur: window-integrated tracker blur vs truth |omega| x exposure x f ----
  const e = (opts.exposureMs || 8.333) * 0.001, f = opts.fPx || 2705;
  const be = [], bt = [];
  for (let i = i0; i <= i1 && i < tr.t.length; i++) {
    const trueB = f * D2R * e * Math.hypot(truth.wx[i], truth.wy[i]);
    bt.push(trueB); be.push(tr.blurPx[i]);
  }
  let se = 0, st = 0, sab = 0;
  for (let i = 0; i < be.length; i++) { se += (be[i] - bt[i]) ** 2; st += bt[i]; sab += Math.abs(be[i] - bt[i]); }
  res.blurTruthMeanPx = st / Math.max(1, bt.length);
  res.blurRmsErrPx = Math.sqrt(se / Math.max(1, be.length));
  res.blurRelErr = res.blurRmsErrPx / Math.max(1e-6, res.blurTruthMeanPx);
  res.blurTruthPeakPx = Math.max(...bt);
  res.blurEstPeakPx = Math.max(...be);
  void cfg;
  return res;
}
