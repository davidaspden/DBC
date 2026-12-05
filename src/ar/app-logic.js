/**
 * M7a / M7b — Pure Logic Helpers for `ar.html` / `src/ar/app.js` (`src/ar/app-logic.js`).
 *
 * Factored out of browser DOM code so all flag gating, layout-editor parsing,
 * sliding-window FPS measurement, crop alignment, tape-size estimation, and the
 * live AR tracker -> photometry -> compositor pipeline are thoroughly unit-tested
 * in Node.js with zero dependencies.
 */

import { resolveSimFlags } from '../sim/simflags.js';
import { resolveFlags, flagsToWorkerMask, WORKER_FLAG_BITS } from '../flags.js';
import { createArLayout } from './layout.js';
import { createScene } from '../sim/scene.js';
import {
  createWallTracker,
  rotDeltaFromGyro,
  TRACK_DISABLED,
  TRACK_LOST,
  TRACK_COASTING,
  TRACK_LOCKED,
  TRACK_STATE_NAMES,
} from './tracker.js';
import { createPhotometryEstimator } from './photometry.js';
import { createCompositor } from './compose.js';
import { mapRotationRate, parseGyroMapId, GYRO_MAP_W3C } from '../util/rotation-rate-map.js';

export const AR_DISABLED_MESSAGE = 'AR wall mode is disabled';

const DEG_TO_RAD = Math.PI / 180;

const FALLBACK_PHOTOMETRY = Object.freeze({
  valid: true,
  whitePoint: 200,
  blackPoint: 30,
  shadingGx: 0,
  shadingGy: 0,
  noiseSigma: 3,
  psfSigmaPx: 1.0,
  psfSigmaMin: 1.0,
  psfSigmaMax: 1.0,
});

/**
 * Evaluates whether `ar.html` is enabled via the `arWall` sim flag.
 *
 * @param {{ search?: string, stored?: Record<string, boolean> | null }} [opts]
 */
export function evaluateArPageAccess(opts = {}) {
  const flags = resolveSimFlags(opts);
  const enabled = Boolean(flags.arWall);
  return {
    enabled,
    flags,
    message: enabled ? 'AR wall mode active (Wave 1 raw capture)' : AR_DISABLED_MESSAGE,
  };
}

/**
 * Parses a comma- or whitespace-separated list of measured coordinates in inches.
 * Empty input yields `{ values: null, invalidTokens: [] }`.
 */
export function parseNumberList(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    return { values: null, invalidTokens: [] };
  }
  const tokens = text.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
  const values = [];
  const invalidTokens = [];
  for (let i = 0; i < tokens.length; i++) {
    const num = Number(tokens[i]);
    if (Number.isFinite(num)) {
      values.push(num);
    } else {
      invalidTokens.push(tokens[i]);
    }
  }
  return {
    values: values.length > 0 ? values : null,
    invalidTokens,
  };
}

/**
 * Parses optional per-dot overrides JSON text (`[{ "id": "...", "x": ..., "y": ... }]`).
 */
export function parseDotOverridesJson(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    return { dots: [], error: null };
  }
  try {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) {
      return { dots: [], error: 'Per-dot overrides must be a JSON array of { id, x, y } objects.' };
    }
    const clean = [];
    for (let i = 0; i < parsed.length; i++) {
      const item = parsed[i];
      if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id.trim()) {
        return { dots: [], error: `Override at index ${i} must have a non-empty string "id".` };
      }
      const entry = { id: item.id.trim() };
      if (item.x !== undefined && item.x !== null && item.x !== '') {
        const x = Number(item.x);
        if (!Number.isFinite(x)) return { dots: [], error: `Override "${entry.id}" has invalid x.` };
        entry.x = x;
      }
      if (item.y !== undefined && item.y !== null && item.y !== '') {
        const y = Number(item.y);
        if (!Number.isFinite(y)) return { dots: [], error: `Override "${entry.id}" has invalid y.` };
        entry.y = y;
      }
      clean.push(entry);
    }
    return { dots: clean, error: null };
  } catch (err) {
    return { dots: [], error: `Invalid JSON: ${err && err.message ? err.message : String(err)}` };
  }
}

/**
 * Converts layout-editor form strings into a validated M0 layout plus any parse errors.
 */
export function buildLayoutFromEditorInput(fields = {}) {
  const parseErrors = [];

  const cols = Number.parseInt(String(fields.cols ?? 4), 10);
  const rows = Number.parseInt(String(fields.rows ?? 4), 10);
  const pitchX = Number(fields.pitchX ?? 16);
  const pitchY = Number(fields.pitchY ?? 14);
  const dotDiameterIn = Number(fields.dotDiameterIn ?? 1.0);
  const tier = String(fields.tier || 'A').trim().toUpperCase() === 'B' ? 'B' : 'A';
  const polarity = String(fields.polarity || 'dark-on-light').trim() === 'light-on-dark'
    ? 'light-on-dark'
    : 'dark-on-light';

  if (!Number.isInteger(cols) || cols < 1 || cols > 20) parseErrors.push('cols must be an integer between 1 and 20.');
  if (!Number.isInteger(rows) || rows < 1 || rows > 20) parseErrors.push('rows must be an integer between 1 and 20.');
  if (!Number.isFinite(pitchX) || pitchX <= 0) parseErrors.push('pitchX must be a positive number.');
  if (!Number.isFinite(pitchY) || pitchY <= 0) parseErrors.push('pitchY must be a positive number.');
  if (!Number.isFinite(dotDiameterIn) || dotDiameterIn <= 0) parseErrors.push('dotDiameterIn must be a positive number.');

  let spacingIn = null;
  if (fields.spacingIn !== undefined && fields.spacingIn !== null && String(fields.spacingIn).trim() !== '') {
    const s = Number(fields.spacingIn);
    if (!Number.isFinite(s) || s <= 0) {
      parseErrors.push('Tier B spacing (s) must be blank or a positive number.');
    } else {
      spacingIn = s;
    }
  }

  const parsedXs = parseNumberList(fields.measuredXsText || '');
  if (parsedXs.invalidTokens.length > 0) {
    parseErrors.push(`Invalid measured X values: ${parsedXs.invalidTokens.join(', ')}`);
  }
  const parsedYs = parseNumberList(fields.measuredYsText || '');
  if (parsedYs.invalidTokens.length > 0) {
    parseErrors.push(`Invalid measured Y values: ${parsedYs.invalidTokens.join(', ')}`);
  }

  const parsedDots = parseDotOverridesJson(fields.dotOverridesText || '');
  if (parsedDots.error) {
    parseErrors.push(parsedDots.error);
  }

  if (parseErrors.length > 0) {
    return { ok: false, layout: null, parseErrors };
  }

  const layout = createArLayout({
    cols,
    rows,
    pitchX,
    pitchY,
    tier,
    dotDiameterIn,
    polarity,
    spacingIn,
    measured: {
      xs: parsedXs.values,
      ys: parsedYs.values,
      dots: parsedDots.dots,
    },
  });

  return { ok: true, layout, parseErrors: [] };
}

/**
 * Sliding-window measured FPS estimator (pure, monotonic timestamp input in ms).
 */
export function createFpsMeter(windowMs = 1000) {
  const stamps = [];
  const win = Math.max(100, windowMs);

  function push(nowMs) {
    if (!Number.isFinite(nowMs)) return getFps();
    stamps.push(nowMs);
    const cutoff = nowMs - win;
    while (stamps.length > 1 && stamps[0] < cutoff) {
      stamps.shift();
    }
    return getFps();
  }

  function getFps() {
    if (stamps.length < 2) return 0;
    const spanMs = stamps[stamps.length - 1] - stamps[0];
    if (spanMs <= 0) return 0;
    return ((stamps.length - 1) * 1000) / spanMs;
  }

  function reset() {
    stamps.length = 0;
  }

  return { push, getFps, reset };
}

/**
 * Computes an even-aligned centre crop rectangle `{ x, y, width, height }`
 * compatible with WebCodecs YUV420 `VideoFrame.copyTo({ rect })`.
 */
export function computeCentreBandCrop(frameW, frameH, fraction = 0.6) {
  const fw = Math.max(2, (frameW | 0) & ~1);
  const fh = Math.max(2, (frameH | 0) & ~1);
  const f = Math.min(1, Math.max(0.25, Number(fraction) || 0.6));
  const w = Math.max(2, (Math.round(fw * f) & ~1));
  const h = Math.max(2, (Math.round(fh * f) & ~1));
  const x = ((fw - w) >> 1) & ~1;
  const y = ((fh - h) >> 1) & ~1;
  return { x, y, width: w, height: h };
}

/**
 * Estimates raw and gzipped `.dbct` tape size for user guidance on mobile browsers.
 */
export function estimateRecordingBudget({
  width = 1920,
  height = 1080,
  fps = 30,
  everyNth = 1,
  durationSec = 60,
}) {
  const effFps = Math.max(1, fps) / Math.max(1, everyNth | 0);
  const frames = Math.round(effFps * Math.max(1, durationSec));
  const rawFrameBytes = (width | 0) * (height | 0);
  const rawTotalMb = (frames * rawFrameBytes) / (1024 * 1024);
  // Matte blank walls compress heavily in low noise (~10-15%) and moderately at high ISO (~30-40%)
  const estLowMb = rawTotalMb * 0.12;
  const estHighMb = rawTotalMb * 0.35;
  const recommendDownscale = estHighMb > 350;
  return {
    frames,
    rawTotalMb: Math.round(rawTotalMb * 10) / 10,
    estLowMb: Math.round(estLowMb * 10) / 10,
    estHighMb: Math.round(estHighMb * 10) / 10,
    recommendDownscale,
  };
}

/**
 * Computes scale and offset to fit a wall `(wallW x wallH in)` inside a schematic preview canvas.
 */
export function computePreviewWallTransform(wallW, wallH, canvasW, canvasH, pad = 18) {
  const availW = Math.max(1, canvasW - 2 * pad);
  const availH = Math.max(1, canvasH - 2 * pad);
  const scale = Math.min(availW / Math.max(1e-3, wallW), availH / Math.max(1e-3, wallH));
  const drawW = wallW * scale;
  const drawH = wallH * scale;
  const offsetX = pad + (availW - drawW) * 0.5;
  const offsetY = pad + (availH - drawH) * 0.5;
  return { scale, offsetX, offsetY, drawW, drawH };
}

// ============================================================================
// M7b — Live AR Pipeline, Flag Resolution, Priors & Telemetry Pure Helpers
// ============================================================================

/**
 * Resolves both sim/AR flags (`?sim=...`) and product flags (`?flags=...`) for `ar.html`.
 *
 * @param {{
 *   search?: string,
 *   storedSim?: Record<string, boolean> | null,
 *   storedFlags?: Record<string, boolean> | null,
 * }} [opts]
 */
export function resolveArLiveConfig(opts = {}) {
  const access = evaluateArPageAccess({
    search: opts.search,
    stored: opts.storedSim ?? null,
  });
  const productFlags = resolveFlags({
    search: opts.search,
    stored: opts.storedFlags ?? null,
  });
  const workerMask = flagsToWorkerMask(productFlags);
  return {
    enabled: access.enabled,
    message: access.enabled ? 'AR wall mode active (live)' : AR_DISABLED_MESSAGE,
    simFlags: access.flags,
    productFlags,
    workerMask,
    verticalModeFlag: (workerMask & WORKER_FLAG_BITS.verticalMode) !== 0,
    defaultCompose: Boolean(access.flags.arCompose),
    defaultShowDots: Boolean(access.flags.arShowDots),
    defaultGyroPrior: Boolean(access.flags.arGyroPrior),
    defaultRecordRaw: Boolean(access.flags.arRecordRaw),
  };
}

/**
 * Builds the canonical shared `createScene` instance matching an M0 AR wall layout.
 */
export function buildSceneFromLayout(layout, opts = {}) {
  const cfg = (layout && layout.config) || {};
  const cols = (cfg.cols | 0) || 4;
  const rows = (cfg.rows | 0) || 4;
  const pitchXIn = Number(cfg.pitchX) > 0 ? Number(cfg.pitchX) : 16;
  const pitchYIn = Number(cfg.pitchY) > 0 ? Number(cfg.pitchY) : 14;
  return createScene({
    fcMode: opts.fcMode !== undefined ? Boolean(opts.fcMode) : true,
    cols,
    rows,
    pitchXIn,
    pitchYIn,
    toteOrientation: pitchXIn > pitchYIn ? '16Wx14H' : '14Wx16H',
    seed: (opts.seed ?? 1) | 0,
    ...(opts.sceneOverrides || {}),
  });
}

/**
 * Computes wall-space `(centerX, centerY)` prior in inches for a 0-based tote cell `(row, col)`
 * to feed into `tracker.setPriors(...)`.
 */
export function computeCellSeedPrior(layout, row, col, opts = {}) {
  const cfg = (layout && layout.config) || {};
  const cols = Math.max(1, (cfg.cols | 0) || 4);
  const rows = Math.max(1, (cfg.rows | 0) || 4);
  const pitchX = Number(cfg.pitchX) > 0 ? Number(cfg.pitchX) : 16;
  const pitchY = Number(cfg.pitchY) > 0 ? Number(cfg.pitchY) : 14;
  const r = Math.min(rows - 1, Math.max(0, row | 0));
  const c = Math.min(cols - 1, Math.max(0, col | 0));
  const centerX = (c + 0.5) * pitchX;
  const centerY = (r + 0.5) * pitchY;
  const centerTolIn = Number.isFinite(opts.centerTolIn)
    ? opts.centerTolIn
    : Math.min(10, Math.min(pitchX, pitchY) * 0.6);
  const axisAngleDeg = Number.isFinite(opts.axisAngleDeg) ? opts.axisAngleDeg : 0;
  const axisTolDeg = Number.isFinite(opts.axisTolDeg) ? opts.axisTolDeg : 25;
  return {
    row: r,
    col: c,
    index: r * cols + c,
    cellId: `R${r + 1}C${c + 1}`,
    centerX,
    centerY,
    centerTolIn,
    axisAngleDeg,
    axisTolDeg,
  };
}

/**
 * Maps a tracker wall aim point (`pose.aimX, pose.aimY` in top-left-origin wall inches)
 * to the 0-based tote cell `{ row, col, index, inBounds }`. Pass `out` for zero allocations.
 */
export function computeTruthCellFromPose(layout, pose, out = null) {
  if (!layout || !pose || !Number.isFinite(pose.aimX) || !Number.isFinite(pose.aimY)) {
    return null;
  }
  const cfg = layout.config || {};
  const cols = Math.max(1, (cfg.cols | 0) || 4);
  const rows = Math.max(1, (cfg.rows | 0) || 4);
  const pitchX = Number(cfg.pitchX) > 0 ? Number(cfg.pitchX) : 16;
  const pitchY = Number(cfg.pitchY) > 0 ? Number(cfg.pitchY) : 14;

  const rawCol = Math.floor(pose.aimX / pitchX);
  const rawRow = Math.floor(pose.aimY / pitchY);
  const inBounds = rawCol >= 0 && rawCol < cols && rawRow >= 0 && rawRow < rows;
  const col = Math.min(cols - 1, Math.max(0, rawCol));
  const row = Math.min(rows - 1, Math.max(0, rawRow));
  const index = row * cols + col;

  if (out) {
    out.row = row;
    out.col = col;
    out.index = index;
    out.inBounds = inBounds;
    return out;
  }
  return { row, col, index, inBounds };
}

/**
 * Converts a gyro rotation rate sample (`{ x, y, z }` in rad/s OR DeviceMotion
 * `{ alpha, beta, gamma }` in deg/s) and frame `dtSec` into a 3x3 rotation delta
 * matrix using `rotDeltaFromGyro`. Writes into `out9` with zero allocations.
 * Optional `mapId` remaps DeviceMotion alpha/beta/gamma (W3C default; `cyclic` for A53).
 * `{ x, y, z }` in rad/s is already device-frame and is not remapped.
 */
export function computeGyroRotDelta(rotRate, dtSec, out9, mapId) {
  if (!rotRate || !(dtSec > 0 && dtSec < 0.25) || !out9) return null;
  if (Number.isFinite(rotRate.x) && Number.isFinite(rotRate.y) && Number.isFinite(rotRate.z)) {
    return rotDeltaFromGyro(rotRate.x, rotRate.y, rotRate.z, dtSec, out9);
  }
  if (Number.isFinite(rotRate.alpha) && Number.isFinite(rotRate.beta) && Number.isFinite(rotRate.gamma)) {
    const id = parseGyroMapId(mapId != null ? mapId : rotRate.gyroMap) ?? GYRO_MAP_W3C;
    const [wxDps, wyDps, wzDps] = mapRotationRate(rotRate.alpha, rotRate.beta, rotRate.gamma, id);
    // DeviceMotionEvent.rotationRate is in deg/s; convert to rad/s in camera frame
    const wx = wxDps * DEG_TO_RAD;
    const wy = -wyDps * DEG_TO_RAD;
    const wz = -wzDps * DEG_TO_RAD;
    return rotDeltaFromGyro(wx, wy, wz, dtSec, out9);
  }
  return null;
}

/**
 * Formats separate AR (tracker+photometry+compositor) and Worker decoder telemetry strings
 * for the `ar.html` HUD so AR overhead is never conflated with product worker decode time.
 */
export function formatArTelemetry({
  trackerState = TRACK_LOST,
  dots = 0,
  inliers = 0,
  rmsPx = 0,
  trackMs = 0,
  photoMs = 0,
  composeMs = 0,
  arTotalMs = 0,
  workerMs = 0,
  workerRoiMs = 0,
  workerDecodeMs = 0,
  workerDetCount = 0,
  lastPayload = '',
} = {}) {
  const stateName = typeof trackerState === 'number'
    ? (TRACK_STATE_NAMES[trackerState] || 'UNKNOWN')
    : String(trackerState || 'UNKNOWN');
  const rmsText = trackerState === TRACK_LOCKED && Number.isFinite(rmsPx)
    ? `${rmsPx.toFixed(2)} px`
    : '—';
  return {
    stateName,
    dotsText: `${dots | 0} dots / ${inliers | 0} inl`,
    rmsText,
    arTimingText: `${arTotalMs.toFixed(1)} ms (trk ${trackMs.toFixed(1)} + ph ${photoMs.toFixed(1)} + cmp ${composeMs.toFixed(1)})`,
    workerTimingText: `${workerMs.toFixed(1)} ms (roi ${workerRoiMs.toFixed(1)} + dec ${workerDecodeMs.toFixed(1)}) | ${workerDetCount | 0} det` +
      (lastPayload ? ` [${lastPayload}]` : ''),
  };
}

/**
 * Creates a reusable, zero-allocation-per-frame live AR pipeline:
 *   raw luma -> M4 `createWallTracker` -> M5 `createPhotometryEstimator`
 *            -> M6 `createCompositor` (into pre-allocated `workLuma`).
 *
 * Used directly by `src/ar/app.js` and exercised in Node unit tests.
 */
export function createLiveArPipeline(cfg) {
  const layout = cfg.layout;
  const scene = cfg.scene || buildSceneFromLayout(layout, { fcMode: cfg.fcMode, seed: cfg.seed });
  const width = cfg.width | 0;
  const height = cfg.height | 0;
  const hfovDeg = cfg.hfovDeg || 60;

  const tracker = createWallTracker({
    layout,
    width,
    height,
    hfovDeg,
    enabled: cfg.enabled !== false,
    ...(cfg.trackerOpts || {}),
  });

  const photometry = createPhotometryEstimator({
    width,
    height,
    enabled: cfg.enabled !== false,
    ...(cfg.photometryOpts || {}),
  });

  // Always create compositor enabled=true so live Composite ON/OFF toggle works without reallocating
  const compositor = createCompositor({
    width,
    height,
    scene,
    enabled: true,
    ...(cfg.compositorOpts || {}),
  });

  // Reusable photometry struct (zero per-frame alloc)
  const lastValidPh = {
    valid: FALLBACK_PHOTOMETRY.valid,
    whitePoint: FALLBACK_PHOTOMETRY.whitePoint,
    blackPoint: FALLBACK_PHOTOMETRY.blackPoint,
    shadingGx: FALLBACK_PHOTOMETRY.shadingGx,
    shadingGy: FALLBACK_PHOTOMETRY.shadingGy,
    noiseSigma: FALLBACK_PHOTOMETRY.noiseSigma,
    psfSigmaPx: FALLBACK_PHOTOMETRY.psfSigmaPx,
    psfSigmaMin: FALLBACK_PHOTOMETRY.psfSigmaMin,
    psfSigmaMax: FALLBACK_PHOTOMETRY.psfSigmaMax,
  };

  const truthCellScratch = { row: 0, col: 0, index: 0, inBounds: false };
  const rotDeltaScratch = new Float64Array(9);

  // Reusable per-frame step result (zero per-frame alloc)
  const stepResult = {
    tracker: tracker.status,
    photometry: lastValidPh,
    truthCell: null,
    composited: false,
    labelsDrawn: 0,
    trackMs: 0,
    photoMs: 0,
    composeMs: 0,
    arTotalMs: 0,
  };

  let frameCounter = 0;

  /**
   * Executes one frame of the live AR pipeline on `rawLuma` and writes the output
   * (composited when `composeEnabled && LOCKED/COASTING`, else raw copy) into `workLuma`.
   *
   * @param {Uint8Array} rawLuma Raw camera Y-plane (NEVER modified in-place)
   * @param {Uint8Array | null} workLuma Pre-allocated destination buffer for worker dispatch (optional)
   * @param {{
   *   composeEnabled?: boolean,
   *   gyroPriorEnabled?: boolean,
   *   rotRate?: object | null,
   *   gyroMap?: number | string,
   *   dtSec?: number,
   *   rotDelta?: Float64Array | null,
   *   frameSeed?: number,
   * }} [opts]
   */
  function step(rawLuma, workLuma, opts = null) {
    frameCounter++;
    const composeEnabled = Boolean(opts && opts.composeEnabled);
    let rotDelta = (opts && opts.rotDelta) || null;
    if (!rotDelta && opts && opts.gyroPriorEnabled && opts.rotRate) {
      rotDelta = computeGyroRotDelta(opts.rotRate, opts.dtSec || 0, rotDeltaScratch, opts.gyroMap);
    }

    // 1. Track on RAW camera luma frame first (M4)
    const t0 = performance.now();
    const trStatus = tracker.update(rawLuma, rotDelta);
    const t1 = performance.now();

    // 2. Estimate wall photometry on RAW luma + detected dots (M5)
    const phRes = photometry.estimate(rawLuma, tracker.detector.result);
    if (phRes.valid) {
      lastValidPh.valid = true;
      lastValidPh.whitePoint = phRes.whitePoint;
      lastValidPh.blackPoint = phRes.blackPoint;
      lastValidPh.shadingGx = phRes.shadingGx;
      lastValidPh.shadingGy = phRes.shadingGy;
      lastValidPh.noiseSigma = phRes.noiseSigma;
      lastValidPh.psfSigmaPx = phRes.psfSigmaPx;
      lastValidPh.psfSigmaMin = phRes.psfSigmaMin;
      lastValidPh.psfSigmaMax = phRes.psfSigmaMax;
    }
    const t2 = performance.now();

    // 3. Compute truth cell from tracker pose
    stepResult.truthCell = trStatus.poseValid
      ? computeTruthCellFromPose(layout, trStatus.pose, truthCellScratch)
      : null;

    // 4. Composite onto pre-allocated working luma buffer if enabled & LOCKED/COASTING (M6)
    let labelsDrawn = 0;
    let didCompose = false;
    const canCompose = composeEnabled &&
      (trStatus.state === TRACK_LOCKED || trStatus.state === TRACK_COASTING);

    if (workLuma) {
      if (canCompose) {
        const seed = (opts && opts.frameSeed) ? (opts.frameSeed | 0) : ((frameCounter * 2654435761) | 0) || 1;
        labelsDrawn = compositor.compose(rawLuma, trStatus.H, lastValidPh, workLuma, seed);
        didCompose = true;
      } else {
        workLuma.set(rawLuma);
      }
    }
    const t3 = performance.now();

    stepResult.tracker = trStatus;
    stepResult.photometry = lastValidPh;
    stepResult.composited = didCompose;
    stepResult.labelsDrawn = labelsDrawn;
    stepResult.trackMs = t1 - t0;
    stepResult.photoMs = t2 - t1;
    stepResult.composeMs = t3 - t2;
    stepResult.arTotalMs = t3 - t0;
    return stepResult;
  }

  function seedCell(row, col, opts = {}) {
    const prior = computeCellSeedPrior(layout, row, col, opts);
    tracker.setPriors(
      prior.centerX,
      prior.centerY,
      prior.centerTolIn,
      prior.axisAngleDeg,
      prior.axisTolDeg
    );
    if (opts.resetTracker !== false) {
      tracker.reset();
    }
    return prior;
  }

  function clearSeed() {
    tracker.setPriors(undefined, undefined, undefined, undefined, undefined);
  }

  return {
    width,
    height,
    hfovDeg,
    layout,
    scene,
    tracker,
    photometry,
    compositor,
    step,
    seedCell,
    clearSeed,
    getLastPhotometry: () => lastValidPh,
  };
}

// ============================================================================
// M10 — Live Array-Mapper Scoring Panel Helpers
// ============================================================================

/**
 * Extracts array-mapper & orientation product flags from `resolveFlags()` output
 * for `createLiveArScorer({ arrayFlags })`.
 */
export function extractArrayMapperFlags(productFlags = {}) {
  return {
    fcLabelDefaults: Boolean(productFlags.fcLabelDefaults),
    conflictHysteresis: Boolean(productFlags.conflictHysteresis),
    dupCheck: Boolean(productFlags.dupCheck),
    nudgeDamp: Boolean(productFlags.nudgeDamp),
    driftFromLabel: Boolean(productFlags.driftFromLabel),
    autoZeroFromLabel: Boolean(productFlags.autoZeroFromLabel),
    orientGravityZero: Boolean(productFlags.orientGravityZero),
    axisRemapAuto: Boolean(productFlags.axisRemapAuto),
    panKalman: Boolean(productFlags.panKalman),
    allocCleanup: Boolean(productFlags.allocCleanup),
    orientPreflight: Boolean(productFlags.orientPreflight),
    orientLock: Boolean(productFlags.orientLock),
  };
}

/**
 * Formats a `createLiveArScorer` snapshot for the `ar.html` M10 Scoring Panel.
 */
export function formatLiveScorePanel(snap) {
  if (!snap) {
    return {
      cellsText: 'Truth: — | Mapper: —',
      orientDriftText: '— deg | — in',
      attributionText: '— (0/0)',
      conflictsText: '0 conflicts',
      coverageText: '0/0 (0.0%) | 0 FP',
      overlayErrText: '— px',
      metaText: 'Start: upright | 0 frames',
    };
  }
  const truthId = snap.truthCell ? snap.truthCell.cellId : '—';
  const mapId = snap.mapperCell ? snap.mapperCell.cellId : '—';
  const matchTag = snap.cellMatch === true ? ' ✓' : (snap.cellMatch === false ? ' ✗' : '');
  const orientStr = snap.orientErrDeg !== null ? `${snap.orientErrDeg.toFixed(1)}°` : '—';
  const orientMeanStr = snap.orientErrMeanDeg !== null ? ` (avg ${snap.orientErrMeanDeg.toFixed(1)}°)` : '';
  const driftStr = snap.driftIn !== null ? `${snap.driftIn.toFixed(2)}"` : '—';
  const driftMeanStr = snap.driftMeanIn !== null ? ` (avg ${snap.driftMeanIn.toFixed(2)}")` : '';
  const attrStr = snap.attribution !== null
    ? `${(snap.attribution * 100).toFixed(1)}% (${snap.correct}/${snap.correct + snap.wrong})`
    : `— (${snap.correct}/${snap.correct + snap.wrong})`;
  const covPct = (snap.decodeCoverage * 100).toFixed(1);
  const ovStr = snap.overlayErrPx !== null ? `${snap.overlayErrPx.toFixed(2)} px` : '— px';
  const holdStr = snap.holdVerdict ? ` | Hold: ${snap.holdVerdict}` : '';
  const remapStr = snap.axisRemapId ? ` | Remap #${snap.axisRemapId}` : '';

  return {
    cellsText: `Truth: ${truthId} | Mapper: ${mapId}${matchTag}`,
    orientDriftText: `${orientStr}${orientMeanStr} | ${driftStr}${driftMeanStr}`,
    attributionText: attrStr,
    conflictsText: `${snap.conflictCells} conflicts (${snap.readCells} read)`,
    coverageText: `${snap.decodedCount}/${snap.expectedCount} (${covPct}%) | ${snap.falsePositives} FP`,
    overlayErrText: ovStr,
    metaText: `Start: ${snap.startOrientation} (${snap.framesProcessed}f)${holdStr}${remapStr}`,
  };
}
