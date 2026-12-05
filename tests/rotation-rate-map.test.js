/**
 * Shared DeviceMotion rotationRate axis mapping (`src/util/rotation-rate-map.js`)
 * and AR tape header tagging (`src/ar/tape.js`).
 *   node tests/rotation-rate-map.test.js
 */
import assert from 'node:assert/strict';
import { parseTapeBytes } from '../tools/replay.mjs';
import { createArTapeRecorder } from '../src/ar/tape.js';
import { generateSweep } from '../src/motion/sweep-synth.js';
import { makeRateSamples } from './helpers/rate-samples.js';
import {
  GYRO_MAP_W3C,
  GYRO_MAP_CYCLIC,
  GYRO_MAP_AUTO,
  mapRotationRate,
  packedToDevice,
  rotRateToArrayRates,
  detectGyroMapping,
  resolveGyroMap,
  resolveTapeGyroMap,
  packedFromRecorder,
  stampGyroMapMeta,
  buildGyroMapMeta,
  createRotMapRecorder,
  rotMapRecorderPush,
  rotMapRecorderClear,
  remapW3cPackedDpsToDevice,
  formatGyroMapLabel,
} from '../src/util/rotation-rate-map.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  console.log(`  PASS  ${name}`);
  passed++;
}
console.log('Running rotation-rate-map tests...');

await test('mapRotationRate and packedToDevice agree for W3C and cyclic', () => {
  assert.deepEqual(mapRotationRate(3, 1, 2, GYRO_MAP_W3C), [1, 2, 3]);
  assert.deepEqual(mapRotationRate(3, 1, 2, GYRO_MAP_CYCLIC), [3, 1, 2]);
  assert.deepEqual(packedToDevice(1, 2, 3, GYRO_MAP_W3C), [1, 2, 3]);
  assert.deepEqual(packedToDevice(1, 2, 3, GYRO_MAP_CYCLIC), [3, 1, 2]);
  assert.deepEqual(rotRateToArrayRates({ alpha: 3, beta: 1, gamma: 2 }, 'w3c'), { wPanDps: 2, wPitchDps: 1, wRollDps: 3 });
  assert.deepEqual(rotRateToArrayRates({ alpha: 1, beta: 2, gamma: 3 }, 'cyclic'), { wPanDps: 2, wPitchDps: 1, wRollDps: 3 });
});

await test('detectGyroMapping keeps W3C on correctly named samples and picks cyclic on A53 packing', () => {
  const w3c = makeRateSamples({ pack: 'w3c' });
  const detW = detectGyroMapping(w3c);
  assert.equal(detW.mapId, GYRO_MAP_W3C);
  assert.equal(detW.confident, 1);
  const cyclic = makeRateSamples({ pack: 'cyclic' });
  const detC = detectGyroMapping(cyclic);
  assert.equal(detC.mapId, GYRO_MAP_CYCLIC, `winner ${detC.winnerName} mean=${detC.scores[0] && detC.scores[0].mean}`);
  assert.equal(detC.confident, 1);
  assert.ok(detC.gTravel >= 10);
});

await test('still or short recordings default to W3C and are not confident', () => {
  const still = makeRateSamples({ pack: 'cyclic', still: true, durationSec: 2.5 });
  const detStill = detectGyroMapping(still);
  assert.equal(detStill.mapId, GYRO_MAP_W3C);
  assert.equal(detStill.confident, 0);
  const short = makeRateSamples({ pack: 'cyclic', durationSec: 0.5, fps: 60 });
  const detShort = detectGyroMapping(short);
  assert.equal(detShort.mapId, GYRO_MAP_W3C);
  assert.equal(detShort.confident, 0);
  const resolved = resolveGyroMap(still, GYRO_MAP_AUTO);
  assert.equal(resolved.source, 'default-w3c');
});

await test('resolveTapeGyroMap honours header metadata and auto-detects untagged tapes', () => {
  const cyclic = makeRateSamples({ pack: 'cyclic' });
  const auto = resolveTapeGyroMap({ header: { meta: {} }, samples: cyclic.map((s) => ({ tMs: s.tMs, sensor: s })) });
  assert.equal(auto.mapId, GYRO_MAP_CYCLIC);
  assert.equal(auto.source, 'auto');
  const short = makeRateSamples({ pack: 'cyclic', durationSec: 0.4 });
  const tagged = resolveTapeGyroMap({
    header: { meta: { gyroMap: 'cyclic', gyroMapSource: 'auto' } },
    samples: short.map((s) => ({ tMs: s.tMs, sensor: s })),
  });
  assert.equal(tagged.mapId, GYRO_MAP_CYCLIC);
  assert.equal(tagged.source, 'auto');
  const forced = resolveTapeGyroMap({ header: { meta: { gyroMap: 'cyclic' } }, samples: [] }, 'w3c');
  assert.equal(forced.mapId, GYRO_MAP_W3C);
  assert.equal(forced.source, 'manual');
  const oldW3c = resolveTapeGyroMap({
    header: { meta: {} },
    samples: makeRateSamples({ pack: 'w3c' }).map((s) => ({ tMs: s.tMs, sensor: s })),
  });
  assert.equal(oldW3c.mapId, GYRO_MAP_W3C);
});

await test('detectGyroMapping on a Motion Lab recorder matches packedFromRecorder', () => {
  const sim = generateSweep({ kind: 'serpentine', durationSec: 1.6, seed: 3, noise: 0, bias: 0, tremor: 0 });
  const fromRec = detectGyroMapping(sim.rec);
  const fromPacked = detectGyroMapping(packedFromRecorder(sim.rec));
  assert.equal(fromRec.mapId, fromPacked.mapId);
  assert.equal(fromRec.confident, fromPacked.confident);
  assert.ok(Math.abs(fromRec.margin - fromPacked.margin) < 1e-9);
  assert.ok(Math.abs(fromRec.gTravel - fromPacked.gTravel) < 1e-9);
});

await test('stampGyroMapMeta is a no-op without rotRate or when already tagged', () => {
  const meta = { mode: 'ar-raw' };
  stampGyroMapMeta(meta, [{ t: 0, acc: { x: 0, y: 9.81, z: 0 } }]);
  assert.equal(meta.gyroMap, undefined);
  const tagged = { gyroMap: 'w3c' };
  stampGyroMapMeta(tagged, makeRateSamples({ pack: 'cyclic' }));
  assert.equal(tagged.gyroMap, 'w3c');
});

async function recordArTape(samples, extraMeta) {
  const rec = createArTapeRecorder({ layoutId: 'ar-map-test', compress: false, meta: extraMeta || {} });
  rec.start(0);
  const luma = new Uint8Array(16);
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    await rec.pushFrame({
      frameId: i,
      tFrameMs: s.tMs,
      width: 4,
      height: 4,
      luma,
      sensorSample: { rotRate: { ...s.rotRate }, accel: { ...s.acc } },
    });
  }
  rec.stop(samples[samples.length - 1].tMs);
  return rec.exportBytes();
}

await test('AR recorder tags a cyclic A53 tape and leaves raw rotRate untouched', async () => {
  const samples = makeRateSamples({ pack: 'cyclic' });
  const rawAlpha = samples[80].rotRate.alpha;
  const bytes = await recordArTape(samples);
  const parsed = parseTapeBytes(bytes);
  assert.equal(parsed.header.meta.gyroMap, 'cyclic');
  assert.equal(parsed.header.meta.gyroMapSource, 'auto');
  assert.equal(parsed.header.meta.rotPacked, 'raw');
  assert.equal(parsed.header.meta.gyroMapDetect.confident, 1);
  assert.equal(parsed.frames[80].meta.sensorSample.rotRate.alpha, rawAlpha);
  assert.equal(parsed.frames[80].meta.sensorSample.rotRate.beta, samples[80].rotRate.beta);
});

await test('AR recorder tags an old-style W3C tape as w3c and leaves untagged frames without rotRate alone', async () => {
  const w3c = await recordArTape(makeRateSamples({ pack: 'w3c' }));
  const parsed = parseTapeBytes(w3c);
  assert.equal(parsed.header.meta.gyroMap, 'w3c');
  assert.ok(parsed.header.meta.gyroMapSource === 'auto' || parsed.header.meta.gyroMapSource === 'default-w3c');
  const rec = createArTapeRecorder({ layoutId: 'ar-no-rot', compress: false });
  rec.start(0);
  await rec.pushFrame({
    frameId: 0, tFrameMs: 0, width: 4, height: 4, luma: new Uint8Array(16),
    sensorSample: { q: [0, 0, 0, 1], wPanDps: 1, accel: { x: 0, y: 9.81, z: 0 } },
  });
  rec.stop(10);
  const bare = parseTapeBytes(rec.exportBytes());
  assert.equal(bare.header.meta.gyroMap, undefined);
});

await test('buildGyroMapMeta is compact (no score table)', () => {
  const meta = buildGyroMapMeta({ name: 'cyclic', source: 'auto', detect: { confident: 1, margin: 12.345, gTravel: 20.19, n: 151, winnerName: 'cyclic', scores: [1, 2, 3] } });
  assert.equal(meta.gyroMap, 'cyclic');
  assert.equal(meta.gyroMapDetect.margin, 12.35);
  assert.equal(meta.gyroMapDetect.scores, undefined);
});


await test('createRotMapRecorder push is zero-alloc and detect matches sample lists', () => {
  const rec = createRotMapRecorder(256);
  const samples = makeRateSamples({ pack: 'cyclic' });
  const before = rec.t;
  for (const s of samples) {
    rotMapRecorderPush(rec, s.tMs, s.rotRate.alpha, s.rotRate.beta, s.rotRate.gamma, s.acc.x, s.acc.y, s.acc.z);
  }
  assert.equal(rec.t, before);
  assert.equal(rec.count, samples.length);
  const det = resolveGyroMap(rec, GYRO_MAP_AUTO);
  assert.equal(det.mapId, GYRO_MAP_CYCLIC);
  assert.equal(det.confident, 1);
  rotMapRecorderClear(rec);
  assert.equal(rec.count, 0);
  const still = makeRateSamples({ pack: 'cyclic', still: true });
  for (const s of still) {
    rotMapRecorderPush(rec, s.tMs, s.rotRate.alpha, s.rotRate.beta, s.rotRate.gamma, s.acc.x, s.acc.y, s.acc.z);
  }
  const detStill = resolveGyroMap(rec, GYRO_MAP_AUTO);
  assert.equal(detStill.mapId, GYRO_MAP_W3C);
  assert.equal(detStill.source, 'default-w3c');
});

await test('remapW3cPackedDpsToDevice turns cyclic-named rates into the device frame', () => {
  const xs = new Float64Array([1, 1]); // beta
  const ys = new Float64Array([2, 2]); // gamma
  const zs = new Float64Array([3, 3]); // alpha
  remapW3cPackedDpsToDevice(xs, ys, zs, 2, 'w3c');
  assert.deepEqual(Array.from(xs), [1, 1]);
  remapW3cPackedDpsToDevice(xs, ys, zs, 2, 'cyclic');
  assert.deepEqual(Array.from(xs), [3, 3]); // wx = alpha
  assert.deepEqual(Array.from(ys), [1, 1]); // wy = beta
  assert.deepEqual(Array.from(zs), [2, 2]); // wz = gamma
  assert.equal(formatGyroMapLabel('cyclic', 'auto'), 'cyclic (auto)');
});

await test('flow-seed / overlay omega uses mapped tilt (X) and pan (Y)', () => {
  // W3C: a nod is beta, a pan is gamma. Cyclic: a nod is alpha, a pan is beta.
  const w3cNod = { alpha: 0, beta: 25, gamma: 0 };
  const cycNod = { alpha: 25, beta: 0, gamma: 0 };
  const [wxW] = mapRotationRate(w3cNod.alpha, w3cNod.beta, w3cNod.gamma, GYRO_MAP_W3C);
  const [wxC] = mapRotationRate(cycNod.alpha, cycNod.beta, cycNod.gamma, GYRO_MAP_CYCLIC);
  assert.equal(wxW, 25);
  assert.equal(wxC, 25);
  const w3cPan = { alpha: 0, beta: 0, gamma: 50 };
  const cycPan = { alpha: 0, beta: 50, gamma: 0 };
  const wyW = mapRotationRate(w3cPan.alpha, w3cPan.beta, w3cPan.gamma, GYRO_MAP_W3C)[1];
  const wyC = mapRotationRate(cycPan.alpha, cycPan.beta, cycPan.gamma, GYRO_MAP_CYCLIC)[1];
  assert.equal(wyW, 50);
  assert.equal(wyC, 50);
});

console.log(`\nAll ${passed} rotation-rate-map tests passed.`);
