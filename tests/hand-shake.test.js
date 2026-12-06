/**
 * Jagged handheld shake model (`src/sim/hand-shake.js` + sampleCameraPose hook).
 *   node tests/hand-shake.test.js
 */
import assert from 'node:assert/strict';
import {
  SHAKE_LEVELS,
  SHAKE_PARAMS,
  normalizeShake,
  sampleHandShake,
  shakeHash01,
} from '../src/sim/hand-shake.js';
import { sampleCameraPose } from '../src/sim/paths.js';

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

const CFG = { distanceIn: 70, speedInPerSec: 200, jitter: 0.15, loop: false };

function pose(t, extra) {
  return sampleCameraPose('pan-snake', t, { ...CFG, ...extra });
}

function sampleSeries(level, seed, dt = 0.001, duration = 2) {
  const n = Math.round(duration / dt) + 1;
  const yaw = new Float64Array(n);
  const pitch = new Float64Array(n);
  const roll = new Float64Array(n);
  const out = { yawDeg: 0, pitchDeg: 0, rollDeg: 0, zIn: 0, pathIn: 0, speedScale: 0 };
  for (let i = 0; i < n; i++) {
    sampleHandShake(i * dt, level, seed, out);
    yaw[i] = out.yawDeg;
    pitch[i] = out.pitchDeg;
    roll[i] = out.rollDeg;
  }
  return { yaw, pitch, roll, dt, n };
}

function maxAbs(xs) {
  let m = 0;
  for (let i = 0; i < xs.length; i++) {
    const a = Math.abs(xs[i]);
    if (a > m) m = a;
  }
  return m;
}

function maxAbsAccel(xs, dt) {
  let m = 0;
  for (let i = 2; i < xs.length; i++) {
    const a = Math.abs(xs[i] - 2 * xs[i - 1] + xs[i - 2]) / (dt * dt);
    if (a > m) m = a;
  }
  return m;
}

test('normalizeShake: unknown and missing values are off', () => {
  assert.equal(normalizeShake(), 'off');
  assert.equal(normalizeShake(null), 'off');
  assert.equal(normalizeShake(''), 'off');
  assert.equal(normalizeShake('ROUGH'), 'off');
  assert.deepEqual([...SHAKE_LEVELS], ['off', 'mild', 'rough', 'brutal']);
});

test('default off: sampleHandShake is all zeros and sampleCameraPose is bit-identical to unsmoothed jitter', () => {
  const out = sampleHandShake(0.4, 'off', 1);
  assert.equal(out.yawDeg, 0);
  assert.equal(out.pitchDeg, 0);
  assert.equal(out.rollDeg, 0);
  assert.equal(out.zIn, 0);
  assert.equal(out.pathIn, 0);
  assert.equal(out.speedScale, 0);
  const times = [0, 0.01, 0.17, 0.5, 1, 1.37];
  for (const t of times) {
    const a = pose(t);
    const b = pose(t, { shake: 'off', seed: 1 });
    const c = pose(t, { shake: undefined });
    for (const k of ['x', 'y', 'z', 'yawDeg', 'pitchDeg', 'rollDeg', 'speedInPerSec', 'vxInPerSec', 'vyInPerSec']) {
      assert.equal(a[k], b[k], `${k} at t=${t} shake:off`);
      assert.equal(a[k], c[k], `${k} at t=${t} shake omitted`);
    }
  }
});

test('determinism: same seed and time always match; a different seed diverges', () => {
  const outA = { yawDeg: 0, pitchDeg: 0, rollDeg: 0, zIn: 0, pathIn: 0, speedScale: 0 };
  const outB = { yawDeg: 0, pitchDeg: 0, rollDeg: 0, zIn: 0, pathIn: 0, speedScale: 0 };
  for (const level of ['mild', 'rough', 'brutal']) {
    let same = 0;
    let differOtherSeed = 0;
    for (let i = 0; i < 200; i++) {
      const t = i * 0.01;
      sampleHandShake(t, level, 7, outA);
      sampleHandShake(t, level, 7, outB);
      assert.equal(outA.yawDeg, outB.yawDeg);
      assert.equal(outA.pitchDeg, outB.pitchDeg);
      assert.equal(outA.rollDeg, outB.rollDeg);
      assert.equal(outA.zIn, outB.zIn);
      assert.equal(outA.pathIn, outB.pathIn);
      const p1 = pose(t, { shake: level, seed: 7 });
      const p2 = pose(t, { shake: level, seed: 7 });
      assert.equal(p1.rollDeg, p2.rollDeg);
      assert.equal(p1.pitchDeg, p2.pitchDeg);
      same++;
      const other = pose(t, { shake: level, seed: 99 });
      if (other.rollDeg !== p1.rollDeg || other.pitchDeg !== p1.pitchDeg) differOtherSeed++;
    }
    assert.equal(same, 200);
    assert.ok(differOtherSeed > 20, `${level}: other seed should change the motion (${differOtherSeed})`);
  }
});

test('amplitude bounds: every axis stays inside the documented maxDeg', () => {
  const out = { yawDeg: 0, pitchDeg: 0, rollDeg: 0, zIn: 0, pathIn: 0, speedScale: 0 };
  for (const level of ['mild', 'rough', 'brutal']) {
    const maxDeg = SHAKE_PARAMS[level].maxDeg;
    for (let i = 0; i < 4000; i++) {
      sampleHandShake(i * 0.001, level, 3, out);
      assert.ok(Math.abs(out.yawDeg) <= maxDeg + 1e-12, `${level} yaw ${out.yawDeg}`);
      assert.ok(Math.abs(out.pitchDeg) <= maxDeg + 1e-12, `${level} pitch ${out.pitchDeg}`);
      assert.ok(Math.abs(out.rollDeg) <= maxDeg + 1e-12, `${level} roll ${out.rollDeg}`);
    }
    const series = sampleSeries(level, 3, 0.001, 4);
    assert.ok(maxAbs(series.roll) > 0.2, `${level} should actually move`);
    assert.ok(maxAbs(series.pitch) > 0.15, `${level} pitch should move`);
  }
});

test('jaggedness: rough and brutal have far higher angular acceleration than the smooth sinusoid', () => {
  const dt = 0.001;
  const duration = 3;
  const n = Math.round(duration / dt) + 1;
  const legacyRoll = new Float64Array(n);
  const jitter = 0.15;
  for (let i = 0; i < n; i++) {
    const t = i * dt;
    // same terms as sampleCameraPose (roll only)
    legacyRoll[i] = jitter * (3.2 * Math.sin(t * 2.2 + 0.7) + 1.2 * Math.cos(t * 5.7));
  }
  const legacyAcc = maxAbsAccel(legacyRoll, dt);
  const rough = sampleSeries('rough', 11, dt, duration);
  const brutal = sampleSeries('brutal', 11, dt, duration);
  const roughAcc = Math.max(maxAbsAccel(rough.roll, dt), maxAbsAccel(rough.pitch, dt));
  const brutalAcc = Math.max(maxAbsAccel(brutal.roll, dt), maxAbsAccel(brutal.pitch, dt));
  assert.ok(roughAcc > legacyAcc * 20, `rough accel ${roughAcc.toFixed(1)} vs sinusoid ${legacyAcc.toFixed(1)}`);
  assert.ok(brutalAcc > roughAcc, `brutal accel ${brutalAcc.toFixed(1)} should exceed rough ${roughAcc.toFixed(1)}`);
});

test('shakeHash01 is deterministic and in [0, 1)', () => {
  const a = shakeHash01(1, 4, 7);
  const b = shakeHash01(1, 4, 7);
  assert.equal(a, b);
  assert.ok(a >= 0 && a < 1);
  assert.notEqual(shakeHash01(1, 4, 8), a);
});

test('sampleHandShake reuses out (zero per-call allocation of a new object when out is passed)', () => {
  const out = { yawDeg: 0, pitchDeg: 0, rollDeg: 0, zIn: 0, pathIn: 0, speedScale: 0 };
  const ret = sampleHandShake(0.4, 'rough', 1, out);
  assert.equal(ret, out);
});

test('sampleCameraPose with shake on differs from the default and still aims at the wall path', () => {
  const off = pose(0.4);
  const on = pose(0.4, { shake: 'rough', seed: 1 });
  assert.notEqual(on.rollDeg, off.rollDeg);
  assert.notEqual(on.pitchDeg, off.pitchDeg);
  assert.ok(Number.isFinite(on.x) && Number.isFinite(on.yawDeg));
});

console.log(`hand-shake tests: ${passed} passed`);
