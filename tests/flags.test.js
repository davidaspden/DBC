/**
 * Unit tests for GR1 Feature-Flag Module (`src/flags.js`).
 *   node tests/flags.test.js
 */

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FLAG_DEFS,
  WORKER_FLAG_BITS,
  resolveFlags,
  flagsToWorkerMask,
  isOn,
  toWorkerMask,
  describe,
  applyTransientDefaults,
  refreshFlags,
} from '../src/flags.js';
import * as flagBits from '../src/worker/flagbits.js';
import {
  buildSyntheticTestMatrix,
  FRAME_WIDTH,
  FRAME_HEIGHT,
  createScanResult,
  resetScanResult,
} from './harness.js';
import {
  createPipelineState,
  processFrame,
  extractPayloadString,
} from '../src/worker/scanner.worker.js';

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

console.log('Running GR1 feature-flag unit tests...');

const DEFAULT_ON = new Set(['decodeAnchor', 'overlayAlign', 'barBloom', 'shearFailover', 'predictRoi', 'latticePredict', 'planeRefine', 'fcLabelDefaults', 'autoDistanceFromLabel']);
const DEFAULT_WORKER_MASK = (
  WORKER_FLAG_BITS.decodeAnchor | WORKER_FLAG_BITS.barBloom | WORKER_FLAG_BITS.shearFailover | WORKER_FLAG_BITS.predictRoi
);

test('Declared flags default off except overlayAlign, decodeAnchor, barBloom, shearFailover, predictRoi, latticePredict, planeRefine, fcLabelDefaults and autoDistanceFromLabel', () => {
  assert.ok(FLAG_DEFS.length >= 38, `expected >= 38 flags, got ${FLAG_DEFS.length}`);
  const resolved = resolveFlags({});
  for (const def of FLAG_DEFS) {
    const want = DEFAULT_ON.has(def.name);
    assert.equal(def.default, want, `flag ${def.name} default should be ${want}`);
    assert.equal(resolved[def.name], want);
  }
  assert.equal(isOn('decodeAnchor'), true);
  assert.equal(isOn('overlayAlign'), true);
  assert.equal(isOn('barBloom'), true);
  assert.equal(isOn('predictRoi'), true);
  assert.equal(isOn('latticePredict'), true);
  assert.equal(isOn('planeRefine'), true);
  assert.equal(isOn('fcLabelDefaults'), true, 'FC profile is the array.html default');
  assert.equal(isOn('autoDistanceFromLabel'), true, 'auto-D is on out of the box');
  assert.equal(isOn('requirePrefixStrict'), false);
  assert.equal(isOn('vertFallback'), false);
  assert.equal(flagsToWorkerMask(resolved), DEFAULT_WORKER_MASK);
  assert.equal(toWorkerMask(), DEFAULT_WORKER_MASK);
});

test('?flags=none forces default-on flags off; an explicit list is additive; -name disables one', () => {
  const none = resolveFlags({ stored: { decodeAnchor: true, overlayAlign: true, vertFallback: true }, search: '?flags=none' });
  assert.equal(none.decodeAnchor, false);
  assert.equal(none.overlayAlign, false);
  assert.equal(none.vertFallback, false);
  assert.equal(flagsToWorkerMask(none), 0);

  const listed = resolveFlags({ search: '?flags=tallGuide,cribMatch', stored: null });
  assert.equal(listed.tallGuide, true);
  assert.equal(listed.cribMatch, true);
  assert.equal(listed.overlayAlign, true, 'default-on overlayAlign stays on under an explicit list');
  assert.equal(listed.decodeAnchor, true, 'default-on decodeAnchor stays on under an explicit list');
  assert.equal(listed.barBloom, true, 'default-on barBloom stays on under an explicit list');
  assert.equal(listed.predictRoi, true);
  assert.equal(listed.latticePredict, true);
  assert.equal(listed.planeRefine, true);
  assert.equal(listed.vertFallback, false);
  assert.equal(listed.requirePrefixStrict, false);
  assert.equal(flagsToWorkerMask(listed), DEFAULT_WORKER_MASK | WORKER_FLAG_BITS.cribMatch);

  const minus = resolveFlags({ search: '?flags=-decodeAnchor,-overlayAlign', stored: null });
  assert.equal(minus.decodeAnchor, false);
  assert.equal(minus.overlayAlign, false);
  assert.equal(minus.barBloom, true, 'unmentioned default-on flags stay on');
  assert.equal(flagsToWorkerMask(minus), WORKER_FLAG_BITS.barBloom | WORKER_FLAG_BITS.shearFailover | WORKER_FLAG_BITS.predictRoi);

  const minusAll = resolveFlags({ search: '?flags=-decodeAnchor,-overlayAlign,-barBloom,-shearFailover,-predictRoi,-latticePredict,-planeRefine,-fcLabelDefaults,-autoDistanceFromLabel', stored: null });
  assert.equal(flagsToWorkerMask(minusAll), 0);
});

test('URL ?flags= overrides localStorage and maps worker flags to exact bitmask', () => {
  const stored = { overlayDim: true, vertFallback: true, cribMatch: true };
  const resolved = resolveFlags({
    stored,
    search: '?flags=tallGuide,-cribMatch,verticalMode',
  });
  assert.equal(resolved.overlayDim, true);
  assert.equal(resolved.tallGuide, true);
  assert.equal(resolved.vertFallback, true);
  assert.equal(resolved.verticalMode, true);
  assert.equal(resolved.cribMatch, false);

  const expectedMask = WORKER_FLAG_BITS.vertFallback | WORKER_FLAG_BITS.verticalMode | DEFAULT_WORKER_MASK;
  assert.equal(flagsToWorkerMask(resolved), expectedMask);
});

test('?flags=none overrides stored flags, ?flags=all excludes exclusive requirePrefixStrict, ?flags=allStrict enables all, ?tape=1 enables tapeRecord', () => {
  const none = resolveFlags({ stored: { vertFallback: true, camAlign: true }, search: '?flags=none' });
  assert.equal(none.vertFallback, false);
  assert.equal(none.camAlign, false);
  assert.equal(flagsToWorkerMask(none), 0);

  const all = resolveFlags({ search: '?flags=all' });
  for (const def of FLAG_DEFS) {
    assert.equal(all[def.name], !def.exclusive, `flag ${def.name} expected ${!def.exclusive} under ?flags=all`);
  }
  assert.equal(all.requirePrefixStrict, false);
  assert.ok(flagsToWorkerMask(all) > 0);
  assert.equal((flagsToWorkerMask(all) & WORKER_FLAG_BITS.requirePrefixStrict), 0);

  const allStrict = resolveFlags({ search: '?flags=allStrict' });
  for (const def of FLAG_DEFS) assert.equal(allStrict[def.name], true);
  assert.equal(allStrict.requirePrefixStrict, true);

  const allPlusExplicit = resolveFlags({ search: '?flags=all,requirePrefixStrict' });
  assert.equal(allPlusExplicit.requirePrefixStrict, true);

  const tape = resolveFlags({ search: '?tape=1' });
  assert.equal(tape.tapeRecord, true);
  assert.equal(tape.vertFallback, false);
});

test('applyTransientDefaults turns requirePrefixStrict on only when URL/storage left it at default', () => {
  assert.equal(resolveFlags({}).requirePrefixStrict, false, 'global default stays off');

  applyTransientDefaults(['requirePrefixStrict'], { search: '', stored: null });
  assert.equal(isOn('requirePrefixStrict'), true);
  refreshFlags();
  assert.equal(isOn('requirePrefixStrict'), false, 'in-memory page default is not persisted');

  applyTransientDefaults(['requirePrefixStrict'], { search: '?flags=-requirePrefixStrict', stored: null });
  assert.equal(isOn('requirePrefixStrict'), false);
  applyTransientDefaults(['requirePrefixStrict'], { search: '?flags=none', stored: null });
  assert.equal(isOn('requirePrefixStrict'), false);

  applyTransientDefaults(['requirePrefixStrict'], { search: '', stored: { requirePrefixStrict: false } });
  assert.equal(isOn('requirePrefixStrict'), false, 'stored off wins over the page default');
  refreshFlags();
});

test('H1 ?flags=all decodes 14/14 positive harness fixtures with 0 false positives', () => {
  const allFlags = resolveFlags({ search: '?flags=all' });
  const mask = flagsToWorkerMask(allFlags);
  const fixtures = buildSyntheticTestMatrix();
  const pipeState = createPipelineState(FRAME_WIDTH, FRAME_HEIGHT);
  pipeState.flags = mask;
  const result = createScanResult();

  let posTotal = 0;
  let posDecoded = 0;
  let negTotal = 0;
  let falsePositives = 0;

  for (const fx of fixtures) {
    resetScanResult(result);
    const detected = processFrame(fx.luma, fx.width, fx.height, pipeState, result, false);
    const decoded = detected === 1 ? extractPayloadString(result) : null;
    if (fx.symbology === 'CODE_128') {
      posTotal++;
      if (detected === 1 && decoded === fx.payload) posDecoded++;
    } else {
      negTotal++;
      if (detected === 1) falsePositives++;
    }
  }
  assert.equal(posTotal, 14);
  assert.equal(posDecoded, 14, `expected 14/14 decoded under ?flags=all, got ${posDecoded}/${posTotal}`);
  assert.equal(negTotal, 2);
  assert.equal(falsePositives, 0);
});

test('Unknown flag names in URL/storage are ignored safely and describe() returns full metadata', () => {
  const r = resolveFlags({ stored: { fakeFlag: true }, search: '?flags=notReal,blurGateV2' });
  assert.equal(r.fakeFlag, undefined);
  assert.equal(r.notReal, undefined);
  assert.equal(r.blurGateV2, true);
  const desc = describe();
  assert.equal(desc.length, FLAG_DEFS.length);
  assert.ok(desc.every((d) => typeof d.name === 'string' && typeof d.item === 'string' && typeof d.desc === 'string'));
});

test('H3 WORKER_FLAG_BITS matches golden bit positions and has no duplicate declarations outside flagbits.js', () => {
  const GOLDEN_BITS = {
    vertFallback:        1 << 0,
    extraLines:          1 << 1,
    cribMatch:           1 << 2,
    requirePrefix:       1 << 3,
    requirePrefixStrict: 1 << 4,
    prefixStack:         1 << 5,
    illumNorm:           1 << 6,
    subpixEdges:         1 << 7,
    scanSmooth:          1 << 8,
    roiSmallCodes:       1 << 9,
    verticalMode:        1 << 10,
    deblur1d:            1 << 11,
    flowOn:              1 << 12,
    stopGuard:           1 << 13,
    decodeAnchor:        1 << 14,
    moduleEst:           1 << 15,
    blurEdges:           1 << 16,
    matchFilter:         1 << 17,
    roiMultiscale:       1 << 18,
    softDecode:          1 << 19,
    flowTensorTiles:     1 << 20,
    predictRoi:          1 << 21,
    skipLocked:          1 << 22,
    earlyReject:         1 << 23,
    roiRank:             1 << 24,
    tiltScale:           1 << 25,
    barBloom:            1 << 26,
    shearFailover:       1 << 27,
    checksumRepair:      1 << 28,
    gapRepair:           1 << 29,
    twoBanks:            1 << 30,
  };
  assert.deepEqual(WORKER_FLAG_BITS, GOLDEN_BITS);
  assert.deepEqual(flagBits.WORKER_FLAG_BITS, GOLDEN_BITS);

  const srcRoot = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
  function collectJsFiles(dir, out = []) {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) collectJsFiles(full, out);
      else if (ent.isFile() && ent.name.endsWith('.js')) out.push(full);
    }
    return out;
  }
  const files = collectJsFiles(srcRoot);
  const canonicalPath = join(srcRoot, 'worker', 'flagbits.js');
  for (const file of files) {
    if (file === canonicalPath) continue;
    const text = readFileSync(file, 'utf8');
    assert.equal(/FLAG_[A-Z0-9_]+\s*=\s*1\s*<</.test(text), false, `duplicate FLAG_* literal in ${file}`);
    assert.equal(/WORKER_FLAG_BITS\s*=\s*Object\.freeze/.test(text), false, `duplicate WORKER_FLAG_BITS in ${file}`);
  }
});

console.log(`All ${passed} GR1 feature-flag tests passed.`);
