/**
 * B1 — Scan-Angle-Aware Motion-Blur Gate (`src/array/blur.js`).
 *
 * Computes expected shutter motion smear in Code 128 modules along the active barcode
 * scan axis (`thetaDeg`: 90° for ladder labels with horizontal bars, 0° for picket-fence labels).
 * Sideways motion perpendicular to the scan axis runs along the bars and does not trigger the gate.
 *
 * The physical smear onset used as the module floor is still 0.8 / 0.85 modules (a bar is
 * already merging at that smear). At the v2 assumed/live auto exposure of 1/60–1/30 s that
 * onset is only a few deg/s of along-scan rotation — ordinary handheld jitter and slow
 * aiming. The decision therefore also requires a minimum along-scan rate so the red/amber
 * screen-edge tint and the decode skip fire on genuine fast or blurry motion, not every
 * phone movement. The module math itself is unchanged.
 */

const DEG_TO_RAD = Math.PI / 180;

/** Smear (modules) at which the screen-edge tint may turn on, if the rate floor is also met. */
export const BLUR_TINT_MODULES = 0.8;
/** Smear (modules) at which decode may be skipped, if the rate floor is also met. */
export const BLUR_SKIP_MODULES = 0.85;
/**
 * Minimum along-scan rate (deg/s) before the tint lights. ~20 deg/s is above handheld
 * tremor and slow aiming/pans, and below a fast row-change or shake.
 */
export const BLUR_TINT_MIN_DPS = 20;
/** Minimum along-scan rate (deg/s) before a frame is dropped as too blurred to be worth decoding. */
export const BLUR_SKIP_MIN_DPS = 30;
/** Assumed auto-exposure when the camera does not report a usable shutter time. */
export const BLUR_ASSUMED_EXPOSURE_SEC = 1 / 60;
/**
 * Exposure times longer than this are treated as unit errors (ms or raw ticks reported as
 * seconds). Video at 30 fps cannot expose longer than about 1/15 s in any case.
 */
export const BLUR_MAX_PLAUSIBLE_EXPOSURE_SEC = 0.1;
/** Exposure times shorter than this are treated as the opposite unit error (already-seconds × 1e-4). */
export const BLUR_MIN_PLAUSIBLE_EXPOSURE_SEC = 1e-5;

// Reused by `assessBlurGate` so the per-frame path allocates nothing.
const assessParamsScratch = {
  wPanDps: 0,
  wPitchDps: 0,
  wRollDps: 0,
  scanAngleDeg: 90,
  exposureSec: BLUR_ASSUMED_EXPOSURE_SEC,
  pxPerModule: 2.5,
  focalLengthPx: 1350,
  labelRadiusPx: 0,
};
const assessOutScratch = {
  modules: 0,
  alongScanDps: 0,
  warn: 0,
  skip: 0,
};

/**
 * Clamps a reported shutter time to a video-plausible range, else the 1/60 s auto assumption.
 *
 * @param {number} exposureSec
 * @param {number} [fallback=BLUR_ASSUMED_EXPOSURE_SEC]
 * @returns {number}
 */
export function sanitizeExposureSec(exposureSec, fallback = BLUR_ASSUMED_EXPOSURE_SEC) {
  if (!Number.isFinite(exposureSec) || exposureSec < BLUR_MIN_PLAUSIBLE_EXPOSURE_SEC
      || exposureSec > BLUR_MAX_PLAUSIBLE_EXPOSURE_SEC) {
    return fallback;
  }
  return exposureSec;
}

/**
 * Along-scan angular rate in deg/s (pan at 0°, pitch at 90°, mixed otherwise).
 * Roll is omitted here; `computeBlurModules` already folds a roll smear into the module count
 * when `labelRadiusPx` is provided.
 *
 * @param {{ wPanDps?: number, wPitchDps?: number, scanAngleDeg?: number }} params
 * @returns {number}
 */
export function alongScanRateDps({
  wPanDps = 0,
  wPitchDps = 0,
  scanAngleDeg = 90,
}) {
  const rad = scanAngleDeg * DEG_TO_RAD;
  return Math.abs(wPanDps * Math.cos(rad) + wPitchDps * Math.sin(rad));
}

/**
 * Computes along-scan blur in Code 128 modules.
 *
 * @param {{
 *   wPanDps: number,
 *   wPitchDps: number,
 *   wRollDps?: number,
 *   scanAngleDeg?: number,
 *   exposureSec?: number,
 *   pxPerModule: number,
 *   focalLengthPx: number,
 *   labelRadiusPx?: number
 * }} params
 */
export function computeBlurModules({
  wPanDps = 0,
  wPitchDps = 0,
  wRollDps = 0,
  scanAngleDeg = 90,
  exposureSec = 1 / 60,
  pxPerModule = 2.5,
  focalLengthPx = 1350,
  labelRadiusPx = 0,
}) {
  if (!exposureSec || exposureSec <= 0 || !pxPerModule || pxPerModule <= 0) {
    return 0;
  }
  // Image-plane velocity (px/s): pan moves image horizontally (u), pitch moves vertically (v)
  const uPxPerS = focalLengthPx * (wPanDps * DEG_TO_RAD);
  const vPxPerS = focalLengthPx * (wPitchDps * DEG_TO_RAD);

  const rad = scanAngleDeg * DEG_TO_RAD;
  const alongScanPxPerS = Math.abs(uPxPerS * Math.cos(rad) + vPxPerS * Math.sin(rad));
  const rollPxPerS = Math.abs(wRollDps * DEG_TO_RAD) * Math.max(0, labelRadiusPx);

  return ((alongScanPxPerS + rollPxPerS) * exposureSec) / pxPerModule;
}

/**
 * Decides whether the screen-edge motion tint should light and whether the frame
 * should be skipped. Writes into a caller-provided `out` struct (zero allocations
 * when `out` is passed; the module scratch is reused otherwise).
 *
 * @param {{
 *   wPanDps?: number,
 *   wPitchDps?: number,
 *   wRollDps?: number,
 *   scanAngleDeg?: number,
 *   exposureSec?: number,
 *   pxPerModule?: number,
 *   focalLengthPx?: number,
 *   labelRadiusPx?: number
 * }} params
 * @param {{ modules: number, alongScanDps: number, warn: number, skip: number }} [out]
 * @returns {{ modules: number, alongScanDps: number, warn: number, skip: number }}
 */
export function assessBlurGate(params, out) {
  const dest = out || assessOutScratch;
  const src = params || assessParamsScratch;
  assessParamsScratch.wPanDps = src.wPanDps || 0;
  assessParamsScratch.wPitchDps = src.wPitchDps || 0;
  assessParamsScratch.wRollDps = src.wRollDps || 0;
  assessParamsScratch.scanAngleDeg = src.scanAngleDeg == null ? 90 : src.scanAngleDeg;
  assessParamsScratch.exposureSec = sanitizeExposureSec(src.exposureSec);
  assessParamsScratch.pxPerModule = src.pxPerModule || 2.5;
  assessParamsScratch.focalLengthPx = src.focalLengthPx || 1350;
  assessParamsScratch.labelRadiusPx = src.labelRadiusPx || 0;
  dest.modules = computeBlurModules(assessParamsScratch);
  dest.alongScanDps = alongScanRateDps(assessParamsScratch);
  dest.warn = (dest.modules > BLUR_TINT_MODULES && dest.alongScanDps >= BLUR_TINT_MIN_DPS) ? 1 : 0;
  dest.skip = (dest.modules > BLUR_SKIP_MODULES && dest.alongScanDps >= BLUR_SKIP_MIN_DPS) ? 1 : 0;
  return dest;
}
