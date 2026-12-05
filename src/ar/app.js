/**
 * M7a / M7b — `ar.html` Live AR Wall Tracker, Compositor & Capture Controller (`src/ar/app.js`).
 *
 * Strictly gated behind `arWall` sim flag (`resolveArLiveConfig`). When disabled, displays
 * "AR wall mode is disabled" and never starts camera, sensors, or Web Worker.
 *
 * Live frame pipeline (zero per-frame typed-array allocations in hot loop):
 *  1. Extract raw camera Y-plane luma into pre-allocated `state.lumaBuf`.
 *  2. Track on RAW luma (`createWallTracker` M4 + optional `arGyroPrior`) and estimate wall
 *     photometry (`createPhotometryEstimator` M5).
 *  3. Record RAW uncomposited frame + `serializeTrackerMeta` + `serializePhotometryMeta`
 *     to `createArTapeRecorder` (M8) when recording (or opt-in composited frames).
 *  4. Composite synthetic scene labels (`createCompositor` M6) into a pre-allocated recycled
 *     worker buffer when Composite is ON and tracker is LOCKED/COASTING.
 *  5. Dispatch working buffer to `src/worker/scanner.worker.js` with `?flags=` product bitmask.
 *  6. Render dots, projected label quads, and green worker detections via `mapFrameToScreen`.
 */

import { SIM_STORAGE_KEY, describeSimFlags, setSimFlag } from '../sim/simflags.js';
import { STORAGE_KEY as PRODUCT_FLAGS_STORAGE_KEY } from '../flags.js';
import { mountDebugPanel, CELL_EMPTY, CELL_READ } from '../ui/debug-panel.js';
import {
  startCamera,
  stopCamera,
  listVideoDevices,
  pickBackCameras,
  setTorch,
  getExposureInfo,
  setExposure,
} from '../camera.js';
import { formatExposureLabel } from '../capture/exposure.js';
import { GYRO_MAP_W3C, GYRO_MAP_AUTO, resolveGyroMap } from '../util/rotation-rate-map.js';
import { createOrientationTracker, extractPanTiltRollDeg } from '../array/orient.js';
import {
  readRealFrameSize,
  syncOverlayCanvasSize,
  createFrameToScreenMapper,
} from '../ui/frame-map.js';
import {
  createArLayout,
  saveArLayoutToStorage,
  loadArLayoutFromStorage,
  serializeArLayout,
  deserializeArLayout,
} from './layout.js';
import {
  createArTapeRecorder,
  extractCameraMeta,
  serializeTrackerMeta,
  serializePhotometryMeta,
} from './tape.js';
import {
  TRACK_LOCKED,
  TRACK_COASTING,
  TRACK_LOST,
  TRACK_STATE_NAMES,
} from './tracker.js';
import { projectSceneLabels, createLiveArScorer } from './score.js';
import {
  resolveArLiveConfig,
  buildLayoutFromEditorInput,
  createFpsMeter,
  computeCentreBandCrop,
  estimateRecordingBudget,
  computePreviewWallTransform,
  createLiveArPipeline,
  formatArTelemetry,
  extractArrayMapperFlags,
  formatLiveScorePanel,
} from './app-logic.js';

const YUV_Y_FIRST_FORMATS = new Set(['I420', 'I420A', 'NV12', 'I422', 'I444']);

function readStoredJson(key) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function bootArPage() {
  const disabledView = document.getElementById('ar-disabled-view');
  const appView = document.getElementById('ar-app-view');
  const disabledMsgEl = document.getElementById('ar-disabled-msg');

  const liveCfg = resolveArLiveConfig({
    search: window.location.search,
    storedSim: readStoredJson(SIM_STORAGE_KEY),
    storedFlags: readStoredJson(PRODUCT_FLAGS_STORAGE_KEY),
  });

  if (!liveCfg.enabled) {
    if (disabledMsgEl) disabledMsgEl.textContent = liveCfg.message;
    if (disabledView) disabledView.hidden = false;
    if (appView) appView.hidden = true;
    const btnEnableAr = document.getElementById('btn-enable-ar');
    if (btnEnableAr) {
      btnEnableAr.addEventListener('click', () => {
        const url = new URL(window.location.href);
        const existingSim = url.searchParams.get('sim');
        if (!existingSim) {
          url.searchParams.set('sim', 'arWall');
        } else {
          const tokens = existingSim.split(',').map((s) => s.trim()).filter((t) => t && t !== '-arWall');
          if (!tokens.includes('arWall')) tokens.push('arWall');
          url.searchParams.set('sim', tokens.join(','));
        }
        window.location.assign(url.toString());
      });
    }
    return;
  }

  if (disabledView) disabledView.hidden = true;
  if (appView) appView.hidden = false;

  // DOM references
  const stageEl = document.getElementById('cam-stage');
  const videoEl = document.getElementById('cam-video');
  const overlayCanvas = document.getElementById('cam-overlay');
  const overlayCtx = overlayCanvas.getContext('2d');
  const schematicCanvas = document.getElementById('layout-schematic');
  const schematicCtx = schematicCanvas.getContext('2d');

  const btnCamera = document.getElementById('btn-camera');
  const btnCompose = document.getElementById('btn-compose');
  const btnShowDots = document.getElementById('btn-show-dots');
  const btnRecord = document.getElementById('btn-record');
  const btnDownloadSidecar = document.getElementById('btn-download-sidecar');
  const btnTorch = document.getElementById('btn-torch');
  const btnFastShutter = document.getElementById('btn-fast-shutter');
  const selCamera = document.getElementById('sel-camera');
  const selRes = document.getElementById('sel-res');
  const selCrop = document.getElementById('sel-crop');
  const selEveryNth = document.getElementById('sel-everynth');
  const selRecMode = document.getElementById('sel-rec-mode');
  const selSeedRow = document.getElementById('sel-seed-row');
  const selSeedCol = document.getElementById('sel-seed-col');
  const btnSeedCell = document.getElementById('btn-seed-cell');
  const btnClearSeed = document.getElementById('btn-clear-seed');
  const hudSeed = document.getElementById('hud-seed');
  const inpLighting = document.getElementById('inp-lighting');
  const inpNotes = document.getElementById('inp-notes');

  const hudStatus = document.getElementById('hud-status');
  const hudTrackState = document.getElementById('hud-track-state');
  const hudDots = document.getElementById('hud-dots');
  const hudRms = document.getElementById('hud-rms');
  const hudArMs = document.getElementById('hud-ar-ms');
  const hudWorkerMs = document.getElementById('hud-worker-ms');
  const hudRes = document.getElementById('hud-res');
  const hudFps = document.getElementById('hud-fps');
  const hudExp = document.getElementById('hud-exp');
  const hudSensor = document.getElementById('hud-sensor');
  const hudRec = document.getElementById('hud-rec');
  const hudBudget = document.getElementById('hud-budget');
  const hudFlags = document.getElementById('hud-flags');

  // M10 Live Scoring Panel controls & HUD
  const selStartOrient = document.getElementById('sel-start-orient');
  const btnResetScore = document.getElementById('btn-reset-score');
  const scoreMetaEl = document.getElementById('score-meta');
  const scoreCellsEl = document.getElementById('score-cells');
  const scoreOrientDriftEl = document.getElementById('score-orient-drift');
  const scoreAttrEl = document.getElementById('score-attr');
  const scoreConflictsEl = document.getElementById('score-conflicts');
  const scoreCoverageEl = document.getElementById('score-coverage');
  const scoreOverlayEl = document.getElementById('score-overlay');

  // Layout editor controls
  const edTier = document.getElementById('ed-tier');
  const edCols = document.getElementById('ed-cols');
  const edRows = document.getElementById('ed-rows');
  const edPitchX = document.getElementById('ed-pitchx');
  const edPitchY = document.getElementById('ed-pitchy');
  const edSpacing = document.getElementById('ed-spacing');
  const edDia = document.getElementById('ed-dia');
  const edPolarity = document.getElementById('ed-polarity');
  const edMeasXs = document.getElementById('ed-meas-xs');
  const edMeasYs = document.getElementById('ed-meas-ys');
  const edDotOverrides = document.getElementById('ed-dot-overrides');
  const edWarnings = document.getElementById('ed-warnings');
  const edSummary = document.getElementById('ed-summary');
  const btnApplyLayout = document.getElementById('btn-apply-layout');
  const btnResetLayout = document.getElementById('btn-reset-layout');
  const btnExportLayout = document.getElementById('btn-export-layout');
  const inpImportLayout = document.getElementById('inp-import-layout');

  // Shared debug panel (AT2) — pre-allocated snapshot reused on throttled HUD tick
  const DEBUG_UI_INTERVAL_MS = 200;
  const debugPanelWrap = document.getElementById('debug-panel-wrap');
  const debugPanelRoot = document.getElementById('debug-panel-root');
  const wallCellStates = new Uint8Array(64);
  const payloadToCellIdx = new Map();
  let wallSweepStartMs = -1;
  let wallCompleteMs = -1;
  let lastDebugUiMs = -DEBUG_UI_INTERVAL_MS;
  const debugSnap = {
    decodeAnchor: { on: 0, errX: 0, errY: 0, errPx: 0 },
    blurGate: { on: 0, modules: 0, dps: 0, warn: 0, skip: 0 },
    cropFollow: { on: 0, x: 0, y: 0, w: 0, h: 0, srcW: 0, srcH: 0 },
    hudStats: { on: 0, p95: 0, lockMs: 0, ppm: 0, speed: '', zoom: '', exp: '' },
    arWall: { on: 1, state: 'LOST' },
    arCompose: { on: 0, composeMs: 0 },
    wall: {
      visible: 1,
      rows: 4,
      cols: 4,
      states: wallCellStates,
      sweepStartMs: -1,
      completeMs: -1,
      nowMs: 0,
    },
  };
  const debugPanel = debugPanelRoot
    ? mountDebugPanel(debugPanelRoot, {
        document,
        describeSimFlags,
        setSimFlag,
        showWall: true,
      })
    : null;

  function resetWallMatrix(scene) {
    wallCellStates.fill(CELL_EMPTY);
    wallSweepStartMs = -1;
    wallCompleteMs = -1;
    payloadToCellIdx.clear();
    if (scene && Array.isArray(scene.cells)) {
      for (let i = 0; i < scene.cells.length && i < wallCellStates.length; i++) {
        if (scene.cells[i] && scene.cells[i].payload) {
          payloadToCellIdx.set(scene.cells[i].payload, i);
        }
      }
    }
  }

  const activeSimNames = Object.keys(liveCfg.simFlags).filter((k) => liveCfg.simFlags[k]);
  const activeProdNames = Object.keys(liveCfg.productFlags).filter((k) => liveCfg.productFlags[k]);
  hudFlags.textContent =
    `Sim: ${activeSimNames.join(', ') || 'none'} | Flags: ${activeProdNames.join(', ') || 'none'}`;

  // Persistent M0 layout state
  let currentLayout = loadArLayoutFromStorage() || createArLayout();

  // Camera, capture, sensor & live AR pipeline state
  const orient = createOrientationTracker({ gravityZero: Boolean(liveCfg.productFlags.orientGravityZero) });
  const fpsMeter = createFpsMeter(1000);
  const anglesTmp = { panDeg: 0, tiltDeg: 0, rollDeg: 0 };
  const ptScratch = { x: 0, y: 0 };
  const rectScratch = { x: 0, y: 0, w: 0, h: 0 };

  const state = {
    running: false,
    stream: null,
    track: null,
    fullW: 1280,
    fullH: 720,
    frameW: 1280,
    frameH: 720,
    cropX: 0,
    cropY: 0,
    hfovDeg: 60,
    torchOn: false,
    fastShutterOn: false,
    composeOn: liveCfg.defaultCompose,
    showDotsOn: liveCfg.defaultShowDots,
    gyroPriorOn: liveCfg.defaultGyroPrior,
    frameId: 0,
    prevFrameMs: null,
    useWebCodecs: typeof VideoFrame !== 'undefined',
    webcodecsBuf: null,
    lumaBuf: null,
    workerBuf: null,
    workerBusy: false,
    worker: null,
    arPipeline: null,
    liveScorer: null,
    pendingScoreMeta: null,
    lastArStep: null,
    lastWorkerDets: [],
    lastWorkerMs: 0,
    lastWorkerRoiMs: 0,
    lastWorkerDecodeMs: 0,
    lastPayload: '',
    activeSeed: null,
    fallbackCanvas: null,
    fallbackCtx: null,
    recording: false,
    recorder: null,
    lastTapeBaseName: null,
    captureBusy: false,
    lastAccel: null,
    lastRotRate: null,
    gyroMapId: GYRO_MAP_W3C,
    rotMapSamples: [],
    dmListener: null,
    rafUiId: 0,
  };

  function setStatus(msg, level = 'info') {
    hudStatus.textContent = msg;
    hudStatus.dataset.level = level;
  }

  function syncToggleButtons() {
    btnCompose.textContent = state.composeOn ? 'Composite: ON' : 'Composite: OFF';
    btnCompose.classList.toggle('active', state.composeOn);
    btnShowDots.textContent = state.showDotsOn ? 'Dots: ON' : 'Dots: OFF';
    btnShowDots.classList.toggle('active', state.showDotsOn);
  }

  function syncSeedSelectors(layout) {
    const rows = Math.max(1, (layout.config.rows | 0) || 4);
    const cols = Math.max(1, (layout.config.cols | 0) || 4);
    const prevR = Math.min(rows - 1, Math.max(0, Number.parseInt(selSeedRow.value, 10) || 0));
    const prevC = Math.min(cols - 1, Math.max(0, Number.parseInt(selSeedCol.value, 10) || 0));
    selSeedRow.innerHTML = '';
    for (let r = 0; r < rows; r++) {
      const opt = document.createElement('option');
      opt.value = String(r);
      opt.textContent = `R${r + 1}`;
      selSeedRow.appendChild(opt);
    }
    selSeedCol.innerHTML = '';
    for (let c = 0; c < cols; c++) {
      const opt = document.createElement('option');
      opt.value = String(c);
      opt.textContent = `C${c + 1}`;
      selSeedCol.appendChild(opt);
    }
    selSeedRow.value = String(prevR);
    selSeedCol.value = String(prevC);
  }

  function populateEditorFromLayout(layout) {
    edTier.value = layout.config.tier;
    edCols.value = String(layout.config.cols);
    edRows.value = String(layout.config.rows);
    edPitchX.value = String(layout.config.pitchX);
    edPitchY.value = String(layout.config.pitchY);
    edSpacing.value = layout.config.spacingIn !== null ? String(layout.config.spacingIn) : '';
    edDia.value = String(layout.config.dotDiameterIn);
    edPolarity.value = layout.config.polarity;
    edMeasXs.value = Array.isArray(layout.measured?.xs) ? layout.measured.xs.join(', ') : '';
    edMeasYs.value = Array.isArray(layout.measured?.ys) ? layout.measured.ys.join(', ') : '';
    edDotOverrides.value = Array.isArray(layout.measured?.dots) && layout.measured.dots.length > 0
      ? JSON.stringify(layout.measured.dots)
      : '';
    syncSeedSelectors(layout);
    renderLayoutSummaryAndWarnings(layout, []);
    drawLayoutSchematic(layout);
  }

  function renderLayoutSummaryAndWarnings(layout, parseErrors) {
    if (parseErrors && parseErrors.length > 0) {
      edWarnings.textContent = `Errors: ${parseErrors.join(' | ')}`;
      edWarnings.dataset.level = 'error';
      return;
    }
    edSummary.textContent =
      `${layout.layoutId} — ${layout.wallWidthIn}" × ${layout.wallHeightIn}" — ` +
      `${layout.counts.total} dots (corners: ${layout.counts.corners}, ` +
      `label-offset: ${layout.counts.labelOffsets}, grid: ${layout.counts.gridDots})`;
    if (layout.warnings.length > 0) {
      edWarnings.textContent = `Warnings (${layout.warnings.length}): ` +
        layout.warnings.map((w) => w.message).join(' | ');
      edWarnings.dataset.level = 'warn';
    } else {
      edWarnings.textContent = 'No layout tolerance warnings.';
      edWarnings.dataset.level = 'ok';
    }
  }

  function drawLayoutSchematic(layout) {
    const w = schematicCanvas.width;
    const h = schematicCanvas.height;
    schematicCtx.clearRect(0, 0, w, h);

    const isLightOnDark = layout.config.polarity === 'light-on-dark';
    schematicCtx.fillStyle = isLightOnDark ? '#111827' : '#f8fafc';
    schematicCtx.fillRect(0, 0, w, h);

    const tf = computePreviewWallTransform(layout.wallWidthIn, layout.wallHeightIn, w, h, 20);

    // Tote grid lines
    schematicCtx.strokeStyle = isLightOnDark ? '#334155' : '#cbd5e1';
    schematicCtx.lineWidth = 1;
    schematicCtx.strokeRect(tf.offsetX, tf.offsetY, tf.drawW, tf.drawH);
    for (let c = 1; c < layout.toteNominalXs.length - 1; c++) {
      const x = tf.offsetX + layout.toteNominalXs[c] * tf.scale;
      schematicCtx.beginPath();
      schematicCtx.moveTo(x, tf.offsetY);
      schematicCtx.lineTo(x, tf.offsetY + tf.drawH);
      schematicCtx.stroke();
    }
    for (let r = 1; r < layout.toteNominalYs.length - 1; r++) {
      const y = tf.offsetY + layout.toteNominalYs[r] * tf.scale;
      schematicCtx.beginPath();
      schematicCtx.moveTo(tf.offsetX, y);
      schematicCtx.lineTo(tf.offsetX + tf.drawW, y);
      schematicCtx.stroke();
    }

    // Label centre markers
    schematicCtx.strokeStyle = 'rgba(16, 185, 129, 0.5)';
    for (let i = 0; i < layout.labels.length; i++) {
      const lb = layout.labels[i];
      const lx = tf.offsetX + lb.x * tf.scale;
      const ly = tf.offsetY + lb.y * tf.scale;
      schematicCtx.strokeRect(lx - 5, ly - 8, 10, 16);
    }

    // Marker dots
    for (let i = 0; i < layout.dots.length; i++) {
      const d = layout.dots[i];
      const cx = tf.offsetX + d.x * tf.scale;
      const cy = tf.offsetY + d.y * tf.scale;
      const r = Math.max(2.2, (d.diameterIn * 0.5) * tf.scale);
      schematicCtx.beginPath();
      schematicCtx.arc(cx, cy, r, 0, Math.PI * 2);
      if (d.landmark === 'origin') schematicCtx.fillStyle = '#ef4444';
      else if (d.landmark === 'axis') schematicCtx.fillStyle = '#f59e0b';
      else if (d.landmark === 'corner') schematicCtx.fillStyle = '#14b8a6';
      else schematicCtx.fillStyle = isLightOnDark ? '#f8fafc' : '#0f172a';
      schematicCtx.fill();
    }
  }

  function updateBudgetHint() {
    const [reqW, reqH] = selRes.value.split('x').map((v) => Number.parseInt(v, 10));
    const useCrop = selCrop.value === 'centre60';
    const crop = useCrop ? computeCentreBandCrop(reqW, reqH, 0.6) : { width: reqW, height: reqH };
    const everyNth = Number.parseInt(selEveryNth.value, 10) || 1;
    const est = estimateRecordingBudget({
      width: crop.width,
      height: crop.height,
      fps: 30,
      everyNth,
      durationSec: 60,
    });
    hudBudget.textContent =
      `60s est (${crop.width}x${crop.height}, 1/${everyNth}): ` +
      `~${est.estLowMb}–${est.estHighMb} MB gzip (raw ${est.rawTotalMb} MB)` +
      (est.recommendDownscale ? ' — use 720p or crop for long sessions' : '');
  }

  function ensurePipelineAndBuffers(w, h) {
    state.frameW = w;
    state.frameH = h;
    const bytes = w * h;
    if (!state.lumaBuf || state.lumaBuf.byteLength !== bytes) {
      state.lumaBuf = new Uint8Array(bytes);
    }
    if (!state.workerBusy && (!state.workerBuf || state.workerBuf.byteLength !== bytes)) {
      state.workerBuf = new ArrayBuffer(bytes);
    }
    if (!state.fallbackCanvas || state.fallbackCanvas.width !== w || state.fallbackCanvas.height !== h) {
      state.fallbackCanvas = typeof OffscreenCanvas !== 'undefined'
        ? new OffscreenCanvas(w, h)
        : Object.assign(document.createElement('canvas'), { width: w, height: h });
      state.fallbackCtx = state.fallbackCanvas.getContext('2d', { willReadFrequently: true });
    }
    if (
      !state.arPipeline ||
      state.arPipeline.width !== w ||
      state.arPipeline.height !== h ||
      state.arPipeline.layout !== currentLayout
    ) {
      state.arPipeline = createLiveArPipeline({
        layout: currentLayout,
        width: w,
        height: h,
        hfovDeg: state.hfovDeg,
        fcMode: true,
        enabled: true,
      });
      if (state.activeSeed) {
        state.arPipeline.seedCell(state.activeSeed.row, state.activeSeed.col, { resetTracker: false });
      }
      const rect = videoEl ? videoEl.getBoundingClientRect() : null;
      state.liveScorer = createLiveArScorer({
        scene: state.arPipeline.scene,
        width: w,
        height: h,
        hfovDeg: state.hfovDeg,
        composited: true,
        viewport: {
          cssW: (rect && rect.width > 0) ? rect.width : 412,
          cssH: (rect && rect.height > 0) ? rect.height : 915,
          fit: 'cover',
        },
        arrayFlags: extractArrayMapperFlags(liveCfg.productFlags),
        startOrientation: selStartOrient ? selStartOrient.value : 'upright',
      });
      resetWallMatrix(state.arPipeline.scene);
    }
  }

  function renderScoringPanel() {
    const snap = state.liveScorer ? state.liveScorer.getSnapshot() : null;
    const fmt = formatLiveScorePanel(snap);
    if (scoreCellsEl) scoreCellsEl.textContent = fmt.cellsText;
    if (scoreOrientDriftEl) scoreOrientDriftEl.textContent = fmt.orientDriftText;
    if (scoreAttrEl) scoreAttrEl.textContent = fmt.attributionText;
    if (scoreConflictsEl) scoreConflictsEl.textContent = fmt.conflictsText;
    if (scoreCoverageEl) scoreCoverageEl.textContent = fmt.coverageText;
    if (scoreOverlayEl) scoreOverlayEl.textContent = fmt.overlayErrText;
    if (scoreMetaEl) scoreMetaEl.textContent = fmt.metaText;
  }

  function startScannerWorker() {
    if (state.worker || typeof Worker === 'undefined') return;
    const worker = new Worker(new URL('../worker/scanner.worker.js', import.meta.url), {
      type: 'module',
    });
    worker.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg || msg.type !== 'result') return;
      if (msg.buffer instanceof ArrayBuffer) {
        state.workerBuf = msg.buffer;
      }
      state.workerBusy = false;
      state.lastWorkerMs = Number.isFinite(msg.tTotalMs) ? msg.tTotalMs : 0;
      state.lastWorkerRoiMs = Number.isFinite(msg.tRoiMs) ? msg.tRoiMs : 0;
      state.lastWorkerDecodeMs = Number.isFinite(msg.tDecodeMs) ? msg.tDecodeMs : 0;
      state.lastWorkerDets = Array.isArray(msg.detections) ? msg.detections : [];
      if (state.lastWorkerDets.length > 0 && state.lastWorkerDets[0].payload) {
        state.lastPayload = state.lastWorkerDets[0].payload;
      }
      if (state.lastWorkerDets.length > 0) {
        const nowMs = performance.now();
        const totalCells = state.arPipeline ? (state.arPipeline.scene.rows * state.arPipeline.scene.cols) : 0;
        for (let i = 0; i < state.lastWorkerDets.length; i++) {
          const p = state.lastWorkerDets[i] && state.lastWorkerDets[i].payload;
          if (!p) continue;
          const idx = payloadToCellIdx.get(p);
          if (idx !== undefined && idx < wallCellStates.length) {
            if (wallSweepStartMs < 0) wallSweepStartMs = nowMs;
            wallCellStates[idx] = CELL_READ;
          }
        }
        if (totalCells > 0 && wallCompleteMs < 0 && wallSweepStartMs >= 0) {
          let readCount = 0;
          for (let i = 0; i < totalCells && i < wallCellStates.length; i++) {
            if (wallCellStates[i] === CELL_READ) readCount++;
          }
          if (readCount >= totalCells) wallCompleteMs = nowMs;
        }
      }
      if (state.liveScorer && state.pendingScoreMeta) {
        const pm = state.pendingScoreMeta;
        state.pendingScoreMeta = null;
        state.liveScorer.stepFrame({
          frameId: pm.frameId,
          tFrameMs: pm.tFrameMs,
          width: pm.width,
          height: pm.height,
          tracker: pm.tracker,
          composited: pm.composited,
          detections: state.lastWorkerDets,
          workerMs: state.lastWorkerMs,
          sensorSample: pm.sensorSample,
        });
      }
    };
    worker.onerror = (err) => {
      state.workerBusy = false;
      setStatus(`Worker error: ${err && err.message ? err.message : 'unknown'}`, 'error');
    };
    worker.postMessage({
      type: 'init',
      width: state.frameW,
      height: state.frameH,
      flags: liveCfg.workerMask,
    });
    state.worker = worker;
    state.workerBusy = false;
  }

  function stopScannerWorker() {
    if (state.worker) {
      state.worker.terminate();
      state.worker = null;
    }
    state.workerBusy = false;
    state.lastWorkerDets = [];
  }

  function applySeedFromSelectors() {
    const row = Number.parseInt(selSeedRow.value, 10) || 0;
    const col = Number.parseInt(selSeedCol.value, 10) || 0;
    if (state.arPipeline) {
      const qRel = orient.getRelativeQuaternion();
      extractPanTiltRollDeg(qRel, anglesTmp);
      const axisDeg = orient.getStatus().active ? -anglesTmp.rollDeg : 0;
      const prior = state.arPipeline.seedCell(row, col, { axisAngleDeg: axisDeg, resetTracker: true });
      state.activeSeed = prior;
      hudSeed.textContent = `Seed: ${prior.cellId} (${prior.centerX.toFixed(1)}", ${prior.centerY.toFixed(1)}")`;
      setStatus(`Tracker seeded at ${prior.cellId} (${prior.centerX.toFixed(1)}", ${prior.centerY.toFixed(1)}").`, 'ok');
    } else {
      state.activeSeed = { row, col, cellId: `R${row + 1}C${col + 1}` };
      hudSeed.textContent = `Seed queued: R${row + 1}C${col + 1}`;
    }
  }

  function clearSeedPrior() {
    state.activeSeed = null;
    if (state.arPipeline) {
      state.arPipeline.clearSeed();
    }
    hudSeed.textContent = 'Seed: none (tap video to seed)';
    setStatus('Tracker seed cleared.');
  }

  function startRawMotionListener() {
    if (state.dmListener || typeof window === 'undefined' || !('DeviceMotionEvent' in window)) return;
    state.dmListener = (ev) => {
      if (ev.accelerationIncludingGravity) {
        state.lastAccel = {
          x: ev.accelerationIncludingGravity.x,
          y: ev.accelerationIncludingGravity.y,
          z: ev.accelerationIncludingGravity.z,
        };
      }
      if (ev.rotationRate) {
        state.lastRotRate = {
          alpha: ev.rotationRate.alpha,
          beta: ev.rotationRate.beta,
          gamma: ev.rotationRate.gamma,
        };
      }
      // Keep raw alpha/beta/gamma as reported. Detect the axis map for the live gyro prior.
      if (state.lastRotRate && state.lastAccel) {
        const buf = state.rotMapSamples;
        buf.push({ t: ev.timeStamp, acc: state.lastAccel, rotRate: state.lastRotRate });
        if (buf.length > 256) buf.shift();
        if (buf.length >= 90 && buf.length % 30 === 0) {
          const resolved = resolveGyroMap(buf, GYRO_MAP_AUTO);
          state.gyroMapId = resolved.mapId;
        }
      }
    };
    window.addEventListener('devicemotion', state.dmListener, { passive: true });
  }

  function stopRawMotionListener() {
    if (state.dmListener && typeof window !== 'undefined') {
      window.removeEventListener('devicemotion', state.dmListener);
      state.dmListener = null;
    }
  }

  async function refreshCameraList() {
    const devices = await listVideoDevices();
    const rear = pickBackCameras(devices);
    const ordered = rear.length > 0 ? rear.concat(devices.filter((d) => !rear.includes(d))) : devices;
    const prev = selCamera.value;
    selCamera.innerHTML = '<option value="">Auto (Rear Main)</option>';
    for (let i = 0; i < ordered.length; i++) {
      const d = ordered[i];
      const opt = document.createElement('option');
      opt.value = d.deviceId;
      opt.textContent = d.label || `Camera ${i + 1}`;
      selCamera.appendChild(opt);
    }
    if (prev) selCamera.value = prev;
  }

  function drawCameraOverlay() {
    const sync = syncOverlayCanvasSize(overlayCanvas, videoEl);
    if (!sync.ok) return;
    overlayCtx.setTransform(sync.dpr, 0, 0, sync.dpr, 0, 0);
    overlayCtx.clearRect(0, 0, sync.cssW, sync.cssH);

    const mapper = createFrameToScreenMapper({
      frameW: state.fullW || state.frameW,
      frameH: state.fullH || state.frameH,
      cssW: sync.cssW,
      cssH: sync.cssH,
      fit: 'cover',
    });

    // Framing guide / centre-crop band preview
    const useCrop = selCrop.value === 'centre60';
    if (useCrop && state.frameW > 0 && state.frameH > 0) {
      mapper.mapRectToScreen(state.cropX, state.cropY, state.frameW, state.frameH, rectScratch);
    } else {
      const frac = 0.85;
      rectScratch.w = sync.cssW * frac;
      rectScratch.h = sync.cssH * frac;
      rectScratch.x = (sync.cssW - rectScratch.w) * 0.5;
      rectScratch.y = (sync.cssH - rectScratch.h) * 0.5;
    }

    overlayCtx.strokeStyle = state.recording ? 'rgba(239, 68, 68, 0.9)' : 'rgba(56, 189, 248, 0.7)';
    overlayCtx.lineWidth = state.recording ? 2.5 : 1.5;
    overlayCtx.setLineDash(useCrop ? [6, 4] : [10, 8]);
    overlayCtx.strokeRect(rectScratch.x, rectScratch.y, rectScratch.w, rectScratch.h);
    overlayCtx.setLineDash([]);

    // Centre crosshair
    const cx = sync.cssW * 0.5;
    const cy = sync.cssH * 0.5;
    overlayCtx.strokeStyle = 'rgba(255, 255, 255, 0.55)';
    overlayCtx.lineWidth = 1;
    overlayCtx.beginPath();
    overlayCtx.moveTo(cx - 12, cy);
    overlayCtx.lineTo(cx + 12, cy);
    overlayCtx.moveTo(cx, cy - 12);
    overlayCtx.lineTo(cx, cy + 12);
    overlayCtx.stroke();

    const pipe = state.arPipeline;
    const tr = pipe ? pipe.tracker.status : null;
    const lockedOrCoasting = tr && (tr.state === TRACK_LOCKED || tr.state === TRACK_COASTING);

    // 1. Optional arShowDots overlay: detected dots + matched inliers
    if (state.showDotsOn && pipe) {
      const dots = pipe.tracker.detector.result;
      const detToModel = pipe.tracker.matcher.result ? pipe.tracker.matcher.result.detToModel : null;
      for (let i = 0; i < dots.count; i++) {
        mapper.mapFrameToScreen(dots.x[i] + state.cropX, dots.y[i] + state.cropY, ptScratch);
        const r = Math.max(3, (dots.diameter[i] * 0.5) * mapper.scale);
        const isInlier = lockedOrCoasting && detToModel && detToModel[i] >= 0;
        overlayCtx.beginPath();
        overlayCtx.arc(ptScratch.x, ptScratch.y, r, 0, Math.PI * 2);
        overlayCtx.strokeStyle = isInlier ? '#22c55e' : '#38bdf8';
        overlayCtx.lineWidth = isInlier ? 2 : 1.25;
        overlayCtx.stroke();
      }
    }

    // 2. Projected scene label quads when tracker is LOCKED or COASTING
    if (lockedOrCoasting && pipe) {
      const projLabels = projectSceneLabels(pipe.scene, tr.H, state.frameW, state.frameH);
      overlayCtx.strokeStyle = state.composeOn ? 'rgba(56, 189, 248, 0.9)' : 'rgba(245, 158, 11, 0.75)';
      overlayCtx.lineWidth = 1.75;
      overlayCtx.font = '11px monospace';
      for (let i = 0; i < projLabels.length; i++) {
        const pl = projLabels[i];
        if (!pl.visible) continue;
        overlayCtx.beginPath();
        for (let k = 0; k < 4; k++) {
          mapper.mapFrameToScreen(pl.corners[k].x + state.cropX, pl.corners[k].y + state.cropY, ptScratch);
          if (k === 0) overlayCtx.moveTo(ptScratch.x, ptScratch.y);
          else overlayCtx.lineTo(ptScratch.x, ptScratch.y);
        }
        overlayCtx.closePath();
        overlayCtx.stroke();

        mapper.mapFrameToScreen(pl.cx + state.cropX, pl.cy + state.cropY, ptScratch);
        overlayCtx.fillStyle = 'rgba(15, 23, 42, 0.72)';
        overlayCtx.fillRect(ptScratch.x - 24, ptScratch.y - 9, 48, 16);
        overlayCtx.fillStyle = '#e2e8f0';
        overlayCtx.fillText(`R${pl.row + 1}C${pl.col + 1}`, ptScratch.x - 19, ptScratch.y + 3);
      }
    }

    // 3. Green worker detection boxes via mapFrameToScreen
    const dets = state.lastWorkerDets;
    if (dets && dets.length > 0) {
      overlayCtx.strokeStyle = '#22c55e';
      overlayCtx.lineWidth = 2.5;
      overlayCtx.font = 'bold 12px monospace';
      for (let i = 0; i < dets.length; i++) {
        const d = dets[i];
        mapper.mapRectToScreen(d.roiX + state.cropX, d.roiY + state.cropY, d.roiW, d.roiH, rectScratch);
        overlayCtx.strokeRect(rectScratch.x, rectScratch.y, rectScratch.w, rectScratch.h);
        if (d.payload) {
          const labelW = Math.max(88, d.payload.length * 7.8 + 12);
          overlayCtx.fillStyle = 'rgba(21, 128, 61, 0.9)';
          overlayCtx.fillRect(rectScratch.x, Math.max(2, rectScratch.y - 20), labelW, 18);
          overlayCtx.fillStyle = '#ffffff';
          overlayCtx.fillText(d.payload, rectScratch.x + 6, Math.max(15, rectScratch.y - 7));
        }
      }
    }

    // 4. Recording banner
    if (state.recording && state.recorder) {
      const st = state.recorder.getStats();
      overlayCtx.fillStyle = 'rgba(220, 38, 38, 0.88)';
      overlayCtx.fillRect(10, sync.cssH - 34, 240, 24);
      overlayCtx.fillStyle = '#ffffff';
      overlayCtx.font = 'bold 12px monospace';
      const tag = st.composited ? 'REC CMP' : 'REC RAW';
      overlayCtx.fillText(`${tag} ${st.frameCount}f | ${st.storedMb.toFixed(1)} MB | ${st.durationSec.toFixed(1)}s`, 18, sync.cssH - 18);
    }
  }

  async function processLiveFrame(tFrameMs) {
    if (!state.running || state.captureBusy) return;
    state.captureBusy = true;
    try {
      const realSize = readRealFrameSize(videoEl, state.track, null, state.fullW, state.fullH);
      const fullW = realSize.width || state.fullW;
      const fullH = realSize.height || state.fullH;
      state.fullW = fullW;
      state.fullH = fullH;

      const useCrop = selCrop.value === 'centre60';
      const cropRect = useCrop ? computeCentreBandCrop(fullW, fullH, 0.6) : null;
      const sendW = cropRect ? cropRect.width : fullW;
      const sendH = cropRect ? cropRect.height : fullH;
      const cropX = cropRect ? cropRect.x : 0;
      const cropY = cropRect ? cropRect.y : 0;
      state.cropX = cropX;
      state.cropY = cropY;

      ensurePipelineAndBuffers(sendW, sendH);
      const rawLuma = state.lumaBuf;
      let copied = false;

      if (state.useWebCodecs) {
        let vf = null;
        try {
          vf = new VideoFrame(videoEl);
          if (!vf.format || !YUV_Y_FIRST_FORMATS.has(vf.format)) {
            state.useWebCodecs = false;
          } else {
            const copyOpts = cropRect ? { rect: cropRect } : undefined;
            const allocSize = copyOpts ? vf.allocationSize(copyOpts) : vf.allocationSize();
            if (!state.webcodecsBuf || state.webcodecsBuf.byteLength < allocSize) {
              state.webcodecsBuf = new Uint8Array(allocSize);
            }
            const layouts = copyOpts
              ? await vf.copyTo(state.webcodecsBuf, copyOpts)
              : await vf.copyTo(state.webcodecsBuf);
            const stride = layouts[0].stride;
            const off = layouts[0].offset;
            if (stride === sendW && off === 0) {
              rawLuma.set(state.webcodecsBuf.subarray(0, sendW * sendH));
            } else {
              for (let y = 0; y < sendH; y++) {
                const srcOff = off + y * stride;
                rawLuma.set(state.webcodecsBuf.subarray(srcOff, srcOff + sendW), y * sendW);
              }
            }
            copied = true;
          }
        } catch {
          state.useWebCodecs = false;
        } finally {
          if (vf) vf.close();
        }
      }

      if (!copied) {
        if (cropRect) {
          state.fallbackCtx.drawImage(videoEl, cropX, cropY, sendW, sendH, 0, 0, sendW, sendH);
        } else {
          state.fallbackCtx.drawImage(videoEl, 0, 0, sendW, sendH);
        }
        const rgba = state.fallbackCtx.getImageData(0, 0, sendW, sendH).data;
        for (let i = 0, j = 0; i < sendW * sendH; i++, j += 4) {
          rawLuma[i] = (77 * rgba[j] + 150 * rgba[j + 1] + 29 * rgba[j + 2]) >> 8;
        }
      }

      state.frameId++;
      const dtSec = state.prevFrameMs !== null ? (tFrameMs - state.prevFrameMs) / 1000 : 0;
      state.prevFrameMs = tFrameMs;

      // Determine pre-allocated working luma buffer (only when worker is free)
      const canDispatchWorker = Boolean(
        state.worker && !state.workerBusy && state.workerBuf && state.workerBuf.byteLength === sendW * sendH
      );
      const workView = canDispatchWorker ? new Uint8Array(state.workerBuf) : null;

      // 1-2. Track on RAW luma, estimate photometry, and composite into pre-allocated workView
      const stepRes = state.arPipeline.step(rawLuma, workView, {
        composeEnabled: state.composeOn,
        gyroPriorEnabled: state.gyroPriorOn,
        rotRate: state.lastRotRate,
        gyroMap: state.gyroMapId,
        dtSec,
      });
      state.lastArStep = stepRes;

      // 3. Record RAW uncomposited frame (default) + serialized tracker/photometry metadata BEFORE transfer
      if (state.recording && state.recorder) {
        const stOrient = orient.getStatus();
        const qNow = orient.getRelativeQuaternion();
        const measuredFps = fpsMeter.getFps();
        const camMeta = extractCameraMeta(state.track, {
          fps: measuredFps,
          width: sendW,
          height: sendH,
        });
        const recordComposited = selRecMode.value === 'composited' && Boolean(workView) && stepRes.composited;
        const recLuma = recordComposited ? workView : rawLuma;

        await state.recorder.pushFrame({
          frameId: state.frameId,
          tFrameMs,
          width: sendW,
          height: sendH,
          cropX,
          cropY,
          luma: recLuma,
          composited: recordComposited,
          camera: camMeta,
          tracker: serializeTrackerMeta(stepRes.tracker, stepRes.truthCell),
          photometry: serializePhotometryMeta(stepRes.photometry),
          sensorSample: {
            q: [qNow[0], qNow[1], qNow[2], qNow[3]],
            wPanDps: stOrient.wPanDps,
            wPitchDps: stOrient.wPitchDps,
            source: stOrient.source,
            accel: state.lastAccel ? { ...state.lastAccel } : null,
            rotRate: state.lastRotRate ? { ...state.lastRotRate } : null,
          },
        });
      }

      // 4. Dispatch composited (or raw) frame to scanner.worker.js with ?flags= product bitmask
      if (canDispatchWorker && workView) {
        state.workerBusy = true;
        const buf = state.workerBuf;
        state.workerBuf = null;
        const stOrientNow = orient.getStatus();
        const qScoreNow = orient.getRelativeQuaternion();
        const trNow = stepRes.tracker;
        state.pendingScoreMeta = {
          frameId: state.frameId,
          tFrameMs,
          width: sendW,
          height: sendH,
          composited: stepRes.composited,
          tracker: {
            state: trNow.state,
            rmsPx: trNow.rmsPx,
            H: trNow.H ? new Float64Array(trNow.H) : null,
            poseValid: trNow.poseValid,
            pose: trNow.poseValid && trNow.pose
              ? {
                  C: [trNow.pose.C[0], trNow.pose.C[1], trNow.pose.C[2]],
                  aimX: trNow.pose.aimX,
                  aimY: trNow.pose.aimY,
                  distanceIn: trNow.pose.distanceIn,
                  yawDeg: trNow.pose.yawDeg,
                  pitchDeg: trNow.pose.pitchDeg,
                  rollDeg: trNow.pose.rollDeg,
                }
              : null,
          },
          sensorSample: {
            q: [qScoreNow[0], qScoreNow[1], qScoreNow[2], qScoreNow[3]],
            wPanDps: stOrientNow.wPanDps,
            wPitchDps: stOrientNow.wPitchDps,
            source: stOrientNow.source,
          },
        };
        const isLadder = (state.arPipeline.scene.label?.orientation || 'ladder') === 'ladder';
        state.worker.postMessage(
          {
            type: 'frame',
            frameId: state.frameId,
            tFrameMs,
            width: sendW,
            height: sendH,
            cropX,
            cropY,
            byteOffset: 0,
            flags: liveCfg.workerMask,
            vertical: isLadder && liveCfg.verticalModeFlag,
            multi: true,
            buffer: buf,
          },
          [buf]
        );
      }
    } finally {
      state.captureBusy = false;
    }
  }

  function scheduleVideoLoop() {
    if (!state.running) return;
    if (typeof videoEl.requestVideoFrameCallback === 'function') {
      videoEl.requestVideoFrameCallback((now, metadata) => {
        if (!state.running) return;
        fpsMeter.push(now);
        const ts = (metadata && metadata.captureTime) || now;
        processLiveFrame(ts);
        scheduleVideoLoop();
      });
    } else {
      requestAnimationFrame((now) => {
        if (!state.running) return;
        fpsMeter.push(now);
        processLiveFrame(now);
        scheduleVideoLoop();
      });
    }
  }

  function maybeUpdateDebugPanel(now) {
    if (!debugPanel) return;
    if (debugPanelWrap && debugPanelWrap.open === false) return;
    if (now - lastDebugUiMs < DEBUG_UI_INTERVAL_MS) return;
    lastDebugUiMs = now;

    const step = state.lastArStep;
    const tr = step ? step.tracker : null;
    const status = tr ? tr.state : TRACK_LOST;

    debugSnap.arWall.on = 1;
    debugSnap.arWall.state = TRACK_STATE_NAMES[status] || 'LOST';
    debugSnap.arCompose.on = state.composeOn ? 1 : 0;
    debugSnap.arCompose.composeMs = step ? (step.composeMs || 0) : 0;

    const scene = state.arPipeline ? state.arPipeline.scene : null;
    const rows = scene ? scene.rows : ((currentLayout.config.rows | 0) || 4);
    const cols = scene ? scene.cols : ((currentLayout.config.cols | 0) || 4);
    const liveSnap = state.liveScorer ? state.liveScorer.getSnapshot() : null;
    if (liveSnap && liveSnap.decodedCount > 0 && wallSweepStartMs < 0) {
      wallSweepStartMs = now;
    }

    debugSnap.wall.visible = 1;
    debugSnap.wall.rows = rows;
    debugSnap.wall.cols = cols;
    debugSnap.wall.states = wallCellStates;
    debugSnap.wall.sweepStartMs = wallSweepStartMs;
    debugSnap.wall.completeMs = wallCompleteMs;
    debugSnap.wall.nowMs = now;

    debugPanel.updateLive(debugSnap);
  }

  function uiLoop() {
    if (!state.running) return;
    const fps = fpsMeter.getFps();
    hudFps.textContent = `${fps.toFixed(1)} fps`;

    const realSize = readRealFrameSize(videoEl, state.track, null, state.fullW, state.fullH);
    hudRes.textContent = `${realSize.width}×${realSize.height}`;

    const expInfo = getExposureInfo(state.track);
    hudExp.textContent = formatExposureLabel(expInfo);

    const st = orient.getStatus();
    const qRel = orient.getRelativeQuaternion();
    extractPanTiltRollDeg(qRel, anglesTmp);
    hudSensor.textContent = st.active
      ? `${st.source} ${st.measuredHz.toFixed(0)}Hz | P:${anglesTmp.panDeg.toFixed(1)}° T:${anglesTmp.tiltDeg.toFixed(1)}° R:${anglesTmp.rollDeg.toFixed(1)}°`
      : `Sensors: ${st.source || 'inactive'}`;

    const step = state.lastArStep;
    const tr = step ? step.tracker : null;
    const tel = formatArTelemetry({
      trackerState: tr ? tr.state : TRACK_LOST,
      dots: tr ? tr.dots : 0,
      inliers: tr ? tr.inliers : 0,
      rmsPx: tr ? tr.rmsPx : 0,
      trackMs: step ? step.trackMs : 0,
      photoMs: step ? step.photoMs : 0,
      composeMs: step ? step.composeMs : 0,
      arTotalMs: step ? step.arTotalMs : 0,
      workerMs: state.lastWorkerMs,
      workerRoiMs: state.lastWorkerRoiMs,
      workerDecodeMs: state.lastWorkerDecodeMs,
      workerDetCount: state.lastWorkerDets.length,
      lastPayload: state.lastPayload,
    });

    hudTrackState.textContent = tel.stateName;
    hudTrackState.dataset.state = tel.stateName;
    hudDots.textContent = tel.dotsText;
    hudRms.textContent = tel.rmsText;
    hudArMs.textContent = tel.arTimingText;
    hudWorkerMs.textContent = tel.workerTimingText;

    if (state.recorder) {
      const rs = state.recorder.getStats();
      hudRec.textContent = state.recording
        ? `REC: ${rs.frameCount} frames | ${rs.storedMb.toFixed(1)} MB | ${rs.durationSec.toFixed(1)}s`
        : `Last tape: ${rs.frameCount} frames (${rs.storedMb.toFixed(1)} MB)`;
    }

    renderScoringPanel();
    maybeUpdateDebugPanel(performance.now());
    drawCameraOverlay();
    state.rafUiId = requestAnimationFrame(uiLoop);
  }

  async function startCapture() {
    const [reqW, reqH] = selRes.value.split('x').map((v) => Number.parseInt(v, 10));
    setStatus('Starting camera, sensors & scanner worker…');
    try {
      const sensRes = await orient.start();
      state.rotMapSamples.length = 0;
      state.gyroMapId = GYRO_MAP_W3C;
      startRawMotionListener();
      if (typeof screen !== 'undefined' && screen.orientation) {
        orient.setScreenAngle(screen.orientation.angle || 0);
      }

      const cam = await startCamera(videoEl, {
        deviceId: selCamera.value || null,
        width: reqW || 1280,
        height: reqH || 720,
      });

      state.stream = cam.stream;
      state.track = cam.track;
      state.fullW = cam.width;
      state.fullH = cam.height;
      state.frameW = cam.width;
      state.frameH = cam.height;
      state.running = true;
      state.torchOn = false;
      state.fastShutterOn = false;
      state.prevFrameMs = null;
      state.lastPayload = '';
      fpsMeter.reset();

      ensurePipelineAndBuffers(cam.width, cam.height);
      startScannerWorker();

      btnCamera.textContent = 'Stop Camera';
      btnRecord.disabled = false;
      btnTorch.disabled = !cam.hasTorch;
      btnFastShutter.disabled = false;

      await refreshCameraList();
      setStatus(
        `Live ${cam.width}×${cam.height} | Sensors: ${sensRes.ok ? sensRes.source : sensRes.error}`,
        'ok'
      );

      scheduleVideoLoop();
      state.rafUiId = requestAnimationFrame(uiLoop);
    } catch (err) {
      stopCapture();
      setStatus(`Start failed: ${err && err.message ? err.message : String(err)}`, 'error');
    }
  }

  function stopCapture() {
    if (state.recording) {
      stopAndSaveRecording();
    }
    state.running = false;
    if (state.rafUiId) {
      cancelAnimationFrame(state.rafUiId);
      state.rafUiId = 0;
    }
    stopScannerWorker();
    stopCamera(state.stream);
    state.stream = null;
    state.track = null;
    orient.stop();
    stopRawMotionListener();
    videoEl.srcObject = null;

    btnCamera.textContent = 'Start Camera & Sensors';
    btnRecord.disabled = true;
    btnTorch.disabled = true;
    btnFastShutter.disabled = true;
    setStatus('Stopped');
  }

  function startRecording() {
    if (!state.running) return;
    const everyNth = Number.parseInt(selEveryNth.value, 10) || 1;
    const recordComposited = selRecMode.value === 'composited';
    state.frameId = 0;
    state.recorder = createArTapeRecorder({
      layout: currentLayout,
      everyNth,
      composited: recordComposited,
      device: navigator.userAgent || 'unknown',
      lighting: inpLighting.value.trim(),
      notes: inpNotes.value.trim(),
    });
    state.recorder.start();
    state.recording = true;
    state.lastTapeBaseName = `dbc-ar-${recordComposited ? 'cmp' : 'raw'}-${currentLayout.layoutId}-${Date.now()}`;
    btnRecord.textContent = recordComposited ? 'Stop & Save Composited Tape' : 'Stop & Save Raw Tape';
    btnRecord.classList.add('recording');
    btnDownloadSidecar.disabled = true;
    setStatus(
      recordComposited
        ? 'Recording composited AR frames + tracker metadata…'
        : 'Recording raw dotted-wall frames + tracker metadata…',
      'ok'
    );
  }

  function stopAndSaveRecording() {
    if (!state.recorder || !state.recording) return;
    state.recording = false;
    state.recorder.stop();
    btnRecord.textContent = 'Record Raw Tape (.dbct)';
    btnRecord.classList.remove('recording');

    const st = state.recorder.getStats();
    const base = state.lastTapeBaseName || `dbc-ar-raw-${Date.now()}`;
    if (st.frameCount > 0) {
      const tapeFile = `${base}.dbct`;
      state.recorder.triggerDownload(tapeFile);
      btnDownloadSidecar.disabled = false;
      setStatus(`Saved ${tapeFile} (${st.frameCount} frames, ${st.storedMb.toFixed(1)} MB). Click "Download Layout Sidecar" to save JSON.`, 'ok');
    } else {
      setStatus('Recording stopped (0 frames captured).', 'warn');
    }
  }

  // Event listeners
  btnCamera.addEventListener('click', () => {
    if (state.running) stopCapture();
    else startCapture();
  });

  btnCompose.addEventListener('click', () => {
    state.composeOn = !state.composeOn;
    syncToggleButtons();
    setStatus(state.composeOn ? 'AR Compositor ON (synthetic labels active when locked).' : 'AR Compositor OFF (raw camera frames to worker).');
  });

  btnShowDots.addEventListener('click', () => {
    state.showDotsOn = !state.showDotsOn;
    syncToggleButtons();
  });

  btnSeedCell.addEventListener('click', applySeedFromSelectors);
  btnClearSeed.addEventListener('click', clearSeedPrior);

  if (selStartOrient) {
    selStartOrient.addEventListener('change', () => {
      const mode = selStartOrient.value || 'upright';
      if (state.liveScorer) {
        state.liveScorer.setStartOrientation(mode);
        renderScoringPanel();
      }
      resetWallMatrix(state.arPipeline ? state.arPipeline.scene : null);
      if (liveCfg.productFlags.orientLock && typeof screen !== 'undefined' && screen.orientation && typeof screen.orientation.lock === 'function') {
        screen.orientation.lock('portrait-primary').catch(() => {});
      }
      setStatus(`Live scorer start orientation set to "${mode}" (score reset).`);
    });
  }

  if (btnResetScore) {
    btnResetScore.addEventListener('click', () => {
      if (state.liveScorer) {
        state.liveScorer.reset({ startOrientation: selStartOrient ? selStartOrient.value : 'upright' });
        renderScoringPanel();
      }
      resetWallMatrix(state.arPipeline ? state.arPipeline.scene : null);
      setStatus('Live scoring panel reset.');
    });
  }

  if (stageEl) {
    stageEl.addEventListener('click', () => {
      if (!state.running) return;
      applySeedFromSelectors();
    });
  }

  btnRecord.addEventListener('click', () => {
    if (state.recording) stopAndSaveRecording();
    else startRecording();
  });

  btnDownloadSidecar.addEventListener('click', () => {
    const base = state.lastTapeBaseName || `dbc-ar-raw-${currentLayout.layoutId}-${Date.now()}`;
    if (state.recorder) {
      state.recorder.triggerSidecarDownload(`${base}.layout.json`, {
        tapeFilename: `${base}.dbct`,
        lighting: inpLighting.value.trim(),
        notes: inpNotes.value.trim(),
      });
    } else {
      const blob = new Blob([JSON.stringify(serializeArLayout(currentLayout), null, 2) + '\n'], {
        type: 'application/json',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${base}.layout.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  });

  btnTorch.addEventListener('click', async () => {
    if (!state.track) return;
    const next = !state.torchOn;
    const ok = await setTorch(state.track, next);
    if (ok) {
      state.torchOn = next;
      btnTorch.textContent = next ? 'Torch: ON' : 'Torch: OFF';
    }
  });

  btnFastShutter.addEventListener('click', async () => {
    if (!state.track) return;
    const next = !state.fastShutterOn;
    const res = await setExposure(state.track, { targetSec: 1 / 250, enableManual: next });
    state.fastShutterOn = next && res.ok;
    btnFastShutter.textContent = state.fastShutterOn ? `Exposure: ${res.mode}` : 'Exposure: Auto';
  });

  selRes.addEventListener('change', updateBudgetHint);
  selCrop.addEventListener('change', updateBudgetHint);
  selEveryNth.addEventListener('change', updateBudgetHint);

  btnApplyLayout.addEventListener('click', () => {
    const res = buildLayoutFromEditorInput({
      tier: edTier.value,
      cols: edCols.value,
      rows: edRows.value,
      pitchX: edPitchX.value,
      pitchY: edPitchY.value,
      spacingIn: edSpacing.value,
      dotDiameterIn: edDia.value,
      polarity: edPolarity.value,
      measuredXsText: edMeasXs.value,
      measuredYsText: edMeasYs.value,
      dotOverridesText: edDotOverrides.value,
    });
    if (!res.ok) {
      renderLayoutSummaryAndWarnings(currentLayout, res.parseErrors);
      return;
    }
    currentLayout = res.layout;
    saveArLayoutToStorage(currentLayout);
    state.arPipeline = null;
    syncSeedSelectors(currentLayout);
    renderLayoutSummaryAndWarnings(currentLayout, []);
    drawLayoutSchematic(currentLayout);
    setStatus(`Saved layout ${currentLayout.layoutId} to localStorage.`, 'ok');
  });

  btnResetLayout.addEventListener('click', () => {
    currentLayout = createArLayout();
    saveArLayoutToStorage(currentLayout);
    state.arPipeline = null;
    populateEditorFromLayout(currentLayout);
    setStatus('Reset AR layout to defaults (4×4, 16×14 in, Tier A).');
  });

  btnExportLayout.addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(serializeArLayout(currentLayout), null, 2) + '\n'], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${currentLayout.layoutId}.layout.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  inpImportLayout.addEventListener('change', async () => {
    const file = inpImportLayout.files && inpImportLayout.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const layoutPayload = parsed && parsed.layout ? parsed.layout : parsed;
      currentLayout = deserializeArLayout(layoutPayload);
      saveArLayoutToStorage(currentLayout);
      state.arPipeline = null;
      populateEditorFromLayout(currentLayout);
      setStatus(`Imported layout ${currentLayout.layoutId}.`, 'ok');
    } catch (err) {
      renderLayoutSummaryAndWarnings(currentLayout, [
        `Import failed: ${err && err.message ? err.message : String(err)}`,
      ]);
    } finally {
      inpImportLayout.value = '';
    }
  });

  window.addEventListener('beforeunload', () => {
    if (state.running) stopCapture();
  });

  // Initial render
  syncToggleButtons();
  populateEditorFromLayout(currentLayout);
  updateBudgetHint();
  maybeUpdateDebugPanel(performance.now());
  setStatus('Ready. Tap "Start Camera & Sensors" to run live AR tracking & compositing.');
}
