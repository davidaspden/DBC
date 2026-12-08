/**
 * GR1 — Central Feature-Flag Registry & Worker Bitmask Plumbing.
 *
 * Resolution priority: defaults < localStorage['dbc.flags'] < URL ?flags=...
 * Defaults are all false except `overlayAlign`, `decodeAnchor`, `barBloom`,
 * `shearFailover`, `predictRoi`, `latticePredict`, `planeRefine`, `fcLabelDefaults` and
 * `autoDistanceFromLabel` (on). `requirePrefixStrict` stays off
 * globally (it would reject non-tsX payloads on the main scanner and in the
 * harness); array.html turns it on in-memory as a page-local default.
 * An explicit `?flags=foo,bar` list is additive:
 * it enables the named flags and leaves default-on flags on. To turn one off, use
 * `?flags=-decodeAnchor` or `?flags=none` (forces every flag off, including defaults).
 * Supports:
 *  - ?flags=overlayDim,tallGuide     (enable named flags; default-on flags stay on)
 *  - ?flags=all                      (enable all non-exclusive flags for QA; excludes requirePrefixStrict)
 *  - ?flags=allStrict                (enable every flag including exclusive gates like requirePrefixStrict)
 *  - ?flags=none                     (force all flags off, overriding localStorage and defaults)
 *  - ?flags=-flagName                (explicitly disable a default-on or stored flag)
 *
 * Worker-side flags map to 32-bit integer bitmasks (`WORKER_FLAG_BITS`) so the worker
 * hot loop checks `(state.flags & BIT) !== 0` with strictly zero allocations.
 */

import { WORKER_FLAG_BITS } from './worker/flagbits.js';
export { WORKER_FLAG_BITS };

export const STORAGE_KEY = 'dbc.flags';

/** Ordered debug-panel sections. Every FLAG_DEFS entry has a matching `group` id. */
export const FLAG_GROUPS = Object.freeze([
  { id: 'decode',  title: 'Detection / Decode' },
  { id: 'overlay', title: 'Overlay' },
  { id: 'camera',  title: 'Camera / Exposure' },
  { id: 'motion',  title: 'Motion / Blur' },
  { id: 'perf',    title: 'Performance / Timing' },
  { id: 'array',   title: 'Array' },
  { id: 'ar',      title: 'AR / Sim' },
]);

/** Flags known to hurt recognition on the current test set / stills. */
export const WARN_FLAG_NAMES = Object.freeze([
  'verticalMode',
  'requirePrefixStrict',
  'extraLines',
  'matchFilter',
]);

export const FLAG_DEFS = Object.freeze([
  // Platform
  { name: 'tapeRecord',          bit: null,                                  default: false, item: 'GR3',  group: 'camera', reload: true,  desc: 'Record raw Y-plane + sensor tapes (.dbct) for Node replay' },
  { name: 'tapeCompact',         bit: null,                                  default: false, item: 'ZIG-36', group: 'camera', desc: 'Compact floor tapes: 4x context frame + full-res RoI crops, keep frames on change (needs a tape to be recording)' },

  // Stream W — Worker / Decoder
  { name: 'vertFallback',        bit: WORKER_FLAG_BITS.vertFallback,         default: false, item: 'W1',   group: 'decode',  desc: 'Full-width vertical fallback scanlines (S3)' },
  { name: 'extraLines',          bit: WORKER_FLAG_BITS.extraLines,           default: false, item: 'W2',   group: 'decode',  warn: true, desc: 'Use 13 scanlines instead of 11 on ROI path' },
  { name: 'cribMatch',           bit: WORKER_FLAG_BITS.cribMatch,            default: false, item: 'W3',   group: 'decode',  desc: 'Match tsX Code 128B prefix crib for scale and alignment' },
  { name: 'requirePrefix',       bit: WORKER_FLAG_BITS.requirePrefix,        default: false, item: 'W4',   group: 'decode',  desc: 'Prefix bonus with mandatory plain-decode fallback' },
  { name: 'requirePrefixStrict', bit: WORKER_FLAG_BITS.requirePrefixStrict,  default: false, exclusive: true, item: 'W4', group: 'decode', warn: true, desc: 'Strict tsX prefix gate (off globally; array.html enables it in-memory as a page-local default)' },
  { name: 'prefixStack',         bit: WORKER_FLAG_BITS.prefixStack,          default: false, item: 'W5',   group: 'decode',  desc: 'Prefix-aligned scanline profile stacking' },
  { name: 'illumNorm',           bit: WORKER_FLAG_BITS.illumNorm,            default: false, item: 'W6',   group: 'decode',  desc: 'Per-scanline running-mean illumination normalisation' },
  { name: 'subpixEdges',         bit: WORKER_FLAG_BITS.subpixEdges,          default: false, item: 'W7',   group: 'decode',  desc: 'Sub-pixel mid-crossing edge default at low px/module' },
  { name: 'scanSmooth',          bit: WORKER_FLAG_BITS.scanSmooth,           default: false, item: 'W8',   group: 'decode',  desc: '1D smoothing along bars and light sharpening across' },
  { name: 'roiSmallCodes',       bit: WORKER_FLAG_BITS.roiSmallCodes,        default: false, item: 'W9',   group: 'decode',  desc: 'Adaptive 2x ROI pass for small/far barcodes (S5)' },
  { name: 'verticalMode',        bit: WORKER_FLAG_BITS.verticalMode,         default: false, item: 'W10',  group: 'decode',  warn: true, desc: 'Fast vertical scanline pass before ROI (S4 worker)' },
  { name: 'deblur1d',            bit: WORKER_FLAG_BITS.deblur1d,             default: false, item: 'W12',  group: 'decode',  desc: 'Optional 1D along-scan deblur kernel' },
  { name: 'flowOn',              bit: WORKER_FLAG_BITS.flowOn,               default: false, item: 'W13',  group: 'motion',  desc: 'Downsampled block-matching optical flow stage' },
  { name: 'decodeAnchor',        bit: WORKER_FLAG_BITS.decodeAnchor,         default: true,  item: 'B8',   group: 'decode',  desc: 'Anchor reported label centre/overlay to the decoded start-stop span on the winning scanlines (fixes ROI-centre offset along the scan axis)' },
  { name: 'stopGuard',           bit: WORKER_FLAG_BITS.stopGuard,            default: false, item: 'F1',   group: 'decode',  desc: 'Stop width, trailing quiet-zone, span and tail-quality guard against oblique-tail false Code 128 decodes' },
  { name: 'moduleEst',           bit: WORKER_FLAG_BITS.moduleEst,            default: false, item: 'BL1',  group: 'decode',  desc: 'Crib-first / autocorrelation module-width estimation & derived-range early reject' },
  { name: 'blurEdges',           bit: WORKER_FLAG_BITS.blurEdges,            default: false, item: 'BL2',  group: 'motion',  desc: 'Fallback blur-resilient 2nd-derivative / LoG edge fusion in Q8' },
  { name: 'matchFilter',         bit: WORKER_FLAG_BITS.matchFilter,          default: false, item: 'BL3',  group: 'decode',  warn: true, desc: 'Pre-allocated Start B / Stop / tsX matched filter extending cribMatch & stopGuard' },
  { name: 'roiMultiscale',       bit: WORKER_FLAG_BITS.roiMultiscale,        default: false, item: 'BL4',  group: 'decode',  desc: 'Energy-scored & conditional coarse multi-scale RoI Structure Tensor pass' },
  { name: 'softDecode',          bit: WORKER_FLAG_BITS.softDecode,           default: false, item: 'BL5',  group: 'decode',  desc: 'Guarded fixed-point Viterbi/DP soft run decoder (requires stopGuard)' },

  // Stream C — Camera / Capture
  { name: 'camProfiles',         bit: null,                                  default: false, item: 'C2',   group: 'camera', reload: true,  desc: 'Named camera profiles (far/wall), zoom & 4K presets (S1)' },
  { name: 'focusCtl',            bit: null,                                  default: false, item: 'C3',   group: 'camera', reload: true,  desc: 'Tap-to-focus, lens menu & close-focus helper (S2)' },
  { name: 'fastShutter',         bit: null,                                  default: false, item: 'C4',   group: 'camera', reload: true,  desc: 'Manual 1/500s exposure setter & exposure HUD readout (S6)' },
  { name: 'lock30fps',           bit: null,                                  default: false, item: 'PP2',  group: 'camera', reload: true,  desc: 'Request frameRate min 30 & lock fast shutter + compensated ISO when supported' },
  { name: 'cropAtSource',        bit: null,                                  default: false, item: 'C5',   group: 'camera', reload: true,  desc: 'VideoFrame copyTo rect crop to framing guide (S4 main)' },
  { name: 'cropFollowRoi',       bit: null,                                  default: false, item: 'H5',   group: 'camera', desc: 'Crop-at-source follows tallGuide or last detection ROI + 25% margin with full-frame re-acquire' },
  { name: 'lensProbe',           bit: null,                                  default: false, item: 'C6',   group: 'camera', reload: true,  desc: 'Rear lens capability probe & standback profile (Q0)' },
  { name: 'predictCrop',         bit: null,                                  default: false, item: 'C7',   group: 'camera', reload: true,  desc: 'Predicted lattice-node crop from 4K frames (Q4)' },

  // Stream U — Main-Page UI / HUD
  { name: 'hudStats',            bit: null,                                  default: false, item: 'U1',   group: 'perf',    desc: 'Telemetry p95, time-to-lock, ppm, zoom & exposure HUD (S0)' },
  { name: 'overlayDim',          bit: null,                                  default: false, item: 'U2',   group: 'overlay', reload: true,  desc: 'Dimmable Normal/Dim/Min overlay & auto-fade on index.html' },
  { name: 'tallGuide',           bit: null,                                  default: false, item: 'U3',   group: 'overlay', reload: true,  desc: 'Tall 1:1.75 centered framing guide on index.html (S4 UI)' },
  { name: 'pauseCtl',            bit: null,                                  default: false, item: 'U4',   group: 'motion',  reload: true,  desc: 'Hold-to-pause & face-down gravity pause' },

  // Stream A — Array Logic
  { name: 'fcLabelDefaults',     bit: null,                                  default: true,  item: 'A1',   group: 'array',   reload: true,  desc: 'FC profile on array.html: 3.5 in label, 11-char tsX, 16W x 14H pitch, 36 in start standoff (off = legacy 6 in label, 14W x 16H, 30 in)' },
  { name: 'autoDistanceFromLabel', bit: null,                                default: true,  item: 'A11',  group: 'array',   reload: true,  desc: 'Auto standoff D from the decoded label span (3.5 in x 156/176, ray-angle corrected, median-smoothed, [14, 96] in); re-anchors Zero atomically with D' },
  { name: 'conflictHysteresis',  bit: null,                                  default: false, item: 'A2',   group: 'array',   desc: 'Voting hysteresis & decay before flagging CONFLICT' },
  { name: 'dupCheck',            bit: null,                                  default: false, item: 'A3',   group: 'array',   desc: 'Cross-cell duplicate payload detection' },
  { name: 'nudgeDamp',           bit: null,                                  default: false, item: 'A4',   group: 'array',   desc: 'Damped stance-nudge gain with rate cap' },
  { name: 'driftFromLabel',      bit: null,                                  default: false, item: 'A5',   group: 'array',   desc: 'Anchor stance from decoded label pixel ray' },
  { name: 'autoZeroFromLabel',   bit: null,                                  default: false, item: 'A6',   group: 'array',   reload: true,  desc: 'Auto-zero array from first square centred label' },
  { name: 'orientGravityZero',   bit: null,                                  default: false, item: 'A7',   group: 'motion',  reload: true,  desc: 'Gravity-levelled pitch/roll with yaw-only zero & device frame' },
  { name: 'axisRemapAuto',       bit: null,                                  default: false, item: 'A7',   group: 'motion',  reload: true,  desc: 'Automatic 8-way camera-to-sensor axis remap solver' },
  { name: 'panKalman',           bit: null,                                  default: false, item: 'A8',   group: 'motion',  desc: '2-read f/D Gauss-Newton solve & 3-state Kalman residual filter' },
  { name: 'allocCleanup',        bit: null,                                  default: false, item: 'A9',   group: 'perf',    desc: 'Zero-allocation scratch views on array UI path' },
  { name: 'slideMap',            bit: null,                                  default: false, item: 'A10',  group: 'array',   reload: true,  desc: 'Close-range slide wall mapper (Part 2)' },

  // Stream B — Array Page UI
  { name: 'blurGateV2',          bit: null,                                  default: false, item: 'B1',   group: 'motion',  desc: 'Scan-angle-aware blur gate with real/assumed exposure & 3.5 in constants' },
  { name: 'camAlign',            bit: null,                                  default: false, item: 'B2',   group: 'overlay', reload: true,  desc: 'Exact aspect-matched contain transform for array camera HUD boxes' },
  { name: 'overlayAlign',        bit: null,                                  default: true,  item: 'B2/U3',group: 'overlay', desc: 'Unified mapFrameToScreen(x,y) DPR-sized overlay alignment for live camera & uploaded images' },
  { name: 'arrayDim',            bit: null,                                  default: false, item: 'B3',   group: 'overlay', reload: true,  desc: 'Dimmable overlay modes on array.html' },
  { name: 'arrayFullBleed',      bit: null,                                  default: false, item: 'B3',   group: 'overlay', reload: true,  desc: 'Full-bleed camera with 120px picture-in-picture array inset' },
  { name: 'orientPreflight',     bit: null,                                  default: false, item: 'B4',   group: 'array',   reload: true,  desc: 'Hold-attitude preflight banner & mis-zero recovery UI' },
  { name: 'orientLock',          bit: null,                                  default: false, item: 'B4',   group: 'array',   reload: true,  desc: 'Best-effort fullscreen portrait orientation lock on Start' },
  { name: 'rowGuide',            bit: null,                                  default: false, item: 'B5',   group: 'overlay', reload: true,  desc: 'Sideways row-sweep arrow & fast-shutter button on array.html' },

  // Speed Plan v3 (1.0 s North Star: motion prediction, range mode, yield, bottom row & candidates)
  { name: 'flowTensorTiles',     bit: WORKER_FLAG_BITS.flowTensorTiles,      default: false, item: 'P4',   group: 'motion',  desc: 'Tensor-placed 24px optical flow tiles with 3x3 fallback' },
  { name: 'predictRoi',          bit: WORKER_FLAG_BITS.predictRoi,           default: true,  item: 'P11',  group: 'perf',    desc: 'Decode predicted RoI rects before general Top-K sweep' },
  { name: 'skipLocked',          bit: WORKER_FLAG_BITS.skipLocked,           default: false, item: 'P13',  group: 'perf',    desc: 'Skip Top-K clusters matching already-locked cells (with periodic re-check)' },
  { name: 'earlyReject',         bit: WORKER_FLAG_BITS.earlyReject,          default: false, item: 'P8',   group: 'perf',    desc: 'Early reject false clusters (aspect, edge density, quiet zones)' },
  { name: 'roiRank',             bit: WORKER_FLAG_BITS.roiRank,              default: false, item: 'P9',   group: 'perf',    desc: 'Rank RoI clusters by contrast x sharpness; decode at most 8 per frame' },
  { name: 'tiltScale',           bit: WORKER_FLAG_BITS.tiltScale,            default: false, item: 'P16',  group: 'decode',  desc: 'Scale expected module width & scanline step by cos(pitch) for bottom row' },
  { name: 'barBloom',            bit: WORKER_FLAG_BITS.barBloom,             default: true,  item: 'R1',   group: 'decode',  desc: 'Retry mid-crossing at 5/8 and 11/16 when the 50% mid misses shallow 1-module bars (thermal print gain / blur)' },
  { name: 'shearFailover',      bit: WORKER_FLAG_BITS.shearFailover,       default: true,  item: 'R2',   group: 'decode',  desc: 'Failover for obliquely viewed (sheared) labels: when the bar-normal scan misses, rescan once along the cluster PCA major axis with bar-tangent averaging (shear band 6-45 deg, max 4 tries/frame)' },
  { name: 'checksumRepair',     bit: WORKER_FLAG_BITS.checksumRepair,       default: false, item: 'R3',   group: 'decode',  desc: 'Checksum repair: when Mod-103 fails with 1 weak symbol solve it exactly (must be a top-3 template for the bars), with 2 weak keep a fix only if exactly one top-3 combination passes; list decode needs the tsX crib and every repaired read needs a 2nd agreeing scanline. Debug panel shows attempted/accepted/ambiguous counts, overlay marks R1/R2' },
  { name: 'gapRepair',          bit: WORKER_FLAG_BITS.gapRepair,            default: false, item: 'GR',   group: 'decode',  desc: 'Gap repair: when a bar splits or a thin space is lost the symbols after it shift; decode forward from Start and backward from Stop, re-segment only the 1-2 symbol gap between them (at most 2 merge/split run edits, known tsX length) and keep the fix only if exactly one passes Mod-103 + tsX. Gap fixes never fast-lock and need independent support (plain read, R1/R2 read, or a 2nd gap fix at another position); overlay marks GR' },
  { name: 'twoBanks',           bit: WORKER_FLAG_BITS.twoBanks,             default: false, item: 'TB',   group: 'decode',  desc: 'Two banks: when glare or the frame edge eats the back half of a label on one scanline and the front half on another, stitch the trusted Start + tsX front of one line to the trusted check + Stop back of another (same detection, parallel lines, Start..Stop distance fixes the length). Overlaps must agree exactly, at most 1 missing symbol may be solved by Mod-103 (top-3 template), and exactly one stitched payload may pass Mod-103 + tsX. Stitches never fast-lock and need independent support (plain / R1 / R2 / GR read, or a 2nd stitch from 2 other lines); overlay marks TB' },
  { name: 'flowSeed',            bit: null,                                  default: false, item: 'P3',   group: 'motion',  desc: 'Gyro/velocity flow seed and tilt-vs-translation split' },
  { name: 'sweepCapture',        bit: null,                                  default: false, item: 'P6',   group: 'camera',  reload: true,  desc: '30 fps short-shutter sweep capture profile with EV & auto-torch hints' },
  { name: 'fastPoll',            bit: null,                                  default: false, item: 'P7',   group: 'perf',    reload: true,  desc: 'Worker warmup, queued capture & flow-only dispatch on blur skips' },
  { name: 'rangeMode',           bit: null,                                  default: false, item: 'P10',  group: 'motion',  desc: '[not implemented: no effect] Stand-back vs close mode from cluster standoff estimate with hysteresis' },
  { name: 'predictGuard',        bit: null,                                  default: false, item: 'P12',  group: 'motion',  desc: '[not wired on any page yet: no effect] Hit/miss & clamped-seed guard dropping stale RoI predictions' },
  { name: 'latticePredict',      bit: null,                                  default: true,  item: 'P14',  group: 'array',   desc: 'Fit 4x4 homography from >= 3 locks to predict remaining unread cells' },
  { name: 'planeRefine',         bit: null,                                  default: true,  item: 'P19',  group: 'array',   desc: 'Corner-first progressive plane fit: 1-2 locks gyro+shift, bunched locks affine neighbours, spread locks a pose-constrained wall plane from start/stop ends, refined on every lock' },
  // Astro series (AS1-AS6): every one default off
  { name: 'luckyFrames',         bit: null,                                  default: false, item: 'AS1',  group: 'motion',  desc: 'Lucky frames: defer smeared frames when the gyro predicts a sharper one (across-bar smear > 1.2 mod, max 3 in a row), skip hopeless ones (> 2.5 mod, max 6), drop hopeless predicted boxes unless leaving frame, sharpest box first' },
  { name: 'plateSolve',          bit: null,                                  default: false, item: 'AS2',  group: 'array',   desc: 'Plate solve: fit the gyro projection error over the known-pitch lattice from the carried locks (1 shift, 2 similarity, 3+ affine LS), assign each read to the solved cell, reject reads off every cell of a tight fit (needs latticePredict)' },
  { name: 'overlayPredict',      bit: null,                                  default: false, item: 'P15',  group: 'overlay', desc: 'Motion-compensated live detection boxes & purple bars' },
  { name: 'bottomRowPass',       bit: null,                                  default: false, item: 'P17',  group: 'array',   desc: '[not implemented: no effect] Bottom-row dedicated pass searching lower 4 nodes at steep downward pitch' },
  { name: 'candidateLock',       bit: null,                                  default: false, item: 'P18',  group: 'array',   desc: '[engine only: no page consumer or candidate list yet] PeerScanner candidate partial-read lock with multi-read verification' },
]);

const FLAG_MAP = new Map(FLAG_DEFS.map((f) => [f.name, f]));
const WARN_SET = new Set(WARN_FLAG_NAMES);

/**
 * Resolves flag values from defaults < storedObj < searchStr.
 * Pure function suitable for both browser and Node unit tests.
 *
 * @param {{ search?: string, stored?: Record<string, boolean> | null }} [opts]
 * @returns {Record<string, boolean>}
 */
export function resolveFlags(opts = {}) {
  const out = {};
  for (let i = 0; i < FLAG_DEFS.length; i++) {
    out[FLAG_DEFS[i].name] = Boolean(FLAG_DEFS[i].default);
  }

  // 1. Apply persisted localStorage values
  const stored = opts.stored;
  if (stored && typeof stored === 'object') {
    for (const k of Object.keys(stored)) {
      if (FLAG_MAP.has(k)) {
        out[k] = Boolean(stored[k]);
      }
    }
  }

  // 2. Apply URL query string (?flags=a,b or ?flags=all or ?flags=none or ?tape=1)
  const search = typeof opts.search === 'string' ? opts.search : '';
  if (search) {
    const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
    if (params.get('tape') === '1') {
      out.tapeRecord = true;
    }
    const raw = params.get('flags');
    if (raw !== null) {
      const tokens = raw.split(',').map((s) => s.trim()).filter(Boolean);
      for (const tok of tokens) {
        if (tok === 'all') {
          for (let i = 0; i < FLAG_DEFS.length; i++) {
            if (!FLAG_DEFS[i].exclusive) out[FLAG_DEFS[i].name] = true;
          }
        } else if (tok === 'allStrict') {
          for (let i = 0; i < FLAG_DEFS.length; i++) out[FLAG_DEFS[i].name] = true;
        } else if (tok === 'none') {
          for (let i = 0; i < FLAG_DEFS.length; i++) out[FLAG_DEFS[i].name] = false;
        } else if (tok.startsWith('-')) {
          const name = tok.slice(1);
          if (FLAG_MAP.has(name)) out[name] = false;
        } else if (FLAG_MAP.has(tok)) {
          out[tok] = true;
        }
      }
    }
  }

  return out;
}

/**
 * Converts a resolved flag object into a 32-bit integer bitmask for worker messages.
 * @param {Record<string, boolean>} resolved
 * @returns {number}
 */
export function flagsToWorkerMask(resolved) {
  let mask = 0;
  for (let i = 0; i < FLAG_DEFS.length; i++) {
    const def = FLAG_DEFS[i];
    if (def.bit !== null && resolved && resolved[def.name]) {
      mask |= def.bit;
    }
  }
  return mask | 0;
}

/**
 * Whether the URL query names this flag (including ?flags=all / allStrict / none and ?tape=1).
 * Pure; used to badge debug-panel toggles as a URL override.
 */
export function urlAffectsFlag(name, search) {
  if (!FLAG_MAP.has(name)) return false;
  const raw = typeof search === 'string' ? search : '';
  if (!raw) return false;
  const params = new URLSearchParams(raw.startsWith('?') ? raw.slice(1) : raw);
  if (name === 'tapeRecord' && params.get('tape') === '1') return true;
  const flags = params.get('flags');
  if (flags === null) return false;
  const tokens = flags.split(',').map((s) => s.trim()).filter(Boolean);
  const def = FLAG_MAP.get(name);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === 'none' || tok === 'allStrict') return true;
    if (tok === 'all') return !def.exclusive;
    if (tok === name || tok === `-${name}`) return true;
  }
  return false;
}

/**
 * What last overrode this flag: 'url', 'storage', or 'default'.
 * Pure. URL wins over localStorage, matching resolveFlags priority.
 */
export function flagOverrideSource(name, opts = {}) {
  if (urlAffectsFlag(name, opts.search || '')) return 'url';
  const stored = opts.stored;
  if (stored && typeof stored === 'object' && Object.prototype.hasOwnProperty.call(stored, name)) {
    return 'storage';
  }
  return 'default';
}

function readStoredBrowserFlags() {
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function clearStoredFlags() {
  if (typeof localStorage === 'undefined') return;
  try { localStorage.removeItem(STORAGE_KEY); } catch {}
}

/**
 * Drop localStorage['dbc.flags'] and re-resolve from defaults + the current URL.
 * URL overrides (including ?flags=none) still apply.
 */
export function resetToDefaults() {
  clearStoredFlags();
  return refreshFlags();
}

let activeFlags = resolveFlags({
  search: typeof location !== 'undefined' ? location.search : '',
  stored: readStoredBrowserFlags(),
});

export function refreshFlags() {
  activeFlags = resolveFlags({
    search: typeof location !== 'undefined' ? location.search : '',
    stored: readStoredBrowserFlags(),
  });
  return activeFlags;
}

export function isOn(name) {
  return Boolean(activeFlags[name]);
}

export function setFlag(name, value, persist = true) {
  if (!FLAG_MAP.has(name)) return false;
  activeFlags[name] = Boolean(value);
  if (persist && typeof localStorage !== 'undefined') {
    try {
      const stored = readStoredBrowserFlags() || {};
      stored[name] = Boolean(value);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
    } catch {}
  }
  return true;
}

export function toWorkerMask() {
  return flagsToWorkerMask(activeFlags);
}

/**
 * Enable named flags in-memory only when they were not set by the URL or
 * localStorage. Never writes storage, so a page-local default (e.g.
 * requirePrefixStrict on array.html) cannot leak to index.html.
 *
 * @param {string[]} names
 * @param {{ search?: string, stored?: Record<string, boolean> | null }} [opts]
 */
export function applyTransientDefaults(names, opts = {}) {
  const search = opts.search != null
    ? opts.search
    : (typeof location !== 'undefined' ? location.search : '');
  const stored = opts.stored !== undefined ? opts.stored : readStoredBrowserFlags();
  const list = Array.isArray(names) ? names : [];
  for (let i = 0; i < list.length; i++) {
    const name = list[i];
    if (!FLAG_MAP.has(name)) continue;
    if (flagOverrideSource(name, { search, stored }) === 'default') {
      setFlag(name, true, false);
    }
  }
}

function describeOne(def, search, stored) {
  return {
    name: def.name,
    item: def.item,
    enabled: Boolean(activeFlags[def.name]),
    default: Boolean(def.default),
    exclusive: Boolean(def.exclusive),
    bit: def.bit,
    desc: def.desc,
    group: def.group,
    warn: Boolean(def.warn) || WARN_SET.has(def.name),
    reload: Boolean(def.reload),
    source: flagOverrideSource(def.name, { search, stored }),
  };
}

export function describe() {
  const search = typeof location !== 'undefined' ? location.search : '';
  const stored = readStoredBrowserFlags();
  return FLAG_DEFS.map((def) => describeOne(def, search, stored));
}

/**
 * Pure grouped flag-section model for the debug panel (and its unit tests).
 * @param {{ search?: string, stored?: Record<string, boolean> | null, resolved?: Record<string, boolean> }} [opts]
 */
export function buildFlagSectionModel(opts = {}) {
  const search = typeof opts.search === 'string' ? opts.search : '';
  const stored = opts.stored && typeof opts.stored === 'object' ? opts.stored : null;
  const resolved = opts.resolved || resolveFlags({ search, stored });
  const groups = [];
  for (let g = 0; g < FLAG_GROUPS.length; g++) {
    const meta = FLAG_GROUPS[g];
    const flags = [];
    for (let i = 0; i < FLAG_DEFS.length; i++) {
      const def = FLAG_DEFS[i];
      if (def.group !== meta.id) continue;
      flags.push({
        name: def.name,
        item: def.item,
        desc: def.desc,
        enabled: Boolean(resolved[def.name]),
        default: Boolean(def.default),
        exclusive: Boolean(def.exclusive),
        bit: def.bit,
        warn: Boolean(def.warn) || WARN_SET.has(def.name),
        reload: Boolean(def.reload),
        source: flagOverrideSource(def.name, { search, stored }),
      });
    }
    if (flags.length) groups.push({ id: meta.id, title: meta.title, flags });
  }
  return { groups, mask: flagsToWorkerMask(resolved) };
}
