/**
 * Synthetic Code 128B run builder + seeded corruption used by tests/checksum-repair.test.js.
 * Only touches the decoder through its public pre-R3 API so the same corpus runs on older commits.
 */
import { CODE128_PATTERNS } from '../../src/worker/decoders/code128.js';

const STOP = [2, 3, 3, 1, 1, 1, 2];

export function mulberry(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Start B + data + Mod-103 check symbols for `text` (printable ASCII 32..126). */
export function symbolsFor(text) {
  const s = [104];
  for (const ch of text) s.push(ch.charCodeAt(0) - 32);
  let sum = 104;
  for (let i = 1; i < s.length; i++) sum += i * s[i];
  s.push(sum % 103);
  return s;
}

/** Run widths in modules: quiet space, Start..check symbols, Stop, quiet space (bar first at odd indices). */
export function runsFor(syms) {
  const runs = [10];
  for (const c of syms) for (let k = 0; k < 6; k++) runs.push(CODE128_PATTERNS[c * 6 + k]);
  for (const w of STOP) runs.push(w);
  runs.push(10);
  return runs;
}

/** Moves the edge between runs j and j+1 of symbol `idx` by `m` modules (returns false if a run would vanish). */
export function shiftEdge(runs, idx, j, m) {
  const base = 1 + idx * 6;
  if (runs[base + j] + m <= 0 || runs[base + j + 1] - m <= 0) return false;
  runs[base + j] += m;
  runs[base + j + 1] -= m;
  return true;
}

/** Q8 pixel runs from module runs with optional multiplicative jitter (sigma, in fraction of a run). */
export function toQ8(runs, modPx, rng, sigma, outW, outB) {
  const n = runs.length;
  for (let i = 0; i < n; i++) {
    let v = runs[i] * modPx;
    if (sigma > 0) v *= 1 + (rng() + rng() + rng() - 1.5) * 2 * sigma;
    outW[i] = Math.max(1, Math.round(v * 256));
    outB[i] = i & 1;
  }
  return n;
}

export function randomText(rng, len, tsx) {
  const al = tsx ? '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ' : '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-._ ';
  let t = tsx ? 'tsX' : '';
  while (t.length < len) t += al[Math.floor(rng() * al.length)];
  return t;
}

/** Applies `count` random one-module edge shifts to random data/check symbols of `runs` (a copy is modified in place). */
export function corrupt(runs, nSyms, rng, count, avoid) {
  let done = 0;
  let guard = 0;
  while (done < count && guard++ < 200) {
    const idx = 1 + Math.floor(rng() * (nSyms - 1)); // data + check, never Start
    const j = Math.floor(rng() * 5);
    const m = rng() < 0.5 ? -1 : 1;
    if (avoid && avoid.has(idx)) continue;
    if (shiftEdge(runs, idx, j, m)) { done++; if (avoid) avoid.add(idx); }
  }
}
