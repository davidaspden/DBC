/**
 * M10 — Live Array-Mapper Scoring Panel & Offline Parity Unit Tests (`tests/ar-live-score.test.js`).
 *   node tests/ar-live-score.test.js
 *
 * Verifies:
 *  1. Running `createLiveArScorer` frame-by-frame on a synthetic dotted-wall session matches
 *     `replayArTape` (`tools/ar-replay.mjs`) offline metrics within <= 2% across attribution
 *     accuracy, decode coverage, false positives, aim drift, and overlay error.
 *  2. "Start rotated" modes (`rot90`, `tilted15`) rotate orientation inputs cleanly and score
 *     against marker truth with `orientGravityZero`, `axisRemapAuto`, `autoZeroFromLabel`,
 *     and `orientPreflight` enabled.
 *  3. Live snapshot + `formatLiveScorePanel` + `reset()` behave deterministically.
 *  4. Zero regressions in `ar.html` M10 Scoring Panel DOM hooks and disabled gate.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createArLayout } from '../src/ar/layout.js';
import { createArTapeRecorder } from '../src/ar/tape.js';
import { createScene } from '../src/sim/scene.js';
import { mulberry32 } from '../src/sim/prng.js';
import { quatFromPanTiltRollDeg } from '../src/array/orient.js';
import {
  AR_START_ORIENTATIONS,
  createLiveArScorer,
  resolveStartOrientation,
} from '../src/ar/score.js';
import {
  createLiveArPipeline,
  extractArrayMapperFlags,
  formatLiveScorePanel,
} from '../src/ar/app-logic.js';
import {
  createPipelineState,
  createPipelineResult,
  processFrameMulti,
  extractMultiDetections,
} from '../src/worker/scanner.worker.js';
import { replayArTape, parseTapeBytes } from '../tools/ar-replay.mjs';
import { renderDotWall, projectPoint } from './helpers/ar-dot-render.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

console.log('Running M10 live array-mapper scoring & offline parity tests...');

const W = 1080;
const H = 1920;
const HFOV = 50;
const FPS = 30;
const FRAME_COUNT = 8;

const layout = createArLayout({
  tier: 'B',
  cols: 4,
  rows: 4,
  pitchX: 16,
  pitchY: 14,
});

const scene = createScene({
  fcMode: true,
  cols: 4,
  rows: 4,
  pitchXIn: 16,
  pitchYIn: 14,
  toteOrientation: '16Wx14H',
  seed: 1,
});

const targetCell = scene.cells[5]; // R2C2
const targetWallX = targetCell.cx + scene.wallWidthIn * 0.5;
const targetWallY = scene.wallHeightIn * 0.5 - targetCell.cy;

function buildSyntheticSession() {
  const frames = [];
  let firstPriors = null;
  for (let i = 0; i < FRAME_COUNT; i++) {
    const u = i / Math.max(1, FRAME_COUNT - 1);
    const pose = {
      aimX: targetWallX - 3.5 + 0.8 * u,
      aimY: targetWallY - 0.5 + 1.0 * Math.sin(u * Math.PI),
      distanceIn: 14.0 + 0.25 * Math.sin(u * Math.PI * 2),
      yawDeg: -2.0 + 4.0 * u,
      pitchDeg: 1.5 - 3.0 * u,
      rollDeg: 1.0 * Math.sin(u * Math.PI),
    };
    const rendered = renderDotWall({
      layout,
      width: W,
      height: H,
      hfovDeg: HFOV,
      pose,
      paper: 210,
      ink: 28,
      psfSigmaPx: 0.5,
      noiseSigma: 2.0,
      shading: { gx: 0.08, gy: -0.06 },
      seed: 700 + i,
    });
    if (i === 0) {
      const a = projectPoint(rendered.cam, pose.aimX, pose.aimY);
      const b = projectPoint(rendered.cam, pose.aimX + 1, pose.aimY);
      firstPriors = [
        pose.aimX,
        pose.aimY,
        8,
        Math.atan2(b.v - a.v, b.u - a.u) * (180 / Math.PI),
        25,
      ];
    }
    const q = quatFromPanTiltRollDeg(pose.yawDeg, pose.pitchDeg, pose.rollDeg);
    frames.push({
      frameId: i + 1,
      tFrameMs: 1000 + i * (1000 / FPS),
      luma: rendered.luma,
      pose,
      sensorSample: {
        q: [q[0], q[1], q[2], q[3]],
        wPanDps: 0.5,
        wPitchDps: -0.3,
        source: 'RelativeOrientationSensor',
      },
    });
  }
  return { frames, firstPriors };
}

const session = buildSyntheticSession();

// Build a `.dbct` tape from the exact same frames so we can compare against `replayArTape`
const rec = createArTapeRecorder({
  layout,
  maxFrames: 32,
  compress: true,
  device: 'synthetic-m10-test',
  meta: { hfovDeg: HFOV },
});
rec.start(1000);
for (let i = 0; i < session.frames.length; i++) {
  const f = session.frames[i];
  await rec.pushFrame({
    frameId: f.frameId,
    tFrameMs: f.tFrameMs,
    width: W,
    height: H,
    luma: f.luma,
    camera: { fps: FPS, width: W, height: H, exposureTime: 20, iso: 200 },
    sensorSample: f.sensorSample,
  });
}
rec.stop(1500);
const parsedTape = parseTapeBytes(rec.exportBytes());

function runLiveController(startOrientation = 'upright', arrayFlags = {}) {
  const seed = 1;
  const rng = mulberry32((Math.imul(seed, 0x9e3779b1) ^ 0x41525250) >>> 0);
  const pipe = createLiveArPipeline({
    layout,
    scene,
    width: W,
    height: H,
    hfovDeg: HFOV,
    fcMode: true,
    enabled: true,
  });
  const [px, py, tol, ang, angTol] = session.firstPriors;
  pipe.tracker.setPriors(px, py, tol, ang, angTol);

  const liveScorer = createLiveArScorer({
    scene,
    width: W,
    height: H,
    hfovDeg: HFOV,
    composited: true,
    startOrientation,
    arrayFlags,
  });

  const wState = createPipelineState(W, H);
  const wResult = createPipelineResult();
  const workLuma = new Uint8Array(W * H);

  let lastSnap = null;
  for (let i = 0; i < session.frames.length; i++) {
    const f = session.frames[i];
    const frameSeed = ((rng() * 0x7fffffff) | 0) || 1;
    const step = pipe.step(f.luma, workLuma, { composeEnabled: true, frameSeed });
    processFrameMulti(workLuma, W, H, wState, wResult, false);
    const dets = extractMultiDetections(wState);

    lastSnap = liveScorer.stepFrame({
      frameIndex: i,
      frameId: f.frameId,
      tFrameMs: f.tFrameMs,
      width: W,
      height: H,
      tracker: step.tracker,
      photometry: step.photometry,
      composited: true,
      labelsDrawn: step.labelsDrawn,
      detections: dets,
      workerMs: null,
      sensorSample: f.sensorSample,
    });
  }

  return {
    lastSnap,
    summary: liveScorer.finalize({ deviceFactor: 1 }),
    liveScorer,
  };
}

function assertWithinPct(actual, expected, maxPct, label) {
  const denom = Math.max(1e-6, Math.abs(expected));
  const relDiff = Math.abs(actual - expected) / denom;
  assert.ok(
    relDiff <= maxPct,
    `${label}: live=${actual} vs offline=${expected} (diff ${(relDiff * 100).toFixed(2)}% > ${(maxPct * 100).toFixed(1)}%)`
  );
}

await test('M10 live scoring controller matches M9 replayArTape offline metrics within <= 2%', () => {
  const offline = replayArTape(parsedTape, {
    layout,
    scene,
    seed: 1,
    hfovDeg: HFOV,
    priors: session.firstPriors,
    compose: true,
    deterministic: true,
    arrayMapperOpts: { startOrientation: 'upright' },
  });

  const live = runLiveController('upright', {});
  const s = live.summary;

  assert.equal(s.framesProcessed, offline.framesProcessed);
  assert.equal(s.falsePositives.total, offline.falsePositives.total);
  assert.ok(s.coverage.decodedCount >= 1, 'expected at least 1 decoded label');
  assertWithinPct(s.coverage.ratio, offline.coverage.ratio, 0.02, 'decode coverage');
  assertWithinPct(s.arrayMapper.attribution, offline.arrayMapper.attribution, 0.02, 'attribution accuracy');
  assertWithinPct(s.arrayMapper.driftIn.mean, offline.arrayMapper.driftIn.mean, 0.02, 'mean drift (in)');
  assertWithinPct(s.overlay.frameErrPx.mean, offline.overlay.frameErrPx.mean, 0.02, 'overlay frameErrPx mean');

  console.log(
    `        parity: attr=${(s.arrayMapper.attribution * 100).toFixed(1)}% (off ${(offline.arrayMapper.attribution * 100).toFixed(1)}%), ` +
    `cov=${(s.coverage.ratio * 100).toFixed(1)}% (off ${(offline.coverage.ratio * 100).toFixed(1)}%), ` +
    `drift=${s.arrayMapper.driftIn.mean}" (off ${offline.arrayMapper.driftIn.mean}"), ` +
    `ovErr=${s.overlay.frameErrPx.mean}px (off ${offline.overlay.frameErrPx.mean}px), FP=${s.falsePositives.total}`
  );
});

await test('Start rotated modes (rot90, tilted15) rotate orientation cleanly and score against marker truth', () => {
  assert.equal(resolveStartOrientation('tilted15').rollOffsetDeg, 15);
  assert.equal(resolveStartOrientation('rot90').alphaDeg, 90);
  assert.ok(AR_START_ORIENTATIONS.tilted15);

  const orientFlags = extractArrayMapperFlags({
    fcLabelDefaults: true,
    axisRemapAuto: true,
    autoZeroFromLabel: true,
    orientPreflight: true,
    orientLock: true,
  });

  const runRot90 = runLiveController('rot90', orientFlags);
  assert.equal(runRot90.lastSnap.startOrientation, 'rot90');
  assert.equal(runRot90.lastSnap.alphaDeg, 90);
  assert.equal(runRot90.lastSnap.framesProcessed, FRAME_COUNT);
  assert.ok(runRot90.lastSnap.truthCell && runRot90.lastSnap.truthCell.cellId === 'R2C2');
  assert.ok(runRot90.lastSnap.mapperCell !== null);
  assert.ok(Number.isFinite(runRot90.lastSnap.orientErrDeg));
  assert.ok(Number.isFinite(runRot90.lastSnap.driftIn));
  assert.ok(runRot90.lastSnap.holdVerdict !== null, 'orientPreflight should classify hold');

  // Exercise orientGravityZero + orientPreflight together under rotated start
  const runGravZero = runLiveController('rot90', { ...orientFlags, orientGravityZero: true });
  assert.equal(runGravZero.lastSnap.framesProcessed, FRAME_COUNT);
  assert.equal(runGravZero.lastSnap.startOrientation, 'rot90');
  assert.ok(runGravZero.lastSnap.holdVerdict !== null);

  const runTilted15 = runLiveController('tilted15', orientFlags);
  assert.equal(runTilted15.lastSnap.startOrientation, 'tilted15');
  assert.equal(runTilted15.lastSnap.rollOffsetDeg, 15);
  assert.equal(runTilted15.lastSnap.framesProcessed, FRAME_COUNT);
  assert.ok(runTilted15.summary.arrayMapper.attribution !== null);

  // Verify parity with offline replayArTape on tilted15 as well
  const offTilted = replayArTape(parsedTape, {
    layout,
    scene,
    seed: 1,
    hfovDeg: HFOV,
    priors: session.firstPriors,
    compose: true,
    deterministic: true,
    arrayMapperOpts: { startOrientation: 'tilted15', arrayFlags: orientFlags },
  });
  assertWithinPct(
    runTilted15.summary.arrayMapper.attribution,
    offTilted.arrayMapper.attribution,
    0.02,
    'tilted15 attribution'
  );
  assertWithinPct(
    runTilted15.summary.arrayMapper.driftIn.mean,
    offTilted.arrayMapper.driftIn.mean,
    0.02,
    'tilted15 drift'
  );

  // Verify live panel formatter and reset()
  const fmt = formatLiveScorePanel(runTilted15.lastSnap);
  assert.ok(fmt.cellsText.includes('Truth: R2C2'));
  assert.ok(fmt.metaText.includes('Start: tilted15'));

  runTilted15.liveScorer.reset({ startOrientation: 'upright' });
  const afterReset = runTilted15.liveScorer.getSnapshot();
  assert.equal(afterReset.framesProcessed, 0);
  assert.equal(afterReset.startOrientation, 'upright');
  assert.equal(afterReset.detections, 0);
  assert.equal(afterReset.falsePositives, 0);
});

await test('ar.html exposes M10 Live Scoring Panel DOM hooks and preserves disabled gate', () => {
  const html = readFileSync(join(ROOT, 'ar.html'), 'utf8');
  assert.ok(html.includes('AR wall mode is disabled'), 'disabled gate text must remain intact');
  for (const id of [
    'ar-scoring-panel',
    'sel-start-orient',
    'btn-reset-score',
    'score-meta',
    'score-cells',
    'score-orient-drift',
    'score-attr',
    'score-conflicts',
    'score-coverage',
    'score-overlay',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `ar.html missing M10 element #${id}`);
  }
  for (const mode of ['upright', 'rot90', 'rot180', 'rot270', 'tilted15']) {
    assert.ok(html.includes(`value="${mode}"`), `ar.html missing start orientation option "${mode}"`);
  }
});

console.log(`All ${passed} M10 live scoring & parity tests passed.`);
