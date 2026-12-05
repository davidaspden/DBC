/**
 * M1 — Motion Lab (`src/motion/sweep.js`, `sweep-synth.js`): stroke / reversal / row-switch detection, gyro x D vs
 * accel displacement, approach (dD) prior and the motion-blur vector, scored on synthetic serpentine sweeps with
 * sensor noise, bias drift and tremor.
 *   node tests/motion-sweep.test.js
 */
import assert from 'node:assert/strict';
import {
  createSweepTracker, createMotionRecorder, recorderPush, recorderSpan, recordingToJSON, recordingFromJSON,
  analyseRecording, blurForWindow, blurAcrossBars, focalPx, pxPerModuleAt, feedTracker,
  DIR_LEFT, DIR_RIGHT, DIR_UP, DIR_DOWN, EV_REVERSAL, EV_ROW_SWITCH,
  wallTan, WALL_TAN_CAP_DEG, mapRotationRate, packedToDevice, detectGyroMapping, resolveGyroMap,
  GYRO_MAP_W3C, GYRO_MAP_CYCLIC, GYRO_MAP_AUTO,
} from '../src/motion/sweep.js';
import { generateSweep, scoreSweep } from '../src/motion/sweep-synth.js';
import { mulberry32 } from '../src/sim/prng.js';
import { computeFocalLengthPx } from '../src/motion/seed.js';
import { parseRes, buildSettings, exportFileName } from '../src/motion/lab.js';

let passed = 0;
function test(name, fn) { fn(); passed++; console.log(`  PASS  ${name}`); }
console.log('Running M1 motion-lab tests...');

const F4K = focalPx(2160, 3840);
const mean = (a) => a.reduce((x, y) => x + y, 0) / Math.max(1, a.length);
const SEEDS = 12;

test('focalPx matches the repo FOV model (70.7 deg long axis), 4K and 1080p', () => {
  assert.ok(Math.abs(F4K - computeFocalLengthPx(2160, 3840, 70.7)) < 1e-9);
  assert.ok(Math.abs(focalPx(1920, 1080) - computeFocalLengthPx(1920, 1080, 70.7)) < 1e-9);
  assert.ok(Math.abs(F4K - 2705) < 3, `f=${F4K}`);
  // module size at D=36 in on 4K: ~1.5 px/module
  assert.ok(Math.abs(pxPerModuleAt(36, F4K) - 1.49) < 0.05);
});

test('page helpers: resolution parsing, settings, export name', () => {
  assert.deepEqual(parseRes('1080x1920'), [1080, 1920]);
  const s = buildSettings({ dIn: 40, expDen: 250, res: '2160x3840', pitchH: 14, fuse: true, invPan: false, invTilt: true });
  assert.equal(s.cfg.standoffIn, 40);
  assert.ok(Math.abs(s.cfg.exposureMs - 4) < 1e-9);
  assert.equal(s.cfg.invertTilt, true);
  assert.match(exportFileName(new Date(2026, 11, 4, 9, 8, 7)), /^dbc-motion-20261204-090807\.json$/);
});

test('stationary phone: stays still, learns the gyro bias, emits no strokes', () => {
  const sim = generateSweep({ noSweep: true, leadInS: 2.0, tailS: 0, seed: 5 });
  const an = analyseRecording(sim.rec, { standoffIn: 36 }, { fPx: F4K });
  const f = an.final;
  assert.equal(f.strokes, 0);
  assert.equal(f.reversals, 0);
  assert.equal(f.rowSwitches, 0);
  assert.equal(f.still, 1);
  assert.ok(Math.abs(f.panDeg) < 1.5 && Math.abs(f.tiltDeg) < 1.5, `drift ${f.panDeg},${f.tiltDeg}`);
});

test('constant pan/tilt rates give the right direction, sign and displacement', () => {
  const rec = createMotionRecorder(2048, 16);
  const tk = createSweepTracker({ standoffIn: 36 });
  // portrait, camera level: pan right at 60 dps -> device gamma = -60 (see sweep.js header)
  const dt = 1000 / 60;
  let t = 1000;
  for (let i = 0; i < 60; i++) { tk.push(t, 0, 9.81, 0, NaN, NaN, NaN, 0, 0, 0); t += dt; }
  for (let i = 0; i < 30; i++) { tk.push(t, 0, 9.81, 0, 0, 0, 0, 0, -60, 0); t += dt; }
  let o = tk.out;
  assert.equal(o.dirCode, DIR_RIGHT);
  assert.ok(o.dirConf > 0.7, `conf ${o.dirConf}`);
  assert.ok(Math.abs(o.panDeg - 30) < 1.5, `pan ${o.panDeg}`);
  assert.ok(Math.abs(o.xGyroIn - 36 * Math.tan(30 * Math.PI / 180)) < 1.5, `x ${o.xGyroIn}`);
  tk.reset();
  for (let i = 0; i < 60; i++) { tk.push(t, 0, 9.81, 0, 0, 0, 0, 0, 0, 0); t += dt; }
  for (let i = 0; i < 20; i++) { tk.push(t, 0, 9.81, 0, 0, 0, 0, 80, 0, 0); t += dt; } // beta + = tilt up
  o = tk.out;
  assert.equal(o.dirCode, DIR_UP);
  assert.ok(o.tiltDeg > 20 && o.yGyroIn < -10, `tilt ${o.tiltDeg} y ${o.yGyroIn}`); // y is down-positive
  for (let i = 0; i < 30; i++) { tk.push(t, 0, 9.81, 0, 0, 0, 0, -80, 0, 0); t += dt; }
  assert.equal(tk.out.dirCode, DIR_DOWN);
  void rec; void DIR_LEFT;
});

test('push() allocates nothing in steady state (heap stays flat over 300k samples)', () => {
  const tk = createSweepTracker({});
  let t = 0;
  const run = (n) => { for (let i = 0; i < n; i++) { t += 16.7; const w = Math.sin(i * 0.05) * 100; tk.push(t, 0.1, 9.8, 0.2, NaN, NaN, NaN, w * 0.2, w, w * 0.1); } };
  run(60000);
  const a = process.memoryUsage().heapUsed;
  run(300000);
  const d = (process.memoryUsage().heapUsed - a) / 1e6;
  assert.ok(d < 6, `heap grew ${d.toFixed(1)} MB`);
});

function aggregate(cfg, label) {
  const rows = [];
  for (let seed = 1; seed <= SEEDS; seed++) {
    const sim = generateSweep({ ...cfg, seed });
    const an = analyseRecording(sim.rec, { standoffIn: cfg.standoffIn || 36 }, { fPx: F4K });
    rows.push(scoreSweep(sim, an, { fPx: F4K }));
  }
  const g = (k) => mean(rows.map((r) => r[k]));
  const agg = {
    label,
    dirAcc: g('dirAccuracy'), dirLatMs: g('dirLatencyMs'),
    revRecall: mean(rows.map((r) => r.reversalTP / r.reversalTruth)), revPrec: mean(rows.map((r) => (r.reversalDetected ? r.reversalTP / r.reversalDetected : 1))),
    revLatMs: mean(rows.map((r) => r.reversalConfirmLatencyMs).filter(Number.isFinite)),
    rowRecall: mean(rows.map((r) => r.rowTP / r.rowTruth)), rowPrec: mean(rows.map((r) => (r.rowDetected ? r.rowTP / r.rowDetected : 1))), rowSign: mean(rows.map((r) => r.rowSignOk / Math.max(1, r.rowTP))),
    rmsGyro: g('rmsIn_gyroX'), rmsAccAim: g('rmsIn_accX'), rmsAccCam: g('rmsIn_accCamX'), rmsFuse: g('rmsIn_fuseX'), rmsGyroY: g('rmsIn_gyroY'), rmsFuseY: g('rmsIn_fuseY'),
    path: g('pathLenX'), cov2: g('sigmaCoverage2'), blurRel: g('blurRelErr'), blurTrue: g('blurTruthMeanPx'), blurPeak: g('blurTruthPeakPx'),
  };
  return agg;
}
const fmt = (a) => `${a.label.padEnd(18)} dir ${(a.dirAcc * 100).toFixed(0)}% (${a.dirLatMs.toFixed(0)}ms) | rev R ${(a.revRecall * 100).toFixed(0)}% P ${(a.revPrec * 100).toFixed(0)}% (${a.revLatMs.toFixed(0)}ms) | row R ${(a.rowRecall * 100).toFixed(0)}% P ${(a.rowPrec * 100).toFixed(0)}% | rms in: gyro ${a.rmsGyro.toFixed(1)} accAim ${a.rmsAccAim.toFixed(1)} accCam ${a.rmsAccCam.toFixed(1)} fuse ${a.rmsFuse.toFixed(1)} (path ${a.path.toFixed(0)}) | 2sig ${(a.cov2 * 100).toFixed(0)}% | rot-blur err ${a.blurTrue > 1 ? (a.blurRel * 100).toFixed(1) + "% of " + a.blurTrue.toFixed(0) + "px" : "n/a"}`;

const scen = {};
test('synthetic 4x4 serpentine, 1 s, pure rotation (wrist/elbow swing): direction, reversals, rows', () => {
  const a = scen.rot1 = aggregate({ durationS: 1, rotFrac: 1 }, 'rot 1s');
  console.log('   ' + fmt(a));
  assert.ok(a.dirAcc >= 0.95, `dir ${a.dirAcc}`);
  assert.ok(a.revRecall >= 0.95 && a.revPrec >= 0.85, `rev R ${a.revRecall} P ${a.revPrec}`);
  assert.ok(a.rowRecall >= 0.9 && a.rowPrec >= 0.85 && a.rowSign >= 0.95, `row R ${a.rowRecall} P ${a.rowPrec}`);
  assert.ok(a.dirLatMs < 70, `latency ${a.dirLatMs}`);
});

test('1 s, mixed rotation + sidestep (60/40) and pure sidestep: fused displacement beats gyro x D', () => {
  const mix = scen.mix1 = aggregate({ durationS: 1, rotFrac: 0.6 }, 'mix60 1s');
  const trans = scen.trans1 = aggregate({ durationS: 1, rotFrac: 0 }, 'sidestep 1s');
  console.log('   ' + fmt(mix)); console.log('   ' + fmt(trans));
  assert.ok(mix.rmsFuse < mix.rmsGyro * 0.6, `fuse ${mix.rmsFuse} gyro ${mix.rmsGyro}`);
  assert.ok(trans.rmsFuse < trans.rmsGyro * 0.4, `fuse ${trans.rmsFuse} gyro ${trans.rmsGyro}`);
  assert.ok(trans.dirAcc >= 0.8 && trans.revRecall >= 0.9 && trans.rowRecall >= 0.6, 'sidestep still detectable via accel');
  assert.ok(mix.dirAcc >= 0.93 && mix.revRecall >= 0.9 && mix.rowRecall >= 0.8);
});

test('1 s rotation sweep: fused aim error stays well under one tote pitch (16 in) and gyro x D is usable', () => {
  const a = scen.rot1;
  assert.ok(a.rmsFuse < 8, `fuse ${a.rmsFuse}`);
  assert.ok(a.rmsGyro < 12, `gyro ${a.rmsGyro}`);
  assert.ok(a.rmsFuse < a.rmsGyro, 'adding accel translation should help for an arm swing');
  assert.ok(a.rmsAccAim > a.rmsFuse * 2, 'accel alone is far worse than gyro x D for a rotation sweep');
});

test('slower sweeps (2 s, 3 s): detection holds, accel displacement degrades with time (documented drift)', () => {
  const a2 = scen.rot2 = aggregate({ durationS: 2, rotFrac: 1 }, 'rot 2s');
  const a3 = scen.rot3 = aggregate({ durationS: 3, rotFrac: 1 }, 'rot 3s');
  console.log('   ' + fmt(a2)); console.log('   ' + fmt(a3));
  assert.ok(a2.dirAcc >= 0.93 && a3.dirAcc >= 0.88);
  assert.ok(a2.revRecall >= 0.95 && a3.revRecall >= 0.95);
  assert.ok(a2.rowRecall >= 0.9 && a3.rowRecall >= 0.85);
  assert.ok(a3.rmsAccCam > scen.rot1.rmsAccCam * 2, 'accel drift grows with duration');
  assert.ok(a3.rmsGyro < 16, 'gyro x D does not drift over 3 s');
});

test('OS linear acceleration missing (gravity-only fallback) still gives the same detections', () => {
  const a = scen.nolin = aggregate({ durationS: 1, rotFrac: 1, hasLinear: false }, 'rot 1s no-lin');
  console.log('   ' + fmt(a));
  assert.ok(a.dirAcc >= 0.93 && a.revRecall >= 0.9 && a.rowRecall >= 0.85);
});

test('approach / retreat prior (dD): 14 in and 24 in forward steps and a 10 in step back', () => {
  const out = [];
  for (const delta of [-14, -24, 10]) {
    const errs = [], flags = [];
    for (let seed = 1; seed <= SEEDS; seed++) {
      const sim = generateSweep({ noSweep: true, approach: { startS: 0.9, durS: 0.5, deltaIn: delta }, seed });
      const an = analyseRecording(sim.rec, { standoffIn: 36 }, { fPx: F4K });
      const tr = an.traces, i = tr.t.length - 1;
      errs.push(tr.dDIn[i] - (sim.truth.zD[i] - sim.truth.zD[0]));
      const ev = an.events.find((e) => e.type === 6 && e.value !== 0);
      flags.push(ev ? ev.value : 0);
      assert.ok(Math.abs(tr.dDIn[i] - (sim.truth.zD[i] - sim.truth.zD[0])) <= 3 * tr.dDSigmaIn[i] + 2, 'error inside 3 sigma');
    }
    const rms = Math.sqrt(mean(errs.map((e) => e * e)));
    out.push(`${delta} in -> rms err ${rms.toFixed(1)} in, flagged ${flags.filter((f) => Math.sign(f) === -Math.sign(delta)).length}/${SEEDS}`);
    assert.ok(rms < 4, `dD rms ${rms} for ${delta}`);
    assert.ok(flags.filter((f) => Math.sign(f) === -Math.sign(delta)).length >= SEEDS - 1, 'direction flag');
  }
  console.log('   ' + out.join(' | '));
});

test('a 1 s serpentine does not fake an approach: |dD| stays within its own sigma', () => {
  let bad = 0;
  for (let seed = 1; seed <= SEEDS; seed++) {
    const sim = generateSweep({ durationS: 1, rotFrac: 1, seed });
    const an = analyseRecording(sim.rec, { standoffIn: 36 }, { fPx: F4K });
    const tr = an.traces;
    for (let i = 0; i < an.n; i++) if (Math.abs(tr.dDIn[i]) > 3 * tr.dDSigmaIn[i] + 4) bad++;
  }
  assert.ok(bad < SEEDS, `${bad} samples outside 3 sigma`);
});

test('blur vector: window-integrated blur matches truth |omega| x exposure x f (rotation sweeps)', () => {
  const a = scen.rot1;
  console.log(`   blur truth mean ${a.blurTrue.toFixed(0)} px, peak ${a.blurPeak.toFixed(0)} px @1/120 s, 4K; rel err ${(a.blurRel * 100).toFixed(1)}%`);
  assert.ok(a.blurRel < 0.12, `blur rel err ${a.blurRel}`);
});

test('blurForWindow signs and magnitude: pan right smears the scene left, tilt up smears it down', () => {
  const rec = createMotionRecorder(256, 16);
  for (let i = 0; i < 100; i++) recorderPush(rec, i * 10, 0, 9.8, 0, 0, 0, 0, 30, -100, 0, 10); // 30 dps beta (up), gamma -100 (pan right)
  const d = { x: 0, y: 0, px: 0, angleDeg: 0, rollPx: 0 };
  const px = blurForWindow(rec, 400, 408.333, F4K, d, null, 36);
  // pan right (gamma<0): image x shift = f * integral(gamma) < 0 -> scene moves left
  assert.ok(d.x < 0, `dx ${d.x}`);
  assert.ok(d.y > 0, `dy ${d.y}`); // tilt up -> scene moves down in the image (y down)
  assert.ok(Math.abs(Math.abs(d.x) - F4K * Math.tan(100 * 0.008333 * Math.PI / 180)) < 0.2, `|dx| ${d.x}`);
  assert.ok(Math.abs(px - Math.hypot(d.x, d.y)) < 1e-9);
  // gyro bias is subtracted
  blurForWindow(rec, 400, 408.333, F4K, d, [30, -100, 0], 36);
  assert.ok(Math.abs(d.px) < 1e-6, 'bias-removed blur is zero');
});

test('blurAcrossBars: only the component across the bars counts', () => {
  assert.ok(Math.abs(blurAcrossBars(10, 0, 0) - 10) < 1e-9);   // bars vertical (normal along x): horizontal smear hurts
  assert.ok(Math.abs(blurAcrossBars(0, 10, 0)) < 1e-9);        // vertical smear along vertical bars: harmless
  assert.ok(Math.abs(blurAcrossBars(0, 10, 90) - 10) < 1e-9);  // bars horizontal: vertical smear hurts
  assert.ok(Math.abs(blurAcrossBars(10, 10, 45) - 14.142) < 0.01);
});

test('recording JSON round-trips and replays to the same events', () => {
  const sim = generateSweep({ durationS: 1.5, seed: 9 });
  const json = JSON.parse(JSON.stringify(recordingToJSON(sim.rec, { note: 'x' })));
  assert.equal(json.format, 'dbc-motion-log');
  const rec2 = recordingFromJSON(json);
  const [a, b] = recorderSpan(rec2);
  assert.equal(b - a, sim.rec.count);
  const an1 = analyseRecording(sim.rec, { standoffIn: 36 }, { fPx: F4K });
  const an2 = analyseRecording(rec2, { standoffIn: 36 }, { fPx: F4K });
  const key = (an) => an.events.filter((e) => e.type === EV_REVERSAL || e.type === EV_ROW_SWITCH).map((e) => `${e.type}:${e.value}`).join(',');
  assert.equal(key(an1), key(an2));
  assert.ok(Math.abs(an1.final.xFuseIn - an2.final.xFuseIn) < 0.5);
  // a NaN linear sample survives the round trip as NaN (null in JSON)
  const sim2 = generateSweep({ durationS: 1, hasLinear: false, seed: 2 });
  const rec3 = recordingFromJSON(JSON.parse(JSON.stringify(recordingToJSON(sim2.rec))));
  assert.ok(Number.isNaN(rec3.lin[0]));
  assert.throws(() => recordingFromJSON({ format: 'nope' }), /not a dbc-motion-log/);
});

test('ring buffer wraps without breaking analysis (capacity < samples)', () => {
  const sim = generateSweep({ durationS: 1, seed: 4 });
  const small = createMotionRecorder(64, 8);
  const [a, b] = recorderSpan(sim.rec);
  for (let i = a; i < b; i++) { const k = i % sim.rec.cap, j = k * 3; const r = sim.rec; recorderPush(small, r.t[k], r.acc[j], r.acc[j + 1], r.acc[j + 2], r.lin[j], r.lin[j + 1], r.lin[j + 2], r.rot[j], r.rot[j + 1], r.rot[j + 2], r.iv[k]); }
  const [sa, sb] = recorderSpan(small);
  assert.equal(sb - sa, 64);
  const an = analyseRecording(small, {}, { fPx: F4K });
  assert.equal(an.n, 64);
  assert.ok(Number.isFinite(an.final.panDeg));
});

test('events ring exposes tEmit and never exceeds capacity', () => {
  const tk = createSweepTracker({});
  let t = 0;
  for (let i = 0; i < 40000; i++) { t += 16.7; const w = Math.sin(i * 0.02) * 150; tk.push(t, 0, 9.8, 0, 0, 0, 0, 0, w, 0); }
  assert.ok(tk.evCount > 512, 'ring wrapped');
  const e = tk.eventAt(tk.evCount - 1);
  assert.ok(e[0] >= 1 && e[3] >= e[1] - 1e-9);
});

test('prng is deterministic', () => {
  assert.equal(mulberry32(7)(), mulberry32(7)());
  void feedTracker;
});

test('wallTan matches tan inside the cap and stays finite at ±90', () => {
  assert.equal(wallTan(0), 0);
  assert.ok(Math.abs(wallTan(30) - Math.tan(30 * Math.PI / 180)) < 1e-12);
  assert.ok(Math.abs(wallTan(-45) - Math.tan(-45 * Math.PI / 180)) < 1e-12);
  assert.ok(Math.abs(wallTan(80) - Math.tan(WALL_TAN_CAP_DEG * Math.PI / 180)) < 1e-12);
  assert.equal(wallTan(89), wallTan(80));
  assert.equal(wallTan(-120), wallTan(-80));
  assert.ok(Number.isFinite(wallTan(90)) && Number.isFinite(wallTan(-90)));
});

test('a 89 deg tilt does not blow up yGyroIn or spawn a row-switch storm', () => {
  const tk = createSweepTracker({ standoffIn: 36 });
  const dt = 1000 / 60;
  let t = 0;
  for (let i = 0; i < 60; i++) { t += dt; tk.push(t, 0, 9.81, 0, 0, 0, 0, 0, 0, 0); }
  // tilt down at 90 dps for 1 s -> 90 deg
  for (let i = 0; i < 60; i++) { t += dt; tk.push(t, 0, 9.81, 0, 0, 0, 0, -90, 0, 0); }
  const o = tk.out;
  const capIn = 36 * Math.tan(WALL_TAN_CAP_DEG * Math.PI / 180);
  assert.ok(Number.isFinite(o.yGyroIn) && Math.abs(o.yGyroIn) < capIn + 1, `yGyroIn ${o.yGyroIn}`);
  assert.ok(o.rowSwitches < 20, `rowSwitches ${o.rowSwitches}`);
  assert.ok(Math.abs(o.tiltDeg) > 80, `tiltDeg ${o.tiltDeg}`);
});

test('stationary recording sets biasReady after the still-cal window', () => {
  const sim = generateSweep({ noSweep: true, leadInS: 2.0, tailS: 0, seed: 5 });
  const an = analyseRecording(sim.rec, { standoffIn: 36 }, { fPx: F4K });
  assert.equal(an.final.biasReady, 1);
  assert.ok(an.final.stillAccumMs >= 300);
});

function packCyclicAsA53(rec) {
  // Simulate an unfixed page on an A53: sensors report alpha=wx, beta=wy, gamma=wz,
  // and the page stored W3C packing [beta, gamma, alpha] = [wy, wz, wx].
  const [a, b] = recorderSpan(rec);
  for (let i = a; i < b; i++) {
    const j = (i % rec.cap) * 3;
    const wx = rec.rot[j], wy = rec.rot[j + 1], wz = rec.rot[j + 2];
    rec.rot[j] = wy; rec.rot[j + 1] = wz; rec.rot[j + 2] = wx;
  }
}

test('mapRotationRate and packedToDevice agree for W3C and cyclic', () => {
  // raw alpha, beta, gamma
  const [wx, wy, wz] = mapRotationRate(3, 1, 2, GYRO_MAP_W3C); // W3C: wx=beta=1, wy=gamma=2, wz=alpha=3
  assert.deepEqual([wx, wy, wz], [1, 2, 3]);
  assert.deepEqual(mapRotationRate(3, 1, 2, GYRO_MAP_CYCLIC), [3, 1, 2]);
  // packed (beta, gamma, alpha) = (1, 2, 3)
  assert.deepEqual(packedToDevice(1, 2, 3, GYRO_MAP_W3C), [1, 2, 3]);
  assert.deepEqual(packedToDevice(1, 2, 3, GYRO_MAP_CYCLIC), [3, 1, 2]);
});

test('detectGyroMapping keeps W3C on a correctly packed synthetic sweep', () => {
  const sim = generateSweep({ durationS: 2, rotFrac: 0.85, seed: 3 });
  const det = detectGyroMapping(sim.rec);
  assert.equal(det.mapId, GYRO_MAP_W3C, `map ${det.winnerName} mean=${det.scores[0] && det.scores[0].mean}`);
  assert.equal(det.confident, 1, `not confident: travel=${det.gTravel} margin=${det.margin} hold=${det.holdMean}`);
  const resolved = resolveGyroMap(sim.rec, GYRO_MAP_AUTO);
  assert.equal(resolved.mapId, GYRO_MAP_W3C);
  assert.equal(resolved.source, 'auto');
});

test('detectGyroMapping picks cyclic on an A53-packed copy, and analysis then matches the original', () => {
  const sim = generateSweep({ durationS: 2, rotFrac: 0.85, seed: 3 });
  const orig = analyseRecording(sim.rec, { standoffIn: 36 }, { fPx: F4K });
  const json = recordingToJSON(sim.rec);
  const packed = recordingFromJSON(json);
  packCyclicAsA53(packed);
  const det = detectGyroMapping(packed);
  assert.equal(det.mapId, GYRO_MAP_CYCLIC, `map ${det.winnerName} scores=${JSON.stringify(det.scores.map((s) => [s.name, +s.mean.toFixed(2)]))}`);
  assert.equal(det.confident, 1, `not confident: travel=${det.gTravel} margin=${det.margin} hold=${det.holdMean} winner=${det.winnerName}`);
  const wrong = analyseRecording(packed, { standoffIn: 36 }, { fPx: F4K, gyroMap: GYRO_MAP_W3C });
  const right = analyseRecording(packed, { standoffIn: 36 }, { fPx: F4K, gyroMap: 'auto' });
  assert.equal(right.gyroMap.mapId, GYRO_MAP_CYCLIC);
  assert.ok(Math.abs(right.final.panDeg - orig.final.panDeg) < 0.5, `pan ${right.final.panDeg} vs ${orig.final.panDeg}`);
  assert.ok(Math.abs(right.final.tiltDeg - orig.final.tiltDeg) < 0.5, `tilt ${right.final.tiltDeg} vs ${orig.final.tiltDeg}`);
  // the W3C reading of an A53-packed log should be noticeably worse
  assert.ok(Math.abs(wrong.final.panDeg - orig.final.panDeg) > 5 || Math.abs(wrong.final.tiltDeg - orig.final.tiltDeg) > 5, 'W3C should mis-read the shuffled log');
});

test('a still-only recording is not confident, so auto stays on W3C', () => {
  const sim = generateSweep({ noSweep: true, leadInS: 2.0, tailS: 0, seed: 5 });
  const det = detectGyroMapping(sim.rec);
  assert.equal(det.confident, 0);
  const resolved = resolveGyroMap(sim.rec, 'auto');
  assert.equal(resolved.mapId, GYRO_MAP_W3C);
  assert.equal(resolved.source, 'default-w3c');
});

test('manual gyroMap override is honoured even when auto would disagree', () => {
  const sim = generateSweep({ durationS: 1.5, seed: 3 });
  const forced = resolveGyroMap(sim.rec, 'cyclic');
  assert.equal(forced.mapId, GYRO_MAP_CYCLIC);
  assert.equal(forced.source, 'manual');
});

console.log(`\nMotion-lab summary (means over ${SEEDS} seeds):`);
for (const k of Object.keys(scen)) console.log('  ' + fmt(scen[k]));
console.log(`\n${passed} motion-sweep tests passed.`);
