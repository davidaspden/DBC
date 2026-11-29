/**
 * P13 (`skipLocked`, bit 22 `FLAG_SKIP_LOCKED`) in `src/worker/scanner.worker.js`.
 */
import assert from 'node:assert/strict';
import {
  createPipelineState,
  createPipelineResult,
  setLockedRects,
  prepareWorkerFrameState,
  processFrameMulti,
  extractMultiDetections,
} from '../src/worker/scanner.worker.js';
import { FLAG_SKIP_LOCKED } from '../src/worker/flagbits.js';
import { createScene } from '../src/sim/scene.js';
import { renderFrame } from '../src/sim/cpu-render.js';

let passed = 0;
function test(name, fn) {
  fn();
  console.log(`  PASS  ${name}`);
  passed++;
}

const W = 1280;
const H = 720;
function renderWall() {
  const scene = createScene({
    fcMode: false, pitchXIn: 10, pitchYIn: 14, toteOrientation: 'custom', toteWidthIn: 10, toteHeightIn: 14,
  });
  const pose = { x: 0, y: 7, z: 13.5, yawDeg: 0, pitchDeg: 0, rollDeg: 0 };
  const luma = new Uint8Array(W * H);
  renderFrame(scene, pose, { width: W, height: H, hfovDeg: 56, shadowStrength: 0.15, noiseStrength: 0.005, glareStrength: 0, seed: 11 }, luma);
  return luma;
}
const luma = renderWall();

function baseline() {
  const st = createPipelineState(W, H);
  const res = createPipelineResult();
  processFrameMulti(luma, W, H, st, res, false);
  return { st, dets: extractMultiDetections(st) };
}

function lockRectFor(d) {
  const hw = Math.max(d.roiW, 90) * 0.6;
  const hh = Math.max(d.roiH, 90) * 0.6;
  return [d.roiCenterX - hw, d.roiCenterY - hh, d.roiCenterX + hw, d.roiCenterY + hh];
}

test('P13 flag off ignores locked rects (bit-identical to baseline)', () => {
  const base = baseline();
  assert.ok(base.dets.length >= 2, `need >= 2 baseline detections, got ${base.dets.length}`);
  const st = prepareWorkerFrameState(null, { width: W, height: H, flags: 0, lockedRects: new Float32Array(lockRectFor(base.dets[0])), lockedRectCount: 1 });
  const res = createPipelineResult();
  processFrameMulti(luma, W, H, st, res, false);
  assert.equal(st.skippedLockedClusters, 0);
  assert.deepEqual(extractMultiDetections(st).map((d) => d.payload), base.dets.map((d) => d.payload));
});

test('P13 locked cell is skipped for N-1 frames and re-checked on frame N; unlocked cells unaffected', () => {
  const base = baseline();
  const locked = base.dets[0];
  const N = 4;
  const st = prepareWorkerFrameState(null, { width: W, height: H, flags: FLAG_SKIP_LOCKED, lockedRects: new Float32Array(lockRectFor(locked)), lockedRectCount: 1, lockedRecheckEvery: N });
  const res = createPipelineResult();
  const skippedPerFrame = [];
  const lockedSeen = [];
  const otherSeen = [];
  for (let f = 0; f < N * 2; f++) {
    processFrameMulti(luma, W, H, st, res, false);
    skippedPerFrame.push(st.skippedLockedClusters);
    const pl = extractMultiDetections(st).map((d) => d.payload);
    lockedSeen.push(pl.includes(locked.payload));
    otherSeen.push(base.dets.filter((d) => d.payload !== locked.payload).every((d) => pl.includes(d.payload)));
  }
  for (let f = 0; f < N * 2; f++) {
    const recheck = (f % N) === N - 1;
    assert.equal(lockedSeen[f], recheck, `frame ${f}: locked cell decode expected=${recheck}`);
    assert.equal(skippedPerFrame[f] > 0, !recheck, `frame ${f}: skipped expected=${!recheck}`);
    assert.ok(otherSeen[f], `frame ${f}: unlocked cells must still decode`);
  }
});

test('P13 setLockedRects clamps, copies, and clears', () => {
  const st = createPipelineState(W, H);
  assert.equal(setLockedRects(st, new Float32Array(4 * 40), 40, 5), 16);
  assert.equal(st.lockedRecheckEvery, 5);
  assert.equal(setLockedRects(st, null, 0), 0);
  assert.equal(st.lockedRectCount, 0);
  assert.equal(setLockedRects(st, new Float32Array(8), 5), 2);
});

test('P13 zero-alloc hot loop (when --expose-gc)', () => {
  const base = baseline();
  const st = prepareWorkerFrameState(null, { width: W, height: H, flags: FLAG_SKIP_LOCKED, lockedRects: new Float32Array(lockRectFor(base.dets[0])), lockedRectCount: 1, lockedRecheckEvery: 6 });
  const res = createPipelineResult();
  for (let i = 0; i < 30; i++) processFrameMulti(luma, W, H, st, res, false);
  if (typeof globalThis.gc === 'function') {
    globalThis.gc(); globalThis.gc();
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < 60; i++) processFrameMulti(luma, W, H, st, res, false);
    globalThis.gc(); globalThis.gc();
    const per = (process.memoryUsage().heapUsed - before) / 60;
    assert.ok(per < 1536, `heap growth ${per.toFixed(0)} B/frame`);
  } else {
    console.log('    [note] --expose-gc not enabled; skipping strict heap delta check');
  }
});

console.log(`All ${passed} P13 skipLocked tests passed.`);
