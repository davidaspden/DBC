/**
 * Unified Frame-to-Screen Overlay Coordinate Mapper (`overlayAlign` flag).
 *
 * Maps decoder frame coordinates `(frameW x frameH)` — whether portrait (`1080x1920`,
 * `1080x2400`), landscape (`1920x1080`), or an uploaded photo — into the exact CSS pixel
 * space `(cssW x cssH)` of the displayed `<video>` / `<img>` / `<canvas>`, matching
 * `object-fit: cover` or `object-fit: contain` with zero stretching or offset.
 */

/**
 * Reads the real active frame dimensions from the most authoritative live source available
 * (`VideoFrame` -> `videoEl.videoWidth/Height` -> `track.getSettings()`), never assuming
 * landscape `1920x1080` when a portrait stream reports `1080x1920` or `1080x2400`.
 */
export function readRealFrameSize(videoEl = null, track = null, videoFrame = null, fallbackW = 0, fallbackH = 0) {
  if (videoFrame) {
    const vis = videoFrame.visibleRect;
    const vw = vis && vis.width > 0 ? (vis.width | 0) : (videoFrame.codedWidth | 0);
    const vh = vis && vis.height > 0 ? (vis.height | 0) : (videoFrame.codedHeight | 0);
    if (vw > 0 && vh > 0) return { width: vw, height: vh };
  }
  if (videoEl && videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
    return { width: videoEl.videoWidth | 0, height: videoEl.videoHeight | 0 };
  }
  if (track && typeof track.getSettings === 'function') {
    const st = track.getSettings();
    if (st && st.width > 0 && st.height > 0) {
      return { width: st.width | 0, height: st.height | 0 };
    }
  }
  return { width: fallbackW | 0, height: fallbackH | 0 };
}

/**
 * Computes exact `{ scale, offsetX, offsetY, drawW, drawH, frameW, frameH, cssW, cssH, fit }`
 * and returns a mapper with `mapFrameToScreen(x, y)`, `mapRectToScreen(x, y, w, h)`, and
 * `mapScreenToFrame(sx, sy)`.
 *
 * - `fit === 'cover'`:   `scale = Math.max(cssW / frameW, cssH / frameH)`
 * - `fit === 'contain'`: `scale = Math.min(cssW / frameW, cssH / frameH)`
 * - `offsetX = (cssW - frameW * scale) / 2`
 * - `offsetY = (cssH - frameH * scale) / 2`
 */
export function createFrameToScreenMapper({ frameW, frameH, cssW, cssH, fit = 'cover' }) {
  const valid = frameW > 0 && frameH > 0 && cssW > 0 && cssH > 0;
  const scale = valid
    ? (fit === 'cover'
        ? Math.max(cssW / frameW, cssH / frameH)
        : Math.min(cssW / frameW, cssH / frameH))
    : 1;
  const drawW = valid ? frameW * scale : cssW;
  const drawH = valid ? frameH * scale : cssH;
  const offsetX = valid ? (cssW - drawW) * 0.5 : 0;
  const offsetY = valid ? (cssH - drawH) * 0.5 : 0;

  function mapFrameToScreen(x, y, out = null) {
    const sx = offsetX + x * scale;
    const sy = offsetY + y * scale;
    if (out) {
      out.x = sx;
      out.y = sy;
      return out;
    }
    return { x: sx, y: sy };
  }

  function mapRectToScreen(x, y, w, h, out = null) {
    const sx = offsetX + x * scale;
    const sy = offsetY + y * scale;
    const sw = w * scale;
    const sh = h * scale;
    if (out) {
      out.x = sx;
      out.y = sy;
      out.w = sw;
      out.h = sh;
      return out;
    }
    return { x: sx, y: sy, w: sw, h: sh };
  }

  function mapScreenToFrame(sx, sy, out = null) {
    const inv = scale > 0 ? 1 / scale : 1;
    const fx = (sx - offsetX) * inv;
    const fy = (sy - offsetY) * inv;
    if (out) {
      out.x = fx;
      out.y = fy;
      return out;
    }
    return { x: fx, y: fy };
  }

  return {
    frameW,
    frameH,
    cssW,
    cssH,
    fit,
    scale,
    offsetX,
    offsetY,
    // Aliases matching viewmap.js (`offX`, `offY`)
    offX: offsetX,
    offY: offsetY,
    drawW,
    drawH,
    mapFrameToScreen,
    mapRectToScreen,
    mapScreenToFrame,
  };
}

/**
 * Direct single-call helper `mapFrameToScreen(x, y, frameW, frameH, cssW, cssH, fit)`.
 */
export function mapFrameToScreen(x, y, frameW, frameH, cssW, cssH, fit = 'cover') {
  if (!(frameW > 0 && frameH > 0 && cssW > 0 && cssH > 0)) {
    return { x, y };
  }
  const scale = fit === 'cover'
    ? Math.max(cssW / frameW, cssH / frameH)
    : Math.min(cssW / frameW, cssH / frameH);
  const offsetX = (cssW - frameW * scale) * 0.5;
  const offsetY = (cssH - frameH * scale) * 0.5;
  return {
    x: offsetX + x * scale,
    y: offsetY + y * scale,
  };
}

/**
 * Sizes an overlay `<canvas>` backing store to its display element's exact CSS dimensions
 * multiplied by `devicePixelRatio` so 1 canvas unit == 1 CSS pixel after `ctx.setTransform(dpr,0,0,dpr,0,0)`.
 */
export function syncOverlayCanvasSize(canvas, displayEl = canvas, dprOverride = null) {
  const dpr = (typeof dprOverride === 'number' && dprOverride > 0)
    ? dprOverride
    : ((typeof window !== 'undefined' && window.devicePixelRatio) || 1);
  const target = displayEl || canvas;
  let cssW = 0;
  let cssH = 0;
  if (target && typeof target.getBoundingClientRect === 'function') {
    const rect = target.getBoundingClientRect();
    cssW = rect.width;
    cssH = rect.height;
  }
  if (!(cssW > 0 && cssH > 0) && target) {
    cssW = target.clientWidth || 0;
    cssH = target.clientHeight || 0;
  }
  if (!(cssW > 0 && cssH > 0)) {
    return { ok: false, cssW: 0, cssH: 0, dpr };
  }
  const targetW = Math.max(1, Math.round(cssW * dpr));
  const targetH = Math.max(1, Math.round(cssH * dpr));
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  return { ok: true, cssW, cssH, dpr };
}

// ============================================================================
// P15 — Motion-Compensated Overlay Predictor (`overlayPredict` flag)
// ============================================================================

const OVERLAY_RING_CAP = 64;
const OVERLAY_RING_MASK = OVERLAY_RING_CAP - 1;

/**
 * Pre-allocates a zero-allocation ring-buffer motion predictor for compensating
 * live overlay boxes & scanlines across the capture-to-draw pipeline latency.
 *
 * Sign convention (aligned with `src/motion/seed.js` & `src/worker/flow.js`):
 *  - `+dx`, `+vxPxPerMs`: image content moves right (`+x` in frame pixels).
 *  - `+dy`, `+vyPxPerMs`: image content moves down (`+y` in frame pixels).
 *  - `+omegaYRad` (yaw CCW / turning left around device Y axis) -> image moves right (`+dx = +omegaYRad * focalPx * dt`).
 *  - `+omegaXRad` (pitch up around device X axis) -> image moves down (`+dy = +omegaXRad * focalPx * dt`).
 *  - `+flowVxPxPerSec` / `+flowDxPx`: image content moves right (`+x`).
 *  - `+flowVyPxPerSec` / `+flowDyPx`: image content moves down (`+y`).
 *
 * @param {{ maxShiftPx?: number, maxAgeMs?: number }} [opts]
 */
export function createOverlayMotionPredictor({ maxShiftPx = 240, maxAgeMs = 250 } = {}) {
  return {
    cap: OVERLAY_RING_CAP,
    mask: OVERLAY_RING_MASK,
    head: 0,
    count: 0,
    maxShiftPx: maxShiftPx > 0 ? maxShiftPx : 240,
    maxAgeMs: maxAgeMs > 0 ? maxAgeMs : 250,
    tsMs: new Float64Array(OVERLAY_RING_CAP),
    vxPxPerMs: new Float64Array(OVERLAY_RING_CAP),
    vyPxPerMs: new Float64Array(OVERLAY_RING_CAP),
  };
}

/**
 * Resets a motion predictor's ring buffer without reallocating.
 */
export function resetOverlayMotionPredictor(pred) {
  if (!pred) return;
  pred.head = 0;
  pred.count = 0;
}

/**
 * Pushes a motion sample (gyro angular velocity and/or optical flow velocity/displacement)
 * into the predictor's pre-allocated ring buffer with strictly zero heap allocations.
 *
 * Sign convention:
 *  - `omegaYRad` (rad/s, yaw CCW) drives horizontal image velocity `+omegaYRad * focalPx` (px/s).
 *  - `omegaXRad` (rad/s, pitch up) drives vertical image velocity `+omegaXRad * focalPx` (px/s).
 *  - `flowVxPxPerSec` / `flowVyPxPerSec` (or `flowDxPx / (dtMs * 0.001)`, `flowDyPx / (dtMs * 0.001)`)
 *    drive image velocity directly in px/s.
 *  - When both gyro and flow are present in the same sample, their velocities are averaged;
 *    otherwise whichever source is active is stored.
 */
export function pushOverlayMotionSample(pred, sample) {
  if (!pred || !sample) return false;
  const tsMs = sample.tsMs;
  if (!Number.isFinite(tsMs)) return false;

  const omegaXRad = Number.isFinite(sample.omegaXRad) ? sample.omegaXRad : 0;
  const omegaYRad = Number.isFinite(sample.omegaYRad) ? sample.omegaYRad : 0;
  const focalPx = Number.isFinite(sample.focalPx) && sample.focalPx > 0 ? sample.focalPx : 0;

  const flowVxIn = Number.isFinite(sample.flowVxPxPerSec) ? sample.flowVxPxPerSec : 0;
  const flowVyIn = Number.isFinite(sample.flowVyPxPerSec) ? sample.flowVyPxPerSec : 0;
  const flowDxPx = Number.isFinite(sample.flowDxPx) ? sample.flowDxPx : 0;
  const flowDyPx = Number.isFinite(sample.flowDyPx) ? sample.flowDyPx : 0;
  const dtMs = Number.isFinite(sample.dtMs) && sample.dtMs > 0 ? sample.dtMs : 0;

  const hasGyro = focalPx > 0 && (omegaXRad !== 0 || omegaYRad !== 0);
  const hasFlowVel = flowVxIn !== 0 || flowVyIn !== 0;
  const hasFlowDisp = dtMs > 0 && (flowDxPx !== 0 || flowDyPx !== 0);
  const hasFlow = hasFlowVel || hasFlowDisp;

  let gyroVx = 0;
  let gyroVy = 0;
  if (hasGyro) {
    gyroVx = omegaYRad * focalPx;
    gyroVy = omegaXRad * focalPx;
  }

  let flowVx = 0;
  let flowVy = 0;
  if (hasFlowVel) {
    flowVx = flowVxIn;
    flowVy = flowVyIn;
  } else if (hasFlowDisp) {
    const invDtSec = 1000 / dtMs;
    flowVx = flowDxPx * invDtSec;
    flowVy = flowDyPx * invDtSec;
  }

  let vxPxPerSec = 0;
  let vyPxPerSec = 0;
  if (hasGyro && hasFlow) {
    vxPxPerSec = 0.5 * (gyroVx + flowVx);
    vyPxPerSec = 0.5 * (gyroVy + flowVy);
  } else if (hasGyro) {
    vxPxPerSec = gyroVx;
    vyPxPerSec = gyroVy;
  } else if (hasFlow) {
    vxPxPerSec = flowVx;
    vyPxPerSec = flowVy;
  }

  const idx = pred.head & pred.mask;
  pred.tsMs[idx] = tsMs;
  pred.vxPxPerMs[idx] = vxPxPerSec * 0.001;
  pred.vyPxPerMs[idx] = vyPxPerSec * 0.001;
  pred.head = (idx + 1) & pred.mask;
  if (pred.count < pred.cap) {
    pred.count = (pred.count + 1) | 0;
  }
  return true;
}

/**
 * Integrates stored motion velocity from `captureTsMs` to `drawTsMs` into `outOffset`
 * (mutated in-place, strictly zero allocations when `outOffset` is provided).
 *
 * Returns `{ dx: 0, dy: 0 }` when `drawTsMs - captureTsMs` is `<= 0` or `> maxAgeMs`,
 * or when no valid samples fall within `maxAgeMs` of the integration window.
 * Output components are clamped to `[-maxShiftPx, +maxShiftPx]`.
 */
export function computeOverlayShift(pred, captureTsMs, drawTsMs, outOffset = { dx: 0, dy: 0 }) {
  outOffset.dx = 0;
  outOffset.dy = 0;
  if (!pred || pred.count <= 0) return outOffset;
  if (!Number.isFinite(captureTsMs) || !Number.isFinite(drawTsMs)) return outOffset;

  const totalDtMs = drawTsMs - captureTsMs;
  const maxAgeMs = pred.maxAgeMs;
  if (totalDtMs <= 0 || totalDtMs > maxAgeMs) return outOffset;

  const count = pred.count | 0;
  const mask = pred.mask | 0;
  const head = pred.head | 0;
  const tsArr = pred.tsMs;
  const vxArr = pred.vxPxPerMs;
  const vyArr = pred.vyPxPerMs;

  const oldestIdx = (head - count) & mask;
  const newestIdx = (head - 1) & mask;
  const tOldest = tsArr[oldestIdx];
  const tNewest = tsArr[newestIdx];

  // Reject if all samples are stale relative to the integration window
  if (captureTsMs - tNewest > maxAgeMs || tOldest - drawTsMs > maxAgeMs) {
    return outOffset;
  }

  let dx = 0;
  let dy = 0;

  if (count === 1) {
    dx = vxArr[oldestIdx] * totalDtMs;
    dy = vyArr[oldestIdx] * totalDtMs;
  } else {
    // Lead-in before oldest sample (constant hold)
    if (captureTsMs < tOldest) {
      const leadEnd = drawTsMs < tOldest ? drawTsMs : tOldest;
      const leadDt = leadEnd - captureTsMs;
      if (leadDt > 0) {
        dx += vxArr[oldestIdx] * leadDt;
        dy += vyArr[oldestIdx] * leadDt;
      }
    }

    // Piecewise-linear (trapezoidal) integration across consecutive ring samples
    let prevIdx = oldestIdx;
    for (let i = 1; i < count; i++) {
      const curIdx = (oldestIdx + i) & mask;
      const t0 = tsArr[prevIdx];
      const t1 = tsArr[curIdx];
      if (t1 > t0 && t1 > captureTsMs && t0 < drawTsMs) {
        const a = t0 > captureTsMs ? t0 : captureTsMs;
        const b = t1 < drawTsMs ? t1 : drawTsMs;
        const segDt = b - a;
        if (segDt > 0) {
          const invSpan = 1 / (t1 - t0);
          const alphaA = (a - t0) * invSpan;
          const alphaB = (b - t0) * invSpan;
          const vx0 = vxArr[prevIdx];
          const vy0 = vyArr[prevIdx];
          const dvx = vxArr[curIdx] - vx0;
          const dvy = vyArr[curIdx] - vy0;
          const vxA = vx0 + dvx * alphaA;
          const vxB = vx0 + dvx * alphaB;
          const vyA = vy0 + dvy * alphaA;
          const vyB = vy0 + dvy * alphaB;
          dx += 0.5 * (vxA + vxB) * segDt;
          dy += 0.5 * (vyA + vyB) * segDt;
        }
      }
      prevIdx = curIdx;
    }

    // Tail extrapolation after newest sample (constant hold)
    if (drawTsMs > tNewest) {
      const tailStart = captureTsMs > tNewest ? captureTsMs : tNewest;
      const tailDt = drawTsMs - tailStart;
      if (tailDt > 0) {
        dx += vxArr[newestIdx] * tailDt;
        dy += vyArr[newestIdx] * tailDt;
      }
    }
  }

  const maxShift = pred.maxShiftPx;
  if (dx > maxShift) dx = maxShift;
  else if (dx < -maxShift) dx = -maxShift;
  if (dy > maxShift) dy = maxShift;
  else if (dy < -maxShift) dy = -maxShift;

  outOffset.dx = dx;
  outOffset.dy = dy;
  return outOffset;
}

/**
 * Shifts a `{ x, y, w, h }` box in-place by `(dxPx, dyPx)` with zero allocations.
 */
export function shiftBoxInPlace(box, dxPx, dyPx) {
  if (!box) return box;
  box.x += dxPx;
  box.y += dyPx;
  return box;
}

/**
 * Shifts a quad's corners in-place by `(dxPx, dyPx)` with zero allocations.
 * Supports either a flat numeric array/TypedArray `[x0, y0, x1, y1, ...]` or
 * an array of `{ x, y }` point objects.
 */
export function shiftQuadInPlace(corners, dxPx, dyPx) {
  if (!corners || corners.length === 0) return corners;
  if (typeof corners[0] === 'number') {
    for (let i = 0; i + 1 < corners.length; i += 2) {
      corners[i] += dxPx;
      corners[i + 1] += dyPx;
    }
  } else {
    for (let i = 0; i < corners.length; i++) {
      const pt = corners[i];
      if (pt) {
        pt.x += dxPx;
        pt.y += dyPx;
      }
    }
  }
  return corners;
}
