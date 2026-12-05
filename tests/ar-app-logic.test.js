/**
 * Unit tests for M7a AR Wall Capture Page Logic & Raw Tape Recorder Wrapper
 * (`src/ar/app-logic.js` + `src/ar/tape.js` + `ar.html` static invariants).
 *   node tests/ar-app-logic.test.js
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AR_DISABLED_MESSAGE,
  evaluateArPageAccess,
  resolveArLiveConfig,
  parseNumberList,
  parseDotOverridesJson,
  buildLayoutFromEditorInput,
  buildSceneFromLayout,
  computeCellSeedPrior,
  computeTruthCellFromPose,
  computeGyroRotDelta,
  formatArTelemetry,
  createLiveArPipeline,
  createFpsMeter,
  computeCentreBandCrop,
  estimateRecordingBudget,
  computePreviewWallTransform,
} from '../src/ar/app-logic.js';
import { createArLayout } from '../src/ar/layout.js';
import { createArTapeRecorder, extractCameraMeta } from '../src/ar/tape.js';
import { TRACK_LOCKED } from '../src/ar/tracker.js';
import { WORKER_FLAG_BITS, resolveFlags, flagsToWorkerMask } from '../src/flags.js';
import {
  createPipelineState,
  createPipelineResult,
  processFrameMulti,
  extractMultiDetections,
} from '../src/worker/scanner.worker.js';
import { parseTapeBytes, replayTape } from '../tools/replay.mjs';
import { renderDotWall } from './helpers/ar-dot-render.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

console.log('Running M7a AR capture logic & raw tape wrapper unit tests...');

await test('arWall sim flag gate defaults OFF with exact disabled message and enables via ?sim=arWall', () => {
  const off = evaluateArPageAccess({ search: '', stored: null });
  assert.equal(off.enabled, false);
  assert.equal(off.message, AR_DISABLED_MESSAGE);
  assert.equal(off.message, 'AR wall mode is disabled');

  const onUrl = evaluateArPageAccess({ search: '?sim=arWall', stored: null });
  assert.equal(onUrl.enabled, true);
  assert.equal(onUrl.flags.arWall, true);

  const onStored = evaluateArPageAccess({ search: '', stored: { arWall: true } });
  assert.equal(onStored.enabled, true);

  const forcedOff = evaluateArPageAccess({ search: '?sim=-arWall', stored: { arWall: true } });
  assert.equal(forcedOff.enabled, false);
  assert.equal(forcedOff.message, 'AR wall mode is disabled');
});

await test('Measured coordinate list and per-dot override JSON parsers validate cleanly', () => {
  assert.deepEqual(parseNumberList(''), { values: null, invalidTokens: [] });
  assert.deepEqual(parseNumberList('0, 16.05, 32.1  48.0'), {
    values: [0, 16.05, 32.1, 48],
    invalidTokens: [],
  });
  const bad = parseNumberList('0, abc, 32');
  assert.deepEqual(bad.values, [0, 32]);
  assert.deepEqual(bad.invalidTokens, ['abc']);

  assert.deepEqual(parseDotOverridesJson(''), { dots: [], error: null });
  const okDots = parseDotOverridesJson('[{"id":"label-r0-c0","x":5.7,"y":7.1}]');
  assert.equal(okDots.error, null);
  assert.deepEqual(okDots.dots, [{ id: 'label-r0-c0', x: 5.7, y: 7.1 }]);

  const badDots = parseDotOverridesJson('{"id":"not-an-array"}');
  assert.ok(badDots.error);
});

await test('buildLayoutFromEditorInput builds validated M0 layout and surfaces tolerance warnings', () => {
  const res = buildLayoutFromEditorInput({
    tier: 'A',
    cols: '2',
    rows: '2',
    pitchX: '16',
    pitchY: '14',
    dotDiameterIn: '1.0',
    polarity: 'dark-on-light',
    measuredXsText: '0, 16.2, 32.8', // +0.8 in > 0.5 in -> warning
    measuredYsText: '0, 14.0, 28.1',
    dotOverridesText: '[{"id":"label-r0-c0","x":5.6}]',
  });
  assert.equal(res.ok, true);
  assert.equal(res.parseErrors.length, 0);
  assert.equal(res.layout.counts.corners, 9);
  assert.equal(res.layout.counts.labelOffsets, 4);
  assert.ok(res.layout.warnings.some((w) => w.kind === 'measured-x'));

  const bad = buildLayoutFromEditorInput({ cols: '0', pitchX: '-5' });
  assert.equal(bad.ok, false);
  assert.ok(bad.parseErrors.length >= 2);
});

await test('Sliding-window FPS meter, even centre crop, size estimator and preview transform work', () => {
  const meter = createFpsMeter(1000);
  assert.equal(meter.getFps(), 0);
  for (let i = 0; i <= 30; i++) {
    meter.push(i * (1000 / 30));
  }
  const fps = meter.getFps();
  assert.ok(Math.abs(fps - 30) < 0.2, `expected ~30 fps, got ${fps}`);

  const crop = computeCentreBandCrop(1920, 1080, 0.6);
  assert.equal(crop.x % 2, 0);
  assert.equal(crop.y % 2, 0);
  assert.equal(crop.width % 2, 0);
  assert.equal(crop.height % 2, 0);
  assert.ok(crop.x >= 0 && crop.x + crop.width <= 1920);
  assert.ok(crop.y >= 0 && crop.y + crop.height <= 1080);

  const est1080 = estimateRecordingBudget({ width: 1920, height: 1080, fps: 30, durationSec: 60 });
  assert.equal(est1080.frames, 1800);
  assert.equal(est1080.recommendDownscale, true);

  const est720 = estimateRecordingBudget({ width: 1280, height: 720, fps: 30, durationSec: 60 });
  assert.ok(est720.estHighMb < est1080.estHighMb);

  const tf = computePreviewWallTransform(64, 56, 280, 240, 20);
  assert.ok(tf.scale > 0);
  assert.ok(tf.drawW <= 240.01 && tf.drawH <= 200.01);
});

await test('extractCameraMeta safely reads Image Capture settings and tolerates missing keys', () => {
  const fakeTrack = {
    getSettings: () => ({
      exposureTime: 40,
      iso: 400,
      width: 1080,
      height: 1920,
      zoom: 1.5,
      focusDistance: 0.3,
    }),
  };
  const m = extractCameraMeta(fakeTrack, { fps: 29.84 });
  assert.deepEqual(m, {
    exposureTime: 40,
    iso: 400,
    fps: 29.84,
    width: 1080,
    height: 1920,
    zoom: 1.5,
    focusDistance: 0.3,
  });

  const empty = extractCameraMeta(null, { width: 1280, height: 720, fps: 10.1 });
  assert.equal(empty.exposureTime, null);
  assert.equal(empty.iso, null);
  assert.equal(empty.zoom, null);
  assert.equal(empty.focusDistance, null);
  assert.equal(empty.fps, 10.1);
  assert.equal(empty.width, 1280);
  assert.equal(empty.height, 720);
});

await test('createArTapeRecorder wraps record.js, preserves meta.camera/ar, builds sidecar, and replays in tools/replay.mjs', async () => {
  const layout = createArLayout({
    cols: 4,
    rows: 4,
    pitchX: 16,
    pitchY: 14,
    tier: 'A',
    measured: { xs: [0, 16.1, 32.0, 48.1, 64.0] },
  });

  const rec = createArTapeRecorder({
    layout,
    device: 'Galaxy-A53-Test',
    lighting: 'normal',
    notes: 'raw wall test',
    everyNth: 1,
    compress: true,
  });

  const w = 160;
  const h = 120;
  const luma = new Uint8Array(w * h);
  luma.fill(210);
  // Draw a synthetic black dot in the middle (round blob must never decode as Code 128)
  for (let y = 50; y < 70; y++) {
    for (let x = 70; x < 90; x++) {
      const dx = x - 80;
      const dy = y - 60;
      if (dx * dx + dy * dy <= 81) luma[y * w + x] = 20;
    }
  }

  rec.start(1000);
  for (let i = 0; i < 3; i++) {
    const ok = await rec.pushFrame({
      frameId: i + 1,
      tFrameMs: i * 33.33,
      width: w,
      height: h,
      luma,
      camera: {
        exposureTime: 40,
        iso: 250,
        fps: 30.0,
        width: w,
        height: h,
        zoom: 1.0,
        focusDistance: 0.35,
      },
      sensorSample: {
        q: [0, 0, 0, 1],
        wPanDps: 1.5 * i,
        wPitchDps: -0.5,
        source: 'RelativeOrientationSensor',
        accel: { x: 0, y: 9.81, z: 0 },
      },
    });
    assert.equal(ok, true);
  }
  rec.stop(1100);

  const bytes = rec.exportBytes();
  const parsed = parseTapeBytes(bytes);

  assert.equal(parsed.header.version, 1);
  assert.equal(parsed.header.meta.mode, 'ar-raw');
  assert.equal(parsed.header.meta.layoutId, layout.layoutId);
  assert.equal(parsed.header.meta.composited, false);
  assert.equal(parsed.frames.length, 3);

  const f1 = parsed.frames[1];
  assert.deepEqual(f1.meta.expectedPayloads, []);
  assert.equal(f1.meta.camera.exposureTime, 40);
  assert.equal(f1.meta.camera.iso, 250);
  assert.equal(f1.meta.camera.fps, 30);
  assert.equal(f1.meta.camera.width, w);
  assert.equal(f1.meta.camera.height, h);
  assert.equal(f1.meta.camera.zoom, 1);
  assert.equal(f1.meta.camera.focusDistance, 0.35);
  assert.equal(f1.meta.ar.layoutId, layout.layoutId);
  assert.equal(f1.meta.ar.composited, false);
  assert.equal(f1.meta.sensorSample.wPanDps, 1.5);
  assert.equal(f1.luma.byteLength, w * h);
  assert.equal(f1.luma[60 * w + 80], 20);

  // Confirm compatibility with tools/replay.mjs
  const rep = replayTape(parsed, 0);
  assert.equal(rep.pass, true);
  assert.equal(rep.goldenTotal, 0);

  // Sidecar JSON carries complete layout & measured overrides
  const sidecar = rec.buildSidecar({ tapeFilename: 'session-1.dbct' });
  assert.equal(sidecar.kind, 'dbc-ar-tape-sidecar');
  assert.equal(sidecar.tapeFilename, 'session-1.dbct');
  assert.equal(sidecar.layout.layoutId, layout.layoutId);
  assert.equal(sidecar.layout.dots.length, 41);
  assert.deepEqual(sidecar.layout.measured.xs, [0, 16.1, 32.0, 48.1, 64.0]);
});

await test('ar.html contains disabled gate text, minimal module script, and no inline getUserMedia', () => {
  const html = readFileSync(join(ROOT, 'ar.html'), 'utf8');
  assert.ok(html.includes('AR wall mode is disabled'), 'missing disabled gate message');
  const scriptMatches = [...html.matchAll(/<script\b[^>]*type="module"[^>]*>([\s\S]*?)<\/script>/g)];
  assert.equal(scriptMatches.length, 1, 'expected exactly one minimal inline module script');
  const inlineBody = scriptMatches[0][1].trim();
  assert.ok(inlineBody.split('\n').length <= 6, 'inline script in ar.html should stay minimal');
  assert.ok(inlineBody.includes('./src/ar/app.js'), 'inline script must boot ./src/ar/app.js');
  assert.equal(html.includes('getUserMedia'), false, 'camera logic must live in src/camera.js / src/ar/app.js');
});

await test('resolveArLiveConfig resolves sim flags and ?flags= worker bitmask independently', () => {
  const off = resolveArLiveConfig({ search: '', storedSim: null, storedFlags: null });
  assert.equal(off.enabled, false);
  assert.equal(off.message, 'AR wall mode is disabled');
  assert.equal(off.workerMask, flagsToWorkerMask(resolveFlags({})));
  const allOff = resolveArLiveConfig({ search: '?flags=none', storedSim: null, storedFlags: null });
  assert.equal(allOff.workerMask, 0);

  const on = resolveArLiveConfig({
    search: '?sim=arWall,arCompose,arShowDots,arGyroPrior&flags=cribMatch,verticalMode',
    storedSim: null,
    storedFlags: null,
  });
  assert.equal(on.enabled, true);
  assert.equal(on.defaultCompose, true);
  assert.equal(on.defaultShowDots, true);
  assert.equal(on.defaultGyroPrior, true);
  assert.ok((on.workerMask & WORKER_FLAG_BITS.cribMatch) !== 0);
  assert.ok((on.workerMask & WORKER_FLAG_BITS.verticalMode) !== 0);
  assert.equal(on.verticalModeFlag, true);
});

await test('buildSceneFromLayout, computeCellSeedPrior, computeTruthCellFromPose, gyro delta & telemetry formatting', () => {
  const layout = createArLayout({ tier: 'B', cols: 4, rows: 4, pitchX: 16, pitchY: 14 });
  const scene = buildSceneFromLayout(layout, { fcMode: true, seed: 7 });
  assert.equal(scene.cols, 4);
  assert.equal(scene.rows, 4);
  assert.equal(scene.pitchXIn, 16);
  assert.equal(scene.pitchYIn, 14);
  assert.equal(scene.fcMode, true);
  assert.equal(scene.cells.length, 16);

  const prior = computeCellSeedPrior(layout, 1, 1);
  assert.equal(prior.cellId, 'R2C2');
  assert.equal(prior.centerX, 24);
  assert.equal(prior.centerY, 21);
  assert.ok(prior.centerTolIn > 0 && prior.centerTolIn <= 10);

  const truthOut = { row: 0, col: 0, index: 0, inBounds: false };
  const tc = computeTruthCellFromPose(layout, { aimX: 24, aimY: 21 }, truthOut);
  assert.equal(tc, truthOut);
  assert.equal(tc.row, 1);
  assert.equal(tc.col, 1);
  assert.equal(tc.index, 5);
  assert.equal(tc.inBounds, true);

  const rotOut = new Float64Array(9);
  const rd = computeGyroRotDelta({ alpha: 0, beta: 10, gamma: -5 }, 1 / 30, rotOut);
  assert.equal(rd, rotOut);
  assert.ok(Math.abs(rotOut[0] - 1) < 0.05);
  assert.equal(computeGyroRotDelta({ alpha: 0, beta: 0, gamma: 0 }, 0.5, rotOut), null);

  const tel = formatArTelemetry({
    trackerState: TRACK_LOCKED,
    dots: 20,
    inliers: 18,
    rmsPx: 0.24,
    trackMs: 1.5,
    photoMs: 0.4,
    composeMs: 2.1,
    arTotalMs: 4.0,
    workerMs: 8.5,
    workerRoiMs: 2.0,
    workerDecodeMs: 6.5,
    workerDetCount: 1,
    lastPayload: 'tsX07wz7py1',
  });
  assert.equal(tel.stateName, 'LOCKED');
  assert.equal(tel.dotsText, '20 dots / 18 inl');
  assert.equal(tel.rmsText, '0.24 px');
  assert.ok(tel.arTimingText.includes('4.0 ms'));
  assert.ok(tel.workerTimingText.includes('8.5 ms'));
  assert.ok(tel.workerTimingText.includes('tsX07wz7py1'));
});

await test('createLiveArPipeline tracks raw frame, keeps raw luma untouched, composites onto workLuma, and decodes in worker', () => {
  const W = 1080;
  const H = 1920;
  const HFOV = 50;
  const layout = createArLayout({ tier: 'B', cols: 4, rows: 4, pitchX: 16, pitchY: 14 });
  const pipe = createLiveArPipeline({ layout, width: W, height: H, hfovDeg: HFOV, fcMode: true, seed: 1 });

  // Seed near R2C2 (24, 21)
  pipe.seedCell(1, 1);

  const rendered = renderDotWall({
    layout,
    width: W,
    height: H,
    hfovDeg: HFOV,
    pose: { aimX: 21.5, aimY: 21.0, distanceIn: 14.0, yawDeg: 0, pitchDeg: 0, rollDeg: 0 },
    paper: 210,
    ink: 28,
    psfSigmaPx: 0.5,
    noiseSigma: 2.0,
    seed: 101,
  });

  const rawCopy = new Uint8Array(rendered.luma);
  const workLuma = new Uint8Array(W * H);

  // First step with compose OFF: workLuma equals raw
  const resOff = pipe.step(rendered.luma, workLuma, { composeEnabled: false });
  assert.equal(resOff.tracker.state, TRACK_LOCKED, 'tracker should lock on synthetic dotted wall');
  assert.equal(resOff.composited, false);
  assert.equal(resOff.labelsDrawn, 0);
  assert.deepEqual(workLuma.subarray(0, 64), rawCopy.subarray(0, 64));

  // Second step with compose ON: raw luma stays untouched, workLuma receives composited label
  const resOn = pipe.step(rendered.luma, workLuma, { composeEnabled: true, frameSeed: 42 });
  assert.equal(resOn.tracker.state, TRACK_LOCKED);
  assert.equal(resOn.composited, true);
  assert.ok(resOn.labelsDrawn >= 1, `expected >= 1 composited label, got ${resOn.labelsDrawn}`);
  assert.ok(resOn.arTotalMs >= 0);
  assert.equal(rendered.luma[0], rawCopy[0]);
  // Verify raw luma was not mutated at the target label centre
  const targetIdx = (H >> 1) * W + (W >> 1);
  assert.equal(rendered.luma[targetIdx], rawCopy[targetIdx]);

  // Verify real Code 128 worker decodes the composited label on workLuma
  const wState = createPipelineState(W, H);
  const wResult = createPipelineResult();
  const detCount = processFrameMulti(workLuma, W, H, wState, wResult, true);
  assert.ok(detCount >= 1, 'expected worker to decode composited FC label');
  const dets = extractMultiDetections(wState);
  assert.equal(dets[0].payload, pipe.scene.cells[5].payload);
});

await test('ar.html exposes M7b live controls and separate AR vs Worker telemetry HUD hooks', () => {
  const html = readFileSync(join(ROOT, 'ar.html'), 'utf8');
  for (const id of [
    'btn-compose',
    'btn-show-dots',
    'sel-rec-mode',
    'sel-seed-row',
    'sel-seed-col',
    'btn-seed-cell',
    'btn-clear-seed',
    'hud-track-state',
    'hud-dots',
    'hud-rms',
    'hud-ar-ms',
    'hud-worker-ms',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `ar.html missing M7b element #${id}`);
  }
});

await test('computeGyroRotDelta applies cyclic rotationRate mapping; x/y/z is unmapped', () => {
  const a = new Float64Array(9);
  const b = new Float64Array(9);
  const w3c = computeGyroRotDelta({ alpha: 0, beta: 10, gamma: -5 }, 1 / 30, a);
  const cyclic = computeGyroRotDelta({ alpha: 10, beta: -5, gamma: 0 }, 1 / 30, b, 'cyclic');
  assert.equal(w3c, a);
  assert.equal(cyclic, b);
  for (let i = 0; i < 9; i++) assert.ok(Math.abs(a[i] - b[i]) < 1e-12, `m[${i}]`);
  const c = new Float64Array(9);
  const d = new Float64Array(9);
  computeGyroRotDelta({ alpha: 10, beta: -5, gamma: 0 }, 1 / 30, c); // default W3C
  computeGyroRotDelta({ alpha: 10, beta: -5, gamma: 0 }, 1 / 30, d, 'cyclic');
  let same = true;
  for (let i = 0; i < 9; i++) if (Math.abs(c[i] - d[i]) > 1e-9) same = false;
  assert.equal(same, false);
  // device-frame x/y/z (rad/s) is not remapped
  const e = new Float64Array(9);
  const f = new Float64Array(9);
  computeGyroRotDelta({ x: 0.1, y: 0.2, z: 0.3 }, 1 / 30, e, 'w3c');
  computeGyroRotDelta({ x: 0.1, y: 0.2, z: 0.3 }, 1 / 30, f, 'cyclic');
  for (let i = 0; i < 9; i++) assert.ok(Math.abs(e[i] - f[i]) < 1e-12);
});

console.log(`All ${passed} M7a/M7b AR capture & live pipeline tests passed.`);

