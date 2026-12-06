#!/usr/bin/env node
/**
 * GR3 — Node.js `.dbct` Frame & Sensor Tape Replay Runner (`tools/replay.mjs`).
 *
 * Loads a `.dbct` v1 tape, decompresses every Y-plane frame, feeds it through the real
 * DBC worker pipeline (`processFrameMulti`), diffs decoded payloads against golden
 * recorded payloads, and exits non-zero if any golden payload regresses.
 *
 * Usage:
 *   node tools/replay.mjs path/to/tape.dbct [--flags=vertFallback,cribMatch] [--vertical] [--per-frame] [--json out.json]
 *   (flag-set scoring over tapes/*.dbct with the superset rule: tools/gate/tape-score.mjs)
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import {
  createPipelineState,
  createPipelineResult,
  processFrameMulti,
  extractMultiDetections,
} from '../src/worker/scanner.worker.js';
import { resolveFlags, flagsToWorkerMask } from '../src/flags.js';
import { FLAG_FLOW_ON } from '../src/worker/flagbits.js';
import { rotRateToArrayRates, resolveTapeGyroMap } from '../src/util/rotation-rate-map.js';

/**
 * Parses a `.dbct` v1 Uint8Array into `{ header, frames }`.
 */
export function parseTapeBytes(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (u8.byteLength < 12) throw new Error('Tape too short');
  const magic = String.fromCharCode(u8[0], u8[1], u8[2], u8[3]);
  if (magic !== 'DBCT') throw new Error(`Invalid tape magic: ${magic}`);

  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const version = dv.getUint32(4, true);
  if (version !== 1) throw new Error(`Unsupported tape version: ${version}`);
  const headerLen = dv.getUint32(8, true);
  const decoder = new TextDecoder();
  const header = JSON.parse(decoder.decode(u8.subarray(12, 12 + headerLen)));

  const frames = [];
  let off = 12 + headerLen;
  while (off + 8 <= u8.byteLength) {
    const metaLen = dv.getUint32(off, true);
    const dataLen = dv.getUint32(off + 4, true);
    off += 8;
    const meta = JSON.parse(decoder.decode(u8.subarray(off, off + metaLen)));
    off += metaLen;
    const rawData = u8.subarray(off, off + dataLen);
    off += dataLen;
    const codec = meta.codec || header.codec || 'raw';
    const luma = codec === 'gzip' ? new Uint8Array(gunzipSync(rawData)) : new Uint8Array(rawData);
    frames.push({ meta, luma });
  }
  return { header, frames };
}

function extractGyroRate(s, mapId) {
  if (!s || typeof s !== 'object') return null;
  const mapped = s.rotRate ? rotRateToArrayRates(s.rotRate, mapId) : null;
  const wPan = Number.isFinite(s.wPanDps)
    ? s.wPanDps
    : (mapped && Number.isFinite(mapped.wPanDps) ? mapped.wPanDps : null);
  const wPitch = Number.isFinite(s.wPitchDps)
    ? s.wPitchDps
    : (mapped && Number.isFinite(mapped.wPitchDps) ? mapped.wPitchDps : null);
  const wRoll = Number.isFinite(s.wRollDps)
    ? s.wRollDps
    : (mapped && Number.isFinite(mapped.wRollDps) ? mapped.wRollDps : null);
  if (wPan === null && wPitch === null && wRoll === null) return null;
  return { wPanDps: wPan, wPitchDps: wPitch, wRollDps: wRoll };
}

/**
 * Replays parsed tape frames through `processFrameMulti` and returns accuracy & timing summary.
 */
export function replayTape(parsed, workerFlagsMask = 0, opts = {}) {
  // T2: `opts.vertical` (true/false) sets the scanline stage's vertical mode like the live worker does
  // (undefined keeps the old behaviour: leave it untouched). Extra result fields are additive.
  const vertical = opts.vertical;
  const perFrame = Boolean(opts.perFrame);
  const flowEnabled = ((workerFlagsMask | 0) & FLAG_FLOW_ON) !== 0;
  const firstSeen = {};
  const payloadFrameCounts = {};
  const perFrameRows = perFrame ? [] : null;
  const t0Ms = parsed.frames.length ? Number(parsed.frames[0].meta.tFrameMs) || 0 : 0;
  const gyroMap = resolveTapeGyroMap({
    header: parsed.header,
    samples: parsed.frames.map((f) => ({ tMs: f.meta.tFrameMs, sensor: f.meta.sensorSample })),
  });
  const gyroMapId = gyroMap.mapId;
  let state = null;
  const result = createPipelineResult();
  const times = [];
  let totalReads = 0;
  let goldenTotal = 0;
  let goldenMatched = 0;
  let extraDecoded = 0;
  let missingPayloads = [];
  // R3 (`checksumRepair`): decoder counters summed over frames + final reads repaired vs plain + per-payload repair tag
  const repair = { attempted: 0, accepted: 0, ambiguous: 0, rejected: 0, skipped: 0, readsRepaired: 0, readsPlain: 0, readsList: 0, repairedPayloads: {} };

  for (const frame of parsed.frames) {
    const w = frame.meta.width | 0;
    const h = frame.meta.height | 0;
    if (!state || state.width !== w || state.height !== h) {
      state = createPipelineState(w, h);
    }
    state.flags = workerFlagsMask | 0;
    if (vertical !== undefined) state.scanline.mode = vertical ? 1 : 0;
    const c128 = state.consensus.c128;
    const rb = [c128.repairAttempted, c128.repairAccepted, c128.repairAmbiguous, c128.repairRejected, c128.repairSkipped];
    const t0 = performance.now();
    processFrameMulti(frame.luma, w, h, state, result, true);
    times.push(performance.now() - t0);
    repair.attempted += c128.repairAttempted - rb[0];
    repair.accepted += c128.repairAccepted - rb[1];
    repair.ambiguous += c128.repairAmbiguous - rb[2];
    repair.rejected += c128.repairRejected - rb[3];
    repair.skipped += c128.repairSkipped - rb[4];

    const dets = extractMultiDetections(state);
    totalReads += dets.length;
    const frameRepairs = [];
    for (const d of dets) {
      if (d.repaired === 0) { repair.readsPlain++; continue; }
      repair.readsRepaired++;
      if (d.repaired === 2) repair.readsList++;
      frameRepairs.push({ payload: d.payload, repaired: d.repaired, pos: [d.repairPos0, d.repairPos1].filter((x) => x >= 0) });
      const rp = repair.repairedPayloads[d.payload] || (repair.repairedPayloads[d.payload] = { repaired: d.repaired, pos: [d.repairPos0, d.repairPos1].filter((x) => x >= 0), frames: 0 });
      rp.frames++;
    }
    const gotSet = new Set(dets.map((d) => d.payload));
    const exp = Array.isArray(frame.meta.expectedPayloads) ? frame.meta.expectedPayloads : [];
    for (const p of gotSet) {
      payloadFrameCounts[p] = (payloadFrameCounts[p] || 0) + 1;
      if (firstSeen[p] === undefined) {
        const tMs = Number(frame.meta.tFrameMs);
        firstSeen[p] = {
          frameIndex: times.length - 1,
          frameId: frame.meta.frameId,
          tSec: Number.isFinite(tMs) ? Math.round(((tMs - t0Ms) / 1000) * 1e4) / 1e4 : null,
        };
      }
    }

    if (perFrameRows) {
      const row = {
        frameId: frame.meta.frameId,
        tFrameMs: frame.meta.tFrameMs,
        reads: dets.length,
        payloads: [...gotSet],
        repairs: frameRepairs,
        gyro: extractGyroRate(frame.meta.sensorSample, gyroMapId),
      };
      if (flowEnabled) {
        row.flowDx = state.flow.dxFullPx;
        row.flowDy = state.flow.dyFullPx;
        row.flowConf = state.flow.conf;
        row.flowTiles = state.flow.tilesAccepted;
      }
      perFrameRows.push(row);
    }

    for (const p of exp) {
      goldenTotal++;
      if (gotSet.has(p)) goldenMatched++;
      else missingPayloads.push({ frameId: frame.meta.frameId, payload: p });
    }
    for (const p of gotSet) {
      if (!exp.includes(p)) extraDecoded++;
    }
  }

  times.sort((a, b) => a - b);
  const p50 = times.length ? times[times.length >> 1] : 0;
  const p95 = times.length ? times[Math.min(times.length - 1, Math.floor(times.length * 0.95))] : 0;
  const pass = missingPayloads.length === 0;
  const meanReadsPerFrame = parsed.frames.length
    ? Math.round((totalReads / parsed.frames.length) * 1000) / 1000
    : 0;

  const out = {
    frameCount: parsed.frames.length,
    goldenTotal,
    goldenMatched,
    extraDecoded,
    missingPayloads,
    p50Ms: Math.round(p50 * 100) / 100,
    p95Ms: Math.round(p95 * 100) / 100,
    pass,
    // T2 additions
    maxMs: Math.round((times.length ? times[times.length - 1] : 0) * 100) / 100,
    decodedPayloads: Object.keys(payloadFrameCounts).sort(),
    payloadFrameCounts,
    firstSeen,
    // AT7 additions
    meanReadsPerFrame,
    // R3 additions: decoder repair counters, repaired vs plain final reads, repaired payload tags
    repair,
  };
  if (perFrameRows) out.perFrame = perFrameRows;
  return out;
}

/** R3 (`checksumRepair`): one-line repair summary (counters + repaired vs plain final reads). */
export function formatRepairLine(r) {
  return `checksumRepair: attempted=${r.attempted} accepted=${r.accepted} ambiguous=${r.ambiguous} rejected=${r.rejected} skipped=${r.skipped} | reads repaired=${r.readsRepaired} (list ${r.readsList}) plain=${r.readsPlain}`;
}

/**
 * Formats per-frame read, optical flow, and gyro telemetry as an aligned text table.
 */
export function formatPerFrameTable(rep) {
  const rows = rep.perFrame || [];
  const hasFlow = rows.some((r) => r.flowDx !== undefined);
  const lines = [];
  lines.push(
    hasFlow
      ? 'frameId  tFrameMs   reads  flowDx   flowDy   flowConf  flowTiles  gyro(pan/pitch/roll)      payloads'
      : 'frameId  tFrameMs   reads  gyro(pan/pitch/roll)      payloads'
  );
  for (const r of rows) {
    const fid = String(r.frameId ?? '-').padStart(7);
    const tms = Number.isFinite(r.tFrameMs) ? r.tFrameMs.toFixed(1).padStart(9) : '-'.padStart(9);
    const reads = String(r.reads).padStart(5);
    const g = r.gyro
      ? `${r.gyro.wPanDps ?? '-'}/${r.gyro.wPitchDps ?? '-'}/${r.gyro.wRollDps ?? '-'}`
      : '-';
    const rmap = new Map((r.repairs || []).map((x) => [x.payload, x.repaired]));
    const payloads = r.payloads.length ? r.payloads.map((p) => (rmap.has(p) ? `${p}[R${rmap.get(p)}]` : p)).join(',') : '-';
    if (hasFlow) {
      const fdx = Number.isFinite(r.flowDx) ? r.flowDx.toFixed(2).padStart(7) : '-'.padStart(7);
      const fdy = Number.isFinite(r.flowDy) ? r.flowDy.toFixed(2).padStart(7) : '-'.padStart(7);
      const fcf = Number.isFinite(r.flowConf) ? r.flowConf.toFixed(3).padStart(8) : '-'.padStart(8);
      const ftl = Number.isFinite(r.flowTiles) ? String(r.flowTiles).padStart(9) : '-'.padStart(9);
      lines.push(`${fid}  ${tms}  ${reads}  ${fdx}  ${fdy}  ${fcf}  ${ftl}  ${g.padEnd(24)}  ${payloads}`);
    } else {
      lines.push(`${fid}  ${tms}  ${reads}  ${g.padEnd(24)}  ${payloads}`);
    }
  }
  lines.push(`meanReadsPerFrame=${rep.meanReadsPerFrame}`);
  if (rep.repair) lines.push(formatRepairLine(rep.repair));
  return lines.join('\n');
}

/**
 * T2: the capture conditions a tape carries, `null` where the tape does not say (PP2 writes
 * fps/exposure/ISO into the tape; older tapes have none). Looks at the header meta, then the frame metas
 * (`camera` block from the AR recorder, `fps`), then derives fps from the frame timestamps.
 */
export function describeTapeCamera(parsed) {
  const hm = (parsed.header && parsed.header.meta) || {};
  const cam = hm.camera || (parsed.frames.length && parsed.frames[0].meta.camera) || {};
  const pick = (...vals) => {
    for (const v of vals) if (v !== undefined && v !== null && Number.isFinite(Number(v))) return Number(v);
    return null;
  };
  let derivedFps = null;
  const fr = parsed.frames;
  if (fr.length >= 2) {
    const dt = (Number(fr[fr.length - 1].meta.tFrameMs) - Number(fr[0].meta.tFrameMs)) / (fr.length - 1);
    if (Number.isFinite(dt) && dt > 0) derivedFps = Math.round((1000 / dt) * 100) / 100;
  }
  return {
    fps: pick(cam.fps, hm.fps, fr.length ? fr[0].meta.fps : null),
    derivedFps,
    exposureMs: pick(cam.exposureMs, hm.exposureMs),
    // MediaTrackSettings.exposureTime is browser-defined units (Chrome: 100 us), so it is passed through raw
    exposureTimeRaw: pick(cam.exposureTime),
    iso: pick(cam.iso, hm.iso),
    width: fr.length ? fr[0].meta.width | 0 : null,
    height: fr.length ? fr[0].meta.height | 0 : null,
  };
}

// CLI entrypoint
if (typeof process !== 'undefined' && process.argv[1] && process.argv[1].endsWith('replay.mjs')) {
  const args = process.argv.slice(2);
  let tapePath = null;
  let flagsStr = null;
  let vertical = false;
  let perFrame = false;
  let jsonPath = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--flags=')) {
      flagsStr = a.slice('--flags='.length);
    } else if (a === '--flags' && i + 1 < args.length) {
      flagsStr = args[++i];
    } else if (a === '--vertical') {
      vertical = true;
    } else if (a === '--per-frame') {
      perFrame = true;
    } else if (a.startsWith('--json=')) {
      jsonPath = a.slice('--json='.length);
    } else if (a === '--json' && i + 1 < args.length) {
      jsonPath = args[++i];
    } else if (!a.startsWith('--') && !tapePath) {
      tapePath = a;
    }
  }
  if (!tapePath) {
    console.error('Usage: node tools/replay.mjs <file.dbct> [--flags=a,b] [--vertical] [--per-frame] [--json out.json]');
    process.exit(1);
  }
  const mask = flagsStr
    ? flagsToWorkerMask(resolveFlags({ search: `?flags=${flagsStr}` }))
    : 0;
  const bytes = readFileSync(tapePath);
  const parsed = parseTapeBytes(bytes);
  const opts = {};
  if (vertical) opts.vertical = true;
  if (perFrame) opts.perFrame = true;
  const rep = replayTape(parsed, mask, opts);
  console.log(
    `Replay ${tapePath}: frames=${rep.frameCount} golden=${rep.goldenMatched}/${rep.goldenTotal} ` +
    `extra=${rep.extraDecoded} p50=${rep.p50Ms}ms p95=${rep.p95Ms}ms -> ${rep.pass ? 'PASS' : 'FAIL'}`
  );
  console.log(formatRepairLine(rep.repair));
  for (const [p, r] of Object.entries(rep.repair.repairedPayloads)) {
    console.log(`  repaired ${p}: R${r.repaired} symbol(s) ${r.pos.join(',') || '-'} in ${r.frames} frame(s)`);
  }
  if (perFrame) {
    console.log(formatPerFrameTable(rep));
  }
  if (jsonPath) {
    writeFileSync(jsonPath, JSON.stringify(rep, null, 2));
  }
  process.exit(rep.pass ? 0 : 1);
}
