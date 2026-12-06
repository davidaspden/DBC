/**
 * ZIG-36 (`tapeCompact`): compact floor tape round-trip tests (`src/tape/compact.js`,
 * `src/tape/record.js` compact mode, `tools/replay.mjs` expansion + `--worker-flags=` parsing).
 *   node tests/tape-compact.test.js
 */

import assert from 'node:assert/strict';
import { createTapeRecorder, TAPE_CAPS } from '../src/tape/record.js';
import {
  collectRoiBoxes, compactFrame, createCompactState, downscaleBox4, expandCompactFrame, planCrops, COMPACT_DEFAULTS,
} from '../src/tape/compact.js';
import { parseTapeBytes, replayTape, describeTapeStorage, parseWorkerFlagsArg } from '../tools/replay.mjs';
import {
  createPipelineState, createPipelineResult, processFrameMulti, extractMultiDetections, extractTapeRois,
} from '../src/worker/scanner.worker.js';
import { buildSyntheticTestMatrix } from './harness.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

function noiseFrame(w, h, seed) {
  const out = new Uint8Array(w * h);
  let s = seed >>> 0;
  for (let i = 0; i < out.length; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    out[i] = s >>> 24;
  }
  return out;
}

console.log('Running ZIG-36 compact tape tests...');

await test('expandCompactFrame restores crops bit-exactly and the 4x context grid Stage 1 sees', async () => {
  const w = 320, h = 240;
  const luma = noiseFrame(w, h, 7);
  const st = createCompactState();
  const boxes = collectRoiBoxes({ roiX: 50, roiY: 40, roiW: 90, roiH: 30, tapeRois: Int32Array.of(200, 150, 60, 50) });
  assert.equal(boxes.mustKeep, 1);
  const r = compactFrame(st, { luma, width: w, height: h, boxes, payloadKey: '', sensorSample: null });
  assert.ok(r && r.compact.full === 0 && r.compact.crops.length === 2);
  assert.ok(r.bytes.length < w * h * 0.5);
  const out = expandCompactFrame({ width: w, height: h, compact: r.compact }, r.bytes);
  for (const [x, y, cw, ch] of r.compact.crops) {
    assert.equal(x % 4, 0); assert.equal(y % 4, 0);
    for (let yy = y; yy < y + ch; yy++) {
      for (let xx = x; xx < x + cw; xx++) assert.equal(out[yy * w + xx], luma[yy * w + xx]);
    }
  }
  const a = new Uint8Array((w / 4) * (h / 4)); const b = new Uint8Array(a.length);
  downscaleBox4(luma, w, h, a, w / 4, h / 4);
  downscaleBox4(out, w, h, b, w / 4, h / 4);
  assert.deepEqual(b, a);
});

await test('planCrops keeps decoded/primary boxes and drops low-rank clusters past the area budget', async () => {
  const w = 1000, h = 1000;
  const boxes = [[0, 0, 600, 600]];
  for (let i = 0; i < 10; i++) boxes.push([700, i * 90, 80, 60]);
  const crops = planCrops(boxes, w, h, { ...COMPACT_DEFAULTS, cropBudgetFrac: 0.5 }, 1);
  let area = 0; for (const c of crops) area += c[2] * c[3];
  assert.ok(crops.some((c) => c[0] === 0 && c[1] === 0 && c[2] >= 600));
  assert.ok(area <= 0.5 * w * h);
  assert.ok(crops.length >= 2 && crops.length < 11);
});

await test('compact tape round-trips crops exactly and replays identical decodes', async () => {
  const fixtures = buildSyntheticTestMatrix().slice(0, 4);
  const full = createTapeRecorder({ ...TAPE_CAPS.full, meta: { page: 'test' } });
  const comp = createTapeRecorder({ ...TAPE_CAPS.compact, compact: true, meta: { page: 'test', workerFlags: 0 } });
  full.start(); comp.start();
  const W = fixtures[0].width, H = fixtures[0].height;
  const st = createPipelineState(W, H); const res = createPipelineResult();
  for (let i = 0; i < fixtures.length; i++) {
    const fx = fixtures[i];
    processFrameMulti(fx.luma, W, H, st, res, true);
    const dets = extractMultiDetections(st);
    const msg = { tapeRois: extractTapeRois(st), detections: dets, roiX: res.roiX, roiY: res.roiY, roiW: res.roiW, roiH: res.roiH };
    const base = { frameId: i, tFrameMs: i * 33.3, width: W, height: H, luma: fx.luma,
      expectedPayloads: fx.payload ? [fx.payload] : [], sensorSample: { wPanDps: 30 }, extra: { flags: 0 } };
    await full.pushFrame(base);
    assert.equal(await comp.pushFrame({ ...base, rois: collectRoiBoxes(msg) }), true);
  }
  full.stop(); comp.stop();
  const fb = full.exportBytes(); const cb = comp.exportBytes();
  assert.ok(cb.byteLength < fb.byteLength, `compact ${cb.byteLength} should be smaller than full ${fb.byteLength}`);
  const pf = parseTapeBytes(fb); const pc = parseTapeBytes(cb);
  assert.equal(pc.header.meta.compact, true);
  assert.equal(pc.frames[0].meta.live.flags, 0);
  assert.equal(pc.frames[0].luma.length, W * H);
  const rf = replayTape(pf, 0); const rc = replayTape(pc, 0);
  assert.deepEqual(rc.decodedPayloads, rf.decodedPayloads);
  assert.deepEqual(rc.payloadFrameCounts, rf.payloadFrameCounts);
  assert.equal(rc.goldenMatched, rf.goldenMatched);
  const s = describeTapeStorage(pc, cb.byteLength);
  assert.equal(s.compact, true);
  assert.equal(s.frames, 4);
  assert.equal(parseWorkerFlagsArg('live', pc), 0);
  assert.equal(parseWorkerFlagsArg('0x10', pc), 16);
  assert.equal(parseWorkerFlagsArg('12', pc), 12);
});

await test('compact recorder skips unchanged still frames (heartbeat only) and auto-stops at the duration cap', async () => {
  const w = 128, h = 64;
  const luma = noiseFrame(w, h, 3);
  const rec = createTapeRecorder({ compact: true, compress: false, maxFrames: 1000, maxDurationMs: 1000 });
  rec.start();
  let kept = 0;
  for (let i = 0; i < 40; i++) {
    if (await rec.pushFrame({ frameId: i, tFrameMs: i * 33.3, width: w, height: h, luma, sensorSample: { wPanDps: 0 } })) kept++;
  }
  let stats = rec.getStats();
  assert.equal(stats.offeredFrames, 31, 'frames at t >= 1000 ms are past the 1 s duration cap');
  assert.equal(kept, 1 + 3, 'first + heartbeats every 10 offered frames');
  assert.equal(stats.skippedFrames, 27);
  assert.equal(stats.capReason, 'duration');
  assert.equal(stats.capReached, true);
  rec.stop();
  const parsed = parseTapeBytes(rec.exportBytes());
  assert.equal(parsed.header.meta.capReason, 'duration');
  assert.equal(parsed.header.meta.skippedFrames, 27);
});

console.log(`ZIG-36 compact tape tests: ${passed} passed`);
