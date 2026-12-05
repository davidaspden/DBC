#!/usr/bin/env node
/**
 * M9 — Offline AR Tape Replay & Scoring Runner (`tools/ar-replay.mjs`).
 *
 * Deterministically replays a raw dotted-wall `.dbct` v1 tape through:
 *   M4 `createWallTracker` -> M5 `createPhotometryEstimator` -> M6 `createCompositor`
 *   -> real Code 128 worker (`processFrameMulti`) -> `src/ar/score.js` (`createArScorer`).
 *
 * Uses `mulberry32` seeded PRNG (never `Math.random`), emitting a `simgate`-compatible
 * `dbc-ar-replay-v1` JSON report.
 *
 * CLI usage:
 *   node tools/ar-replay.mjs <tape.dbct> [--layout file.json] [--flags=off|W-fc|a,b]
 *        [--seed=1] [--hfov=60] [--raw] [--fc] [--start-orientation=upright]
 *        [--deterministic] [--json out.json]
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseTapeBytes, describeTapeCamera } from './replay.mjs';
import { resolveFlagSet } from './gate/scenarios.mjs';
import { getDeviceFactorA53 } from './gate/device-factor.mjs';
import { createArLayout, deserializeArLayout } from '../src/ar/layout.js';
import {
  createWallTracker,
  TRACK_LOCKED,
  TRACK_COASTING,
} from '../src/ar/tracker.js';
import { createPhotometryEstimator } from '../src/ar/photometry.js';
import { createCompositor } from '../src/ar/compose.js';
import { computeGyroRotDelta } from '../src/ar/app-logic.js';
import { resolveTapeGyroMap } from '../src/util/rotation-rate-map.js';
import {
  createArScorer,
  stripVolatileArMetrics,
  AR_REPLAY_SCHEMA,
} from '../src/ar/score.js';
import { createScene } from '../src/sim/scene.js';
import { mulberry32 } from '../src/sim/prng.js';
import {
  createPipelineState,
  createPipelineResult,
  processFrameMulti,
  extractMultiDetections,
} from '../src/worker/scanner.worker.js';
import { FLAG_VERTICAL_MODE } from '../src/worker/flagbits.js';

export { parseTapeBytes, stripVolatileArMetrics, AR_REPLAY_SCHEMA };

const FALLBACK_PHOTOMETRY = Object.freeze({
  valid: true,
  whitePoint: 200,
  blackPoint: 30,
  shadingGx: 0,
  shadingGy: 0,
  noiseSigma: 3,
  psfSigmaPx: 1.0,
});

function resolveLayoutFromInputs(parsedTape, opts) {
  if (opts.layout && typeof opts.layout === 'object') {
    return opts.layout.dots && opts.layout.config
      ? opts.layout
      : deserializeArLayout(opts.layout);
  }
  const hm = (parsedTape.header && parsedTape.header.meta) || {};
  if (hm.layout && typeof hm.layout === 'object') {
    return deserializeArLayout(hm.layout);
  }
  return createArLayout({ tier: 'B' });
}

function buildSceneForLayout(layout, opts) {
  if (opts.scene && typeof opts.scene === 'object') return opts.scene;
  const cfg = layout.config || {};
  const pitchXIn = cfg.pitchX || 16;
  const pitchYIn = cfg.pitchY || 14;
  return createScene({
    fcMode: opts.fcMode !== undefined ? Boolean(opts.fcMode) : true,
    cols: cfg.cols || 4,
    rows: cfg.rows || 4,
    pitchXIn,
    pitchYIn,
    toteOrientation: pitchXIn > pitchYIn ? '16Wx14H' : '14Wx16H',
    seed: opts.seed ?? 1,
    ...(opts.sceneOverrides || {}),
  });
}

function resolveFlagsInput(opts) {
  if (typeof opts.workerMask === 'number') {
    return {
      id: opts.flagSetId || `mask:${opts.workerMask | 0}`,
      worker: Array.isArray(opts.workerFlags) ? [...opts.workerFlags] : [],
      page: Array.isArray(opts.pageFlags) ? [...opts.pageFlags] : [],
      workerMask: opts.workerMask | 0,
    };
  }
  const spec = opts.flags !== undefined ? opts.flags : 'off';
  if (spec === '' || spec === null || spec === false) {
    return resolveFlagSet('off');
  }
  return resolveFlagSet(spec);
}

/**
 * Deterministically replays a parsed `.dbct` AR tape through M4 tracker, M5 photometry,
 * M6 compositor, real Code 128 worker, and `src/ar/score.js`.
 *
 * @param {{ header: object, frames: Array<{ meta: object, luma: Uint8Array }> }} parsedTape
 * @param {{
 *   layout?: object,
 *   scene?: object,
 *   sceneOverrides?: object,
 *   fcMode?: boolean,
 *   compose?: boolean,
 *   flags?: string | object,
 *   workerMask?: number,
 *   seed?: number,
 *   hfovDeg?: number,
 *   priors?: [number, number, number?, number?, number?],
 *   useGyroPrior?: boolean,
 *   trackerOpts?: object,
 *   photometryOpts?: object,
 *   compositorOpts?: object,
 *   viewport?: { cssW: number, cssH: number, fit?: 'cover' | 'contain' },
 *   arrayMapper?: boolean,
 *   arrayMapperOpts?: object,
 *   truthPoses?: Array<object>,
 *   deviceFactor?: number,
 *   deterministic?: boolean,
 * }} [opts]
 */
export function replayArTape(parsedTape, opts = {}) {
  if (!parsedTape || !Array.isArray(parsedTape.frames)) {
    throw new TypeError('replayArTape requires a parsed tape `{ header, frames }`');
  }

  const seed = (opts.seed ?? 1) | 0;
  const rng = mulberry32((Math.imul(seed, 0x9e3779b1) ^ 0x41525250) >>> 0);
  const compose = opts.compose !== false;
  const layout = resolveLayoutFromInputs(parsedTape, opts);
  const scene = buildSceneForLayout(layout, opts);
  const flagInfo = resolveFlagsInput(opts);
  const workerMask = flagInfo.workerMask | 0;
  const isLadder = (scene.label?.orientation || 'ladder') === 'ladder';
  const verticalMode = isLadder && (workerMask & FLAG_VERTICAL_MODE) !== 0;

  const frames = parsedTape.frames;
  const firstMeta = frames.length ? frames[0].meta : {};
  const width = (firstMeta.width | 0) || 1280;
  const height = (firstMeta.height | 0) || 720;
  const hm = (parsedTape.header && parsedTape.header.meta) || {};
  const hfovDeg = opts.hfovDeg ?? hm.hfovDeg ?? 60;

  const tracker = createWallTracker({
    layout,
    width,
    height,
    hfovDeg,
    enabled: true,
    ...(opts.trackerOpts || {}),
  });

  const priors = opts.priors || hm.priors || null;
  if (Array.isArray(priors) && priors.length >= 2) {
    tracker.setPriors(priors[0], priors[1], priors[2], priors[3], priors[4]);
  }

  const photometry = createPhotometryEstimator({
    width,
    height,
    enabled: true,
    ...(opts.photometryOpts || {}),
  });

  const compositor = createCompositor({
    width,
    height,
    scene,
    enabled: compose,
    ...(opts.compositorOpts || {}),
  });

  const scorer = createArScorer({
    scene,
    width,
    height,
    hfovDeg,
    composited: compose,
    expectedPayloads: opts.expectedPayloads,
    viewport: opts.viewport,
  });

  let workerState = createPipelineState(width, height);
  const workerResult = createPipelineResult();
  const workLuma = new Uint8Array(width * height);
  const rotDeltaScratch = new Float64Array(9);

  let lastValidPh = { ...FALLBACK_PHOTOMETRY };
  const gyroMap = resolveTapeGyroMap({
    header: parsedTape.header || {},
    samples: frames.map((f) => ({ tMs: f.meta && f.meta.tFrameMs, sensor: f.meta && f.meta.sensorSample })),
  });
  const gyroMapId = opts.gyroMap != null ? opts.gyroMap : gyroMap.mapId;
  let prevTMs = null;

  for (let i = 0; i < frames.length; i++) {
    const fr = frames[i];
    const fw = (fr.meta.width | 0) || width;
    const fh = (fr.meta.height | 0) || height;
    const tMs = Number.isFinite(fr.meta.tFrameMs) ? fr.meta.tFrameMs : i * (1000 / 30);

    // Optional gyro rotation increment for M4 tracker
    let rotDelta = null;
    if (opts.useGyroPrior && prevTMs !== null && fr.meta.sensorSample) {
      const dtSec = (tMs - prevTMs) / 1000;
      const rr = fr.meta.sensorSample.rotRate || fr.meta.sensorSample.gyro || null;
      if (rr) rotDelta = computeGyroRotDelta(rr, dtSec, rotDeltaScratch, gyroMapId);
    }
    prevTMs = tMs;

    // 1. M4 wall tracker on raw uncomposited luma
    const trStatus = tracker.update(fr.luma, rotDelta);

    // 2. M5 wall photometry on raw luma + M2 dots
    const phRes = photometry.estimate(fr.luma, tracker.detector.result);
    if (phRes.valid) {
      lastValidPh = {
        valid: true,
        whitePoint: phRes.whitePoint,
        blackPoint: phRes.blackPoint,
        shadingGx: phRes.shadingGx,
        shadingGy: phRes.shadingGy,
        noiseSigma: phRes.noiseSigma,
        psfSigmaPx: phRes.psfSigmaPx,
      };
    }

    // 3. M6 compositor (deterministic per-frame seed from mulberry32)
    const frameSeed = ((rng() * 0x7fffffff) | 0) || 1;
    let labelsDrawn = 0;
    const canCompose = compose && (trStatus.state === TRACK_LOCKED || trStatus.state === TRACK_COASTING);
    if (canCompose) {
      labelsDrawn = compositor.compose(fr.luma, trStatus.H, lastValidPh, workLuma, frameSeed);
    } else {
      workLuma.set(fr.luma);
    }

    // 4. Real Code 128 worker
    if (workerState.width !== fw || workerState.height !== fh) {
      workerState = createPipelineState(fw, fh);
    }
    workerState.flags = workerMask;
    workerState.scanline.mode = verticalMode ? 1 : 0;

    const tw0 = performance.now();
    processFrameMulti(workLuma, fw, fh, workerState, workerResult, false);
    const workerMs = performance.now() - tw0;
    const dets = extractMultiDetections(workerState);

    // 5. Score frame
    scorer.recordFrame({
      frameIndex: i,
      frameId: fr.meta.frameId ?? i,
      tFrameMs: tMs,
      width: fw,
      height: fh,
      tracker: trStatus,
      photometry: lastValidPh,
      composited: compose,
      labelsDrawn,
      detections: dets,
      workerMs: opts.deterministic ? null : workerMs,
      sensorSample: fr.meta.sensorSample || null,
      camera: fr.meta.camera || null,
      truthPose: Array.isArray(opts.truthPoses) ? opts.truthPoses[i] : null,
    });
  }

  const deviceFactor = opts.deterministic
    ? 1
    : (Number.isFinite(opts.deviceFactor) && opts.deviceFactor > 0
        ? opts.deviceFactor
        : getDeviceFactorA53());

  const cameraSummary = describeTapeCamera(parsedTape);
  const summary = scorer.finalize({
    deviceFactor,
    cameraSummary,
    runArrayMapper: opts.arrayMapper !== false,
    arrayMapperOpts: opts.arrayMapperOpts || {},
    flags: {
      id: flagInfo.id,
      worker: flagInfo.worker,
      page: flagInfo.page,
      workerMask,
      verticalMode,
    },
  });

  summary.seed = seed;
  summary.layoutId = layout.layoutId;
  summary.hfovDeg = hfovDeg;

  return summary;
}

function parseCliArgs(argv) {
  const out = {
    tapePath: null,
    layoutPath: null,
    flags: 'off',
    seed: 1,
    hfovDeg: undefined,
    compose: true,
    fcMode: true,
    startOrientation: 'upright',
    deterministic: false,
    jsonOut: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--layout' && i + 1 < argv.length) {
      out.layoutPath = argv[++i];
    } else if (arg.startsWith('--layout=')) {
      out.layoutPath = arg.slice('--layout='.length);
    } else if (arg === '--flags' && i + 1 < argv.length) {
      out.flags = argv[++i];
    } else if (arg.startsWith('--flags=')) {
      out.flags = arg.slice('--flags='.length);
    } else if (arg === '--seed' && i + 1 < argv.length) {
      out.seed = Number(argv[++i]) | 0;
    } else if (arg.startsWith('--seed=')) {
      out.seed = Number(arg.slice('--seed='.length)) | 0;
    } else if (arg === '--hfov' && i + 1 < argv.length) {
      out.hfovDeg = Number(argv[++i]);
    } else if (arg.startsWith('--hfov=')) {
      out.hfovDeg = Number(arg.slice('--hfov='.length));
    } else if (arg === '--start-orientation' && i + 1 < argv.length) {
      out.startOrientation = argv[++i];
    } else if (arg.startsWith('--start-orientation=')) {
      out.startOrientation = arg.slice('--start-orientation='.length);
    } else if (arg === '--json' && i + 1 < argv.length) {
      out.jsonOut = argv[++i];
    } else if (arg.startsWith('--json=')) {
      out.jsonOut = arg.slice('--json='.length);
    } else if (arg === '--raw' || arg === '--no-compose') {
      out.compose = false;
    } else if (arg === '--legacy-label') {
      out.fcMode = false;
    } else if (arg === '--fc') {
      out.fcMode = true;
    } else if (arg === '--deterministic') {
      out.deterministic = true;
    } else if (!arg.startsWith('--') && !out.tapePath) {
      out.tapePath = arg;
    }
  }
  return out;
}

function loadLayoutFile(layoutPath, tapePath) {
  let target = layoutPath;
  if (!target && tapePath) {
    const sidecarPath = tapePath.replace(/\.dbct$/i, '.layout.json');
    if (sidecarPath !== tapePath && existsSync(sidecarPath)) {
      target = sidecarPath;
    }
  }
  if (!target) return null;
  const raw = JSON.parse(readFileSync(target, 'utf8'));
  const payload = raw && raw.layout && typeof raw.layout === 'object' ? raw.layout : raw;
  return deserializeArLayout(payload);
}

// CLI entrypoint
const isDirectCli = typeof process !== 'undefined'
  && process.argv[1]
  && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectCli) {
  const cli = parseCliArgs(process.argv.slice(2));
  if (!cli.tapePath) {
    console.error(
      'Usage: node tools/ar-replay.mjs <tape.dbct> [--layout file.json] [--flags=off|W-fc|a,b] ' +
      '[--seed=1] [--hfov=60] [--raw] [--start-orientation=upright] [--deterministic] [--json out.json]'
    );
    process.exit(1);
  }
  const tapeBytes = readFileSync(cli.tapePath);
  const parsed = parseTapeBytes(tapeBytes);
  const layout = loadLayoutFile(cli.layoutPath, cli.tapePath);
  const result = replayArTape(parsed, {
    layout: layout || undefined,
    flags: cli.flags,
    seed: cli.seed,
    hfovDeg: cli.hfovDeg,
    compose: cli.compose,
    fcMode: cli.fcMode,
    deterministic: cli.deterministic,
    arrayMapperOpts: { startOrientation: cli.startOrientation },
  });

  if (cli.jsonOut) {
    writeFileSync(cli.jsonOut, JSON.stringify(result, null, 2) + '\n', 'utf8');
  } else {
    console.log(JSON.stringify(result, null, 2));
  }
}
