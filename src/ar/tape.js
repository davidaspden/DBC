/**
 * M8 — AR Tape Recorder Wrapper (`src/ar/tape.js`), behind `arRecordRaw`.
 *
 * Wraps `src/tape/record.js` WITHOUT editing it to record:
 *  - RAW uncomposited Y-plane luma frames by default (`expectedPayloads: []`, `composited: false`),
 *    with an opt-in `composited: true` mode (recorder-wide or per-frame).
 *  - Live orientation / gyro / accelerometer sensor snapshots.
 *  - Per-frame `meta.camera` (`{ exposureTime, iso, fps, width, height, zoom, focusDistance }`)
 *    and `meta.ar` (`{ layoutId, composited, tracker, photometry, camera }`).
 *  - Downloadable `.layout.json` sidecar containing the full M0 layout + measured overrides.
 *
 * Output binary container remains 100% `.dbct` v1 compliant and replays cleanly in `tools/replay.mjs`.
 */

import { createTapeRecorder } from '../tape/record.js';
import { serializeArLayout } from './layout.js';
import { TRACK_STATE_NAMES } from './tracker.js';
import { isSimOn } from '../sim/simflags.js';
import { stampGyroMapMeta } from '../util/rotation-rate-map.js';

export const DEFAULT_AR_MAX_FRAMES = 2400; // ~80 s at 30 fps
export const AR_TAPE_MAX_BYTES_CEILING = 400 * 1024 * 1024; // 400 MiB ceiling (M8 budget)
const DEFAULT_AR_MAX_BYTES = AR_TAPE_MAX_BYTES_CEILING;

function finiteOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function intOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? (v | 0) : null;
}

function roundFinite(v, decimals = 4) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  const scale = 10 ** decimals;
  return Math.round(v * scale) / scale;
}

function cloneJsonSafe(val) {
  if (val === undefined || val === null) return null;
  if (typeof val === 'string' || typeof val === 'boolean') return val;
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (Array.isArray(val)) return val.map(cloneJsonSafe);
  if (typeof val === 'object') {
    const out = {};
    for (const k of Object.keys(val)) {
      const v = val[k];
      if (v !== undefined) out[k] = cloneJsonSafe(v);
    }
    return out;
  }
  return null;
}

/**
 * Pure serializer for M4 tracker status (`src/ar/tracker.js`) into compact JSON-safe
 * `meta.ar.tracker` format:
 * `{ state, nDots, inliers, rmsPx, H[9], pose: { x, y, z, yaw, pitch, roll }, truthCell }`.
 *
 * Idempotent: accepts either a live `tracker.status` record or an already-serialized object.
 */
export function serializeTrackerMeta(status, truthCell = undefined) {
  if (!status || typeof status !== 'object') return null;

  let state = 'UNKNOWN';
  if (typeof status.state === 'number' && Number.isInteger(status.state)) {
    state = TRACK_STATE_NAMES[status.state] || 'UNKNOWN';
  } else if (typeof status.state === 'string' && status.state.length > 0) {
    state = status.state;
  }

  const nDots = intOrNull(status.nDots) ?? intOrNull(status.dots) ?? 0;
  const inliers = intOrNull(status.inliers) ?? 0;
  const rmsPx = roundFinite(status.rmsPx, 4);

  let H = null;
  if (status.H && typeof status.H.length === 'number' && status.H.length >= 9) {
    const arr = new Array(9);
    let allFinite = true;
    for (let i = 0; i < 9; i++) {
      const v = status.H[i];
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        allFinite = false;
        break;
      }
      arr[i] = v;
    }
    if (allFinite) H = arr;
  }

  let pose = null;
  const poseObj = status.poseValid === false ? null : status.pose;
  if (poseObj && typeof poseObj === 'object') {
    const cArr = poseObj.C && typeof poseObj.C.length === 'number' && poseObj.C.length >= 3
      ? poseObj.C
      : null;
    const x = roundFinite(cArr ? cArr[0] : poseObj.x, 4);
    const y = roundFinite(cArr ? cArr[1] : poseObj.y, 4);
    const z = roundFinite(cArr ? cArr[2] : poseObj.z, 4);
    const yaw = roundFinite(poseObj.yawDeg !== undefined ? poseObj.yawDeg : poseObj.yaw, 4);
    const pitch = roundFinite(poseObj.pitchDeg !== undefined ? poseObj.pitchDeg : poseObj.pitch, 4);
    const roll = roundFinite(poseObj.rollDeg !== undefined ? poseObj.rollDeg : poseObj.roll, 4);
    if (x !== null || y !== null || z !== null || yaw !== null || pitch !== null || roll !== null) {
      pose = { x, y, z, yaw, pitch, roll };
    }
  }

  const rawTruth = truthCell !== undefined ? truthCell : (status.truthCell !== undefined ? status.truthCell : null);

  return {
    state,
    nDots,
    inliers,
    rmsPx,
    H,
    pose,
    truthCell: cloneJsonSafe(rawTruth),
  };
}

/**
 * Pure serializer for M5 photometry result (`src/ar/photometry.js`) into compact JSON-safe
 * `meta.ar.photometry` format:
 * `{ valid, whitePoint, blackPoint, shadingGx, shadingGy, noiseSigma, psfSigmaPx, psfSigmaMin, psfSigmaMax }`.
 */
export function serializePhotometryMeta(photometry) {
  if (!photometry || typeof photometry !== 'object') return null;

  return {
    valid: Boolean(photometry.valid),
    whitePoint: roundFinite(photometry.whitePoint, 3),
    blackPoint: roundFinite(photometry.blackPoint, 3),
    shadingGx: roundFinite(photometry.shadingGx, 5),
    shadingGy: roundFinite(photometry.shadingGy, 5),
    noiseSigma: roundFinite(photometry.noiseSigma, 4),
    psfSigmaPx: roundFinite(photometry.psfSigmaPx, 4),
    psfSigmaMin: roundFinite(photometry.psfSigmaMin, 4),
    psfSigmaMax: roundFinite(photometry.psfSigmaMax, 4),
  };
}

/**
 * Safely extracts `meta.camera` from a MediaStreamTrack plus measured fps / frame dimensions.
 * Tolerates missing Image Capture keys cleanly (null when unsupported).
 */
export function extractCameraMeta(track = null, opts = {}) {
  const settings = track && typeof track.getSettings === 'function'
    ? (track.getSettings() || {})
    : {};

  const width = (opts.width | 0) || (settings.width | 0) || null;
  const height = (opts.height | 0) || (settings.height | 0) || null;
  const fps = typeof opts.fps === 'number' && Number.isFinite(opts.fps)
    ? Math.round(opts.fps * 100) / 100
    : (typeof settings.frameRate === 'number' && Number.isFinite(settings.frameRate)
        ? Math.round(settings.frameRate * 100) / 100
        : null);

  return {
    exposureTime: finiteOrNull(settings.exposureTime) ?? finiteOrNull(opts.exposureTime),
    iso: finiteOrNull(settings.iso) ?? finiteOrNull(opts.iso),
    fps,
    width,
    height,
    zoom: finiteOrNull(settings.zoom) ?? finiteOrNull(opts.zoom),
    focusDistance: finiteOrNull(settings.focusDistance) ?? finiteOrNull(opts.focusDistance),
  };
}

/**
 * Safely extracts `meta.ar` and `meta.camera` from a parsed `.dbct` frame meta object.
 * Tolerates missing optional fields (missing PP2 exposure/ISO/fps, absent tracker/photometry,
 * or legacy non-AR `.dbct` v1 frames) without throwing.
 */
export function parseArFrameMeta(frameMeta) {
  const fm = frameMeta && typeof frameMeta === 'object' ? frameMeta : {};
  const rawAr = fm.ar && typeof fm.ar === 'object' ? fm.ar : null;
  const arCam = rawAr && rawAr.camera && typeof rawAr.camera === 'object' ? rawAr.camera : {};
  const topCam = fm.camera && typeof fm.camera === 'object' ? fm.camera : {};

  const camera = {
    exposureTime: finiteOrNull(arCam.exposureTime) ?? finiteOrNull(topCam.exposureTime),
    iso: finiteOrNull(arCam.iso) ?? finiteOrNull(topCam.iso),
    fps: finiteOrNull(arCam.fps) ?? finiteOrNull(topCam.fps) ?? finiteOrNull(fm.fps),
    width: intOrNull(arCam.width) ?? intOrNull(topCam.width) ?? intOrNull(fm.width),
    height: intOrNull(arCam.height) ?? intOrNull(topCam.height) ?? intOrNull(fm.height),
    zoom: finiteOrNull(arCam.zoom) ?? finiteOrNull(topCam.zoom),
    focusDistance: finiteOrNull(arCam.focusDistance) ?? finiteOrNull(topCam.focusDistance),
  };

  return {
    hasAr: Boolean(rawAr),
    layoutId: rawAr && typeof rawAr.layoutId === 'string' ? rawAr.layoutId : null,
    composited: Boolean(rawAr && rawAr.composited),
    tracker: rawAr && rawAr.tracker ? serializeTrackerMeta(rawAr.tracker) : null,
    photometry: rawAr && rawAr.photometry ? serializePhotometryMeta(rawAr.photometry) : null,
    camera,
  };
}

/**
 * Estimates `.dbct` gzipped tape size against the M8 400 MiB ceiling for 60 s sessions
 * and returns capture guidance (recommend guide-band crop or 720p when projected size exceeds budget).
 */
export function estimateArTapeSize({
  width = 1080,
  height = 1920,
  fps = 30,
  durationSec = 60,
  everyNth = 1,
  gzipRatio = 0.35,
  ceilingBytes = AR_TAPE_MAX_BYTES_CEILING,
} = {}) {
  const effFps = Math.max(1, Number(fps) || 30) / Math.max(1, everyNth | 0);
  const frames = Math.round(effFps * Math.max(1, Number(durationSec) || 60));
  const rawFrameBytes = Math.max(0, (width | 0) * (height | 0));
  const rawBytes = frames * rawFrameBytes;
  const ratio = Math.min(1, Math.max(0.05, Number(gzipRatio) || 0.35));
  const metaOverheadBytes = frames * 512;
  const estimatedBytes = Math.round(rawBytes * ratio + metaOverheadBytes);
  const ceilingMb = Math.round((ceilingBytes / (1024 * 1024)) * 10) / 10;
  const estimatedMb = Math.round((estimatedBytes / (1024 * 1024)) * 10) / 10;
  const rawMb = Math.round((rawBytes / (1024 * 1024)) * 10) / 10;
  const withinCeiling = estimatedBytes <= ceilingBytes;

  return {
    frames,
    rawBytes,
    rawMb,
    estimatedBytes,
    estimatedMb,
    ceilingBytes,
    ceilingMb,
    withinCeiling,
    recommendation: withinCeiling
      ? 'Within 400 MiB budget.'
      : 'Exceeds 400 MiB ceiling: crop to guide band, switch to 720p, or increase everyNth for long sessions.',
  };
}

/**
 * Splices per-frame `{ camera, ar }` metadata into an already-encoded `.dbct` v1 buffer
 * without decompressing or re-compressing the frame luma payloads.
 */
function augmentDbctV1Frames(baseBytes, frameExtras) {
  if (!frameExtras || frameExtras.length === 0) return baseBytes;
  const u8 = baseBytes instanceof Uint8Array ? baseBytes : new Uint8Array(baseBytes);
  if (u8.byteLength < 12) return u8;

  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const headerLen = dv.getUint32(8, true);
  const headerSlice = u8.subarray(0, 12 + headerLen);

  const decoder = new TextDecoder();
  const encoder = new TextEncoder();

  const records = [];
  let off = 12 + headerLen;
  let idx = 0;
  let totalSize = headerSlice.byteLength;

  while (off + 8 <= u8.byteLength) {
    const metaLen = dv.getUint32(off, true);
    const dataLen = dv.getUint32(off + 4, true);
    off += 8;
    const rawMeta = u8.subarray(off, off + metaLen);
    off += metaLen;
    const rawData = u8.subarray(off, off + dataLen);
    off += dataLen;

    const extra = idx < frameExtras.length ? frameExtras[idx] : null;
    let outMetaBytes = rawMeta;
    if (extra) {
      const parsedMeta = JSON.parse(decoder.decode(rawMeta));
      parsedMeta.camera = extra.camera;
      parsedMeta.ar = extra.ar;
      outMetaBytes = encoder.encode(JSON.stringify(parsedMeta));
    }
    records.push({ meta: outMetaBytes, data: rawData });
    totalSize += 8 + outMetaBytes.byteLength + rawData.byteLength;
    idx++;
  }

  const out = new Uint8Array(totalSize);
  const outDv = new DataView(out.buffer);
  out.set(headerSlice, 0);

  let writeOff = headerSlice.byteLength;
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    outDv.setUint32(writeOff, rec.meta.byteLength, true);
    outDv.setUint32(writeOff + 4, rec.data.byteLength, true);
    writeOff += 8;
    out.set(rec.meta, writeOff);
    writeOff += rec.meta.byteLength;
    out.set(rec.data, writeOff);
    writeOff += rec.data.byteLength;
  }

  return out;
}

/**
 * Creates an AR tape recorder wrapping `src/tape/record.js`.
 *
 * Raw uncomposited frames (`composited: false`) are the default. Pass `composited: true`
 * at recorder creation or per-frame in `pushFrame({ ..., composited: true })` to opt into
 * composited recording mode.
 */
export function createArTapeRecorder(opts = {}) {
  const layout = opts.layout || null;
  const layoutId = opts.layoutId || (layout ? layout.layoutId : 'ar-unknown');
  const device = opts.device || '';
  const lighting = opts.lighting || '';
  const notes = opts.notes || '';
  const defaultComposited = Boolean(opts.composited);
  const customMode = opts.meta && typeof opts.meta.mode === 'string' ? opts.meta.mode : null;
  const enabled = opts.enabled !== undefined
    ? Boolean(opts.enabled)
    : (opts.respectFlag ? isSimOn('arRecordRaw') : true);

  // Passed by reference into `createTapeRecorder` so per-frame `composited: true`
  // can update header `meta.composited` before `exportBytes()` encodes the header.
  const headerMeta = {
    mode: customMode || (defaultComposited ? 'ar-composited' : 'ar-raw'),
    layoutId,
    composited: defaultComposited,
    device,
    lighting,
    notes,
    ...(opts.meta || {}),
  };
  headerMeta.composited = defaultComposited;

  const inner = createTapeRecorder({
    maxFrames: opts.maxFrames || DEFAULT_AR_MAX_FRAMES,
    maxBytes: opts.maxBytes || DEFAULT_AR_MAX_BYTES,
    everyNth: opts.everyNth || 1,
    compress: opts.compress !== false,
    meta: headerMeta,
  });

  const frameExtras = [];
  let startTimeMs = 0;
  let lastFrameMs = 0;
  let lastCamera = null;
  let anyComposited = defaultComposited;
  const rotMapSamples = [];

  function start(nowMs = Date.now()) {
    frameExtras.length = 0;
    rotMapSamples.length = 0;
    startTimeMs = nowMs;
    lastFrameMs = nowMs;
    lastCamera = null;
    anyComposited = defaultComposited;
    headerMeta.composited = defaultComposited;
    if (!customMode) {
      headerMeta.mode = defaultComposited ? 'ar-composited' : 'ar-raw';
    }
    if (!enabled) return;
    inner.start();
  }

  function stop(nowMs = Date.now()) {
    if (inner.getStats().active) {
      lastFrameMs = Math.max(lastFrameMs, nowMs);
    }
    inner.stop();
  }

  /**
   * Pushes one Y-plane frame (raw by default, or opt-in composited) + sensor snapshot +
   * `meta.camera` + `meta.ar` (`tracker`, `photometry`, `camera`, `composited`, `layoutId`).
   */
  async function pushFrame({
    frameId,
    tFrameMs = 0,
    width,
    height,
    cropX = 0,
    cropY = 0,
    luma,
    expectedPayloads = [],
    sensorSample = null,
    camera = null,
    ar = null,
    tracker = undefined,
    truthCell = undefined,
    photometry = undefined,
    composited = undefined,
  }) {
    if (!enabled) return false;

    const frameComposited = typeof composited === 'boolean'
      ? composited
      : (ar && typeof ar.composited === 'boolean' ? ar.composited : defaultComposited);

    const camMeta = {
      exposureTime: finiteOrNull(camera?.exposureTime),
      iso: finiteOrNull(camera?.iso),
      fps: finiteOrNull(camera?.fps),
      width: intOrNull(camera?.width) ?? (width | 0),
      height: intOrNull(camera?.height) ?? (height | 0),
      zoom: finiteOrNull(camera?.zoom),
      focusDistance: finiteOrNull(camera?.focusDistance),
    };

    const accepted = await inner.pushFrame({
      frameId,
      tFrameMs,
      fps: camMeta.fps,
      width,
      height,
      cropX,
      cropY,
      luma,
      expectedPayloads: Array.isArray(expectedPayloads) ? expectedPayloads : [],
      sensorSample,
    });

    if (accepted) {
      if (sensorSample && sensorSample.rotRate) {
        rotMapSamples.push({
          t: tFrameMs,
          acc: sensorSample.accel || null,
          lin: sensorSample.lin || sensorSample.acceleration || null,
          rotRate: sensorSample.rotRate,
        });
      }
      lastCamera = camMeta;
      lastFrameMs = Date.now();
      if (frameComposited) {
        anyComposited = true;
        headerMeta.composited = true;
        if (!customMode) {
          headerMeta.mode = 'ar-composited';
        }
      }

      const rawTracker = tracker !== undefined ? tracker : (ar ? ar.tracker : null);
      const rawTruthCell = truthCell !== undefined ? truthCell : (ar ? ar.truthCell : undefined);
      const rawPhotometry = photometry !== undefined ? photometry : (ar ? ar.photometry : null);

      frameExtras.push({
        camera: camMeta,
        ar: {
          layoutId,
          composited: frameComposited,
          tracker: serializeTrackerMeta(rawTracker, rawTruthCell),
          photometry: serializePhotometryMeta(rawPhotometry),
          camera: camMeta,
        },
      });
    }
    return accepted;
  }

  function exportBytes() {
    headerMeta.composited = Boolean(defaultComposited || anyComposited);
    stampGyroMapMeta(headerMeta, rotMapSamples, { rotPacked: 'raw' });
    const baseBytes = inner.exportBytes();
    return augmentDbctV1Frames(baseBytes, frameExtras);
  }

  function getStats() {
    const st = inner.getStats();
    const durationSec = startTimeMs > 0 ? Math.max(0, (lastFrameMs - startTimeMs) / 1000) : 0;
    return {
      ...st,
      enabled,
      composited: Boolean(defaultComposited || anyComposited),
      durationSec: Math.round(durationSec * 10) / 10,
      storedMb: Math.round((st.storedBytes / (1024 * 1024)) * 100) / 100,
      layoutId,
    };
  }

  /**
   * Builds the downloadable JSON sidecar object pairing the tape with its M0 layout.
   */
  function buildSidecar(extra = {}) {
    const st = getStats();
    return {
      version: 1,
      kind: 'dbc-ar-tape-sidecar',
      createdUtc: new Date().toISOString(),
      tapeFilename: extra.tapeFilename || null,
      layoutId,
      composited: Boolean(extra.composited ?? (defaultComposited || anyComposited)),
      device: extra.device ?? device,
      lighting: extra.lighting ?? lighting,
      notes: extra.notes ?? notes,
      cameraSummary: extra.cameraSummary ?? lastCamera,
      stats: {
        frameCount: st.frameCount,
        storedBytes: st.storedBytes,
        durationSec: st.durationSec,
      },
      layout: layout ? serializeArLayout(layout) : null,
    };
  }

  function triggerDownload(filename = `dbc-ar-${headerMeta.composited ? 'composited' : 'raw'}-${Date.now()}.dbct`) {
    if (typeof document === 'undefined' || typeof Blob === 'undefined') return false;
    const bytes = exportBytes();
    const blob = new Blob([bytes], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  }

  function triggerSidecarDownload(filename = `dbc-ar-${headerMeta.composited ? 'composited' : 'raw'}-${Date.now()}.layout.json`, extra = {}) {
    if (typeof document === 'undefined' || typeof Blob === 'undefined') return false;
    const sidecar = buildSidecar({ ...extra, tapeFilename: extra.tapeFilename || filename.replace(/\.layout\.json$/, '.dbct') });
    const blob = new Blob([JSON.stringify(sidecar, null, 2) + '\n'], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  }

  return {
    start,
    stop,
    pushFrame,
    exportBytes,
    getStats,
    buildSidecar,
    triggerDownload,
    triggerSidecarDownload,
  };
}
