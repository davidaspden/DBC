/**
 * AT5 — Unit tests for plain-tape sidecar builder (`src/tape/sidecar.js`)
 * and compatibility with `tools/gate/tape-score.mjs` (`expectedPayloadsFor` / `scoreParsedTape`).
 *   node tests/tape-sidecar.test.js
 */

import assert from 'node:assert/strict';
import { buildPlainTapeSidecar } from '../src/tape/sidecar.js';
import { createTapeRecorder } from '../src/tape/record.js';
import { parseTapeBytes } from '../tools/replay.mjs';
import { expectedPayloadsFor, scoreParsedTape } from '../tools/gate/tape-score.mjs';
import { buildSyntheticTestMatrix } from './harness.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

console.log('Running AT5 plain-tape sidecar unit tests...');

await test('buildPlainTapeSidecar produces exact floor-capture-kit / tape-score contract and deduplicates payloads', () => {
  const sidecar = buildPlainTapeSidecar({
    payloads: ['tsX07wz7py1', ' tsX07wz7py1 ', '', 'tsX11aa22bb'],
    device: 'Galaxy A53 5G (SM-A536B)',
    lighting: 'normal FC aisle (~300 lux)',
    distanceIn: '12',
    orientation: 'ladder',
    notes: 'slow pass',
    tapeFilename: 'dbc-index-20261129-170000.dbct',
  });

  assert.deepEqual(sidecar, {
    device: 'Galaxy A53 5G (SM-A536B)',
    lighting: 'normal FC aisle (~300 lux)',
    distanceIn: 12,
    orientation: 'ladder',
    labels: [
      { payload: 'tsX07wz7py1' },
      { payload: 'tsX11aa22bb' },
    ],
    notes: 'slow pass',
    tapeFilename: 'dbc-index-20261129-170000.dbct',
  });

  const roundTripped = JSON.parse(JSON.stringify(sidecar));
  const truth = expectedPayloadsFor({ header: { meta: {} }, frames: [] }, roundTripped);
  assert.equal(truth.known, true);
  assert.equal(truth.source, 'sidecar');
  assert.deepEqual(truth.payloads, ['tsX07wz7py1', 'tsX11aa22bb']);
});

await test('buildPlainTapeSidecar handles empty payloads (negative tape) and Set input', () => {
  const neg = buildPlainTapeSidecar({
    payloads: new Set(),
    device: 'A53',
    lighting: 'dim',
    distanceIn: '',
    notes: 'no labels in view',
  });
  assert.equal(neg.distanceIn, null);
  assert.equal(neg.orientation, 'ladder');
  assert.deepEqual(neg.labels, []);
  assert.equal('tapeFilename' in neg, false);

  const truth = expectedPayloadsFor({ header: { meta: {} }, frames: [] }, neg);
  assert.equal(truth.known, true);
  assert.equal(truth.source, 'sidecar');
  assert.deepEqual(truth.payloads, []);
});

await test('buildPlainTapeSidecar output scores cleanly through scoreParsedTape with real recorded tape', async () => {
  const fixtures = buildSyntheticTestMatrix().slice(0, 2);
  const rec = createTapeRecorder({ maxFrames: 10, compress: true, meta: { page: 'index' } });
  rec.start();
  const decodedSet = new Set();
  for (let i = 0; i < fixtures.length; i++) {
    const fx = fixtures[i];
    if (fx.payload) decodedSet.add(fx.payload);
    await rec.pushFrame({
      frameId: i + 1,
      tFrameMs: i * 33.3,
      width: fx.width,
      height: fx.height,
      luma: fx.luma,
      expectedPayloads: fx.payload ? [fx.payload] : [],
    });
  }
  rec.stop();

  const parsed = parseTapeBytes(rec.exportBytes());
  const sidecar = buildPlainTapeSidecar({
    payloads: decodedSet,
    device: 'synthetic-a53',
    lighting: 'normal',
    distanceIn: 14,
    orientation: 'picket',
    notes: 'at5 integration test',
    tapeFilename: 'dbc-index-20261129-170100.dbct',
  });

  const scored = scoreParsedTape(parsed, { sidecar, sets: ['off', 'W-fc'] });
  assert.equal(scored.truth.known, true);
  assert.equal(scored.truth.source, 'sidecar');
  assert.equal(scored.r2, 'checked');
  assert.deepEqual(scored.truth.payloads, [...decodedSet]);
  assert.equal(scored.sidecar.device, 'synthetic-a53');
  assert.equal(scored.sidecar.lighting, 'normal');
  assert.equal(scored.violations.length, 0);
  const off = scored.sets.find((s) => s.id === 'off');
  assert.ok(off);
  assert.equal(off.expectedDecoded, decodedSet.size);
  assert.equal(off.falsePositiveDetections, 0);
});

console.log(`All ${passed} AT5 plain-tape sidecar tests passed.`);
