/**
 * R1 (`barBloom`): retry mid-crossing at 5/8 then 11/16 when the 50% mid misses a
 * shallow 1-module bar (thermal-print gain / blur).
 *
 *   node tests/bar-bloom.test.js
 *   node --expose-gc tests/bar-bloom.test.js
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { FLAG_DEFS, flagsToWorkerMask, resolveFlags, WORKER_FLAG_BITS } from '../src/flags.js';
import { FLAG_BAR_BLOOM } from '../src/worker/flagbits.js';
import {
  createScanlineState,
  extractRunsLocalMidCrossing,
} from '../src/worker/scanline.js';
import {
  createPipelineState,
  createPipelineResult,
  processFrameMulti,
  extractMultiDetections,
} from '../src/worker/scanner.worker.js';
import { parsePGM, synthesizeFixture } from './harness.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

console.log('Running R1 barBloom unit tests...');

test('barBloom flag: default on, bit 26, registered in FLAG_DEFS, unique worker bit', () => {
  const def = FLAG_DEFS.find((d) => d.name === 'barBloom');
  assert.ok(def, 'barBloom registered in FLAG_DEFS');
  assert.equal(def.default, true);
  assert.equal(def.item, 'R1');
  assert.equal(def.group, 'decode');
  assert.equal(FLAG_BAR_BLOOM, 1 << 26);
  assert.equal(WORKER_FLAG_BITS.barBloom, FLAG_BAR_BLOOM);
  assert.equal(flagsToWorkerMask(resolveFlags({ search: '', stored: null })) & FLAG_BAR_BLOOM, FLAG_BAR_BLOOM);
  assert.equal(flagsToWorkerMask(resolveFlags({ search: '?flags=-barBloom', stored: null })) & FLAG_BAR_BLOOM, 0);
  assert.equal(flagsToWorkerMask(resolveFlags({ search: '?flags=none', stored: null })) & FLAG_BAR_BLOOM, 0);
  const bits = Object.values(WORKER_FLAG_BITS);
  assert.equal(new Set(bits).size, bits.length, 'worker flag bits are unique');
});

test('mid 1/2 is bit-identical to the default mid-crossing extractor', () => {
  const st = createScanlineState();
  const n = 240;
  const buf = new Uint8Array(n);
  // Quiet + Start B (2,1,1,2,1,4) at 4 px/mod + a few more bars, paper-side lead-in
  let x = 0;
  const paper = 230, ink = 22;
  const widths = [16, 16, 8, 4, 4, 8, 4, 16, 8, 8, 4, 12, 8, 4, 4, 8, 16, 16];
  for (const w of widths) {
    const v = (x / 4 | 0) % 2 === 0 ? paper : ink;
    // widths alternate starting with paper quiet
    void v;
  }
  // Rebuild properly: even runs = space (paper), odd = bar (ink)
  x = 0;
  for (let r = 0; r < widths.length; r++) {
    const v = (r % 2 === 0) ? paper : ink;
    for (let k = 0; k < widths[r] && x < n; k++, x++) buf[x] = v;
  }
  while (x < n) buf[x++] = paper;

  const rcA = extractRunsLocalMidCrossing(buf, 0, n, st, 20);
  const widthsA = st.runWidthsQ8.subarray(0, rcA).slice();
  const barsA = st.runIsBar.subarray(0, rcA).slice();
  const originA = st.runOriginQ8;

  const rcB = extractRunsLocalMidCrossing(buf, 0, n, st, 20, 1, 2);
  assert.equal(rcB, rcA);
  assert.equal(st.runOriginQ8, originA);
  for (let i = 0; i < rcA; i++) {
    assert.equal(st.runWidthsQ8[i], widthsA[i], `width[${i}]`);
    assert.equal(st.runIsBar[i], barsA[i], `isBar[${i}]`);
  }
});

const PAYLOAD = 'tsXbarBloom1';

function makeCleanLadder() {
  return synthesizeFixture({
    id: 'r1_clean_ladder',
    seed: 1601,
    symbology: 'CODE_128',
    subset: 'B',
    payload: PAYLOAD,
    angleDeg: 90,
    modulePx: 4.0,
    barHeightPx: 160,
    centerX: 640,
    centerY: 360,
    background: 'solid',
    bgLuma: 168,
  });
}

function payloadsOf(state) {
  return extractMultiDetections(state).map((d) => d.payload).sort();
}

function decode(luma, width, height, mask) {
  const state = createPipelineState(width, height);
  state.flags = mask;
  const res = createPipelineResult();
  processFrameMulti(luma, width, height, state, res, false);
  return { state, res, payloads: payloadsOf(state) };
}

test('flag off: clean ladder fixture still decodes (default path unchanged)', () => {
  const fx = makeCleanLadder();
  const { payloads } = decode(fx.luma, fx.width, fx.height, 0);
  assert.ok(payloads.includes(PAYLOAD), `got ${payloads.join(',')}`);
  assert.equal(payloads.length, 1, 'no extra detections on a clean fixture');
});

test('flag on: clean ladder fixture keeps the same payload, no extras', () => {
  const fx = makeCleanLadder();
  const { payloads } = decode(fx.luma, fx.width, fx.height, FLAG_BAR_BLOOM);
  assert.ok(payloads.includes(PAYLOAD), `got ${payloads.join(',')}`);
  assert.equal(payloads.length, 1, 'no extra detections with barBloom on a clean fixture');
});

/**
 * Lift only ~1-module dark runs so they sit on the paper side of the 50% mid
 * (frac ≈ 0.68 from ink toward paper), matching the real NCL1 thermal labels.
 */
function liftOneModuleBars(luma, width, height, modulePx, fracFromInk = 0.68) {
  const out = new Uint8Array(luma);
  const loW = modulePx * 0.55;
  const hiW = modulePx * 1.45;
  for (let x = 0; x < width; x++) {
    let y = 0;
    while (y < height) {
      const idx = y * width + x;
      if (out[idx] >= 128) { y++; continue; }
      const y0 = y;
      let minv = 255;
      while (y < height && out[y * width + x] < 128) {
        if (out[y * width + x] < minv) minv = out[y * width + x];
        y++;
      }
      const run = y - y0;
      if (run >= loW && run <= hiW) {
        const before = y0 > 0 ? out[(y0 - 1) * width + x] : 220;
        const after = y < height ? out[y * width + x] : 220;
        const paper = Math.max(before, after, 180);
        const target = Math.round(minv + fracFromInk * (paper - minv));
        for (let yy = y0; yy < y; yy++) {
          const i = yy * width + x;
          if (out[i] < target) out[i] = target;
        }
      }
    }
  }
  return out;
}

test('flag on recovers a shallow 1-module-bar ladder that the 50% mid misses', () => {
  const fx = makeCleanLadder();
  const shallow = liftOneModuleBars(fx.luma, fx.width, fx.height, fx.modulePx, 0.68);
  const off = decode(shallow, fx.width, fx.height, 0);
  const on = decode(shallow, fx.width, fx.height, FLAG_BAR_BLOOM);
  assert.equal(off.payloads.includes(PAYLOAD), false, `flag off should miss, got ${off.payloads.join(',')}`);
  assert.ok(on.payloads.includes(PAYLOAD), `flag on should recover, got ${on.payloads.join(',')}`);
  assert.equal(on.payloads.length, 1, `unexpected extras: ${on.payloads.join(',')}`);
});

test('still-camera fixture (tsX07wz7py1) still decodes with barBloom on', () => {
  const raw = gunzipSync(readFileSync(join(__dirname, 'fixtures-sim/tote-tsX07wz7py1-gray.pgm.gz')));
  const { width, height, luma } = parsePGM(raw);
  const off = decode(luma, width, height, 0);
  const on = decode(luma, width, height, FLAG_BAR_BLOOM);
  assert.ok(off.payloads.includes('tsX07wz7py1'), `flag off got ${off.payloads.join(',')}`);
  assert.ok(on.payloads.includes('tsX07wz7py1'), `flag on got ${on.payloads.join(',')}`);
  // Payloads must match — no new false positives on this fixture
  assert.deepEqual(on.payloads, off.payloads);
});

if (typeof globalThis.gc === 'function') {
  test('extractRunsLocalMidCrossing (1/2 and 5/8) and barBloom processFrame allocate 0 bytes', () => {
    const st = createScanlineState();
    const n = 400;
    const buf = new Uint8Array(n);
    for (let i = 0; i < n; i++) buf[i] = (Math.floor(i / 5) % 2 === 0) ? 230 : 24;
    const fx = makeCleanLadder();
    const pipeline = createPipelineState(fx.width, fx.height);
    const res = createPipelineResult();
    pipeline.flags = FLAG_BAR_BLOOM;
    // Warm pools / hidden class
    extractRunsLocalMidCrossing(buf, 0, n, st, 20);
    extractRunsLocalMidCrossing(buf, 0, n, st, 20, 5, 8);
    extractRunsLocalMidCrossing(buf, 0, n, st, 20, 11, 16);
    processFrameMulti(fx.luma, fx.width, fx.height, pipeline, res, false);

    globalThis.gc();
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < 40; i++) {
      extractRunsLocalMidCrossing(buf, 0, n, st, 20);
      extractRunsLocalMidCrossing(buf, 0, n, st, 20, 5, 8);
      extractRunsLocalMidCrossing(buf, 0, n, st, 20, 11, 16);
    }
    for (let i = 0; i < 8; i++) {
      processFrameMulti(fx.luma, fx.width, fx.height, pipeline, res, false);
    }
    globalThis.gc();
    const grown = process.memoryUsage().heapUsed - before;
    assert.ok(grown <= 4096, `unexpected heap growth ${grown} B`);
  });
} else {
  console.log('  SKIP  alloc check (run with node --expose-gc)');
}

console.log(`\n${passed} tests passed.`);
