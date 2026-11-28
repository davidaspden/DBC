/**
 * M9 — Offline AR Replay & Scoring Unit Tests (`tests/ar-score.test.js`).
 *   node tests/ar-score.test.js
 *
 * Builds a short synthetic dotted-wall `.dbct` raw AR tape in memory (using `createArTapeRecorder`
 * + `renderDotWall`) with known ground-truth pose & sensor stream, replays it through
 * `replayArTape` (`tools/ar-replay.mjs`) and `src/ar/score.js`, and verifies:
 *  - deterministic byte-identical scoring across repeated runs on the same tape + seed
 *  - M4 tracker availability (>= 95% LOCKED), reprojection RMS <= 0.5 px, pose accuracy
 *  - composited FC Code 128B label decode coverage & 0 FP
 *  - raw uncomposited dots-as-negatives pass produces 0 FP
 *  - overlay localisation px error & `overlayAlign` ON vs OFF comparison
 *  - real array mapper attribution accuracy, drift vs marker pose, and wrong-start-orientation injection
 *  - flags-on (`W-fc` and `cribMatch,requirePrefix`) never lowers coverage vs flags-off
 *  - `simgate`-compatible `dbc-ar-replay-v1` schema fields populated
 */

import assert from 'node:assert/strict';
import { createArLayout } from '../src/ar/layout.js';
import { createArTapeRecorder } from '../src/ar/tape.js';
import { createScene } from '../src/sim/scene.js';
import { quatFromPanTiltRollDeg } from '../src/array/orient.js';
import {
  AR_REPLAY_SCHEMA,
  stripVolatileArMetrics,
  evaluateDetectionHit,
  projectSceneLabels,
} from '../src/ar/score.js';
import {
  replayArTape,
  parseTapeBytes,
} from '../tools/ar-replay.mjs';
import { renderDotWall, projectPoint } from './helpers/ar-dot-render.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

console.log('Running M9 offline AR replay & scoring tests...');

// Synthetic dotted-wall setup: standard 4x4 FC tote wall (16x14 in), default Tier B lattice
// (4 in x 3.5 in grid spacing). At 1080x1920, HFOV 42 deg, 18 in (~78 px/in => ~1.46 px/mod on
// 2x3.5 in Code 128B), view covers ~13.8 x 24.6 in: aiming near (21.5, 21) puts both x=16 tote
// corners (16,14) & (16,28) plus >=14 grid dots and the R2C2 label (24,21) cleanly in frame.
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

// Aim near (21.5, 21) so both x=16 corners and R2C2 label at (24, 21) stay well inside the frame.
const targetCell = scene.cells[5]; // R2C2
const targetWallX = targetCell.cx + scene.wallWidthIn * 0.5; // 24 in
const targetWallY = scene.wallHeightIn * 0.5 - targetCell.cy; // 21 in

function buildPoses() {
  const poses = [];
  for (let i = 0; i < FRAME_COUNT; i++) {
    const u = i / Math.max(1, FRAME_COUNT - 1);
    poses.push({
      aimX: targetWallX - 3.5 + 0.8 * u,
      aimY: targetWallY - 0.5 + 1.0 * Math.sin(u * Math.PI),
      distanceIn: 14.0 + 0.25 * Math.sin(u * Math.PI * 2),
      yawDeg: -2.0 + 4.0 * u,
      pitchDeg: 1.5 - 3.0 * u,
      rollDeg: 1.0 * Math.sin(u * Math.PI),
    });
  }
  return poses;
}

const poses = buildPoses();
const truthPoses = [];
let firstPriors = null;

// Build an in-memory raw `.dbct` v1 AR tape with ground-truth sensor stream
const recorder = createArTapeRecorder({
  layout,
  maxFrames: 32,
  compress: true,
  device: 'synthetic-m9-test',
  lighting: 'uniform-lab',
  notes: 'M9 synthetic dotted-wall tape',
  meta: { hfovDeg: HFOV },
});

recorder.start(1000);
for (let i = 0; i < poses.length; i++) {
  const pose = poses[i];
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
    seed: 500 + i,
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

  truthPoses.push({
    C: rendered.cam.C,
    yawDeg: pose.yawDeg,
    pitchDeg: pose.pitchDeg,
    rollDeg: pose.rollDeg,
    H: rendered.H,
  });

  const q = quatFromPanTiltRollDeg(pose.yawDeg, pose.pitchDeg, pose.rollDeg);
  const ok = await recorder.pushFrame({
    frameId: i + 1,
    tFrameMs: 1000 + i * (1000 / FPS),
    width: W,
    height: H,
    luma: rendered.luma,
    camera: {
      fps: FPS,
      exposureTime: 20, // 2 ms in 100 us Chrome units
      iso: 200,
      width: W,
      height: H,
    },
    sensorSample: {
      q: [q[0], q[1], q[2], q[3]],
      wPanDps: 2.0,
      wPitchDps: 1.0,
      source: 'synthetic',
    },
  });
  assert.equal(ok, true, `frame ${i} should be recorded`);
}
recorder.stop(1000 + FRAME_COUNT * (1000 / FPS));

const tapeBytes = recorder.exportBytes();
const parsedTape = parseTapeBytes(tapeBytes);
assert.equal(parsedTape.frames.length, FRAME_COUNT);

let baseRunA = null;
let baseRunB = null;

await test('M9 determinism: two replayArTape runs with identical tape + seed produce byte-identical JSON', () => {
  const commonOpts = {
    layout,
    scene,
    hfovDeg: HFOV,
    priors: firstPriors,
    flags: 'off',
    seed: 7,
    truthPoses,
    deviceFactor: 2.5,
    viewport: { cssW: 412, cssH: 915, fit: 'cover' },
  };
  baseRunA = replayArTape(parsedTape, commonOpts);
  baseRunB = replayArTape(parsedTape, commonOpts);

  const detA = JSON.stringify(stripVolatileArMetrics(baseRunA));
  const detB = JSON.stringify(stripVolatileArMetrics(baseRunB));
  assert.equal(detA, detB, 'stripped replay JSON must be byte-identical across runs');

  const pureDetA = JSON.stringify(replayArTape(parsedTape, { ...commonOpts, deterministic: true }));
  const pureDetB = JSON.stringify(replayArTape(parsedTape, { ...commonOpts, deterministic: true }));
  assert.equal(pureDetA, pureDetB, 'deterministic: true JSON must be byte-identical across runs');
});

await test('M9 schema: simgate-compatible dbc-ar-replay-v1 fields are populated', () => {
  const r = baseRunA;
  assert.equal(r.schema, AR_REPLAY_SCHEMA);
  assert.equal(r.schema, 'dbc-ar-replay-v1');
  assert.equal(r.framesProcessed, FRAME_COUNT);
  assert.ok(r.coverage && typeof r.coverage.decodedCount === 'number' && typeof r.coverage.ratio === 'number');
  assert.ok(r.falsePositives && typeof r.falsePositives.total === 'number');
  assert.ok('timeToAllSec' in r);
  assert.ok(r.workerMs && typeof r.workerMs.p50 === 'number' && typeof r.workerMs.p95 === 'number');
  assert.ok(r.workerMsA53 && r.workerMsA53.deviceFactor === 2.5 && typeof r.workerMsA53.p50 === 'number');
  assert.ok(r.tracker && typeof r.tracker.availability === 'number');
  assert.ok(r.overlay && typeof r.overlay.samples === 'number');
  assert.ok(r.arrayMapper && typeof r.arrayMapper.detections === 'number');
  assert.ok(r.camera && r.camera.fps === FPS && r.camera.iso === 200 && r.camera.width === W);
  assert.ok(r.flags && r.flags.id === 'off' && r.flags.workerMask === 0);
});

await test('M9 tracker budget: LOCKED availability >= 95%, RMS <= 0.5 px, pose error within M4 bounds', () => {
  const tr = baseRunA.tracker;
  console.log(
    `        tracker: LOCKED ${tr.lockedFrames}/${tr.totalFrames} (${(tr.availability * 100).toFixed(1)}%), ` +
    `RMS mean=${tr.rmsPx.mean} px p95=${tr.rmsPx.p95} px, ` +
    `posErr max=${tr.truthErr.posIn.max} in, angErr max=${tr.truthErr.angleDeg.max} deg`
  );
  assert.ok(tr.availability >= 0.95, `availability ${tr.availability} < 0.95`);
  assert.ok(tr.rmsPx.p95 <= 0.5, `p95 RMS ${tr.rmsPx.p95} > 0.5 px`);
  assert.ok(tr.truthErr.posIn.max <= 0.5, `posErr ${tr.truthErr.posIn.max} > 0.5 in`);
  assert.ok(tr.truthErr.angleDeg.max <= 1.0, `angleErr ${tr.truthErr.angleDeg.max} > 1.0 deg`);
});

await test('M9 composite decode & localisation: target FC label decodes with 0 FP and bounded overlay error', () => {
  const cov = baseRunA.coverage;
  const ov = baseRunA.overlay;
  console.log(
    `        decode: ${cov.decodedCount}/${cov.expectedCount} (${cov.decodedPayloads.join(', ')}), ` +
    `FP=${baseRunA.falsePositives.total}, ` +
    `overlay err mean=${ov.frameErrPx.mean} px (${((ov.errFracLabelHeight.mean || 0) * 100).toFixed(1)}% label H), ` +
    `alignOn=${ov.overlayAlignOnCssPx.mean} CSS px vs alignOff=${ov.overlayAlignOffCssPx.mean} CSS px`
  );
  assert.ok(cov.decodedPayloads.includes(targetCell.payload), `expected ${targetCell.payload} in [${cov.decodedPayloads}]`);
  assert.equal(baseRunA.falsePositives.total, 0, `unexpected FPs: ${JSON.stringify(baseRunA.falsePositives.events)}`);
  assert.ok(ov.samples > 0, 'overlay should record localisation samples');
  assert.ok(ov.errFracLabelHeight.max <= 0.35, `errFracLabelHeight max ${ov.errFracLabelHeight.max}`);
  assert.ok(ov.overlayAlignOnCssPx.mean <= ov.overlayAlignOffCssPx.mean + 1e-6, 'overlayAlign ON should not exceed legacy stretched OFF error');
});

await test('M9 dots-as-negatives: raw uncomposited dotted wall produces 0 FP and 0 decodes', () => {
  const rawRun = replayArTape(parsedTape, {
    layout,
    scene,
    hfovDeg: HFOV,
    priors: firstPriors,
    compose: false,
    flags: 'off',
    seed: 7,
    deviceFactor: 2.5,
  });
  console.log(
    `        raw dots-as-negatives: tracker LOCKED ${rawRun.tracker.lockedFrames}/${rawRun.tracker.totalFrames}, ` +
    `decoded=${rawRun.coverage.decodedCount}, FP=${rawRun.falsePositives.total}`
  );
  assert.equal(rawRun.composited, false);
  assert.equal(rawRun.falsePositives.total, 0, `raw dots produced FP: ${JSON.stringify(rawRun.falsePositives.events)}`);
  assert.equal(rawRun.coverage.decodedCount, 0);
  assert.ok(rawRun.tracker.availability >= 0.95);
});

await test('M9 array mapper scoring: accurate cell attribution, low drift, 0 false conflicts, wrong-start injection', () => {
  const am = baseRunA.arrayMapper;
  console.log(
    `        arrayMapper: placed=${am.placed}, attribution=${am.attribution}, ` +
    `correctCells=${am.correctCells}, conflicts=${am.conflictCells}, driftMean=${am.driftIn.mean} in, ` +
    `timeToZero=${am.timeToZeroSec} s`
  );
  assert.ok(am.placed > 0, 'array mapper should place detections');
  assert.equal(am.attribution, 1, `expected 100% cell attribution, got ${am.attribution} (${JSON.stringify(am.wrongLog)})`);
  assert.equal(am.falseConflicts, 0);
  assert.ok(am.correctCells >= 1);
  assert.ok(am.driftIn.mean !== null && am.driftIn.mean <= 1.0, `driftMean ${am.driftIn.mean} in`);
  assert.equal(am.timeToZeroSec, 0);

  // Verify wrong-start-orientation injection runs cleanly and records startOrientation
  const rotRun = replayArTape(parsedTape, {
    layout,
    scene,
    hfovDeg: HFOV,
    priors: firstPriors,
    flags: 'off',
    seed: 7,
    deviceFactor: 2.5,
    arrayMapperOpts: { startOrientation: 'rot90' },
  });
  assert.equal(rotRun.arrayMapper.startOrientation, 'rot90');
  assert.ok(rotRun.arrayMapper.detections > 0);
});

await test('M9 flags comparison: W-fc and cribMatch+requirePrefix never lower coverage vs flags-off and have 0 FP', () => {
  const wFcRun = replayArTape(parsedTape, {
    layout,
    scene,
    hfovDeg: HFOV,
    priors: firstPriors,
    flags: 'W-fc',
    seed: 7,
    deviceFactor: 2.5,
  });
  const cribRun = replayArTape(parsedTape, {
    layout,
    scene,
    hfovDeg: HFOV,
    priors: firstPriors,
    flags: 'cribMatch,requirePrefix',
    seed: 7,
    deviceFactor: 2.5,
  });

  console.log(
    `        flags: off=${baseRunA.coverage.decodedCount} (FP=${baseRunA.falsePositives.total}), ` +
    `W-fc=${wFcRun.coverage.decodedCount} (FP=${wFcRun.falsePositives.total}), ` +
    `crib+prefix=${cribRun.coverage.decodedCount} (FP=${cribRun.falsePositives.total})`
  );
  assert.ok(wFcRun.coverage.decodedCount >= baseRunA.coverage.decodedCount, 'W-fc must not lower coverage vs flags-off');
  assert.ok(cribRun.coverage.decodedCount >= baseRunA.coverage.decodedCount, 'cribMatch+requirePrefix must not lower coverage vs flags-off');
  assert.equal(wFcRun.falsePositives.total, 0);
  assert.equal(cribRun.falsePositives.total, 0);
  for (const p of baseRunA.coverage.decodedPayloads) {
    assert.ok(wFcRun.coverage.decodedPayloads.includes(p), `W-fc lost payload ${p}`);
    assert.ok(cribRun.coverage.decodedPayloads.includes(p), `cribMatch+requirePrefix lost payload ${p}`);
  }
});

await test('M9 false-positive localisation guard: valid payload decoded far from its label quad counts as no-label-under-roi FP', () => {
  const H0 = truthPoses[0].H;
  const proj = projectSceneLabels(scene, H0, W, H);
  assert.equal(proj.length, scene.cells.length);
  const bogusDet = {
    payload: targetCell.payload,
    roiX: 10,
    roiY: 10,
    roiW: 40,
    roiH: 40,
    roiCenterX: 30,
    roiCenterY: 30,
  };
  const ev = evaluateDetectionHit(bogusDet, scene, H0, {
    composited: true,
    projectedLabels: proj,
    width: W,
    height: H,
  });
  assert.equal(ev.ok, false);
  assert.equal(ev.reason, 'no-label-under-roi');
});

console.log(`\nAll ${passed} M9 offline AR replay & scoring tests passed.`);
