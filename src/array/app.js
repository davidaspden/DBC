import { startCamera, stopCamera, setTorch, listVideoDevices, getExposureInfo, setExposure, pickBackCameras, resPresetSize, describeGrant, formatGrantedRes, DEFAULT_RES_PRESET, RES_PRESETS } from '../camera.js?v=10';
import { isOn, setFlag, describe, toWorkerMask, WORKER_FLAG_BITS, resetToDefaults, applyTransientDefaults, FLAG_DEFS } from '../flags.js?v=22';
import { mountDebugPanel } from '../ui/debug-panel.js?v=23';
import { createRepairView, noteRepairMessage, drawRepairMarker } from '../util/repair-stats.js';
import { buildDebugPipelineSlot, bindDebugPipeline, renderDebugPipeline } from '../ui/debug-pipeline.js?v=13';
import { mountTapePanel } from '../ui/tape-panel.js?v=23';
import { createOrientationTracker, extractPanTiltRollDeg } from './orient.js?v=16';
import { createPanArrayMapper, CODE_SPAN_FRAC } from './pan-mapper.js?v=19';
import { createAutoZeroStateMachine } from './autozero.js?v=15';
import { createSlideWallMapper } from '../wallmap.js?v=6';
import { assessBlurGate, sanitizeExposureSec, BLUR_ASSUMED_EXPOSURE_SEC } from './blur.js?v=7';
import { createLuckyState, luckyUpdateRate, luckyFrameDecision, luckyFilterRois } from './lucky.js?v=16';
import { createPlateSolver, plateSolve, plateAssign, plateLockOk, plateFrameCheck } from './plate-solve.js?v=16';
import { computeViewTransform, mapRectToHud } from './viewmap.js?v=6';
import { createFrameToScreenMapper, readRealFrameSize, syncOverlayCanvasSize } from '../ui/frame-map.js?v=6';
import { pxPerModule } from './optics.js?v=6';
import { classifyHold, solveAxisRemap } from './setup.js?v=6';
import { formatExposureLabel } from '../capture/exposure.js?v=6';
import { computePredictedLabelCrop, offsetDetectionByCrop } from '../capture/crop.js?v=6';
import {
  createWorkerHints, projectCells, fillPredictedRois, fillLockedRects,
  createLockCarry, lockCarryMatches, resetLockCarry, recordLockObservation, fillCarriedRois,
} from './worker-hints.js?v=16';
import * as motionPredict from '../motion/predict.js';

const YUV_Y_FIRST_FORMATS = new Set(['I420', 'I420A', 'NV12', 'I422', 'I444']);

// DOM elements
const camStage = document.getElementById('cam-stage');
const videoEl = document.getElementById('cam-video');
const camHud = document.getElementById('cam-hud');
const camHudCtx = camHud.getContext('2d');
const camBanner = document.getElementById('cam-banner');
const statusDot = document.getElementById('status-dot');
const statusText = document.getElementById('status-text');
const hudFps = document.getElementById('hud-fps');
const hudStream = document.getElementById('hud-stream');
const arrayPip = document.getElementById('array-pip');
const pipCanvas = document.getElementById('pip-canvas');
const pipCtx = pipCanvas ? pipCanvas.getContext('2d') : null;
const pipCount = document.getElementById('pip-count');
const pipRes = document.getElementById('pip-res');
const pipAim = document.getElementById('pip-aim');
const btnPipToggle = document.getElementById('btn-pip-toggle');

const mCells = document.getElementById('m-cells');
const mAngles = document.getElementById('m-angles');
const mRate = document.getElementById('m-rate');
const mSensor = document.getElementById('m-sensor');
const mWorker = document.getElementById('m-worker');
const mDist = document.getElementById('m-dist');

const btnStart = document.getElementById('btn-start');
const btnZeroTL = document.getElementById('btn-zero-tl');
const btnZeroTR = document.getElementById('btn-zero-tr');
const btnZeroCenter = document.getElementById('btn-zero-center');
const btnCal2 = document.getElementById('btn-cal2');
const btnSwitchCam = document.getElementById('btn-switch-cam');
const segRes = document.getElementById('seg-res');
const btnOrient = document.getElementById('btn-orient');
const resGranted = document.getElementById('res-granted');
const recSlot = document.getElementById('rec-slot');
const moreControls = document.getElementById('more-controls');
const debugSummary = document.getElementById('debug-summary');
const btnTorch = document.getElementById('btn-torch');
const btnShutter = document.getElementById('btn-shutter');
const btnDim = document.getElementById('btn-dim');
const btnModeSlide = document.getElementById('btn-mode-slide');
const btnAutoZero = document.getElementById('btn-auto-zero');
const btnUndoZero = document.getElementById('btn-undo-zero');
const btnStandMode = document.getElementById('btn-stand-mode');
const btnFullBleed = document.getElementById('btn-fullbleed');
const btnFullBleedExit = document.getElementById('btn-fullbleed-exit');
const btnSound = document.getElementById('btn-sound');
const zoomRow = document.getElementById('zoom-row');
const rngZoom = document.getElementById('rng-zoom');
const lblZoom = document.getElementById('lbl-zoom');

const arrayCanvas = document.getElementById('array-canvas');
const arrayCtx = arrayCanvas.getContext('2d');
const aimCellLabel = document.getElementById('aim-cell-label');
const unplacedBox = document.getElementById('unplaced-box');
const btnCopyCsv = document.getElementById('btn-copy-csv');
const btnReset = document.getElementById('btn-reset');
const toastEl = document.getElementById('toast');

const selLayout = document.getElementById('sel-layout');
const selToteOrient = document.getElementById('sel-tote-orient');
const selLabelOrient = document.getElementById('sel-label-orient');
const numLabelLen = document.getElementById('num-label-len');
const numPayloadChars = document.getElementById('num-payload-chars');
const rngStandoff = document.getElementById('rng-standoff');
const lblStandoff = document.getElementById('lbl-standoff');
const chkInvPan = document.getElementById('chk-inv-pan');
const chkInvTilt = document.getElementById('chk-inv-tilt');
const chkBlurGate = document.getElementById('chk-blur-gate');
const debugPanelRoot = document.getElementById('debug-panel-root');
const debugPanelWrap = document.getElementById('debug-panel-wrap');

// Audio beep feedback (unlocks on Start tap)
let audioCtx = null;
let soundEnabled = true;
function beep(freq = 1120, dur = 0.06) {
  if (!soundEnabled) return;
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = 'triangle';
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.12, audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + dur);
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start();
    osc.stop(audioCtx.currentTime + dur);
  } catch {}
}

// Core modules (all new Wave 1/2/3 features strictly behind flags, default OFF)
const flagCamAlign = isOn('camAlign');
const flagOverlayAlign = isOn('overlayAlign');
const flagBlurGateV2 = isOn('blurGateV2');
const lucky = createLuckyState(); // AS1 (`luckyFrames`)
const plate = createPlateSolver(); // AS2 (`plateSolve`)
const luckyParams = { wPanDps: 0, wPitchDps: 0, wRollDps: 0, exposureSec: BLUR_ASSUMED_EXPOSURE_SEC, focalLengthPx: 1350, frameW: 0, frameH: 0, padLen: 1.35, labelModules: 176 };
const flagFcDefaults = isOn('fcLabelDefaults');
const flagGravityZero = isOn('orientGravityZero');
const flagFastShutter = isOn('fastShutter');
const flagArrayDim = isOn('arrayDim');
const flagOrientPreflight = isOn('orientPreflight');
const flagOrientLock = isOn('orientLock');
const flagRowGuide = isOn('rowGuide');
const flagPanKalman = isOn('panKalman');
const flagAllocCleanup = isOn('allocCleanup');
const flagSlideMap = isOn('slideMap');
const flagAutoZero = isOn('autoZeroFromLabel');
const flagAxisRemapAuto = isOn('axisRemapAuto');
const flagFullBleed = isOn('arrayFullBleed');
const flagPredictCrop = isOn('predictCrop');
const flagTapeRecord = isOn('tapeRecord');

const flagAutoD = isOn('autoDistanceFromLabel');
const FC_START_STANDOFF_IN = 36; // initial guess for a 4x4 FC wall stand-back (auto-D replaces it after ~3 reads)

const orient = createOrientationTracker({ gravityZero: flagGravityZero });
const mapper = createPanArrayMapper({
  cols: 4,
  rows: 4,
  toteOrientation: flagFcDefaults ? '16Wx14H' : '14Wx16H',
  distanceIn: flagFcDefaults ? FC_START_STANDOFF_IN : 30,
  hfovDeg: 70.7,
  fcLabelDefaults: flagFcDefaults,
  autoDistanceFromLabel: flagAutoD,
  autoDEarlyFrac: 0.25, // sparse reads: move the 36 in start D after ONE read when it is >25% off (min 3 reads otherwise)
  onStandoffCommit: onStandoffCommit,
  conflictHysteresis: isOn('conflictHysteresis'),
  dupCheck: isOn('dupCheck'),
  nudgeDamp: isOn('nudgeDamp'),
  driftFromLabel: isOn('driftFromLabel'),
  panKalman: flagPanKalman,
  allocCleanup: flagAllocCleanup,
});
// auto-D / manual standoff change: the mapper has already moved D and the Zero anchor together and replayed the stored reads;
// here the orientation tracker takes the matching anchor correction so every later qRel is consistent with the new D.
let standoffEpoch = 0;
function onStandoffCommit(info) {
  standoffEpoch++;
  orient.preRotate(info.qCorr);
  if (lockCarry) resetLockCarry(lockCarry); // carried lock residuals were measured against the old D projection
  const d = info.newD;
  rngStandoff.value = String(Math.round(Math.max(Number(rngStandoff.min) || 14, Math.min(Number(rngStandoff.max) || 96, d))));
  lblStandoff.textContent = `${d.toFixed(1)} in (${info.source === 'auto' ? 'auto' : 'manual'})`;
}
// A10 (`slideMap`): close-range 8-12 in slide mapper paired with W13 optical flow
let slideModeActive = flagSlideMap;
let slideMapper = createSlideWallMapper({
  cols: mapper.cfg.cols,
  rows: mapper.cfg.rows,
  toteOrientation: mapper.cfg.toteOrientation,
  labelLenIn: mapper.cfg.labelLenIn,
  distanceIn: 10,
  startCorner: 'top-left',
});
let lastSlideFrameMs = 0;

// A6 (`autoZeroFromLabel`): state machine + undo snapshot
const autoZero = createAutoZeroStateMachine({
  expectedScanDeg: mapper.cfg.labelOrientation === 'picket' ? 0 : 90,
  labelLenIn: mapper.cfg.labelLenIn,
  codeSpanFrac: flagAutoD ? CODE_SPAN_FRAC : 1,
  minD: flagAutoD ? mapper.cfg.autoDMinIn : 6,
  maxD: flagAutoD ? mapper.cfg.autoDMaxIn : 45,
  trustSpan: flagAutoD,
});
let zeroUndoSnap = null;
let standMode = flagGravityZero ? 'in-front' : 'centre';
const recentRemapObs = [];

// GR3/AT4 (`tapeRecord`) + ZIG-36: shared tape panel (src/ui/tape-panel.js), mounted at boot
let tape = null;
const repairView = createRepairView();

// Sync B6 config inputs with active mapper config
selToteOrient.value = mapper.cfg.toteOrientation;
selLabelOrient.value = mapper.cfg.labelOrientation;
numLabelLen.value = String(mapper.cfg.labelLenIn);
numPayloadChars.value = String(mapper.cfg.payloadChars);
if (flagFcDefaults) {
  selLayout.value = '4x4-fc-16x14';
  rngStandoff.value = String(mapper.cfg.distanceIn);
  lblStandoff.textContent = flagAutoD ? `${mapper.cfg.distanceIn} in (start, auto)` : `${mapper.cfg.distanceIn} in (FC)`;
}
if (flagFastShutter || flagRowGuide) btnShutter.hidden = false;
if (flagArrayDim) btnDim.hidden = false;
if (flagSlideMap) {
  btnModeSlide.hidden = false;
  btnModeSlide.classList.add('active');
  btnModeSlide.textContent = 'Mode: Slide 8-12″';
}
if (flagAutoZero) btnAutoZero.hidden = false;
if (flagGravityZero) {
  btnStandMode.hidden = false;
  btnStandMode.textContent = 'Stand: In-Front';
}
if (flagFullBleed) btnFullBleed.hidden = false;
// Flag-gated extras live under "More controls"; open it when any of them is switched on.
if (moreControls && Array.from(moreControls.querySelectorAll('button')).some((b) => !b.hidden && b.id !== 'btn-cal2')) moreControls.open = true;
let arrayOverlayLevel = 'normal'; // 'normal' | 'dim' | 'min' (B3)
let fastShutterOn = false;
if (flagCamAlign) {
  videoEl.style.objectFit = 'contain';
  camStage.style.maxHeight = '62dvh';
}
if (flagGravityZero && typeof screen !== 'undefined' && screen.orientation) {
  screen.orientation.addEventListener('change', () => {
    orient.setScreenAngle(screen.orientation.angle || 0);
  });
}

// requirePrefixStrict stays off globally (index.html / harness must still read non-tsX
// payloads). On this FC tote page only, turn it on in-memory when the URL and
// localStorage have not set it, so pallet-sticker FPs are gated without leaking to
// the main scanner. ?flags=-requirePrefixStrict and ?flags=none still win.
applyTransientDefaults(['requirePrefixStrict']);

// Saved capture choice (resolution + frame orientation), UI only.
const CAM_PREF_KEY = 'dbc.cam';
function loadCamPrefs() {
  let res = DEFAULT_RES_PRESET;
  let orient = (typeof matchMedia === 'function' && matchMedia('(orientation: landscape)').matches) ? 'landscape' : 'portrait';
  try {
    const raw = JSON.parse(localStorage.getItem(CAM_PREF_KEY) || 'null');
    if (raw && RES_PRESETS[raw.res]) res = raw.res;
    if (raw && (raw.orient === 'portrait' || raw.orient === 'landscape')) orient = raw.orient;
  } catch {}
  return { res, orient };
}
function saveCamPrefs() {
  try { localStorage.setItem(CAM_PREF_KEY, JSON.stringify({ res: app.targetRes, orient: app.camOrient })); } catch {}
}

const worker = new Worker(new URL('../worker/scanner.worker.js', import.meta.url), { type: 'module' });


// Runtime state
const app = {
  running: false,
  cam: null,
  devices: [],
  deviceIndex: 0,
  targetRes: DEFAULT_RES_PRESET,
  camOrient: 'portrait', // wanted frame orientation; saved with the resolution in localStorage 'dbc.cam'
  torchOn: false,
  zoom: 1,
  frameW: 1280,
  frameH: 720,
  workerBusy: false,
  recycledBuffer: null,
  webcodecsBuf: null,
  useWebCodecs: typeof VideoFrame !== 'undefined',
  fallbackCanvas: null,
  fallbackCtx: null,
  frameId: 0,
  lastResult: null,
  startCorner: 'top-left', // 'top-left' | 'top-right' | 'center'
  cal2Step: 0, // 0 = idle, 1 = waiting for top start corner, 2 = waiting for opposite bottom corner
  blurGate: true,
  fpsCount: 0,
  fpsWindowStart: performance.now(),
  // Desktop manual drag simulation when no gyro exists
  manualPanDeg: 0,
  manualTiltDeg: 0,
  sweepStartMs: -1,
  sweepCompleteMs: -1,
  lastDebugUiMs: 0,
};

const qFrame = new Float64Array(4);
const anglesTmp = { panDeg: 0, tiltDeg: 0, rollDeg: 0 };
const pitchAnglesTmp = { panDeg: 0, tiltDeg: 0, rollDeg: 0 }; // P16 (`tiltScale`) pitch scratch
const workerHints = createWorkerHints(); // P11/P13 gyro-projected cell boxes (pre-allocated)
const qHint = new Float64Array(4);
let lockCarry = null; // P14 (`latticePredict`): gyro-carried lock positions + lattice fit
function getLockCarry() {
  if (!lockCarryMatches(lockCarry, mapper)) lockCarry = createLockCarry(mapper, motionPredict);
  return lockCarry;
}
const cellStateSnap = new Uint8Array(64); // B6/A9 zero-allocation cell snapshot scratch
const debugSnap = {
  decodeAnchor: { on: 0, errX: 0, errY: 0, errPx: 0 },
  blurGate: { on: 0, modules: 0, dps: 0, warn: 0, skip: 0 },
  lucky: { on: 0, decision: 0, sent: 0, deferred: 0, hopeless: 0, forced: 0, roiDropped: 0 },
  plate: { on: 0, stage: 0, locks: 0, rmsPx: 0, pitchPx: 0, assigned: 0, moved: 0, rejected: 0 },
  repair: { on: 0, attempted: 0, accepted: 0, ambiguous: 0, rejected: 0, skipped: 0, readsRepaired: 0, readsPlain: 0 },
  cropFollow: { on: 0, x: 0, y: 0, w: 0, h: 0, srcW: 0, srcH: 0 },
  hudStats: { on: 0, p95: 0, lockMs: 0, ppm: 0, speed: '', zoom: '', exp: '' },
  arWall: { on: 0, state: 'LOST' },
  arCompose: { on: 0, composeMs: 0 },
  theta: 0,
  agree: 0,
  wall: {
    visible: 0,
    rows: 4,
    cols: 4,
    states: cellStateSnap,
    sweepStartMs: -1,
    completeMs: -1,
    nowMs: 0,
  },
};
let debugPanel = null;

let debugPipelineView = null;
const DEBUG_UI_INTERVAL_MS = 200;
const pendingFrameTimes = new Map(); // frameId -> tFrameMs

function setBanner(msg, state = 'idle', tone = '') {
  statusText.textContent = msg;
  statusDot.dataset.state = state;
  camBanner.className = `cam-banner ${tone}`.trim();
}

function showToast(msg) {
  toastEl.textContent = msg;
  setTimeout(() => { if (toastEl.textContent === msg) toastEl.textContent = ''; }, 3000);
}

function updateStreamHud(width, height) {
  const w = width | 0;
  const h = height | 0;
  const hasSize = w > 0 && h > 0;
  // Before the camera starts, show only the requested preset — do not echo the
  // unused default frameW/frameH (1280x720) as if it were the live stream.
  const preset = app.targetRes || DEFAULT_RES_PRESET;
  if (hudStream) hudStream.textContent = hasSize ? formatGrantedRes(w, h) : preset;
  if (pipRes) pipRes.textContent = hasSize ? formatGrantedRes(w, h) : preset;
}

function ensureBuffers(w, h) {
  app.frameW = w;
  app.frameH = h;
  updateStreamHud(w, h);
  if (flagCamAlign) {
    camStage.style.aspectRatio = `${w} / ${h}`;
  } else {
    camHud.width = w;
    camHud.height = h;
  }
  app.recycledBuffer = new ArrayBuffer(w * h);
  app.fallbackCanvas = typeof OffscreenCanvas !== 'undefined'
    ? new OffscreenCanvas(w, h)
    : Object.assign(document.createElement('canvas'), { width: w, height: h });
  app.fallbackCtx = app.fallbackCanvas.getContext('2d', { willReadFrequently: true });
  worker.postMessage({ type: 'init', width: w, height: h, flags: toWorkerMask() });
}

const blurGateOut = { modules: 0, alongScanDps: 0, warn: 0, skip: 0 };
const blurGateParams = {
  wPanDps: 0,
  wPitchDps: 0,
  wRollDps: 0,
  scanAngleDeg: 90,
  exposureSec: 1 / 60,
  pxPerModule: 2.5,
  focalLengthPx: 1350,
  labelRadiusPx: 0,
};

function assessCurrentBlur(status) {
  if (!flagBlurGateV2) {
    const modules = (Math.abs(status.wPitchDps) * (Math.PI / 180) * mapper.stance.d * 0.004) / (mapper.cfg.labelLenIn / mapper.cfg.labelModules);
    blurGateOut.modules = modules;
    blurGateOut.alongScanDps = Math.abs(status.wPitchDps);
    blurGateOut.warn = modules > 0.8 ? 1 : 0;
    blurGateOut.skip = modules > 0.85 ? 1 : 0;
    return blurGateOut;
  }
  const expInfo = app.cam && app.cam.track ? getExposureInfo(app.cam.track) : null;
  const lastTheta = app.lastResult && app.lastResult.detected === 1 && typeof app.lastResult.thetaDeg === 'number'
    ? app.lastResult.thetaDeg
    : (mapper.cfg.labelOrientation === 'picket' ? 0 : 90);
  blurGateParams.wPanDps = status.wPanDps;
  blurGateParams.wPitchDps = status.wPitchDps;
  blurGateParams.wRollDps = status.wRollDps || 0;
  blurGateParams.scanAngleDeg = lastTheta;
  blurGateParams.exposureSec = sanitizeExposureSec((expInfo && expInfo.exposureTimeSec) || 0);
  blurGateParams.pxPerModule = pxPerModule({
    distanceIn: mapper.stance.d,
    hfovDeg: mapper.cfg.hfovDeg,
    zoom: mapper.cfg.zoom,
    widthPx: app.frameW,
    heightPx: app.frameH,
    labelLenIn: mapper.cfg.labelLenIn,
    modules: mapper.cfg.labelModules,
  });
  blurGateParams.focalLengthPx = mapper.getFocalLengthPx(app.frameW, app.frameH);
  return assessBlurGate(blurGateParams, blurGateOut);
}

function activeMapper() {
  return slideModeActive ? slideMapper : mapper;
}

function updateSummaryUi() {
  const m = activeMapper();
  const s = m.getSummary();
  if (s.complete && app.sweepCompleteMs < 0 && app.sweepStartMs >= 0) {
    app.sweepCompleteMs = performance.now();
  }
  mCells.textContent = `${s.readCount} / ${s.total}`;
  mCells.className = `metric-val ${s.complete ? 'good' : (s.conflictCount > 0 || s.missingCount > 0 ? 'warn' : 'accent')}`;
  btnCopyCsv.disabled = s.readCount === 0 && s.conflictCount === 0;
  if (pipCount) {
    pipCount.textContent = `${s.readCount}/${s.total}`;
    pipCount.classList.toggle('good', s.complete);
    pipCount.classList.toggle('warn', !s.complete && (s.conflictCount > 0 || s.missingCount > 0));
  }

  const unp = m.getUnplaced();
  if (unp.length > 0) {
    unplacedBox.hidden = false;
    unplacedBox.textContent = `Unplaced reads (${unp.length}): ` + unp.slice(-4).map((u) => u.payload).join(', ');
  } else {
    unplacedBox.hidden = true;
  }
}

// Worker decode result handler
worker.onmessage = (ev) => {
  const msg = ev.data;
  if (!msg || msg.type !== 'result') return;
  app.workerBusy = false;
  if (msg.buffer) {
    const retView = new Uint8Array(msg.buffer);
    // GR3/AT4 (`tapeRecord`) + ZIG-36: raw Y-plane + live quaternion/gyro snapshot to the shared tape panel
    if (tape && tape.isRecording()) {
      const stNow = orient.getStatus();
      const qNow = orient.getRelativeQuaternion();
      tape.offerFrame({
        msg,
        luma: retView,
        fps: Number.parseFloat(hudFps.textContent) || 0,
        sensorSample: {
          q: [qNow[0], qNow[1], qNow[2], qNow[3]],
          wPanDps: stNow.wPanDps,
          wPitchDps: stNow.wPitchDps,
          source: stNow.source,
        },
        extra: { distanceIn: Math.round(mapper.stance.d * 10) / 10, labelLenIn: mapper.cfg.labelLenIn },
      });
    }
    if (msg.buffer.byteLength === app.frameW * app.frameH) {
      app.recycledBuffer = msg.buffer;
    }
  }
  // C7 (`predictCrop`): back-project cropped detection coordinates into full-frame pixel space
  const cX = msg.cropX | 0;
  const cY = msg.cropY | 0;
  if (cX !== 0 || cY !== 0) {
    msg.roiX = (msg.roiX || 0) + cX;
    msg.roiY = (msg.roiY || 0) + cY;
    msg.roiCenterX = (msg.roiCenterX || 0) + cX;
    msg.roiCenterY = (msg.roiCenterY || 0) + cY;
    if (Array.isArray(msg.detections)) {
      msg.detections = msg.detections.map((d) => offsetDetectionByCrop(d, cX, cY));
    }
  }
  app.lastResult = msg;
  if (debugPanelWrap && debugPanelWrap.open && msg.debug && debugPipelineView) {
    renderDebugPipeline(debugPipelineView, msg, app.frameW, app.frameH);
  }
  mWorker.textContent = `${msg.tTotalMs.toFixed(1)} ms`;
  mWorker.className = `metric-val ${msg.tTotalMs <= 20 ? 'good' : 'warn'}`;

  const tFrameMs = pendingFrameTimes.get(msg.frameId) ?? performance.now();
  pendingFrameTimes.delete(msg.frameId);
  if (pendingFrameTimes.size > 16) pendingFrameTimes.clear();

  // Interpolate orientation quaternion at (tFrameMs - camSensorOffsetMs)
  orient.getQuaternionAt(tFrameMs - mapper.cfg.camSensorOffsetMs, qFrame);
  const stCur = orient.getStatus();

  // A10 (`slideMap`): integrate W13 optical flow + gyro de-rotation every frame
  if (slideModeActive) {
    const dtMs = lastSlideFrameMs > 0 ? Math.max(8, Math.min(250, tFrameMs - lastSlideFrameMs)) : 33;
    lastSlideFrameMs = tFrameMs;
    slideMapper.stepMotion({
      dtMs,
      flowDx: msg.flowDx || 0,
      flowDy: msg.flowDy || 0,
      flowConf: msg.flowConf || 0,
      gyroRadX: (stCur.wPitchDps || 0) * (Math.PI / 180),
      gyroRadY: (stCur.wPanDps || 0) * (Math.PI / 180),
      frameW: app.frameW,
      frameH: app.frameH,
    });
  }

  const dets = Array.isArray(msg.detections) && msg.detections.length > 0
    ? msg.detections
    : (msg.detected === 1 && msg.payload ? [msg] : []);
  noteRepairMessage(repairView, msg, dets); // R3 (`checksumRepair`) counters + repaired/plain read tally

  let gotNewCell = false;
  let frameEpoch = standoffEpoch;
  // AS2 (`plateSolve`): solve the lattice from the carried locks for this frame, then assign each read to a solved cell
  const plateOn = isOn('plateSolve') && isOn('latticePredict') && !slideModeActive && stCur.active && dets.length > 0;
  if (plateOn) {
    projectCells(workerHints, mapper, qFrame, app.frameW, app.frameH);
    plateSolve(plate, workerHints, getLockCarry(), tFrameMs, app.frameW, app.frameH);
    for (let k = 0; k < dets.length && k < plate.detU.length; k++) { plate.detU[k] = dets[k].roiCenterX; plate.detV[k] = dets[k].roiCenterY; }
    plateFrameCheck(plate, dets.length);
  }
  let detIdx = -1;
  for (const d of dets) {
    detIdx++;
    if (!d.payload) continue;

    // A6 (`autoZeroFromLabel`): evaluate square centred label when armed
    if (flagAutoZero && autoZero.isArmed()) {
      const setup = orient.getSetupInfo();
      const az = autoZero.evaluate({
        payload: d.payload,
        cx: d.roiCenterX,
        cy: d.roiCenterY,
        lenPx: d.roiMajorLen,
        thetaDeg: d.thetaDeg,
        frameW: app.frameW,
        frameH: app.frameH,
        focalLengthPx: mapper.getFocalLengthPx(app.frameW, app.frameH),
        currentDistanceIn: mapper.stance.d,
        wTotalDps: stCur.wTotalDps || 0,
        rollDeg: setup.rollDeg || 0,
      });
      if (az.triggered) {
        zeroUndoSnap = { px: mapper.stance.px, py: mapper.stance.py, d: mapper.stance.d, startCorner: app.startCorner };
        mapper.stance.d = az.estimatedDistanceIn; // D first, then Zero re-derives the aim anchor from it (atomic)
        mapper.cfg.distanceIn = az.estimatedDistanceIn;
        rngStandoff.value = String(Math.round(Math.max(Number(rngStandoff.min) || 14, Math.min(Number(rngStandoff.max) || 96, az.estimatedDistanceIn))));
        lblStandoff.textContent = `${az.estimatedDistanceIn} in (auto zero)`;
        applyZeroAtCorner(app.startCorner);
        btnAutoZero.classList.remove('active');
        btnAutoZero.textContent = 'Auto Zero';
        btnUndoZero.hidden = false;
        setBanner(`Zeroed on ${az.payload} (auto, D≈${az.estimatedDistanceIn}″)`, 'active', 'good');
        showToast(`Auto-zeroed on ${az.payload} (tap Undo Zero if off)`);
      }
    }

    if (slideModeActive) {
      const prevRead = slideMapper.getSummary().readCount;
      const res = slideMapper.addDetection({
        payload: d.payload,
        cx: d.roiCenterX,
        cy: d.roiCenterY,
        lenPx: d.roiMajorLen,
        frameW: app.frameW,
        frameH: app.frameH,
        prefixOk: d.prefixOk,
        tFrameMs,
      });
      if (res.placed && slideMapper.getSummary().readCount > prevRead) {
        gotNewCell = true;
      }
      continue;
    }

    let plateCell;
    const frameFlag = plateOn && detIdx < plate.detFlag.length ? plate.detFlag[detIdx] : 0;
    if (plateOn) {
      const a = plateAssign(plate, d.roiCenterX, d.roiCenterY);
      // off every solved cell, or off-lattice from the other labels in this frame and not on a solved cell: not this wall's
      if (a === -2 || (frameFlag === 2 && !plateLockOk(plate, -1, 1, 0))) { plate.nFrameInconsistent += a === -2 ? 0 : 1; continue; }
      if (a >= 0) plateCell = a;
    }
    mapper.getCellStateSnapshot(cellStateSnap);
    const res = mapper.addObservation(
      {
        plateCell,
        payload: d.payload,
        cx: d.roiCenterX,
        cy: d.roiCenterY,
        lenPx: d.roiMajorLen,
        lenIsCodeSpan: true, // worker `roiMajorLen` of a decoded label is its start->stop span (156/176 of the printed label)
        consensus: d.consensusCount,
        prefixOk: d.prefixOk,
        tFrameMs,
      },
      qFrame,
      app.frameW,
      app.frameH
    );
    if (standoffEpoch !== frameEpoch) {
      // auto-D just re-anchored Zero with a new D: this frame's later detections need the corrected quaternion
      frameEpoch = standoffEpoch;
      orient.getQuaternionAt(tFrameMs - mapper.cfg.camSensorOffsetMs, qFrame);
      if (plateOn) {
        projectCells(workerHints, mapper, qFrame, app.frameW, app.frameH);
        plateSolve(plate, workerHints, getLockCarry(), tFrameMs, app.frameW, app.frameH);
      }
    }
    if (res.placed && res.plateMoved) plate.nReassigned++;
    if (res.placed && cellStateSnap[res.cell.index] === 0) {
      gotNewCell = true;
    }
    // P14 (`latticePredict`): remember where this cell really was vs the gyro projection
    if (res.placed && res.cell.state === 'READ' && isOn('latticePredict') && (!plateOn || plateLockOk(plate, res.errIn, Math.min(mapper.cfg.pitchXIn, mapper.cfg.pitchYIn), frameFlag))) {
      projectCells(workerHints, mapper, qFrame, app.frameW, app.frameH);
      recordLockObservation(workerHints, getLockCarry(), res.cell.index, d.roiCenterX, d.roiCenterY, tFrameMs, d.x0, d.y0, d.x1, d.y1);
    }
    // A7 (`axisRemapAuto`): collect recent confident rays to auto-recover axis sign flips if mis-zeroed
    if (flagAxisRemapAuto && res.proj && res.proj.ok) {
      recentRemapObs.push({ rx: (res.proj.wx - mapper.stance.px) / Math.max(4, mapper.stance.d), ry: (res.proj.wy - mapper.stance.py) / Math.max(4, mapper.stance.d), wz: res.proj.wzIn });
      if (recentRemapObs.length > 8) recentRemapObs.shift();
      if (mapper.stance.stanceWarning && recentRemapObs.length >= 3) {
        const sol = solveAxisRemap(recentRemapObs, {
          dIn: mapper.stance.d,
          pitchXIn: mapper.cfg.pitchXIn,
          pitchYIn: mapper.cfg.pitchYIn,
          currentRemapId: mapper.cfg.axisRemapId || 0,
        });
        if (sol.improved) {
          mapper.updateConfig({ axisRemapId: sol.bestId });
          mapper.stance.stanceWarning = false;
          showToast(`Auto-fixed sensor axis remap (${sol.bestName})`);
        }
      }
    }
  }

  if (gotNewCell) {
    const summary = activeMapper().getSummary();
    beep(summary.complete ? 1560 : 1120, summary.complete ? 0.14 : 0.06);
    if (navigator.vibrate) navigator.vibrate(summary.complete ? [30, 40, 60] : 22);
  }
  updateSummaryUi();
};

// Draw camera overlay (green decode boxes + center aim reticle + row alignment bar)
function drawCameraHud(footprint, status) {
  let w;
  let h;
  let xform = null;
  let fm = null;
  if (flagOverlayAlign) {
    const sz = syncOverlayCanvasSize(camHud, videoEl);
    if (!sz.ok) return;
    camHudCtx.setTransform(sz.dpr, 0, 0, sz.dpr, 0, 0);
    camHudCtx.clearRect(0, 0, sz.cssW, sz.cssH);
    w = sz.cssW;
    h = sz.cssH;
    const real = readRealFrameSize(videoEl, app.cam ? app.cam.track : null, null, app.frameW, app.frameH);
    const fW = real.width || app.frameW;
    const fH = real.height || app.frameH;
    const cs = typeof getComputedStyle === 'function' ? getComputedStyle(videoEl).objectFit : 'cover';
    const fit = cs === 'contain' ? 'contain' : 'cover';
    fm = createFrameToScreenMapper({ frameW: fW, frameH: fH, cssW: sz.cssW, cssH: sz.cssH, fit });
  } else if (flagCamAlign) {
    const dpr = window.devicePixelRatio || 1;
    const cssW = camHud.clientWidth | 0;
    const cssH = camHud.clientHeight | 0;
    if (cssW <= 0 || cssH <= 0) return;
    const tw = Math.round(cssW * dpr);
    const th = Math.round(cssH * dpr);
    if (camHud.width !== tw || camHud.height !== th) {
      camHud.width = tw;
      camHud.height = th;
    }
    camHudCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    camHudCtx.clearRect(0, 0, cssW, cssH);
    w = cssW;
    h = cssH;
    xform = computeViewTransform(app.frameW, app.frameH, cssW, cssH, 'contain');
  } else {
    w = camHud.width;
    h = camHud.height;
    camHudCtx.setTransform(1, 0, 0, 1, 0, 0);
    camHudCtx.clearRect(0, 0, w, h);
  }

  // Subtle vertical label guide in center (mapped via mapFrameToScreen when overlayAlign ON)
  let gx;
  let gy;
  let guideW;
  let guideH;
  if (fm) {
    const fGuideH = fm.frameH * 0.44;
    const fGuideW = fGuideH / 1.75;
    const rg = fm.mapRectToScreen((fm.frameW - fGuideW) * 0.5, (fm.frameH - fGuideH) * 0.5, fGuideW, fGuideH);
    gx = rg.x;
    gy = rg.y;
    guideW = rg.w;
    guideH = rg.h;
  } else {
    const guideAspect = flagCamAlign ? 1.75 : 3;
    guideH = h * 0.44;
    guideW = guideH / guideAspect;
    gx = (w - guideW) * 0.5;
    gy = (h - guideH) * 0.5;
  }
  camHudCtx.strokeStyle = 'rgba(56, 189, 248, 0.55)';
  camHudCtx.lineWidth = Math.max(2, w / 480);
  camHudCtx.setLineDash([8, 6]);
  camHudCtx.strokeRect(gx, gy, guideW, guideH);
  camHudCtx.setLineDash([]);

  // Horizontal row-level guide line
  camHudCtx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
  camHudCtx.lineWidth = 1.5;
  camHudCtx.beginPath();
  if (fm) {
    const rl0 = fm.mapFrameToScreen(fm.frameW * 0.12, fm.frameH * 0.5);
    const rl1 = fm.mapFrameToScreen(fm.frameW * 0.88, fm.frameH * 0.5);
    camHudCtx.moveTo(rl0.x, rl0.y);
    camHudCtx.lineTo(rl1.x, rl1.y);
  } else {
    camHudCtx.moveTo(w * 0.12, h * 0.5);
    camHudCtx.lineTo(w * 0.88, h * 0.5);
  }
  camHudCtx.stroke();

  // Target cell badge near center crosshair (+ projected cell reticle in frame space when overlayAlign ON)
  if (footprint.targetCell) {
    if (fm && !slideModeActive) {
      const pred = mapper.predictLabelPixel(orient.getRelativeQuaternion(), footprint.targetCell.row, footprint.targetCell.col, fm.frameW, fm.frameH);
      if (pred.ok && pred.inFrame) {
        const pp = fm.mapFrameToScreen(pred.uPx, pred.vPx);
        camHudCtx.strokeStyle = 'rgba(56, 189, 248, 0.85)';
        camHudCtx.lineWidth = 1.5;
        camHudCtx.beginPath();
        camHudCtx.arc(pp.x, pp.y, 7, 0, Math.PI * 2);
        camHudCtx.stroke();
      }
    }
    const tag = `${footprint.targetCell.id}${footprint.targetCell.state === 'READ' ? ' ✓' : ''}`;
    const fs = Math.max(12, Math.round(w / 32));
    camHudCtx.font = `800 ${fs}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
    const tw = camHudCtx.measureText(tag).width;
    const badgeCenterX = gx + guideW * 0.5;
    camHudCtx.fillStyle = footprint.targetCell.state === 'READ'
      ? 'rgba(6, 40, 24, 0.85)'
      : 'rgba(15, 23, 42, 0.82)';
    camHudCtx.fillRect(badgeCenterX - tw * 0.5 - 8, gy - fs - 12, tw + 16, fs + 8);
    camHudCtx.fillStyle = footprint.targetCell.state === 'READ' ? '#86efac' : '#7dd3fc';
    camHudCtx.fillText(tag, badgeCenterX - tw * 0.5, gy - 8);
  }

  // Decoded barcode boxes (+ scanlines & raw RoI fallback mapped via mapFrameToScreen when overlayAlign ON)
  const msg = app.lastResult;
  if (msg) {
    const dets = Array.isArray(msg.detections) && msg.detections.length > 0
      ? msg.detections
      : (msg.detected === 1 && msg.payload ? [msg] : []);
    const fs = Math.max(11, Math.round(w / 42));
    camHudCtx.font = `700 ${fs}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
    for (const d of dets) {
      const box = fm
        ? fm.mapRectToScreen(d.roiX, d.roiY, d.roiW, d.roiH)
        : (xform
            ? mapRectToHud({ x: d.roiX, y: d.roiY, w: d.roiW, h: d.roiH }, xform)
            : { x: d.roiX, y: d.roiY, w: d.roiW, h: d.roiH });
      camHudCtx.strokeStyle = '#22c55e';
      camHudCtx.lineWidth = Math.max(2.5, w / 360);
      camHudCtx.strokeRect(box.x, box.y, box.w, box.h);

      if (fm) {
        const rad = ((d.thetaDeg || 0) * Math.PI) / 180;
        const halfLen = Math.max(24, (d.roiMajorLen || 60) * 0.5);
        const fx0 = d.x0 !== undefined ? d.x0 : (d.roiCenterX - Math.cos(rad) * halfLen);
        const fy0 = d.y0 !== undefined ? d.y0 : (d.roiCenterY - Math.sin(rad) * halfLen);
        const fx1 = d.x1 !== undefined ? d.x1 : (d.roiCenterX + Math.cos(rad) * halfLen);
        const fy1 = d.y1 !== undefined ? d.y1 : (d.roiCenterY + Math.sin(rad) * halfLen);
        const s0 = fm.mapFrameToScreen(fx0, fy0);
        const s1 = fm.mapFrameToScreen(fx1, fy1);
        camHudCtx.strokeStyle = '#ff33cc';
        camHudCtx.lineWidth = 2;
        camHudCtx.beginPath();
        camHudCtx.moveTo(s0.x, s0.y);
        camHudCtx.lineTo(s1.x, s1.y);
        camHudCtx.stroke();
      }

      const tw = camHudCtx.measureText(d.payload).width;
      const bx = Math.max(4, Math.min(w - tw - 10, box.x));
      const by = Math.max(fs + 8, box.y - 4);
      camHudCtx.fillStyle = 'rgba(6, 40, 24, 0.90)';
      camHudCtx.fillRect(bx, by - fs - 4, tw + 10, fs + 8);
      camHudCtx.fillStyle = '#86efac';
      camHudCtx.fillText(d.payload, bx + 5, by - 2);
      // R3 (`checksumRepair`): amber R1 (single-erasure) / R2 (list decode) badge on repaired reads
      if ((d.repaired | 0) !== 0) drawRepairMarker(camHudCtx, box.x + box.w, box.y, d.repaired | 0, fs);
    }

    if (fm && dets.length === 0 && msg.roiConfidence >= 0.55 && msg.roiW > 0 && msg.roiH > 0) {
      const rBox = fm.mapRectToScreen(msg.roiX, msg.roiY, msg.roiW, msg.roiH);
      camHudCtx.strokeStyle = '#38bdf8';
      camHudCtx.lineWidth = 2;
      camHudCtx.strokeRect(rBox.x, rBox.y, rBox.w, rBox.h);
    }
  }

  // B5 (`rowGuide`): sideways row-sweep guidance cue for ladder labels (or vertical for picket)
  if (flagRowGuide && arrayOverlayLevel !== 'min') {
    const curRow = footprint.targetCell ? footprint.targetCell.row : 0;
    const rowDir = (curRow % 2 === 0)
      ? (app.startCorner === 'top-right' ? -1 : 1)
      : (app.startCorner === 'top-right' ? 1 : -1);
    const arrow = mapper.cfg.labelOrientation === 'picket'
      ? '↕ Sweep along column'
      : (rowDir > 0 ? '→ Sweep right along row, step down' : '← Sweep left along row, step down');
    const fsCue = Math.max(11, Math.round(w / 42));
    camHudCtx.font = `700 ${fsCue}px system-ui, -apple-system, sans-serif`;
    const cueW = camHudCtx.measureText(arrow).width;
    camHudCtx.fillStyle = 'rgba(15, 23, 42, 0.78)';
    camHudCtx.fillRect(w * 0.5 - cueW * 0.5 - 8, h - fsCue - 16, cueW + 16, fsCue + 10);
    camHudCtx.fillStyle = '#38bdf8';
    camHudCtx.fillText(arrow, w * 0.5 - cueW * 0.5, h - 10);
  }

  // Along-scan motion-blur warning tint on border (B5 uses crisp red tint when rowGuide is ON)
  const blur = assessCurrentBlur(status);
  if (app.blurGate && blur.warn) {
    camHudCtx.strokeStyle = flagRowGuide ? 'rgba(239, 68, 68, 0.85)' : 'rgba(245, 158, 11, 0.85)';
    camHudCtx.lineWidth = Math.max(5, w / 160);
    camHudCtx.strokeRect(3, 3, w - 6, h - 6);
  }
}

// Draw interactive Array Wall canvas with live projected camera FOV quad & aim reticle
// Draw the 4x4 wall (cell state, optional labels, live FOV quad & aim reticle)
// onto either the full array canvas or the compact camera-corner HUD.
function drawWallGrid(ctx, cw, ch, footprint, compact) {
  const cols = mapper.cfg.cols;
  const rows = mapper.cfg.rows;
  const wallW = cols * mapper.cfg.pitchXIn;
  const wallH = rows * mapper.cfg.pitchYIn;
  const pad = compact
    ? Math.max(3, Math.round(Math.min(cw, ch) * 0.04))
    : Math.min(26, Math.round(Math.min(cw, ch) * 0.06));
  const scale = Math.min((cw - pad * 2) / wallW, (ch - pad * 2) / wallH);
  const originX = cw * 0.5;
  const originY = ch * 0.5;
  const inset = compact ? 1 : 3;
  const idFont = compact
    ? '800 8px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
    : '800 13px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

  const toX = (wx) => originX + wx * scale;
  const toY = (wy) => originY - wy * scale;

  const cells = slideModeActive ? slideMapper.getCells() : mapper.getCells();
  const slideCenterX = (cols - 1) * 0.5 * mapper.cfg.pitchXIn;
  const slideCenterY = -((rows - 1) * 0.5 * mapper.cfg.pitchYIn);
  for (const c of cells) {
    const wxCell = slideModeActive ? (c.cx - slideCenterX) : c.cx;
    const wyCell = slideModeActive ? (c.cy - slideCenterY) : c.cy;
    const x0 = toX(wxCell - mapper.cfg.pitchXIn * 0.5);
    const y0 = toY(wyCell + mapper.cfg.pitchYIn * 0.5);
    const tw = mapper.cfg.pitchXIn * scale;
    const th = mapper.cfg.pitchYIn * scale;

    const isAimed = !slideModeActive && footprint.targetCell && footprint.targetCell.index === c.index;
    let fill = '#131d31';
    let stroke = 'rgba(148, 163, 184, 0.30)';
    if (c.state === 'READ') {
      fill = 'rgba(22, 163, 74, 0.28)';
      stroke = '#22c55e';
    } else if (c.state === 'CONFLICT') {
      fill = 'rgba(239, 68, 68, 0.28)';
      stroke = '#ef4444';
    } else if (c.state === 'LOW_CONF' || c.state === 'MISSING') {
      fill = 'rgba(245, 158, 11, 0.28)';
      stroke = '#f59e0b';
    }

    ctx.fillStyle = fill;
    ctx.fillRect(x0 + inset, y0 + inset, tw - inset * 2, th - inset * 2);
    ctx.strokeStyle = isAimed ? '#38bdf8' : stroke;
    ctx.lineWidth = isAimed ? (compact ? 2 : 3) : (compact ? 1 : 1.5);
    ctx.strokeRect(x0 + inset, y0 + inset, tw - inset * 2, th - inset * 2);

    if (!compact) {
      // Centered vertical barcode icon (proportional to 2x6 in)
      const bw = Math.max(8, (2 / 14) * tw);
      const bh = Math.max(20, (6 / 16) * th);
      const bx = x0 + (tw - bw) * 0.5;
      const by = y0 + (th - bh) * 0.5;
      ctx.fillStyle = c.state === 'READ' ? 'rgba(134, 239, 172, 0.45)' : 'rgba(226, 232, 240, 0.16)';
      ctx.fillRect(bx, by, bw, bh);
    }

    ctx.fillStyle = isAimed ? '#7dd3fc' : '#cbd5e1';
    if (compact) {
      ctx.font = '800 8px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
      ctx.textAlign = 'center';
      ctx.fillText(String(c.row + 1) + String(c.col + 1), x0 + tw * 0.5, y0 + Math.min(10, th * 0.42));
      ctx.textAlign = 'left';
    } else {
      ctx.font = idFont;
      ctx.textAlign = 'left';
      ctx.fillText(c.id, x0 + 9, y0 + 20);
    }

    const isStartCell =
      (app.startCorner === 'top-left' && c.row === 0 && c.col === 0) ||
      (app.startCorner === 'top-right' && c.row === 0 && c.col === cols - 1);
    if (isStartCell) {
      if (compact) {
        ctx.fillStyle = '#38bdf8';
        ctx.fillRect(x0 + tw - 7, y0 + 2, 5, 5);
      } else {
        ctx.font = '800 9px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
        ctx.fillStyle = '#38bdf8';
        ctx.textAlign = 'right';
        ctx.fillText('ZERO', x0 + tw - 8, y0 + 18);
        ctx.textAlign = 'left';
      }
    }

    if (!compact) {
      ctx.textAlign = 'center';
      if (c.payload) {
        const shortP = c.payload.length > 13 ? '…' + c.payload.slice(-12) : c.payload;
        ctx.font = '700 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
        ctx.fillStyle = c.state === 'CONFLICT' ? '#fde68a' : '#86efac';
        ctx.fillText(shortP, x0 + tw * 0.5, y0 + th - 11);
      } else {
        ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
        ctx.fillStyle = '#475569';
        ctx.fillText('empty', x0 + tw * 0.5, y0 + th - 11);
      }
    }
  }
  ctx.textAlign = 'left';

  if (footprint.ok && footprint.corners && footprint.corners.length >= 4) {
    let cornersOk = 1;
    for (let i = 0; i < 4; i++) {
      if (!footprint.corners[i] || !footprint.corners[i].ok) { cornersOk = 0; break; }
    }
    if (cornersOk) {
      ctx.beginPath();
      for (let i = 0; i < 4; i++) {
        const px = toX(footprint.corners[i].wx);
        const py = toY(footprint.corners[i].wy);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fillStyle = 'rgba(56, 189, 248, 0.16)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.9)';
      ctx.lineWidth = compact ? 1.5 : 2;
      ctx.stroke();
    }
  }

  if (footprint.ok) {
    const ax = toX(footprint.center.wx);
    const ay = toY(footprint.center.wy);
    const arm = compact ? 7 : 15;
    const rad = compact ? 4 : 8;
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = compact ? 1.5 : 2.5;
    ctx.beginPath();
    ctx.arc(ax, ay, rad, 0, Math.PI * 2);
    ctx.moveTo(ax - arm, ay); ctx.lineTo(ax + arm, ay);
    ctx.moveTo(ax, ay - arm); ctx.lineTo(ax, ay + arm);
    ctx.stroke();
  }

  return { scale, originX, originY };
}

function drawArrayCanvas(footprint) {
  let cw;
  let ch;
  if (flagOverlayAlign) {
    const sz = syncOverlayCanvasSize(arrayCanvas, arrayCanvas);
    if (!sz.ok) return;
    arrayCtx.setTransform(sz.dpr, 0, 0, sz.dpr, 0, 0);
    cw = sz.cssW;
    ch = sz.cssH;
    arrayCtx.clearRect(0, 0, cw, ch);
  } else {
    arrayCtx.setTransform(1, 0, 0, 1, 0, 0);
    cw = arrayCanvas.width;
    ch = arrayCanvas.height;
    arrayCtx.clearRect(0, 0, cw, ch);
  }

  const geom = drawWallGrid(arrayCtx, cw, ch, footprint, false);
  // Save coordinate transform for tap-to-anchor hit testing
  arrayCanvas._geom = { scale: geom.scale, originX: geom.originX, originY: geom.originY, cssCoords: flagOverlayAlign };
}

function syncPipCanvasSize() {
  if (!pipCanvas || !pipCtx) return null;
  const cssW = pipCanvas.clientWidth || 136;
  const cssH = pipCanvas.clientHeight || Math.round(cssW * 13 / 14);
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const bw = Math.max(1, Math.round(cssW * dpr));
  const bh = Math.max(1, Math.round(cssH * dpr));
  if (pipCanvas.width !== bw || pipCanvas.height !== bh) {
    pipCanvas.width = bw;
    pipCanvas.height = bh;
  }
  pipCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { cssW, cssH };
}

function drawPipHud(footprint) {
  if (!arrayPip || arrayPip.hidden) return;
  if (pipAim) {
    if (slideModeActive) {
      pipAim.textContent = 'Slide';
    } else if (footprint.targetCell) {
      pipAim.textContent = 'Aim: ' + footprint.targetCell.id;
    } else if (footprint.ok) {
      pipAim.textContent = 'Aim: off-grid';
    } else {
      pipAim.textContent = 'Aim: --';
    }
  }
  if (arrayPip.classList.contains('collapsed') || !pipCtx) return;
  const sz = syncPipCanvasSize();
  if (!sz) return;
  pipCtx.clearRect(0, 0, sz.cssW, sz.cssH);
  drawWallGrid(pipCtx, sz.cssW, sz.cssH, footprint, true);
}

function setPipCollapsed(collapsed) {
  if (!arrayPip || !btnPipToggle) return;
  arrayPip.classList.toggle('collapsed', collapsed);
  btnPipToggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  btnPipToggle.textContent = collapsed ? '\u25b8' : '\u25be';
  btnPipToggle.title = collapsed ? 'Expand wall grid' : 'Collapse wall grid';
}

// Luma extraction & worker dispatch
async function extractAndSendFrame(tFrameMs) {
  if (!app.running || app.workerBusy || !app.recycledBuffer || videoEl.readyState < 2) return;

  // Along-scan blur guard: skip decoding frames during rapid along-scan motion
  const st = orient.getStatus();
  const blur = assessCurrentBlur(st);
  if (isOn('luckyFrames')) {
    // AS1: lucky frames replace the fixed skip; defer only when a sharper frame is predicted (bounded)
    luckyUpdateRate(lucky, blur.alongScanDps, tFrameMs);
    const dec = luckyFrameDecision(lucky, blur.modules);
    if (app.blurGate && (dec === 1 || dec === 2)) return;
  } else if (app.blurGate && blur.skip) return;

  // Re-read real live frame dimensions each frame (handles portrait 1080x1920 / 1080x2400 & rotations)
  if (flagOverlayAlign) {
    const real = readRealFrameSize(videoEl, app.cam ? app.cam.track : null, null, app.frameW, app.frameH);
    if (real.width > 0 && real.height > 0 && (real.width !== app.frameW || real.height !== app.frameH)) {
      ensureBuffers(real.width, real.height);
    }
  }

  app.workerBusy = true;
  const w = app.frameW;
  const h = app.frameH;
  let sendW = w;
  let sendH = h;
  let cropX = 0;
  let cropY = 0;
  let cropRect = null;

  // C7 (`predictCrop`): crop predicted next cell from high-res/4K frame when prediction is fresh & in-frame
  if (flagPredictCrop && !slideModeActive && Math.max(w, h) >= 1920) {
    const qNow = orient.getRelativeQuaternion();
    const fp = mapper.getCameraFootprint(qNow, w, h);
    if (fp.targetCell) {
      const pred = mapper.predictLabelPixel(qNow, fp.targetCell.row, fp.targetCell.col, w, h);
      const cropSol = computePredictedLabelCrop(pred, w, h, { quatAgeMs: 20 });
      if (!cropSol.fallback && cropSol.rect) {
        cropRect = cropSol.rect;
        cropX = cropRect.x;
        cropY = cropRect.y;
        sendW = cropRect.width;
        sendH = cropRect.height;
      }
    }
  }

  const sendBuf = cropRect ? new ArrayBuffer(sendW * sendH) : app.recycledBuffer;
  const outLuma = new Uint8Array(sendBuf);
  const t0 = performance.now();
  let copied = false;

  if (app.useWebCodecs) {
    let vf = null;
    try {
      vf = new VideoFrame(videoEl);
      if (!vf.format || !YUV_Y_FIRST_FORMATS.has(vf.format)) {
        app.useWebCodecs = false;
      } else {
        if (flagOverlayAlign && !cropRect) {
          const vfSize = readRealFrameSize(videoEl, null, vf, w, h);
          if (vfSize.width > 0 && vfSize.height > 0 && (vfSize.width !== w || vfSize.height !== h)) {
            ensureBuffers(vfSize.width, vfSize.height);
            app.workerBusy = false;
            return;
          }
        }
        const copyOpts = cropRect ? { rect: cropRect } : undefined;
        const allocSize = copyOpts ? vf.allocationSize(copyOpts) : vf.allocationSize();
        if (!app.webcodecsBuf || app.webcodecsBuf.byteLength < allocSize) {
          app.webcodecsBuf = new Uint8Array(allocSize);
        }
        const layouts = copyOpts ? await vf.copyTo(app.webcodecsBuf, copyOpts) : await vf.copyTo(app.webcodecsBuf);
        const stride = layouts[0].stride;
        const off = layouts[0].offset;
        if (stride === sendW && off === 0) {
          outLuma.set(app.webcodecsBuf.subarray(0, sendW * sendH));
        } else {
          for (let y = 0; y < sendH; y++) {
            const srcOff = off + y * stride;
            outLuma.set(app.webcodecsBuf.subarray(srcOff, srcOff + sendW), y * sendW);
          }
        }
        copied = true;
      }
    } catch {
      if (cropRect) {
        // Fall back cleanly to full-frame Canvas if rect copyTo rejected
        cropRect = null;
        cropX = 0;
        cropY = 0;
        sendW = w;
        sendH = h;
      } else {
        app.useWebCodecs = false;
      }
    } finally {
      if (vf) vf.close();
    }
  }

  if (!copied) {
    if (cropRect) {
      app.fallbackCtx.drawImage(videoEl, cropX, cropY, sendW, sendH, 0, 0, sendW, sendH);
    } else {
      app.fallbackCtx.drawImage(videoEl, 0, 0, w, h);
    }
    const rgba = app.fallbackCtx.getImageData(0, 0, sendW, sendH).data;
    const dstFallback = cropRect ? outLuma : new Uint8Array(app.recycledBuffer);
    for (let i = 0, j = 0; i < sendW * sendH; i++, j += 4) {
      dstFallback[i] = (77 * rgba[j] + 150 * rgba[j + 1] + 29 * rgba[j + 2]) >> 8;
    }
  }

  const tCaptureMs = performance.now() - t0;
  const buf = cropRect ? sendBuf : app.recycledBuffer;
  if (!cropRect) app.recycledBuffer = null;
  app.frameId++;
  pendingFrameTimes.set(app.frameId, tFrameMs);
  let workerMask = toWorkerMask();
  if (slideModeActive) workerMask |= WORKER_FLAG_BITS.flowOn;
  // P16 (`tiltScale`): camera pitch vs the wall normal, so the worker can scale module width by cos(pitch)
  let pitchRad;
  if ((workerMask & WORKER_FLAG_BITS.tiltScale) !== 0 && st.active) {
    extractPanTiltRollDeg(orient.getRelativeQuaternion(), pitchAnglesTmp);
    pitchRad = pitchAnglesTmp.tiltDeg * (Math.PI / 180);
  }
  // P11 (`predictRoi`) / P13 (`skipLocked`): gyro-projected boxes for unread cells (decode first) and
  // READ cells (skip in Top-K). Full-frame coordinates only, so not sent for predictCrop crops.
  // P14 (`latticePredict`): unread-cell boxes from locks carried ~1 s by the gyro (implies predictRoi)
  const wantLattice = isOn('latticePredict');
  if (wantLattice) workerMask |= WORKER_FLAG_BITS.predictRoi;
  const wantPred = (workerMask & WORKER_FLAG_BITS.predictRoi) !== 0;
  const wantLocked = (workerMask & WORKER_FLAG_BITS.skipLocked) !== 0;
  let predictedRois;
  let predictedRoiCount;
  let lockedRects;
  let lockedRectCount;
  if (wantPred || wantLocked) {
    predictedRoiCount = 0;
    lockedRectCount = 0;
    if (st.active && !slideModeActive && !cropRect) {
      orient.getQuaternionAt(tFrameMs - mapper.cfg.camSensorOffsetMs, qHint);
      projectCells(workerHints, mapper, qHint, w, h);
      mapper.getCellStateSnapshot(cellStateSnap);
      if (wantPred) {
        if (wantLattice) getLockCarry().planeRefine = isOn('planeRefine'); // P19
        predictedRoiCount = wantLattice
          ? fillCarriedRois(workerHints, getLockCarry(), mapper, cellStateSnap, tFrameMs, w, h)
          : fillPredictedRois(workerHints, mapper, cellStateSnap, w, h);
        if (predictedRoiCount > 0 && isOn('luckyFrames')) {
          // AS1: per-box across-bar smear; drop hopeless boxes (unless leaving frame), sharpest first
          luckyParams.wPanDps = st.wPanDps || 0;
          luckyParams.wPitchDps = st.wPitchDps || 0;
          luckyParams.wRollDps = st.wRollDps || 0;
          luckyParams.exposureSec = flagBlurGateV2 ? blurGateParams.exposureSec : BLUR_ASSUMED_EXPOSURE_SEC;
          luckyParams.focalLengthPx = mapper.getFocalLengthPx(w, h);
          luckyParams.frameW = w;
          luckyParams.frameH = h;
          luckyParams.labelModules = mapper.cfg.labelModules || 176;
          predictedRoiCount = luckyFilterRois(lucky, workerHints.predRects, predictedRoiCount, luckyParams);
        }
        if (predictedRoiCount > 0) predictedRois = workerHints.predRects;
      }
      if (wantLocked) {
        lockedRectCount = fillLockedRects(workerHints, mapper, cellStateSnap, w, h);
        if (lockedRectCount > 0) lockedRects = workerHints.lockedRects;
      }
    }
  }
  worker.postMessage(
    {
      type: 'frame',
      frameId: app.frameId,
      tFrameMs,
      flags: workerMask,
      pitchRad,
      predictedRois,
      predictedRoiCount,
      lockedRects,
      lockedRectCount,
      vertical: isOn('verticalMode') ? 1 : 0,
      cropX,
      cropY,
      width: sendW,
      height: sendH,
      byteOffset: 0,
      tCaptureMs,
      multi: true,
      debug: !!(debugPanelWrap && debugPanelWrap.open),
      // ZIG-36 (`tapeCompact`): ask for Stage 1 cluster boxes only while a compact tape records
      tapeRois: tape ? tape.wantsRois() : false,
      buffer: buf,
    },
    [buf]
  );
}

function scheduleVideoPump() {
  if (!app.running) return;
  if (typeof videoEl.requestVideoFrameCallback === 'function') {
    videoEl.requestVideoFrameCallback((now, metadata) => {
      const ts = (metadata && metadata.captureTime) || now;
      extractAndSendFrame(ts);
      app.fpsCount++;
      if (now - app.fpsWindowStart >= 500) {
        const fps = (app.fpsCount * 1000) / (now - app.fpsWindowStart);
        hudFps.textContent = `${fps.toFixed(0)} fps`;
        app.fpsCount = 0;
        app.fpsWindowStart = now;
      }
      scheduleVideoPump();
    });
  } else {
    requestAnimationFrame((now) => {
      extractAndSendFrame(now);
      scheduleVideoPump();
    });
  }
}

// Smooth 60 Hz UI / orientation reticle loop (independent of camera fps)
function uiLoop() {
  const qRel = orient.getRelativeQuaternion();
  const st = orient.getStatus();
  extractPanTiltRollDeg(qRel, anglesTmp);

  const footprint = mapper.getCameraFootprint(qRel, app.frameW, app.frameH);
  drawArrayCanvas(footprint);
  drawPipHud(footprint);
  drawCameraHud(footprint, st);

  mAngles.textContent = `${anglesTmp.panDeg.toFixed(0)}° / ${anglesTmp.tiltDeg.toFixed(0)}°`;
  const absPan = Math.abs(st.wPanDps);
  mRate.textContent = `${absPan.toFixed(0)} °/s`;
  mRate.className = `metric-val ${absPan > 40 ? 'warn' : ''}`;

  if (slideModeActive) {
    const ts = slideMapper.getTrackingState();
    mSensor.textContent = `${ts.trackingState} (${ts.fallbackTier})`;
    mDist.textContent = `${Math.round(slideMapper.pose.d)}″ · Slide`;
    aimCellLabel.textContent = `Slide pose: (${slideMapper.pose.x.toFixed(1)}″, ${slideMapper.pose.y.toFixed(1)}″) · ${ts.trackingState}`;
  } else {
    mSensor.textContent = st.active ? `${st.source === 'RelativeOrientationSensor' ? 'RelOrient' : st.source} ${st.measuredHz.toFixed(0)}Hz` : st.source;
    mDist.textContent = `${Math.round(mapper.stance.d)}″ · ${app.zoom.toFixed(1)}×`;

    if (footprint.targetCell) {
      aimCellLabel.textContent = `Aim: ${footprint.targetCell.id} (${footprint.center.wx.toFixed(1)}″, ${footprint.center.wy.toFixed(1)}″)`;
    } else {
      aimCellLabel.textContent = `Aim: off-grid (${footprint.center.wx.toFixed(1)}″, ${footprint.center.wy.toFixed(1)}″)`;
    }
  }

  if (mapper.stance.stanceWarning && app.running && app.cal2Step === 0) {
    setBanner('Large stance shift detected — tap a cell on the grid to re-anchor', 'cal', 'warn');
  }

  maybeUpdateDebugPanel(performance.now());
  requestAnimationFrame(uiLoop);
}

async function openCameraStream(deviceId = null) {
  if (app.cam) {
    stopCamera(app.cam.stream);
    app.cam = null;
  }
  // Ask for the long edge on the width first (what Android Chrome has always been given); the
  // granted frame decides the real orientation, so if it is not the wanted one, ask once more swapped.
  const req = resPresetSize(app.targetRes);
  let reqW = req.width;
  let reqH = req.height;
  updateStreamHud(0, 0);
  setGrantedText('requesting ' + app.targetRes + '\u2026', false);

  // Unlock PTZ zoom permission on Chrome Android if not already granted
  if (!deviceId) {
    try {
      const probe = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, zoom: true },
        audio: false,
      });
      stopCamera(probe);
    } catch {}
  }

  const camOpts = () => ({
    deviceId,
    width: reqW,
    height: reqH,
    lock30fps: isOn('lock30fps'),
    fastShutter: flagFastShutter,
  });
  let cam = await startCamera(videoEl, camOpts());
  const wantsPortrait = app.camOrient === 'portrait';
  if ((cam.height > cam.width) !== wantsPortrait) {
    const firstW = reqW;
    const firstH = reqH;
    reqW = firstH;
    reqH = firstW;
    stopCamera(cam.stream);
    let second = null;
    try { second = await startCamera(videoEl, camOpts()); } catch { second = null; }
    if (second && (second.height > second.width) === wantsPortrait) {
      cam = second;
    } else {
      // The swapped ask did not give the wanted orientation either: keep the first, better-sized ask.
      if (second) stopCamera(second.stream);
      reqW = firstW;
      reqH = firstH;
      cam = await startCamera(videoEl, camOpts());
    }
  }
  app.cam = cam;
  {
    const g = describeGrant(app.targetRes, cam.width, cam.height);
    const orientNote = (cam.height > cam.width) === (app.camOrient === 'portrait') ? '' : ' (device chose this orientation)';
    setGrantedText(g.text + orientNote, !g.ok || orientNote !== '');
  }
  app.torchOn = false;
  btnTorch.disabled = !cam.hasTorch;
  btnTorch.classList.remove('active');
  btnTorch.textContent = 'Torch';

  // Configure zoom slider if camera HAL exposes zoom
  const zCap = cam.capabilities && cam.capabilities.zoom;
  if (zCap && typeof zCap.max === 'number' && zCap.max > zCap.min) {
    zoomRow.hidden = false;
    rngZoom.min = String(zCap.min);
    rngZoom.max = String(Math.min(zCap.max, 6));
    rngZoom.step = String(zCap.step || 0.1);
    app.zoom = cam.settings.zoom || zCap.min || 1;
    rngZoom.value = String(app.zoom);
    lblZoom.textContent = `${app.zoom.toFixed(1)}×`;
    mapper.updateConfig({ zoom: app.zoom });
  } else {
    zoomRow.hidden = true;
    app.zoom = 1;
    mapper.updateConfig({ zoom: 1 });
  }

  ensureBuffers(cam.width, cam.height);

  // Populate rear camera switcher (prefer camera 0 main AF+torch over ultrawide camera 2 on A53)
  const allDevs = await listVideoDevices();
  const rear = pickBackCameras(allDevs);
  app.devices = rear.length > 0 ? rear : allDevs;
  if (app.devices.length > 1) {
    btnSwitchCam.hidden = false;
    const curId = cam.settings && cam.settings.deviceId;
    const idx = app.devices.findIndex((d) => d.deviceId === curId);
    if (idx >= 0) app.deviceIndex = idx;
  }
  // If `fastShutter` flag is on and manual exposure is supported, enable button state
  if (flagFastShutter) {
    const expInfo = getExposureInfo(cam.track);
    btnShutter.disabled = !expInfo.supported;
    fastShutterOn = false;
    btnShutter.classList.remove('active');
    btnShutter.textContent = expInfo.manualSupported ? 'Fast 1/500s' : 'Auto Exp';
  }
}

function updateStartCornerButtons() {
  const cols = mapper.cfg.cols;
  btnZeroTL.textContent = 'Zero TL (R1C1)';
  btnZeroTR.textContent = `Zero TR (R1C${cols})`;
  btnZeroTL.classList.toggle('active', app.startCorner === 'top-left');
  btnZeroTR.classList.toggle('active', app.startCorner === 'top-right');
  btnZeroCenter.classList.toggle('active', app.startCorner === 'center');
}

function getStartCornerName(corner = app.startCorner) {
  const cols = mapper.cfg.cols;
  if (corner === 'top-left') return 'Top-Left (R1C1)';
  if (corner === 'top-right') return `Top-Right (R1C${cols})`;
  return 'Center';
}

function applyZeroAtCorner(corner) {
  app.startCorner = corner;
  if (lockCarry) resetLockCarry(lockCarry);
  updateStartCornerButtons();
  const aim = mapper.getStartCornerAim(corner);
  mapper.stance.px = 0;
  mapper.stance.py = 0;
  mapper.stance.stanceWarning = false;

  if (orient.getStatus().active) {
    if (flagGravityZero && standMode === 'in-front') {
      const setup = orient.getSetupInfo();
      const row = corner === 'center' ? null : 0;
      const col = corner === 'top-left' ? 0 : (corner === 'top-right' ? mapper.cfg.cols - 1 : null);
      orient.zeroYawOnly(0);
      mapper.setInFrontStanceForCell(row, col, setup.pitchDeg);
    } else {
      orient.zeroToQuaternion(aim.quat);
    }
  } else {
    app.manualPanDeg = aim.panDeg;
    app.manualTiltDeg = aim.tiltDeg;
    orient.setManualPanTilt(aim.panDeg, aim.tiltDeg, 0);
  }
  {
    // tell the mapper what this Zero meant so a later D change moves the anchor with D
    const aRow = corner === 'center' ? null : 0;
    const aCol = corner === 'top-left' ? 0 : (corner === 'top-right' ? mapper.cfg.cols - 1 : null);
    if (orient.getStatus().active && flagGravityZero && standMode === 'in-front') {
      mapper.setZeroAnchor('in-front', aRow, aCol, orient.getSetupInfo().pitchDeg);
    } else {
      mapper.setZeroAnchor('aim', aRow, aCol);
    }
  }
  if (slideModeActive) {
    const startCol = corner === 'top-right' ? mapper.cfg.cols - 1 : 0;
    slideMapper.anchorPoseToCell(0, startCol);
  }

  const label = getStartCornerName(corner);
  if (app.running) {
    beep(880, 0.05);
    setBanner(`Zeroed on ${label} — tilt & pan to scan`, 'active', 'good');
    showToast(`Reticle zeroed on ${label}.`);
  } else {
    setBanner(`Start zero: ${label} — aim there & tap Start`, 'idle');
  }
}

async function handleStartStop() {
  if (app.running) {
    app.running = false;
    orient.stop();
    if (app.cam) { stopCamera(app.cam.stream); app.cam = null; }
    setGrantedText('will request ' + app.targetRes + ' ' + app.camOrient + ' on Start', false);
    videoEl.srcObject = null;
    btnStart.textContent = 'Start Camera & Gyro';
    btnStart.classList.add('primary');
    btnCal2.disabled = true;
    btnTorch.disabled = true;
    setBanner(`Stopped — aim at ${getStartCornerName()} & tap Start`, 'idle');
    return;
  }

  btnStart.disabled = true;
  setBanner('Requesting motion sensors & camera…', 'cal');

  try {
    // B4 (`orientLock`): best-effort fullscreen + portrait lock inside Start gesture
    if (flagOrientLock && document.documentElement.requestFullscreen) {
      await document.documentElement.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
      if (screen.orientation && typeof screen.orientation.lock === 'function') {
        await screen.orientation.lock('portrait').catch(() => {});
      }
    }
    // Must call orient.start() inside user gesture for iOS permission
    const sensRes = await orient.start();
    await openCameraStream(null);
    app.running = true;
    if (app.sweepStartMs < 0) app.sweepStartMs = performance.now();
    btnStart.textContent = 'Stop';
    btnStart.classList.remove('primary');
    btnCal2.disabled = false;

    const aim = mapper.getStartCornerAim(app.startCorner);
    const startLabel = getStartCornerName(app.startCorner);
    mapper.stance.px = 0;
    mapper.stance.py = 0;
    mapper.stance.stanceWarning = false;

    if (sensRes.ok) {
      setBanner(`Hold still ~1.8 s aimed at ${startLabel}…`, 'cal', 'warn');
      const cal = await orient.calibrateZero(1800, flagGravityZero ? null : aim.quat);
      if (flagGravityZero) {
        const setup = orient.getSetupInfo();
        const row = app.startCorner === 'center' ? null : 0;
        const col = app.startCorner === 'top-left' ? 0 : (app.startCorner === 'top-right' ? mapper.cfg.cols - 1 : null);
        orient.zeroYawOnly(0);
        mapper.setInFrontStanceForCell(row, col, setup.pitchDeg);
        if (flagOrientPreflight) {
          const pre = classifyHold({
            rollDeg: setup.rollDeg,
            pitchDeg: setup.pitchDeg,
            frameW: app.frameW,
            frameH: app.frameH,
            labelOrientation: mapper.cfg.labelOrientation,
          });
          setBanner(`${startLabel} (${sensRes.source}) · ${pre.message}`, 'active', pre.tone);
        } else {
          setBanner(`Zeroed on ${startLabel} (${sensRes.source}) — tilt & pan`, 'active', 'good');
        }
      } else if (cal.ok) {
        setBanner(`Zeroed on ${startLabel} (${sensRes.source}) — tilt & pan`, 'active', 'good');
        showToast(`Gyro zeroed on ${startLabel} (RMS ${cal.rmsDps} °/s)`);
      } else {
        setBanner(`Zeroed on ${startLabel} (moved slightly — tap Zero again if off)`, 'active');
      }
    } else {
      app.manualPanDeg = aim.panDeg;
      app.manualTiltDeg = aim.tiltDeg;
      orient.setManualPanTilt(aim.panDeg, aim.tiltDeg, 0);
      setBanner(`No gyro — zeroed on ${startLabel}; drag view to test tilt & pan`, 'active', 'warn');
    }
    scheduleVideoPump();
  } catch (err) {
    setBanner(`Start failed: ${err && err.message ? err.message : String(err)}`, 'error');
  } finally {
    btnStart.disabled = false;
  }
}

// ---- Event Listeners ----
btnStart.addEventListener('click', handleStartStop);

btnZeroTL.addEventListener('click', () => applyZeroAtCorner('top-left'));
btnZeroTR.addEventListener('click', () => applyZeroAtCorner('top-right'));
btnZeroCenter.addEventListener('click', () => applyZeroAtCorner('center'));

btnCal2.addEventListener('click', () => {
  const cells = mapper.getCells();
  const cols = mapper.cfg.cols;
  const rows = mapper.cfg.rows;
  const calCorner = app.startCorner === 'top-right' ? 'top-right' : 'top-left';
  const cellA = calCorner === 'top-right' ? cells[cols - 1] : cells[0];
  const cellB = calCorner === 'top-right' ? cells[(rows - 1) * cols] : cells[cells.length - 1];
  const labelA = calCorner === 'top-right' ? `TOP-RIGHT (${cellA.id})` : `TOP-LEFT (${cellA.id})`;
  const labelB = calCorner === 'top-right' ? `BOTTOM-LEFT (${cellB.id})` : `BOTTOM-RIGHT (${cellB.id})`;
  const qRel = orient.getRelativeQuaternion();

  if (app.cal2Step === 0) {
    app.cal2Step = 1;
    btnCal2.textContent = `Mark ${cellA.id}`;
    btnCal2.classList.add('warn-btn');
    setBanner(`2-Corner Cal (1/2): Aim at ${labelA} and tap Mark ${cellA.id}`, 'cal', 'warn');
  } else if (app.cal2Step === 1) {
    const res = mapper.recordCornerCalibration(1, qRel, calCorner);
    if (!res.ok) {
      showToast(`Cal step 1 failed (${res.error}) — try facing straighter.`);
      return;
    }
    app.cal2Step = 2;
    btnCal2.textContent = `Mark ${cellB.id}`;
    beep(950, 0.05);
    setBanner(`2-Corner Cal (2/2): Tilt & pan to ${labelB} and tap Mark ${cellB.id}`, 'cal', 'warn');
  } else if (app.cal2Step === 2) {
    const res = mapper.recordCornerCalibration(2, qRel, calCorner);
    app.cal2Step = 0;
    btnCal2.textContent = '2-Corner Cal';
    btnCal2.classList.remove('warn-btn');
    if (res.ok) {
      rngStandoff.value = String(Math.round(Math.max(10, Math.min(60, res.estimatedDistanceIn))));
      lblStandoff.textContent = `${res.estimatedDistanceIn} in (cal)`;
      beep(1320, 0.08);
      setBanner(`Calibrated! Est D = ${res.estimatedDistanceIn}″ — tilt & pan across array`, 'active', 'good');
      showToast(`2-Corner Cal OK: D=${res.estimatedDistanceIn}″ (X/Y ratio ${res.aspectRatioCheck})`);
    } else {
      setBanner(`2-Corner Cal failed (${res.error}) — tap Zero TL/TR or retry`, 'active', 'warn');
    }
  }
});

btnSwitchCam.addEventListener('click', async () => {
  if (!app.running || app.devices.length < 2) return;
  app.deviceIndex = (app.deviceIndex + 1) % app.devices.length;
  const dev = app.devices[app.deviceIndex];
  setBanner(`Switching lens to ${dev.label || 'cam ' + (app.deviceIndex + 1)}…`, 'cal');
  try {
    await openCameraStream(dev.deviceId);
    setBanner(`Active: ${dev.label || 'rear lens'} (${app.frameW}×${app.frameH})`, 'active');
  } catch (err) {
    setBanner(`Switch lens failed: ${err.message}`, 'error');
  }
});

async function reopenCameraIfRunning() {
  updateStreamHud(app.running ? app.frameW : 0, app.running ? app.frameH : 0);
  if (!app.running) {
    setGrantedText('will request ' + app.targetRes + ' ' + app.camOrient + ' on Start', false);
    return;
  }
  const dev = app.devices[app.deviceIndex];
  const ok = await openCameraStream(dev ? dev.deviceId : null).then(() => true, () => false);
  // keep the left banner in step with the new stream size (btnSwitchCam does the same)
  if (ok && app.running) setBanner(`Active: ${dev?.label || 'rear lens'} (${app.frameW}\u00d7${app.frameH})`, 'active');
  else if (!ok) setGrantedText('camera restart failed at ' + app.targetRes, true);
}

function syncCaptureControls() {
  if (segRes) {
    for (const b of segRes.querySelectorAll('button')) b.classList.toggle('active', b.dataset.res === app.targetRes);
  }
  if (btnOrient) btnOrient.textContent = app.camOrient === 'portrait' ? 'Portrait' : 'Landscape';
}

function setGrantedText(text, warn) {
  if (!resGranted) return;
  resGranted.textContent = 'Resolution: ' + text;
  resGranted.classList.toggle('warn', !!warn);
}

if (segRes) {
  segRes.addEventListener('click', (e) => {
    const b = e.target.closest ? e.target.closest('button[data-res]') : null;
    if (!b || b.dataset.res === app.targetRes) return;
    app.targetRes = b.dataset.res;
    saveCamPrefs();
    syncCaptureControls();
    reopenCameraIfRunning();
  });
}
if (btnOrient) {
  btnOrient.addEventListener('click', () => {
    app.camOrient = app.camOrient === 'portrait' ? 'landscape' : 'portrait';
    saveCamPrefs();
    syncCaptureControls();
    reopenCameraIfRunning();
  });
}

btnTorch.addEventListener('click', async () => {
  if (!app.cam || !app.cam.hasTorch) return;
  app.torchOn = !app.torchOn;
  await setTorch(app.cam.track, app.torchOn);
  btnTorch.classList.toggle('active', app.torchOn);
  btnTorch.textContent = app.torchOn ? 'Torch ON' : 'Torch';
});

btnSound.addEventListener('click', () => {
  soundEnabled = !soundEnabled;
  btnSound.classList.toggle('active', soundEnabled);
  btnSound.textContent = soundEnabled ? 'Beep ON' : 'Beep OFF';
});

btnShutter.addEventListener('click', async () => {
  if (!app.cam || !app.cam.track) return;
  fastShutterOn = !fastShutterOn;
  const res = await setExposure(app.cam.track, { targetSec: 1 / 500, enableManual: fastShutterOn });
  btnShutter.classList.toggle('active', fastShutterOn && res.ok);
  btnShutter.textContent = fastShutterOn && res.ok ? formatExposureLabel(res.info) : 'Fast 1/500s';
  showToast(`Exposure: ${formatExposureLabel(res.info)} (${res.mode})`);
});

btnDim.addEventListener('click', () => {
  arrayOverlayLevel = arrayOverlayLevel === 'normal' ? 'dim' : (arrayOverlayLevel === 'dim' ? 'min' : 'normal');
  btnDim.textContent = arrayOverlayLevel === 'normal' ? 'Dim' : (arrayOverlayLevel === 'dim' ? 'Min' : 'Full');
  camBanner.style.opacity = arrayOverlayLevel === 'dim' ? '0.35' : (arrayOverlayLevel === 'min' ? '0.15' : '1');
});

btnModeSlide.addEventListener('click', () => {
  slideModeActive = !slideModeActive;
  btnModeSlide.classList.toggle('active', slideModeActive);
  btnModeSlide.textContent = slideModeActive ? 'Mode: Slide 8-12″' : 'Mode: Pan';
  if (slideModeActive) {
    slideMapper = createSlideWallMapper({
      cols: mapper.cfg.cols,
      rows: mapper.cfg.rows,
      toteOrientation: mapper.cfg.toteOrientation,
      labelLenIn: mapper.cfg.labelLenIn,
      distanceIn: 10,
      startCorner: app.startCorner === 'top-right' ? 'top-right' : 'top-left',
    });
    showToast('Slide Mode active (Part 2, 8-12″ standoff + W13 optical flow)');
  } else {
    showToast('Pan Mode active (Part 3 stand-back ray-plane)');
  }
  updateSummaryUi();
});

btnAutoZero.addEventListener('click', () => {
  if (autoZero.isArmed()) {
    autoZero.disarm();
    btnAutoZero.classList.remove('active');
    btnAutoZero.textContent = 'Auto Zero';
    showToast('Auto-zero disarmed.');
  } else {
    autoZero.arm();
    btnAutoZero.classList.add('active');
    btnAutoZero.textContent = 'Auto Zero (Armed)';
    setBanner('Hold square & centred on start label for 2 reads…', 'cal', 'warn');
  }
});

btnUndoZero.addEventListener('click', () => {
  if (!zeroUndoSnap) return;
  mapper.stance.px = zeroUndoSnap.px;
  mapper.stance.py = zeroUndoSnap.py;
  mapper.stance.d = zeroUndoSnap.d;
  app.startCorner = zeroUndoSnap.startCorner;
  zeroUndoSnap = null;
  btnUndoZero.hidden = true;
  showToast('Reverted previous auto-zero.');
});

btnStandMode.addEventListener('click', () => {
  standMode = standMode === 'in-front' ? 'centre' : 'in-front';
  btnStandMode.textContent = standMode === 'in-front' ? 'Stand: In-Front' : 'Stand: Centre';
  showToast(standMode === 'in-front' ? 'Stand directly in front of start tote (flat to wall)' : 'Stand at wall centre and aim to corner');
});

btnFullBleed.addEventListener('click', () => {
  document.body.classList.toggle('full-bleed');
  btnFullBleed.classList.toggle('active', document.body.classList.contains('full-bleed'));
});
btnFullBleedExit.addEventListener('click', () => {
  document.body.classList.remove('full-bleed');
  arrayCanvas.classList.remove('pip-expanded');
  btnFullBleed.classList.remove('active');
});

let lastZoomApply = 0;
rngZoom.addEventListener('input', () => {
  const z = Number(rngZoom.value);
  app.zoom = z;
  lblZoom.textContent = `${z.toFixed(1)}×`;
  mapper.updateConfig({ zoom: z });
  const now = performance.now();
  if (app.cam && app.cam.track && now - lastZoomApply >= 90) {
    lastZoomApply = now;
    app.cam.track.applyConstraints({ advanced: [{ zoom: z }] }).catch(() => {});
  }
});

// Tap any cell on the array canvas to anchor current aim (or toggle PiP expand in full-bleed mode)
arrayCanvas.addEventListener('click', (e) => {
  if (document.body.classList.contains('full-bleed') && !arrayCanvas.classList.contains('pip-expanded')) {
    arrayCanvas.classList.add('pip-expanded');
    return;
  }
  const geom = arrayCanvas._geom;
  if (!geom) return;
  const rect = arrayCanvas.getBoundingClientRect();
  const cx = geom.cssCoords ? (e.clientX - rect.left) : ((e.clientX - rect.left) * (arrayCanvas.width / rect.width));
  const cy = geom.cssCoords ? (e.clientY - rect.top) : ((e.clientY - rect.top) * (arrayCanvas.height / rect.height));
  const wx = (cx - geom.originX) / geom.scale;
  const wy = (geom.originY - cy) / geom.scale;
  const col = Math.round(wx / mapper.cfg.pitchXIn + (mapper.cfg.cols - 1) * 0.5);
  const row = Math.round((mapper.cfg.rows - 1) * 0.5 - wy / mapper.cfg.pitchYIn);
  if (col >= 0 && col < mapper.cfg.cols && row >= 0 && row < mapper.cfg.rows) {
    if (slideModeActive) {
      slideMapper.anchorPoseToCell(row, col);
      beep(920, 0.04);
      showToast(`Slide pose anchored to R${row + 1}C${col + 1}`);
    } else {
      mapper.anchorAimToCell(orient.getRelativeQuaternion(), row, col, app.frameW, app.frameH);
      beep(920, 0.04);
      showToast(`Anchored current aim to R${row + 1}C${col + 1}`);
      if (app.running && app.cal2Step === 0) {
        setBanner(`Anchored on R${row + 1}C${col + 1} — tilt & pan across array`, 'active', 'good');
      }
    }
  }
});

btnCopyCsv.addEventListener('click', async () => {
  const csv = activeMapper().exportCsv();
  try {
    await navigator.clipboard.writeText(csv);
    showToast('Array CSV copied to clipboard.');
  } catch {
    showToast('Clipboard blocked — check browser permissions.');
  }
});

btnReset.addEventListener('click', () => {
  mapper.resetAll();
  if (lockCarry) resetLockCarry(lockCarry);
  slideMapper.reset();
  app.lastResult = null;
  app.sweepStartMs = -1;
  app.sweepCompleteMs = -1;
  updateSummaryUi();
  showToast('Array cleared.');
});

selLayout.addEventListener('change', () => {
  const v = selLayout.value;
  if (v === '4x4-tote') mapper.updateConfig({ cols: 4, rows: 4, pitchXIn: 14, pitchYIn: 16 });
  else if (v === '4x4-fc-16x14') mapper.updateConfig({ cols: 4, rows: 4, toteOrientation: '16Wx14H' });
  else if (v === '3x3-tote') mapper.updateConfig({ cols: 3, rows: 3, pitchXIn: 14, pitchYIn: 16 });
  else if (v === '2x2-tote') mapper.updateConfig({ cols: 2, rows: 2, pitchXIn: 14, pitchYIn: 16 });
  else if (v === '2x2-desk') {
    mapper.updateConfig({ cols: 2, rows: 2, pitchXIn: 6, pitchYIn: 8, distanceIn: 18 });
    rngStandoff.value = '18';
    lblStandoff.textContent = '18 in';
  } else if (v === '4x4-desk') {
    mapper.updateConfig({ cols: 4, rows: 4, pitchXIn: 4, pitchYIn: 5, distanceIn: 18 });
    rngStandoff.value = '18';
    lblStandoff.textContent = '18 in';
  }
  updateStartCornerButtons();
  updateSummaryUi();
});

rngStandoff.addEventListener('input', () => {
  const d = Number(rngStandoff.value);
  lblStandoff.textContent = `${d} in (manual)`;
  mapper.stance.calibratedTwoCorner = false;
  mapper.setStandoff(d); // atomic D + Zero re-anchor; manual D holds auto-D until Reset
});

selToteOrient.addEventListener('change', () => {
  mapper.updateConfig({ toteOrientation: selToteOrient.value });
  updateStartCornerButtons();
  updateSummaryUi();
});
selLabelOrient.addEventListener('change', () => {
  mapper.updateConfig({ labelOrientation: selLabelOrient.value });
});
numLabelLen.addEventListener('change', () => {
  const v = Math.max(1.5, Math.min(10, Number(numLabelLen.value) || 3.5));
  mapper.updateConfig({ labelLenIn: v });
});
numPayloadChars.addEventListener('change', () => {
  const v = Math.max(4, Math.min(32, Math.round(Number(numPayloadChars.value) || 12)));
  mapper.updateConfig({ payloadChars: v });
});

chkInvPan.addEventListener('change', () => mapper.updateConfig({ invertPan: chkInvPan.checked }));
chkInvTilt.addEventListener('change', () => mapper.updateConfig({ invertTilt: chkInvTilt.checked }));
chkBlurGate.addEventListener('change', () => { app.blurGate = chkBlurGate.checked; });

function applyArrayFlagLive(name, enabled) {
  if (name === 'conflictHysteresis') mapper.updateConfig({ conflictHysteresis: enabled });
  else if (name === 'dupCheck') mapper.updateConfig({ dupCheck: enabled });
  else if (name === 'nudgeDamp') mapper.updateConfig({ nudgeDamp: enabled });
  else if (name === 'driftFromLabel') mapper.updateConfig({ driftFromLabel: enabled });
  else if (name === 'panKalman') mapper.updateConfig({ panKalman: enabled });
  else if (name === 'allocCleanup') mapper.updateConfig({ allocCleanup: enabled });
}

function maybeUpdateDebugPanel(now) {
  if (!debugPanel) return;
  if (debugPanelWrap && debugPanelWrap.open === false) return;
  if (now - app.lastDebugUiMs < DEBUG_UI_INTERVAL_MS) return;
  app.lastDebugUiMs = now;

  const m = activeMapper();
  const cfg = m.cfg;
  debugSnap.wall.visible = 0;
  debugSnap.wall.rows = cfg.rows;
  debugSnap.wall.cols = cfg.cols;
  m.getCellStateSnapshot(cellStateSnap);
  debugSnap.wall.states = cellStateSnap;
  debugSnap.wall.sweepStartMs = app.sweepStartMs;
  debugSnap.wall.completeMs = app.sweepCompleteMs;
  debugSnap.wall.nowMs = now;

  const daOn = isOn('decodeAnchor');
  debugSnap.decodeAnchor.on = daOn ? 1 : 0;
  const msg = app.lastResult;
  if (daOn && msg) {
    const det = (Array.isArray(msg.detections) && msg.detections.length > 0) ? msg.detections[0] : msg;
    if (det && ((det.detected === 1) || (det.roiW | 0) > 0)) {
      const bx = (det.roiX || 0) + (det.roiW || 0) * 0.5;
      const by = (det.roiY || 0) + (det.roiH || 0) * 0.5;
      debugSnap.decodeAnchor.errX = (det.roiCenterX || 0) - bx;
      debugSnap.decodeAnchor.errY = (det.roiCenterY || 0) - by;
      debugSnap.decodeAnchor.errPx = Math.hypot(debugSnap.decodeAnchor.errX, debugSnap.decodeAnchor.errY);
    }
    debugSnap.theta = typeof msg.thetaDeg === 'number' ? msg.thetaDeg : 0;
    debugSnap.agree = msg.consensusCount || 0;
  }

  const pl = debugSnap.plate;
  pl.on = isOn('plateSolve') ? 1 : 0;
  pl.stage = plate.stage;
  pl.locks = plate.nLocks;
  pl.rmsPx = plate.rmsPx;
  pl.pitchPx = plate.pitchPx;
  pl.assigned = plate.nAssigned;
  pl.moved = plate.nReassigned;
  pl.rejected = plate.nRejected + plate.nFrameInconsistent;
  const rp = debugSnap.repair; // R3 (`checksumRepair`)
  rp.on = (isOn('checksumRepair') || repairView.attempted > 0 || repairView.readsRepaired > 0) ? 1 : 0;
  rp.attempted = repairView.attempted;
  rp.accepted = repairView.accepted;
  rp.ambiguous = repairView.ambiguous;
  rp.rejected = repairView.rejected;
  rp.skipped = repairView.skipped;
  rp.readsRepaired = repairView.readsRepaired;
  rp.readsPlain = repairView.readsPlain;
  const lk = debugSnap.lucky;
  lk.on = isOn('luckyFrames') ? 1 : 0;
  lk.decision = lucky.decision;
  lk.sent = lucky.nSent;
  lk.deferred = lucky.nDeferred;
  lk.hopeless = lucky.nHopeless;
  lk.forced = lucky.nForced;
  lk.roiDropped = lucky.nRoiDropped;
  const blurOn = isOn('blurGateV2');
  debugSnap.blurGate.on = blurOn ? 1 : 0;
  if (blurOn) {
    debugSnap.blurGate.modules = blurGateOut.modules;
    debugSnap.blurGate.dps = blurGateOut.alongScanDps;
    debugSnap.blurGate.warn = blurGateOut.warn;
    debugSnap.blurGate.skip = blurGateOut.skip;
  }

  debugSnap.cropFollow.on = 0;
  debugSnap.hudStats.on = 0;
  debugSnap.arWall.on = 0;
  debugSnap.arCompose.on = 0;
  debugPanel.updateLive(debugSnap);
}

if (debugPanelRoot) {
  const pipelineSlot = buildDebugPipelineSlot(document);
  debugPipelineView = bindDebugPipeline(pipelineSlot);
  debugPanel = mountDebugPanel(debugPanelRoot, {
    document,
    describeFlags: describe,
    setFlag,
    toWorkerMask,
    resetToDefaults,
    pipelineSlot,
    showWall: false,
    presets: true,
    summaryEl: debugSummary,
    onPreset() {
      applyTransientDefaults(['requirePrefixStrict']);
      for (const f of describe()) applyArrayFlagLive(f.name, f.enabled);
      showToast('Flag preset applied. Reload if it says a reload-marked flag changed.');
    },
    onChange(name, enabled) {
      applyArrayFlagLive(name, enabled);
      showToast(`${name} = ${enabled ? 'ON' : 'OFF'}`);
    },
    onReset() {
      applyTransientDefaults(['requirePrefixStrict']);
      for (const f of describe()) applyArrayFlagLive(f.name, f.enabled);
      showToast('Flags reset to defaults. Reload if a reload-marked flag changed.');
    },
  });
}
if (debugPanelWrap) {
  debugPanelWrap.addEventListener('toggle', () => {
    if (!debugPanelWrap.open) return;
    if (app.lastResult && app.lastResult.debug && debugPipelineView) {
      renderDebugPipeline(debugPipelineView, app.lastResult, app.frameW, app.frameH);
    }
    maybeUpdateDebugPanel(performance.now());
  });
}

// Desktop drag-to-pan fallback when no live gyro is active
let dragging = false;
let dragX = 0;
let dragY = 0;
camStage.addEventListener('pointerdown', (e) => {
  if (arrayPip && arrayPip.contains(e.target)) return;
  if (orient.getStatus().active) return;
  dragging = true;
  dragX = e.clientX;
  dragY = e.clientY;
  camStage.setPointerCapture(e.pointerId);
});
camStage.addEventListener('pointermove', (e) => {
  if (!dragging || orient.getStatus().active) return;
  app.manualPanDeg = Math.max(-55, Math.min(55, app.manualPanDeg + (e.clientX - dragX) * 0.25));
  app.manualTiltDeg = Math.max(-55, Math.min(55, app.manualTiltDeg - (e.clientY - dragY) * 0.25));
  dragX = e.clientX;
  dragY = e.clientY;
  orient.setManualPanTilt(app.manualPanDeg, app.manualTiltDeg, 0);
});
camStage.addEventListener('pointerup', () => { dragging = false; });
camStage.addEventListener('pointercancel', () => { dragging = false; });

document.addEventListener('visibilitychange', () => {
  if (document.hidden && app.running) {
    handleStartStop();
  }
});

function redrawOverlaysNow() {
  const qRel = orient.getRelativeQuaternion();
  const st = orient.getStatus();
  const fp = mapper.getCameraFootprint(qRel, app.frameW, app.frameH);
  drawArrayCanvas(fp);
  drawPipHud(fp);
  drawCameraHud(fp, st);
}
if (flagOverlayAlign) {
  window.addEventListener('resize', redrawOverlaysNow);
  window.addEventListener('orientationchange', () => setTimeout(redrawOverlaysNow, 80));
  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(redrawOverlaysNow);
    ro.observe(camStage);
    ro.observe(arrayCanvas);
  }
}

// Sweep test (tape fold): capture at 1080p while it is on so the frame rate holds up, then put the old size back (not saved to dbc.cam)
let sweepPrevRes = null;
function setSweepCapture(on) {
  if (on) sweepPrevRes = app.targetRes;
  const want = on ? '1080p' : sweepPrevRes;
  if (!want || want === app.targetRes) return;
  app.targetRes = want;
  syncCaptureControls();
  reopenCameraIfRunning();
}

tape = mountTapePanel(document.getElementById('tape-help-root'), {
  document,
  page: 'array',
  enabled: flagTapeRecord,
  fabHost: recSlot,
  sweep: {
    defs: FLAG_DEFS,
    describeFlags: describe,
    setFlag,
    toWorkerMask,
    onFlagChange: (name, enabled) => { applyArrayFlagLive(name, enabled); if (debugPanel) debugPanel.refresh(); },
    getTrack: () => (app.cam ? app.cam.track : null),
    setCapture1080: setSweepCapture,
  },
  compactDefault: isOn('tapeCompact'),
  getMeta: () => ({ workerFlags: toWorkerMask(), userAgent: navigator.userAgent, layout: selLayout.value, distanceIn: Math.round(mapper.stance.d * 10) / 10 }),
  getSidecarExtras: () => ({ repairStats: repairView, orientation: mapper.cfg.labelOrientation || 'ladder', distanceIn: Math.round(mapper.stance.d * 10) / 10, autoD: mapper.getAutoDState() }),
  onToast: showToast,
});
if (!flagTapeRecord && recSlot) {
  const a = document.createElement('a');
  a.textContent = '\u25CF Enable REC';
  a.title = 'Reload with ?tape=1 to show the tape record button';
  try {
    const u = new URL(location.href);
    u.searchParams.set('tape', '1');
    a.href = u.pathname + u.search;
  } catch { a.href = './array.html?tape=1'; }
  recSlot.appendChild(a);
}
updateStartCornerButtons();
applyZeroAtCorner('top-left');
updateSummaryUi();
{
  const prefs = loadCamPrefs();
  app.targetRes = prefs.res;
  app.camOrient = prefs.orient;
}
syncCaptureControls();
setGrantedText('will request ' + app.targetRes + ' ' + app.camOrient + ' on Start', false);
updateStreamHud(0, 0);
if (btnPipToggle && arrayPip) {
  btnPipToggle.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    setPipCollapsed(!arrayPip.classList.contains('collapsed'));
  });
  arrayPip.addEventListener('pointerdown', (e) => { e.stopPropagation(); });
}
requestAnimationFrame(uiLoop);
