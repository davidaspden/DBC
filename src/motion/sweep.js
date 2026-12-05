/**
 * M1 — Motion Lab core (`src/motion/sweep.js`): pure, DOM-free sweep analysis from devicemotion samples.
 *
 * Fusion-ready signals (nothing here is wired into the scanner yet):
 *   1. direction + confidence          -> `out.dirCode` (0 none, 1 L, 2 R, 3 U, 4 D), `out.dirConf`
 *   2. stroke / reversal / row events  -> `events` ring (EV_*), counters `out.reversals`, `out.rowSwitches`
 *   3. gyro x D displacement + sigma   -> `out.xGyroIn/yGyroIn` (+ `sigmaXIn/sigmaYIn`)
 *   4. accel displacement (low grade)  -> `out.xAccIn/yAccIn`, `out.vxAcc/vyAcc` (m/s)
 *   5. approach / standoff prior       -> `out.dDIn`, `out.dDSigmaIn`, `out.approach`, `out.vFwdMps`
 *   6. per-sample blur vector          -> `out.blurX/blurY/blurPx` (+ `blurForWindow` for an exposure window)
 *
 * Conventions (portrait phone, back camera facing the wall, Android Chrome devicemotion):
 *   device axes: x right, y up the screen, z out of the screen (camera looks along -z).
 *   W3C rotationRate (deg/s): beta = about x (+ = tilt camera UP), gamma = about y (+ = pan LEFT), alpha = about z.
 *   Some Android Chrome devices (Samsung A53 / Chrome 161) report a cyclic permutation: alpha→x, beta→y, gamma→z.
 *   `detectGyroMapping` / `mapRotationRate` switch only when gravity consistency wins by a clear margin; default is W3C.
 *   Wall-plane inches use `wallTan` (tan clamped at ±80°) so D·tan(θ) cannot blow up near ±90°.
 *   accelerationIncludingGravity reads +9.81 on y when the phone is upright and at rest.
 *   pan angle: + = camera aimed to the RIGHT; tilt angle: + = camera aimed UP.
 *   image axes for blur: x right, y DOWN, aligned to the upright portrait device (rotate for landscape streams).
 *
 * Hot path (`push`) is zero-allocation: only scalar `let` state, preallocated Float64Array/Float32Array rings and
 * one preallocated `out` struct that is mutated in place.
 */

const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;
const IN_PER_M = 39.3700787;
const LEAK_TAU_S = 0.35; // leaky lateral velocity used for direction / row logic

export const DIR_NONE = 0;
export const DIR_LEFT = 1;
export const DIR_RIGHT = 2;
export const DIR_UP = 3;
export const DIR_DOWN = 4;
export const DIR_LABELS = ['-', 'L', 'R', 'U', 'D'];

export const EV_STROKE_START = 1; // value: dir code (1..4)
export const EV_STROKE_END = 2; // value: signed stroke displacement in wall inches (gyro x D)
export const EV_REVERSAL = 3; // value: new horizontal direction code (1|2); time = zero-crossing time
export const EV_ROW_SWITCH = 4; // value: signed rows moved so far in this vertical stroke (+ = down the wall)
export const EV_STILL = 5; // value: 1 enter, 0 leave
export const EV_APPROACH = 6; // value: +1 approaching wall, -1 retreating, 0 stopped
export const EV_NAMES = ['', 'stroke+', 'stroke-', 'reversal', 'row', 'still', 'approach'];

/** Default tunables. Thresholds are angular rates so they do not depend on standoff D. */
export const SWEEP_DEFAULTS = Object.freeze({
  standoffIn: 36, // D: camera -> wall (in); gyro angle x D = wall displacement
  pitchWIn: 16, // tote pitch width (FC profile)
  pitchHIn: 14, // tote pitch height
  invertPan: false,
  invertTilt: false,
  velTauMs: 30, // EMA time constant for angular rate smoothing
  dirEnterDps: 20, // |rate| to start a stroke
  dirExitDps: 9, // |rate| to end a stroke (hysteresis)
  reversalMinIn: 2, // new stroke must travel this far (wall inches) to confirm a reversal
  reversalWindowMs: 200, // ... within this time of the new stroke starting
  reversalGapMs: 700, // max pause between opposite strokes to call it a reversal
  rowMinFrac: 0.55, // fraction of tote pitch H that makes a row switch
  rowEndHoldMs: 90, // vertical rate must stay below exit this long to end a vertical stroke
  stillGyroDps: 4,
  stillAccMps2: 0.8, // per-sample (60 Hz) change in linear accel that still counts as quiet
  stillAccAbsMps2: 1.0, // ... and the bias-removed acceleration itself must be this small
  stillMs: 150,
  biasCalMs: 300, // gyro / accel bias learns while still for at least this long
  biasTauMs: 120,
  gravityTauMs: 1000, // fallback gravity tracker (only when no linear acceleration is provided)
  accLeakTauS: 0, // lateral velocity leak (s); 0 = pure integration with ZUPT only (best <=2 s; leaks hurt back-and-forth paths)
  posLeakTauS: 0, // lateral position leak (s); 0 = off
  fuseAccel: true, // add leaky lateral accel velocity / D to the gyro rate for stroke + row logic (catches sidesteps)
  approachMps: 0.12,
  approachMinIn: 5, // displacement since stillness required before flagging approach / retreat // |forward velocity| to call approach / retreat
  accSigmaMps2: 0.12, // residual accel bias sigma (uncertainty model)
  gyroBiasSigmaDps: 0.4, // residual gyro bias sigma after still calibration
  gyroScaleSigma: 0.03,
  standoffSigmaFrac: 0.1, // 1-sigma error on the assumed D
  fPx: 2705, // focal length in px (focalPx(2160,3840,70.7)); the page overrides per resolution
  exposureMs: 8.333, // exposure time for the per-sample blur vector (default 1/120 s)
});

export function focalPx(widthPx = 2160, heightPx = 3840, hfovDeg = 70.7) {
  const longPx = widthPx > heightPx ? widthPx : heightPx;
  return (longPx * 0.5) / Math.tan(hfovDeg * 0.5 * D2R);
}

/** Pixels per Code-128 module for the FC label at standoff `distIn` (label 3.5 in, 176 modules). */
export function pxPerModuleAt(distIn, fPx, labelIn = 3.5, modules = 176) {
  return (fPx * (labelIn / modules)) / distIn;
}

/** tan(deg) with the angle clamped so wall-plane inches stay finite near ±90°. */
export const WALL_TAN_CAP_DEG = 80;
export function wallTan(deg) {
  const cap = WALL_TAN_CAP_DEG;
  const a = deg > cap ? cap : (deg < -cap ? -cap : deg);
  return Math.tan(a * D2R);
}

// ---- rotationRate axis mapping ------------------------------------------------
// Recorders pack rotationRate as W3C (beta, gamma, alpha) in rot[i*3 + 0/1/2], including
// older Motion Lab logs. `mapRotationRate` / `packedToDevice` turn that into device-frame (wx, wy, wz).
export const GYRO_MAP_W3C = 0;     // wx=beta, wy=gamma, wz=alpha  (W3C DeviceMotion)
export const GYRO_MAP_CYCLIC = 1;  // wx=alpha, wy=beta, wz=gamma  (A53 / Chrome 161 Android)
export const GYRO_MAP_AUTO = -1;
export const GYRO_MAP_NAMES = Object.freeze(['w3c', 'cyclic']);

/** Raw rotationRate (alpha, beta, gamma) -> device-frame (wx, wy, wz). Unknown ids fall back to W3C. */
export function mapRotationRate(alpha, beta, gamma, mapId) {
  const A = alpha === alpha && alpha != null ? alpha : 0;
  const B = beta === beta && beta != null ? beta : 0;
  const G = gamma === gamma && gamma != null ? gamma : 0;
  if (mapId === GYRO_MAP_CYCLIC) return [A, B, G];
  return [B, G, A];
}

/** Packed recorder triple (beta, gamma, alpha) -> (wx, wy, wz) under `mapId`. */
export function packedToDevice(r0, r1, r2, mapId) {
  if (mapId === GYRO_MAP_CYCLIC) return [r2, r0, r1];
  return [r0, r1, r2];
}

const GYRO_MAP_PERMS = Object.freeze([
  { id: GYRO_MAP_W3C, name: 'w3c', idx: [0, 1, 2] },
  { id: GYRO_MAP_CYCLIC, name: 'cyclic', idx: [2, 0, 1] },
  { id: 2, name: 'p021', idx: [0, 2, 1] },
  { id: 3, name: 'p102', idx: [1, 0, 2] },
  { id: 4, name: 'p120', idx: [1, 2, 0] },
  { id: 5, name: 'p210', idx: [2, 1, 0] },
]);

function gyroMapAngleScore(rec, idx, first, last) {
  // Integrate ω under this packing permutation and compare predicted gravity to acc−lin (or acc).
  let g0x = 0, g0y = 9.81, g0z = 0, got = 0;
  const ix = idx[0], iy = idx[1], iz = idx[2];
  for (let i = first; i < last; i++) {
    const k = (i % rec.cap) * 3;
    const lx = rec.lin[k], ly = rec.lin[k + 1], lz = rec.lin[k + 2];
    const ax = rec.acc[k], ay = rec.acc[k + 1], az = rec.acc[k + 2];
    if (lx === lx && ly === ly && lz === lz && ax === ax) {
      g0x = ax - lx; g0y = ay - ly; g0z = az - lz; got = 1; break;
    }
    if (ax === ax && ay === ay && az === az) { g0x = ax; g0y = ay; g0z = az; got = 1; break; }
  }
  if (!got) return { mean: 180, p95: 180, max: 180, end: 180, gTravel: 0 };
  let gx = g0x, gy = g0y, gz = g0z;
  const n0 = Math.sqrt(gx * gx + gy * gy + gz * gz) || 9.81;
  gx *= 9.81 / n0; gy *= 9.81 / n0; gz *= 9.81 / n0;
  const g0sx = gx, g0sy = gy, g0sz = gz;
  let sum = 0, nAng = 0, maxAng = 0, endAng = 0, gTravel = 0;
  const angBuf = [];
  for (let i = first + 1; i < last; i++) {
    const a = (i - 1) % rec.cap, b = i % rec.cap;
    const dt = (rec.t[b] - rec.t[a]) * 0.001;
    if (!(dt > 0) || dt > 0.25) continue;
    const ja = a * 3, jb = b * 3;
    const wx = 0.5 * (rec.rot[ja + ix] + rec.rot[jb + ix]) * D2R;
    const wy = 0.5 * (rec.rot[ja + iy] + rec.rot[jb + iy]) * D2R;
    const wz = 0.5 * (rec.rot[ja + iz] + rec.rot[jb + iz]) * D2R;
    // dg = -ω × g
    const dgx = -(wy * gz - wz * gy);
    const dgy = -(wz * gx - wx * gz);
    const dgz = -(wx * gy - wy * gx);
    gx += dgx * dt; gy += dgy * dt; gz += dgz * dt;
    const ng = Math.sqrt(gx * gx + gy * gy + gz * gz);
    if (ng > 1e-6) { const s = 9.81 / ng; gx *= s; gy *= s; gz *= s; }
    const k = b * 3;
    let mx, my, mz;
    const lx = rec.lin[k], ly = rec.lin[k + 1], lz = rec.lin[k + 2];
    const ax = rec.acc[k], ay = rec.acc[k + 1], az = rec.acc[k + 2];
    if (lx === lx && ax === ax) { mx = ax - lx; my = ay - ly; mz = az - lz; }
    else if (ax === ax) { mx = ax; my = ay; mz = az; }
    else continue;
    const nm = Math.sqrt(mx * mx + my * my + mz * mz);
    if (!(nm > 1)) continue;
    let c = (gx * mx + gy * my + gz * mz) / (9.81 * nm);
    if (c > 1) c = 1; else if (c < -1) c = -1;
    const ang = Math.acos(c) * R2D;
    sum += ang; nAng++; if (ang > maxAng) maxAng = ang; endAng = ang;
    angBuf.push(ang);
    let cg = (mx * g0sx + my * g0sy + mz * g0sz) / (nm * 9.81);
    if (cg > 1) cg = 1; else if (cg < -1) cg = -1;
    const trav = Math.acos(cg) * R2D;
    if (trav > gTravel) gTravel = trav;
  }
  if (!nAng) return { mean: 180, p95: 180, max: 180, end: 180, gTravel: 0 };
  angBuf.sort((x, y) => x - y);
  const p95 = angBuf[Math.min(angBuf.length - 1, Math.floor(0.95 * (angBuf.length - 1)))];
  return { mean: sum / nAng, p95, max: maxAng, end: endAng, gTravel };
}

/**
 * Scores gravity-consistency of packed rotationRate mappings and, if the margin is clear,
 * recommends W3C or the cyclic (A53) map. Unnamed permutations can win the score table but
 * never auto-apply. Returns a plain object (analysis path; allocation is fine).
 *
 * `rec.rot` must be packed as W3C (beta, gamma, alpha), which is how Motion Lab records and exports it.
 */
export function detectGyroMapping(rec, opts = {}) {
  const [first, last] = recorderSpan(rec);
  const n = last - first;
  const scores = [];
  for (let p = 0; p < GYRO_MAP_PERMS.length; p++) {
    const perm = GYRO_MAP_PERMS[p];
    const sc = gyroMapAngleScore(rec, perm.idx, first, last);
    scores.push({ id: perm.id, name: perm.name, ...sc });
  }
  const gTravel = scores[0] ? scores[0].gTravel : 0;
  const holdMean = gyroMapHoldScore(rec, first, last).mean;
  const named = scores.filter((s) => s.id === GYRO_MAP_W3C || s.id === GYRO_MAP_CYCLIC).slice().sort((a, b) => a.mean - b.mean);
  const all = scores.slice().sort((a, b) => a.mean - b.mean);
  const winner = named[0];
  const second = named[1];
  const margin = second && winner ? second.mean - winner.mean : 0;
  // clear margin: enough gravity travel, winner beats hold-g0 and the other named map, and no unnamed perm is dramatically better
  const unnamedBest = all.find((s) => s.id !== GYRO_MAP_W3C && s.id !== GYRO_MAP_CYCLIC);
  const unnamedSteals = unnamedBest && unnamedBest.mean < winner.mean * 0.7 && (winner.mean - unnamedBest.mean) >= 3;
  const enoughMotion = n >= 60 && gTravel >= 10;
  const beatsHold = winner.mean < holdMean * 0.7;
  const clear = margin >= 4 || (winner && second && winner.mean * 1.8 <= second.mean);
  const confident = !!(enoughMotion && beatsHold && clear && !unnamedSteals && winner && winner.mean < 15);
  const mapId = confident ? winner.id : GYRO_MAP_W3C;
  return {
    mapId, name: GYRO_MAP_NAMES[mapId] || 'w3c', confident: confident ? 1 : 0,
    margin, gTravel, holdMean, n, scores: all, winnerName: winner ? winner.name : 'w3c',
  };
}

function gyroMapHoldScore(rec, first, last) {
  // Frozen g0 vs measured gravity; same loop as gyroMapAngleScore with ω = 0.
  let g0x = 0, g0y = 9.81, g0z = 0, got = 0;
  for (let i = first; i < last; i++) {
    const k = (i % rec.cap) * 3;
    const lx = rec.lin[k], ly = rec.lin[k + 1], lz = rec.lin[k + 2];
    const ax = rec.acc[k], ay = rec.acc[k + 1], az = rec.acc[k + 2];
    if (lx === lx && ax === ax) { g0x = ax - lx; g0y = ay - ly; g0z = az - lz; got = 1; break; }
    if (ax === ax) { g0x = ax; g0y = ay; g0z = az; got = 1; break; }
  }
  if (!got) return { mean: 180 };
  const n0 = Math.sqrt(g0x * g0x + g0y * g0y + g0z * g0z) || 9.81;
  g0x *= 9.81 / n0; g0y *= 9.81 / n0; g0z *= 9.81 / n0;
  let sum = 0, nAng = 0;
  for (let i = first; i < last; i++) {
    const k = (i % rec.cap) * 3;
    const lx = rec.lin[k], ly = rec.lin[k + 1], lz = rec.lin[k + 2];
    const ax = rec.acc[k], ay = rec.acc[k + 1], az = rec.acc[k + 2];
    let mx, my, mz;
    if (lx === lx && ax === ax) { mx = ax - lx; my = ay - ly; mz = az - lz; }
    else if (ax === ax) { mx = ax; my = ay; mz = az; }
    else continue;
    const nm = Math.sqrt(mx * mx + my * my + mz * mz);
    if (!(nm > 1)) continue;
    let c = (g0x * mx + g0y * my + g0z * mz) / (9.81 * nm);
    if (c > 1) c = 1; else if (c < -1) c = -1;
    sum += Math.acos(c) * R2D; nAng++;
  }
  return { mean: nAng ? sum / nAng : 180 };
}

export function resolveGyroMap(rec, requested, opts = {}) {
  if (requested === GYRO_MAP_W3C || requested === 'w3c' || requested === 0) {
    return { mapId: GYRO_MAP_W3C, name: 'w3c', confident: 1, source: 'manual', detect: null };
  }
  if (requested === GYRO_MAP_CYCLIC || requested === 'cyclic' || requested === 1) {
    return { mapId: GYRO_MAP_CYCLIC, name: 'cyclic', confident: 1, source: 'manual', detect: null };
  }
  const detect = detectGyroMapping(rec, opts);
  return { mapId: detect.mapId, name: detect.name, confident: detect.confident, source: detect.confident ? 'auto' : 'default-w3c', detect };
}

export const EV_CAP = 512;
export const EV_STRIDE = 4; // type, tMs (event time; zero-crossing time for reversals), value, tEmitMs (when it was confirmed)

/** Creates the preallocated output struct (all numeric). */
export function createSweepOut() {
  return {
    t: 0, n: 0, dtMs: 0, rateHz: 0,
    dirCode: 0, dirConf: 0, hDir: 0, vDir: 0, strokeActive: 0,
    panRateDps: 0, tiltRateDps: 0, rollRateDps: 0, panAccDps2: 0, tReverseMs: -1,
    panDeg: 0, tiltDeg: 0, camTiltDeg: 0,
    xGyroIn: 0, yGyroIn: 0, sigmaXIn: 0, sigmaYIn: 0, sigmaGyroXIn: 0, sigmaGyroYIn: 0, sinceStillMs: 0, xFuseIn: 0, yFuseIn: 0,
    xAccIn: 0, yAccIn: 0, vxAcc: 0, vyAcc: 0,
    dDIn: 0, dDSigmaIn: 0, vFwdMps: 0, approach: 0,
    still: 1, reversals: 0, rowSwitches: 0, rowsMoved: 0, strokes: 0,
    blurX: 0, blurY: 0, blurPx: 0, blurAngleDeg: 0, blurRotPx: 0, blurTrPx: 0, blurModules: 0,
    gyroBiasX: 0, gyroBiasY: 0, gyroBiasZ: 0, biasReady: 0, stillAccumMs: 0,
  };
}

/**
 * Creates a sweep tracker. `push(tMs, ax,ay,az, lx,ly,lz, rx,ry,rz)`:
 *   a* = accelerationIncludingGravity (m/s^2, NaN if absent), l* = linear acceleration (`acceleration`, NaN if absent),
 *   r* = rotationRate as (beta, gamma, alpha) = about device (x, y, z) in deg/s.
 * Reads `tracker.out`, `tracker.events`, `tracker.evCount` afterwards. `reset()` clears everything but keeps config.
 */
export function createSweepTracker(userCfg = {}) {
  const cfg = { ...SWEEP_DEFAULTS, ...userCfg };
  const out = createSweepOut();
  const events = new Float64Array(EV_CAP * EV_STRIDE);
  const api = { out, events, evCount: 0, cfg, push, reset, setStandoff, anchorStandoff, setConfig, eventAt };

  // --- state (scalars) ---
  let n = 0;
  let tPrev = 0, tFirst = 0;
  let rateEma = 0;
  // bias
  let bgx = 0, bgy = 0, bgz = 0; // gyro bias, dps (device frame)
  let bax = 0, bay = 0, baz = 0; // linear accel bias, m/s^2 (device frame)
  let stillAccum = 0, stillFlag = 1, sGyroMag = 0, sAccMag = 0, sAccAbs = 0, smx = 0, smy = 0, smz = 0;
  let sinceStill = 0;
  // gravity tracker (specific force frame)
  let gx = 0, gy = 0, gz = 0, gInit = 0;
  // orientation (integrated)
  let panDeg = 0, tiltDeg = 0, tilt0Deg = 0;
  let rollDeg = 0;
  // smoothed rates (world pan/tilt, dps)
  let sPan = 0, sTilt = 0, sRoll = 0, aPan = 0, sPanPrev = 0;
  // direction state machines
  let hDir = 0, vDir = 0, lastHDir = 0, tHEnd = -1e9, tZeroCross = 0;
  let vQuietMs = 0, hStrokeActive = 0;
  let vStrokeActive = 0, prevSignPan = 0;
  let rawPanPrev = 0, rawTiltPrev = 0, fPanPrev = 0, hStrokeDisp = 0, vStrokeDisp = 0;
  let rowRun = 0, rowQuiet = 0, dyAcc = 0, rowsEmitted = 0;
  let vLx = 0, vLy = 0, pwx = 0, pwy = 0, pwz = 0, revPending = 0, revTime = 0, revStartMs = 0;
  // accel integration (world frame)
  let vx = 0, vy = 0, vz = 0, px = 0, py = 0, pz = 0;
  let approach = 0, approachCand = 0, approachHold = 0;
  let reversals = 0, rowSwitches = 0, rowsMoved = 0, strokes = 0;
  let dirCode = 0, dirConf = 0;
  let tSinceStillMs = 0, movingMs = 0, biasReady = 0;

  function setConfig(c) { Object.assign(cfg, c); }
  function setStandoff(inches) { if (inches > 0) cfg.standoffIn = inches; }
  /** Re-anchor the approach prior (e.g. when auto-D commits a new standoff): dD restarts at 0 with fresh uncertainty. */
  function anchorStandoff(inches) { setStandoff(inches); pz = 0; vz = 0; movingMs = 0; }

  function reset() {
    n = 0; tPrev = 0; tFirst = 0; rateEma = 0;
    bgx = bgy = bgz = 0; bax = bay = baz = 0;
    stillAccum = 0; stillFlag = 1; sGyroMag = 0; sAccMag = 0; sAccAbs = 0; sinceStill = 0; smx = smy = smz = 0;
    gx = gy = gz = 0; gInit = 0;
    panDeg = tiltDeg = tilt0Deg = rollDeg = 0;
    sPan = sTilt = sRoll = aPan = sPanPrev = 0;
    hDir = vDir = lastHDir = 0; tHEnd = -1e9; tZeroCross = 0;
    vQuietMs = 0; hStrokeActive = 0; vStrokeActive = 0; prevSignPan = 0;
    vx = vy = vz = px = py = pz = 0;
    rawPanPrev = rawTiltPrev = fPanPrev = hStrokeDisp = vStrokeDisp = 0; rowRun = rowQuiet = dyAcc = rowsEmitted = 0;
    vLx = vLy = pwx = pwy = pwz = 0; revPending = 0; revTime = 0;
    approach = approachCand = approachHold = 0;
    reversals = rowSwitches = rowsMoved = strokes = 0;
    dirCode = 0; dirConf = 0; tSinceStillMs = 0; movingMs = 0; biasReady = 0;
    api.evCount = 0;
    const fresh = createSweepOut();
    for (const k in fresh) out[k] = fresh[k];
  }

  function emit(type, tMs, value, tEmit) {
    const i = (api.evCount % EV_CAP) * EV_STRIDE;
    events[i] = type; events[i + 1] = tMs; events[i + 2] = value; events[i + 3] = tEmit === undefined ? tMs : tEmit;
    api.evCount++;
  }

  /** Returns events[idx] = [type, t, value, tEmit] via a caller-supplied 4-array (no allocation when `dst` is provided). */
  function eventAt(idx, dst) {
    const d = dst || new Float64Array(4);
    const i = (idx % EV_CAP) * EV_STRIDE;
    d[0] = events[i]; d[1] = events[i + 1]; d[2] = events[i + 2]; d[3] = events[i + 3];
    return d;
  }

  function push(tMs, ax, ay, az, lx, ly, lz, rx, ry, rz) {
    if (n === 0) { tFirst = tMs; tPrev = tMs - 16.7; }
    let dtMs = tMs - tPrev;
    if (!(dtMs > 0)) return;
    if (dtMs > 250) dtMs = 16.7; // sensor gap: do not integrate across it
    if (dtMs < 0.5) dtMs = 0.5;
    const dt = dtMs * 0.001;
    tPrev = tMs;
    n++;
    rateEma += ((1000 / dtMs) - rateEma) * (n < 4 ? 1 : 0.05);

    // ---- gyro: bias removal, device-frame rates in rad/s ----
    const wx = rx - bgx, wy = ry - bgy, wz = rz - bgz; // dps
    const wxr = wx * D2R, wyr = wy * D2R, wzr = wz * D2R;

    // ---- gravity tracker (needed for initial tilt, and linear accel fallback) ----
    const haveG = ax === ax && ay === ay && az === az;
    if (haveG) {
      if (!gInit) { gx = ax; gy = ay; gz = az; gInit = 1; }
      else {
        // rotate the gravity vector with the body: g' = -w x g
        const dgx = -(wyr * gz - wzr * gy);
        const dgy = -(wzr * gx - wxr * gz);
        const dgz = -(wxr * gy - wyr * gx);
        gx += dgx * dt; gy += dgy * dt; gz += dgz * dt;
      }
    }
    // linear acceleration (device frame)
    let lax, lay, laz;
    if (lx === lx && ly === ly && lz === lz) { lax = lx; lay = ly; laz = lz; }
    else if (haveG) {
      lax = ax - gx; lay = ay - gy; laz = az - gz;
      const lm2 = lax * lax + lay * lay + laz * laz;
      const k = (dt / (cfg.gravityTauMs * 0.001)) / (1 + lm2); // trust accel as gravity when quiet
      gx += (ax - gx) * k; gy += (ay - gy) * k; gz += (az - gz) * k;
    } else { lax = 0; lay = 0; laz = 0; }
    lax -= bax; lay -= bay; laz -= baz;

    // ---- stillness (ZUPT) + bias learning ----
    const gMag = Math.sqrt(wx * wx + wy * wy + wz * wz);
    // accel stillness = small sample-to-sample change (differencing removes any constant bias)
    const rax = lax + bax, ray = lay + bay, raz = laz + baz;
    if (n === 1) { smx = rax; smy = ray; smz = raz; }
    const ddx = rax - smx, ddy = ray - smy, ddz = raz - smz;
    smx = rax; smy = ray; smz = raz;
    const aMag = Math.sqrt(ddx * ddx + ddy * ddy + ddz * ddz);
    const aAbs = Math.sqrt(lax * lax + lay * lay + laz * laz); // residual after bias removal
    const kS = dt / 0.06;
    sGyroMag += (gMag - sGyroMag) * (kS > 1 ? 1 : kS);
    sAccMag += (aMag - sAccMag) * (kS > 1 ? 1 : kS);
    sAccAbs += (aAbs - sAccAbs) * (kS > 1 ? 1 : kS);
    const quiet = sGyroMag < cfg.stillGyroDps && sAccMag < cfg.stillAccMps2 && sAccAbs < cfg.stillAccAbsMps2;
    if (quiet) stillAccum += dtMs; else stillAccum = 0;
    const nowStill = stillAccum >= cfg.stillMs ? 1 : 0;
    if (nowStill !== stillFlag) { stillFlag = nowStill; emit(EV_STILL, tMs, nowStill); }
    if (nowStill) { sinceStill = 0; tSinceStillMs = 0; } else { sinceStill += dtMs; tSinceStillMs += dtMs; movingMs += dtMs; }
    if (stillAccum >= cfg.biasCalMs) {
      biasReady = 1;
      const kb = dtMs / cfg.biasTauMs;
      bgx += (rx - bgx) * kb; bgy += (ry - bgy) * kb; bgz += (rz - bgz) * kb;
      // accel bias only when linear accel is provided by the OS (otherwise gravity tracker handles it)
      bax += (lax + bax - bax) * kb; bay += (lay + bay - bay) * kb; baz += (laz + baz - baz) * kb;
    }

    // ---- orientation: camera tilt from gravity (first sample) then integrate (trapezoid) ----
    if (n === 1 && haveG) {
      const m = Math.sqrt(gy * gy + gz * gz);
      if (m > 3) { tilt0Deg = Math.atan2(-gz, gy) * R2D; tiltDeg = 0; }
    }
    // world pan/tilt rates (dps) from device rates, using the current camera tilt
    const camTilt = (tilt0Deg + tiltDeg) * D2R;
    const cT = Math.cos(camTilt), sT = Math.sin(camTilt);
    let rawPan = wz * sT - wy * cT;
    let rawTilt = wx;
    if (cfg.invertPan) rawPan = -rawPan;
    if (cfg.invertTilt) rawTilt = -rawTilt;
    const panOld = panDeg, tiltOld = tiltDeg;
    if (n === 1) { rawPanPrev = rawPan; rawTiltPrev = rawTilt; }
    panDeg += 0.5 * (rawPan + rawPanPrev) * dt;
    tiltDeg += 0.5 * (rawTilt + rawTiltPrev) * dt;
    rawPanPrev = rawPan; rawTiltPrev = rawTilt;
    rollDeg += wz * dt;
    const kV = dt / ((cfg.velTauMs * 0.001) + dt);
    sPanPrev = sPan;
    sPan += (rawPan - sPan) * kV;
    sTilt += (rawTilt - sTilt) * kV;
    sRoll += (wz - sRoll) * kV;

    // ---- accel integration in the wall frame (trapezoid, ZUPT) ----
    // world = Ry(-pan) * Rx(camTilt) * dev  (x right, y up, z toward the user)
    const cp = Math.cos(panDeg * D2R), sp = Math.sin(panDeg * D2R);
    const ct = Math.cos((tilt0Deg + tiltDeg) * D2R), st = Math.sin((tilt0Deg + tiltDeg) * D2R);
    const ry1 = lay * ct - laz * st;
    const rz1 = lay * st + laz * ct;
    let wxw = lax * cp - rz1 * sp;
    let wzw = lax * sp + rz1 * cp;
    let wyw = ry1;
    if (nowStill) { vx = 0; vy = 0; vz = 0; vLx = 0; vLy = 0; wxw = 0; wyw = 0; wzw = 0; }
    else if (quiet) { // early soft ZUPT: gyro and accel both quiet, so bleed the velocity off before the 150 ms hold completes
      const dmp = 1 - (dt > 0.05 ? 1 : dt / 0.05);
      vx *= dmp; vy *= dmp; vz *= dmp; vLx *= dmp; vLy *= dmp;
    }
    // lateral velocity/position leak (short-window displacement, bounded drift); forward/back (z) is a plain
    // integral since the last stillness because its uncertainty is reported explicitly.
    const leak = cfg.accLeakTauS > 0 ? 1 - dt / cfg.accLeakTauS : 1;
    const leakP = cfg.posLeakTauS > 0 ? 1 - dt / cfg.posLeakTauS : 1;
    const vxOld = vx, vyOld = vy, vzOld = vz;
    vx = vx * leak + 0.5 * (wxw + pwx) * dt; vy = vy * leak + 0.5 * (wyw + pwy) * dt; vz += 0.5 * (wzw + pwz) * dt;
    px = px * leakP + 0.5 * (vx + vxOld) * dt; py = py * leakP + 0.5 * (vy + vyOld) * dt; pz += 0.5 * (vz + vzOld) * dt;
    const leakL = 1 - dt / LEAK_TAU_S;
    const vLxOld = vLx, vLyOld = vLy;
    vLx = vLx * leakL + 0.5 * (wxw + pwx) * dt; vLy = vLy * leakL + 0.5 * (wyw + pwy) * dt;
    pwx = wxw; pwy = wyw; pwz = wzw;

    // ---- fused aim velocity (angular-equivalent dps): gyro rate + leaky lateral camera velocity / D ----
    const Dm = cfg.standoffIn * 0.0254;
    const kf = cfg.fuseAccel ? R2D / Dm : 0;
    const fPan = sPan + kf * 0.5 * (vLx + vLxOld);
    const fTilt = sTilt + kf * 0.5 * (vLy + vLyOld);
    const aInst = (fPan - fPanPrev) / dt;
    fPanPrev = fPan;
    aPan += (aInst - aPan) * (dt / (0.06 + dt));
    // aim displacement increments over this sample (wall inches; y + = down)
    const Din = cfg.standoffIn;
    const incX = Din * (wallTan(panDeg) - wallTan(panOld)) + (cfg.fuseAccel ? 0.5 * (vLx + vLxOld) * dt * IN_PER_M : 0);
    const incY = -Din * (wallTan(tiltDeg) - wallTan(tiltOld)) - (cfg.fuseAccel ? 0.5 * (vLy + vLyOld) * dt * IN_PER_M : 0);

    // ---- horizontal stroke / reversal state machine (hysteresis) ----
    const enter = cfg.dirEnterDps, exit = cfg.dirExitDps;
    const prevH = hDir;
    if (hDir === 0) {
      if (fPan > enter) hDir = 1; else if (fPan < -enter) hDir = -1;
    } else if (hDir > 0) {
      if (fPan < -enter) hDir = -1; else if (fPan < exit) hDir = 0;
    } else if (fPan > enter) hDir = 1; else if (fPan > -exit) hDir = 0;
    const sgn = fPan > 0 ? 1 : (fPan < 0 ? -1 : 0);
    if (sgn !== prevSignPan && sgn !== 0 && prevSignPan !== 0) tZeroCross = tMs - dtMs * 0.5;
    if (sgn !== 0) prevSignPan = sgn;
    if (hStrokeActive) hStrokeDisp += incX;
    if (hDir !== prevH) {
      if (prevH !== 0) {
        emit(EV_STROKE_END, tMs, hStrokeDisp);
        hStrokeActive = 0; lastHDir = prevH; tHEnd = tMs;
      }
      if (hDir !== 0) {
        strokes++;
        hStrokeActive = 1; hStrokeDisp = 0;
        emit(EV_STROKE_START, tMs, hDir > 0 ? DIR_RIGHT : DIR_LEFT);
        revPending = (lastHDir !== 0 && hDir !== lastHDir && (tMs - tHEnd) < cfg.reversalGapMs) ? 1 : 0;
        revTime = tZeroCross > tHEnd - 200 ? tZeroCross : tMs; revStartMs = tMs;
      } else revPending = 0;
    }
    // a reversal is confirmed once the new stroke has really travelled (rejects stop-overshoot blips)
    if (revPending) {
      if (tMs - revStartMs > cfg.reversalWindowMs) revPending = 0; // too slow: a drift blip, not a sweep
      else if ((hStrokeDisp * hDir) >= cfg.reversalMinIn) {
        revPending = 0; reversals++;
        emit(EV_REVERSAL, revTime, hDir > 0 ? DIR_RIGHT : DIR_LEFT, tMs);
      }
    }
    // ---- vertical stroke + row switches (displacement based) ----
    const prevV = vDir;
    if (vDir === 0) {
      if (fTilt > enter) vDir = 1; else if (fTilt < -enter) vDir = -1;
    } else if (vDir > 0) {
      if (fTilt < exit) vQuietMs += dtMs; else vQuietMs = 0;
      if (vQuietMs >= cfg.rowEndHoldMs) vDir = 0;
    } else {
      if (fTilt > -exit) vQuietMs += dtMs; else vQuietMs = 0;
      if (vQuietMs >= cfg.rowEndHoldMs) vDir = 0;
    }
    if (vStrokeActive) vStrokeDisp += incY;
    if (vDir !== prevV) {
      if (prevV !== 0) { emit(EV_STROKE_END, tMs, vStrokeDisp); vStrokeActive = 0; }
      if (vDir !== 0) {
        strokes++; vStrokeActive = 1; vStrokeDisp = 0; vQuietMs = 0;
        emit(EV_STROKE_START, tMs, vDir > 0 ? DIR_UP : DIR_DOWN);
      }
    }
    // The row accumulator starts as soon as the vertical rate leaves the noise floor (earlier than the stroke
    // threshold), so a short hop is not under-counted by the rate-smoothing lag.
    const aTilt = fTilt < 0 ? -fTilt : fTilt;
    if (aTilt > cfg.dirExitDps * 0.7) {
      rowQuiet = 0;
      if (!rowRun) { rowRun = 1; dyAcc = 0; rowsEmitted = 0; }
      dyAcc += incY;
      const rowsF = (dyAcc < 0 ? -dyAcc : dyAcc) / cfg.pitchHIn;
      const need = rowsEmitted === 0 ? cfg.rowMinFrac : rowsEmitted + cfg.rowMinFrac;
      if (rowsF >= need) {
        rowsEmitted++; rowSwitches++;
        rowsMoved += dyAcc >= 0 ? 1 : -1;
        emit(EV_ROW_SWITCH, tMs, dyAcc >= 0 ? rowsEmitted : -rowsEmitted);
      }
    } else if (rowRun) {
      if (rowRun) dyAcc += incY;
      rowQuiet += dtMs;
      if (rowQuiet >= cfg.rowEndHoldMs) { rowRun = 0; dyAcc = 0; rowsEmitted = 0; }
    }

    // live dominant direction + confidence (horizontal vs vertical)
    const aH = fPan < 0 ? -fPan : fPan, aV = aTilt;
    const spd = Math.sqrt(aH * aH + aV * aV);
    if (spd < exit) { dirCode = 0; dirConf = 0; }
    else if (aH >= aV) { dirCode = fPan > 0 ? DIR_RIGHT : DIR_LEFT; dirConf = (aH / spd) * (spd / (spd + enter * 0.5)); }
    else { dirCode = fTilt > 0 ? DIR_UP : DIR_DOWN; dirConf = (aV / spd) * (spd / (spd + enter * 0.5)); }

    // approach / retreat: forward = -z world; needs both a velocity and a displacement since stillness
    const vFwd = -vz;
    const dDm = pz * IN_PER_M;
    let cand = 0;
    if (vFwd > cfg.approachMps && -dDm > cfg.approachMinIn) cand = 1;
    else if (vFwd < -cfg.approachMps && dDm > cfg.approachMinIn) cand = -1;
    if (cand === approach) { approachCand = cand; approachHold = 0; }
    else if (cand === approachCand) {
      approachHold += dtMs;
      if (approachHold >= 60) { approach = cand; approachHold = 0; emit(EV_APPROACH, tMs, approach); }
    } else { approachCand = cand; approachHold = 0; }
    if (nowStill && approach !== 0) { approach = 0; approachCand = 0; emit(EV_APPROACH, tMs, 0); }

    // ---- fill output ----
    const D = cfg.standoffIn;
    out.t = tMs - tFirst; out.n = n; out.dtMs = dtMs; out.rateHz = rateEma;
    out.dirCode = dirCode; out.dirConf = dirConf; out.hDir = hDir; out.vDir = vDir;
    out.strokeActive = (hStrokeActive | vStrokeActive);
    out.panRateDps = sPan; out.tiltRateDps = sTilt; out.rollRateDps = sRoll; out.panAccDps2 = aPan;
    // time to horizontal reversal: decelerating towards zero
    if (hDir !== 0 && aPan * fPan < -400) out.tReverseMs = (-fPan / aPan) * 1000; else out.tReverseMs = -1;
    out.panDeg = panDeg; out.tiltDeg = tiltDeg; out.camTiltDeg = tilt0Deg + tiltDeg;
    const xg = D * wallTan(panDeg), yg = -D * wallTan(tiltDeg);
    out.xGyroIn = xg; out.yGyroIn = yg;
    const rel = Math.sqrt(cfg.gyroScaleSigma * cfg.gyroScaleSigma + cfg.standoffSigmaFrac * cfg.standoffSigmaFrac);
    const bT2 = D * (cfg.gyroBiasSigmaDps * D2R) * ((tMs - tFirst) * 0.001);
    const tsA = tSinceStillMs * 0.001;
    const accT = 0.5 * cfg.accSigmaMps2 * tsA * tsA * IN_PER_M; // accel bias/OU double-integrated since stillness
    const gX = Math.sqrt(bT2 * bT2 + (rel * xg) * (rel * xg) + 0.25), gY = Math.sqrt(bT2 * bT2 + (rel * yg) * (rel * yg) + 0.25);
    out.sigmaGyroXIn = gX; out.sigmaGyroYIn = gY;
    const aRelX = 0.15 * px * IN_PER_M, aRelY = 0.15 * py * IN_PER_M; // accel scale / orientation-coupling error ~ 15% of travel
    out.sigmaXIn = Math.sqrt(gX * gX + accT * accT + aRelX * aRelX); out.sigmaYIn = Math.sqrt(gY * gY + accT * accT + aRelY * aRelY);
    out.sinceStillMs = sinceStill;
    out.xAccIn = px * IN_PER_M; out.yAccIn = -py * IN_PER_M; // y: + = down the wall
    out.xFuseIn = xg + px * IN_PER_M; out.yFuseIn = yg - py * IN_PER_M; // aim shift = rotation share + camera translation
    out.vxAcc = vx; out.vyAcc = vy;
    out.dDIn = pz * IN_PER_M; // + = moved away from the wall, - = approached
    const ts = movingMs * 0.001; // time spent moving since the last anchor: error only grows while integrating
    out.dDSigmaIn = (0.5 * cfg.accSigmaMps2 * ts * ts + 0.02 * Math.abs(pz)) * IN_PER_M + 0.4;
    out.vFwdMps = vFwd; out.approach = approach;
    out.still = nowStill; out.reversals = reversals; out.rowSwitches = rowSwitches; out.rowsMoved = rowsMoved; out.strokes = strokes;
    out.biasReady = biasReady; out.stillAccumMs = stillAccum;
    // instantaneous blur vector (px smeared over one exposure), image axes x right / y down
    const eS = cfg.exposureMs * 0.001, fP = cfg.fPx;
    const dM = D * 0.0254;
    const rbx = fP * wyr * eS, rby = fP * wxr * eS;
    const tbx = -fP * vx * eS / dM, tby = fP * vy * eS / dM;
    out.blurRotPx = Math.sqrt(rbx * rbx + rby * rby);
    out.blurTrPx = Math.sqrt(tbx * tbx + tby * tby);
    out.blurX = rbx + tbx; out.blurY = rby + tby;
    out.blurPx = Math.sqrt(out.blurX * out.blurX + out.blurY * out.blurY);
    out.blurAngleDeg = Math.atan2(out.blurY, out.blurX) * R2D;
    out.blurModules = out.blurPx / (fP * (3.5 / 176) / D);
    out.gyroBiasX = bgx; out.gyroBiasY = bgy; out.gyroBiasZ = bgz;
  }

  reset();
  return api;
}

/**
 * Component of a blur vector ACROSS the bars (px). `barNormalDeg` is the structure-tensor bar-normal angle in image
 * space (0 = bars vertical, so the normal points along +x). Blur along the bars is harmless to a 1D decode.
 */
export function blurAcrossBars(blurX, blurY, barNormalDeg) {
  const a = barNormalDeg * D2R;
  return blurX * Math.cos(a) + blurY * Math.sin(a);
}

/**
 * Blur vector for a camera frame: scene smear in pixels over [t0Ms, t1Ms], from a recorded rotationRate window.
 *   dx = f * integral(omega_y) dt  (pan right -> scene moves left -> dx < 0),  dy = f * integral(omega_x) dt  (tilt up -> dy > 0).
 * Pure; reads the recorder, writes `dst` = {x,y,px,angleDeg,rollPx}. `halfDiagPx` scales the roll term.
 * `trVx/trVy` (optional, m/s lateral camera velocity) add the translation smear f*v*T/D.
 */
export function blurForWindow(rec, t0Ms, t1Ms, fPx, dst, bias, standoffIn = 36, trVx = 0, trVy = 0, halfDiagPx = 0) {
  const bx = bias ? bias[0] : 0, by = bias ? bias[1] : 0, bz = bias ? bias[2] : 0;
  const cnt = rec.count;
  const cap = rec.cap;
  const t = rec.t, rot = rec.rot;
  let ix = 0, iy = 0, iz = 0;
  const start = cnt > cap ? cnt - cap : 0;
  for (let i = start + 1; i < cnt; i++) {
    const a = (i - 1) % cap, b = i % cap;
    const ta = t[a], tb = t[b];
    if (tb <= t0Ms) continue;
    if (ta >= t1Ms) break;
    const lo = ta > t0Ms ? ta : t0Ms, hi = tb < t1Ms ? tb : t1Ms;
    if (hi <= lo) continue;
    const dts = (hi - lo) * 0.001;
    // linear interpolation of the rate at the window ends is overkill at 60 Hz; use the trapezoid midpoint
    const fa = tb > ta ? ((lo + hi) * 0.5 - ta) / (tb - ta) : 0;
    const bI = b * 3, aI = a * 3;
    ix += ((rot[aI] + (rot[bI] - rot[aI]) * fa) - bx) * dts;
    iy += ((rot[aI + 1] + (rot[bI + 1] - rot[aI + 1]) * fa) - by) * dts;
    iz += ((rot[aI + 2] + (rot[bI + 2] - rot[aI + 2]) * fa) - bz) * dts;
  }
  // ix/iy/iz are degrees accumulated about device x/y/z
  let x = fPx * Math.tan(iy * D2R);
  let y = fPx * Math.tan(ix * D2R);
  const dtS = (t1Ms - t0Ms) * 0.001;
  const dIn = standoffIn * 0.0254;
  const rollPx = halfDiagPx * Math.abs(iz * D2R);
  if (trVx !== 0 || trVy !== 0) { x -= fPx * trVx * dtS / dIn; y += fPx * trVy * dtS / dIn; }
  dst.x = x; dst.y = y;
  dst.px = Math.sqrt(x * x + y * y);
  dst.angleDeg = Math.atan2(y, x) * R2D;
  dst.rollPx = rollPx;
  return dst.px;
}

/** Preallocated sample ring buffer (devicemotion + deviceorientation). */
export function createMotionRecorder(cap = 16384, capOrient = 8192) {
  const rec = {
    cap, count: 0,
    t: new Float64Array(cap),
    rot: new Float32Array(cap * 3), // beta(x), gamma(y), alpha(z) deg/s
    acc: new Float32Array(cap * 3), // includingGravity
    lin: new Float32Array(cap * 3), // acceleration (NaN if absent)
    iv: new Float32Array(cap),
    capO: capOrient, countO: 0,
    tO: new Float64Array(capOrient),
    ori: new Float32Array(capOrient * 3), // alpha, beta, gamma deg
  };
  return rec;
}

export function recorderReset(rec) { rec.count = 0; rec.countO = 0; }

export function recorderPush(rec, tMs, ax, ay, az, lx, ly, lz, rx, ry, rz, intervalMs) {
  const i = rec.count % rec.cap, j = i * 3;
  rec.t[i] = tMs;
  rec.rot[j] = rx; rec.rot[j + 1] = ry; rec.rot[j + 2] = rz;
  rec.acc[j] = ax; rec.acc[j + 1] = ay; rec.acc[j + 2] = az;
  rec.lin[j] = lx; rec.lin[j + 1] = ly; rec.lin[j + 2] = lz;
  rec.iv[i] = intervalMs;
  rec.count++;
}

export function recorderPushOrient(rec, tMs, alpha, beta, gamma) {
  const i = rec.countO % rec.capO, j = i * 3;
  rec.tO[i] = tMs; rec.ori[j] = alpha; rec.ori[j + 1] = beta; rec.ori[j + 2] = gamma;
  rec.countO++;
}

/** Index range [first, last) of valid samples in ring order. */
export function recorderSpan(rec) {
  const first = rec.count > rec.cap ? rec.count - rec.cap : 0;
  return [first, rec.count];
}

export function feedTracker(tracker, rec, i, mapId = GYRO_MAP_W3C) {
  const k = i % rec.cap, j = k * 3;
  const w = packedToDevice(rec.rot[j], rec.rot[j + 1], rec.rot[j + 2], mapId);
  tracker.push(rec.t[k], rec.acc[j], rec.acc[j + 1], rec.acc[j + 2], rec.lin[j], rec.lin[j + 1], rec.lin[j + 2],
    w[0], w[1], w[2]);
}

const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const r = (v, p) => (Number.isFinite(v) ? Math.round(v * p) / p : null);

/** Serialises a recording to a plain JSON-able object (post-recording; allocation is fine here). */
export function recordingToJSON(rec, meta = {}) {
  const [a, b] = recorderSpan(rec);
  const t = [], rot = [], acc = [], lin = [], iv = [];
  const t0 = b > a ? rec.t[a % rec.cap] : 0;
  for (let i = a; i < b; i++) {
    const k = i % rec.cap, j = k * 3;
    t.push(r(rec.t[k] - t0, 1000));
    rot.push(r(rec.rot[j], 1000), r(rec.rot[j + 1], 1000), r(rec.rot[j + 2], 1000));
    acc.push(r(rec.acc[j], 10000), r(rec.acc[j + 1], 10000), r(rec.acc[j + 2], 10000));
    lin.push(r(rec.lin[j], 10000), r(rec.lin[j + 1], 10000), r(rec.lin[j + 2], 10000));
    iv.push(r(rec.iv[k], 100));
  }
  const tO = [], ori = [];
  const ao = rec.countO > rec.capO ? rec.countO - rec.capO : 0;
  for (let i = ao; i < rec.countO; i++) {
    const k = i % rec.capO, j = k * 3;
    tO.push(r(rec.tO[k] - t0, 1000));
    ori.push(r(rec.ori[j], 100), r(rec.ori[j + 1], 100), r(rec.ori[j + 2], 100));
  }
  return { format: 'dbc-motion-log', version: 1, meta, n: t.length, motion: { t, rot, acc, lin, iv }, orient: { t: tO, v: ori } };
}

/** Parses a log produced by `recordingToJSON` into a fresh recorder. Throws on a bad file. */
export function recordingFromJSON(obj) {
  if (!obj || obj.format !== 'dbc-motion-log' || !obj.motion || !Array.isArray(obj.motion.t)) throw new Error('not a dbc-motion-log file');
  const m = obj.motion;
  const n = m.t.length;
  if (m.rot.length !== n * 3 || m.acc.length !== n * 3) throw new Error('bad motion arrays');
  const rec = createMotionRecorder(Math.max(n + 16, 1024), Math.max(((obj.orient && obj.orient.t.length) || 0) + 16, 1024));
  for (let i = 0; i < n; i++) {
    const j = i * 3;
    const lin = m.lin || [];
    recorderPush(rec, m.t[i], num(m.acc[j], NaN), num(m.acc[j + 1], NaN), num(m.acc[j + 2], NaN),
      num(lin[j], NaN), num(lin[j + 1], NaN), num(lin[j + 2], NaN),
      num(m.rot[j], 0), num(m.rot[j + 1], 0), num(m.rot[j + 2], 0), num(m.iv && m.iv[i], 0));
  }
  if (obj.orient && obj.orient.t) {
    for (let i = 0; i < obj.orient.t.length; i++) {
      const j = i * 3;
      recorderPushOrient(rec, obj.orient.t[i], num(obj.orient.v[j], 0), num(obj.orient.v[j + 1], 0), num(obj.orient.v[j + 2], 0));
    }
  }
  return rec;
}

/**
 * Replays a whole recording through a fresh tracker and returns per-sample traces (typed arrays) + event list.
 * `exposureMs`/`fPx` produce the per-sample blur trace using the integrated-window blur (not just the instant rate).
 */
export function analyseRecording(rec, cfg = {}, opts = {}) {
  const [a, b] = recorderSpan(rec);
  const n = b - a;
  const exposureMs = opts.exposureMs || 8.333;
  const fPx = opts.fPx || focalPx(2160, 3840);
  cfg = { fPx, exposureMs, ...cfg };
  const resolved = resolveGyroMap(rec, opts.gyroMap === undefined ? GYRO_MAP_W3C : opts.gyroMap, opts);
  const mapId = resolved.mapId;
  const tracker = createSweepTracker(cfg);
  const names = ['t', 'panDeg', 'tiltDeg', 'xGyroIn', 'yGyroIn', 'sigmaXIn', 'xAccIn', 'yAccIn', 'dDIn', 'dDSigmaIn', 'vFwdMps',
    'panRateDps', 'tiltRateDps', 'blurPx', 'dirCode', 'dirConf', 'strokeId', 'xFuseIn', 'yFuseIn'];
  const tr = {};
  for (const k of names) tr[k] = new Float32Array(n);
  const bd = { x: 0, y: 0, px: 0, angleDeg: 0, rollPx: 0 };
  const bias = [0, 0, 0];
  const t0 = n > 0 ? rec.t[a % rec.cap] : 0;
  for (let i = 0; i < n; i++) {
    feedTracker(tracker, rec, a + i, mapId);
    const o = tracker.out;
    bias[0] = o.gyroBiasX; bias[1] = o.gyroBiasY; bias[2] = o.gyroBiasZ;
    // bias[] is in device (x,y,z)=(beta,gamma,alpha) order of the recorder; tracker stores them the same way
    const tt = rec.t[(a + i) % rec.cap];
    blurForWindow(rec, tt - exposureMs * 0.5, tt + exposureMs * 0.5, fPx, bd, bias, cfg.standoffIn || 36);
    tr.t[i] = (tt - t0) * 0.001;
    tr.panDeg[i] = o.panDeg; tr.tiltDeg[i] = o.tiltDeg; tr.xGyroIn[i] = o.xGyroIn; tr.yGyroIn[i] = o.yGyroIn;
    tr.xFuseIn[i] = o.xFuseIn; tr.yFuseIn[i] = o.yFuseIn;
    tr.sigmaXIn[i] = o.sigmaXIn; tr.xAccIn[i] = o.xAccIn; tr.yAccIn[i] = o.yAccIn; tr.dDIn[i] = o.dDIn; tr.dDSigmaIn[i] = o.dDSigmaIn;
    tr.vFwdMps[i] = o.vFwdMps; tr.panRateDps[i] = o.panRateDps; tr.tiltRateDps[i] = o.tiltRateDps;
    tr.blurPx[i] = bd.px; tr.dirCode[i] = o.dirCode; tr.dirConf[i] = o.dirConf;
    tr.strokeId[i] = o.strokeActive ? o.strokes : 0;
  }
  const evs = [];
  const cnt = Math.min(tracker.evCount, EV_CAP);
  const base = tracker.evCount - cnt;
  for (let i = 0; i < cnt; i++) {
    const d = tracker.eventAt(base + i);
    evs.push({ type: d[0], name: EV_NAMES[d[0]], t: (d[1] - t0) * 0.001, value: d[2], tEmit: (d[3] - t0) * 0.001 });
  }
  return { n, traces: tr, events: evs, final: { ...tracker.out }, tracker, gyroMap: resolved };
}
