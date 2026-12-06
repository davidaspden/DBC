/**
 * GR3 — Browser & Node Frame/Sensor Tape Recorder (`.dbct` v1).
 *
 * Uses built-in `CompressionStream('gzip')` (or Node `zlib` / raw fallback) to pack
 * raw Y-plane frames, timestamps, crop offsets, sensor samples, and golden decoded
 * payloads into a compact downloadable `.dbct` binary tape.
 */

import { COMPACT_DEFAULTS, createCompactState, resetCompactState, compactFrame } from './compact.js';

const MAGIC = new Uint8Array([0x44, 0x42, 0x43, 0x54]); // "DBCT"
const FORMAT_VERSION = 1;

/** ZIG-36 floor-tape caps used by the pages (full frames vs `tapeCompact`). */
export const TAPE_CAPS = Object.freeze({
  full: Object.freeze({ maxFrames: 450, maxBytes: 128 * 1024 * 1024, maxDurationMs: 30000 }),
  compact: Object.freeze({ maxFrames: 2700, maxBytes: 192 * 1024 * 1024, maxDurationMs: 120000 }),
});

async function gzipBytes(bytes) {
  if (typeof CompressionStream === 'function') {
    const cs = new CompressionStream('gzip');
    const writer = cs.writable.getWriter();
    writer.write(bytes);
    writer.close();
    const chunks = [];
    const reader = cs.readable.getReader();
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.byteLength;
    }
    return { codec: 'gzip', data: out };
  }
  return { codec: 'raw', data: bytes };
}

/**
 * Creates a bounded in-memory `.dbct` tape recorder.
 *
 * @param {{
 *   maxFrames?: number,
 *   maxBytes?: number,
 *   everyNth?: number,
 *   compress?: boolean,
 *   meta?: object,
 *   compact?: boolean,
 *   compactOpts?: object,
 *   maxDurationMs?: number
 * }} [opts]
 *
 * ZIG-36 (`tapeCompact`): with `compact: true` each kept frame stores a 4x context plane plus
 * full-res RoI crops (see `src/tape/compact.js`) and unchanged frames are skipped. Header
 * `meta.compact = true`; per-frame `meta.compact` describes the layout. `tools/replay.mjs`
 * re-expands compact frames to full size, so replay across flag combos works unchanged.
 */
export function createTapeRecorder(opts = {}) {
  const maxFrames = opts.maxFrames || 180;
  const maxBytes = opts.maxBytes || 64 * 1024 * 1024; // 64 MiB default cap
  const everyNth = Math.max(1, opts.everyNth | 0);
  const compress = opts.compress !== false;
  const compact = opts.compact === true;
  const meta = compact ? { ...(opts.meta || {}), compact: true, compactScale: 4 } : (opts.meta || {});
  const compactOpts = { ...COMPACT_DEFAULTS, ...(opts.compactOpts || {}) };
  const maxDurationMs = Number(opts.maxDurationMs) > 0 ? Number(opts.maxDurationMs) : 0;
  const compactState = compact ? createCompactState() : null;

  const frames = [];
  let seen = 0;
  let storedBytes = 0;
  let rawBytes = 0;   // bytes a full-frame tape would have needed (uncompressed luma of offered frames)
  let skipped = 0;
  let offered = 0;   // frames that passed the caps/everyNth and were considered for storage
  let firstTMs = null;
  let lastTMs = null;
  let capReason = '';
  let active = false;
  const keepReasons = {};

  function start() {
    frames.length = 0;
    seen = 0;
    storedBytes = 0;
    rawBytes = 0;
    skipped = 0;
    offered = 0;
    firstTMs = null;
    lastTMs = null;
    capReason = '';
    for (const k of Object.keys(keepReasons)) delete keepReasons[k];
    if (compactState) resetCompactState(compactState);
    active = true;
  }

  function stop() {
    active = false;
  }

  /**
   * Captures a single Y-plane frame + optional sensor snapshot + golden payloads.
   */
  async function pushFrame({
    frameId = seen,
    tFrameMs = 0,
    fps = null,
    width,
    height,
    cropX = 0,
    cropY = 0,
    luma,
    expectedPayloads = [],
    sensorSample = null,
    repairs = null,
    rois = null,
    extra = null,
  }) {
    if (!active) return false;
    seen++;
    if ((seen - 1) % everyNth !== 0) return false;
    if (frames.length >= maxFrames) { capReason = capReason || 'frames'; return false; }
    if (storedBytes >= maxBytes) { capReason = capReason || 'bytes'; return false; }
    if (maxDurationMs > 0 && firstTMs !== null && tFrameMs - firstTMs >= maxDurationMs) { capReason = capReason || 'duration'; return false; }
    offered++;
    if (firstTMs === null) firstTMs = tFrameMs;
    lastTMs = tFrameMs;
    rawBytes += width * height;

    // Copy synchronously (callers recycle `luma` right after this call returns its promise)
    let rawCopy;
    let compactMeta = null;
    if (compactState) {
      const payloadKey = Array.isArray(expectedPayloads) ? expectedPayloads.slice().sort().join('|') : '';
      const res = compactFrame(compactState, {
        luma, width, height, boxes: Array.isArray(rois) ? rois : [], payloadKey, sensorSample,
      }, compactOpts);
      if (!res) { skipped++; return false; }
      rawCopy = res.bytes;
      compactMeta = res.compact;
      keepReasons[res.reason] = (keepReasons[res.reason] || 0) + 1;
    } else {
      rawCopy = new Uint8Array(luma.buffer, luma.byteOffset, width * height).slice();
    }
    const packed = compress ? await gzipBytes(rawCopy) : { codec: 'raw', data: rawCopy };
    storedBytes += packed.data.byteLength;
    frames.push({
      meta: {
        frameId,
        tFrameMs,
        fps,
        width,
        height,
        cropX,
        cropY,
        codec: packed.codec,
        expectedPayloads: Array.isArray(expectedPayloads) ? expectedPayloads.slice() : [],
        sensorSample,
        // R3 (`checksumRepair`): repaired live reads of this frame `{ payload, repaired, pos0, pos1 }`; omitted when none
        ...(Array.isArray(repairs) && repairs.length > 0 ? { repairs: repairs.slice() } : null),
        // ZIG-36 (`tapeCompact`): context + crop layout of this frame's payload
        ...(compactMeta ? { compact: compactMeta } : null),
        // ZIG-36: optional replay context (flags mask, D / module estimates, live decode summary)
        ...(extra && typeof extra === 'object' ? { live: extra } : null),
      },
      data: packed.data,
    });
    return true;
  }

  /**
   * Packs all recorded frames into a single `.dbct` v1 `Uint8Array`.
   */
  function exportBytes() {
    const encoder = new TextEncoder();
    const headerObj = {
      version: FORMAT_VERSION,
      createdUtc: new Date().toISOString(),
      frameCount: frames.length,
      codec: frames.length > 0 ? frames[0].meta.codec : (compress ? 'gzip' : 'raw'),
      meta: compact
        ? { ...meta, offeredFrames: offered, skippedFrames: skipped, keepReasons: { ...keepReasons }, capReason: capReason || null }
        : meta,
    };
    const headerBytes = encoder.encode(JSON.stringify(headerObj));

    const encodedMetas = frames.map((f) => encoder.encode(JSON.stringify(f.meta)));
    let totalSize = 12 + headerBytes.byteLength;
    for (let i = 0; i < frames.length; i++) {
      totalSize += 8 + encodedMetas[i].byteLength + frames[i].data.byteLength;
    }

    const out = new Uint8Array(totalSize);
    const dv = new DataView(out.buffer);
    out.set(MAGIC, 0);
    dv.setUint32(4, FORMAT_VERSION, true);
    dv.setUint32(8, headerBytes.byteLength, true);
    out.set(headerBytes, 12);

    let off = 12 + headerBytes.byteLength;
    for (let i = 0; i < frames.length; i++) {
      const mBytes = encodedMetas[i];
      const dBytes = frames[i].data;
      dv.setUint32(off, mBytes.byteLength, true);
      dv.setUint32(off + 4, dBytes.byteLength, true);
      off += 8;
      out.set(mBytes, off);
      off += mBytes.byteLength;
      out.set(dBytes, off);
      off += dBytes.byteLength;
    }
    return out;
  }

  function triggerDownload(filename = `dbc-tape-${Date.now()}.dbct`) {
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

  return {
    start,
    stop,
    pushFrame,
    exportBytes,
    triggerDownload,
    getStats: () => ({
      active,
      frameCount: frames.length,
      storedBytes,
      maxFrames,
      maxBytes,
      // ZIG-36 additions
      compact,
      offeredFrames: offered,
      skippedFrames: skipped,
      rawBytes,
      durationMs: firstTMs === null ? 0 : Math.max(0, lastTMs - firstTMs),
      maxDurationMs,
      capReason,
      capReached: capReason !== '',
    }),
  };
}
