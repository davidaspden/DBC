/**
 * C5 — Crop-at-Source Geometry & Even-Aligned VideoFrame Rect Helper (`src/capture/crop.js`).
 *
 * Aligns crop rectangles to even coordinates (4:2:0 YUV chroma subsampling requirement)
 * and clamps cleanly to frame bounds so 4K frames (`2160x3840` on Galaxy A53 5G) can be
 * cropped natively in `VideoFrame.copyTo({ rect })` without exceeding the 25 ms worker budget.
 */

/**
 * Computes an even-aligned `{ x, y, width, height }` crop rect centered on `(cxFrac, cyFrac)`.
 * Guarantees `width % 4 === 0` and `height % 2 === 0` for clean 4x downscale and YUV alignment.
 */
export function computeEvenCropRect(frameW, frameH, { widthFrac = 0.55, heightFrac = 0.65, cxFrac = 0.5, cyFrac = 0.5 } = {}) {
  const fw = frameW | 0;
  const fh = frameH | 0;
  let w = Math.max(128, Math.min(fw, Math.round(fw * widthFrac)));
  let h = Math.max(128, Math.min(fh, Math.round(fh * heightFrac)));
  w = w & ~3; // multiple of 4
  h = h & ~1; // even
  let x = Math.round(fw * cxFrac - w * 0.5) & ~1;
  let y = Math.round(fh * cyFrac - h * 0.5) & ~1;
  if (x < 0) x = 0;
  if (y < 0) y = 0;
  if (x + w > fw) x = Math.max(0, (fw - w) & ~1);
  if (y + h > fh) y = Math.max(0, (fh - h) & ~1);
  return { x, y, width: w, height: h };
}

/**
 * Translates worker detection coordinates from cropped space back to full-frame pixel space.
 */
export function offsetDetectionByCrop(det, cropX, cropY) {
  if (!det || (cropX === 0 && cropY === 0)) return det;
  return {
    ...det,
    roiX: (det.roiX || 0) + cropX,
    roiY: (det.roiY || 0) + cropY,
    roiCenterX: (det.roiCenterX || 0) + cropX,
    roiCenterY: (det.roiCenterY || 0) + cropY,
    x0: det.x0 !== undefined ? det.x0 + cropX : undefined,
    y0: det.y0 !== undefined ? det.y0 + cropY : undefined,
    x1: det.x1 !== undefined ? det.x1 + cropX : undefined,
    y1: det.y1 !== undefined ? det.y1 + cropY : undefined,
  };
}

/**
 * C7 (`predictCrop`): Computes an even-aligned 4K/high-res crop rect around a predicted
 * lattice cell's image projection `(pred.uPx, pred.vPx, pred.expectedLenPx)`.
 * Falls back cleanly (`fallback: true`) when prediction is out-of-frame or quaternion is stale.
 */
export function computePredictedLabelCrop(pred, frameW, frameH, opts = {}) {
  const staleMs = opts.quatAgeMs || 0;
  const maxStaleMs = opts.maxStaleMs ?? 120;
  const minW = opts.minWidthPx || 320;
  const minH = opts.minHeightPx || 440;
  const maxW = opts.maxWidthPx || 960;
  const maxH = opts.maxHeightPx || 1280;
  const padScale = opts.padScale || 1.7;

  if (!pred || !pred.ok || !pred.inFrame || staleMs > maxStaleMs) {
    return { fallback: true, reason: staleMs > maxStaleMs ? 'stale-quat' : 'out-of-frame', rect: null };
  }

  const fw = frameW | 0;
  const fh = frameH | 0;
  const lenPx = Math.max(80, pred.expectedLenPx || 260);
  let h = Math.round(lenPx * padScale);
  let w = Math.round(h * 0.72);
  w = Math.max(minW, Math.min(maxW, Math.min(fw, w))) & ~3;
  h = Math.max(minH, Math.min(maxH, Math.min(fh, h))) & ~1;

  let x = Math.round(pred.uPx - w * 0.5) & ~1;
  let y = Math.round(pred.vPx - h * 0.5) & ~1;
  if (x < 0) x = 0;
  if (y < 0) y = 0;
  if (x + w > fw) x = Math.max(0, (fw - w) & ~1);
  if (y + h > fh) y = Math.max(0, (fh - h) & ~1);

  return {
    fallback: false,
    reason: 'predicted-crop',
    rect: { x, y, width: w, height: h },
  };
}

function alignEvenCropRect(x0, y0, w0, h0, frameW, frameH, minW = 256, minH = 256) {
  const fw = frameW | 0;
  const fh = frameH | 0;
  const clampedMinW = Math.min(fw, minW | 0);
  const clampedMinH = Math.min(fh, minH | 0);
  let w = Math.max(clampedMinW, Math.min(fw, Math.round(w0))) & ~3;
  let h = Math.max(clampedMinH, Math.min(fh, Math.round(h0))) & ~1;
  if (w < 4) w = fw & ~3;
  if (h < 2) h = fh & ~1;
  const cx = (x0 + x0 + w0) * 0.5;
  const cy = (y0 + y0 + h0) * 0.5;
  let x = Math.round(cx - w * 0.5) & ~1;
  let y = Math.round(cy - h * 0.5) & ~1;
  if (x < 0) x = 0;
  if (y < 0) y = 0;
  if (x + w > fw) x = Math.max(0, (fw - w) & ~1);
  if (y + h > fh) y = Math.max(0, (fh - h) & ~1);
  return { x, y, width: w, height: h };
}

/**
 * H5 (`cropFollowRoi`): Computes the centered `tallGuide` frame-space rectangle
 * expanded by `marginFrac` (default 25%) on each side, aligned for YUV `copyTo`.
 */
export function computeTallGuideCropRect(
  frameW,
  frameH,
  { marginFrac = 0.25, guideHeightFrac = 0.52, aspect = 1.75, minWidthPx = 256, minHeightPx = 320 } = {},
) {
  const fw = frameW | 0;
  const fh = frameH | 0;
  const fGuideH = fh * guideHeightFrac;
  const fGuideW = fGuideH / aspect;
  const scale = 1 + 2 * marginFrac;
  const rawW = fGuideW * scale;
  const rawH = fGuideH * scale;
  return alignEvenCropRect(
    (fw - rawW) * 0.5,
    (fh - rawH) * 0.5,
    rawW,
    rawH,
    fw,
    fh,
    minWidthPx,
    minHeightPx,
  );
}

/**
 * H5 (`cropFollowRoi`): Computes an even/4-aligned crop rect around the supplied
 * full-frame ROI (or bar span) expanded by `marginFrac` (default 25%) per side.
 */
export function computeRoiFollowCropRect(
  roi,
  frameW,
  frameH,
  { marginFrac = 0.25, minWidthPx = 256, minHeightPx = 256 } = {},
) {
  if (!roi) return null;
  let rx = 0;
  let ry = 0;
  let rw = 0;
  let rh = 0;
  if (Number.isFinite(roi.roiW) && roi.roiW > 0 && Number.isFinite(roi.roiH) && roi.roiH > 0) {
    rx = roi.roiX || 0;
    ry = roi.roiY || 0;
    rw = roi.roiW;
    rh = roi.roiH;
  } else if (Number.isFinite(roi.width) && roi.width > 0 && Number.isFinite(roi.height) && roi.height > 0) {
    rx = roi.x || 0;
    ry = roi.y || 0;
    rw = roi.width;
    rh = roi.height;
  } else if (
    Number.isFinite(roi.x0) && Number.isFinite(roi.x1) &&
    Number.isFinite(roi.y0) && Number.isFinite(roi.y1)
  ) {
    const xMin = Math.min(roi.x0, roi.x1);
    const yMin = Math.min(roi.y0, roi.y1);
    const spanW = Math.abs(roi.x1 - roi.x0);
    const spanH = Math.abs(roi.y1 - roi.y0);
    const padSpan = Math.max(48, Math.round(Math.max(spanW, spanH) * 0.35));
    rx = xMin - (spanW < spanH ? padSpan * 0.5 : 0);
    ry = yMin - (spanH <= spanW ? padSpan * 0.5 : 0);
    rw = Math.max(spanW, padSpan);
    rh = Math.max(spanH, padSpan);
  } else {
    return null;
  }

  const padX = rw * marginFrac;
  const padY = rh * marginFrac;
  return alignEvenCropRect(
    rx - padX,
    ry - padY,
    rw + 2 * padX,
    rh + 2 * padY,
    frameW,
    frameH,
    minWidthPx,
    minHeightPx,
  );
}

/**
 * H5 (`cropFollowRoi`): Stateful follow-crop controller tracking either the `tallGuide`
 * region or the last detection/RoI + 25% margin with hysteresis and periodic/on-loss
 * full-frame re-acquisition.
 */
export function createFollowCropController({
  marginFrac = 0.25,
  hysteresisPx = 16,
  reacquireEvery = 15,
  lossFramesBeforeFull = 3,
  minWidthPx = 256,
  minHeightPx = 256,
} = {}) {
  const opts = { marginFrac, minWidthPx, minHeightPx };
  let lastRoi = null;
  let lastRect = null;
  let lastFrameW = 0;
  let lastFrameH = 0;
  let missCount = 0;
  let croppedSinceReacquire = 0;

  function reset() {
    lastRoi = null;
    lastRect = null;
    lastFrameW = 0;
    lastFrameH = 0;
    missCount = 0;
    croppedSinceReacquire = 0;
  }

  function nextCropRect(frameW, frameH, { tallGuide = false } = {}) {
    const fw = frameW | 0;
    const fh = frameH | 0;
    if (fw !== lastFrameW || fh !== lastFrameH) {
      lastRect = null;
      if (
        lastRoi &&
        (lastRoi.roiX < 0 || lastRoi.roiY < 0 || lastRoi.roiX + lastRoi.roiW > fw || lastRoi.roiY + lastRoi.roiH > fh)
      ) {
        lastRoi = null;
      }
      lastFrameW = fw;
      lastFrameH = fh;
    }

    if (tallGuide) {
      const rect = computeTallGuideCropRect(fw, fh, { marginFrac, minWidthPx, minHeightPx: Math.max(320, minHeightPx) });
      lastRect = rect;
      croppedSinceReacquire = 0;
      return { rect, mode: 'tall-guide', reacquire: false };
    }

    if (!lastRoi || missCount >= lossFramesBeforeFull || croppedSinceReacquire >= reacquireEvery) {
      croppedSinceReacquire = 0;
      if (!lastRoi || missCount >= lossFramesBeforeFull) {
        lastRect = null;
      }
      return { rect: null, mode: 'full-reacquire', reacquire: true };
    }

    const cand = computeRoiFollowCropRect(lastRoi, fw, fh, opts);
    if (!cand) {
      croppedSinceReacquire = 0;
      return { rect: null, mode: 'full-reacquire', reacquire: true };
    }

    if (
      lastRect &&
      Math.abs(cand.x - lastRect.x) <= hysteresisPx &&
      Math.abs(cand.y - lastRect.y) <= hysteresisPx &&
      Math.abs(cand.width - lastRect.width) <= hysteresisPx * 2 &&
      Math.abs(cand.height - lastRect.height) <= hysteresisPx * 2
    ) {
      croppedSinceReacquire++;
      return { rect: lastRect, mode: 'roi-follow', reacquire: false };
    }

    lastRect = cand;
    croppedSinceReacquire++;
    return { rect: lastRect, mode: 'roi-follow', reacquire: false };
  }

  function updateFromResult(result) {
    if (!result) {
      missCount++;
      return;
    }
    const det = Array.isArray(result.detections) && result.detections.length > 0 ? result.detections[0] : null;
    const hasBars = det && Number.isFinite(det.x0) && Number.isFinite(det.x1) && Number.isFinite(det.y0) && Number.isFinite(det.y1);
    const hasTopBars = Number.isFinite(result.x0) && Number.isFinite(result.x1) && Number.isFinite(result.y0) && Number.isFinite(result.y1);

    if (hasBars) {
      const rx = (det.roiW > 0) ? det.roiX : Math.min(det.x0, det.x1);
      const ry = (det.roiH > 0) ? det.roiY : Math.min(det.y0, det.y1);
      const rw = (det.roiW > 0) ? det.roiW : Math.max(48, Math.abs(det.x1 - det.x0));
      const rh = (det.roiH > 0) ? det.roiH : Math.max(48, Math.abs(det.y1 - det.y0));
      lastRoi = { roiX: rx, roiY: ry, roiW: rw, roiH: rh, x0: det.x0, y0: det.y0, x1: det.x1, y1: det.y1 };
      missCount = 0;
      return;
    }

    if (hasTopBars && (result.detected || result.hasRoi)) {
      const rx = (result.roiW > 0) ? result.roiX : Math.min(result.x0, result.x1);
      const ry = (result.roiH > 0) ? result.roiY : Math.min(result.y0, result.y1);
      const rw = (result.roiW > 0) ? result.roiW : Math.max(48, Math.abs(result.x1 - result.x0));
      const rh = (result.roiH > 0) ? result.roiH : Math.max(48, Math.abs(result.y1 - result.y0));
      lastRoi = { roiX: rx, roiY: ry, roiW: rw, roiH: rh, x0: result.x0, y0: result.y0, x1: result.x1, y1: result.y1 };
      missCount = 0;
      return;
    }

    if ((result.hasRoi || result.detected) && result.roiW > 0 && result.roiH > 0) {
      lastRoi = { roiX: result.roiX || 0, roiY: result.roiY || 0, roiW: result.roiW, roiH: result.roiH };
      missCount = 0;
      return;
    }

    missCount++;
  }

  function getState() {
    return {
      lastRoi,
      lastRect,
      missCount,
      croppedSinceReacquire,
    };
  }

  return {
    nextCropRect,
    updateFromResult,
    reset,
    getState,
  };
}
