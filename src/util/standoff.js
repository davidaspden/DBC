/**
 * Standoff estimate for pages without a pan mapper (index.html): perpendicular wall distance from the
 * decoded Code 128 start->stop span with the on-axis pinhole model `D = f * L / lenPx`.
 * (array.html uses `pan-mapper.js` auto-D, which also corrects for off-axis tilt.)
 * Used to fill `distanceIn` into floor-tape sidecars. Event/stop-time work only; nothing per frame
 * except `push` (one typed-array write).
 */

/** Decoded start->stop span / printed label length (same constant as pan-mapper.js `CODE_SPAN_FRAC`). */
export const SPAN_FRAC = 156 / 176;
export const DEFAULT_LABEL_LEN_IN = 3.5;
export const DEFAULT_HFOV_DEG = 70.7;

/** Focal length in px for the long frame axis (same model as `computeFocalLengthPx`). */
export function focalPx(frameW, frameH, hfovDeg = DEFAULT_HFOV_DEG) {
  const longPx = frameW > frameH ? frameW : frameH;
  return (longPx * 0.5) / Math.tan((hfovDeg * 0.5) * Math.PI / 180);
}

/** Distance in inches from one decoded span, or 0 when unusable. */
export function distanceFromSpanIn(lenPx, frameW, frameH, labelLenIn = DEFAULT_LABEL_LEN_IN, hfovDeg = DEFAULT_HFOV_DEG) {
  if (!(lenPx > 20) || !(frameW > 0) || !(frameH > 0)) return 0;
  const d = (focalPx(frameW, frameH, hfovDeg) * labelLenIn * SPAN_FRAC) / lenPx;
  return d >= 4 && d <= 200 ? d : 0;
}

/** Tiny pre-allocated ring of distance samples with a median read-out (allocates only when read). */
export function createSpanDistance(cap = 24) {
  const ring = new Float64Array(cap);
  let head = 0;
  let n = 0;
  return {
    push(d) { if (d > 0) { ring[head] = d; head = (head + 1) % cap; if (n < cap) n++; } },
    count: () => n,
    reset() { head = 0; n = 0; },
    /** median of the stored samples, 0 when empty */
    median() {
      if (n === 0) return 0;
      const a = Array.from(ring.subarray(0, n)).sort((x, y) => x - y);
      return n & 1 ? a[n >> 1] : 0.5 * (a[(n >> 1) - 1] + a[n >> 1]);
    },
  };
}
