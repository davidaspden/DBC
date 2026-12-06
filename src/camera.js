/**
 * Phase 4: Camera Capture & Android Chrome Hardware Configuration.
 *
 * - Requests rear camera (`facingMode: 'environment'`) at an ideal preset
 *   (`720p` 1280x720, `1080p` 1920x1080, or `4K` 3840x2160). Callers default
 *   to 1080p so far-row labels stay above ~2 px/module; 4K is opt-in.
 *   Width/height are `ideal` (never exact) so Chrome can grant portrait
 *   (1080x1920 / 2160x3840) or step down if the HAL cannot meet the request.
 *   If getUserMedia still throws, startCamera retries the next-smaller preset.
 * - Explicitly applies `focusMode: 'continuous'` via `track.applyConstraints()` when supported.
 * - Logs `track.getSettings()` & `track.getCapabilities()` on startup for verification.
 */

import { buildSweepCapturePlan } from './capture/exposure.js';

export const TARGET_WIDTH = 1280;
export const TARGET_HEIGHT = 720;

/** Ideal landscape size for each named camera-resolution preset. */
export const RES_PRESETS = {
  '720p': { width: 1280, height: 720 },
  '1080p': { width: 1920, height: 1080 },
  '4K': { width: 3840, height: 2160 },
};
export const RES_PRESET_ORDER = ['720p', '1080p', '4K'];
export const DEFAULT_RES_PRESET = '1080p';

export const CAM_ORIENTS = ['portrait', 'landscape'];

/**
 * @param {string} [preset]
 * @param {string} [orientation] 'landscape' (default, long edge = width) or 'portrait' (long edge = height)
 * @returns {{ width: number, height: number }}
 */
export function resPresetSize(preset, orientation) {
  const base = RES_PRESETS[preset] || RES_PRESETS[DEFAULT_RES_PRESET];
  return orientation === 'portrait' ? { width: base.height, height: base.width } : { width: base.width, height: base.height };
}

/**
 * Describes what getUserMedia granted against what was asked, for the on-screen readout.
 * `ok` is false when the granted long edge is below the requested preset's (a fallback happened).
 * @param {string} preset
 * @param {number} gotW
 * @param {number} gotH
 * @returns {{ text: string, ok: boolean, portrait: boolean }}
 */
export function describeGrant(preset, gotW, gotH) {
  const w = gotW | 0;
  const h = gotH | 0;
  if (w <= 0 || h <= 0) return { text: 'not started', ok: true, portrait: false };
  const want = RES_PRESETS[preset];
  const wantLong = want ? Math.max(want.width, want.height) : 0;
  const gotLong = Math.max(w, h);
  const portrait = h > w;
  const dims = w + '\u00d7' + h + (portrait ? ' portrait' : ' landscape');
  const ok = !want || gotLong >= wantLong;
  return { text: ok ? 'got ' + dims : 'asked ' + preset + ', got ' + dims + ' (fallback)', ok, portrait };
}

/**
 * Cycles 720p → 1080p → 4K → 720p so a single button can pick a preset.
 * @param {string} [preset]
 * @returns {string}
 */
export function cycleResPreset(preset) {
  const i = RES_PRESET_ORDER.indexOf(preset);
  return RES_PRESET_ORDER[((i < 0 ? 0 : i) + 1) % RES_PRESET_ORDER.length];
}

/**
 * Formats the granted stream size (and optional requested preset) for the HUD.
 * @param {number} width
 * @param {number} height
 * @param {string} [preset]
 * @returns {string}
 */
export function formatGrantedRes(width, height, preset) {
  const w = width | 0;
  const h = height | 0;
  const label = (preset && RES_PRESETS[preset]) ? String(preset) : '';
  return label ? (w + '\u00d7' + h + ' \u00b7 ' + label) : (w + '\u00d7' + h);
}

/**
 * Ladder of ideal landscape sizes to retry when getUserMedia throws.
 * @param {number} reqW
 * @param {number} reqH
 * @returns {number[][]}
 */
export function resFallbackLadder(reqW, reqH) {
  const w = reqW | 0;
  const h = reqH | 0;
  const ladder = [[w, h]];
  const add = (nw, nh) => {
    if (nw === w && nh === h) return;
    if (ladder.some((p) => p[0] === nw && p[1] === nh)) return;
    ladder.push([nw, nh]);
  };
  const longEdge = w > h ? w : h;
  const portrait = h > w;
  const addStep = (long, short) => (portrait ? add(short, long) : add(long, short));
  if (longEdge >= 3840) addStep(1920, 1080);
  if (longEdge > 1280) addStep(1280, 720);
  return ladder;
}

/**
 * Lists available video input devices (labels are populated once camera permission is granted).
 */
export async function listVideoDevices() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return [];
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices.filter((d) => d.kind === 'videoinput');
}

/**
 * Starts the rear camera stream (or a specific `deviceId`), attaches it to `videoEl`,
 * applies continuous autofocus when supported, and returns active hardware settings.
 *
 * @param {HTMLVideoElement} videoEl
 * @param {{ deviceId?: string | null, width?: number, height?: number }} [opts]
 */
export async function startCamera(videoEl, opts = {}) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error('navigator.mediaDevices.getUserMedia is unavailable (requires HTTPS or localhost).');
  }

  const reqWidth = (opts.width | 0) || TARGET_WIDTH;
  const reqHeight = (opts.height | 0) || TARGET_HEIGHT;
  const sweepCapture = Boolean(opts.sweepCapture);
  const lock30fps = Boolean(opts.lock30fps) || sweepCapture;

  const videoConstraints = {
    width: { ideal: reqWidth },
    height: { ideal: reqHeight },
    frameRate: lock30fps ? { ideal: 30, min: 30 } : { ideal: 30, min: 15 },
  };
  if (opts.deviceId) {
    videoConstraints.deviceId = { exact: opts.deviceId };
  } else {
    videoConstraints.facingMode = { ideal: 'environment' };
  }

  const requestStream = () => navigator.mediaDevices.getUserMedia({
    audio: false,
    video: videoConstraints,
  });

  // Try the requested ideal size, then step down 4K → 1080p → 720p if getUserMedia throws.
  // If lock30fps's min: 30 is rejected, drop to min: 15 at the same size before stepping down.
  const ladder = resFallbackLadder(reqWidth, reqHeight);
  let stream;
  let lastErr = null;
  let fpsRelaxed = false;
  for (let i = 0; i < ladder.length; i++) {
    videoConstraints.width = { ideal: ladder[i][0] };
    videoConstraints.height = { ideal: ladder[i][1] };
    try {
      stream = await requestStream();
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      if (lock30fps && !fpsRelaxed) {
        fpsRelaxed = true;
        videoConstraints.frameRate = { ideal: 30, min: 15 };
        try {
          stream = await requestStream();
          lastErr = null;
          break;
        } catch (err2) {
          lastErr = err2;
        }
      }
    }
  }
  if (!stream) throw lastErr;
  const track = stream.getVideoTracks()[0];
  if (!track) {
    stopCamera(stream);
    throw new Error('No video track returned by getUserMedia.');
  }

  const capabilities = typeof track.getCapabilities === 'function'
    ? track.getCapabilities()
    : {};

  // P6: sweepCapture applies 30 fps + short shutter + compensated ISO + EV hint + optional auto-torch
  // PP2: when lock30fps + fastShutter are requested, lock short exposure and raise ISO to keep >=25-30 fps
  let sweepProfile = null;
  if (sweepCapture) {
    sweepProfile = await applySweepCaptureProfile(track, {
      targetFps: opts.targetFps,
      targetExposureMs: opts.targetExposureMs !== undefined
        ? opts.targetExposureMs
        : (opts.targetExposureSec !== undefined ? opts.targetExposureSec * 1000 : undefined),
      exposureCompEv: opts.exposureCompEv,
      meanLuma: opts.meanLuma,
      lowLumaThreshold: opts.lowLumaThreshold,
      autoTorch: opts.autoTorch,
    });
  } else if (lock30fps && opts.fastShutter) {
    await setExposure(track, { targetSec: opts.targetExposureSec || (1 / 250), enableManual: true });
  }

  // Explicitly lock continuous autofocus on Android Chrome when exposed by the camera HAL
  const focusModes = Array.isArray(capabilities.focusMode) ? capabilities.focusMode : [];
  if (focusModes.includes('continuous')) {
    try {
      await track.applyConstraints({
        advanced: [{ focusMode: 'continuous' }],
      });
    } catch (err) {
      console.warn('[camera] Failed to apply focusMode: continuous:', err);
    }
  }

  videoEl.srcObject = stream;
  videoEl.playsInline = true;
  videoEl.muted = true;
  await videoEl.play();

  // Wait until intrinsic video dimensions are populated
  if (videoEl.videoWidth === 0 || videoEl.videoHeight === 0) {
    await new Promise((resolve) => {
      const onReady = () => {
        videoEl.removeEventListener('loadedmetadata', onReady);
        resolve();
      };
      videoEl.addEventListener('loadedmetadata', onReady, { once: true });
    });
  }

  const settings = typeof track.getSettings === 'function' ? track.getSettings() : {};
  const width = (settings.width | 0) || (videoEl.videoWidth | 0) || TARGET_WIDTH;
  const height = (settings.height | 0) || (videoEl.videoHeight | 0) || TARGET_HEIGHT;
  const focusMode = settings.focusMode || (focusModes.includes('continuous') ? 'continuous (req)' : 'unsupported');
  const hasTorch = Boolean(capabilities.torch);

  // Required startup diagnostic verification log
  console.info('[camera] Active track.getSettings():', settings);
  console.info('[camera] Track capabilities:', capabilities);

  const result = {
    stream,
    track,
    settings,
    capabilities,
    width,
    height,
    frameRate: settings.frameRate || 0,
    focusMode,
    facingMode: settings.facingMode || 'unknown',
    hasTorch,
  };
  if (sweepProfile !== null) {
    result.sweepProfile = sweepProfile;
  }
  return result;
}

/**
 * C2: Clamps and applies zoom to a video track when `capabilities.zoom` is exposed.
 * Re-applies continuous autofocus after zoom changes when supported (C3).
 *
 * @param {MediaStreamTrack | null} track
 * @param {number} zoom
 */
export async function setZoom(track, zoom) {
  if (!track || typeof track.applyConstraints !== 'function') return { ok: false, zoom: 1 };
  const caps = typeof track.getCapabilities === 'function' ? track.getCapabilities() : {};
  const zCap = caps && caps.zoom && typeof caps.zoom === 'object' ? caps.zoom : null;
  if (!zCap || typeof zCap.min !== 'number' || typeof zCap.max !== 'number') {
    return { ok: false, zoom: 1 };
  }
  const step = zCap.step || 0.1;
  const clamped = Math.min(zCap.max, Math.max(zCap.min, zCap.min + Math.round((zoom - zCap.min) / step) * step));
  const rounded = Math.round(clamped * 100) / 100;
  try {
    await track.applyConstraints({ advanced: [{ zoom: rounded }] });
    await setFocusContinuous(track);
    return { ok: true, zoom: rounded };
  } catch (err) {
    console.warn('[camera] setZoom failed:', err);
    return { ok: false, zoom: rounded };
  }
}

/**
 * C3: Explicitly applies `focusMode: 'continuous'` when supported by the camera HAL.
 */
export async function setFocusContinuous(track) {
  if (!track || typeof track.applyConstraints !== 'function') return false;
  const caps = typeof track.getCapabilities === 'function' ? track.getCapabilities() : {};
  const modes = Array.isArray(caps.focusMode) ? caps.focusMode : [];
  if (!modes.includes('continuous')) return false;
  try {
    await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
    return true;
  } catch {
    return false;
  }
}

/**
 * C3: Tap-to-focus at normalized `(xNorm, yNorm)` in `[0, 1]` with automatic return
 * to continuous AF after 1.5 s (falls back to single-shot cycle if pointsOfInterest unsupported).
 */
export async function setFocusPoint(track, xNorm = 0.5, yNorm = 0.5) {
  if (!track || typeof track.applyConstraints !== 'function') return false;
  const caps = typeof track.getCapabilities === 'function' ? track.getCapabilities() : {};
  const modes = Array.isArray(caps.focusMode) ? caps.focusMode : [];
  const x = Math.max(0, Math.min(1, xNorm));
  const y = Math.max(0, Math.min(1, yNorm));
  try {
    if (caps.pointsOfInterest && modes.includes('single-shot')) {
      await track.applyConstraints({ advanced: [{ pointsOfInterest: [{ x, y }], focusMode: 'single-shot' }] });
    } else if (modes.includes('single-shot')) {
      await track.applyConstraints({ advanced: [{ focusMode: 'single-shot' }] });
    }
    setTimeout(() => { setFocusContinuous(track); }, 1500);
    return true;
  } catch {
    return false;
  }
}

/**
 * C3: Close-range manual focus lock (e.g. 0.20 m for 8 in wall slide; A53 supports 0.1–3.6 m).
 */
export async function setManualFocusDistance(track, meters = 0.20) {
  if (!track || typeof track.applyConstraints !== 'function') return { ok: false, distanceM: null };
  const caps = typeof track.getCapabilities === 'function' ? track.getCapabilities() : {};
  const modes = Array.isArray(caps.focusMode) ? caps.focusMode : [];
  const fd = caps && caps.focusDistance && typeof caps.focusDistance === 'object' ? caps.focusDistance : null;
  if (!modes.includes('manual') || !fd || typeof fd.min !== 'number' || typeof fd.max !== 'number') {
    return { ok: false, distanceM: null };
  }
  const step = fd.step || 0.01;
  const clamped = Math.min(fd.max, Math.max(fd.min, fd.min + Math.round((meters - fd.min) / step) * step));
  const rounded = Math.round(clamped * 100) / 100;
  try {
    await track.applyConstraints({ advanced: [{ focusMode: 'manual' }] });
    await track.applyConstraints({ advanced: [{ focusDistance: rounded }] });
    return { ok: true, distanceM: rounded };
  } catch {
    return { ok: false, distanceM: null };
  }
}

/**
 * C3: Filters enumerated video devices to rear cameras, preferring `camera 0` over aux/ultrawide
 * (`camera 2` appears before `camera 0` on Samsung Galaxy A53 5G).
 */
export function pickBackCameras(devices) {
  const rear = (devices || []).filter((d) => /back|rear|environment/i.test(d.label || ''));
  rear.sort((a, b) => {
    const aMain = /\bcamera2?\s*0\b/i.test(a.label || '') ? 0 : 1;
    const bMain = /\bcamera2?\s*0\b/i.test(b.label || '') ? 0 : 1;
    return aMain - bMain;
  });
  return rear;
}

/**
 * Toggles rear camera torch/flash when supported by the device.
 * @param {MediaStreamTrack | null} track
 * @param {boolean} enabled
 */
export async function setTorch(track, enabled) {
  if (!track || typeof track.applyConstraints !== 'function') return false;
  try {
    await track.applyConstraints({ advanced: [{ torch: Boolean(enabled) }] });
    return true;
  } catch (err) {
    console.warn('[camera] Torch constraint failed:', err);
    return false;
  }
}

/**
 * C4: Reads live exposure/ISO capabilities and current settings from a video track.
 * Safe on devices that do not expose Image Capture exposure keys.
 *
 * @param {MediaStreamTrack | null} track
 */
export function getExposureInfo(track) {
  const empty = {
    supported: false,
    manualSupported: false,
    mode: 'auto',
    exposureTime: null,
    exposureTimeSec: null,
    min: null,
    max: null,
    step: null,
    iso: null,
    isoMin: null,
    isoMax: null,
    compMin: null,
    compMax: null,
  };
  if (!track) return empty;
  const caps = typeof track.getCapabilities === 'function' ? track.getCapabilities() : {};
  const sets = typeof track.getSettings === 'function' ? track.getSettings() : {};
  const modes = Array.isArray(caps.exposureMode) ? caps.exposureMode : [];
  const expCap = caps.exposureTime && typeof caps.exposureTime === 'object' ? caps.exposureTime : null;
  const isoCap = caps.iso && typeof caps.iso === 'object' ? caps.iso : null;
  const compCap = caps.exposureCompensation && typeof caps.exposureCompensation === 'object' ? caps.exposureCompensation : null;

  const rawExp = typeof sets.exposureTime === 'number' ? sets.exposureTime : null;
  // W3C Image Capture spec reports exposureTime in 100-microsecond units (10,000 = 1 s)
  const expSec = rawExp !== null ? rawExp * 1e-4 : null;

  return {
    supported: Boolean(expCap || modes.length > 0 || compCap),
    manualSupported: Boolean(modes.includes('manual') && expCap),
    mode: sets.exposureMode || 'auto',
    exposureTime: rawExp,
    exposureTimeSec: expSec,
    min: expCap ? expCap.min : null,
    max: expCap ? expCap.max : null,
    step: expCap ? (expCap.step || 1) : null,
    iso: typeof sets.iso === 'number' ? sets.iso : null,
    isoMin: isoCap ? isoCap.min : null,
    isoMax: isoCap ? isoCap.max : null,
    compMin: compCap ? compCap.min : null,
    compMax: compCap ? compCap.max : null,
  };
}

/**
 * C4: Applies manual fast shutter (two-step: mode first, then exposureTime & ISO)
 * or falls back to minimum exposureCompensation when manual mode is unavailable.
 *
 * @param {MediaStreamTrack | null} track
 * @param {{ targetSec?: number, enableManual?: boolean }} [opts]
 */
export async function setExposure(track, opts = {}) {
  if (!track || typeof track.applyConstraints !== 'function') {
    return { ok: false, mode: 'unavailable', info: getExposureInfo(track) };
  }
  const info = getExposureInfo(track);
  const targetSec = opts.targetSec || (1 / 500);
  const wantManual = opts.enableManual !== false;

  if (!wantManual) {
    try {
      await track.applyConstraints({ advanced: [{ exposureMode: 'continuous' }] });
    } catch {}
    return { ok: true, mode: 'auto', info: getExposureInfo(track) };
  }

  if (info.manualSupported && info.min !== null && info.max !== null) {
    // Convert target seconds to 100-microsecond units and clamp/snap to HAL step
    const rawUnits = targetSec * 1e4;
    const step = info.step || 1;
    const clamped = Math.min(info.max, Math.max(info.min, info.min + Math.round((rawUnits - info.min) / step) * step));
    const adv = { exposureTime: clamped };
    if (info.isoMin !== null && info.isoMax !== null) {
      // Highest ISO within first 75% of range to maintain brightness at short shutter
      adv.iso = Math.round(info.isoMin + (info.isoMax - info.isoMin) * 0.75);
    }
    try {
      // Two-step apply per Android Chrome Camera2 HAL requirement
      await track.applyConstraints({ advanced: [{ exposureMode: 'manual' }] });
      await track.applyConstraints({ advanced: [adv] });
      return { ok: true, mode: 'manual', info: getExposureInfo(track) };
    } catch (err) {
      console.warn('[camera] Manual exposure constraint failed:', err);
    }
  }

  if (info.compMin !== null) {
    try {
      await track.applyConstraints({ advanced: [{ exposureCompensation: info.compMin }] });
      return { ok: true, mode: 'comp-min', info: getExposureInfo(track) };
    } catch {}
  }

  return { ok: false, mode: 'auto', info: getExposureInfo(track) };
}

/**
 * P6 (`sweepCapture`): Applies the 30 fps short-shutter sweep capture profile to a video track:
 *  - frameRate lock (30 fps when supported, with ideal-only fallback)
 *  - two-step manual exposure (`exposureMode: 'manual'`, then `<= 2 ms` `exposureTime` + compensated `iso`)
 *  - negative `exposureCompensation` hint when supported
 *  - optional auto-torch via `setTorch()` when `meanLuma` is below `lowLumaThreshold`
 *
 * Unsupported or rejected constraints are caught and reported cleanly without throwing.
 *
 * @param {MediaStreamTrack | null} track
 * @param {{
 *   targetFps?: number,
 *   targetExposureMs?: number,
 *   exposureCompEv?: number,
 *   meanLuma?: number | null,
 *   lowLumaThreshold?: number,
 *   autoTorch?: boolean,
 * }} [opts]
 */
export async function applySweepCaptureProfile(track, opts = {}) {
  const caps = track && typeof track.getCapabilities === 'function'
    ? track.getCapabilities()
    : null;
  const plan = buildSweepCapturePlan(caps, opts);

  if (!track || typeof track.applyConstraints !== 'function') {
    return {
      ok: false,
      partial: false,
      plan,
      applied: [],
      failed: [],
      skipped: plan.skipped.slice(),
      torchApplied: false,
      info: getExposureInfo(track),
    };
  }

  const applied = [];
  const failed = [];
  const skipped = plan.skipped.slice();
  let torchApplied = false;

  // 1. Frame rate
  if (plan.constraints.frameRate) {
    try {
      await track.applyConstraints({ frameRate: plan.constraints.frameRate });
      applied.push('frameRate');
    } catch (err) {
      try {
        await track.applyConstraints({ frameRate: { ideal: plan.frameRate } });
        applied.push('frameRate');
      } catch (fallbackErr) {
        failed.push({
          constraint: 'frameRate',
          error: fallbackErr && fallbackErr.message ? fallbackErr.message : String(fallbackErr || err),
        });
      }
    }
  }

  // 2. Two-step manual exposure + compensated ISO
  if (plan.constraints.manualMode && plan.constraints.manualExposure) {
    try {
      await track.applyConstraints(plan.constraints.manualMode);
      await track.applyConstraints(plan.constraints.manualExposure);
      applied.push('exposureMode', 'exposureTime');
      if (plan.iso !== null) applied.push('iso');
    } catch (err) {
      failed.push({
        constraint: 'manualExposure',
        error: err && err.message ? err.message : String(err),
      });
    }
  }

  // 3. Negative EV compensation hint
  if (plan.constraints.exposureCompensation) {
    try {
      await track.applyConstraints(plan.constraints.exposureCompensation);
      applied.push('exposureCompensation');
    } catch (err) {
      failed.push({
        constraint: 'exposureCompensation',
        error: err && err.message ? err.message : String(err),
      });
    }
  }

  // 4. Optional auto-torch when scene is dark
  if (opts.autoTorch !== false && plan.recommendTorch) {
    const torchOk = await setTorch(track, true);
    if (torchOk) {
      applied.push('torch');
      torchApplied = true;
    } else {
      failed.push({ constraint: 'torch', error: 'Torch constraint failed' });
    }
  }

  return {
    ok: applied.length > 0 && failed.length === 0,
    partial: applied.length > 0 && failed.length > 0,
    plan,
    applied,
    failed,
    skipped,
    torchApplied,
    info: getExposureInfo(track),
  };
}

/**
 * Stops all active tracks on a MediaStream cleanly.
 * @param {MediaStream | null} stream
 */
export function stopCamera(stream) {
  if (!stream) return;
  const tracks = stream.getTracks();
  for (let i = 0; i < tracks.length; i++) {
    tracks[i].stop();
  }
}
