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
 *   node tools/replay.mjs tape.dbct --worker-flags=live --worker-flags=0 --flags=checksumRepair   (ZIG-36: several combos, one run)
 *   Compact (`tapeCompact`) tapes are re-expanded to full-size frames transparently.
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
import { FLAG_FLOW_ON, FLAG_GAP_REPAIR, FLAG_TWO_BANKS } from '../src/worker/flagbits.js';
import { rotRateToArrayRates, resolveTapeGyroMap } from '../src/util/rotation-rate-map.js';
import { expandCompactFrame } from '../src/tape/compact.js';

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
    const payload = codec === 'gzip' ? new Uint8Array(gunzipSync(rawData)) : new Uint8Array(rawData);
    // ZIG-36 (`tapeCompact`): re-expand 4x context + full-res crops to a full-size plane
    const luma = meta.compact ? expandCompactFrame(meta, payload) : payload;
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
  const gapRep = { attempted: 0, accepted: 0, ambiguous: 0, rejected: 0, skipped: 0, cands: 0, readsGap: 0 };
  // TB (`twoBanks`): stitch counters + final reads tagged TB
  const tbRep = { harvested: 0, preBanks: 0, sufBanks: 0, attempted: 0, accepted: 0, ambiguous: 0, rejected: 0, skipped: 0, conflicts: 0, pairs: 0, deferred: 0, deferDropped: 0, discarded: 0, prechecked: 0, noAnchor: 0, scanCapped: 0, readsTb: 0 };
  const TB_KEYS = ['tbHarvested', 'tbPreBanked', 'tbSufBanked', 'tbAttempted', 'tbAccepted', 'tbAmbiguous', 'tbRejected', 'tbSkipped', 'tbConflicts', 'tbPairsTried', 'tbDeferred', 'tbDeferDropped', 'tbDiscarded', 'tbPrechecked', 'tbNoAnchor', 'tbScanCapped'];
  const TB_OUT = ['harvested', 'preBanks', 'sufBanks', 'attempted', 'accepted', 'ambiguous', 'rejected', 'skipped', 'conflicts', 'pairs', 'deferred', 'deferDropped', 'discarded', 'prechecked', 'noAnchor', 'scanCapped'];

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
    const tbBefore = TB_KEYS.map((k) => c128[k]);
    const gb = [c128.gapAttempted, c128.gapAccepted, c128.gapAmbiguous, c128.gapRejected, c128.gapSkipped, c128.gapCandsTotal];
    const t0 = performance.now();
    processFrameMulti(frame.luma, w, h, state, result, true);
    times.push(performance.now() - t0);
    repair.attempted += c128.repairAttempted - rb[0];
    repair.accepted += c128.repairAccepted - rb[1];
    repair.ambiguous += c128.repairAmbiguous - rb[2];
    repair.rejected += c128.repairRejected - rb[3];
    repair.skipped += c128.repairSkipped - rb[4];
    // GR (`gapRepair`): gap-repair counters (kept apart so the R3 line is unchanged)
    gapRep.attempted += c128.gapAttempted - gb[0];
    gapRep.accepted += c128.gapAccepted - gb[1];
    gapRep.ambiguous += c128.gapAmbiguous - gb[2];
    gapRep.rejected += c128.gapRejected - gb[3];
    gapRep.skipped += c128.gapSkipped - gb[4];
    gapRep.cands += c128.gapCandsTotal - gb[5];
    for (let k = 0; k < TB_KEYS.length; k++) tbRep[TB_OUT[k]] += c128[TB_KEYS[k]] - tbBefore[k];

    const dets = extractMultiDetections(state);
    totalReads += dets.length;
    const frameRepairs = [];
    for (const d of dets) {
      if (d.repaired === 0) { repair.readsPlain++; continue; }
      repair.readsRepaired++;
      if (d.repaired === 2) repair.readsList++;
      if (d.repaired === 3) gapRep.readsGap++;
      if (d.repaired === 4) tbRep.readsTb++;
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
    gapRepair: gapRep,
    twoBanks: tbRep,
  };
  if (perFrameRows) out.perFrame = perFrameRows;
  return out;
}

/** R3 (`checksumRepair`): one-line repair summary (counters + repaired vs plain final reads). */
export function formatRepairLine(r) {
  return `checksumRepair: attempted=${r.attempted} accepted=${r.accepted} ambiguous=${r.ambiguous} rejected=${r.rejected} skipped=${r.skipped} | reads repaired=${r.readsRepaired} (list ${r.readsList}) plain=${r.readsPlain}`;
}

/** GR (`gapRepair`): one-line gap-repair summary (decoder counters + final reads tagged GR). */
export function formatGapRepairLine(g) {
  return `gapRepair: attempted=${g.attempted} accepted=${g.accepted} ambiguous=${g.ambiguous} rejected=${g.rejected} skipped=${g.skipped} candidates=${g.cands} | reads gap-repaired=${g.readsGap}`;
}

/** TB (`twoBanks`): one-line stitch summary (decoder counters + final reads tagged TB). */
export function formatTwoBanksLine(t) {
  return `twoBanks: deferred=${t.deferred} discarded=${t.discarded} prechecked=${t.prechecked} noAnchor=${t.noAnchor} harvested=${t.harvested} banks=${t.preBanks}/${t.sufBanks} attempted=${t.attempted} accepted=${t.accepted} ambiguous=${t.ambiguous} rejected=${t.rejected} skipped=${t.skipped} conflicts=${t.conflicts} pairs=${t.pairs} | reads stitched=${t.readsTb}`;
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
    const payloads = r.payloads.length ? r.payloads.map((p) => (rmap.has(p) ? `${p}[${rmap.get(p) === 3 ? 'GR' : rmap.get(p) === 4 ? 'TB' : `R${rmap.get(p)}`}]` : p)).join(',') : '-';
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

/**
 * ZIG-36: one-line tape summary (compact layout, offered/kept frames, size per second).
 */
export function describeTapeStorage(parsed, byteLength = 0) {
  const hm = (parsed.header && parsed.header.meta) || {};
  const fr = parsed.frames;
  const t0 = fr.length ? Number(fr[0].meta.tFrameMs) : 0;
  const t1 = fr.length ? Number(fr[fr.length - 1].meta.tFrameMs) : 0;
  const durS = Number.isFinite(t1 - t0) && t1 > t0 ? (t1 - t0) / 1000 : 0;
  let full = 0;
  let crops = 0;
  for (const f of fr) {
    if (f.meta.compact) {
      if (f.meta.compact.full) full++;
      else crops += (f.meta.compact.crops || []).length;
    }
  }
  return {
    compact: Boolean(hm.compact),
    frames: fr.length,
    offeredFrames: Number.isFinite(hm.offeredFrames) ? hm.offeredFrames : fr.length,
    skippedFrames: Number.isFinite(hm.skippedFrames) ? hm.skippedFrames : 0,
    keepReasons: hm.keepReasons || null,
    fullFrames: hm.compact ? full : fr.length,
    meanCropsPerFrame: hm.compact && fr.length ? Math.round((crops / fr.length) * 100) / 100 : null,
    durationS: Math.round(durS * 1000) / 1000,
    bytes: byteLength,
    mbPerS: durS > 0 && byteLength ? Math.round((byteLength / 1048576 / durS) * 100) / 100 : null,
    capReason: hm.capReason || null,
  };
}

/** ZIG-36: `--worker-flags=` value -> mask. Accepts decimal, 0x hex, or `live` (mask recorded in the tape). */
export function parseWorkerFlagsArg(v, parsed) {
  const s = String(v || '').trim();
  if (s === 'live') {
    const hm = (parsed && parsed.header && parsed.header.meta) || {};
    if (Number.isFinite(hm.workerFlags)) return hm.workerFlags | 0;
    const f0 = parsed && parsed.frames.find((f) => f.meta.live && Number.isFinite(f.meta.live.flags));
    return f0 ? f0.meta.live.flags | 0 : 0;
  }
  const n = s.startsWith('0x') || s.startsWith('0X') ? Number.parseInt(s.slice(2), 16) : Number.parseInt(s, 10);
  if (!Number.isFinite(n)) throw new Error(`Bad --worker-flags value: ${v}`);
  return n | 0;
}

// CLI entrypoint
if (typeof process !== 'undefined' && process.argv[1] && process.argv[1].endsWith('replay.mjs')) {
  const args = process.argv.slice(2);
  let tapePath = null;
  const combos = []; // { label, kind: 'flags'|'mask', value }
  let vertical = false;
  let perFrame = false;
  let jsonPath = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--flags=')) {
      combos.push({ kind: 'flags', value: a.slice('--flags='.length) });
    } else if (a === '--flags' && i + 1 < args.length) {
      combos.push({ kind: 'flags', value: args[++i] });
    } else if (a.startsWith('--worker-flags=')) {
      combos.push({ kind: 'mask', value: a.slice('--worker-flags='.length) });
    } else if (a === '--worker-flags' && i + 1 < args.length) {
      combos.push({ kind: 'mask', value: args[++i] });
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
    console.error('Usage: node tools/replay.mjs <file.dbct> [--flags=a,b]... [--worker-flags=<mask|0xHEX|live>]... [--vertical] [--per-frame] [--json out.json]');
    console.error('  Repeat --flags / --worker-flags to replay the same tape across several flag combos (first combo sets the exit code).');
    process.exit(1);
  }
  const bytes = readFileSync(tapePath);
  const parsed = parseTapeBytes(bytes);
  const storage = describeTapeStorage(parsed, bytes.byteLength);
  if (storage.compact) {
    console.log(
      `Compact tape: kept ${storage.frames}/${storage.offeredFrames} frames (skipped ${storage.skippedFrames}), ` +
      `full=${storage.fullFrames} crops/frame=${storage.meanCropsPerFrame} dur=${storage.durationS}s ` +
      `${(storage.bytes / 1048576).toFixed(2)} MB (${storage.mbPerS ?? '-'} MB/s)` +
      (storage.keepReasons ? ` keep=${JSON.stringify(storage.keepReasons)}` : '') +
      (storage.capReason ? ` cap=${storage.capReason}` : '')
    );
  }
  if (combos.length === 0) combos.push({ kind: 'mask', value: '0' });
  const opts = {};
  if (vertical) opts.vertical = true;
  if (perFrame) opts.perFrame = true;
  const reps = [];
  for (const c of combos) {
    const mask = c.kind === 'flags'
      ? (c.value ? flagsToWorkerMask(resolveFlags({ search: `?flags=${c.value}` })) : 0)
      : parseWorkerFlagsArg(c.value, parsed);
    const label = c.kind === 'flags' ? `flags=${c.value || '(none)'}` : `worker-flags=0x${(mask >>> 0).toString(16)}`;
    const rep = replayTape(parsed, mask, opts);
    rep.combo = { label, mask };
    reps.push(rep);
    console.log(
      `Replay ${tapePath} [${label}]: frames=${rep.frameCount} golden=${rep.goldenMatched}/${rep.goldenTotal} ` +
      `extra=${rep.extraDecoded} p50=${rep.p50Ms}ms p95=${rep.p95Ms}ms -> ${rep.pass ? 'PASS' : 'FAIL'}`
    );
    console.log(formatRepairLine(rep.repair));
    if (((mask | 0) & FLAG_GAP_REPAIR) !== 0) console.log(formatGapRepairLine(rep.gapRepair));
    if (((mask | 0) & FLAG_TWO_BANKS) !== 0) console.log(formatTwoBanksLine(rep.twoBanks));
    for (const [p, r] of Object.entries(rep.repair.repairedPayloads)) {
      console.log(`  repaired ${p}: ${r.repaired === 3 ? 'GR' : r.repaired === 4 ? 'TB' : `R${r.repaired}`} symbol(s) ${r.pos.join(',') || '-'} in ${r.frames} frame(s)`);
    }
    if (perFrame) {
      console.log(formatPerFrameTable(rep));
    }
  }
  if (reps.length > 1) {
    const base = new Set(reps[0].decodedPayloads);
    console.log(`Combo comparison vs [${reps[0].combo.label}] (${base.size} payloads):`);
    for (let i = 1; i < reps.length; i++) {
      const cur = new Set(reps[i].decodedPayloads);
      const gained = [...cur].filter((p) => !base.has(p));
      const lost = [...base].filter((p) => !cur.has(p));
      console.log(`  [${reps[i].combo.label}] payloads=${cur.size} gained=${gained.join(',') || '-'} lost=${lost.join(',') || '-'}`);
    }
  }
  if (jsonPath) {
    writeFileSync(jsonPath, JSON.stringify(reps.length === 1 ? { ...reps[0], storage } : { storage, combos: reps }, null, 2));
  }
  process.exit(reps[0].pass ? 0 : 1);
}
