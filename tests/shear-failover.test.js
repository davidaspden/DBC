/**
 * R2 (`shearFailover`): spatial PCA major axis per RoI cluster + gated failover rescan for sheared labels.
 *
 *   node tests/shear-failover.test.js
 */
import assert from 'node:assert/strict';
import { FLAG_DEFS, WORKER_FLAG_BITS, flagsToWorkerMask, resolveFlags } from '../src/flags.js';
import {
  FLAG_SHEAR_FAILOVER,
  FLAG_DECODE_ANCHOR,
  FLAG_PREDICT_ROI,
  FLAG_BAR_BLOOM,
} from '../src/worker/flagbits.js';
import {
  createPipelineState,
  createPipelineResult,
  processFrameMulti,
  extractMultiDetections,
} from '../src/worker/scanner.worker.js';
import { selectRoiCluster } from '../src/worker/roi.js';
import { encodeCode128B } from '../src/sim/label.js';
import { buildSyntheticTestMatrix } from './harness.js';

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

const BASE = FLAG_DECODE_ANCHOR | FLAG_PREDICT_ROI | FLAG_BAR_BLOOM;
const PAYLOAD = 'tsX1qqyhj9x';

/**
 * Portrait frame: a dark wall with a white sticker (long axis tilted `rotDeg` off vertical, so the center-strip
 * fallback fan at 0/15/165/90 deg cannot rescue it) whose bars are SHEARED (constant-module lines have slope
 * `shearK` in sticker coordinates). The code runs down the sticker's long axis (PCA) while the bar normal is
 * tilted atan(shearK) away from it, so the bar-normal scanline exits the narrow sticker before the stop pattern.
 */
function makeShearedFrame(shearK, rotDeg = 24, modPx = 5.0, W = 1200, H = 1700) {
  const enc = encodeCode128B(PAYLOAD, 10);
  const nMod = enc.modules.length;
  const luma = new Uint8Array(W * H).fill(70);
  const stickerW = 200;
  const stickerH = Math.round(nMod * modPx);
  const rad = rotDeg * Math.PI / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const cx = W / 2;
  const cy = H / 2;
  for (let Y = 0; Y < H; Y++) {
    for (let X = 0; X < W; X++) {
      // inverse-rotate (X, Y) into sticker coordinates (u across, v along)
      const dx = X - cx;
      const dy = Y - cy;
      const u = dx * c + dy * s + stickerW / 2;
      const v = -dx * s + dy * c + stickerH / 2;
      if (u < 0 || u >= stickerW || v < 0 || v >= stickerH) continue;
      const m = ((v - shearK * (u - stickerW / 2)) / modPx) | 0;
      luma[Y * W + X] = m >= 0 && m < nMod && enc.modules[m] === 1 ? 28 : 238;
    }
  }
  return { luma, width: W, height: H };
}

function runFrame(frame, flags, cfg = null) {
  const st = createPipelineState(frame.width, frame.height);
  st.flags = flags;
  if (cfg) Object.assign(st, cfg);
  const res = createPipelineResult();
  processFrameMulti(frame.luma, frame.width, frame.height, st, res, false);
  return { st, res, dets: extractMultiDetections(st) };
}

console.log('Running R2 shearFailover unit tests...');

test('flag registry: bit 27, item R2, unique worker bit, defined in WORKER_FLAG_BITS', () => {
  const def = FLAG_DEFS.find((d) => d.name === 'shearFailover');
  assert.ok(def, 'shearFailover registered in FLAG_DEFS');
  assert.equal(def.item, 'R2');
  assert.equal(def.group, 'decode');
  assert.equal(def.default, true, 'default on: gated, fires only after a bar-normal miss');
  assert.equal(flagsToWorkerMask(resolveFlags({ search: '', stored: null })) & FLAG_SHEAR_FAILOVER, FLAG_SHEAR_FAILOVER);
  assert.equal(flagsToWorkerMask(resolveFlags({ search: '?flags=-shearFailover', stored: null })) & FLAG_SHEAR_FAILOVER, 0);
  assert.equal(flagsToWorkerMask(resolveFlags({ search: '?flags=none', stored: null })) & FLAG_SHEAR_FAILOVER, 0);
  assert.equal(FLAG_SHEAR_FAILOVER, 1 << 27);
  assert.equal(WORKER_FLAG_BITS.shearFailover, FLAG_SHEAR_FAILOVER);
  const bits = Object.values(WORKER_FLAG_BITS);
  assert.equal(new Set(bits).size, bits.length, 'worker flag bits are unique');
});

const sheared = makeShearedFrame(0.55); // ~29 deg shear, sticker axis ~114 deg

test('PCA major axis: sheared sticker -> thetaPca ~ 114, elongated; bar normal is >= 6 deg away; zero work when flag off', () => {
  const on = runFrame(sheared, BASE | FLAG_SHEAR_FAILOVER);
  const roi = on.st.roi;
  assert.ok(roi.clusterCount >= 1, 'RoI cluster found');
  selectRoiCluster(roi, 0, on.res);
  const pca = on.res.roiPcaDeg;
  let dPca = Math.abs(pca - 114);
  if (dPca > 90) dPca = 180 - dPca;
  assert.ok(dPca < 6, `PCA axis ${pca.toFixed(1)} should be ~114 (sticker long axis)`);
  assert.ok(on.res.roiPcaElong >= 1.5, `elongation ${on.res.roiPcaElong.toFixed(2)} >= 1.5`);
  assert.ok(on.res.roiPcaMajor > on.res.roiPcaMinor, 'PCA extent along axis > across axis');
  let dShear = Math.abs(on.res.thetaDeg - pca) % 180;
  if (dShear > 90) dShear = 180 - dShear;
  assert.ok(dShear >= 6 && dShear <= 45, `bar-normal vs PCA ${dShear.toFixed(1)} deg inside the shear band`);

  const off = runFrame(sheared, BASE);
  selectRoiCluster(off.st.roi, 0, off.res);
  assert.equal(off.res.roiPcaElong, 0, 'no covariance work when the flag is off');
  assert.equal(off.st.shearTried, 0);
});

test('failover: bar-normal scan misses the sheared label, failover decodes it exactly (1 try, 1 hit)', () => {
  const off = runFrame(sheared, BASE);
  assert.equal(off.dets.length, 0, 'baseline bar-normal scan must miss this sheared label');
  const on = runFrame(sheared, BASE | FLAG_SHEAR_FAILOVER);
  assert.equal(on.dets.length, 1);
  assert.equal(on.dets[0].payload, PAYLOAD);
  assert.ok(on.dets[0].consensusCount >= 2);
  assert.ok(on.st.shearTried >= 1 && on.st.shearHits === 1, `tried=${on.st.shearTried} hits=${on.st.shearHits}`);
  assert.equal(on.st.scanline.shearAvg, 0, 'sampler mode restored');
  assert.equal(on.st.scanline.shearLines, 0, 'line-count override restored');
});

test('gating: each gate independently suppresses the attempt (no tries, no decode)', () => {
  const cases = [
    ['shear band too wide (min 40)', { shearMinDiffDeg: 40 }],
    ['shear band too narrow (max 5)', { shearMaxDiffDeg: 5 }],
    ['elongation gate', { shearMinElong: 99 }],
    ['coherence gate', { shearMinConf: 1.01 }],
    ['attempt cap 0', { shearMaxTries: 0 }],
  ];
  for (const [label, cfg] of cases) {
    const r = runFrame(sheared, BASE | FLAG_SHEAR_FAILOVER, cfg);
    assert.equal(r.st.shearTried, 0, `${label}: expected 0 tries, got ${r.st.shearTried}`);
    assert.equal(r.dets.length, 0, `${label}: expected no decode`);
  }
});

test('gating: front-on / already-decoded clusters never trigger failover; decodes bit-identical with flag on', () => {
  const fixtures = buildSyntheticTestMatrix();
  let positives = 0;
  for (const fx of fixtures) {
    const a = runFrame(fx, BASE);
    const b = runFrame(fx, BASE | FLAG_SHEAR_FAILOVER);
    const pa = a.dets.map((d) => d.payload).sort().join('|');
    const pb = b.dets.map((d) => d.payload).sort().join('|');
    assert.equal(pb, pa, `${fx.id}: payloads must be identical with shearFailover on`);
    if (fx.symbology === 'CODE_128') {
      positives++;
      assert.ok(pb.includes(fx.payload), `${fx.id}: still decodes`);
      assert.equal(b.st.shearTried, 0, `${fx.id}: decoded clusters must not trigger a failover try`);
    } else {
      assert.equal(b.dets.length, 0, `${fx.id}: negative stays clean (0 false positives)`);
    }
  }
  assert.equal(positives, 14);
});

test('per-frame attempt cap: a clutter frame never exceeds shearMaxTries failover attempts', () => {
  const fixtures = buildSyntheticTestMatrix();
  const clutter = fixtures.find((f) => f.id === 'neg_cluttered_distractors');
  const r = runFrame(clutter, BASE | FLAG_SHEAR_FAILOVER, { shearMaxDiffDeg: 90, shearMinDiffDeg: 0, shearMinElong: 0, shearMinConf: 0 });
  assert.ok(r.st.shearTried <= r.st.shearMaxTries, `tried ${r.st.shearTried} <= cap ${r.st.shearMaxTries}`);
  assert.equal(r.dets.length, 0, 'no false positives even with every gate wide open');
});

console.log(`\nR2 shearFailover: ${passed}/${passed} passed`);
