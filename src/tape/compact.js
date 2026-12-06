/**
 * ZIG-36 (`tapeCompact`) — space-efficient floor tape frames for `.dbct` v1.
 *
 * Instead of a whole Y-plane per frame, a compact frame stores:
 *   1. a low-res context plane: the same 4x4 integer box downscale Stage 1 (`src/worker/roi.js`)
 *      computes, so a nearest-neighbour re-expand gives Stage 1 the exact grid it saw live, and
 *   2. full-res crops around candidate label RoIs (worker clusters + decoded detections),
 *      padded, aligned to the 4 px context grid and merged when they overlap.
 * Frames are kept only on meaningful change (context motion, new RoIs, decode change, gyro
 * motion) plus a heartbeat, so a still phone does not fill the tape with duplicates.
 *
 * Main-thread recording only (never runs in the worker decode path). The context and
 * previous-context planes are allocated once per frame size; the packed payload of a KEPT
 * frame is necessarily a fresh allocation because the tape stores it.
 */

export const COMPACT_VERSION = 1;
export const COMPACT_SCALE = 4;

/** Defaults; every value is overridable through `createTapeRecorder({ compactOpts })`. */
export const COMPACT_DEFAULTS = Object.freeze({
  changeMad: 3,         // mean |Δ| of the context plane (luma levels) that counts as "moved"
  heartbeatFrames: 10,  // keep at least every Nth offered frame even when nothing changed
  gyroKeepDps: 15,      // keep every frame while |pan| or |pitch| rate exceeds this
  roiMovePx: 24,        // a RoI centre moving this far (full-res px) counts as a new RoI
  padFrac: 0.12,        // crop padding as a fraction of max(w, h) of the RoI box
  padMinPx: 12,
  maxCrops: 24,
  cropBudgetFrac: 0.3,  // stop adding cluster crops once they cover this fraction of the frame
  fullFrameFrac: 0.85,  // crops covering more than this fraction of the frame -> store the whole frame
});

/** Per-recorder compact state (context planes allocated once per frame size). */
export function createCompactState() {
  return {
    ctx: { w: 0, h: 0, cw: 0, ch: 0, cur: null, prev: null, hasPrev: false },
    offered: 0, lastKeptOffered: 0, lastSig: null, lastBoxes: null, lastPayloadKey: '',
  };
}

function ensureCtx(state, w, h) {
  const ctx = state.ctx;
  const cw = (w + COMPACT_SCALE - 1) >> 2;
  const ch = (h + COMPACT_SCALE - 1) >> 2;
  if (ctx.w !== w || ctx.h !== h) {
    ctx.w = w; ctx.h = h; ctx.cw = cw; ctx.ch = ch;
    ctx.cur = new Uint8Array(cw * ch);
    ctx.prev = new Uint8Array(cw * ch);
    ctx.hasPrev = false;
  }
  return ctx;
}

/** Forget the previous kept frame (call on recorder start). */
export function resetCompactState(state) {
  state.ctx.hasPrev = false;
  state.offered = 0;
  state.lastKeptOffered = 0;
  state.lastSig = null;
  state.lastBoxes = null;
  state.lastPayloadKey = '';
}

/**
 * 4x4 integer box downscale with the same rounding as `roi.js` Pass 1a (`(sum + 8) >> 4`).
 * Edge blocks of a size that is not a multiple of 4 average only the in-frame pixels.
 */
export function downscaleBox4(src, w, h, dst, cw, ch) {
  const fullW = w >> 2;
  const fullH = h >> 2;
  for (let cy = 0; cy < ch; cy++) {
    const y0 = cy << 2;
    const ny = cy < fullH ? 4 : h - y0;
    for (let cx = 0; cx < cw; cx++) {
      const x0 = cx << 2;
      const nx = cx < fullW ? 4 : w - x0;
      let sum = 0;
      for (let dy = 0; dy < ny; dy++) {
        const row = (y0 + dy) * w + x0;
        for (let dx = 0; dx < nx; dx++) sum += src[row + dx];
      }
      const n = nx * ny;
      dst[cy * cw + cx] = n === 16 ? (sum + 8) >> 4 : ((sum + (n >> 1)) / n) | 0;
    }
  }
}

function meanAbsDiff(a, b, n) {
  let s = 0;
  for (let i = 0; i < n; i += 2) {
    const d = a[i] - b[i];
    s += d < 0 ? -d : d;
  }
  return s / Math.max(1, (n + 1) >> 1);
}

function align4Down(v) { return v & ~3; }
function align4Up(v) { return (v + 3) & ~3; }

/**
 * Turns RoI boxes `[x, y, w, h]` (priority order: decoded / primary first, then Stage 1
 * clusters best-rank first) into padded, 4-aligned, merged crop rectangles, adding boxes
 * until the crop area would exceed `cropBudgetFrac` of the frame. The first `mustKeep`
 * boxes are always included. Returns `[[x, y, w, h], ...]` clamped to the frame.
 */
export function planCrops(boxes, w, h, opts = COMPACT_DEFAULTS, mustKeep = 0) {
  const budget = (opts.cropBudgetFrac > 0 ? opts.cropBudgetFrac : 1) * w * h;
  let rects = [];
  const areaOf = (list) => {
    let a = 0;
    for (const r of list) a += (r[2] - r[0]) * (r[3] - r[1]);
    return a;
  };
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i];
    if (!b) continue;
    const bw = Math.max(1, b[2] | 0);
    const bh = Math.max(1, b[3] | 0);
    const pad = Math.max(opts.padMinPx, Math.round(Math.max(bw, bh) * opts.padFrac));
    const x0 = align4Down(Math.max(0, (b[0] | 0) - pad));
    const y0 = align4Down(Math.max(0, (b[1] | 0) - pad));
    const x1 = Math.min(w, align4Up((b[0] | 0) + bw + pad));
    const y1 = Math.min(h, align4Up((b[1] | 0) + bh + pad));
    if (x1 - x0 < 4 || y1 - y0 < 4) continue;
    const next = mergeRect(rects, [x0, y0, x1, y1]);
    if (i >= mustKeep && (areaOf(next) > budget || next.length > opts.maxCrops)) continue;
    rects = next;
  }
  return rects.map((r) => [r[0], r[1], r[2] - r[0], r[3] - r[1]]);
}

/** Adds `r` to a list of disjoint rectangles, merging any it overlaps/touches (returns a new list). */
function mergeRect(rects, r) {
  const out = rects.map((a) => a.slice());
  let cur = r.slice();
  let merged = true;
  while (merged) {
    merged = false;
    for (let j = 0; j < out.length; j++) {
      const a = out[j];
      if (a[0] <= cur[2] && cur[0] <= a[2] && a[1] <= cur[3] && cur[1] <= a[3]) {
        cur = [Math.min(a[0], cur[0]), Math.min(a[1], cur[1]), Math.max(a[2], cur[2]), Math.max(a[3], cur[3])];
        out.splice(j, 1);
        merged = true;
        break;
      }
    }
  }
  out.push(cur);
  return out;
}

function boxesSignature(boxes) {
  const out = [];
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i];
    out.push([(b[0] | 0) + (b[2] | 0) / 2, (b[1] | 0) + (b[3] | 0) / 2]);
  }
  return out;
}

function roisChanged(sigA, sigB, movePx) {
  if (!sigA || !sigB) return true;
  if (sigA.length !== sigB.length) return true;
  for (let i = 0; i < sigA.length; i++) {
    let best = Infinity;
    for (let j = 0; j < sigB.length; j++) {
      const dx = sigA[i][0] - sigB[j][0];
      const dy = sigA[i][1] - sigB[j][1];
      const d = dx * dx + dy * dy;
      if (d < best) best = d;
    }
    if (best > movePx * movePx) return true;
  }
  return false;
}

/**
 * Collects RoI boxes `[x, y, w, h]` from a worker result-like object in priority order:
 * decoded `detections[*].roiX..roiH`, the primary `roiX..roiH`, explicit `boxes`, then
 * `tapeRois` (Int32Array of Stage 1 cluster x,y,w,h quads, ZIG-36, best rank first).
 * The returned array carries `mustKeep` = number of decoded/primary/explicit boxes.
 */
export function collectRoiBoxes(src) {
  const boxes = [];
  boxes.mustKeep = 0;
  if (!src) return boxes;
  if (Array.isArray(src.detections)) {
    for (const d of src.detections) {
      if (d && d.roiW > 0 && d.roiH > 0) boxes.push([d.roiX, d.roiY, d.roiW, d.roiH]);
    }
  }
  if (src.roiW > 0 && src.roiH > 0) boxes.push([src.roiX, src.roiY, src.roiW, src.roiH]);
  if (Array.isArray(src.boxes)) {
    for (const b of src.boxes) if (b && b[2] > 0 && b[3] > 0) boxes.push([b[0], b[1], b[2], b[3]]);
  }
  boxes.mustKeep = boxes.length;
  const tr = src.tapeRois;
  if (tr && tr.length >= 4) {
    for (let i = 0; i + 3 < tr.length; i += 4) {
      if (tr[i + 2] > 0 && tr[i + 3] > 0) boxes.push([tr[i], tr[i + 1], tr[i + 2], tr[i + 3]]);
    }
  }
  return boxes;
}

/**
 * Stateful keep/skip + pack step. Copies everything it needs out of `luma` synchronously.
 *
 * @returns {null | { bytes: Uint8Array, compact: object, reason: string }}
 *   `null` when the frame is skipped as unchanged.
 */
export function compactFrame(state, { luma, width, height, boxes, payloadKey, sensorSample }, opts = COMPACT_DEFAULTS) {
  const c = ensureCtx(state, width, height);
  downscaleBox4(luma, width, height, c.cur, c.cw, c.ch);
  const n = c.cw * c.ch;

  state.offered = (state.offered | 0) + 1;
  const sig = boxesSignature(boxes);
  let reason = '';
  if (!c.hasPrev) reason = 'first';
  else if (payloadKey !== state.lastPayloadKey) reason = 'decode';
  else if (roisChanged(sig, state.lastSig, opts.roiMovePx)) reason = 'roi';
  else {
    const g = sensorSample || null;
    const wp = g && Number.isFinite(g.wPanDps) ? Math.abs(g.wPanDps) : 0;
    const wt = g && Number.isFinite(g.wPitchDps) ? Math.abs(g.wPitchDps) : 0;
    if (wp > opts.gyroKeepDps || wt > opts.gyroKeepDps) reason = 'gyro';
    else if (meanAbsDiff(c.cur, c.prev, n) >= opts.changeMad) reason = 'motion';
    else if (state.offered - (state.lastKeptOffered | 0) >= opts.heartbeatFrames) reason = 'heartbeat';
  }
  if (!reason) return null;

  // Temporal hysteresis: when the live worker found no RoI this frame, reuse the last kept
  // frame's boxes so a label it dropped for one frame is still there for replay with other flags.
  const reuse = boxes.length === 0 && state.lastBoxes;
  const allBoxes = reuse ? state.lastBoxes : boxes;
  const mustKeep = reuse ? (state.lastMustKeep | 0) : (boxes.mustKeep | 0);
  const crops = planCrops(allBoxes, width, height, opts, mustKeep);
  let cropArea = 0;
  for (const r of crops) cropArea += r[2] * r[3];

  let bytes;
  let compact;
  if (cropArea > opts.fullFrameFrac * width * height) {
    bytes = new Uint8Array(luma.buffer, luma.byteOffset, width * height).slice();
    compact = { v: COMPACT_VERSION, full: 1, reason };
  } else {
    bytes = new Uint8Array(n + cropArea);
    bytes.set(c.cur.subarray(0, n), 0);
    let off = n;
    for (const r of crops) {
      const [x, y, cw, ch] = r;
      for (let yy = 0; yy < ch; yy++) {
        const s = (y + yy) * width + x;
        bytes.set(luma.subarray(s, s + cw), off);
        off += cw;
      }
    }
    compact = { v: COMPACT_VERSION, full: 0, scale: COMPACT_SCALE, ctxW: c.cw, ctxH: c.ch, crops, reason };
  }

  // Swap context planes (no allocation)
  const t = c.prev; c.prev = c.cur; c.cur = t;
  c.hasPrev = true;
  state.lastSig = sig;
  if (boxes.length) {
    state.lastBoxes = boxes;
    state.lastMustKeep = boxes.mustKeep | 0;
  }
  state.lastPayloadKey = payloadKey;
  state.lastKeptOffered = state.offered;
  return { bytes, compact, reason };
}

/**
 * Rebuilds a full `width x height` luma plane from a compact frame payload:
 * nearest-neighbour expand of the 4x context (exactly reproduces Stage 1's 4x grid),
 * then full-res crops pasted on top.
 */
export function expandCompactFrame(meta, bytes, out = null) {
  const w = meta.width | 0;
  const h = meta.height | 0;
  const c = meta.compact;
  const dst = out && out.length >= w * h ? out : new Uint8Array(w * h);
  if (!c || c.full) {
    dst.set(bytes.subarray(0, w * h));
    return dst;
  }
  const s = c.scale | 0 || COMPACT_SCALE;
  const cw = c.ctxW | 0;
  for (let y = 0; y < h; y++) {
    const crow = ((y / s) | 0) * cw;
    const row = y * w;
    for (let x = 0; x < w; x++) dst[row + x] = bytes[crow + ((x / s) | 0)];
  }
  let off = cw * (c.ctxH | 0);
  for (const r of c.crops || []) {
    const [x, y, rw, rh] = r;
    for (let yy = 0; yy < rh; yy++) {
      dst.set(bytes.subarray(off, off + rw), (y + yy) * w + x);
      off += rw;
    }
  }
  return dst;
}
