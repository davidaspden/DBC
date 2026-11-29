/**
 * Unit tests for P8 early false-candidate cluster rejection (`FLAG_EARLY_REJECT`, bit 23).
 */
import assert from 'node:assert/strict';
import {
  createPipelineState,
  createPipelineResult,
  processFrame,
  processFrameMulti,
  extractPayloadString,
  extractMultiDetections,
} from '../src/worker/scanner.worker.js';
import { FLAG_EARLY_REJECT } from '../src/worker/flagbits.js';
import { shouldRejectClusterEarly } from '../src/worker/roi.js';
import { buildSyntheticTestMatrix } from './harness.js';
import { createScene } from '../src/sim/scene.js';
import { renderFrame } from '../src/sim/cpu-render.js';
import { generateNegativeFixture } from '../src/sim/negatives.js';

let passed = 0;
function test(name, fn) {
  fn();
  console.log(`  PASS  ${name}`);
  passed++;
}

test('P8 rejects clutter/text/ribs from src/sim/negatives.js with earlyRejectedClusters > 0', () => {
  const res = createPipelineResult();
  const clutterKinds = ['shipping-text-block', 'tape-seams-tote-ribs'];

  for (const kind of clutterKinds) {
    const neg = generateNegativeFixture(kind, { seed: 1, width: 480, height: 480 });
    const stOff = createPipelineState(neg.width, neg.height);
    stOff.flags = 0;
    processFrameMulti(neg.luma, neg.width, neg.height, stOff, res, false);
    assert.equal(stOff.earlyRejectedClusters, 0, `${kind}: flags-off must not early-reject`);
    assert.ok(stOff.roi.clusterCount > 0, `${kind}: expected raw RoI clusters to filter`);

    const stOn = createPipelineState(neg.width, neg.height);
    stOn.flags = FLAG_EARLY_REJECT;
    const dets = processFrameMulti(neg.luma, neg.width, neg.height, stOn, res, false);
    assert.equal(dets, 0, `${kind}: must produce 0 false detections`);
    assert.ok(
      stOn.earlyRejectedClusters > 0,
      `${kind}: expected earlyRejectedClusters > 0, got ${stOn.earlyRejectedClusters}`
    );
    assert.equal(stOn.earlyRejectedClusters, stOn.roi.earlyRejectedClusters);
  }
});

test('P8 preserves 14/14 harness positive fixtures with identical payloads', () => {
  const matrix = buildSyntheticTestMatrix();
  const stOff = createPipelineState(1280, 720);
  const stOn = createPipelineState(1280, 720);
  const resOff = createPipelineResult();
  const resOn = createPipelineResult();
  stOff.flags = 0;
  stOn.flags = FLAG_EARLY_REJECT;

  let posCount = 0;
  for (const fx of matrix) {
    if (!fx.symbologyId) continue;
    posCount++;

    const decOff = processFrame(fx.luma, fx.width, fx.height, stOff, resOff, false);
    const payOff = decOff === 1 ? extractPayloadString(resOff) : '';

    const decOn = processFrame(fx.luma, fx.width, fx.height, stOn, resOn, false);
    const payOn = decOn === 1 ? extractPayloadString(resOn) : '';

    assert.equal(decOff, 1, `${fx.id}: baseline flags-off failed to decode`);
    assert.equal(decOn, 1, `${fx.id}: FLAG_EARLY_REJECT rejected a positive fixture`);
    assert.equal(payOn, payOff, `${fx.id}: payload mismatch (${payOn} !== ${payOff})`);
    assert.equal(payOn, fx.payload, `${fx.id}: payload != expected (${payOn} !== ${fx.payload})`);
  }
  assert.equal(posCount, 14, `expected 14 harness positive fixtures, checked ${posCount}`);
});

test('P8 preserves all 16 labels on a CPU-rendered 4x4 sim wall with identical payloads', () => {
  const width = 1280;
  const height = 720;
  const scene = createScene({ fcMode: false });
  const stOff = createPipelineState(width, height);
  const stOn = createPipelineState(width, height);
  const resOff = createPipelineResult();
  const resOn = createPipelineResult();
  stOff.flags = 0;
  stOn.flags = FLAG_EARLY_REJECT;

  const expectedPayloads = new Set(scene.cells.map((c) => c.payload));
  assert.equal(expectedPayloads.size, 16);

  const seenOff = new Set();
  const seenOn = new Set();
  const luma = new Uint8Array(width * height);

  // Visit each tote cell center so every single one of the 16 labels is cleanly framed
  for (let i = 0; i < scene.cells.length; i++) {
    const cell = scene.cells[i];
    renderFrame(
      scene,
      { x: cell.cx, y: cell.cy, z: 18, yawDeg: 0, pitchDeg: 0, rollDeg: 0 },
      { width, height, hfovDeg: 66, seed: i + 1 },
      luma
    );

    processFrameMulti(luma, width, height, stOff, resOff, false);
    for (const d of extractMultiDetections(stOff)) seenOff.add(d.payload);

    processFrameMulti(luma, width, height, stOn, resOn, false);
    for (const d of extractMultiDetections(stOn)) seenOn.add(d.payload);
  }

  assert.equal(seenOff.size, 16, `expected 16/16 baseline sim labels, got ${seenOff.size}`);
  assert.equal(seenOn.size, 16, `expected 16/16 FLAG_EARLY_REJECT sim labels, got ${seenOn.size}`);
  for (const p of expectedPayloads) {
    assert.ok(seenOn.has(p), `missing sim wall label ${p} under FLAG_EARLY_REJECT`);
  }
});

test('P8 shouldRejectClusterEarly performs zero heap allocations in hot loop', () => {
  const neg = generateNegativeFixture('tape-seams-tote-ribs', { seed: 2, width: 480, height: 480 });
  const st = createPipelineState(neg.width, neg.height);
  const res = createPipelineResult();
  st.flags = FLAG_EARLY_REJECT;
  processFrameMulti(neg.luma, neg.width, neg.height, st, res, false);
  const cnt = st.roi.clusterCount;
  assert.ok(cnt > 0);

  // Warm up V8 JIT
  let acc = 0;
  for (let i = 0; i < 100; i++) {
    for (let c = 0; c < cnt; c++) {
      acc += shouldRejectClusterEarly(st.roi, c);
    }
  }
  assert.ok(acc > 0);

  if (typeof global.gc === 'function') {
    global.gc();
    global.gc();
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < 500; i++) {
      for (let c = 0; c < cnt; c++) {
        acc += shouldRejectClusterEarly(st.roi, c);
      }
    }
    global.gc();
    global.gc();
    const delta = process.memoryUsage().heapUsed - before;
    assert.ok(delta <= 4096, `expected zero allocations in shouldRejectClusterEarly, got ${delta} B`);
  }
});

console.log(`All ${passed} P8 early false-candidate rejection tests passed.`);
