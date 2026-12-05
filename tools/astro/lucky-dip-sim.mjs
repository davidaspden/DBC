// AS1 event sim: tilt dip for the bottom row, 30 fps camera, worker busy W ms per 4K frame, decode p(modules) from
// the measured real-crop blur curve. Compares no gate / B1 fixed gate / AS1 lucky frames.
import { createLuckyState, luckyUpdateRate, luckyFrameDecision } from '../../src/array/lucky.js';
const curve = [[0, 1], [0.5, 1], [1, 0.67], [1.5, 0.2], [2, 0.2], [2.5, 0]];
const pOf = (m) => { if (m >= 2.5) return 0; for (let i = 1; i < curve.length; i++) if (m <= curve[i][0]) { const [a, pa] = curve[i - 1], [b, pb] = curve[i]; return pa + ((m - a) / (b - a)) * (pb - pa); } return 0; };
let s = 7; const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
const F = 2716, PPM = 1.5;
function run(mode, expSec, W, dipDeg, downS, holdS) {
  const tot = downS * 2 + holdS + 0.2;
  const phase = rnd() * 33.3;
  const st = createLuckyState();
  // tilt(t): raised cosine down, hold (tremor), raised cosine up
  const rateAt = (t) => { // deg/s
    let r = 0;
    if (t < downS) r = (dipDeg * Math.PI / (2 * downS)) * Math.sin(Math.PI * t / downS);
    else if (t < downS + holdS) r = 0;
    else if (t < 2 * downS + holdS) r = -(dipDeg * Math.PI / (2 * downS)) * Math.sin(Math.PI * (t - downS - holdS) / downS);
    return r + gauss() * 3; // hand tremor ~3 dps at 30 Hz band
  };
  const angAt = (t) => t < downS ? dipDeg * (1 - Math.cos(Math.PI * t / downS)) / 2 : (t < downS + holdS ? dipDeg : (t < 2 * downS + holdS ? dipDeg * (1 + Math.cos(Math.PI * (t - downS - holdS) / downS)) / 2 : 0));
  let busyUntil = -1, read = -1, attempts = 0, wasted = 0, visT = -1;
  for (let tm = phase; tm < tot * 1000; tm += 33.333) {
    const t = tm / 1000;
    const vis = angAt(t) > dipDeg * 0.66;
    if (vis && visT < 0) visT = tm;
    if (tm < busyUntil) continue;
    const rate = Math.abs(rateAt(t));
    const m = (F * rate * Math.PI / 180 * expSec) / PPM;
    if (mode === 'b1' && m > 0.85 && rate >= 30) continue;
    if (mode === 'lucky') { luckyUpdateRate(st, rate, tm); const d = luckyFrameDecision(st, m); if (d === 1 || d === 2) continue; }
    busyUntil = tm + W; attempts++;
    if (vis && read < 0) { if (rnd() < pOf(m)) read = tm; else wasted++; }
  }
  return { read: read >= 0, ttr: read >= 0 ? read - visT : NaN, attempts, wasted };
}
for (const [exp, label] of [[1 / 60, '1/60'], [1 / 120, '1/120'], [1 / 250, '1/250']]) for (const [hold, W] of [[0.1, 90], [0.0, 90], [0.1, 45]]) {
  const out = [];
  for (const mode of ['none', 'b1', 'lucky']) {
    let ok = 0, ttr = 0, att = 0, N = 3000;
    for (let i = 0; i < N; i++) { const r = run(mode, exp, W, 15, 0.3, hold); if (r.read) { ok++; ttr += r.ttr; } att += r.attempts; }
    out.push(`${mode}: read ${(100 * ok / N).toFixed(1)}% ttr ${(ttr / Math.max(1, ok)).toFixed(0)}ms frames ${(att / N).toFixed(1)}`);
  }
  console.log(`exp ${label} hold ${hold * 1000}ms W ${W}ms | ${out.join(' | ')}`);
}
