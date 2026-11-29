/**
 * C4 — Exposure & Motion-Blur Speed Budget Helpers (`src/capture/exposure.js`).
 */

import { computeCode128Modules } from '../array/config.js';

/**
 * Computes the maximum safe motion speed along the barcode scan axis (in/s)
 * before shutter blur exceeds `blurModulesLimit` modules.
 *
 * Legacy default is 12 chars (187 modules) when `modules`, `payload`, and `payloadChars`
 * are omitted; real FC label sample `tsX07wz7py1` is 11 chars (176 modules).
 *
 * @param {{
 *   exposureSec: number,
 *   labelLenIn?: number,
 *   modules?: number,
 *   payloadChars?: number,
 *   payload?: string,
 *   quietModules?: number,
 *   blurModulesLimit?: number
 * }} params
 */
export function computeMaxSafeSpeedInPerSec({
  exposureSec,
  labelLenIn = 3.5,
  modules,
  payloadChars,
  payload,
  quietModules = 10,
  blurModulesLimit = 0.8,
}) {
  const resolvedModules = modules !== undefined
    ? modules
    : (payload !== undefined || payloadChars !== undefined
      ? computeCode128Modules(payload !== undefined ? payload : payloadChars, quietModules)
      : computeCode128Modules(12, quietModules));
  if (!exposureSec || exposureSec <= 0 || !resolvedModules || resolvedModules <= 0) return Infinity;
  const moduleIn = labelLenIn / resolvedModules;
  return (blurModulesLimit * moduleIn) / exposureSec;
}

/**
 * Formats an exposure info struct from `getExposureInfo(track)` for compact HUD display.
 */
export function formatExposureLabel(info) {
  if (!info || !info.exposureTimeSec || info.exposureTimeSec <= 0) {
    return info && info.mode === 'manual' ? 'manual' : 'auto (~1/60s)';
  }
  const denom = Math.max(1, Math.round(1 / info.exposureTimeSec));
  const isoStr = info.iso ? ` ISO ${Math.round(info.iso)}` : '';
  return `1/${denom}s${isoStr}`;
}

function isRangeCap(cap) {
  return Boolean(
    cap &&
    typeof cap === 'object' &&
    !Array.isArray(cap) &&
    (typeof cap.min === 'number' || typeof cap.max === 'number')
  );
}

function snapToCapability(value, cap, floorToStep = false) {
  const min = typeof cap.min === 'number' ? cap.min : -Infinity;
  const max = typeof cap.max === 'number' ? cap.max : Infinity;
  const step = typeof cap.step === 'number' && cap.step > 0 ? cap.step : 0;

  let v = value;
  if (v < min) v = min;
  if (v > max) v = max;

  if (step > 0 && Number.isFinite(min)) {
    const steps = floorToStep
      ? Math.floor((v - min) / step + 1e-9)
      : Math.round((v - min) / step);
    v = min + steps * step;
    v = Math.round(v * 1e6) / 1e6;
    if (v < min) v = min;
    if (v > max) v = max;
  }
  return v;
}

/**
 * P6 (`sweepCapture`) — Pure capability inspector & constraint plan builder for
 * 30 fps short-shutter sweep capture with ISO compensation, negative EV hint,
 * and low-luma auto-torch recommendation.
 *
 * Skips any unsupported capability cleanly without throwing.
 *
 * @param {MediaTrackCapabilities | Record<string, any> | null | undefined} capabilities
 * @param {{
 *   targetFps?: number,
 *   targetExposureMs?: number,
 *   exposureCompEv?: number,
 *   meanLuma?: number | null,
 *   lowLumaThreshold?: number,
 * }} [opts]
 */
export function buildSweepCapturePlan(
  capabilities,
  {
    targetFps = 30,
    targetExposureMs = 2.0,
    exposureCompEv = -0.5,
    meanLuma = null,
    lowLumaThreshold = 70,
  } = {}
) {
  const caps = capabilities && typeof capabilities === 'object' ? capabilities : {};
  const skipped = [];

  // 1. Frame rate (target 30 fps)
  let frameRate = null;
  let frameRateConstraint = null;
  if (isRangeCap(caps.frameRate)) {
    const fpsCap = caps.frameRate;
    const clampedFps = snapToCapability(targetFps, fpsCap, false);
    frameRate = clampedFps;
    frameRateConstraint = { ideal: clampedFps, min: clampedFps };
  } else {
    skipped.push('frameRate');
  }

  // 2. Manual short-shutter exposure (<= targetExposureMs, default 2.0 ms)
  const expModes = Array.isArray(caps.exposureMode) ? caps.exposureMode : [];
  const hasManualMode = expModes.includes('manual');
  const expCap = isRangeCap(caps.exposureTime) ? caps.exposureTime : null;
  const manualExposureSupported = Boolean(hasManualMode && expCap);

  let exposureMode = null;
  let exposureTime = null;
  let exposureTimeUnit = null;
  let exposureTimeMs = null;
  let exposureTimeSec = null;

  if (manualExposureSupported) {
    exposureMode = 'manual';
    const maxVal = typeof expCap.max === 'number' ? expCap.max : 1000;
    let targetUnits;
    let unitToMs;
    if (maxVal >= 100) {
      // Chrome / W3C Image Capture reports exposureTime in 100-microsecond units (10 = 1 ms)
      exposureTimeUnit = '100us';
      targetUnits = targetExposureMs * 10;
      unitToMs = 0.1;
    } else if (maxVal > 1) {
      exposureTimeUnit = 'ms';
      targetUnits = targetExposureMs;
      unitToMs = 1;
    } else {
      exposureTimeUnit = 's';
      targetUnits = targetExposureMs / 1000;
      unitToMs = 1000;
    }
    exposureTime = snapToCapability(targetUnits, expCap, true);
    exposureTimeMs = Math.round(exposureTime * unitToMs * 1e6) / 1e6;
    exposureTimeSec = Math.round((exposureTimeMs / 1000) * 1e9) / 1e9;
  } else {
    if (!hasManualMode) skipped.push('exposureMode');
    if (!expCap) skipped.push('exposureTime');
  }

  // 3. ISO compensation (75% of ISO range to offset short shutter)
  const isoCap = isRangeCap(caps.iso) ? caps.iso : null;
  let iso = null;
  if (manualExposureSupported && isoCap && typeof isoCap.min === 'number' && typeof isoCap.max === 'number') {
    const rawIso = Math.round(isoCap.min + (isoCap.max - isoCap.min) * 0.75);
    iso = snapToCapability(rawIso, isoCap, false);
  } else {
    skipped.push('iso');
  }

  // 4. Negative EV compensation hint
  const compCap = isRangeCap(caps.exposureCompensation) ? caps.exposureCompensation : null;
  let exposureCompensation = null;
  let exposureCompensationConstraint = null;
  if (compCap) {
    exposureCompensation = snapToCapability(exposureCompEv, compCap, false);
    exposureCompensationConstraint = { advanced: [{ exposureCompensation }] };
  } else {
    skipped.push('exposureCompensation');
  }

  // 5. Auto-torch recommendation when meanLuma is below threshold
  const torchSupported = caps.torch === true;
  const hasMeanLuma = meanLuma !== null && meanLuma !== undefined && Number.isFinite(meanLuma);
  const recommendTorch = Boolean(torchSupported && hasMeanLuma && meanLuma < lowLumaThreshold);
  if (!torchSupported) {
    skipped.push('torch');
  }

  const manualModeConstraint = manualExposureSupported
    ? { advanced: [{ exposureMode: 'manual' }] }
    : null;
  let manualExposureConstraint = null;
  if (manualExposureSupported) {
    const adv = { exposureTime };
    if (iso !== null) adv.iso = iso;
    manualExposureConstraint = { advanced: [adv] };
  }
  const torchConstraint = recommendTorch
    ? { advanced: [{ torch: true }] }
    : null;

  return {
    supported: {
      frameRate: frameRate !== null,
      manualExposure: manualExposureSupported,
      iso: iso !== null,
      exposureCompensation: exposureCompensation !== null,
      torch: torchSupported,
    },
    skipped,
    frameRate,
    exposureMode,
    exposureTime,
    exposureTimeUnit,
    exposureTimeMs,
    exposureTimeSec,
    iso,
    exposureCompensation,
    recommendTorch,
    meanLuma: hasMeanLuma ? meanLuma : null,
    lowLumaThreshold,
    constraints: {
      frameRate: frameRateConstraint,
      manualMode: manualModeConstraint,
      manualExposure: manualExposureConstraint,
      exposureCompensation: exposureCompensationConstraint,
      torch: torchConstraint,
    },
  };
}
