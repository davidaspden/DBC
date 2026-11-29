/**
 * Phase 4: Application Entry Point, WebCodecs Luma Extractor, Worker Dispatch,
 * Audio Feedback, Decode History & Live HUD.
 *
 * Frame Extraction Strategy:
 *  - Primary Path: WebCodecs `new VideoFrame(video)` + `frame.copyTo()` into a pre-allocated
 *    buffer, extracting the raw Y (luma) plane directly without RGBA-to-grayscale conversion
 *    when the VideoFrame is YUV (NV12 / I420 / I422 / I444). Immediately disables WebCodecs
 *    without invoking `copyTo()` if Chrome exposes an opaque texture (`frame.format === null`).
 *    Always closes `VideoFrame` in `finally` to prevent GPU surface exhaustion.
 *  - Fallback Path: `OffscreenCanvas` / 2D Canvas `getImageData()` with integer Y conversion.
 *  - Zero-GC Transferable Ping-Pong: The luma `ArrayBuffer` is transferred to `scanner.worker.js`
 *    and returned back on every result message so buffers are recycled across frames.
 */

import {
  startCamera,
  setTorch,
  stopCamera,
  listVideoDevices,
  getExposureInfo,
  setExposure,
  setZoom,
  setFocusPoint,
  setManualFocusDistance,
  setFocusContinuous,
  pickBackCameras,
} from './camera.js';
import { ROI_CONFIDENCE_THRESHOLD } from './worker/roi.js';
import { isOn, setFlag, describe, toWorkerMask, resetToDefaults } from './flags.js';
import { describeSimFlags, setSimFlag } from './sim/simflags.js';
import { mountDebugPanel } from './ui/debug-panel.js';
import { mountTapeHelp } from './ui/tape-help.js';
import { formatExposureLabel } from './capture/exposure.js';
import { computeEvenCropRect, offsetDetectionByCrop, computeTallGuideCropRect, createFollowCropController } from './capture/crop.js';
import { runLensProbe } from './capture/lensprobe.js';
import { initOverlayDim } from './ui/overlay-dim.js';
import { createPauseController } from './ui/pause.js';
import { createTapeRecorder } from './tape/record.js';
import { buildPlainTapeSidecar, downloadPlainTapeSidecar } from './tape/sidecar.js';
import {
  createFrameToScreenMapper,
  readRealFrameSize,
  syncOverlayCanvasSize,
  createOverlayMotionPredictor,
  resetOverlayMotionPredictor,
  pushOverlayMotionSample,
  computeOverlayShift,
} from './ui/frame-map.js';
import { createFlowSeedEstimator, computeFocalLengthPx } from './motion/seed.js';

const DEG_TO_RAD = Math.PI / 180;

const YUV_Y_FIRST_FORMATS = new Set(['I420', 'I420A', 'NV12', 'I422', 'I444']);
const PLAIN_TAPE_MAX_FRAMES = 450;

function formatTapeTimestamp(d = new Date()) {
  const pad2 = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

function makePlainTapeStem(page, d = new Date()) {
  return `dbc-${page}-${formatTapeTimestamp(d)}`;
}
const RGB_PACKED_FORMATS = new Set(['RGBA', 'RGBX', 'BGRA', 'BGRX']);
const MAX_HISTORY_ITEMS = 50;
const LIVE_DEBOUNCE_MS = 1500;

const els = {
  video: document.getElementById('camera-feed'),
  canvas: document.getElementById('hud-overlay'),
  btnStart: document.getElementById('btn-start'),
  btnRes: document.getElementById('btn-res'),
  btnSwitchCam: document.getElementById('btn-switch-cam'),
  btnVertical: document.getElementById('btn-vertical'),
  btnShutter: document.getElementById('btn-shutter'),
  btnFocusClose: document.getElementById('btn-focus-close'),
  btnPause: document.getElementById('btn-pause'),
  btnLensProbe: document.getElementById('btn-lens-probe'),
  btnTape: document.getElementById('btn-tape'),
  btnTapeSidecar: document.getElementById('btn-tape-sidecar'),
  tapeSidecarBar: document.getElementById('tape-sidecar-bar'),
  inpTapeLighting: document.getElementById('inp-tape-lighting'),
  inpTapeDistance: document.getElementById('inp-tape-distance'),
  inpTapeNotes: document.getElementById('inp-tape-notes'),
  zoomBar: document.getElementById('zoom-bar'),
  zoomSlider: document.getElementById('zoom-slider'),
  zoomVal: document.getElementById('zoom-val'),
  focusRing: document.getElementById('focus-ring'),
  btnSound: document.getElementById('btn-sound'),
  btnDebug: document.getElementById('btn-debug'),
  btnInventbar: document.getElementById('btn-inventbar'),
  btnUboat: document.getElementById('btn-uboat'),
  btnTorch: document.getElementById('btn-torch'),
  btnCapture: document.getElementById('btn-capture'),
  btnSynth: document.getElementById('btn-synth'),
  btnFile: document.getElementById('btn-file'),
  fileInput: document.getElementById('file-input'),
  statusDot: document.getElementById('status-dot'),
  statusText: document.getElementById('status-text'),
  hudCapture: document.getElementById('hud-t-capture'),
  hudRoi: document.getElementById('hud-t-roi'),
  hudDecode: document.getElementById('hud-t-decode'),
  hudTotal: document.getElementById('hud-t-total'),
  hudFps: document.getElementById('hud-fps'),
  hudRes: document.getElementById('hud-res'),
  hudFocus: document.getElementById('hud-focus'),
  hudPath: document.getElementById('hud-path'),
  hudTheta: document.getElementById('hud-theta'),
  hudAgree: document.getElementById('hud-agree'),
  hudStatsRow: document.getElementById('hud-stats-row'),
  hudP95: document.getElementById('hud-p95'),
  hudLock: document.getElementById('hud-lock'),
  hudZoom: document.getElementById('hud-zoom'),
  hudLens: document.getElementById('hud-lens'),
  hudExp: document.getElementById('hud-exp'),
  hudPpm: document.getElementById('hud-ppm'),
  hudSpeed: document.getElementById('hud-speed'),
  historyPanel: document.getElementById('history-panel'),
  historyTitle: document.getElementById('history-title'),
  historyList: document.getElementById('history-list'),
  btnHistoryToggle: document.getElementById('btn-history-toggle'),
  btnHistoryCopy: document.getElementById('btn-history-copy'),
  btnHistoryClear: document.getElementById('btn-history-clear'),
  payloadCard: document.getElementById('payload-card'),
  payloadValue: document.getElementById('payload-value'),
  payloadMeta: document.getElementById('payload-meta'),
  payloadHex: document.getElementById('payload-hex'),
  debugDrawer: document.getElementById('debug-drawer'),
  dbgDims: document.getElementById('dbg-dims'),
  dbgDsInfo: document.getElementById('dbg-ds-info'),
  dbgClusterInfo: document.getElementById('dbg-cluster-info'),
  dbgRunInfo: document.getElementById('dbg-run-info'),
  dbgLumaCanvas: document.getElementById('dbg-luma'),
  dbgTensorCanvas: document.getElementById('dbg-tensor'),
  dbgWaveCanvas: document.getElementById('dbg-wave'),
  dbgHexBox: document.getElementById('dbg-hex-box'),
};

const ctx = els.canvas.getContext('2d');
const dbgLumaCtx = els.dbgLumaCanvas.getContext('2d');
const dbgTensorCtx = els.dbgTensorCanvas.getContext('2d');
const dbgWaveCtx = els.dbgWaveCanvas.getContext('2d');

const app = {
  state: 'IDLE', // IDLE | STARTING | SCANNING | PAUSED | ERROR
  camera: null,
  videoDevices: [],
  activeDeviceIdx: -1,
  torchOn: false,
  worker: null,
  workerBusy: false,
  frameId: 0,
  lastFrameTs: 0,
  lastMediaTime: 0,
  debugLogEnabled: typeof location !== 'undefined' && new URLSearchParams(location.search).get('debug') === '1',
  rafHandle: 0,
  vfcHandle: 0,

  // U1 pre-allocated telemetry ring (active only when `hudStats` flag is ON)
  hudStatsEnabled: isOn('hudStats'),
  tTotalRing: new Float32Array(256),
  tTotalScratch: new Float32Array(256),
  tTotalRingIdx: 0,
  tTotalRingCount: 0,
  lastStatsComputeMs: 0,
  sceneLockStartMs: 0,
  lastAnyDetectMs: 0,
  lastLockMs: null,

  // U2 overlay dim controller (null when `overlayDim` flag is OFF)
  overlayDim: isOn('overlayDim') ? initOverlayDim(document.getElementById('app')) : null,

  // Wave 2/3/4 flagged capture, pause & tape controllers (all default OFF)
  camProfilesEnabled: isOn('camProfiles'),
  focusCtlEnabled: isOn('focusCtl'),
  fastShutterEnabled: isOn('fastShutter'),
  cropAtSourceEnabled: isOn('cropAtSource'),
  cropFollowRoiEnabled: isOn('cropFollowRoi'),
  followCropCtl: createFollowCropController(),
  lensProbeEnabled: isOn('lensProbe'),
  pauseCtlEnabled: isOn('pauseCtl'),
  tapeRecordEnabled: isOn('tapeRecord'),
  overlayAlignEnabled: isOn('overlayAlign'),
  verticalMode: isOn('verticalMode'),

  // Speed Plan v3 flagged motion/queue/overlay controllers (all default OFF)
  flowSeedEnabled: isOn('flowSeed'),
  flowSeed: isOn('flowSeed') ? createFlowSeedEstimator() : null,
  flowSeedPredictIn: { tFrameMs: 0, cropX: 0, cropY: 0, fPx: 0, dsScale: 4 },
  flowSeedSplitIn: { flowDxFull: 0, flowDyFull: 0, flowConf: 0, tFrameMs: 0, fPx: 0, dsScale: 4 },

  fastPollEnabled: isOn('fastPoll'),
  workerWarmedUp: false,
  extractingFrame: false,
  queuedFrame: null,
  spareLumaBuf: null,
  spareWebcodecsBuf: null,

  overlayPredictEnabled: isOn('overlayPredict'),
  overlayPredictor: isOn('overlayPredict') ? createOverlayMotionPredictor() : null,
  overlayMotionSample: {
    tsMs: 0,
    omegaXRad: 0,
    omegaYRad: 0,
    focalPx: 0,
    flowVxPxPerSec: 0,
    flowVyPxPerSec: 0,
    flowDxPx: 0,
    flowDyPx: 0,
    dtMs: 0,
  },
  overlayShiftOut: { dx: 0, dy: 0 },
  overlayBoxScratch: { x: 0, y: 0, w: 0, h: 0 },
  overlayPt0Scratch: { x: 0, y: 0 },
  overlayPt1Scratch: { x: 0, y: 0 },
  overlayPtCScratch: { x: 0, y: 0 },
  lastFlowResultTsMs: 0,
  motionListenerAttached: false,
  fastShutterOn: false,
  closeFocusOn: false,
  pauseCtl: isOn('pauseCtl') ? createPauseController() : null,
  tapeRecorder: isOn('tapeRecord') ? createTapeRecorder({ maxFrames: PLAIN_TAPE_MAX_FRAMES, everyNth: 1, meta: { page: 'index' } }) : null,
  tapeRecording: false,
  tapeInFlight: 0,
  lastTapeStem: '',
  tapePayloads: new Set(),
  lastCropX: 0,
  lastCropY: 0,
  lastCropW: 0,
  lastCropH: 0,
  lastSrcW: 0,
  lastSrcH: 0,
  lastP95Ms: 0,
  lastPpm: 0,
  lastAnchorErrX: 0,
  lastAnchorErrY: 0,
  lastAnchorErrPx: 0,
  lastDebugUiMs: 0,
  uboatGrid: null,
  uboatSweepStartMs: -1,
  uboatCompleteMs: -1,
  debugPanel: null,
  debugSnap: null,
  lastSendW: 1280,
  lastSendH: 720,

  // Active frame geometry & target resolution preset ('720p' | '1080p' | '4K')
  targetPreset: '720p',
  frameWidth: 1280,
  frameHeight: 720,

  // Pre-allocated recycled buffers (zero per-frame heap allocations)
  lumaBuffer: null,
  webcodecsBuf: null,
  webcodecsBufSize: 0,
  useWebCodecs: typeof VideoFrame !== 'undefined',
  capturePathLabel: 'init',

  // Fallback canvas extractor (allocated lazily once)
  fallbackCanvas: null,
  fallbackCtx: null,

  // Snapshot flag for one-tap `.pgm` diagnostic capture
  pendingPgmCapture: false,

  // Audio feedback (Web Audio API, zero dependencies)
  soundEnabled: true,
  audioCtx: null,

  // Decode history & U-boat unique-cart session set
  history: [],          // [{ payload, count, timeStr, ms, source }]
  seenPayloads: new Set(),
  lastFrameNewPayloads: new Set(),
  totalDecodeCount: 0,
  lastPayload: null,
  lastPayloadAtMs: 0,
  sourceTag: 'CAM',

  // Telemetry & lock-on tracking
  scanStartMs: 0,
  fpsWindowStart: 0,
  fpsFrames: 0,
  fpsValue: 0,
  lastResult: null,
  syntheticPreviewLuma: null,
  previewImage: null,
  previewGtBbox: null,
  synthIndex: 0,
  uboatIndex: 0,
  isStaticMode: false,
  debugOpen: false,
  lastStaticLabel: '',
};

function setStatus(state, message) {
  app.state = state;
  els.statusText.textContent = message;
  els.statusDot.dataset.state = state.toLowerCase();
}

// ============================================================================
// Audio Feedback (Zero-Dependency Web Audio API Scanner Chirp)
// ============================================================================

function unlockAudio() {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return;
  if (!app.audioCtx) {
    app.audioCtx = new AudioCtx();
  }
  if (app.audioCtx.state === 'suspended') {
    app.audioCtx.resume().catch(() => {});
  }
}

function playDecodeBeep() {
  if (!app.soundEnabled) return;
  try {
    unlockAudio();
    const ac = app.audioCtx;
    if (!ac) return;

    const now = ac.currentTime;
    const osc = ac.createOscillator();
    const gain = ac.createGain();

    // Crisp dual-pitch hardware scanner chirp (1850 Hz -> 2480 Hz, ~85 ms)
    osc.type = 'sine';
    osc.frequency.setValueAtTime(1850, now);
    osc.frequency.setValueAtTime(2480, now + 0.042);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.22, now + 0.006);
    gain.gain.setValueAtTime(0.22, now + 0.068);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.095);

    osc.connect(gain);
    gain.connect(ac.destination);
    osc.start(now);
    osc.stop(now + 0.10);

    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(35);
    }
  } catch {
    // Ignore audio errors if blocked by browser policy
  }
}

// ============================================================================
// Decode History
// ============================================================================

function formatTimeNow() {
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function recordDecodeHistory(payload, workerMs, sourceTag) {
  app.totalDecodeCount++;
  const timeStr = formatTimeNow();

  // Merge consecutive identical payload if it's already the newest entry, else prepend
  if (app.history.length > 0 && app.history[0].payload === payload) {
    app.history[0].count++;
    app.history[0].timeStr = timeStr;
    app.history[0].ms = workerMs;
    app.history[0].source = sourceTag;
  } else {
    app.history.unshift({
      payload,
      count: 1,
      timeStr,
      ms: workerMs,
      source: sourceTag,
    });
    if (app.history.length > MAX_HISTORY_ITEMS) {
      app.history.length = MAX_HISTORY_ITEMS;
    }
  }
  renderHistory();
}

function renderHistory() {
  const count = app.history.length;
  els.historyTitle.textContent = `Cart Sweep: ${app.seenPayloads.size} unique (${app.totalDecodeCount} scans)`;
  els.btnHistoryCopy.disabled = count === 0;
  els.btnHistoryClear.disabled = count === 0 && app.seenPayloads.size === 0;

  if (count === 0) {
    els.historyList.innerHTML = '<li class="history-empty">No barcodes decoded yet.</li>';
    return;
  }

  const frag = document.createDocumentFragment();
  for (let i = 0; i < count; i++) {
    const item = app.history[i];
    const li = document.createElement('li');
    li.className = 'history-item';
    li.title = 'Click to copy payload';

    const left = document.createElement('span');
    left.className = 'history-payload';
    left.textContent = item.payload;

    const right = document.createElement('span');
    right.className = 'history-meta';

    if (item.count > 1) {
      const badge = document.createElement('span');
      badge.className = 'history-badge';
      badge.textContent = `×${item.count}`;
      right.appendChild(badge);
    }

    const meta = document.createElement('span');
    meta.textContent = `${item.source} · ${item.ms.toFixed(1)}ms · ${item.timeStr}`;
    right.appendChild(meta);

    li.appendChild(left);
    li.appendChild(right);
    li.addEventListener('click', () => {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(item.payload).then(() => {
          const orig = meta.textContent;
          meta.textContent = 'Copied!';
          setTimeout(() => { meta.textContent = orig; }, 900);
        }).catch(() => {});
      }
    });
    frag.appendChild(li);
  }
  els.historyList.replaceChildren(frag);
}

// ============================================================================
// Worker & Buffer Management
// ============================================================================

function ensureWorker() {
  if (app.worker) return app.worker;
  const worker = new Worker(new URL('./worker/scanner.worker.js', import.meta.url), {
    type: 'module',
  });
  worker.onmessage = handleWorkerMessage;
  worker.onerror = (err) => {
    console.error('[main] Worker error:', err);
    setStatus('ERROR', `Worker error: ${err.message || 'unknown'}`);
    app.workerBusy = false;
  };
  app.worker = worker;
  return worker;
}

function ensureLumaBuffer(width, height) {
  const needed = Math.imul(width, height);
  if (!app.lumaBuffer && app.fastPollEnabled && app.spareLumaBuf && app.spareLumaBuf.byteLength === needed) {
    app.lumaBuffer = app.spareLumaBuf;
    app.spareLumaBuf = null;
  }
  if (!app.lumaBuffer || app.lumaBuffer.byteLength !== needed) {
    app.lumaBuffer = new Uint8Array(needed);
  }
}

function ensureFallbackCanvas(width, height) {
  if (!app.fallbackCanvas || app.fallbackCanvas.width !== width || app.fallbackCanvas.height !== height) {
    if (typeof OffscreenCanvas !== 'undefined') {
      app.fallbackCanvas = new OffscreenCanvas(width, height);
    } else {
      const c = document.createElement('canvas');
      c.width = width;
      c.height = height;
      app.fallbackCanvas = c;
    }
    app.fallbackCtx = app.fallbackCanvas.getContext('2d', { willReadFrequently: true });
  }
}

function clearHudCanvas() {
  const cssW = els.canvas.clientWidth | 0;
  const cssH = els.canvas.clientHeight | 0;
  if (cssW > 0 && cssH > 0) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, els.canvas.width, els.canvas.height);
  }
}

/**
 * Extracts raw Y (luma) bytes into `app.lumaBuffer` via WebCodecs `VideoFrame.copyTo()`
 * (zero RGBA conversion for NV12/I420) or OffscreenCanvas/2D fallback.
 *
 * Immediately disables WebCodecs if Chrome returns an opaque texture (`frame.format === null`),
 * preventing wasted GPU readbacks + double-work per frame.
 */
async function extractLumaFrame(videoEl) {
  const t0 = performance.now();
  const liveTrack = app.camera ? app.camera.track : null;
  let width = (videoEl.videoWidth | 0) || app.frameWidth;
  let height = (videoEl.videoHeight | 0) || app.frameHeight;
  if (app.overlayAlignEnabled) {
    const real = readRealFrameSize(videoEl, liveTrack, null, width, height);
    width = real.width;
    height = real.height;
  }

  // C5 (`cropAtSource`) & H5 (`cropFollowRoi`): compute even-aligned crop rect when enabled
  const tallGuideOn = isOn('tallGuide');
  const preCropW = width;
  const preCropH = height;
  const cropRect = app.cropFollowRoiEnabled
    ? app.followCropCtl.nextCropRect(width, height, { tallGuide: tallGuideOn }).rect
    : (app.cropAtSourceEnabled
        ? computeEvenCropRect(width, height, { widthFrac: 0.56, heightFrac: 0.66, cxFrac: 0.5, cyFrac: 0.5 })
        : null);
  const outW = cropRect ? cropRect.width : width;
  const outH = cropRect ? cropRect.height : height;
  const cropX = cropRect ? cropRect.x : 0;
  const cropY = cropRect ? cropRect.y : 0;

  if (app.useWebCodecs) {
    let frame = null;
    try {
      frame = new VideoFrame(videoEl);
      const format = frame.format;

      if (!format || (!YUV_Y_FIRST_FORMATS.has(format) && !RGB_PACKED_FORMATS.has(format))) {
        console.info('[main] WebCodecs VideoFrame format unsupported/opaque:', format, '-> using Canvas fallback');
        app.useWebCodecs = false;
      } else {
        const vis = frame.visibleRect;
        const visX = vis ? (vis.x | 0) : 0;
        const visY = vis ? (vis.y | 0) : 0;
        width = vis ? (vis.width | 0) : (frame.codedWidth | 0);
        height = vis ? (vis.height | 0) : (frame.codedHeight | 0);
        app.frameWidth = width;
        app.frameHeight = height;

        let copyOpts = undefined;
        let usedCropCopy = false;
        let effW = width;
        let effH = height;
        let effCropX = 0;
        let effCropY = 0;
        if (cropRect) {
          let r = cropRect;
          if (width !== preCropW || height !== preCropH) {
            if (app.cropFollowRoiEnabled) {
              r = tallGuideOn
                ? computeTallGuideCropRect(width, height)
                : computeEvenCropRect(width, height, {
                    widthFrac: cropRect.width / preCropW,
                    heightFrac: cropRect.height / preCropH,
                    cxFrac: (cropRect.x + cropRect.width * 0.5) / preCropW,
                    cyFrac: (cropRect.y + cropRect.height * 0.5) / preCropH,
                  });
            } else {
              r = computeEvenCropRect(width, height, { widthFrac: 0.56, heightFrac: 0.66, cxFrac: 0.5, cyFrac: 0.5 });
            }
          }
          copyOpts = { rect: { x: visX + r.x, y: visY + r.y, width: r.width, height: r.height } };
          effW = r.width;
          effH = r.height;
          effCropX = r.x;
          effCropY = r.y;
          usedCropCopy = true;
        }

        let layouts = null;
        let allocSize = 0;
        try {
          allocSize = copyOpts ? frame.allocationSize(copyOpts) : frame.allocationSize();
          if (!app.webcodecsBuf && app.fastPollEnabled && app.spareWebcodecsBuf && app.spareWebcodecsBuf.byteLength >= allocSize) {
            app.webcodecsBuf = app.spareWebcodecsBuf;
            app.webcodecsBufSize = app.spareWebcodecsBuf.byteLength;
            app.spareWebcodecsBuf = null;
          }
          if (!app.webcodecsBuf || app.webcodecsBufSize < allocSize) {
            app.webcodecsBuf = new Uint8Array(allocSize);
            app.webcodecsBufSize = allocSize;
          }
          layouts = copyOpts ? await frame.copyTo(app.webcodecsBuf, copyOpts) : await frame.copyTo(app.webcodecsBuf);
        } catch {
          // Alignment fallback: full-frame copyTo if browser rejects rect
          usedCropCopy = false;
          effW = width;
          effH = height;
          effCropX = 0;
          effCropY = 0;
          allocSize = frame.allocationSize();
          if (!app.webcodecsBuf || app.webcodecsBufSize < allocSize) {
            app.webcodecsBuf = new Uint8Array(allocSize);
            app.webcodecsBufSize = allocSize;
          }
          layouts = await frame.copyTo(app.webcodecsBuf);
        }
        const yLayout = layouts && layouts[0];

        if (YUV_Y_FIRST_FORMATS.has(format) && yLayout) {
          app.capturePathLabel = usedCropCopy ? `CropCopy (${format})` : `WebCodecs (${format})`;
          const stride = yLayout.stride | 0;
          const yOffset = usedCropCopy
            ? (yLayout.offset | 0)
            : ((yLayout.offset + Math.imul(visY, stride) + visX) | 0);

          if (stride === effW && yOffset === 0 && Math.imul(effW, effH) <= app.webcodecsBuf.byteLength) {
            // Zero-copy transfer directly from Plane 0
            const buf = app.webcodecsBuf.buffer;
            app.webcodecsBuf = null;
            app.webcodecsBufSize = 0;
            return {
              buffer: buf,
              byteOffset: 0,
              width: effW,
              height: effH,
              cropX: effCropX,
              cropY: effCropY,
              srcW: preCropW,
              srcH: preCropH,
              tCaptureMs: performance.now() - t0,
              isWebCodecsScratch: true,
            };
          }

          // Compact strided / cropped Y plane into pre-allocated lumaBuffer
          ensureLumaBuffer(effW, effH);
          const src = app.webcodecsBuf;
          const dst = app.lumaBuffer;
          for (let y = 0; y < effH; y++) {
            const sRow = (yOffset + Math.imul(y, stride)) | 0;
            const dRow = Math.imul(y, effW);
            dst.set(src.subarray(sRow, sRow + effW), dRow);
          }
          const buf = dst.buffer;
          app.lumaBuffer = null;
          return {
            buffer: buf,
            byteOffset: 0,
            width: effW,
            height: effH,
            cropX: effCropX,
            cropY: effCropY,
            srcW: preCropW,
            srcH: preCropH,
            tCaptureMs: performance.now() - t0,
            isWebCodecsScratch: false,
          };
        }

        if (RGB_PACKED_FORMATS.has(format)) {
          app.capturePathLabel = usedCropCopy ? `CropCopy (${format})` : `WebCodecs (${format})`;
          ensureLumaBuffer(effW, effH);
          const src = app.webcodecsBuf;
          const dst = app.lumaBuffer;
          const stride = (yLayout && yLayout.stride) ? (yLayout.stride | 0) : (effW << 2);
          const baseOff = usedCropCopy
            ? ((yLayout ? yLayout.offset : 0) | 0)
            : (((yLayout ? yLayout.offset : 0) + Math.imul(visY, stride) + (visX << 2)) | 0);
          const isBgr = format === 'BGRA' || format === 'BGRX';
          const rOff = isBgr ? 2 : 0;
          const bOff = isBgr ? 0 : 2;

          let dIdx = 0;
          for (let y = 0; y < effH; y++) {
            let sIdx = (baseOff + Math.imul(y, stride)) | 0;
            for (let x = 0; x < effW; x++) {
              const r = src[(sIdx + rOff) | 0];
              const g = src[(sIdx + 1) | 0];
              const b = src[(sIdx + bOff) | 0];
              dst[dIdx++] = (Math.imul(77, r) + Math.imul(150, g) + Math.imul(29, b)) >> 8;
              sIdx = (sIdx + 4) | 0;
            }
          }
          const buf = dst.buffer;
          app.lumaBuffer = null;
          return {
            buffer: buf,
            byteOffset: 0,
            width: effW,
            height: effH,
            cropX: effCropX,
            cropY: effCropY,
            srcW: preCropW,
            srcH: preCropH,
            tCaptureMs: performance.now() - t0,
            isWebCodecsScratch: false,
          };
        }
      }
    } catch (err) {
      console.warn('[main] WebCodecs VideoFrame failed, switching to Canvas fallback:', err);
      app.useWebCodecs = false;
    } finally {
      if (frame) frame.close();
    }
  }

  // Fallback path: OffscreenCanvas / 2D Canvas getImageData() (supports C5 crop at source)
  app.frameWidth = width;
  app.frameHeight = height;
  app.capturePathLabel = cropRect
    ? 'Canvas crop'
    : (typeof OffscreenCanvas !== 'undefined' ? 'OffscreenCanvas' : 'Canvas2D');
  ensureFallbackCanvas(outW, outH);
  ensureLumaBuffer(outW, outH);
  if (cropRect) {
    app.fallbackCtx.drawImage(videoEl, cropX, cropY, outW, outH, 0, 0, outW, outH);
  } else {
    app.fallbackCtx.drawImage(videoEl, 0, 0, outW, outH);
  }
  const rgba = app.fallbackCtx.getImageData(0, 0, outW, outH).data;
  const dst = app.lumaBuffer;
  const count = Math.imul(outW, outH);
  for (let i = 0, j = 0; i < count; i++, j = (j + 4) | 0) {
    dst[i] = (Math.imul(77, rgba[j]) + Math.imul(150, rgba[j + 1]) + Math.imul(29, rgba[j + 2])) >> 8;
  }
  const buf = dst.buffer;
  app.lumaBuffer = null;
  return {
    buffer: buf,
    byteOffset: 0,
    width: outW,
    height: outH,
    cropX,
    cropY,
    srcW: preCropW,
    srcH: preCropH,
    tCaptureMs: performance.now() - t0,
    isWebCodecsScratch: false,
  };
}

function downloadLumaAsPGM(lumaBytes, width, height) {
  const header = `P5\n${width} ${height}\n255\n`;
  const pgm = new Uint8Array(header.length + width * height);
  for (let i = 0; i < header.length; i++) pgm[i] = header.charCodeAt(i);
  pgm.set(lumaBytes.subarray(0, width * height), header.length);

  const blob = new Blob([pgm], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `capture_${width}x${height}_${Date.now()}.pgm`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

let lastTransferredWasWebCodecs = false;

function recycleFrameBuffer(view, isWebCodecsScratch) {
  if (!view) return;
  if (isWebCodecsScratch) {
    if (!app.webcodecsBuf) {
      app.webcodecsBuf = view;
      app.webcodecsBufSize = view.byteLength;
    } else if (app.fastPollEnabled && !app.spareWebcodecsBuf) {
      app.spareWebcodecsBuf = view;
    } else {
      app.webcodecsBuf = view;
      app.webcodecsBufSize = view.byteLength;
    }
  } else {
    if (!app.lumaBuffer) {
      app.lumaBuffer = view;
    } else if (app.fastPollEnabled && !app.spareLumaBuf) {
      app.spareLumaBuf = view;
    } else {
      app.lumaBuffer = view;
    }
  }
}

function clearQueuedFrame() {
  const q = app.queuedFrame;
  if (!q) return;
  app.queuedFrame = null;
  if (q.buffer) {
    recycleFrameBuffer(new Uint8Array(q.buffer), q.isWebCodecsScratch);
  }
}

function ensureMotionSensorListener() {
  if (app.motionListenerAttached || typeof window === 'undefined') return;
  if (!app.flowSeedEnabled && !app.overlayPredictEnabled) return;
  app.motionListenerAttached = true;
  window.addEventListener('devicemotion', (ev) => {
    if (!app.flowSeedEnabled && !app.overlayPredictEnabled) return;
    const rr = ev.rotationRate;
    if (!rr) return;
    const beta = typeof rr.beta === 'number' && Number.isFinite(rr.beta) ? rr.beta : 0;
    const gamma = typeof rr.gamma === 'number' && Number.isFinite(rr.gamma) ? rr.gamma : 0;
    const omegaXRad = beta * DEG_TO_RAD;
    const omegaYRad = gamma * DEG_TO_RAD;
    const tsMs = performance.now();
    if (app.flowSeedEnabled && app.flowSeed) {
      app.flowSeed.pushGyroSample(tsMs, omegaXRad, omegaYRad);
    }
    if (app.overlayPredictEnabled && app.overlayPredictor) {
      const s = app.overlayMotionSample;
      s.tsMs = tsMs;
      s.omegaXRad = omegaXRad;
      s.omegaYRad = omegaYRad;
      s.focalPx = computeFocalLengthPx(app.frameWidth || 1280, app.frameHeight || 720);
      s.flowVxPxPerSec = 0;
      s.flowVyPxPerSec = 0;
      s.flowDxPx = 0;
      s.flowDyPx = 0;
      s.dtMs = 0;
      pushOverlayMotionSample(app.overlayPredictor, s);
    }
  });
}

function dispatchLiveFrame(cap, frameTsMs) {
  lastTransferredWasWebCodecs = cap.isWebCodecsScratch;
  app.lastCropX = cap.cropX || 0;
  app.lastCropY = cap.cropY || 0;
  app.lastCropW = cap.width;
  app.lastCropH = cap.height;
  app.lastSrcW = cap.srcW || app.lastSrcW || cap.width;
  app.lastSrcH = cap.srcH || app.lastSrcH || cap.height;
  app.lastSendW = cap.width;
  app.lastSendH = cap.height;
  const frameId = ++app.frameId;
  const tFrameMs = frameTsMs || app.lastFrameTs || performance.now();

  const postMsg = {
    type: 'frame',
    frameId,
    tFrameMs,
    flags: toWorkerMask(),
    vertical: app.verticalMode ? 1 : 0,
    cropX: cap.cropX || 0,
    cropY: cap.cropY || 0,
    width: cap.width,
    height: cap.height,
    byteOffset: cap.byteOffset,
    tCaptureMs: cap.tCaptureMs,
    debug: app.debugOpen,
    buffer: cap.buffer,
  };

  // P3 (`flowSeed`): attach predicted downsampled flow seed when enabled
  if (app.flowSeedEnabled && app.flowSeed) {
    const inp = app.flowSeedPredictIn;
    inp.tFrameMs = tFrameMs;
    inp.cropX = cap.cropX || 0;
    inp.cropY = cap.cropY || 0;
    inp.fPx = computeFocalLengthPx(app.lastSrcW || cap.width, app.lastSrcH || cap.height);
    inp.dsScale = 4;
    const seed = app.flowSeed.predict(inp);
    postMsg.predFlowDxDs = seed.predDxDs;
    postMsg.predFlowDyDs = seed.predDyDs;
  }

  app.worker.postMessage(postMsg, [cap.buffer]);
}

function handleWorkerMessage(event) {
  const msg = event.data;
  if (!msg) return;

  // P7 (`fastPoll`): send one-time warmup message after worker reports 'ready'
  if (msg.type === 'ready') {
    if (app.fastPollEnabled && !app.workerWarmedUp && app.worker) {
      app.workerWarmedUp = true;
      app.worker.postMessage({
        type: 'warmup',
        width: msg.width || app.frameWidth,
        height: msg.height || app.frameHeight,
        flags: toWorkerMask(),
      });
    }
    return;
  }

  if (msg.type !== 'result') return;

  app.workerBusy = false;

  if (msg.buffer) {
    const returnedView = new Uint8Array(msg.buffer);
    if (app.pendingPgmCapture) {
      app.pendingPgmCapture = false;
      downloadLumaAsPGM(returnedView, msg.frameW || app.frameWidth, msg.frameH || app.frameHeight);
    }
    // GR3/AT4 (`tapeRecord`): capture raw Y-plane frame + golden payloads when recording
    if (app.tapeRecorder && app.tapeRecording) {
      const stBefore = app.tapeRecorder.getStats();
      if (stBefore.frameCount + app.tapeInFlight >= stBefore.maxFrames) {
        if (stBefore.frameCount >= stBefore.maxFrames) {
          finishIndexTapeRecording({ capReached: true });
        }
      } else {
        const detPayloads = Array.isArray(msg.detections) && msg.detections.length > 0
          ? msg.detections.map((d) => d.payload).filter(Boolean)
          : (msg.payload ? [msg.payload] : []);
        for (let i = 0; i < detPayloads.length; i++) app.tapePayloads.add(detPayloads[i]);
        app.tapeInFlight++;
        app.tapeRecorder.pushFrame({
          frameId: msg.frameId || 0,
          tFrameMs: msg.tFrameMs || performance.now(),
          fps: Math.round(app.fpsValue * 10) / 10,
          width: msg.frameW || app.frameWidth,
          height: msg.frameH || app.frameHeight,
          cropX: msg.cropX || 0,
          cropY: msg.cropY || 0,
          luma: returnedView,
          expectedPayloads: detPayloads,
        }).then(() => {
          app.tapeInFlight = Math.max(0, app.tapeInFlight - 1);
          if (!app.tapeRecorder) return;
          const st = app.tapeRecorder.getStats();
          if (app.tapeRecording) {
            if (els.btnTape) els.btnTape.textContent = `Save .dbct (${st.frameCount}/${st.maxFrames})`;
            if (st.frameCount >= st.maxFrames) {
              finishIndexTapeRecording({ capReached: true });
            }
          }
        });
      }
    }
    recycleFrameBuffer(returnedView, lastTransferredWasWebCodecs);
  }

  // P7 (`fastPoll`): immediately dispatch the 1 queued latest frame if present
  if (app.fastPollEnabled && app.state === 'SCANNING' && app.queuedFrame) {
    const nextCap = app.queuedFrame;
    app.queuedFrame = null;
    app.workerBusy = true;
    try {
      dispatchLiveFrame(nextCap, nextCap.tFrameMs);
    } catch (err) {
      console.error('[main] Queued frame dispatch error:', err);
      app.workerBusy = false;
    }
  }

  // C5 (`cropAtSource`): back-project cropped detection & RoI coordinates into full-frame space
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

  const now = performance.now();

  // P3 (`flowSeed`) & P15 (`overlayPredict`): feed measured worker optical flow when confident
  if ((app.flowSeedEnabled || app.overlayPredictEnabled) && msg.flowConf > 0) {
    const resTsMs = msg.tFrameMs > 0 ? msg.tFrameMs : now;
    if (app.flowSeedEnabled && app.flowSeed) {
      const sp = app.flowSeedSplitIn;
      sp.flowDxFull = msg.flowDx || 0;
      sp.flowDyFull = msg.flowDy || 0;
      sp.flowConf = msg.flowConf;
      sp.tFrameMs = resTsMs;
      sp.fPx = computeFocalLengthPx(app.lastSrcW || app.frameWidth, app.lastSrcH || app.frameHeight);
      sp.dsScale = 4;
      app.flowSeed.splitFlow(sp);
    }
    if (app.overlayPredictEnabled && app.overlayPredictor) {
      const rawDt = app.lastFlowResultTsMs > 0 ? (resTsMs - app.lastFlowResultTsMs) : 33.333333333333336;
      const dtMs = rawDt > 1 && rawDt <= 250 ? rawDt : 33.333333333333336;
      const s = app.overlayMotionSample;
      s.tsMs = resTsMs;
      s.omegaXRad = 0;
      s.omegaYRad = 0;
      s.focalPx = 0;
      s.flowVxPxPerSec = 0;
      s.flowVyPxPerSec = 0;
      s.flowDxPx = msg.flowDx || 0;
      s.flowDyPx = msg.flowDy || 0;
      s.dtMs = dtMs;
      pushOverlayMotionSample(app.overlayPredictor, s);
    }
    app.lastFlowResultTsMs = resTsMs;
  }

  app.fpsFrames++;
  if (app.fpsWindowStart === 0) {
    app.fpsWindowStart = now;
  } else if (now - app.fpsWindowStart >= 500) {
    app.fpsValue = (app.fpsFrames * 1000) / (now - app.fpsWindowStart);
    app.fpsFrames = 0;
    app.fpsWindowStart = now;
  }

  app.lastResult = msg;
  if (app.cropFollowRoiEnabled) {
    app.followCropCtl.updateFromResult(msg);
  }
  updateTelemetryHUD(msg, now);
  drawHudOverlay(msg);
  if (app.debugOpen && msg.debug) {
    renderDebugPipeline(msg);
  }
  if (app.debugOpen) {
    updateDebugPanelLive(msg, now);
  }
}

function estimateCode128Modules(payloadLen) {
  return 11 * (payloadLen > 0 ? payloadLen : 12) + 55;
}

function updateTelemetryHUD(msg, now) {
  const totalPipelineMs = (msg.tCaptureMs || 0) + (msg.tTotalMs || 0);
  els.hudCapture.textContent = `${(msg.tCaptureMs || 0).toFixed(1)} ms`;
  els.hudRoi.textContent = `${(msg.tRoiMs || 0).toFixed(2)} ms`;
  els.hudDecode.textContent = `${(msg.tDecodeMs || 0).toFixed(2)} ms`;
  els.hudTotal.textContent = `${totalPipelineMs.toFixed(1)} ms`;
  els.hudFps.textContent = `${app.fpsValue.toFixed(0)} fps`;
  els.hudRes.textContent = `${app.frameWidth}×${app.frameHeight}`;
  els.hudPath.textContent = app.capturePathLabel;
  els.hudTheta.textContent = msg.roiConfidence >= ROI_CONFIDENCE_THRESHOLD
    ? `${msg.thetaDeg.toFixed(1)}°`
    : 'fan';
  els.hudAgree.textContent = `${msg.consensusCount || 0}x`;

  // U1 (flagged): p95 ring, time-to-lock, ppm, zoom/lens/exposure telemetry
  if (app.hudStatsEnabled && els.hudStatsRow) {
    els.hudStatsRow.hidden = false;
    app.tTotalRing[app.tTotalRingIdx] = msg.tTotalMs || 0;
    app.tTotalRingIdx = (app.tTotalRingIdx + 1) & 255;
    if (app.tTotalRingCount < 256) app.tTotalRingCount++;

    if (msg.roiConfidence >= ROI_CONFIDENCE_THRESHOLD && app.sceneLockStartMs === 0) {
      app.sceneLockStartMs = now;
    }
    if (now - app.lastStatsComputeMs >= 500 && app.tTotalRingCount > 0) {
      app.lastStatsComputeMs = now;
      const n = app.tTotalRingCount;
      for (let i = 0; i < n; i++) app.tTotalScratch[i] = app.tTotalRing[i];
      const slice = app.tTotalScratch.subarray(0, n);
      slice.sort();
      const p95 = slice[Math.min(n - 1, Math.floor(n * 0.95))];
      app.lastP95Ms = p95;
      if (els.hudP95) els.hudP95.textContent = `${p95.toFixed(1)}ms`;
      if (app.camera && app.camera.track) {
        const expInfo = getExposureInfo(app.camera.track);
        if (els.hudExp) els.hudExp.textContent = formatExposureLabel(expInfo);
        const st = typeof app.camera.track.getSettings === 'function' ? app.camera.track.getSettings() : {};
        if (els.hudZoom) els.hudZoom.textContent = st.zoom !== undefined ? `${Number(st.zoom).toFixed(1)}×` : 'n/a';
        if (els.hudLens) els.hudLens.textContent = app.camera.track.label || 'rear';
      }
    }
  }

  app.lastFrameNewPayloads.clear();
  const dets = Array.isArray(msg.detections) && msg.detections.length > 0
    ? msg.detections
    : (msg.detected === 1 && msg.payload ? [msg] : []);

  if (dets.length > 0) {
    let newestDet = null;
    for (let i = 0; i < dets.length; i++) {
      const d = dets[i];
      if (!d.payload) continue;
      const isNewInCart = !app.seenPayloads.has(d.payload);
      const shouldLog = app.isStaticMode || isNewInCart;

      if (shouldLog) {
        app.seenPayloads.add(d.payload);
        app.lastFrameNewPayloads.add(d.payload);
        recordDecodeHistory(d.payload, msg.tTotalMs || 0, app.sourceTag);
        newestDet = d;
      }
    }

    const displayDet = newestDet || dets[0];
    app.lastPayload = displayDet.payload;
    app.lastPayloadAtMs = now;

    els.payloadValue.textContent = dets.length > 1
      ? `${displayDet.payload}  (+${dets.length - 1} in frame)`
      : displayDet.payload;
    els.payloadMeta.textContent =
      `CODE 128 • ${displayDet.consensusCount} scanlines • θ=${displayDet.thetaDeg.toFixed(1)}° • ` +
      `worker ${(msg.tTotalMs || 0).toFixed(2)} ms • ${app.seenPayloads.size} unique`;
    if (displayDet.payloadHex) {
      els.payloadHex.hidden = false;
      els.payloadHex.textContent = `HEX: ${displayDet.payloadHex}`;
    }
    els.payloadCard.classList.add('locked');

    if (newestDet) {
      playDecodeBeep();
      els.payloadCard.classList.remove('flash');
      void els.payloadCard.offsetWidth;
      els.payloadCard.classList.add('flash');
      if (app.overlayDim) app.overlayDim.notifyLock();
    }

    if (app.hudStatsEnabled) {
      if (app.lastAnyDetectMs === 0 || (now - app.lastAnyDetectMs) > 500) {
        const refStart = app.sceneLockStartMs || app.scanStartMs || now;
        app.lastLockMs = Math.max(0, Math.round(now - refStart));
        if (els.hudLock) els.hudLock.textContent = `${app.lastLockMs}ms`;
      }
      app.lastAnyDetectMs = now;
      app.sceneLockStartMs = 0;
      if (displayDet.roiMajorLen > 0 && els.hudPpm) {
        const ppm = displayDet.roiMajorLen / estimateCode128Modules(displayDet.payload.length);
        app.lastPpm = ppm;
        els.hudPpm.textContent = `${ppm.toFixed(2)}ppm`;
      }
    }
    if (app.debugLogEnabled) {
      console.log(
        `[DBC] ${displayDet.payload} cx=${Math.round(displayDet.roiCenterX || 0)} cy=${Math.round(displayDet.roiCenterY || 0)} ` +
        `lenPx=${Math.round(displayDet.roiMajorLen || 0)} theta=${(displayDet.thetaDeg || 0).toFixed(1)} tFrame=${(msg.tFrameMs || 0).toFixed(1)}`
      );
    }
  } else if (app.isStaticMode) {
    app.lastPayload = null;
    els.payloadCard.classList.remove('locked');
    els.payloadValue.textContent = 'No Code 128 decoded';
    els.payloadMeta.textContent =
      msg.roiConfidence >= ROI_CONFIDENCE_THRESHOLD
        ? `RoI locked (conf=${msg.roiConfidence.toFixed(2)}, θ=${msg.thetaDeg.toFixed(1)}°) — non-Code128 or unreadable • ${(msg.tTotalMs || 0).toFixed(2)} ms`
        : `No barcode RoI above threshold • ${(msg.tTotalMs || 0).toFixed(2)} ms`;
    els.payloadHex.hidden = true;
    els.payloadHex.textContent = '';
  } else if (app.lastPayload && (now - app.lastPayloadAtMs) > 2500) {
    els.payloadCard.classList.remove('locked');
  }
}

/**
 * Renders Stage 1a (downsampled luma + cast scanlines), Stage 1b (2D Structure Tensor
 * coherence/angle heatmap + Top-K clusters), Stage 2–3 (1D scanline waveform + reconstructed
 * binary bar/space strip), and Stage 4–5 (ASCII Hex + Code 128 raw symbol table).
 */

const DEBUG_UI_INTERVAL_MS = 200;

function applyLiveFlagSideEffects(name, enabled) {
  if (name === 'verticalMode') app.verticalMode = enabled;
  else if (name === 'hudStats') {
    app.hudStatsEnabled = enabled;
    if (els.hudStatsRow && !enabled) els.hudStatsRow.hidden = true;
  } else if (name === 'cropFollowRoi') app.cropFollowRoiEnabled = enabled;
  else if (name === 'overlayAlign') app.overlayAlignEnabled = enabled;
  else if (name === 'flowSeed') {
    app.flowSeedEnabled = enabled;
    if (enabled && !app.flowSeed) app.flowSeed = createFlowSeedEstimator();
    if (enabled) ensureMotionSensorListener();
  } else if (name === 'overlayPredict') {
    app.overlayPredictEnabled = enabled;
    if (enabled && !app.overlayPredictor) app.overlayPredictor = createOverlayMotionPredictor();
    if (enabled) ensureMotionSensorListener();
  }
}

function redispatchStaticIfNeeded() {
  if (!app.isStaticMode || app.workerBusy) return;
  if (app.previewImage) {
    dispatchStaticImage(
      app.previewImage,
      app.lastStaticLabel || 'Static image',
      app.capturePathLabel,
      app.sourceTag,
      app.previewGtBbox
    );
  } else if (app.syntheticPreviewLuma) {
    const copy = new Uint8Array(app.syntheticPreviewLuma);
    lastTransferredWasWebCodecs = false;
    app.workerBusy = true;
    ensureWorker().postMessage(
      {
        type: 'frame',
        frameId: ++app.frameId,
        flags: toWorkerMask(),
        width: app.frameWidth,
        height: app.frameHeight,
        byteOffset: 0,
        tCaptureMs: 0.0,
        debug: app.debugOpen,
        buffer: copy.buffer,
      },
      [copy.buffer]
    );
  }
}

function updateDebugPanelLive(msg, now) {
  const panel = app.debugPanel;
  if (!panel || !app.debugSnap) return;
  if (now - app.lastDebugUiMs < DEBUG_UI_INTERVAL_MS) return;
  app.lastDebugUiMs = now;

  const snap = app.debugSnap;
  const daOn = isOn('decodeAnchor');
  snap.decodeAnchor.on = daOn ? 1 : 0;
  if (daOn && msg) {
    const det = (Array.isArray(msg.detections) && msg.detections.length > 0) ? msg.detections[0] : msg;
    if (det && ((det.detected === 1) || (det.roiW | 0) > 0)) {
      const bx = (det.roiX || 0) + (det.roiW || 0) * 0.5;
      const by = (det.roiY || 0) + (det.roiH || 0) * 0.5;
      snap.decodeAnchor.errX = (det.roiCenterX || 0) - bx;
      snap.decodeAnchor.errY = (det.roiCenterY || 0) - by;
      snap.decodeAnchor.errPx = Math.hypot(snap.decodeAnchor.errX, snap.decodeAnchor.errY);
    }
    snap.theta = typeof msg.thetaDeg === 'number' ? msg.thetaDeg : 0;
    snap.agree = msg.consensusCount || 0;
  }

  const cropOn = app.cropFollowRoiEnabled;
  snap.cropFollow.on = cropOn ? 1 : 0;
  if (cropOn) {
    snap.cropFollow.x = app.lastCropX;
    snap.cropFollow.y = app.lastCropY;
    snap.cropFollow.w = app.lastCropW || app.lastSendW;
    snap.cropFollow.h = app.lastCropH || app.lastSendH;
    snap.cropFollow.srcW = app.lastSrcW;
    snap.cropFollow.srcH = app.lastSrcH;
  }

  snap.blurGate.on = 0;

  const hsOn = app.hudStatsEnabled;
  snap.hudStats.on = hsOn ? 1 : 0;
  if (hsOn) {
    snap.hudStats.p95 = app.lastP95Ms;
    snap.hudStats.lockMs = app.lastLockMs;
    snap.hudStats.ppm = app.lastPpm;
    snap.hudStats.speed = els.hudSpeed ? els.hudSpeed.textContent : '--';
    snap.hudStats.zoom = els.hudZoom ? els.hudZoom.textContent : 'n/a';
    snap.hudStats.exp = els.hudExp ? els.hudExp.textContent : 'auto';
  }

  snap.arWall.on = 0;
  snap.arCompose.on = 0;

  const grid = app.uboatGrid;
  if (grid) {
    const total = (grid.rows * grid.cols) | 0;
    const states = snap.wall.states;
    const seen = app.seenPayloads;
    let read = 0;
    for (let i = 0; i < total; i++) {
      const hit = seen && grid.payloads[i] && seen.has(grid.payloads[i]) ? 1 : 0;
      states[i] = hit;
      read += hit;
    }
    if (read === total && app.uboatCompleteMs < 0) app.uboatCompleteMs = now;
    snap.wall.visible = 1;
    snap.wall.rows = grid.rows;
    snap.wall.cols = grid.cols;
    snap.wall.sweepStartMs = app.uboatSweepStartMs;
    snap.wall.completeMs = app.uboatCompleteMs;
    snap.wall.nowMs = now;
  } else {
    snap.wall.visible = 0;
  }

  panel.updateLive(snap);
}

function mountIndexDebugPanel() {
  const root = document.getElementById('debug-panel-root');
  if (!root) return;
  app.debugSnap = {
    decodeAnchor: { on: 0, errX: 0, errY: 0, errPx: 0 },
    blurGate: { on: 0, modules: 0, dps: 0, warn: 0, skip: 0 },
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
      states: new Uint8Array(64),
      sweepStartMs: -1,
      completeMs: -1,
      nowMs: 0,
    },
  };
  const pipeline = document.getElementById('dbg-pipeline');
  app.debugPanel = mountDebugPanel(root, {
    document,
    describeFlags: describe,
    setFlag,
    toWorkerMask,
    resetToDefaults,
    describeSimFlags,
    setSimFlag,
    pipelineSlot: pipeline,
    showWall: false,
    onChange(name, enabled, meta) {
      applyLiveFlagSideEffects(name, enabled);
      if (!meta.reload) redispatchStaticIfNeeded();
      if (app.debugOpen) updateDebugPanelLive(app.lastResult, performance.now());
    },
    onReset() {
      applyLiveFlagSideEffects('verticalMode', isOn('verticalMode'));
      applyLiveFlagSideEffects('hudStats', isOn('hudStats'));
      applyLiveFlagSideEffects('cropFollowRoi', isOn('cropFollowRoi'));
      applyLiveFlagSideEffects('overlayAlign', isOn('overlayAlign'));
      applyLiveFlagSideEffects('flowSeed', isOn('flowSeed'));
      applyLiveFlagSideEffects('overlayPredict', isOn('overlayPredict'));
      redispatchStaticIfNeeded();
    },
  });
}

function renderDebugPipeline(msg) {
  const dbg = msg.debug;
  if (!dbg) return;

  const fullW = app.frameWidth;
  const fullH = app.frameHeight;
  const dsScale = 1 << dbg.dsShift;
  els.dbgDims.textContent = `${fullW}×${fullH} (÷${dsScale})`;
  els.dbgDsInfo.textContent = `${dbg.dsW}×${dbg.dsH}`;
  els.dbgClusterInfo.textContent = `${dbg.clusters.length} RoI`;
  els.dbgRunInfo.textContent = `L${dbg.waveLineIdx} · ${dbg.runCount} runs`;

  // 1a. Downsampled Y Luma + Cast Scanlines
  const lumaCanvas = els.dbgLumaCanvas;
  if (lumaCanvas.width !== dbg.dsW || lumaCanvas.height !== dbg.dsH) {
    lumaCanvas.width = dbg.dsW;
    lumaCanvas.height = dbg.dsH;
  }
  const lumaImg = dbgLumaCtx.createImageData(dbg.dsW, dbg.dsH);
  const lumaRgba = lumaImg.data;
  const ds = dbg.downsampled;
  for (let i = 0, j = 0; i < ds.length; i++, j += 4) {
    const v = ds[i];
    lumaRgba[j] = v;
    lumaRgba[j + 1] = v;
    lumaRgba[j + 2] = v;
    lumaRgba[j + 3] = 255;
  }
  dbgLumaCtx.putImageData(lumaImg, 0, 0);

  // Overlay Stage 2 scanlines on downsampled luma
  const invDs = 1 / dsScale;
  for (let i = 0; i < dbg.scanlines.length; i++) {
    const s = dbg.scanlines[i];
    dbgLumaCtx.strokeStyle = s.active ? '#22d3ee' : 'rgba(250, 204, 21, 0.55)';
    dbgLumaCtx.lineWidth = s.active ? 2 : 1;
    dbgLumaCtx.beginPath();
    dbgLumaCtx.moveTo(s.x0 * invDs, s.y0 * invDs);
    dbgLumaCtx.lineTo(s.x1 * invDs, s.y1 * invDs);
    dbgLumaCtx.stroke();
  }

  // 1b. Structure Tensor Coherence & Orientation Pseudo-Image + Top-K Cluster Boxes
  const tensorCanvas = els.dbgTensorCanvas;
  if (tensorCanvas.width !== dbg.dsW || tensorCanvas.height !== dbg.dsH) {
    tensorCanvas.width = dbg.dsW;
    tensorCanvas.height = dbg.dsH;
  }
  dbgTensorCtx.fillStyle = '#020617';
  dbgTensorCtx.fillRect(0, 0, dbg.dsW, dbg.dsH);

  const cellPx = 8; // 8x8 downsampled pixels per tensor block
  for (let by = 0; by < dbg.gridH; by++) {
    for (let bx = 0; bx < dbg.gridW; bx++) {
      const idx = by * dbg.gridW + bx;
      const coh = dbg.blockCoherence[idx];
      if (coh <= 0.1) continue;

      const active = dbg.blockState[idx] > 0;
      const angRad = 0.5 * Math.atan2(dbg.blockDirSin2[idx], dbg.blockDirCos2[idx]);
      let deg = (angRad * 180) / Math.PI;
      if (deg < 0) deg += 180;
      // Map orientation [0, 180) -> hue [180..540] (cyan=0°, lime=45°, magenta=90°, orange=135°)
      const hue = (180 + deg * 2) % 360;
      const light = active ? Math.min(62, 18 + coh * 45) : Math.min(26, coh * 22);
      const sat = active ? 92 : 35;
      dbgTensorCtx.fillStyle = `hsl(${hue.toFixed(0)}, ${sat}%, ${light.toFixed(0)}%)`;
      dbgTensorCtx.fillRect(bx * cellPx, by * cellPx, cellPx - 1, cellPx - 1);
    }
  }

  // Draw raw Stage 1 RoI cluster boxes subtly in amber, then decoded detections cleanly in bright green
  const detList = Array.isArray(msg.detections) && msg.detections.length > 0 ? msg.detections : null;
  dbgTensorCtx.font = 'bold 10px monospace';
  const showClusterLabels = dbg.clusters.length <= 6;
  for (let c = 0; c < dbg.clusters.length; c++) {
    const cl = dbg.clusters[c];
    dbgTensorCtx.strokeStyle = detList ? 'rgba(245, 158, 11, 0.5)' : (c === 0 ? '#4ade80' : '#f59e0b');
    dbgTensorCtx.lineWidth = 1;
    const rx = cl.x * invDs;
    const ry = cl.y * invDs;
    const rw = cl.w * invDs;
    const rh = cl.h * invDs;
    dbgTensorCtx.strokeRect(rx, ry, rw, rh);
    if (showClusterLabels) {
      dbgTensorCtx.fillStyle = c === 0 ? '#4ade80' : '#f59e0b';
      dbgTensorCtx.fillText(`#${c}`, rx + 2, Math.max(10, ry + 10));
    }
  }
  if (detList) {
    dbgTensorCtx.strokeStyle = '#4ade80';
    dbgTensorCtx.lineWidth = 2;
    for (let d = 0; d < detList.length; d++) {
      const det = detList[d];
      dbgTensorCtx.strokeRect(det.roiX * invDs, det.roiY * invDs, det.roiW * invDs, det.roiH * invDs);
    }
    els.dbgClusterInfo.textContent = `${detList.length} hit / ${dbg.clusters.length} RoI`;
  }

  // 2–3. 1D Scanline Luma Waveform (top) + Reconstructed Bar/Space Pseudo-Barcode Strip (bottom)
  const wCanvas = els.dbgWaveCanvas;
  const wW = wCanvas.width;
  const wH = wCanvas.height;
  dbgWaveCtx.fillStyle = '#020617';
  dbgWaveCtx.fillRect(0, 0, wW, wH);

  const wave = dbg.waveLuma;
  const waveTop = 4;
  const waveH = 54;
  const stripTop = 64;
  const stripH = 24;

  // Midline grid
  dbgWaveCtx.strokeStyle = 'rgba(148, 163, 184, 0.2)';
  dbgWaveCtx.lineWidth = 1;
  dbgWaveCtx.beginPath();
  dbgWaveCtx.moveTo(0, waveTop + waveH * 0.5);
  dbgWaveCtx.lineTo(wW, waveTop + waveH * 0.5);
  dbgWaveCtx.stroke();

  if (wave.length > 1) {
    const xScale = wW / (wave.length - 1);
    dbgWaveCtx.strokeStyle = '#38bdf8';
    dbgWaveCtx.lineWidth = 1.25;
    dbgWaveCtx.beginPath();
    for (let i = 0; i < wave.length; i++) {
      const px = i * xScale;
      const py = waveTop + waveH - (wave[i] / 255) * waveH;
      if (i === 0) dbgWaveCtx.moveTo(px, py);
      else dbgWaveCtx.lineTo(px, py);
    }
    dbgWaveCtx.stroke();

    // Draw reconstructed binary bars/spaces directly from Stage 3 runWidthsQ8 & runIsBar
    dbgWaveCtx.fillStyle = '#e2e8f0';
    dbgWaveCtx.fillRect(0, stripTop, wW, stripH);

    let posPx = 0;
    const scaleRun = wW / wave.length;
    for (let r = 0; r < dbg.runCount; r++) {
      const runPx = dbg.runWidthsQ8[r] / 256;
      const x0 = posPx * scaleRun;
      const rw = Math.max(0.75, runPx * scaleRun);
      if (dbg.runIsBar[r] === 1) {
        dbgWaveCtx.fillStyle = '#090d14';
        dbgWaveCtx.fillRect(x0, stripTop, rw, stripH);
      }
      // Subtle edge transition tick above strip
      dbgWaveCtx.fillStyle = dbg.runIsBar[r] === 1 ? '#22c55e' : '#f43f5e';
      dbgWaveCtx.fillRect(x0, stripTop - 4, 1, 4);
      posPx += runPx;
    }
  }

  // 4–5. Hex & Code 128 Symbol Breakdown (supports both single and multi-barcode arrays)
  if (detList && detList.length > 1) {
    let html = `<div style="color:#4ade80;font-weight:700;margin-bottom:3px;">${detList.length} CODE 128 DECODED (wave shows #1: ${escapeHtml(detList[0].payload)})</div>`;
    html += `<div style="color:#facc15;margin-bottom:4px;">#1 SYMS: ${escapeHtml(detList[0].symbolsHex || '')}</div>`;
    for (let i = 0; i < detList.length; i++) {
      const d = detList[i];
      html += `<div><span style="color:#4ade80;">#${i + 1} ${escapeHtml(d.payload)}</span> <span style="color:#7dd3fc;">[${escapeHtml(d.payloadHex || '')}]</span></div>`;
    }
    els.dbgHexBox.innerHTML = html;
  } else if (msg.detected === 1 && msg.payload) {
    els.dbgHexBox.innerHTML =
      `<div style="color:#4ade80;font-weight:700;">ASCII: ${escapeHtml(msg.payload)}</div>` +
      `<div style="color:#7dd3fc;">HEX  : ${escapeHtml(msg.payloadHex || '')}</div>` +
      `<div style="color:#facc15;">SYMS : ${escapeHtml(msg.symbolsHex || '')}</div>`;
  } else {
    els.dbgHexBox.textContent =
      `No Code 128 lock (RoI conf=${(msg.roiConfidence || 0).toFixed(2)}, θ=${(msg.thetaDeg || 0).toFixed(1)}°, runs=${dbg.runCount})`;
  }
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function drawHudOverlay(msg) {
  const canvas = els.canvas;
  let cssW;
  let cssH;
  let dpr;
  if (app.overlayAlignEnabled) {
    const sz = syncOverlayCanvasSize(canvas, app.isStaticMode ? canvas : els.video);
    if (!sz.ok) return;
    cssW = sz.cssW;
    cssH = sz.cssH;
    dpr = sz.dpr;
  } else {
    dpr = window.devicePixelRatio || 1;
    cssW = canvas.clientWidth | 0;
    cssH = canvas.clientHeight | 0;
    if (cssW <= 0 || cssH <= 0) return;

    const targetW = Math.round(cssW * dpr);
    const targetH = Math.round(cssH * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
  }

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);

  let srcW = app.frameWidth;
  let srcH = app.frameHeight;
  let fit = app.isStaticMode ? 'contain' : 'cover';
  if (app.overlayAlignEnabled) {
    if (!app.isStaticMode) {
      const liveTrack = app.camera ? app.camera.track : null;
      const real = readRealFrameSize(els.video, liveTrack, null, srcW, srcH);
      srcW = real.width || srcW;
      srcH = real.height || srcH;
      const cs = typeof getComputedStyle === 'function' ? getComputedStyle(els.video).objectFit : 'cover';
      fit = cs === 'contain' ? 'contain' : 'cover';
    }
  }

  const fm = createFrameToScreenMapper({ frameW: srcW, frameH: srcH, cssW, cssH, fit });
  const scale = fm.scale;
  const drawW = fm.drawW;
  const drawH = fm.drawH;
  const offX = fm.offsetX;
  const offY = fm.offsetY;

  if (app.previewImage) {
    ctx.drawImage(app.previewImage, offX, offY, drawW, drawH);
  } else if (app.syntheticPreviewLuma) {
    ensureFallbackCanvas(srcW, srcH);
    const imgData = app.fallbackCtx.createImageData(srcW, srcH);
    const rgba = imgData.data;
    const luma = app.syntheticPreviewLuma;
    for (let i = 0, j = 0; i < luma.length; i++, j += 4) {
      const v = luma[i];
      rgba[j] = v;
      rgba[j + 1] = v;
      rgba[j + 2] = v;
      rgba[j + 3] = 255;
    }
    app.fallbackCtx.putImageData(imgData, 0, 0);
    ctx.drawImage(app.fallbackCanvas, offX, offY, drawW, drawH);
  }

  if (!app.isStaticMode) {
    let gx;
    let gy;
    let guideW;
    let guideH;
    let strokeStyle = 'rgba(255, 255, 255, 0.30)';
    if (app.overlayAlignEnabled) {
      // Map guide directly from frame coordinates via mapFrameToScreen / mapRectToScreen
      const isTall = isOn('tallGuide');
      const fGuideH = isTall ? srcH * 0.52 : srcH * 0.30;
      const fGuideW = isTall ? (fGuideH / 1.75) : Math.min(srcW * 0.72, fGuideH * 2.2);
      const rGuide = fm.mapRectToScreen((srcW - fGuideW) * 0.5, (srcH - fGuideH) * 0.5, fGuideW, fGuideH);
      gx = rGuide.x;
      gy = rGuide.y;
      guideW = rGuide.w;
      guideH = rGuide.h;
      if (isTall) {
        strokeStyle = (msg && msg.roiConfidence >= ROI_CONFIDENCE_THRESHOLD)
          ? 'rgba(56, 189, 248, 0.85)'
          : 'rgba(255, 255, 255, 0.55)';
      }
    } else if (isOn('tallGuide')) {
      // U3 (flagged): tall 1:1.75 (2 x 3.5 in) centered framing guide with RoI confidence pulse
      const longAxis = Math.max(cssW, cssH);
      guideH = Math.min(cssH * 0.62, longAxis * 0.50);
      guideW = guideH / 1.75;
      if (msg && msg.roiConfidence >= ROI_CONFIDENCE_THRESHOLD) {
        strokeStyle = 'rgba(56, 189, 248, 0.85)';
      } else {
        strokeStyle = 'rgba(255, 255, 255, 0.55)';
      }
      gx = (cssW - guideW) * 0.5;
      gy = (cssH - guideH) * 0.5;
    } else {
      guideW = Math.min(cssW * 0.72, 420);
      guideH = Math.min(cssH * 0.30, 190);
      gx = (cssW - guideW) * 0.5;
      gy = (cssH - guideH) * 0.5;
    }
    ctx.strokeStyle = strokeStyle;
    ctx.lineWidth = 2;
    const corner = 22;
    ctx.beginPath();
    ctx.moveTo(gx, gy + corner); ctx.lineTo(gx, gy); ctx.lineTo(gx + corner, gy);
    ctx.moveTo(gx + guideW - corner, gy); ctx.lineTo(gx + guideW, gy); ctx.lineTo(gx + guideW, gy + corner);
    ctx.moveTo(gx + guideW, gy + guideH - corner); ctx.lineTo(gx + guideW, gy + guideH); ctx.lineTo(gx + guideW - corner, gy + guideH);
    ctx.moveTo(gx + corner, gy + guideH); ctx.lineTo(gx, gy + guideH); ctx.lineTo(gx, gy + guideH - corner);
    ctx.stroke();
  }

  if (app.previewGtBbox) {
    const b = app.previewGtBbox;
    const gr = fm.mapRectToScreen(b.minX, b.minY, b.maxX - b.minX, b.maxY - b.minY);
    ctx.save();
    ctx.strokeStyle = 'rgba(34, 211, 238, 0.85)';
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 4]);
    ctx.strokeRect(gr.x, gr.y, gr.w, gr.h);
    ctx.restore();
  }

  if (!msg) return;

  // P15 (`overlayPredict`): motion-compensate frame coordinates from capture to draw
  let shiftDx = 0;
  let shiftDy = 0;
  if (app.overlayPredictEnabled && !app.isStaticMode && app.overlayPredictor) {
    const drawTsMs = performance.now();
    const captureTsMs = msg.tFrameMs > 0
      ? msg.tFrameMs
      : (msg.tCaptureMs > 0 ? (drawTsMs - msg.tCaptureMs - (msg.tTotalMs || 0)) : 0);
    if (captureTsMs > 0) {
      computeOverlayShift(app.overlayPredictor, captureTsMs, drawTsMs, app.overlayShiftOut);
      shiftDx = app.overlayShiftOut.dx;
      shiftDy = app.overlayShiftOut.dy;
    }
  }

  const dets = Array.isArray(msg.detections) && msg.detections.length > 0
    ? msg.detections
    : null;

  if (dets) {
    ctx.font = 'bold 12px ui-monospace, monospace';
    for (let i = 0; i < dets.length; i++) {
      const d = dets[i];
      if (d.roiW <= 0 || d.roiH <= 0) continue;
      const isFresh = app.isStaticMode || app.lastFrameNewPayloads.has(d.payload);
      const box = fm.mapRectToScreen(d.roiX + shiftDx, d.roiY + shiftDy, d.roiW, d.roiH, app.overlayBoxScratch);

      // Bright green for newly captured barcode; calm blue for already-scanned box in view
      const boxColor = isFresh ? '#00ff7f' : '#38bdf8';
      ctx.strokeStyle = boxColor;
      ctx.lineWidth = isFresh ? 3 : 2;
      ctx.strokeRect(box.x, box.y, box.w, box.h);

      const rad = (d.thetaDeg * Math.PI) / 180;
      const halfFrame = Math.max(36 / Math.max(0.01, scale), d.roiMajorLen * 0.5);
      const fx0 = (d.x0 !== undefined && app.overlayAlignEnabled ? d.x0 : (d.roiCenterX - Math.cos(rad) * halfFrame)) + shiftDx;
      const fy0 = (d.y0 !== undefined && app.overlayAlignEnabled ? d.y0 : (d.roiCenterY - Math.sin(rad) * halfFrame)) + shiftDy;
      const fx1 = (d.x1 !== undefined && app.overlayAlignEnabled ? d.x1 : (d.roiCenterX + Math.cos(rad) * halfFrame)) + shiftDx;
      const fy1 = (d.y1 !== undefined && app.overlayAlignEnabled ? d.y1 : (d.roiCenterY + Math.sin(rad) * halfFrame)) + shiftDy;
      const p0 = fm.mapFrameToScreen(fx0, fy0, app.overlayPt0Scratch);
      const p1 = fm.mapFrameToScreen(fx1, fy1, app.overlayPt1Scratch);
      ctx.strokeStyle = isFresh ? '#ff33cc' : 'rgba(56, 189, 248, 0.7)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      ctx.lineTo(p1.x, p1.y);
      ctx.stroke();

      // Label pill above each box
      const tag = isFresh ? d.payload : `✓ ${d.payload}`;
      const textW = ctx.measureText(tag).width + 10;
      const labelY = Math.max(20, box.y - 6);
      ctx.fillStyle = isFresh ? 'rgba(6, 40, 24, 0.88)' : 'rgba(15, 23, 42, 0.84)';
      ctx.fillRect(box.x, labelY - 15, textW, 18);
      ctx.fillStyle = boxColor;
      ctx.fillText(tag, box.x + 5, labelY - 2);
    }
    return;
  }

  if (msg.roiConfidence < ROI_CONFIDENCE_THRESHOLD || msg.roiW <= 0 || msg.roiH <= 0) {
    return;
  }

  const rBox = fm.mapRectToScreen(msg.roiX + shiftDx, msg.roiY + shiftDy, msg.roiW, msg.roiH, app.overlayBoxScratch);
  ctx.strokeStyle = msg.detected === 1 ? '#00ff7f' : '#38bdf8';
  ctx.lineWidth = msg.detected === 1 ? 3 : 2;
  ctx.strokeRect(rBox.x, rBox.y, rBox.w, rBox.h);

  const rad = (msg.thetaDeg * Math.PI) / 180;
  const halfFrame = Math.max(40 / Math.max(0.01, scale), msg.roiMajorLen * 0.5);
  const p0 = fm.mapFrameToScreen(
    msg.roiCenterX - Math.cos(rad) * halfFrame + shiftDx,
    msg.roiCenterY - Math.sin(rad) * halfFrame + shiftDy,
    app.overlayPt0Scratch
  );
  const p1 = fm.mapFrameToScreen(
    msg.roiCenterX + Math.cos(rad) * halfFrame + shiftDx,
    msg.roiCenterY + Math.sin(rad) * halfFrame + shiftDy,
    app.overlayPt1Scratch
  );
  ctx.strokeStyle = msg.detected === 1 ? '#ff33cc' : 'rgba(255, 51, 204, 0.75)';
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.moveTo(p0.x, p0.y);
  ctx.lineTo(p1.x, p1.y);
  ctx.stroke();

  const pC = fm.mapFrameToScreen(msg.roiCenterX + shiftDx, msg.roiCenterY + shiftDy, app.overlayPtCScratch);
  ctx.fillStyle = '#ffe600';
  ctx.beginPath();
  ctx.arc(pC.x, pC.y, 4, 0, Math.PI * 2);
  ctx.fill();
}

// ============================================================================
// Live Camera Loop
// ============================================================================

async function pumpVideoFrame() {
  if (app.state !== 'SCANNING') return;

  // Schedule next camera tick BEFORE awaiting VideoFrame.copyTo() so we never miss a tick
  scheduleNextFrame();

  // U4 (`pauseCtl`): hold-to-pause or face-down gravity pause skips decoding cleanly
  if (app.pauseCtl && app.pauseCtl.isPaused()) {
    els.statusDot.dataset.state = 'paused';
    return;
  } else if (app.pauseCtl) {
    els.statusDot.dataset.state = 'scanning';
  }

  if (app.fastPollEnabled) {
    // P7 (`fastPoll`): 1 frame in-flight + 1 queued latest frame slot (replacing older unstarted frame)
    if (els.video.readyState >= 2 && !app.extractingFrame) {
      app.extractingFrame = true;
      const frameTsMs = app.lastFrameTs || performance.now();
      try {
        const cap = await extractLumaFrame(els.video);
        app.extractingFrame = false;
        if (app.state !== 'SCANNING') {
          recycleFrameBuffer(new Uint8Array(cap.buffer), cap.isWebCodecsScratch);
          return;
        }
        cap.tFrameMs = frameTsMs;
        if (!app.workerBusy) {
          app.workerBusy = true;
          dispatchLiveFrame(cap, frameTsMs);
        } else {
          // Supersede any older unstarted queued frame and recycle its buffer cleanly
          clearQueuedFrame();
          app.queuedFrame = cap;
        }
      } catch (err) {
        console.error('[main] Frame dispatch error:', err);
        app.extractingFrame = false;
      }
    }
    return;
  }

  if (!app.workerBusy && els.video.readyState >= 2) {
    app.workerBusy = true;
    const frameTsMs = app.lastFrameTs || performance.now();
    try {
      const cap = await extractLumaFrame(els.video);
      if (app.state !== 'SCANNING') {
        if (cap.isWebCodecsScratch) {
          app.webcodecsBuf = new Uint8Array(cap.buffer);
          app.webcodecsBufSize = cap.buffer.byteLength;
        } else {
          app.lumaBuffer = new Uint8Array(cap.buffer);
        }
        app.workerBusy = false;
        return;
      }
      dispatchLiveFrame(cap, frameTsMs);
    } catch (err) {
      console.error('[main] Frame dispatch error:', err);
      app.workerBusy = false;
    }
  }
}

function scheduleNextFrame() {
  if (app.state !== 'SCANNING') return;
  if (typeof els.video.requestVideoFrameCallback === 'function') {
    app.vfcHandle = els.video.requestVideoFrameCallback((now, metadata) => {
      app.lastFrameTs = (metadata && typeof metadata.captureTime === 'number') ? metadata.captureTime : now;
      app.lastMediaTime = (metadata && typeof metadata.mediaTime === 'number') ? metadata.mediaTime : 0;
      pumpVideoFrame();
    });
  } else {
    app.rafHandle = requestAnimationFrame((now) => {
      app.lastFrameTs = now;
      pumpVideoFrame();
    });
  }
}

async function startScanning(deviceId = null) {
  if (app.state === 'STARTING') return;
  unlockAudio();
  app.syntheticPreviewLuma = null;
  app.previewImage = null;
  app.previewGtBbox = null;
  app.isStaticMode = false;
  app.sourceTag = 'CAM';
  app.lastResult = null;
  app.followCropCtl.reset();
  if (app.flowSeed) app.flowSeed.reset();
  if (app.overlayPredictor) resetOverlayMotionPredictor(app.overlayPredictor);
  app.lastFlowResultTsMs = 0;
  clearQueuedFrame();
  app.extractingFrame = false;
  app.useWebCodecs = typeof VideoFrame !== 'undefined';
  clearHudCanvas();

  const reqW = app.targetPreset === '4K' ? 3840 : (app.targetPreset === '1080p' ? 1920 : 1280);
  const reqH = app.targetPreset === '4K' ? 2160 : (app.targetPreset === '1080p' ? 1080 : 720);
  setStatus('STARTING', `Requesting ${reqW}×${reqH} camera...`);
  els.btnStart.disabled = true;

  try {
    // C3 (`focusCtl`): prefer persisted lens or main camera 0 over ultrawide camera 2
    let chosenDeviceId = deviceId;
    if (!chosenDeviceId && app.focusCtlEnabled) {
      try {
        chosenDeviceId = localStorage.getItem('dbc.lensId') || null;
      } catch {}
    }
    const cam = await startCamera(els.video, {
      deviceId: chosenDeviceId,
      width: reqW,
      height: reqH,
      lock30fps: isOn('lock30fps'),
      fastShutter: app.fastShutterEnabled,
    });
    app.camera = cam;
    app.frameWidth = cam.width;
    app.frameHeight = cam.height;
    app.torchOn = false;

    // Populate camera switcher (C3 prioritizes main rear camera 0 first)
    const rawDevs = await listVideoDevices();
    app.videoDevices = (app.focusCtlEnabled || app.camProfilesEnabled) ? pickBackCameras(rawDevs) : rawDevs;
    if (app.videoDevices.length > 1) {
      const curId = cam.settings.deviceId;
      app.activeDeviceIdx = Math.max(0, app.videoDevices.findIndex((d) => d.deviceId === curId));
      els.btnSwitchCam.hidden = false;
    } else {
      els.btnSwitchCam.hidden = true;
    }

    // C2 (`camProfiles`): configure zoom slider if capabilities.zoom exists
    if (app.camProfilesEnabled && els.zoomBar && cam.capabilities && cam.capabilities.zoom) {
      const zc = cam.capabilities.zoom;
      els.zoomSlider.min = String(zc.min ?? 1);
      els.zoomSlider.max = String(Math.min(8, zc.max ?? 4));
      els.zoomSlider.step = String(zc.step ?? 0.1);
      const curZ = cam.settings && cam.settings.zoom ? cam.settings.zoom : (zc.min ?? 1);
      els.zoomSlider.value = String(curZ);
      els.zoomVal.textContent = `${Number(curZ).toFixed(1)}×`;
      els.zoomBar.hidden = false;
    } else if (els.zoomBar) {
      els.zoomBar.hidden = true;
    }

    els.hudRes.textContent = `${cam.width}×${cam.height}`;
    els.hudFocus.textContent = String(cam.focusMode);
    els.btnTorch.disabled = !cam.hasTorch;
    els.btnCapture.disabled = false;

    const worker = ensureWorker();
    worker.postMessage({ type: 'init', width: cam.width, height: cam.height, flags: toWorkerMask() });

    app.scanStartMs = performance.now();
    app.fpsWindowStart = 0;
    app.fpsFrames = 0;
    app.workerBusy = false;

    setStatus('SCANNING', `Live camera (${cam.width}×${cam.height}, Code 128)`);
    els.btnStart.textContent = 'Stop Camera';
    els.btnStart.disabled = false;
    if (app.overlayDim) app.overlayDim.notifyScanActive(true);
    scheduleNextFrame();
  } catch (err) {
    console.error('[main] Camera startup error:', err);
    setStatus('ERROR', err.message || 'Camera access failed');
    if (app.overlayDim) app.overlayDim.notifyError();
    els.btnStart.textContent = 'Start Camera';
    els.btnStart.disabled = false;
  }
}

function stopScanning() {
  if (app.overlayDim) app.overlayDim.notifyScanActive(false);
  if (app.rafHandle) cancelAnimationFrame(app.rafHandle);
  if (app.vfcHandle && typeof els.video.cancelVideoFrameCallback === 'function') {
    els.video.cancelVideoFrameCallback(app.vfcHandle);
  }
  app.rafHandle = 0;
  app.vfcHandle = 0;
  clearQueuedFrame();
  app.extractingFrame = false;
  if (app.overlayPredictor) resetOverlayMotionPredictor(app.overlayPredictor);
  app.lastFlowResultTsMs = 0;

  if (app.camera) {
    stopCamera(app.camera.stream);
    app.camera = null;
  }
  els.video.srcObject = null;
  app.torchOn = false;
  els.btnTorch.disabled = true;
  els.btnTorch.textContent = 'Torch';
  els.btnCapture.disabled = true;
  els.btnSwitchCam.hidden = true;
  els.btnStart.textContent = 'Start Camera';
  clearHudCanvas();
  setStatus('IDLE', 'Camera stopped');
}

// ============================================================================
// Static Dataset / Image Test Modes
// ============================================================================

function dispatchStaticImage(img, label, pathLabel, sourceTag, gtBbox = null) {
  const width = (img.naturalWidth || img.width) | 0;
  const height = (img.naturalHeight || img.height) | 0;
  const tCap0 = performance.now();

  ensureFallbackCanvas(width, height);
  app.fallbackCtx.drawImage(img, 0, 0, width, height);
  const rgba = app.fallbackCtx.getImageData(0, 0, width, height).data;
  const count = Math.imul(width, height);
  const luma = new Uint8Array(count);
  for (let i = 0, j = 0; i < count; i++, j = (j + 4) | 0) {
    luma[i] = (Math.imul(77, rgba[j]) + Math.imul(150, rgba[j + 1]) + Math.imul(29, rgba[j + 2])) >> 8;
  }
  const tCaptureMs = performance.now() - tCap0;

  app.isStaticMode = true;
  app.sourceTag = sourceTag;
  app.lastStaticLabel = label;
  app.frameWidth = width;
  app.frameHeight = height;
  app.previewImage = img;
  app.syntheticPreviewLuma = null;
  app.previewGtBbox = gtBbox;
  app.capturePathLabel = pathLabel;
  els.hudFocus.textContent = 'static';

  const worker = ensureWorker();
  worker.postMessage({ type: 'init', width, height, flags: toWorkerMask() });

  lastTransferredWasWebCodecs = false;
  app.workerBusy = true;
  app.scanStartMs = performance.now();
  worker.postMessage(
    {
      type: 'frame',
      frameId: ++app.frameId,
      flags: toWorkerMask(),
      width,
      height,
      byteOffset: 0,
      tCaptureMs,
      debug: app.debugOpen,
      buffer: luma.buffer,
    },
    [luma.buffer]
  );
  setStatus('PAUSED', label);
}

async function runRandomInventBar() {
  unlockAudio();
  if (app.state === 'SCANNING') stopScanning();
  const idx = 1 + Math.floor(Math.random() * 527);
  const num = String(idx).padStart(3, '0');
  const jpgUrl = `./InventBar/ProductBarcode${num}.jpg`;
  const txtUrl = `./InventBar/ProductBarcode${num}.txt`;
  setStatus('STARTING', `Loading InventBar #${num}...`);

  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error(`Could not load ${jpgUrl}`));
      el.src = jpgUrl;
    });

    let gtBbox = null;
    try {
      const resp = await fetch(txtUrl);
      if (resp.ok) {
        const line = (await resp.text()).trim().split(/\r?\n/)[0] || '';
        const parts = line.trim().split(/\s+/).map(Number);
        if (parts.length >= 5) {
          const cx = parts[1] * img.naturalWidth;
          const cy = parts[2] * img.naturalHeight;
          const bw = parts[3] * img.naturalWidth;
          const bh = parts[4] * img.naturalHeight;
          gtBbox = {
            minX: Math.max(0, cx - bw * 0.5),
            minY: Math.max(0, cy - bh * 0.5),
            maxX: Math.min(img.naturalWidth, cx + bw * 0.5),
            maxY: Math.min(img.naturalHeight, cy + bh * 0.5),
          };
        }
      }
    } catch {
      // Optional GT box
    }

    dispatchStaticImage(img, `InventBar: ProductBarcode${num}.jpg (Space = next)`, 'InventBar JPG', 'INVENTBAR', gtBbox);
  } catch (err) {
    console.error('[main] InventBar load failed:', err);
    setStatus('ERROR', err.message || 'Failed to load InventBar image');
  }
}

async function runNextUboatGrid() {
  unlockAudio();
  if (app.state === 'SCANNING') stopScanning();
  setStatus('STARTING', 'Generating shaded U-boat vertical grid...');
  try {
    const { synthesizeGridFixture, UBOAT_GRID_SPECS } = await import('../tests/harness.js');
    const spec = UBOAT_GRID_SPECS[app.uboatIndex % UBOAT_GRID_SPECS.length];
    const displayNum = (app.uboatIndex % UBOAT_GRID_SPECS.length) + 1;
    app.uboatIndex++;
    const fx = synthesizeGridFixture(spec);

    // Clear prior cart set so every carton in this grid lights up fresh green
    app.history.length = 0;
    app.seenPayloads.clear();
    app.lastFrameNewPayloads.clear();
    app.totalDecodeCount = 0;
    renderHistory();

    app.isStaticMode = true;
    app.sourceTag = 'UBOAT';
    app.uboatGrid = { rows: fx.rows, cols: fx.cols, payloads: fx.items.map((it) => it.payload) };
    app.uboatSweepStartMs = performance.now();
    app.uboatCompleteMs = -1;
    app.lastStaticLabel = `U-Boat [${displayNum}/${UBOAT_GRID_SPECS.length}]: ${spec.id} (${fx.rows}×${fx.cols})`;
    app.frameWidth = fx.width;
    app.frameHeight = fx.height;
    app.previewImage = null;
    app.syntheticPreviewLuma = fx.luma;
    app.previewGtBbox = null;
    app.capturePathLabel = `${fx.width}×${fx.height} Grid`;
    els.hudFocus.textContent = 'synthetic';

    const worker = ensureWorker();
    worker.postMessage({ type: 'init', width: fx.width, height: fx.height, flags: toWorkerMask() });

    const copy = new Uint8Array(fx.luma);
    lastTransferredWasWebCodecs = false;
    app.workerBusy = true;
    app.scanStartMs = performance.now();
    worker.postMessage(
      {
        type: 'frame',
        frameId: ++app.frameId,
        flags: toWorkerMask(),
        width: fx.width,
        height: fx.height,
        byteOffset: 0,
        tCaptureMs: 0.0,
        debug: app.debugOpen,
        buffer: copy.buffer,
      },
      [copy.buffer]
    );
    setStatus('PAUSED', app.lastStaticLabel);
  } catch (err) {
    console.error('[main] U-boat grid test failed:', err);
    setStatus('ERROR', `U-boat test failed: ${err.message}`);
  }
}

async function runNextSynthetic() {
  unlockAudio();
  if (app.state === 'SCANNING') stopScanning();
  setStatus('STARTING', 'Generating synthetic 720p fixture...');
  try {
    const { synthesizeFixture, SYNTHETIC_CODE128_SPECS } = await import('../tests/harness.js');
    const spec = SYNTHETIC_CODE128_SPECS[app.synthIndex % SYNTHETIC_CODE128_SPECS.length];
    const displayNum = (app.synthIndex % SYNTHETIC_CODE128_SPECS.length) + 1;
    app.synthIndex++;
    const fx = synthesizeFixture(spec);

    app.isStaticMode = true;
    app.sourceTag = 'SYNTH';
    app.frameWidth = fx.width;
    app.frameHeight = fx.height;
    app.previewImage = null;
    app.syntheticPreviewLuma = fx.luma;
    app.previewGtBbox = fx.bbox;
    app.capturePathLabel = 'Synthetic 720p';
    els.hudFocus.textContent = 'synthetic';

    const worker = ensureWorker();
    worker.postMessage({ type: 'init', width: fx.width, height: fx.height, flags: toWorkerMask() });

    const copy = new Uint8Array(fx.luma);
    lastTransferredWasWebCodecs = false;
    app.workerBusy = true;
    app.scanStartMs = performance.now();
    worker.postMessage(
      {
        type: 'frame',
        frameId: ++app.frameId,
        flags: toWorkerMask(),
        width: fx.width,
        height: fx.height,
        byteOffset: 0,
        tCaptureMs: 0.0,
        debug: app.debugOpen,
        buffer: copy.buffer,
      },
      [copy.buffer]
    );
    setStatus('PAUSED', `Synthetic [${displayNum}/${SYNTHETIC_CODE128_SPECS.length}]: ${spec.id}`);
  } catch (err) {
    console.error('[main] Synthetic self-test failed:', err);
    setStatus('ERROR', `Self-test failed: ${err.message}`);
  }
}

async function openLocalImageFile(file) {
  if (!file) return;
  unlockAudio();
  if (app.state === 'SCANNING') stopScanning();
  setStatus('STARTING', `Loading ${file.name}...`);
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error(`Could not decode image ${file.name}`));
      el.src = url;
    });
    dispatchStaticImage(img, `File: ${file.name}`, 'Local Image', 'FILE', null);
  } catch (err) {
    console.error('[main] Local image load failed:', err);
    setStatus('ERROR', err.message || 'Image load failed');
  } finally {
    URL.revokeObjectURL(url);
  }
}

// ============================================================================
// UI Event Wiring
// ============================================================================

els.btnStart.addEventListener('click', () => {
  if (app.state === 'SCANNING') {
    stopScanning();
  } else {
    startScanning();
  }
});

els.btnRes.addEventListener('click', () => {
  if (app.camProfilesEnabled) {
    app.targetPreset = app.targetPreset === '720p' ? '1080p' : (app.targetPreset === '1080p' ? '4K' : '720p');
    if (app.targetPreset === '4K' && !app.cropAtSourceEnabled) {
      setStatus(app.state, '4K works best with cropAtSource flag enabled (to stay <= 33 ms)');
    }
  } else {
    app.targetPreset = app.targetPreset === '720p' ? '1080p' : '720p';
  }
  els.btnRes.textContent = app.targetPreset;
  els.btnRes.classList.toggle('active', app.targetPreset !== '720p');
  if (app.state === 'SCANNING') {
    const curId = app.camera && app.camera.settings ? app.camera.settings.deviceId : null;
    stopScanning();
    startScanning(curId);
  }
});

els.btnSwitchCam.addEventListener('click', () => {
  if (app.videoDevices.length < 2) return;
  const nextIdx = (app.activeDeviceIdx + 1) % app.videoDevices.length;
  const nextId = app.videoDevices[nextIdx].deviceId;
  if (app.focusCtlEnabled) {
    try { localStorage.setItem('dbc.lensId', nextId); } catch {}
  }
  stopScanning();
  startScanning(nextId);
});

// Reveal & wire flagged Wave 2/3/4 controls (all hidden & inert when flags are OFF)
if (isOn('verticalMode') || isOn('tallGuide')) {
  els.btnVertical.hidden = false;
  els.btnVertical.classList.toggle('active', app.verticalMode);
  els.btnVertical.textContent = app.verticalMode ? 'Vertical ON' : 'Vertical';
  els.btnVertical.addEventListener('click', () => {
    app.verticalMode = !app.verticalMode;
    els.btnVertical.classList.toggle('active', app.verticalMode);
    els.btnVertical.textContent = app.verticalMode ? 'Vertical ON' : 'Vertical';
  });
}

if (app.fastShutterEnabled && els.btnShutter) {
  els.btnShutter.hidden = false;
  els.btnShutter.addEventListener('click', async () => {
    if (!app.camera || !app.camera.track) return;
    app.fastShutterOn = !app.fastShutterOn;
    const res = await setExposure(app.camera.track, { targetSec: 1 / 500, enableManual: app.fastShutterOn });
    els.btnShutter.classList.toggle('active', app.fastShutterOn && res.ok);
    els.btnShutter.textContent = app.fastShutterOn && res.ok ? formatExposureLabel(res.info) : 'Fast 1/500s';
    if (els.hudExp) els.hudExp.textContent = formatExposureLabel(res.info);
  });
}

if (app.focusCtlEnabled && els.btnFocusClose) {
  els.btnFocusClose.hidden = false;
  els.btnFocusClose.addEventListener('click', async () => {
    if (!app.camera || !app.camera.track) return;
    app.closeFocusOn = !app.closeFocusOn;
    if (app.closeFocusOn) {
      const r = await setManualFocusDistance(app.camera.track, 0.2);
      els.btnFocusClose.classList.toggle('active', r.ok);
      els.btnFocusClose.textContent = r.ok ? `Focus ${r.distance}m` : 'Focus n/a';
    } else {
      await setFocusContinuous(app.camera.track);
      els.btnFocusClose.classList.remove('active');
      els.btnFocusClose.textContent = 'Focus 20cm';
    }
  });

  // Tap-to-focus on live camera view
  let focusRingTimer = 0;
  document.getElementById('app').addEventListener('pointerdown', async (e) => {
    if (app.state !== 'SCANNING' || !app.camera || !app.camera.track) return;
    if (e.target.closest('button, a, input, select, .hud-bottom, .hud-top, #debug-drawer')) return;
    const rect = els.canvas.getBoundingClientRect();
    const nx = Math.max(0.05, Math.min(0.95, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const ny = Math.max(0.05, Math.min(0.95, (e.clientY - rect.top) / Math.max(1, rect.height)));
    if (els.focusRing) {
      els.focusRing.style.left = `${e.clientX}px`;
      els.focusRing.style.top = `${e.clientY}px`;
      els.focusRing.classList.add('show');
      clearTimeout(focusRingTimer);
      focusRingTimer = setTimeout(() => els.focusRing.classList.remove('show'), 750);
    }
    await setFocusPoint(app.camera.track, nx, ny);
  });
}

if (app.camProfilesEnabled && els.zoomSlider) {
  let lastZoomTs = 0;
  els.zoomSlider.addEventListener('input', () => {
    const z = Number(els.zoomSlider.value);
    els.zoomVal.textContent = `${z.toFixed(1)}×`;
    const now = performance.now();
    if (app.camera && app.camera.track && now - lastZoomTs >= 100) {
      lastZoomTs = now;
      setZoom(app.camera.track, z);
    }
  });
  // Two-finger pinch-to-zoom on video area (rate-limited 100 ms)
  const activePtrs = new Map();
  let pinchBaseDist = 0;
  let pinchBaseZoom = 1;
  const appEl = document.getElementById('app');
  appEl.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button, input, select, .hud-bottom, .hud-top')) return;
    activePtrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (activePtrs.size === 2) {
      const [p1, p2] = Array.from(activePtrs.values());
      pinchBaseDist = Math.hypot(p2.x - p1.x, p2.y - p1.y) || 1;
      pinchBaseZoom = Number(els.zoomSlider.value) || 1;
    }
  });
  appEl.addEventListener('pointermove', (e) => {
    if (!activePtrs.has(e.pointerId)) return;
    activePtrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (activePtrs.size === 2 && app.camera && app.camera.track && !els.zoomBar.hidden) {
      const [p1, p2] = Array.from(activePtrs.values());
      const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
      const maxZ = Number(els.zoomSlider.max) || 4;
      const minZ = Number(els.zoomSlider.min) || 1;
      const z = Math.max(minZ, Math.min(maxZ, pinchBaseZoom * (dist / pinchBaseDist)));
      els.zoomSlider.value = String(z);
      els.zoomVal.textContent = `${z.toFixed(1)}×`;
      const now = performance.now();
      if (now - lastZoomTs >= 100) {
        lastZoomTs = now;
        setZoom(app.camera.track, z);
      }
    }
  });
  const dropPtr = (e) => activePtrs.delete(e.pointerId);
  appEl.addEventListener('pointerup', dropPtr);
  appEl.addEventListener('pointercancel', dropPtr);
}

if (app.pauseCtlEnabled && els.btnPause && app.pauseCtl) {
  els.btnPause.hidden = false;
  els.btnPause.addEventListener('pointerdown', () => {
    app.pauseCtl.setManualHold(true);
    els.btnPause.classList.add('active');
    els.btnPause.textContent = 'Paused';
  });
  const releasePause = () => {
    app.pauseCtl.setManualHold(false);
    els.btnPause.classList.remove('active');
    els.btnPause.textContent = 'Hold Pause';
  };
  els.btnPause.addEventListener('pointerup', releasePause);
  els.btnPause.addEventListener('pointercancel', releasePause);
  els.btnPause.addEventListener('pointerleave', releasePause);
  window.addEventListener('devicemotion', (ev) => {
    const ag = ev.accelerationIncludingGravity;
    if (ag && typeof ag.z === 'number') {
      app.pauseCtl.ingestAccel(ag.x || 0, ag.y || 0, ag.z || 0, performance.now());
    }
  });
}

if (app.lensProbeEnabled && els.btnLensProbe) {
  els.btnLensProbe.hidden = false;
  els.btnLensProbe.addEventListener('click', async () => {
    if (app.state === 'SCANNING') stopScanning();
    setStatus('STARTING', 'Probing rear lenses...');
    try {
      const res = await runLensProbe(els.video);
      setStatus('IDLE', `${res.hasTele ? 'Tele found' : 'No tele (1x main)'}: ${res.selectedCamera ? res.selectedCamera.label : res.reason}`);
    } catch (err) {
      setStatus('ERROR', `Lens probe failed: ${err.message}`);
    }
  });
}

function finishIndexTapeRecording({ capReached = false } = {}) {
  if (!app.tapeRecorder || !app.tapeRecording) return;
  app.tapeRecording = false;
  app.tapeRecorder.stop();
  if (els.btnTape) {
    els.btnTape.classList.remove('active');
    els.btnTape.textContent = 'Rec Tape';
  }
  const st = app.tapeRecorder.getStats();
  if (st.frameCount > 0) {
    const stem = makePlainTapeStem('index');
    app.lastTapeStem = stem;
    const filename = `${stem}.dbct`;
    app.tapeRecorder.triggerDownload(filename);
    if (capReached) {
      setStatus(app.state, `450-frame cap reached (${st.frameCount}/${st.maxFrames}) — saved ${filename}`);
    } else {
      setStatus(app.state, `Saved ${st.frameCount}/${st.maxFrames} frames to ${filename}`);
    }
  } else if (capReached) {
    setStatus(app.state, `450-frame cap reached — tape stopped`);
  }
}

if (app.tapeRecordEnabled && els.btnTape && app.tapeRecorder) {
  els.btnTape.hidden = false;
  if (els.btnTapeSidecar) els.btnTapeSidecar.hidden = false;
  if (els.tapeSidecarBar) els.tapeSidecarBar.hidden = false;
  els.btnTape.addEventListener('click', () => {
    if (!app.tapeRecording) {
      app.tapeRecorder.start();
      app.tapePayloads.clear();
      app.tapeInFlight = 0;
      app.tapeRecording = true;
      els.btnTape.classList.add('active');
      els.btnTape.textContent = `Save .dbct (0/${PLAIN_TAPE_MAX_FRAMES})`;
    } else {
      finishIndexTapeRecording({ capReached: false });
    }
  });
  if (els.btnTapeSidecar) {
    els.btnTapeSidecar.addEventListener('click', () => {
      const stem = app.lastTapeStem || makePlainTapeStem('index');
      app.lastTapeStem = stem;
      const sidecar = buildPlainTapeSidecar({
        payloads: app.tapePayloads,
        device: (typeof navigator !== 'undefined' && navigator.userAgent) || '',
        lighting: els.inpTapeLighting ? els.inpTapeLighting.value : '',
        distanceIn: els.inpTapeDistance ? els.inpTapeDistance.value : '',
        orientation: app.verticalMode ? 'ladder' : 'ladder',
        notes: els.inpTapeNotes ? els.inpTapeNotes.value : '',
        tapeFilename: `${stem}.dbct`,
      });
      const jsonName = `${stem}.json`;
      downloadPlainTapeSidecar(sidecar, jsonName);
      setStatus(app.state, `Saved sidecar ${jsonName} (${sidecar.labels.length} label${sidecar.labels.length === 1 ? '' : 's'})`);
    });
  }
}

els.btnSound.addEventListener('click', () => {
  app.soundEnabled = !app.soundEnabled;
  els.btnSound.textContent = app.soundEnabled ? 'Sound ON' : 'Muted';
  els.btnSound.classList.toggle('active', app.soundEnabled);
  if (app.soundEnabled) playDecodeBeep();
});

els.btnDebug.addEventListener('click', () => {
  app.debugOpen = !app.debugOpen;
  els.debugDrawer.hidden = !app.debugOpen;
  els.btnDebug.classList.toggle('active', app.debugOpen);
  els.btnDebug.textContent = app.debugOpen ? 'Debug ON' : 'Debug View';
  if (app.debugOpen) updateDebugPanelLive(app.lastResult, performance.now());

  // If currently inspecting a static image, re-run it immediately so intermediates populate
  if (app.debugOpen && app.isStaticMode && !app.workerBusy) {
    if (app.previewImage) {
      dispatchStaticImage(
        app.previewImage,
        app.lastStaticLabel || 'Static image',
        app.capturePathLabel,
        app.sourceTag,
        app.previewGtBbox
      );
    } else if (app.syntheticPreviewLuma) {
      const copy = new Uint8Array(app.syntheticPreviewLuma);
      lastTransferredWasWebCodecs = false;
      app.workerBusy = true;
      ensureWorker().postMessage(
        {
          type: 'frame',
          frameId: ++app.frameId,
          flags: toWorkerMask(),
          width: app.frameWidth,
          height: app.frameHeight,
          byteOffset: 0,
          tCaptureMs: 0.0,
          debug: true,
          buffer: copy.buffer,
        },
        [copy.buffer]
      );
    }
  }
});

els.btnInventbar.addEventListener('click', () => {
  runRandomInventBar();
});

els.btnUboat.addEventListener('click', () => {
  runNextUboatGrid();
});

els.btnSynth.addEventListener('click', () => {
  runNextSynthetic();
});

els.btnFile.addEventListener('click', () => {
  els.fileInput.value = '';
  els.fileInput.click();
});

els.fileInput.addEventListener('change', () => {
  const file = els.fileInput.files && els.fileInput.files[0];
  if (file) openLocalImageFile(file);
});

els.btnTorch.addEventListener('click', async () => {
  if (!app.camera || !app.camera.hasTorch) return;
  const next = !app.torchOn;
  const ok = await setTorch(app.camera.track, next);
  if (ok) {
    app.torchOn = next;
    els.btnTorch.textContent = next ? 'Torch ON' : 'Torch';
  }
});

els.btnCapture.addEventListener('click', () => {
  if (app.state === 'SCANNING') {
    app.pendingPgmCapture = true;
  }
});

els.btnHistoryToggle.addEventListener('click', () => {
  const collapsed = els.historyPanel.classList.toggle('collapsed');
  els.btnHistoryToggle.textContent = collapsed ? 'Show' : 'Hide';
});

els.btnHistoryCopy.addEventListener('click', () => {
  if (app.history.length === 0) return;
  const text = app.history.map((h) => h.payload).join('\n');
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => {
      els.btnHistoryCopy.textContent = 'Copied!';
      setTimeout(() => { els.btnHistoryCopy.textContent = 'Copy All'; }, 1000);
    }).catch(() => {});
  }
});

els.btnHistoryClear.addEventListener('click', () => {
  app.history.length = 0;
  app.seenPayloads.clear();
  app.lastFrameNewPayloads.clear();
  app.totalDecodeCount = 0;
  app.lastPayload = null;
  renderHistory();
  if (app.lastResult) drawHudOverlay(app.lastResult);
});

window.addEventListener('keydown', (e) => {
  if (e.code === 'Space' && e.target === document.body) {
    e.preventDefault();
    runRandomInventBar();
  }
});

function redrawOverlayIfPresent() {
  if (app.lastResult || app.previewImage || app.syntheticPreviewLuma) {
    drawHudOverlay(app.lastResult);
  }
}
window.addEventListener('resize', redrawOverlayIfPresent);
window.addEventListener('orientationchange', () => setTimeout(redrawOverlayIfPresent, 80));
if (app.overlayAlignEnabled && typeof ResizeObserver === 'function') {
  const ro = new ResizeObserver(redrawOverlayIfPresent);
  ro.observe(els.canvas);
  if (els.video) ro.observe(els.video);
}

if (app.flowSeedEnabled || app.overlayPredictEnabled) {
  ensureMotionSensorListener();
}

mountIndexDebugPanel();
mountTapeHelp(document.getElementById('tape-help-root'), { document, page: 'index' });
setStatus('IDLE', 'Ready — Start Camera, Random InventBar (Space), or Open Image');
