/**
 * Jagged handheld shake for the sim (`src/sim/hand-shake.js`).
 *
 * Layers abrupt roll/pitch jolts, short spikes, higher-frequency band-limited noise and
 * along-path speed surges on top of the existing multi-harmonic jitter in `sampleCameraPose`.
 * Default level is `off`, which returns zeros so every existing pose is bit-identical.
 *
 * The sampler is a pure function of `(tSec, level, seed)`: the same seed and time always
 * produce the same offsets (sub-frame shutter poses and repeated runs stay reproducible).
 * No per-call allocations: the caller passes a reusable `out` object.
 *
 * Never imported by the worker.
 */

export const SHAKE_LEVELS = Object.freeze(['off', 'mild', 'rough', 'brutal']);

/**
 * Per-level parameters.
 *  - joltProb: chance a 0.12 s slot starts a step jolt (hold, then exponential decay)
 *  - joltDeg: peak |amp| of a jolt, in degrees (roll full, pitch 0.85, yaw 0.45)
 *  - riseSec / holdSec / decaySec: jolt envelope
 *  - noiseDeg: amplitude scale of 4–24 Hz sinusoids
 *  - spikeProb / spikeDeg / spikeSec: occasional short triangular kicks
 *  - surgeIn / zIn: along-path and depth lurche amplitudes (inches)
 *  - maxDeg: hard clamp per axis
 */
export const SHAKE_PARAMS = Object.freeze({
  off:    Object.freeze({ joltProb: 0,    joltDeg: 0,   riseSec: 0,    holdSec: 0,    decaySec: 0,    noiseDeg: 0,    spikeProb: 0,    spikeDeg: 0,  spikeSec: 0,    surgeIn: 0,   zIn: 0,    maxDeg: 0 }),
  mild:   Object.freeze({ joltProb: 0.08, joltDeg: 2.5, riseSec: 0.012, holdSec: 0.08, decaySec: 0.20, noiseDeg: 0.30, spikeProb: 0.03, spikeDeg: 3.5, spikeSec: 0.030, surgeIn: 0.35, zIn: 0.08, maxDeg: 5 }),
  rough:  Object.freeze({ joltProb: 0.28, joltDeg: 5.5, riseSec: 0.010, holdSec: 0.055, decaySec: 0.14, noiseDeg: 0.75, spikeProb: 0.09, spikeDeg: 8,   spikeSec: 0.028, surgeIn: 0.90, zIn: 0.18, maxDeg: 12 }),
  brutal: Object.freeze({ joltProb: 0.50, joltDeg: 10,  riseSec: 0.008, holdSec: 0.040, decaySec: 0.11, noiseDeg: 1.30, spikeProb: 0.16, spikeDeg: 14,  spikeSec: 0.024, surgeIn: 1.60, zIn: 0.30, maxDeg: 18 }),
});

export const SHAKE_SLOT_SEC = 0.12;
const SHAKE_LOOKBACK = 16; // 1.92 s, covers decay to ~0
const TWO_PI = Math.PI * 2;
const NOISE_N = 4;
const AXIS_ROLL = 1;
const AXIS_PITCH = 0.85;
const AXIS_YAW = 0.45;

/** @param {unknown} level */
export function normalizeShake(level) {
  if (typeof level === 'string' && Object.prototype.hasOwnProperty.call(SHAKE_PARAMS, level)) return level;
  return 'off';
}

/** @param {unknown} level */
export function shakeParams(level) {
  return SHAKE_PARAMS[normalizeShake(level)];
}

/**
 * Deterministic u01 in [0, 1) from (seed, slot, salt). No state, no allocation.
 * @param {number} seed
 * @param {number} slot
 * @param {number} salt
 */
export function shakeHash01(seed, slot, salt) {
  let a = (Math.imul(seed | 0, 0x9e3779b1) ^ Math.imul((slot | 0) + 1, 0x85ebca6b) ^ Math.imul((salt | 0) + 1, 0xc2b2ae35)) >>> 0;
  a = (a + 0x6d2b79f5) | 0;
  let t = Math.imul(a ^ (a >>> 15), 1 | a);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function envelope(dt, rise, hold, decay) {
  if (dt < 0) return 0;
  if (rise > 0 && dt < rise) return dt / rise;
  if (dt < rise + hold) return 1;
  if (decay <= 0) return 0;
  return Math.exp(-(dt - rise - hold) / decay);
}

function triangle(dt, width) {
  if (width <= 0 || dt < 0 || dt > width) return 0;
  const h = width * 0.5;
  return dt <= h ? dt / h : (width - dt) / h;
}

function clamp(v, m) {
  if (v > m) return m;
  if (v < -m) return -m;
  return v;
}

/**
 * Samples shake offsets at `tSec`. Writes into `out` (allocated by the caller) and returns it.
 * When `level` is `off` (or omitted), every field is zero.
 *
 * @param {number} tSec
 * @param {string} [level]
 * @param {number} [seed=1]
 * @param {{ yawDeg: number, pitchDeg: number, rollDeg: number, zIn: number, pathIn: number, speedScale: number }} [out]
 */
export function sampleHandShake(tSec, level, seed, out) {
  const o = out || { yawDeg: 0, pitchDeg: 0, rollDeg: 0, zIn: 0, pathIn: 0, speedScale: 0 };
  o.yawDeg = 0;
  o.pitchDeg = 0;
  o.rollDeg = 0;
  o.zIn = 0;
  o.pathIn = 0;
  o.speedScale = 0;
  const lv = normalizeShake(level);
  if (lv === 'off') return o;
  const p = SHAKE_PARAMS[lv];
  const sd = (seed | 0) || 1;
  const t = tSec < 0 ? 0 : tSec;

  // Higher-frequency band-limited noise (4–24 Hz). Coefficients are a pure function of seed.
  let yaw = 0;
  let pitch = 0;
  let roll = 0;
  if (p.noiseDeg > 0) {
    for (let i = 0; i < NOISE_N; i++) {
      const f = 4 + shakeHash01(sd, i, 101) * 20; // Hz
      const phase = shakeHash01(sd, i, 102) * TWO_PI;
      const amp = p.noiseDeg * (0.45 + 0.55 * shakeHash01(sd, i, 103));
      const s = Math.sin(TWO_PI * f * t + phase);
      const wr = 0.55 + 0.45 * shakeHash01(sd, i, 104);
      const wp = 0.55 + 0.45 * shakeHash01(sd, i, 105);
      const wy = 0.35 + 0.35 * shakeHash01(sd, i, 106);
      roll += amp * wr * s;
      pitch += amp * wp * Math.sin(TWO_PI * f * t + phase + 1.2);
      yaw += amp * wy * Math.cos(TWO_PI * f * t + phase + 0.4);
    }
  }

  const slot = Math.floor(t / SHAKE_SLOT_SEC);
  const start = slot - SHAKE_LOOKBACK;
  for (let k = start; k <= slot; k++) {
    if (k < 0) continue;
    // Step jolts: sudden few-degree roll/pitch kicks that hold, then decay.
    if (p.joltProb > 0 && shakeHash01(sd, k, 1) < p.joltProb) {
      const t0 = (k + shakeHash01(sd, k, 2) * 0.85) * SHAKE_SLOT_SEC;
      const env = envelope(t - t0, p.riseSec, p.holdSec, p.decaySec);
      if (env !== 0) {
        const amp = (shakeHash01(sd, k, 3) * 2 - 1) * p.joltDeg;
        const rMix = 0.55 + 0.45 * shakeHash01(sd, k, 4);
        const pMix = 0.55 + 0.45 * shakeHash01(sd, k, 5);
        const yMix = shakeHash01(sd, k, 6);
        roll += amp * AXIS_ROLL * rMix * env;
        pitch += amp * AXIS_PITCH * pMix * env * (shakeHash01(sd, k, 7) < 0.5 ? -1 : 1);
        yaw += amp * AXIS_YAW * yMix * env;
      }
    }
    // Occasional short spikes (abrupt, no hold).
    if (p.spikeProb > 0 && shakeHash01(sd, k, 11) < p.spikeProb) {
      const t0 = (k + shakeHash01(sd, k, 12) * 0.9) * SHAKE_SLOT_SEC;
      const env = triangle(t - t0, p.spikeSec);
      if (env !== 0) {
        const amp = (shakeHash01(sd, k, 13) * 2 - 1) * p.spikeDeg;
        roll += amp * env;
        pitch += amp * 0.7 * env * (shakeHash01(sd, k, 14) < 0.5 ? -1 : 1);
        yaw += amp * 0.3 * env;
      }
    }
    // Along-path stutters and depth lurche (zero-mean pulses).
    if (p.surgeIn > 0 && shakeHash01(sd, k, 21) < (p.joltProb * 0.7 + 0.05)) {
      const t0 = (k + shakeHash01(sd, k, 22) * 0.85) * SHAKE_SLOT_SEC;
      const env = envelope(t - t0, p.riseSec, p.holdSec * 0.6, p.decaySec);
      if (env !== 0) {
        const sAmp = (shakeHash01(sd, k, 23) * 2 - 1) * p.surgeIn;
        o.pathIn += sAmp * env;
        o.speedScale += sAmp * env * 0.35;
        o.zIn += (shakeHash01(sd, k, 24) * 2 - 1) * p.zIn * env;
      }
    }
  }

  o.yawDeg = clamp(yaw, p.maxDeg);
  o.pitchDeg = clamp(pitch, p.maxDeg);
  o.rollDeg = clamp(roll, p.maxDeg);
  o.zIn = clamp(o.zIn, p.zIn * 1.5);
  o.pathIn = clamp(o.pathIn, p.surgeIn * 1.5);
  o.speedScale = clamp(o.speedScale, 0.45);
  return o;
}
