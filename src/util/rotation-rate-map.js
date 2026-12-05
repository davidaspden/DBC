/**
 * Shared DeviceMotion rotationRate axis mapping.
 *
 * W3C DeviceMotion: beta about X (tilt), gamma about Y (pan), alpha about Z (roll), deg/s.
 * Some Android Chrome builds (Samsung A53 / Chrome 161) report a cyclic permutation:
 *   alpha→X, beta→Y, gamma→Z.
 *
 * Recorders and Motion Lab JSON pack rates as W3C (beta, gamma, alpha) in rot[i*3+0/1/2].
 * AR tapes keep raw `{ alpha, beta, gamma }` as recorded and tag the mapping in header meta.
 *
 * detectGyroMapping scores packed permutations against gravity (acc−lin, or acc) and switches
 * from W3C only when the margin is clear. Analysis path; allocation is fine.
 */

export const GYRO_MAP_W3C = 0;     // wx=beta, wy=gamma, wz=alpha  (W3C DeviceMotion)
export const GYRO_MAP_CYCLIC = 1;  // wx=alpha, wy=beta, wz=gamma  (A53 / Chrome 161 Android)
export const GYRO_MAP_AUTO = -1;
export const GYRO_MAP_NAMES = Object.freeze(['w3c', 'cyclic']);

const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;

const GYRO_MAP_PERMS = Object.freeze([
  { id: GYRO_MAP_W3C, name: 'w3c', idx: [0, 1, 2] },
  { id: GYRO_MAP_CYCLIC, name: 'cyclic', idx: [2, 0, 1] },
  { id: 2, name: 'p021', idx: [0, 2, 1] },
  { id: 3, name: 'p102', idx: [1, 0, 2] },
  { id: 4, name: 'p120', idx: [1, 2, 0] },
  { id: 5, name: 'p210', idx: [2, 1, 0] },
]);

/** Raw rotationRate (alpha, beta, gamma) -> device-frame (wx, wy, wz). Unknown ids fall back to W3C. */
export function mapRotationRate(alpha, beta, gamma, mapId) {
  const A = alpha === alpha && alpha != null ? alpha : 0;
  const B = beta === beta && beta != null ? beta : 0;
  const G = gamma === gamma && gamma != null ? gamma : 0;
  if (mapId === GYRO_MAP_CYCLIC || mapId === 'cyclic') return [A, B, G];
  return [B, G, A];
}

/** Packed recorder triple (beta, gamma, alpha) -> (wx, wy, wz) under `mapId`. */
export function packedToDevice(r0, r1, r2, mapId) {
  if (mapId === GYRO_MAP_CYCLIC || mapId === 'cyclic') return [r2, r0, r1];
  return [r0, r1, r2];
}

/**
 * Mapped device-frame rates in the array/tape convention:
 *   wPanDps = wy (W3C gamma), wPitchDps = wx (W3C beta), wRollDps = wz (W3C alpha).
 */
export function rotRateToArrayRates(rotRate, mapId) {
  if (!rotRate) return { wPanDps: NaN, wPitchDps: NaN, wRollDps: NaN };
  const [wx, wy, wz] = mapRotationRate(rotRate.alpha, rotRate.beta, rotRate.gamma, mapId);
  return { wPanDps: wy, wPitchDps: wx, wRollDps: wz };
}

/** Parses a stored or requested map id. Returns null for auto / missing / unknown. */
export function parseGyroMapId(value) {
  if (value == null || value === '' || value === GYRO_MAP_AUTO || value === 'auto') return null;
  if (value === GYRO_MAP_CYCLIC || value === 'cyclic' || value === 1 || value === '1') return GYRO_MAP_CYCLIC;
  if (value === GYRO_MAP_W3C || value === 'w3c' || value === 0 || value === '0') return GYRO_MAP_W3C;
  if (typeof value === 'object') return parseGyroMapId(value.id ?? value.mapId ?? value.name ?? value.gyroMap);
  return null;
}

function emptyDetect(n = 0) {
  return {
    mapId: GYRO_MAP_W3C, name: 'w3c', confident: 0,
    margin: 0, gTravel: 0, holdMean: 180, n,
    scores: [], winnerName: 'w3c',
  };
}

function xyzOf(v) {
  if (!v) return [NaN, NaN, NaN];
  if (typeof v.x === 'number' || typeof v.y === 'number' || typeof v.z === 'number') {
    return [v.x, v.y, v.z];
  }
  if (v.length >= 3) return [v[0], v[1], v[2]];
  return [NaN, NaN, NaN];
}

function isMotionRecorder(input) {
  return !!(input && input.rot && input.acc && input.t && Number.isFinite(input.cap) && Number.isFinite(input.count));
}

function isLinearPacked(input) {
  return !!(input && input.rot && input.acc && input.t && Number.isFinite(input.n) && !Number.isFinite(input.cap));
}

/** Copies a Motion Lab ring recorder into a linear packed buffer (analysis path). */
export function packedFromRecorder(rec) {
  const first = rec.count > rec.cap ? rec.count - rec.cap : 0;
  const last = rec.count;
  const n = last - first;
  const t = new Float64Array(n);
  const rot = new Float64Array(n * 3);
  const acc = new Float64Array(n * 3);
  const lin = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) {
    const k = (first + i) % rec.cap;
    const j = k * 3;
    const o = i * 3;
    t[i] = rec.t[k];
    rot[o] = rec.rot[j]; rot[o + 1] = rec.rot[j + 1]; rot[o + 2] = rec.rot[j + 2];
    acc[o] = rec.acc[j]; acc[o + 1] = rec.acc[j + 1]; acc[o + 2] = rec.acc[j + 2];
    if (rec.lin) {
      lin[o] = rec.lin[j]; lin[o + 1] = rec.lin[j + 1]; lin[o + 2] = rec.lin[j + 2];
    } else {
      lin[o] = NaN; lin[o + 1] = NaN; lin[o + 2] = NaN;
    }
  }
  return { t, rot, acc, lin, n };
}

/** Builds a linear packed buffer from sample objects (`rotRate` or W3C-packed `rot` / `rotPacked`). */
export function packedFromSamples(samples) {
  if (!samples || !samples.length) return { t: [], rot: [], acc: [], lin: [], n: 0 };
  const n = samples.length;
  const t = new Float64Array(n);
  const rot = new Float64Array(n * 3);
  const acc = new Float64Array(n * 3);
  const lin = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) {
    const s = samples[i];
    t[i] = Number(s.t ?? s.tMs ?? s.timeMs);
    const rr = s.rotRate || s.rotationRate || null;
    const packed = s.rotPacked || s.rot;
    let r0 = NaN, r1 = NaN, r2 = NaN;
    if (packed && (packed.length >= 3 || typeof packed[0] === 'number')) {
      r0 = packed[0]; r1 = packed[1]; r2 = packed[2];
    } else if (rr) {
      r0 = rr.beta; r1 = rr.gamma; r2 = rr.alpha;
    }
    const o = i * 3;
    rot[o] = r0; rot[o + 1] = r1; rot[o + 2] = r2;
    const a = xyzOf(s.acc || s.accel || s.accelerationIncludingGravity);
    acc[o] = a[0]; acc[o + 1] = a[1]; acc[o + 2] = a[2];
    const l = xyzOf(s.lin || s.linAcc || s.acceleration);
    lin[o] = l[0]; lin[o + 1] = l[1]; lin[o + 2] = l[2];
  }
  return { t, rot, acc, lin, n };
}

/** Pulls `{ t, acc, lin, rotRate }` from a tape (`readTapeSensors`) or a list of tape samples. */
export function samplesFromTape(tape) {
  const list = Array.isArray(tape) ? tape : (tape && tape.samples) || [];
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const s = list[i];
    const sensor = s.sensor || s.sensorSample || s;
    out.push({
      t: s.tMs ?? s.t ?? sensor.tMs,
      acc: sensor.accel || sensor.acc,
      lin: sensor.lin || sensor.linAcc || sensor.acceleration,
      rotRate: sensor.rotRate,
    });
  }
  return out;
}

export function toPacked(input) {
  if (!input) return null;
  if (isMotionRecorder(input)) return packedFromRecorder(input);
  if (isLinearPacked(input)) return input;
  if (Array.isArray(input)) return packedFromSamples(input);
  if (input.samples) return packedFromSamples(samplesFromTape(input));
  return null;
}

function gyroMapHoldScore(packed, first, last) {
  let g0x = 0, g0y = 9.81, g0z = 0, got = 0;
  for (let i = first; i < last; i++) {
    const k = i * 3;
    const lx = packed.lin[k], ly = packed.lin[k + 1], lz = packed.lin[k + 2];
    const ax = packed.acc[k], ay = packed.acc[k + 1], az = packed.acc[k + 2];
    if (lx === lx && ax === ax) { g0x = ax - lx; g0y = ay - ly; g0z = az - lz; got = 1; break; }
    if (ax === ax) { g0x = ax; g0y = ay; g0z = az; got = 1; break; }
  }
  if (!got) return { mean: 180 };
  const n0 = Math.sqrt(g0x * g0x + g0y * g0y + g0z * g0z) || 9.81;
  g0x *= 9.81 / n0; g0y *= 9.81 / n0; g0z *= 9.81 / n0;
  let sum = 0, nAng = 0;
  for (let i = first; i < last; i++) {
    const k = i * 3;
    const lx = packed.lin[k], ly = packed.lin[k + 1], lz = packed.lin[k + 2];
    const ax = packed.acc[k], ay = packed.acc[k + 1], az = packed.acc[k + 2];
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

function gyroMapAngleScore(packed, idx, first, last) {
  let g0x = 0, g0y = 9.81, g0z = 0, got = 0;
  const ix = idx[0], iy = idx[1], iz = idx[2];
  for (let i = first; i < last; i++) {
    const k = i * 3;
    const lx = packed.lin[k], ly = packed.lin[k + 1], lz = packed.lin[k + 2];
    const ax = packed.acc[k], ay = packed.acc[k + 1], az = packed.acc[k + 2];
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
    const dt = (packed.t[i] - packed.t[i - 1]) * 0.001;
    if (!(dt > 0) || dt > 0.25) continue;
    const ja = (i - 1) * 3, jb = i * 3;
    const wx = 0.5 * (packed.rot[ja + ix] + packed.rot[jb + ix]) * D2R;
    const wy = 0.5 * (packed.rot[ja + iy] + packed.rot[jb + iy]) * D2R;
    const wz = 0.5 * (packed.rot[ja + iz] + packed.rot[jb + iz]) * D2R;
    const dgx = -(wy * gz - wz * gy);
    const dgy = -(wz * gx - wx * gz);
    const dgz = -(wx * gy - wy * gx);
    gx += dgx * dt; gy += dgy * dt; gz += dgz * dt;
    const ng = Math.sqrt(gx * gx + gy * gy + gz * gz);
    if (ng > 1e-6) { const s = 9.81 / ng; gx *= s; gy *= s; gz *= s; }
    const k = jb;
    let mx, my, mz;
    const lx = packed.lin[k], ly = packed.lin[k + 1], lz = packed.lin[k + 2];
    const ax = packed.acc[k], ay = packed.acc[k + 1], az = packed.acc[k + 2];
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

function detectGyroMappingFromPacked(packed, _opts = {}) {
  const n = packed.n | 0;
  if (n < 2) return emptyDetect(n);
  const first = 0;
  const last = n;
  const scores = [];
  for (let p = 0; p < GYRO_MAP_PERMS.length; p++) {
    const perm = GYRO_MAP_PERMS[p];
    const sc = gyroMapAngleScore(packed, perm.idx, first, last);
    scores.push({ id: perm.id, name: perm.name, ...sc });
  }
  const gTravel = scores[0] ? scores[0].gTravel : 0;
  const holdMean = gyroMapHoldScore(packed, first, last).mean;
  const named = scores.filter((s) => s.id === GYRO_MAP_W3C || s.id === GYRO_MAP_CYCLIC).slice().sort((a, b) => a.mean - b.mean);
  const all = scores.slice().sort((a, b) => a.mean - b.mean);
  const winner = named[0];
  const second = named[1];
  const margin = second && winner ? second.mean - winner.mean : 0;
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

/**
 * Scores gravity-consistency of packed rotationRate mappings and, if the margin is clear,
 * recommends W3C or the cyclic (A53) map. Unnamed permutations can win the score table but
 * never auto-apply. Accepts a Motion Lab recorder, a linear packed buffer, a sample list,
 * or a tape from `readTapeSensors`.
 */
export function detectGyroMapping(input, opts = {}) {
  const packed = toPacked(input);
  if (!packed) return emptyDetect(0);
  return detectGyroMappingFromPacked(packed, opts);
}

export function detectGyroMappingFromSamples(samples, opts = {}) {
  return detectGyroMapping(samples, opts);
}

export function detectGyroMappingFromTape(tape, opts = {}) {
  return detectGyroMapping(tape, opts);
}

export function resolveGyroMap(input, requested, opts = {}) {
  if (requested === GYRO_MAP_W3C || requested === 'w3c' || requested === 0) {
    return { mapId: GYRO_MAP_W3C, name: 'w3c', confident: 1, source: 'manual', detect: null };
  }
  if (requested === GYRO_MAP_CYCLIC || requested === 'cyclic' || requested === 1) {
    return { mapId: GYRO_MAP_CYCLIC, name: 'cyclic', confident: 1, source: 'manual', detect: null };
  }
  const detect = detectGyroMapping(input, opts);
  return { mapId: detect.mapId, name: detect.name, confident: detect.confident, source: detect.confident ? 'auto' : 'default-w3c', detect };
}

/**
 * Resolves a map for a tape: honour `header.meta.gyroMap` when present, otherwise auto-detect
 * from gravity (default W3C unless the margin is clear).
 */
export function resolveTapeGyroMap(tape, requested, opts = {}) {
  const manual = parseGyroMapId(requested);
  if (requested != null && requested !== GYRO_MAP_AUTO && requested !== 'auto' && manual != null) {
    return resolveGyroMap(null, requested, opts);
  }
  const meta = (tape && tape.header && tape.header.meta) || (tape && tape.meta) || {};
  const tagged = parseGyroMapId(meta.gyroMap);
  if (tagged != null) {
    return {
      mapId: tagged,
      name: GYRO_MAP_NAMES[tagged] || 'w3c',
      confident: 1,
      source: meta.gyroMapSource || 'meta',
      detect: null,
    };
  }
  return resolveGyroMap(tape, GYRO_MAP_AUTO, opts);
}

/** Compact header fields. Raw AR tapes use `rotPacked: 'raw'`; Motion Lab JSON uses `'w3c'`. */
export function buildGyroMapMeta(resolved, { rotPacked = 'raw' } = {}) {
  const detect = resolved && resolved.detect;
  const r = (v, p) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * p) / p : v);
  return {
    gyroMap: (resolved && resolved.name) || 'w3c',
    gyroMapSource: (resolved && resolved.source) || 'default-w3c',
    rotPacked,
    gyroMapDetect: detect ? {
      confident: detect.confident,
      margin: r(detect.margin, 100),
      gTravel: r(detect.gTravel, 100),
      n: detect.n,
      winnerName: detect.winnerName,
    } : null,
  };
}

/**
 * Stamps gyro-map metadata onto a mutable header meta object when it is not already tagged
 * and the sample list has at least one rotationRate.
 */
export function stampGyroMapMeta(headerMeta, samples, opts = {}) {
  if (!headerMeta || headerMeta.gyroMap != null) return headerMeta;
  const list = samples || [];
  let hasRot = 0;
  for (let i = 0; i < list.length; i++) {
    const s = list[i];
    if (s && (s.rotRate || s.rotPacked || s.rot)) { hasRot = 1; break; }
  }
  if (!hasRot) return headerMeta;
  const resolved = resolveGyroMap(list, opts.requested ?? GYRO_MAP_AUTO, opts);
  Object.assign(headerMeta, buildGyroMapMeta(resolved, { rotPacked: opts.rotPacked || 'raw' }));
  return headerMeta;
}

/** Preallocated ring compatible with `detectGyroMapping` / `packedFromRecorder`. Push is zero-alloc. */
export function createRotMapRecorder(cap = 256) {
  const c = cap | 0;
  const lin = new Float64Array(c * 3);
  lin.fill(NaN);
  return {
    cap: c,
    count: 0,
    t: new Float64Array(c),
    rot: new Float64Array(c * 3),
    acc: new Float64Array(c * 3),
    lin,
  };
}

export function rotMapRecorderClear(rec) {
  if (rec) rec.count = 0;
}

/** Packs raw DeviceMotion (alpha, beta, gamma) + accel (m/s²). Missing accel is stored as NaN. */
export function rotMapRecorderPush(rec, tMs, alpha, beta, gamma, ax, ay, az) {
  const i = rec.count % rec.cap;
  const j = i * 3;
  rec.t[i] = tMs;
  rec.rot[j] = beta === beta && beta != null ? beta : 0;
  rec.rot[j + 1] = gamma === gamma && gamma != null ? gamma : 0;
  rec.rot[j + 2] = alpha === alpha && alpha != null ? alpha : 0;
  rec.acc[j] = ax;
  rec.acc[j + 1] = ay;
  rec.acc[j + 2] = az;
  rec.count++;
}

/**
 * In-place remap of W3C-packed dps arrays (x=beta, y=gamma, z=alpha) into the device frame.
 * No-op for W3C. Used after a diagnostic capture so reported bias/rates are axis-correct.
 */
export function remapW3cPackedDpsToDevice(xs, ys, zs, n, mapId) {
  if (mapId !== GYRO_MAP_CYCLIC && mapId !== 'cyclic') return;
  const last = n | 0;
  for (let i = 0; i < last; i++) {
    const x = xs[i];
    const y = ys[i];
    const z = zs[i];
    xs[i] = z;
    ys[i] = x;
    zs[i] = y;
  }
}

/** Compact label for HUD / reports, e.g. `cyclic (auto)` or `w3c (default-w3c)`. */
export function formatGyroMapLabel(name, source) {
  const n = name || 'w3c';
  return source ? `${n} (${source})` : n;
}
