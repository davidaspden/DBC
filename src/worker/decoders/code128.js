/**
 * Stage 4 & Stage 5: Code 128 1D Soft Decoder & Modulo 103 Checksum Gate.
 *
 * Pure 32-bit integer (Q8 fixed-point) ISO/IEC 15417 Code 128 decoder operating directly
 * on Stage 3 `runWidthsQ8` (`256 = 1.0 px`) with:
 *  - Bidirectional scanning (forward + reverse) for full 360° physical orientation coverage
 *  - Start A/B/C + Stop (106) guard pattern anchoring with quiet-zone verification
 *  - Per-character local width normalization (prevents perspective phase drift)
 *  - Combined edge-to-similar-edge (e-distance, ink-bleed invariant) + individual-run Q8 scoring
 *  - Full Subset A, B, C + inline CODE A/B/C, SHIFT, and FNC1 decoding
 *  - Strict Modulo 103 mathematical checksum validation
 *
 * Zero-Allocation Guarantee:
 *  Zero floats, zero helper calls taking float args, zero V8 HeapNumber allocations.
 */

import { FLAG_CRIB_MATCH, FLAG_STOP_GUARD, FLAG_MATCH_FILTER, FLAG_CHECKSUM_REPAIR, FLAG_REQUIRE_PREFIX_STRICT, FLAG_GAP_REPAIR } from '../flagbits.js';

export const MAX_CODE128_SYMBOLS = 64;
export const MAX_CODE128_PAYLOAD = 128;
export const MAX_LINE_HITS = 8;

export const CODE128_FNC3 = 96;
export const CODE128_FNC2 = 97;
export const CODE128_SHIFT = 98;
export const CODE128_CODE_C = 99;
export const CODE128_CODE_B = 100;
export const CODE128_CODE_A = 101;
export const CODE128_FNC1 = 102;
export const CODE128_START_A = 103;
export const CODE128_START_B = 104;
export const CODE128_START_C = 105;
export const CODE128_STOP = 106;

/**
 * ISO/IEC 15417 Code 128 symbol patterns (0..105), 6 runs per symbol (b0,s0,b1,s1,b2,s2),
 * each summing to 11 modules.
 */
export const CODE128_PATTERNS = new Uint8Array([
  2,1,2,2,2,2,  2,2,2,1,2,2,  2,2,2,2,2,1,  1,2,1,2,2,3,  1,2,1,3,2,2,
  1,3,1,2,2,2,  1,2,2,2,1,3,  1,2,2,3,1,2,  1,3,2,2,1,2,  2,2,1,2,1,3,
  2,2,1,3,1,2,  2,3,1,2,1,2,  1,1,2,2,3,2,  1,2,2,1,3,2,  1,2,2,2,3,1,
  1,1,3,2,2,2,  1,2,3,1,2,2,  1,2,3,2,2,1,  2,2,3,2,1,1,  2,2,1,1,3,2,
  2,2,1,2,3,1,  2,1,3,2,1,2,  2,2,3,1,1,2,  3,1,2,1,3,1,  3,1,1,2,2,2,
  3,2,1,1,2,2,  3,2,1,2,2,1,  3,1,2,2,1,2,  3,2,2,1,1,2,  3,2,2,2,1,1,
  2,1,2,1,2,3,  2,1,2,3,2,1,  2,3,2,1,2,1,  1,1,1,3,2,3,  1,3,1,1,2,3,
  1,3,1,3,2,1,  1,1,2,3,1,3,  1,3,2,1,1,3,  1,3,2,3,1,1,  2,1,1,3,1,3,
  2,3,1,1,1,3,  2,3,1,3,1,1,  1,1,2,1,3,3,  1,1,2,3,3,1,  1,3,2,1,3,1,
  1,1,3,1,2,3,  1,1,3,3,2,1,  1,3,3,1,2,1,  3,1,3,1,2,1,  2,1,1,3,3,1,
  2,3,1,1,3,1,  2,1,3,1,1,3,  2,1,3,3,1,1,  2,1,3,1,3,1,  3,1,1,1,2,3,
  3,1,1,3,2,1,  3,3,1,1,2,1,  3,1,2,1,1,3,  3,1,2,3,1,1,  3,3,2,1,1,1,
  3,1,4,1,1,1,  2,2,1,4,1,1,  4,3,1,1,1,1,  1,1,1,2,2,4,  1,1,1,4,2,2,
  1,2,1,1,2,4,  1,2,1,4,2,1,  1,4,1,1,2,2,  1,4,1,2,2,1,  1,1,2,2,1,4,
  1,1,2,4,1,2,  1,2,2,1,1,4,  1,2,2,4,1,1,  1,4,2,1,1,2,  1,4,2,2,1,1,
  2,4,1,2,1,1,  2,2,1,1,1,4,  4,1,3,1,1,1,  2,4,1,1,1,2,  1,3,4,1,1,1,
  1,1,1,2,4,2,  1,2,1,1,4,2,  1,2,1,2,4,1,  1,1,4,2,1,2,  1,2,4,1,1,2,
  1,2,4,2,1,1,  4,1,1,2,1,2,  4,2,1,1,1,2,  4,2,1,2,1,1,  2,1,2,1,4,1,
  2,1,4,1,2,1,  4,1,2,1,2,1,  1,1,1,1,4,3,  1,1,1,3,4,1,  1,3,1,1,4,1,
  1,1,4,1,1,3,  1,1,4,3,1,1,  4,1,1,1,1,3,  4,1,1,3,1,1,  1,1,3,1,4,1,
  1,1,4,1,3,1,  3,1,1,1,4,1,  4,1,1,1,3,1,  2,1,1,4,1,2,  2,1,1,2,1,4,
  2,1,1,2,3,2,
]);

// Pre-computed Q8 fixed-point tables (1 module = 256) for pure Smi integer inner loops
const CODE128_PATTERNS_Q8 = new Int16Array(106 * 6);
const CODE128_E_SUMS_Q8 = new Int16Array(106 * 4);
for (let c = 0; c < 106; c++) {
  const p = c * 6;
  const e = c * 4;
  for (let k = 0; k < 6; k++) {
    CODE128_PATTERNS_Q8[p + k] = CODE128_PATTERNS[p + k] << 8;
  }
  CODE128_E_SUMS_Q8[e] = (CODE128_PATTERNS[p] + CODE128_PATTERNS[p + 1]) << 8;
  CODE128_E_SUMS_Q8[e + 1] = (CODE128_PATTERNS[p + 1] + CODE128_PATTERNS[p + 2]) << 8;
  CODE128_E_SUMS_Q8[e + 2] = (CODE128_PATTERNS[p + 2] + CODE128_PATTERNS[p + 3]) << 8;
  CODE128_E_SUMS_Q8[e + 3] = (CODE128_PATTERNS[p + 3] + CODE128_PATTERNS[p + 4]) << 8;
}

// W3 (flagged `cribMatch`): exact 18-run width table for Code 128B `t` (84), `s` (83), `X` (56)
// Preceded by Start B (104) = 2,1,1,2,1,4 -> 44 modules total, weighted checksum mod 103 = 7.
const TSX_CRIB_RUNS_Q8 = new Int16Array([
  1 << 8, 2 << 8, 4 << 8, 1 << 8, 1 << 8, 2 << 8, // 't' (84)
  1 << 8, 1 << 8, 4 << 8, 2 << 8, 1 << 8, 2 << 8, // 's' (83)
  3 << 8, 3 << 8, 1 << 8, 1 << 8, 2 << 8, 1 << 8, // 'X' (56)
]);

// H6 (flagged `cribMatch`): pre-computed 4 KB O(1) LUT mapping 6 packed 2-bit run widths ((r-1) in 0..3)
// directly to Code 128 symbol codes 0..102 (-1 = invalid). Allocated once at module load.
const CODE128_FAST_LUT = new Int8Array(4096);
CODE128_FAST_LUT.fill(-1);
for (let c = 0; c < 103; c++) {
  const p = c * 6;
  const key =
    ((CODE128_PATTERNS[p] - 1) << 10) |
    ((CODE128_PATTERNS[p + 1] - 1) << 8) |
    ((CODE128_PATTERNS[p + 2] - 1) << 6) |
    ((CODE128_PATTERNS[p + 3] - 1) << 4) |
    ((CODE128_PATTERNS[p + 4] - 1) << 2) |
    (CODE128_PATTERNS[p + 5] - 1);
  CODE128_FAST_LUT[key] = c;
}

// R3 (`checksumRepair`): modular inverses mod 103 (103 is prime, so every position weight 1..102 is invertible)
const INV_MOD_103 = new Uint8Array(103);
for (let a = 1; a < 103; a++) {
  for (let b = 1; b < 103; b++) {
    if (((a * b) % 103) === 1) { INV_MOD_103[a] = b; break; }
  }
}
export const REPAIR_WEAK_Q10 = 640;     // symbol confidence below this counts as "weak" (clean reads sit at ~900+)
export const REPAIR_SINGLE_RANK = 3;    // single-erasure: the solved symbol must be one of the 3 nearest templates of the bars
export const REPAIR_LIST_K = 3;         // list decode tries the K nearest templates for each of the two weak symbols
export const REPAIR_MAX_PER_FRAME = 8;  // repair attempts per frame (budget reset by processFrame / processFrameMulti)
const REPAIR_MAX_ERR_Q8 = 680;          // same per-symbol error bound the plain decoder accepts (MAX_CHAR_ERR_Q8)

/**
 * Pre-allocated scratch state for single-scanline Code 128 decoding (all integers).
 */
export function createCode128State() {
  return {
    flags: 0,
    cribMatched: 0,
    cribModulePxQ8: 0,
    cribStartPxQ8: 0,
    cribErrQ8: 0,
    cribDir: 0,

    // H6 telemetry counters (pure int32, zero allocations)
    cribFastAttempts: 0,
    cribFastSuccess: 0,
    cribFastFallbacks: 0,
    cribSymbolsFast: 0,
    cribSymbolsFull: 0,

    workSymbols: new Uint8Array(MAX_CODE128_SYMBOLS),
    workConfsQ10: new Int32Array(MAX_CODE128_SYMBOLS),
    // R3 (`checksumRepair`): per-symbol width-normalised runs (Q8 modules, 6 per symbol) kept for re-ranking templates,
    // plus the repair scratch, tag of the current decode and cumulative counters (all pre-allocated ints)
    workNormQ8: new Int16Array(MAX_CODE128_SYMBOLS * 6),
    repairErrQ8: new Int32Array(103),
    repairCandA: new Uint8Array(REPAIR_LIST_K),
    repairCandB: new Uint8Array(REPAIR_LIST_K),
    repairCandErrA: new Int32Array(REPAIR_LIST_K),
    repairCandErrB: new Int32Array(REPAIR_LIST_K),
    minConfQ10: 1024,   // weakest symbol confidence of the last decode that passed Mod-103 (set only when `checksumRepair` is on)
    repairErrSumQ8: 0,  // template error (Q8) of the repaired symbol(s) of the last accepted repair
    repaired: 0,        // 0 plain, 1 single-erasure solve, 2 list decode (tag of the last decode)
    repairPos0: -1,     // symbol index changed by the repair (-1 none)
    repairPos1: -1,
    repairBudget: REPAIR_MAX_PER_FRAME,
    repairAttempted: 0, // a solve ran (1-2 weak symbols, budget left)
    repairAccepted: 0,  // exactly one candidate passed every guard
    repairAmbiguous: 0, // list decode found more than one passing combination
    repairRejected: 0,  // no candidate passed (unsupported by the bars, bad payload, or prefix crib failed)
    repairSkipped: 0,   // checksum failed but 0 or 3+ weak symbols, weak Start, or the per-frame cap was hit

    // GR (`gapRepair`): logical run copy, trusted forward/backward symbols, edited gap and candidate scratch + counters
    gapRunsQ8: new Int32Array(GAP_MAX_RUNS),
    gapBar: new Uint8Array(GAP_MAX_RUNS),
    gapFSym: new Uint8Array(GAP_MAX_SYMS + 2),
    gapFW: new Int32Array(GAP_MAX_SYMS + 2),
    gapBSym: new Uint8Array(GAP_MAX_SYMS + 2),
    gapBW: new Int32Array(GAP_MAX_SYMS + 2),
    gapEd: new Int32Array(16),
    gapSeq: new Uint8Array(MAX_CODE128_SYMBOLS),
    gapBestSym: new Uint8Array(MAX_CODE128_SYMBOLS),
    gapCode: 0, gapErr: 0, gapPasses: 0, gapCands: 0, gapCapped: 0, gapBestErr: 0, gapBestF: 0, gapBestM: 0, gapN: 0,
    gapEdits: 0, gapRunA: 0, gapRunB: 0, gapSpanLo: 0, gapSpanHi: 0,
    gapBudget: GAP_MAX_PER_FRAME,
    gapAttempted: 0,    // a Start B + Stop pair with a run-count fault (+-2/+-4 runs) reached edit enumeration
    gapAccepted: 0,     // exactly one distinct edited sequence passed Mod-103 + tsX crib
    gapAmbiguous: 0,    // two or more distinct sequences passed (or the candidate cap cut enumeration short)
    gapRejected: 0,     // no edited sequence passed
    gapSkipped: 0,      // a fault was found but the per-frame budget was spent
    gapCandsTotal: 0,   // edited-gap evaluations since start (cost telemetry)

    // TB (`twoBanks`): best trusted prefix / suffix of the current scanline (logical Start-first order) and the
    // per-detection banks they are moved into, the stitch scratch and cumulative counters (all pre-allocated)
    tbLPreLen: 0, tbLPreErr: 0, tbLPrePosQ8: 0, tbLPreDir: 0, tbLPreModQ8: 0, tbLPreN3: 0,
    tbLPreSym: new Uint8Array(TB_MAX_SYMS),
    tbLPreTop3: new Uint8Array(REPAIR_LIST_K),
    tbLSufLen: 0, tbLSufErr: 0, tbLSufPosQ8: 0, tbLSufDir: 0, tbLSufModQ8: 0, tbLSufN3: 0,
    tbLSufSym: new Uint8Array(TB_MAX_SYMS),
    tbLSufTop3: new Uint8Array(REPAIR_LIST_K),
    tbCandErr: new Int32Array(REPAIR_LIST_K),
    tbPreCount: 0,
    tbPreLine: new Int8Array(TB_MAX_BANKS),
    tbPreLen: new Uint8Array(TB_MAX_BANKS),
    tbPreSym: new Uint8Array(TB_MAX_BANKS * TB_MAX_SYMS),
    tbPreN3: new Uint8Array(TB_MAX_BANKS),
    tbPreTop3: new Uint8Array(TB_MAX_BANKS * REPAIR_LIST_K),
    tbPreX: new Float32Array(TB_MAX_BANKS), tbPreY: new Float32Array(TB_MAX_BANKS),
    tbPreUX: new Float32Array(TB_MAX_BANKS), tbPreUY: new Float32Array(TB_MAX_BANKS),
    tbPreMod: new Float32Array(TB_MAX_BANKS),
    tbPreBad: new Uint8Array(TB_MAX_BANKS),
    tbSufCount: 0,
    tbSufLine: new Int8Array(TB_MAX_BANKS),
    tbSufLen: new Uint8Array(TB_MAX_BANKS),
    tbSufSym: new Uint8Array(TB_MAX_BANKS * TB_MAX_SYMS), // [k] = symbol k places before Stop (k = 0 is the check)
    tbSufN3: new Uint8Array(TB_MAX_BANKS),
    tbSufTop3: new Uint8Array(TB_MAX_BANKS * REPAIR_LIST_K),
    tbSufX: new Float32Array(TB_MAX_BANKS), tbSufY: new Float32Array(TB_MAX_BANKS),
    tbSufUX: new Float32Array(TB_MAX_BANKS), tbSufUY: new Float32Array(TB_MAX_BANKS),
    tbSufMod: new Float32Array(TB_MAX_BANKS),
    tbSufBad: new Uint8Array(TB_MAX_BANKS),
    tbSeq: new Uint8Array(MAX_CODE128_SYMBOLS),
    tbPassCount: 0,
    tbPassPre: new Uint8Array(TB_MAX_PASSES),
    tbPassSuf: new Uint8Array(TB_MAX_PASSES),
    tbPassN: new Uint8Array(TB_MAX_PASSES),
    tbPassSeam: new Int8Array(TB_MAX_PASSES),
    tbPassErase: new Int8Array(TB_MAX_PASSES),
    tbPassSym: new Uint8Array(TB_MAX_PASSES * TB_MAX_SYMS),
    tbOutCount: 0,       // accepted stitch: passing pairs kept in tbOutPre/tbOutSuf (bank indices), symbols in `symbols`
    tbOutPre: new Uint8Array(TB_MAX_PASSES),
    tbOutSuf: new Uint8Array(TB_MAX_PASSES),
    tbOutSeam: new Int8Array(TB_MAX_PASSES),
    tbOutErase: new Int8Array(TB_MAX_PASSES),
    // TB lazy banking: failed run sets are only copied here; the half-decode runs when the detection ends with no read
    tbDefCount: 0,       // sets copied (incl. the current scanline's, not yet committed)
    tbDefCommitted: 0,   // sets of scanlines that read nothing (the only ones a flush looks at)
    tbDefPool: 0,        // pool runs used / used by committed sets
    tbDefPoolCommitted: 0,
    tbDefLine: new Int8Array(TB_DEFER_MAX_SETS),
    tbDefOff: new Int32Array(TB_DEFER_MAX_SETS),
    tbDefRc: new Int16Array(TB_DEFER_MAX_SETS),
    tbDefOrigin: new Int32Array(TB_DEFER_MAX_SETS),
    tbWin: new Int32Array(26),
    tbDefRuns: new Int32Array(TB_DEFER_POOL_RUNS),
    tbDefBar: new Uint8Array(TB_DEFER_POOL_RUNS),
    tbLineSx: new Float64Array(TB_MAX_BANKS), tbLineSy: new Float64Array(TB_MAX_BANKS),
    tbLineStX: new Float64Array(TB_MAX_BANKS), tbLineStY: new Float64Array(TB_MAX_BANKS),
    tbBudget: TB_MAX_PER_FRAME,
    tbHarvestBudget: TB_MAX_HARVEST_PER_FRAME,
    tbScanBudget: TB_MAX_SCAN_PER_FRAME,
    tbScanCapped: 0,     // deferred sets left unexamined because the per-frame pre-check budget was spent
    tbDeferred: 0,       // failed run sets copied for a possible later half-decode (cheap)
    tbDeferDropped: 0,   // ... that did not fit the per-detection set / pool caps
    tbDiscarded: 0,      // deferred sets never decoded because the detection read (or the stitch did not run)
    tbPrechecked: 0,     // deferred sets scanned for a Start B + tsX / Stop anchor at flush time
    tbNoAnchor: 0,       // ... that had neither (no half-decode, no bank)
    tbHarvested: 0,      // run sets half-decoded for a trusted prefix / suffix (<= TB_MAX_HARVEST_PER_FRAME per frame)
    tbPreBanked: 0,      // prefix banks stored (Start B + tsX crib + trusted symbols)
    tbSufBanked: 0,      // suffix banks stored (Stop + trusted symbols incl. check)
    tbAttempted: 0,      // a detection with >= 1 prefix and >= 1 suffix bank on different lines reached pairing
    tbAccepted: 0,       // exactly one distinct stitched payload passed every guard
    tbAmbiguous: 0,      // two or more distinct stitched payloads passed (all rejected)
    tbRejected: 0,       // no pairing passed (no coverage, overlap disagreement, geometry, Mod-103 or crib)
    tbSkipped: 0,        // the per-frame stitch budget was spent
    tbConflicts: 0,      // geometrically consistent pairs whose overlap disagreed (vetoes both banks)
    tbPairsTried: 0,     // prefix x suffix pairings evaluated (cost telemetry)

    symbols: new Uint8Array(MAX_CODE128_SYMBOLS),
    symbolConfsQ10: new Int32Array(MAX_CODE128_SYMBOLS),
    symbolCount: 0,
    checksumOk: 0,
    stopFound: 0,
    avgConfidenceQ10: 0,

    payloadBytes: new Uint8Array(MAX_CODE128_PAYLOAD),
    payloadLen: 0,

    // Pre-allocated multi-hit bank for scanlines crossing multiple stacked barcodes
    hitCount: 0,
    hitPayloads: new Uint8Array(MAX_LINE_HITS * MAX_CODE128_PAYLOAD),
    hitPayloadLens: new Uint16Array(MAX_LINE_HITS),
    hitSymbols: new Uint8Array(MAX_LINE_HITS * MAX_CODE128_SYMBOLS),
    hitSymbolCounts: new Uint8Array(MAX_LINE_HITS),
    hitMinConf: new Uint16Array(MAX_LINE_HITS),
    hitRepaired: new Uint8Array(MAX_LINE_HITS),
    hitRepairPos0: new Int8Array(MAX_LINE_HITS),
    hitRepairPos1: new Int8Array(MAX_LINE_HITS),
    hitStartPx: new Float32Array(MAX_LINE_HITS),
    hitEndPx: new Float32Array(MAX_LINE_HITS),
    prefixPosQ8: new Int32Array(514),
    // B8 part 2: run indices (start pattern .. end of Stop) of the last single-hit decode, write-only
    spanRunA: 0,
    spanRunB: 0,

    // BL3 (`matchFilter`): shared matched-filter seed & Stop correlation quality (zero-alloc)
    mfValid: 0,
    mfStartPosQ8: 0,
    mfStopPosQ8: 0,
    mfStartScore: 0,
    mfStopScore: 0,
    mfTsxScore: 0,
    mfDir: 0,
    mfScaleQ8: 0,
    mfRunOriginQ8: 0,
    mfLineLen: 0,
    mfStopCorr: null,
    lastStopCorrQ10: 0,
  };
}

/**
 * Verifies Code 128 Modulo 103 mathematical checksum on `symbols[0..count-1]`.
 */
export function verifyCode128Checksum(symbols, count) {
  if (count < 3) return 0;
  const startSym = symbols[0];
  if (startSym !== CODE128_START_A && startSym !== CODE128_START_B && startSym !== CODE128_START_C) {
    return 0;
  }
  let sum = startSym | 0;
  const dataEnd = (count - 1) | 0;
  for (let i = 1; i < dataEnd; i++) {
    sum = (sum + Math.imul(i, symbols[i])) | 0;
  }
  return (sum % 103) === symbols[dataEnd] ? 1 : 0;
}

/**
 * Converts a checksum-validated Code 128 symbol sequence `symbols[0..count-1]`
 * into raw ASCII bytes inside pre-allocated `outBytes`.
 */
export function decodeCode128SymbolsToBytes(symbols, count, outBytes) {
  if (count < 3) return 0;
  const startSym = symbols[0];
  let mode = 0;
  if (startSym === CODE128_START_A) mode = 1;
  else if (startSym === CODE128_START_B) mode = 2;
  else if (startSym === CODE128_START_C) mode = 3;
  else return 0;

  const dataEnd = (count - 1) | 0;
  const maxOut = outBytes.length | 0;
  let outLen = 0;
  let shiftNext = 0;

  for (let i = 1; i < dataEnd; i++) {
    const sym = symbols[i];
    if (sym > 102) return 0;

    const curMode = shiftNext !== 0 ? (mode === 1 ? 2 : 1) : mode;
    shiftNext = 0;

    if (curMode === 3) {
      if (sym < 100) {
        if (outLen + 2 > maxOut) return 0;
        const tens = (sym / 10) | 0;
        const ones = (sym - Math.imul(tens, 10)) | 0;
        outBytes[outLen++] = (48 + tens) | 0;
        outBytes[outLen++] = (48 + ones) | 0;
      } else if (sym === CODE128_CODE_B) {
        mode = 2;
      } else if (sym === CODE128_CODE_A) {
        mode = 1;
      } else if (sym === CODE128_FNC1) {
        // GS1 FNC1
      } else {
        return 0;
      }
    } else if (curMode === 2) {
      if (sym <= 94) {
        if (outLen >= maxOut) return 0;
        outBytes[outLen++] = (sym + 32) | 0;
      } else if (sym === 95) {
        if (outLen >= maxOut) return 0;
        outBytes[outLen++] = 127;
      } else if (sym === CODE128_SHIFT) {
        shiftNext = 1;
      } else if (sym === CODE128_CODE_C) {
        mode = 3;
      } else if (sym === CODE128_CODE_A) {
        mode = 1;
      } else if (sym === CODE128_FNC1 || sym === CODE128_FNC2 || sym === CODE128_FNC3) {
        // Control function code
      } else {
        return 0;
      }
    } else {
      if (sym <= 63) {
        if (outLen >= maxOut) return 0;
        outBytes[outLen++] = (sym + 32) | 0;
      } else if (sym <= 95) {
        if (outLen >= maxOut) return 0;
        outBytes[outLen++] = (sym - 64) | 0;
      } else if (sym === CODE128_SHIFT) {
        shiftNext = 1;
      } else if (sym === CODE128_CODE_C) {
        mode = 3;
      } else if (sym === CODE128_CODE_B) {
        mode = 2;
      } else if (sym === CODE128_FNC1 || sym === CODE128_FNC2 || sym === CODE128_FNC3) {
        // Control function code
      } else {
        return 0;
      }
    }
  }

  return outLen;
}

/**
 * R3 (`checksumRepair`): per-symbol template error (same metric as the plain decoder) of every code 0..102 against
 * the stored width-normalised runs of symbol `idx`, written to `state.repairErrQ8`.
 */
function repairRankSymbol(state, idx) {
  const norm = state.workNormQ8;
  const errOut = state.repairErrQ8;
  const patQ8 = CODE128_PATTERNS_Q8;
  const eQ8 = CODE128_E_SUMS_Q8;
  const b = Math.imul(idx, 6);
  const cn0 = norm[b], cn1 = norm[b + 1], cn2 = norm[b + 2], cn3 = norm[b + 3], cn4 = norm[b + 4], cn5 = norm[b + 5];
  const ce0 = (cn0 + cn1) | 0, ce1 = (cn1 + cn2) | 0, ce2 = (cn2 + cn3) | 0, ce3 = (cn3 + cn4) | 0;
  for (let code = 0; code < 103; code++) {
    const p = Math.imul(code, 6);
    const ep = code << 2;
    let d = (ce0 - eQ8[ep]) | 0;
    let err = d < 0 ? -d : d;
    d = (ce1 - eQ8[ep + 1]) | 0; err = (err + (d < 0 ? -d : d)) | 0;
    d = (ce2 - eQ8[ep + 2]) | 0; err = (err + (d < 0 ? -d : d)) | 0;
    d = (ce3 - eQ8[ep + 3]) | 0; err = (err + (d < 0 ? -d : d)) | 0;
    let ind = 0;
    d = (cn0 - patQ8[p]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
    d = (cn1 - patQ8[p + 1]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
    d = (cn2 - patQ8[p + 2]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
    d = (cn3 - patQ8[p + 3]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
    d = (cn4 - patQ8[p + 4]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
    d = (cn5 - patQ8[p + 5]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
    errOut[code] = (err + ((Math.imul(ind, 115) >> 8) | 0)) | 0;
  }
}

/** True when `sym` is Start B + 't','s','X' (the FC tote prefix crib). */
function repairHasTsxCrib(sym) {
  return sym[0] === CODE128_START_B && sym[1] === 84 && sym[2] === 83 && sym[3] === 56;
}

/** Fills `out[0..K)` with the K lowest-error template codes (error <= bound) from `errArr`; returns the count. */
function repairTopK(errArr, out, outErr, bound) {
  let n = 0;
  for (let k = 0; k < REPAIR_LIST_K; k++) {
    let best = -1;
    let bestE = 0x7fffffff;
    for (let code = 0; code < 103; code++) {
      const e = errArr[code] | 0;
      if (e >= bestE || e > bound) continue;
      let used = 0;
      for (let j = 0; j < n; j++) if (out[j] === code) { used = 1; break; }
      if (used === 1) continue;
      best = code;
      bestE = e;
    }
    if (best < 0) break;
    outErr[n] = bestE;
    out[n++] = best;
  }
  return n;
}

/**
 * R3 (`checksumRepair`): tries to repair a Stop-anchored read whose Mod-103 checksum failed.
 *  - exactly 1 weak symbol (data or check): solve it exactly mod 103; accept only when the solved value is one of the
 *    3 nearest templates of the measured widths and within the plain decoder's per-symbol error bound;
 *  - exactly 2 weak symbols: try the 3 nearest templates of each (9 combinations); accept only if exactly ONE passes;
 *  - never touches Start/Stop; 3+ weak symbols, a weak Start, or an exhausted per-frame budget are skipped;
 *  - list decode always requires the tsX crib; single solve requires it when `requirePrefixStrict` is on.
 * On success `workSymbols` holds the repaired symbols and `state.repaired/repairPos0/repairPos1` are set.
 * Pure int arithmetic, zero allocations.
 *
 * @returns {number} 0 not repaired, 1 single-erasure, 2 list decode
 */
function repairChecksumRead(state, symCount) {
  const sym = state.workSymbols;
  const conf = state.workConfsQ10;
  const n = symCount | 0;
  let w0 = -1;
  let w1 = -1;
  let weak = 0;
  for (let k = 1; k < n; k++) {
    if (conf[k] < REPAIR_WEAK_Q10) {
      if (weak === 0) w0 = k; else if (weak === 1) w1 = k;
      weak++;
    }
  }
  if (weak === 0 || weak > 2 || conf[0] < REPAIR_WEAK_Q10 || state.repairBudget <= 0) {
    state.repairSkipped = (state.repairSkipped + 1) | 0;
    return 0;
  }
  state.repairBudget = (state.repairBudget - 1) | 0;
  state.repairAttempted = (state.repairAttempted + 1) | 0;
  const strict = (state.flags & FLAG_REQUIRE_PREFIX_STRICT) !== 0;
  const last = (n - 1) | 0;

  if (weak === 1) {
    let sum = sym[0] | 0;
    for (let i = 1; i < last; i++) sum = (sum + Math.imul(i, sym[i])) | 0;
    sum = sum % 103;
    let solved;
    if (w0 === last) {
      solved = sum;
    } else {
      let delta = ((sym[last] - sum) % 103);
      if (delta < 0) delta += 103;
      solved = (sym[w0] + Math.imul(delta, INV_MOD_103[w0])) % 103;
    }
    repairRankSymbol(state, w0);
    const e = state.repairErrQ8;
    let rank = 0;
    for (let c = 0; c < 103; c++) if (e[c] < e[solved]) rank++;
    if (rank >= REPAIR_SINGLE_RANK || e[solved] > REPAIR_MAX_ERR_Q8) {
      state.repairRejected = (state.repairRejected + 1) | 0;
      return 0;
    }
    const orig = sym[w0];
    sym[w0] = solved;
    if (verifyCode128Checksum(sym, n) !== 1 || (strict && !repairHasTsxCrib(sym))) {
      sym[w0] = orig;
      state.repairRejected = (state.repairRejected + 1) | 0;
      return 0;
    }
    state.repairAccepted = (state.repairAccepted + 1) | 0;
    state.repaired = 1;
    state.repairErrSumQ8 = e[solved];
    state.repairPos0 = w0;
    state.repairPos1 = -1;
    return 1;
  }

  // Two weak symbols: unique top-K list decode (tsX crib mandatory)
  const candA = state.repairCandA;
  const candB = state.repairCandB;
  repairRankSymbol(state, w0);
  const nA = repairTopK(state.repairErrQ8, candA, state.repairCandErrA, REPAIR_MAX_ERR_Q8);
  repairRankSymbol(state, w1);
  const nB = repairTopK(state.repairErrQ8, candB, state.repairCandErrB, REPAIR_MAX_ERR_Q8);
  const o0 = sym[w0];
  const o1 = sym[w1];
  let passes = 0;
  let f0 = 0;
  let f1 = 0;
  let fe = 0;
  for (let a = 0; a < nA; a++) {
    for (let b = 0; b < nB; b++) {
      sym[w0] = candA[a];
      sym[w1] = candB[b];
      if (verifyCode128Checksum(sym, n) === 1 && repairHasTsxCrib(sym)) {
        passes++;
        f0 = candA[a];
        f1 = candB[b];
        fe = (state.repairCandErrA[a] + state.repairCandErrB[b]) | 0;
      }
    }
  }
  if (passes === 1) {
    sym[w0] = f0;
    sym[w1] = f1;
    state.repairAccepted = (state.repairAccepted + 1) | 0;
    state.repaired = 2;
    state.repairErrSumQ8 = fe;
    state.repairPos0 = f0 !== o0 ? w0 : -1;
    state.repairPos1 = f1 !== o1 ? w1 : -1;
    if (state.repairPos0 < 0) { state.repairPos0 = state.repairPos1; state.repairPos1 = -1; }
    return 2;
  }
  sym[w0] = o0;
  sym[w1] = o1;
  if (passes > 1) state.repairAmbiguous = (state.repairAmbiguous + 1) | 0;
  else state.repairRejected = (state.repairRejected + 1) | 0;
  return 0;
}

// GR (`gapRepair`): bidirectional gap re-segmentation for split / merged / spurious runs.
// A split bar (or a spurious thin run) adds 2 runs and a lost thin space removes 2, so every 6-run symbol after the
// fault is misaligned and the plain decoder never reaches a valid Stop. Decode forward from Start B and backward from
// Stop while each symbol is trustworthy, confine the fault to the gap between them using the known tote symbol count,
// and re-segment only the gap runs with at most GAP_MAX_EDITS same-direction edits (merge3 = fold a thin run into its
// two neighbours, split3 = re-insert a lost 1-module run) so the gap holds exactly 6 runs per missing symbol.
// Mod-103 + tsX crib + "exactly one distinct passing fix" decide. Result tag 3; never earns the 1-line fast lock.
export const GAP_MIN_SYMS = 12;         // Start + 10..12 data + check (tsX07wz7py1 = 13 symbols, tsX41A00013B = 14)
export const GAP_MAX_SYMS = 14;
export const GAP_MAX_GAP_SYMS = 2;      // at most 2 symbols are re-segmented
export const GAP_MAX_EDITS = 2;         // at most 2 run edits (each +-2 runs), all the same direction
export const GAP_MAX_BACKOFF = 2;       // trusted forward/backward runs may each be shortened by up to 2 symbols
export const GAP_MAX_CANDS = 192;       // edited-gap evaluations per attempt (hard cost cap)
export const GAP_MAX_PER_FRAME = 4;     // attempts per frame (budget reset by processFrame / processFrameMulti)
export const GAP_MAX_RUNS = 520;
const GAP_TRUST_ERR_Q8 = 520;           // trusted forward/backward symbols: tighter than the plain 680 bound
const GAP_SYM_ERR_Q8 = 600;             // each re-segmented gap symbol must match its template this well
const GAP_SUM_ERR_Q8 = 600;             // ... and the whole gap (1-2 symbols) together
const GAP_START_ERR_Q8 = 560;
const GAP_STOP_ERR_Q8 = 640;
const STOP_RUNS_Q8 = new Int16Array([512, 768, 768, 256, 256, 256, 512]);

/** Template scorer (same metric as the plain decoder) of the 6 runs at `off` against codes lo..hi; sets state.gapCode/gapErr. */
function gapScoreGroup(state, runs, off, lo, hi) {
  const patQ8 = CODE128_PATTERNS_Q8;
  const eQ8 = CODE128_E_SUMS_Q8;
  const c0 = runs[off] | 0, c1 = runs[off + 1] | 0, c2 = runs[off + 2] | 0;
  const c3 = runs[off + 3] | 0, c4 = runs[off + 4] | 0, c5 = runs[off + 5] | 0;
  const s = (c0 + c1 + c2 + c3 + c4 + c5) | 0;
  state.gapErr = 999999;
  if (s <= 0) return;
  const h = s >> 1;
  const n0 = ((Math.imul(c0, 2816) + h) / s) | 0, n1 = ((Math.imul(c1, 2816) + h) / s) | 0;
  const n2 = ((Math.imul(c2, 2816) + h) / s) | 0, n3 = ((Math.imul(c3, 2816) + h) / s) | 0;
  const n4 = ((Math.imul(c4, 2816) + h) / s) | 0, n5 = ((Math.imul(c5, 2816) + h) / s) | 0;
  const e0 = (n0 + n1) | 0, e1 = (n1 + n2) | 0, e2 = (n2 + n3) | 0, e3 = (n3 + n4) | 0;
  let bestCode = 0;
  let bestErr = 999999;
  for (let code = lo; code <= hi; code++) {
    const p = Math.imul(code, 6);
    const ep = code << 2;
    let d = (e0 - eQ8[ep]) | 0;
    let err = d < 0 ? -d : d;
    d = (e1 - eQ8[ep + 1]) | 0; err = (err + (d < 0 ? -d : d)) | 0;
    d = (e2 - eQ8[ep + 2]) | 0; err = (err + (d < 0 ? -d : d)) | 0;
    d = (e3 - eQ8[ep + 3]) | 0; err = (err + (d < 0 ? -d : d)) | 0;
    if (err >= bestErr) continue;
    let ind = 0;
    d = (n0 - patQ8[p]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
    d = (n1 - patQ8[p + 1]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
    d = (n2 - patQ8[p + 2]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
    d = (n3 - patQ8[p + 3]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
    d = (n4 - patQ8[p + 4]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
    d = (n5 - patQ8[p + 5]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
    const tot = (err + ((Math.imul(ind, 115) >> 8) | 0)) | 0;
    if (tot < bestErr) { bestErr = tot; bestCode = code; }
  }
  state.gapCode = bestCode;
  state.gapErr = bestErr;
}

/** Stop [2,3,3,1,1,1,2] error of the 7 runs at `off` (same metric as the plain decoder). */
function gapStopErr(runs, off, stopSum) {
  const hs = stopSum >> 1;
  let sErr = 0;
  let sInd = 0;
  let prev = 0;
  for (let k = 0; k < 7; k++) {
    const nk = ((Math.imul(runs[off + k], 3328) + hs) / stopSum) | 0;
    let d = (nk - STOP_RUNS_Q8[k]) | 0;
    sInd = (sInd + (d < 0 ? -d : d)) | 0;
    if (k > 0) {
      d = ((prev + nk) - (STOP_RUNS_Q8[k - 1] + STOP_RUNS_Q8[k])) | 0;
      sErr = (sErr + (d < 0 ? -d : d)) | 0;
    }
    prev = nk;
  }
  return (sErr + ((Math.imul(sInd, 115) >> 8) | 0)) | 0;
}

/**
 * Scores the edited gap `state.gapEd[0..6m)` as m symbols and, when every symbol passes the width and template
 * bounds, assembles forward[0..f) + gap + backward[b-1..0] and checks Mod-103 + tsX crib. Distinct passing sequences
 * are counted in state.gapPasses (the first one is kept in state.gapBestSym). Returns 1 when this candidate passed.
 */
function gapEvalCandidate(state, f, b, m, n, expCharW) {
  const ed = state.gapEd;
  const seq = state.gapSeq;
  const minW = (Math.imul(expCharW, 205) >> 8) | 0; // 0.80x
  const maxW = (Math.imul(expCharW, 320) >> 8) | 0; // 1.25x
  let errSum = 0;
  for (let k = 0; k < m; k++) {
    const o = Math.imul(k, 6);
    const s = (ed[o] + ed[o + 1] + ed[o + 2] + ed[o + 3] + ed[o + 4] + ed[o + 5]) | 0;
    if (s < minW || s > maxW) return 0;
    gapScoreGroup(state, ed, o, 0, 102);
    if (state.gapErr > GAP_SYM_ERR_Q8) return 0;
    seq[(f + k) | 0] = state.gapCode;
    errSum = (errSum + state.gapErr) | 0;
  }
  if (errSum > GAP_SUM_ERR_Q8) return 0;
  for (let k = 0; k < f; k++) seq[k] = state.gapFSym[k];
  for (let k = 0; k < b; k++) seq[(n - 1 - k) | 0] = state.gapBSym[k];
  if (verifyCode128Checksum(seq, n) !== 1 || !repairHasTsxCrib(seq)) return 0;
  const best = state.gapBestSym;
  if (state.gapPasses === 0) {
    for (let k = 0; k < n; k++) best[k] = seq[k];
    state.gapPasses = 1;
    state.gapBestErr = errSum;
    state.gapBestF = f;
    state.gapBestM = m;
    return 1;
  }
  for (let k = 0; k < n; k++) {
    if (best[k] !== seq[k]) { state.gapPasses = (state.gapPasses + 1) | 0; return 1; }
  }
  return 1; // same sequence reached through a different edit: not a new distinct fix
}

/** Copies gap runs [gs, ge) of `R` into state.gapEd, applying merge3 at p1/p2 (-1 = none). */
function gapBuildMerged(state, R, gs, ge, p1, p2) {
  const ed = state.gapEd;
  let w = 0;
  for (let r = gs; r < ge; r++) {
    if (w >= 16) return 0;
    if (r === p1 || r === p2) {
      ed[w++] = (R[r] + R[r + 1] + R[r + 2]) | 0;
      r = (r + 2) | 0;
    } else {
      ed[w++] = R[r];
    }
  }
  return w;
}

/** Copies gap runs [gs, ge) into state.gapEd, splitting run p1 at a1 modules and p2 at a2 modules (1-module insert). */
function gapBuildSplit(state, R, gs, ge, p1, a1, p2, a2, modQ8) {
  const ed = state.gapEd;
  let w = 0;
  for (let r = gs; r < ge; r++) {
    if (r === p1 || r === p2) {
      if (w + 3 > 16) return 0;
      const a = r === p1 ? a1 : a2;
      const left = Math.imul(a, modQ8) | 0;
      const rest = (R[r] - left - modQ8) | 0;
      if (rest < (modQ8 >> 1)) return 0;
      ed[w++] = left;
      ed[w++] = modQ8;
      ed[w++] = rest;
    } else {
      if (w >= 16) return 0;
      ed[w++] = R[r];
    }
  }
  return w;
}

/**
 * Enumerates the bounded edits of gap [gs, ge) (delta = runs - 6m in {+-2, +-4}) and evaluates each. Returns edits used.
 */
function gapTryGap(state, R, gs, ge, f, b, m, n, modQ8, expCharW) {
  const g = (ge - gs) | 0;
  const delta = (g - Math.imul(6, m)) | 0;
  const need = Math.imul(6, m);
  const thinMax = (Math.imul(modQ8, 410) >> 8) | 0; // 1.6 modules: a spurious / split-off run is thin
  if (delta === 2 || delta === 4) {
    for (let p1 = gs; p1 + 2 < ge; p1++) {
      if (R[p1 + 1] > thinMax) continue;
      if (delta === 2) {
        if (state.gapCands >= GAP_MAX_CANDS) { state.gapCapped = 1; return 1; }
        state.gapCands = (state.gapCands + 1) | 0;
        if (gapBuildMerged(state, R, gs, ge, p1, -1) === need) gapEvalCandidate(state, f, b, m, n, expCharW);
        continue;
      }
      for (let p2 = (p1 + 3) | 0; p2 + 2 < ge; p2++) {
        if (R[p2 + 1] > thinMax) continue;
        if (state.gapCands >= GAP_MAX_CANDS) { state.gapCapped = 1; return 2; }
        state.gapCands = (state.gapCands + 1) | 0;
        if (gapBuildMerged(state, R, gs, ge, p1, p2) === need) gapEvalCandidate(state, f, b, m, n, expCharW);
      }
    }
    return delta >> 1;
  }
  if (delta === -2 || delta === -4) {
    for (let p1 = gs; p1 < ge; p1++) {
      const W1 = ((R[p1] + (modQ8 >> 1)) / modQ8) | 0;
      if (W1 < 3) continue;
      for (let a1 = 1; a1 <= W1 - 2; a1++) {
        if (delta === -2) {
          if (state.gapCands >= GAP_MAX_CANDS) { state.gapCapped = 1; return 1; }
          state.gapCands = (state.gapCands + 1) | 0;
          if (gapBuildSplit(state, R, gs, ge, p1, a1, -1, 0, modQ8) === need) gapEvalCandidate(state, f, b, m, n, expCharW);
          continue;
        }
        for (let p2 = (p1 + 1) | 0; p2 < ge; p2++) {
          const W2 = ((R[p2] + (modQ8 >> 1)) / modQ8) | 0;
          if (W2 < 3) continue;
          for (let a2 = 1; a2 <= W2 - 2; a2++) {
            if (state.gapCands >= GAP_MAX_CANDS) { state.gapCapped = 1; return 2; }
            state.gapCands = (state.gapCands + 1) | 0;
            if (gapBuildSplit(state, R, gs, ge, p1, a1, p2, a2, modQ8) === need) gapEvalCandidate(state, f, b, m, n, expCharW);
          }
        }
      }
    }
    return (-delta) >> 1;
  }
  return 0;
}

/**
 * One direction of gap repair on the logical (Start-first) run copy state.gapRunsQ8[0..rc).
 * @returns {number} 1 accepted (state.gapBestSym holds the symbols), 0 otherwise
 */
function gapRepairLogical(state, rc) {
  const R = state.gapRunsQ8;
  const bar = state.gapBar;
  const fSym = state.gapFSym;
  const fW = state.gapFW;
  const bSym = state.gapBSym;
  const bW = state.gapBW;
  const minRuns = (Math.imul(6, GAP_MIN_SYMS) + 7 - 2 * GAP_MAX_EDITS) | 0;
  for (let i = 1; i + minRuns < rc; i++) {
    if (bar[i] !== 1) continue;
    const startSum = (R[i] + R[i + 1] + R[i + 2] + R[i + 3] + R[i + 4] + R[i + 5]) | 0;
    if (startSum < (11 << 8)) continue;
    if (R[i - 1] < ((Math.imul(startSum, 74) >> 8) | 0)) continue; // quiet zone before Start
    if (gapStartErrB(R, i, startSum) > GAP_START_ERR_Q8) continue;

    // (1) forward: Start B then symbols while each 6-run group keeps the width and matches a template well
    fSym[0] = CODE128_START_B;
    fW[0] = startSum;
    let F = 1;
    let cw = startSum;
    let cur = (i + 6) | 0;
    while (F < GAP_MAX_SYMS && cur + 6 <= rc) {
      const cs = (R[cur] + R[cur + 1] + R[cur + 2] + R[cur + 3] + R[cur + 4] + R[cur + 5]) | 0;
      if (cs < ((Math.imul(cw, 205) >> 8) | 0) || cs > ((Math.imul(cw, 320) >> 8) | 0)) break;
      gapScoreGroup(state, R, cur, 0, 102);
      if (state.gapErr > GAP_TRUST_ERR_Q8) break;
      fSym[F] = state.gapCode;
      cw = ((Math.imul(cw, 166) + Math.imul(cs, 90)) >> 8) | 0;
      fW[F] = cw;
      F++;
      cur = (cur + 6) | 0;
    }

    // (2) Stop: the first Stop (Start-side first) whose Start..Stop span fits GAP_MIN..MAX symbols of this scale
    const modStart = ((startSum + 5) / 11) | 0;
    let j = -1;
    let stopSum = 0;
    let span = 0;
    for (let r = i; r < i + 6 * GAP_MIN_SYMS - 12 && r < rc; r++) span = (span + R[r]) | 0;
    for (let s = (i + 6 * GAP_MIN_SYMS - 12) | 0; s + 7 <= rc; s++) {
      if (s > i + 6 * GAP_MAX_SYMS + 2 * GAP_MAX_EDITS) break;
      if (bar[s] !== 1 || ((s - i) & 1) !== 0) { span = (span + R[s]) | 0; continue; }
      const ss = (R[s] + R[s + 1] + R[s + 2] + R[s + 3] + R[s + 4] + R[s + 5] + R[s + 6]) | 0;
      const expStop = Math.imul(modStart, 13);
      if (ss >= ((Math.imul(expStop, 154) >> 8) | 0) && ss <= ((Math.imul(expStop, 410) >> 8) | 0) &&
          (s + 7 >= rc || R[s + 7] >= ((Math.imul(ss, 70) >> 8) | 0)) && // ~3.5-module trailing quiet zone
          gapStopErr(R, s, ss) <= GAP_STOP_ERR_Q8) {
        j = s;
        stopSum = ss;
        break;
      }
      span = (span + R[s]) | 0;
    }
    if (j < 0) continue;
    const runsIJ = (j - i) | 0;

    // (3) backward from Stop
    let B = 0;
    let bcw = ((Math.imul(stopSum, 11) + 6) / 13) | 0;
    let bcur = j;
    while (B < GAP_MAX_SYMS - 1 && bcur - 6 >= i + 6) {
      const o = (bcur - 6) | 0;
      const cs = (R[o] + R[o + 1] + R[o + 2] + R[o + 3] + R[o + 4] + R[o + 5]) | 0;
      if (cs < ((Math.imul(bcw, 205) >> 8) | 0) || cs > ((Math.imul(bcw, 320) >> 8) | 0)) break;
      gapScoreGroup(state, R, o, 0, 102);
      if (state.gapErr > GAP_TRUST_ERR_Q8) break;
      bSym[B] = state.gapCode;
      bcw = ((Math.imul(bcw, 166) + Math.imul(cs, 90)) >> 8) | 0;
      bW[B] = bcw;
      B++;
      bcur = o;
    }

    // (4) expected symbol count from the Start..Stop span at the average end scale
    const endCharW = B > 0 ? bW[B - 1] : ((Math.imul(stopSum, 11) + 6) / 13) | 0;
    const avgCharW = (fW[F - 1] + endCharW) >> 1;
    if (avgCharW <= 0) continue;
    const nQ8 = ((Math.imul(span >> 4, 256) / (avgCharW >> 4 || 1)) | 0);
    const n = (nQ8 + 128) >> 8;
    let nErr = (nQ8 - (n << 8)) | 0; if (nErr < 0) nErr = -nErr;
    if (n < GAP_MIN_SYMS || n > GAP_MAX_SYMS || nErr > 77) continue; // within 0.3 symbol (3.3 modules)
    let delta = (runsIJ - Math.imul(6, n)) | 0;
    let ad = delta < 0 ? -delta : delta;
    if (ad === 0 || ad > 2 * GAP_MAX_EDITS) continue; // not a run-count fault (R3 territory) or too broken

    if (state.gapBudget <= 0) { state.gapSkipped = (state.gapSkipped + 1) | 0; return 0; }
    state.gapBudget = (state.gapBudget - 1) | 0;
    state.gapAttempted = (state.gapAttempted + 1) | 0;
    state.gapPasses = 0;
    state.gapCands = 0;
    state.gapCapped = 0;
    state.gapN = n;

    // (5) gap placements: f trusted forward symbols (incl. Start), b trusted backward symbols (incl. check)
    let fMax = F < n ? F : n - 1;
    let bMax = B < n - 1 ? B : n - 1;
    for (let f = fMax; f >= 1 && f >= fMax - GAP_MAX_BACKOFF; f--) {
      for (let b = bMax; b >= 0 && b >= bMax - GAP_MAX_BACKOFF; b--) {
        const m = (n - f - b) | 0;
        if (m < 1 || m > GAP_MAX_GAP_SYMS) continue;
        const gs = (i + Math.imul(6, f)) | 0;
        const ge = (j - Math.imul(6, b)) | 0;
        const charW = (fW[f - 1] + (b > 0 ? bW[b - 1] : endCharW)) >> 1;
        const modQ8 = ((charW + 5) / 11) | 0;
        if (modQ8 < 128) continue;
        gapTryGap(state, R, gs, ge, f, b, m, n, modQ8, charW);
        if (state.gapPasses > 1 || state.gapCapped === 1) break;
      }
      if (state.gapPasses > 1 || state.gapCapped === 1) break;
    }
    state.gapCandsTotal = (state.gapCandsTotal + state.gapCands) | 0;
    if (state.gapPasses === 1 && state.gapCapped === 0) {
      state.gapEdits = ad >> 1;
      state.gapRunA = i;
      state.gapRunB = (j + 7) | 0;
      return 1;
    }
    if (state.gapPasses > 1 || state.gapCapped === 1) state.gapAmbiguous = (state.gapAmbiguous + 1) | 0;
    else state.gapRejected = (state.gapRejected + 1) | 0;
    return 0; // one attempt per direction
  }
  return 0;
}

/** Start B error of the 6 runs at `off` (sum `s`). */
function gapStartErrB(R, off, s) {
  const h = s >> 1;
  const p = CODE128_START_B * 6;
  const ep = CODE128_START_B << 2;
  const n0 = ((Math.imul(R[off], 2816) + h) / s) | 0, n1 = ((Math.imul(R[off + 1], 2816) + h) / s) | 0;
  const n2 = ((Math.imul(R[off + 2], 2816) + h) / s) | 0, n3 = ((Math.imul(R[off + 3], 2816) + h) / s) | 0;
  const n4 = ((Math.imul(R[off + 4], 2816) + h) / s) | 0, n5 = ((Math.imul(R[off + 5], 2816) + h) / s) | 0;
  const eQ8 = CODE128_E_SUMS_Q8;
  const patQ8 = CODE128_PATTERNS_Q8;
  let d = ((n0 + n1) - eQ8[ep]) | 0; let err = d < 0 ? -d : d;
  d = ((n1 + n2) - eQ8[ep + 1]) | 0; err = (err + (d < 0 ? -d : d)) | 0;
  d = ((n2 + n3) - eQ8[ep + 2]) | 0; err = (err + (d < 0 ? -d : d)) | 0;
  d = ((n3 + n4) - eQ8[ep + 3]) | 0; err = (err + (d < 0 ? -d : d)) | 0;
  let ind = 0;
  d = (n0 - patQ8[p]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
  d = (n1 - patQ8[p + 1]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
  d = (n2 - patQ8[p + 2]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
  d = (n3 - patQ8[p + 3]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
  d = (n4 - patQ8[p + 4]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
  d = (n5 - patQ8[p + 5]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
  return (err + ((Math.imul(ind, 115) >> 8) | 0)) | 0;
}

/**
 * GR (`gapRepair`): runs after the plain decode (both directions, incl. any `checksumRepair`) found no valid read.
 * Tries the Start-first orientation and the reversed one. On success fills the result fields exactly like a plain
 * Mod-103 read (symbols, payload, checksumOk, stopFound) with state.repaired = 3, repairPos0/1 = first/last gap symbol.
 * Pure int arithmetic, zero allocations (scratch pre-allocated in createCode128State).
 *
 * @returns {number} 1 repaired, 0 not
 */
export function gapRepairRuns(runWidthsQ8, runIsBar, runCount, state) {
  const rc = runCount | 0;
  if (rc < 6 * GAP_MIN_SYMS + 7 - 2 * GAP_MAX_EDITS || rc > GAP_MAX_RUNS) return 0;
  if (state.gapBudget <= 0) return 0;
  const R = state.gapRunsQ8;
  const bar = state.gapBar;
  for (let pass = 0; pass < 2; pass++) {
    if (pass === 0) {
      for (let k = 0; k < rc; k++) { R[k] = runWidthsQ8[k]; bar[k] = runIsBar[k]; }
    } else {
      for (let k = 0; k < rc; k++) { R[k] = runWidthsQ8[rc - 1 - k]; bar[k] = runIsBar[rc - 1 - k]; }
    }
    if (gapRepairLogical(state, rc) !== 1) continue;
    const n = state.gapN | 0;
    const payloadLen = decodeCode128SymbolsToBytes(state.gapBestSym, n, state.payloadBytes);
    if (payloadLen <= 0) { state.gapRejected = (state.gapRejected + 1) | 0; return 0; }
    const f = state.gapBestF | 0;
    const m = state.gapBestM | 0;
    for (let k = 0; k < n; k++) {
      state.symbols[k] = state.gapBestSym[k];
      state.symbolConfsQ10[k] = (k >= f && k < f + m) ? 512 : 900;
      state.workSymbols[k] = state.gapBestSym[k];
      state.workConfsQ10[k] = state.symbolConfsQ10[k];
    }
    state.symbolCount = n;
    state.checksumOk = 1;
    state.stopFound = 1;
    state.avgConfidenceQ10 = 512;
    state.payloadLen = payloadLen;
    state.minConfQ10 = 512;
    state.repaired = 3;
    state.repairErrSumQ8 = state.gapBestErr;
    state.repairPos0 = f;
    state.repairPos1 = m > 1 ? (f + m - 1) | 0 : -1;
    state.gapAccepted = (state.gapAccepted + 1) | 0;
    const a = state.gapRunA | 0;
    const b = state.gapRunB | 0;
    state.gapSpanLo = pass === 0 ? a : (rc - b) | 0;
    state.gapSpanHi = pass === 0 ? (b - 1) | 0 : (rc - 1 - a) | 0;
    return 1;
  }
  return 0;
}

// TB (`twoBanks`): cross-scanline stitching ("a bridge built from both banks").
// When glare, the frame edge or damage eats the back half of a label on one scanline and the front half on another,
// each line fails alone. Every failed scanline of a detection banks its trusted prefix (Start B + tsX crib + symbols
// that keep the width and match a template within GAP_TRUST_ERR_Q8) and/or its trusted suffix (Stop + symbols read
// backward incl. the check). Reversed lines are normalised to the logical Start-first order. A prefix bank and a suffix
// bank from DIFFERENT lines are paired when the lines are parallel with the same logical direction, the across-axis gap
// is small and the Start..Stop distance fixes the symbol count N (11N + 13 modules within TB_LEN_TOL_MODS). Every
// overlapping position must agree exactly (a disagreement vetoes both banks); abutting coverage is allowed; exactly one
// missing symbol may be solved by Mod-103 only if the solution is a top-3 template of a line that saw that position.
// Mod-103 + tsX crib + alphanumeric data + exactly one distinct passing payload decide. Result tag 4; never earns the
// 1-line fast lock and locks only with independent support (plain / R1 / R2 / GR vote, or a 2nd stitch from a disjoint
// pair of scanlines). Same frame, same detection only (no cross-frame carry). Zero per-frame allocations.
export const TB_MAX_SYMS = 16;
export const TB_MAX_BANKS = 16;               // >= MAX_SCANLINES (15)
export const TB_MAX_PASSES = 16;              // passing pairings kept per stitch attempt (later ones must match the first)
export const TB_MAX_PER_FRAME = 6;            // stitch attempts (detections paired) per frame
export const TB_MAX_HARVEST_PER_FRAME = 96;   // run sets half-decoded for banks per frame (cost cap; measured max 67 on the tapes)
export const TB_MAX_SCAN_PER_FRAME = 512;     // deferred run sets pre-checked per frame (cost cap; measured max 421 on the tapes)
export const TB_MIN_PREFIX = 4;               // Start B + 't' 's' 'X'
export const TB_MIN_SUFFIX = 2;               // check + >= 1 data symbol
export const TB_LEN_TOL_MODS = 4.5;           // Start..Stop distance must sit within 4.5 modules of 11N + 13 (unique N)
export const TB_ACROSS_MAX_MODS = 48;         // the two lines' anchors may sit at most ~bar height apart across the axis
export const TB_DEFER_MAX_SETS = 96;          // failed run sets kept (copied) per detection until the detection is known to have no read
export const TB_DEFER_POOL_RUNS = 16384;       // pooled run storage shared by those sets (a set that does not fit is dropped)
const TB_PARALLEL_DOT = 0.97;                 // logical directions within ~14 deg
const TB_STOP_ERR_Q8 = 560;                   // standalone Stop (no Start on the line vouches for its scale): tighter than GR
const TB_PRE_GAP_MIN_MOD_Q8 = 820;            // quiet zone before Start B: >= ~3.2 modules (same as GR's 74/256 of 11)

/** True for '0'-'9', 'A'-'Z', 'a'-'z' in Code Set B (FC tote ids are alphanumeric). */
function tbIsAlnum(sym) {
  return (sym >= 16 && sym <= 25) || (sym >= 33 && sym <= 58) || (sym >= 65 && sym <= 90);
}

/** Template error of every code 0..102 against the 6 logical runs at `off` (same metric as gapScoreGroup) -> repairErrQ8. */
function tbRankGroup(state, R, off) {
  const patQ8 = CODE128_PATTERNS_Q8;
  const eQ8 = CODE128_E_SUMS_Q8;
  const errOut = state.repairErrQ8;
  const c0 = R[off] | 0, c1 = R[off + 1] | 0, c2 = R[off + 2] | 0;
  const c3 = R[off + 3] | 0, c4 = R[off + 4] | 0, c5 = R[off + 5] | 0;
  const s = (c0 + c1 + c2 + c3 + c4 + c5) | 0;
  if (s <= 0) { for (let c = 0; c < 103; c++) errOut[c] = 999999; return; }
  const h = s >> 1;
  const n0 = ((Math.imul(c0, 2816) + h) / s) | 0, n1 = ((Math.imul(c1, 2816) + h) / s) | 0;
  const n2 = ((Math.imul(c2, 2816) + h) / s) | 0, n3 = ((Math.imul(c3, 2816) + h) / s) | 0;
  const n4 = ((Math.imul(c4, 2816) + h) / s) | 0, n5 = ((Math.imul(c5, 2816) + h) / s) | 0;
  const e0 = (n0 + n1) | 0, e1 = (n1 + n2) | 0, e2 = (n2 + n3) | 0, e3 = (n3 + n4) | 0;
  for (let code = 0; code < 103; code++) {
    const p = Math.imul(code, 6);
    const ep = code << 2;
    let d = (e0 - eQ8[ep]) | 0;
    let err = d < 0 ? -d : d;
    d = (e1 - eQ8[ep + 1]) | 0; err = (err + (d < 0 ? -d : d)) | 0;
    d = (e2 - eQ8[ep + 2]) | 0; err = (err + (d < 0 ? -d : d)) | 0;
    d = (e3 - eQ8[ep + 3]) | 0; err = (err + (d < 0 ? -d : d)) | 0;
    let ind = 0;
    d = (n0 - patQ8[p]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
    d = (n1 - patQ8[p + 1]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
    d = (n2 - patQ8[p + 2]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
    d = (n3 - patQ8[p + 3]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
    d = (n4 - patQ8[p + 4]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
    d = (n5 - patQ8[p + 5]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
    errOut[code] = (err + ((Math.imul(ind, 115) >> 8) | 0)) | 0;
  }
}

/**
 * One logical orientation of the bank harvest on state.gapRunsQ8[0..rc) (Start-first). Keeps the longest trusted
 * prefix / suffix of this scanline in state.tbLPre* / tbLSuf* with its anchor (logical Start leading edge / Stop
 * trailing edge) as a physical sample position (Q8) and the logical direction (+1 / -1).
 */
function tbHarvestLogical(state, rc, pass, originQ8, totalQ8, anchorMask) {
  const R = state.gapRunsQ8;
  const bar = state.gapBar;
  const fSym = state.gapFSym;
  // (1) trusted prefix: Start B (quiet zone before it) then symbols while each keeps the width and matches well
  let cum = 0;
  for (let i = 0; (anchorMask & 1) !== 0 && i + Math.imul(6, TB_MIN_PREFIX) <= rc; i++) {
    if (i > 0 && bar[i] === 1) {
      const startSum = (R[i] + R[i + 1] + R[i + 2] + R[i + 3] + R[i + 4] + R[i + 5]) | 0;
      if (startSum >= (11 << 8) && R[i - 1] >= ((Math.imul(startSum, 74) >> 8) | 0) &&
          gapStartErrB(R, i, startSum) <= GAP_START_ERR_Q8) {
        fSym[0] = CODE128_START_B;
        let F = 1;
        let cw = startSum;
        let cur = (i + 6) | 0;
        let errSum = 0;
        while (F < TB_MAX_SYMS && cur + 6 <= rc) {
          const cs = (R[cur] + R[cur + 1] + R[cur + 2] + R[cur + 3] + R[cur + 4] + R[cur + 5]) | 0;
          if (cs < ((Math.imul(cw, 205) >> 8) | 0) || cs > ((Math.imul(cw, 320) >> 8) | 0)) break;
          gapScoreGroup(state, R, cur, 0, 102);
          if (state.gapErr > GAP_TRUST_ERR_Q8) break;
          fSym[F] = state.gapCode;
          errSum = (errSum + state.gapErr) | 0;
          cw = ((Math.imul(cw, 166) + Math.imul(cs, 90)) >> 8) | 0;
          F++;
          cur = (cur + 6) | 0;
        }
        if (F >= TB_MIN_PREFIX && fSym[1] === 84 && fSym[2] === 83 && fSym[3] === 56 &&
            (F > state.tbLPreLen || (F === state.tbLPreLen && errSum < state.tbLPreErr))) {
          for (let k = 0; k < F; k++) state.tbLPreSym[k] = fSym[k];
          state.tbLPreLen = F;
          state.tbLPreErr = errSum;
          state.tbLPrePosQ8 = pass === 0 ? (originQ8 + cum) | 0 : (originQ8 + totalQ8 - cum) | 0;
          state.tbLPreDir = pass === 0 ? 1 : -1;
          state.tbLPreModQ8 = ((startSum + cw + 11) / 22) | 0;
          state.tbLPreN3 = 0;
          if (cur + 6 <= rc) {
            const cs = (R[cur] + R[cur + 1] + R[cur + 2] + R[cur + 3] + R[cur + 4] + R[cur + 5]) | 0;
            if (cs >= ((Math.imul(cw, 205) >> 8) | 0) && cs <= ((Math.imul(cw, 320) >> 8) | 0)) {
              tbRankGroup(state, R, cur);
              state.tbLPreN3 = repairTopK(state.repairErrQ8, state.tbLPreTop3, state.tbCandErr, REPAIR_MAX_ERR_Q8);
            }
          }
        }
      }
    }
    cum = (cum + R[i]) | 0;
  }

  // (2) trusted suffix: Stop (trailing quiet zone after it) then symbols backward (check first)
  const bSym = state.gapBSym;
  cum = 0;
  for (let s = 0; (anchorMask & 2) !== 0 && s + 7 < rc; s++) {
    if (s >= Math.imul(6, TB_MIN_SUFFIX) && bar[s] === 1) {
      const ss = (R[s] + R[s + 1] + R[s + 2] + R[s + 3] + R[s + 4] + R[s + 5] + R[s + 6]) | 0;
      if (ss >= (13 << 8) && R[s + 7] >= ((Math.imul(ss, 70) >> 8) | 0) && gapStopErr(R, s, ss) <= TB_STOP_ERR_Q8) {
        let B = 0;
        let bcw = ((Math.imul(ss, 11) + 6) / 13) | 0;
        const stopCw = bcw;
        let bcur = s;
        let errSum = 0;
        while (B < TB_MAX_SYMS && bcur - 6 >= 1) {
          const o = (bcur - 6) | 0;
          const cs = (R[o] + R[o + 1] + R[o + 2] + R[o + 3] + R[o + 4] + R[o + 5]) | 0;
          if (cs < ((Math.imul(bcw, 205) >> 8) | 0) || cs > ((Math.imul(bcw, 320) >> 8) | 0)) break;
          gapScoreGroup(state, R, o, 0, 102);
          if (state.gapErr > GAP_TRUST_ERR_Q8) break;
          bSym[B] = state.gapCode;
          errSum = (errSum + state.gapErr) | 0;
          bcw = ((Math.imul(bcw, 166) + Math.imul(cs, 90)) >> 8) | 0;
          B++;
          bcur = o;
        }
        if (B >= TB_MIN_SUFFIX && (B > state.tbLSufLen || (B === state.tbLSufLen && errSum < state.tbLSufErr))) {
          for (let k = 0; k < B; k++) state.tbLSufSym[k] = bSym[k];
          state.tbLSufLen = B;
          state.tbLSufErr = errSum;
          const endQ8 = (cum + ss) | 0; // logical position of the Stop's trailing edge
          state.tbLSufPosQ8 = pass === 0 ? (originQ8 + endQ8) | 0 : (originQ8 + totalQ8 - endQ8) | 0;
          state.tbLSufDir = pass === 0 ? 1 : -1;
          state.tbLSufModQ8 = ((stopCw + bcw + 11) / 22) | 0;
          state.tbLSufN3 = 0;
          if (bcur - 6 >= 1) {
            const o = (bcur - 6) | 0;
            const cs = (R[o] + R[o + 1] + R[o + 2] + R[o + 3] + R[o + 4] + R[o + 5]) | 0;
            if (cs >= ((Math.imul(bcw, 205) >> 8) | 0) && cs <= ((Math.imul(bcw, 320) >> 8) | 0)) {
              tbRankGroup(state, R, o);
              state.tbLSufN3 = repairTopK(state.repairErrQ8, state.tbLSufTop3, state.tbCandErr, REPAIR_MAX_ERR_Q8);
            }
          }
        }
      }
    }
    cum = (cum + R[s]) | 0;
  }
}

/** Error of one specific template `code` against the 6 runs at `off` (exactly gapScoreGroup's metric for that code). */
function tbCodeErr(R, off, code) {
  const c0 = R[off] | 0, c1 = R[off + 1] | 0, c2 = R[off + 2] | 0, c3 = R[off + 3] | 0, c4 = R[off + 4] | 0, c5 = R[off + 5] | 0;
  const s = (c0 + c1 + c2 + c3 + c4 + c5) | 0;
  if (s <= 0) return 999999;
  const h = s >> 1;
  const n0 = ((Math.imul(c0, 2816) + h) / s) | 0, n1 = ((Math.imul(c1, 2816) + h) / s) | 0;
  const n2 = ((Math.imul(c2, 2816) + h) / s) | 0, n3 = ((Math.imul(c3, 2816) + h) / s) | 0;
  const n4 = ((Math.imul(c4, 2816) + h) / s) | 0, n5 = ((Math.imul(c5, 2816) + h) / s) | 0;
  const p = Math.imul(code, 6);
  const ep = code << 2;
  const eQ8 = CODE128_E_SUMS_Q8;
  const patQ8 = CODE128_PATTERNS_Q8;
  let d = ((n0 + n1) - eQ8[ep]) | 0; let err = d < 0 ? -d : d;
  d = ((n1 + n2) - eQ8[ep + 1]) | 0; err = (err + (d < 0 ? -d : d)) | 0;
  d = ((n2 + n3) - eQ8[ep + 2]) | 0; err = (err + (d < 0 ? -d : d)) | 0;
  d = ((n3 + n4) - eQ8[ep + 3]) | 0; err = (err + (d < 0 ? -d : d)) | 0;
  let ind = 0;
  d = (n0 - patQ8[p]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
  d = (n1 - patQ8[p + 1]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
  d = (n2 - patQ8[p + 2]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
  d = (n3 - patQ8[p + 3]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
  d = (n4 - patQ8[p + 4]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
  d = (n5 - patQ8[p + 5]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
  return (err + ((Math.imul(ind, 115) >> 8) | 0)) | 0;
}

/**
 * Cheap pre-check on one deferred set read in place (no copy): `rev` = 0 reads it Start-first, 1 reversed. Bit 0 = a
 * Start B whose quiet zone, shape and the three following symbols' templates ('t' 's' 'X') all fit; bit 1 = a Stop
 * whose quiet zone and shape fit and whose first backward symbol keeps the width. Every test is a necessary condition
 * of the trusted prefix / suffix that tbHarvestLogical keeps (same gates, same thresholds), so a pass without the
 * matching bit can never bank anything and no rescue is lost. Rolling window sums, no 103-code template search and no
 * symbol chain; the few candidates that survive the integer gates are copied into a 26-run window for the exact tests.
 */
function tbAnchors(state, off, rc, rev) {
  const W = state.tbDefRuns;
  const Bf = state.tbDefBar;
  const win = state.tbWin;
  const base = rev === 0 ? off : (off + rc - 1) | 0;
  const st = rev === 0 ? 1 : -1;
  let mask = 0;
  // Start B: logical runs i..i+5 with a bar at i, a wide quiet run before it, 4 more symbols' worth of runs after
  const iMax = (rc - Math.imul(6, TB_MIN_PREFIX)) | 0;
  if (iMax >= 1) {
    let sum = (W[base] + W[base + st] + W[base + 2 * st] + W[base + 3 * st] + W[base + 4 * st] + W[base + 5 * st]) | 0;
    for (let i = 1; i <= iMax; i++) {
      const pi = (base + Math.imul(st, i)) | 0;
      sum = (sum - W[pi - st] + W[pi + 5 * st]) | 0;
      if (Bf[pi] !== 1 || sum < (11 << 8) || W[pi - st] < ((Math.imul(sum, 74) >> 8) | 0)) continue;
      // shape gate (integer, no division): gapStartErrB <= 560 forces every normalised run within 630 (of 2816 per Start
      // B) of its 2-1-1-2-1-4 template, so the wide run must be >= 390/2816 of the sum and the others <= (template+630)
      const r0 = W[pi], r1 = W[pi + st], r2 = W[pi + 2 * st], r3 = W[pi + 3 * st], r4 = W[pi + 4 * st], r5 = W[pi + 5 * st];
      if (r5 * 2816 < sum * 390 || r0 * 2816 > sum * 1144 || r3 * 2816 > sum * 1144 ||
          r1 * 2816 > sum * 888 || r2 * 2816 > sum * 888 || r4 * 2816 > sum * 888) continue;
      for (let q = 0; q < 24; q++) win[q] = W[pi + Math.imul(st, q)];
      if (gapStartErrB(win, 0, sum) <= GAP_START_ERR_Q8 &&
          tbCodeErr(win, 6, 84) <= GAP_TRUST_ERR_Q8 && tbCodeErr(win, 12, 83) <= GAP_TRUST_ERR_Q8 &&
          tbCodeErr(win, 18, 56) <= GAP_TRUST_ERR_Q8) {
        mask |= 1;
        break;
      }
    }
  }
  // Stop: logical runs s..s+6 with a bar at s, a wide quiet run after it and room for 2 symbols before it
  const sMin = (Math.imul(6, TB_MIN_SUFFIX) + 1) | 0;
  if (rc - 8 >= sMin) {
    const p0 = (base + Math.imul(st, sMin)) | 0;
    let sum = (W[p0] + W[p0 + st] + W[p0 + 2 * st] + W[p0 + 3 * st] + W[p0 + 4 * st] + W[p0 + 5 * st] + W[p0 + 6 * st]) | 0;
    let cs = 0; // the 6 runs just before s (the first backward symbol), rolling
    for (let q = 1; q <= 6; q++) cs = (cs + W[p0 - Math.imul(st, q)]) | 0;
    for (let s = sMin; s + 7 < rc; s++) {
      const ps = (base + Math.imul(st, s)) | 0;
      if (s > sMin) {
        sum = (sum - W[ps - st] + W[ps + 6 * st]) | 0;
        cs = (cs - W[ps - 7 * st] + W[ps - st]) | 0;
      }
      if (Bf[ps] !== 1 || sum < (13 << 8) || W[ps + 7 * st] < ((Math.imul(sum, 70) >> 8) | 0)) continue;
      const bcw = ((Math.imul(sum, 11) + 6) / 13) | 0;
      if (cs < ((Math.imul(bcw, 205) >> 8) | 0) || cs > ((Math.imul(bcw, 320) >> 8) | 0)) continue;
      // shape gate (integer, no division): gapStopErr <= 560 keeps every normalised run within 630 (of 3328 per Stop) of
      // its 2-3-3-1-1-1-2 template: the three 1-module runs stay <= 888 and the two 3-module runs stay >= 137
      if (W[ps + 3 * st] * 3328 > sum * 888 || W[ps + 4 * st] * 3328 > sum * 888 || W[ps + 5 * st] * 3328 > sum * 888 ||
          W[ps + st] * 3328 < sum * 137 || W[ps + 2 * st] * 3328 < sum * 137) continue;
      for (let q = 0; q < 7; q++) win[q] = W[ps + Math.imul(st, q)];
      if (gapStopErr(win, 0, sum) <= TB_STOP_ERR_Q8) { mask |= 2; break; }
    }
  }
  return mask;
}

/** Copies the deferred set at `off` (rc runs) into the logical run scratch, Start-first (`pass` 0) or reversed (1). */
function tbLoadLogical(state, off, rc, pass) {
  const R = state.gapRunsQ8;
  const bar = state.gapBar;
  const W = state.tbDefRuns;
  const B = state.tbDefBar;
  if (pass === 0) {
    for (let k = 0; k < rc; k++) { R[k] = W[off + k]; bar[k] = B[off + k]; }
  } else {
    for (let k = 0; k < rc; k++) { R[k] = W[off + rc - 1 - k]; bar[k] = B[off + rc - 1 - k]; }
  }
}

/** TB: forget this scanline's uncommitted deferred sets (call at the start of every scanline). */
export function twoBanksLineReset(state) {
  state.tbDiscarded = (state.tbDiscarded + state.tbDefCount - state.tbDefCommitted) | 0;
  state.tbDefCount = state.tbDefCommitted;
  state.tbDefPool = state.tbDefPoolCommitted;
}

/** TB: empty the per-detection banks and the deferred sets (call at the start of every consensus run). */
export function twoBanksResetBanks(state) {
  state.tbDiscarded = (state.tbDiscarded + state.tbDefCount) | 0;
  state.tbDefCount = 0;
  state.tbDefCommitted = 0;
  state.tbDefPool = 0;
  state.tbDefPoolCommitted = 0;
  state.tbPreCount = 0;
  state.tbSufCount = 0;
  state.tbOutCount = 0;
}

/**
 * TB (`twoBanks`, lazy banking): remembers one failed run set (physical order, `originQ8` = sample position of run 0)
 * by copying it into the pre-allocated pool. Nothing is decoded here (a plain copy of ~100 runs); the half-decode
 * only runs if the detection ends with no read (see twoBanksStitch).
 * @returns {number} 1 kept, 0 skipped (run count out of range, or the set / pool caps are full)
 */
export function twoBanksHarvestRuns(runWidthsQ8, runIsBar, runCount, state, originQ8) {
  const rc = runCount | 0;
  if (rc < Math.imul(6, TB_MIN_SUFFIX) + 9 || rc > GAP_MAX_RUNS) return 0; // shortest bank: quiet + 2 symbols + Stop + quiet
  const n = state.tbDefCount | 0;
  const off = state.tbDefPool | 0;
  if (n >= TB_DEFER_MAX_SETS || off + rc > TB_DEFER_POOL_RUNS) {
    state.tbDeferDropped = (state.tbDeferDropped + 1) | 0;
    return 0;
  }
  const W = state.tbDefRuns;
  const B = state.tbDefBar;
  for (let k = 0; k < rc; k++) { W[off + k] = runWidthsQ8[k]; B[off + k] = runIsBar[k]; }
  state.tbDefOff[n] = off;
  state.tbDefRc[n] = rc;
  state.tbDefOrigin[n] = originQ8 | 0;
  state.tbDefLine[n] = -1;
  state.tbDefCount = (n + 1) | 0;
  state.tbDefPool = (off + rc) | 0;
  state.tbDeferred = (state.tbDeferred + 1) | 0;
  return 1;
}

/** Commits the deferred sets of the current scanline once its geometry sits in tbLine*[lineIdx]; 0 = dropped (no usable step). */
function tbCommitLine(state, lineIdx) {
  const stx = state.tbLineStX[lineIdx];
  const sty = state.tbLineStY[lineIdx];
  if (!(stx * stx + sty * sty > 0) || lineIdx < 0 || lineIdx >= TB_MAX_BANKS) {
    twoBanksLineReset(state);
    return;
  }
  for (let e = state.tbDefCommitted | 0; e < state.tbDefCount; e++) state.tbDefLine[e] = lineIdx;
  state.tbDefCommitted = state.tbDefCount;
  state.tbDefPoolCommitted = state.tbDefPool;
}

/**
 * TB: commits this scanline's deferred sets (it read nothing) with full-frame geometry (scanline start (sx0, sy0) and
 * per-sample step (stepX, stepY)). Call once per scanline that produced no read; scanlines that read never call it
 * and their sets are dropped by the next twoBanksLineReset.
 */
export function twoBanksStoreLine(state, lineIdx, sx0, sy0, stepX, stepY) {
  if (lineIdx < 0 || lineIdx >= TB_MAX_BANKS) { twoBanksLineReset(state); return; }
  state.tbLineSx[lineIdx] = sx0;
  state.tbLineSy[lineIdx] = sy0;
  state.tbLineStX[lineIdx] = stepX;
  state.tbLineStY[lineIdx] = stepY;
  tbCommitLine(state, lineIdx);
}

/** Same as twoBanksStoreLine with the geometry as Q16 integers (what the scanline plan holds): no boxed numbers per call. */
export function twoBanksStoreLineQ16(state, lineIdx, sxQ16, syQ16, stepXQ16, stepYQ16) {
  if (lineIdx < 0 || lineIdx >= TB_MAX_BANKS) { twoBanksLineReset(state); return; }
  state.tbLineSx[lineIdx] = sxQ16 / 65536.0;
  state.tbLineSy[lineIdx] = syQ16 / 65536.0;
  state.tbLineStX[lineIdx] = stepXQ16 / 65536.0;
  state.tbLineStY[lineIdx] = stepYQ16 / 65536.0;
  tbCommitLine(state, lineIdx);
}

/** TB: half-decodes one committed deferred set (pre-check first) into the best-of-scanline prefix / suffix. */
function tbScanSet(state, e, force) {
  const off = state.tbDefOff[e] | 0;
  const rc = state.tbDefRc[e] | 0;
  if (state.tbScanBudget <= 0) { state.tbScanCapped = (state.tbScanCapped + 1) | 0; return; }
  state.tbScanBudget = (state.tbScanBudget - 1) | 0;
  state.tbPrechecked = (state.tbPrechecked + 1) | 0;
  const m0 = force === 1 ? 3 : tbAnchors(state, off, rc, 0);
  const m1 = force === 1 ? 3 : tbAnchors(state, off, rc, 1);
  if ((m0 | m1) === 0) { state.tbNoAnchor = (state.tbNoAnchor + 1) | 0; return; }
  if (state.tbHarvestBudget <= 0) return;
  state.tbHarvestBudget = (state.tbHarvestBudget - 1) | 0;
  state.tbHarvested = (state.tbHarvested + 1) | 0;
  let total = 0;
  const W = state.tbDefRuns;
  for (let k = 0; k < rc; k++) total = (total + W[off + k]) | 0;
  const origin = state.tbDefOrigin[e] | 0;
  if (m0 !== 0) { tbLoadLogical(state, off, rc, 0); tbHarvestLogical(state, rc, 0, origin, total, m0); }
  if (m1 !== 0) { tbLoadLogical(state, off, rc, 1); tbHarvestLogical(state, rc, 1, origin, total, m1); }
}

/** TB: the detection ended with no read: half-decode and bank every committed deferred set, scanline by scanline. */
function tbFlush(state, force) {
  const n = state.tbDefCommitted | 0;
  let cur = -1;
  for (let e = 0; e < n; e++) {
    const line = state.tbDefLine[e] | 0;
    if (line !== cur) {
      if (cur >= 0) tbBankLine(state, cur, state.tbLineSx[cur], state.tbLineSy[cur], state.tbLineStX[cur], state.tbLineStY[cur]);
      state.tbLPreLen = 0; state.tbLPreErr = 0x7fffffff;
      state.tbLSufLen = 0; state.tbLSufErr = 0x7fffffff;
      cur = line;
    }
    tbScanSet(state, e, force);
  }
  if (cur >= 0) tbBankLine(state, cur, state.tbLineSx[cur], state.tbLineSy[cur], state.tbLineStX[cur], state.tbLineStY[cur]);
  state.tbDefCount = 0;
  state.tbDefCommitted = 0;
  state.tbDefPool = 0;
  state.tbDefPoolCommitted = 0;
}

/**
 * TB: forces the deferred half-decode now (twoBanksStitch does this itself; tests and tools use it to inspect banks).
 * `force` = 1 skips the pre-check (decodes every set, the pre-lazy behaviour) so tests can prove the pre-check is lossless.
 */
export function twoBanksFlush(state, force) {
  if (state.tbDefCommitted > 0) tbFlush(state, force === 1 ? 1 : 0);
}

/** TB: moves the scanline's best prefix / suffix into the detection banks with full-frame geometry. */
function tbBankLine(state, lineIdx, sx0, sy0, stepX, stepY) {
  const stepLen = Math.sqrt(stepX * stepX + stepY * stepY);
  const nx = stepX / stepLen;
  const ny = stepY / stepLen;
  if (state.tbLPreLen >= TB_MIN_PREFIX && state.tbPreCount < TB_MAX_BANKS) {
    const b = state.tbPreCount | 0;
    const L = state.tbLPreLen | 0;
    const base = Math.imul(b, TB_MAX_SYMS);
    for (let k = 0; k < L; k++) state.tbPreSym[base + k] = state.tbLPreSym[k];
    state.tbPreLen[b] = L;
    state.tbPreLine[b] = lineIdx;
    const n3 = state.tbLPreN3 | 0;
    state.tbPreN3[b] = n3;
    for (let k = 0; k < n3; k++) state.tbPreTop3[Math.imul(b, REPAIR_LIST_K) + k] = state.tbLPreTop3[k];
    const pos = state.tbLPrePosQ8 / 256;
    state.tbPreX[b] = sx0 + stepX * pos;
    state.tbPreY[b] = sy0 + stepY * pos;
    state.tbPreUX[b] = state.tbLPreDir > 0 ? nx : -nx;
    state.tbPreUY[b] = state.tbLPreDir > 0 ? ny : -ny;
    state.tbPreMod[b] = (state.tbLPreModQ8 / 256) * stepLen;
    state.tbPreCount = (b + 1) | 0;
    state.tbPreBanked = (state.tbPreBanked + 1) | 0;
  }
  if (state.tbLSufLen >= TB_MIN_SUFFIX && state.tbSufCount < TB_MAX_BANKS) {
    const b = state.tbSufCount | 0;
    const L = state.tbLSufLen | 0;
    const base = Math.imul(b, TB_MAX_SYMS);
    for (let k = 0; k < L; k++) state.tbSufSym[base + k] = state.tbLSufSym[k];
    state.tbSufLen[b] = L;
    state.tbSufLine[b] = lineIdx;
    const n3 = state.tbLSufN3 | 0;
    state.tbSufN3[b] = n3;
    for (let k = 0; k < n3; k++) state.tbSufTop3[Math.imul(b, REPAIR_LIST_K) + k] = state.tbLSufTop3[k];
    const pos = state.tbLSufPosQ8 / 256;
    state.tbSufX[b] = sx0 + stepX * pos;
    state.tbSufY[b] = sy0 + stepY * pos;
    state.tbSufUX[b] = state.tbLSufDir > 0 ? nx : -nx;
    state.tbSufUY[b] = state.tbLSufDir > 0 ? ny : -ny;
    state.tbSufMod[b] = (state.tbLSufModQ8 / 256) * stepLen;
    state.tbSufCount = (b + 1) | 0;
    state.tbSufBanked = (state.tbSufBanked + 1) | 0;
  }
}

/** Index of `v` in the first `n` entries of `arr` from `off`, or -1. */
function tbInTop(arr, off, n, v) {
  for (let k = 0; k < n; k++) if (arr[off + k] === v) return k;
  return -1;
}

/**
 * TB (`twoBanks`): pairs every prefix bank with every suffix bank of the current detection (different scanlines).
 * On success: state.symbols / symbolCount / payloadBytes / payloadLen hold the stitched read, state.repaired = 4,
 * repairPos0 = seam (first position only the suffix line read), repairPos1 = solved erasure (-1 none), and
 * state.tbOut* list every passing pair (bank indices) of that payload. Zero allocations.
 * @returns {number} 1 stitched, 0 not
 */
export function twoBanksStitch(state) {
  state.tbOutCount = 0;
  if (state.tbDefCommitted > 0) tbFlush(state, 0); // lazy banking: half-decode the failed lines only now
  const nP = state.tbPreCount | 0;
  const nS = state.tbSufCount | 0;
  if (nP === 0 || nS === 0) return 0;
  let anyPair = 0;
  for (let p = 0; p < nP && anyPair === 0; p++) {
    for (let q = 0; q < nS; q++) if (state.tbPreLine[p] !== state.tbSufLine[q]) { anyPair = 1; break; }
  }
  if (anyPair === 0) return 0;
  if (state.tbBudget <= 0) { state.tbSkipped = (state.tbSkipped + 1) | 0; return 0; }
  state.tbBudget = (state.tbBudget - 1) | 0;
  state.tbAttempted = (state.tbAttempted + 1) | 0;
  for (let p = 0; p < nP; p++) state.tbPreBad[p] = 0;
  for (let q = 0; q < nS; q++) state.tbSufBad[q] = 0;
  const seq = state.tbSeq;
  let passCount = 0;
  let capped = 0;
  for (let p = 0; p < nP; p++) {
    const pBase = Math.imul(p, TB_MAX_SYMS);
    const ux = state.tbPreUX[p];
    const uy = state.tbPreUY[p];
    for (let q = 0; q < nS; q++) {
      if (state.tbPreLine[p] === state.tbSufLine[q]) continue;
      state.tbPairsTried = (state.tbPairsTried + 1) | 0;
      // geometry: parallel lines read in the same logical direction, close across the axis, length fixes N
      if (ux * state.tbSufUX[q] + uy * state.tbSufUY[q] < TB_PARALLEL_DOT) continue;
      const mp = state.tbPreMod[p];
      const mq = state.tbSufMod[q];
      if (mp * 1.25 < mq || mq * 1.25 < mp) continue;
      const mod = (mp + mq) * 0.5;
      const dx = state.tbSufX[q] - state.tbPreX[p];
      const dy = state.tbSufY[q] - state.tbPreY[p];
      const along = (dx * ux + dy * uy) / mod;
      let across = (dx * uy - dy * ux) / mod;
      if (across < 0) across = -across;
      if (across > TB_ACROSS_MAX_MODS) continue;
      const N = Math.round((along - 13) / 11) | 0;
      if (N < GAP_MIN_SYMS || N > GAP_MAX_SYMS) continue;
      let lenErr = along - (11 * N + 13);
      if (lenErr < 0) lenErr = -lenErr;
      if (lenErr > TB_LEN_TOL_MODS) continue;
      let P = state.tbPreLen[p] | 0;
      if (P > N) P = N;
      let S = state.tbSufLen[q] | 0;
      if (S > N - 1) S = N - 1;
      const sBase = Math.imul(q, TB_MAX_SYMS);
      let erase = -1;
      if (P + S >= N) {
        // overlap (or exact abutment): every position both lines read must agree
        let agree = 1;
        for (let pos = N - S; pos < P; pos++) {
          if (state.tbPreSym[pBase + pos] !== state.tbSufSym[sBase + (N - 1 - pos)]) { agree = 0; break; }
        }
        if (agree === 0) {
          state.tbConflicts = (state.tbConflicts + 1) | 0;
          state.tbPreBad[p] = 1;
          state.tbSufBad[q] = 1;
          continue;
        }
        for (let pos = 0; pos < P; pos++) seq[pos] = state.tbPreSym[pBase + pos];
        for (let pos = P; pos < N; pos++) seq[pos] = state.tbSufSym[sBase + (N - 1 - pos)];
      } else if (P + S === N - 1) {
        // exactly one missing symbol at position P: Mod-103 solve, must be a top-3 template of a line that saw it
        erase = P;
        for (let pos = 0; pos < P; pos++) seq[pos] = state.tbPreSym[pBase + pos];
        for (let pos = P + 1; pos < N; pos++) seq[pos] = state.tbSufSym[sBase + (N - 1 - pos)];
        let sum = seq[0] | 0;
        for (let pos = 1; pos < N - 1; pos++) if (pos !== erase) sum = (sum + Math.imul(pos, seq[pos])) | 0;
        let delta = ((seq[N - 1] - sum) % 103) | 0;
        if (delta < 0) delta = (delta + 103) | 0;
        const v = Math.imul(delta, INV_MOD_103[erase]) % 103;
        const n3p = state.tbPreN3[p] | 0;
        const n3q = state.tbSufN3[q] | 0;
        if (n3p === 0 && n3q === 0) continue; // nobody saw the missing symbol: never fill it blind
        if (tbInTop(state.tbPreTop3, Math.imul(p, REPAIR_LIST_K), n3p, v) < 0 &&
            tbInTop(state.tbSufTop3, Math.imul(q, REPAIR_LIST_K), n3q, v) < 0) continue;
        seq[erase] = v;
      } else {
        continue; // no coverage: never fill unknown symbols
      }
      if (verifyCode128Checksum(seq, N) !== 1 || !repairHasTsxCrib(seq)) continue;
      let alnum = 1;
      for (let pos = 1; pos < N - 1; pos++) if (!tbIsAlnum(seq[pos])) { alnum = 0; break; }
      if (alnum === 0) continue;
      if (passCount >= TB_MAX_PASSES) {
        // list full: further passes only matter if they disagree with the first kept one (then nothing is accepted)
        const n0 = state.tbPassN[0] | 0;
        let same = n0 === N ? 1 : 0;
        for (let pos = 0; pos < N && same === 1; pos++) if (state.tbPassSym[pos] !== seq[pos]) same = 0;
        if (same === 0) capped = 1;
        continue;
      }
      const kBase = Math.imul(passCount, TB_MAX_SYMS);
      for (let pos = 0; pos < N; pos++) state.tbPassSym[kBase + pos] = seq[pos];
      state.tbPassPre[passCount] = p;
      state.tbPassSuf[passCount] = q;
      state.tbPassN[passCount] = N;
      state.tbPassSeam[passCount] = erase >= 0 ? erase : (N - S) | 0;
      state.tbPassErase[passCount] = erase;
      passCount++;
    }
  }
  state.tbPassCount = passCount;

  // drop pairs that use a vetoed bank, then demand exactly one distinct payload among the rest
  let first = -1;
  let distinct = 0;
  for (let k = 0; k < passCount; k++) {
    if (state.tbPreBad[state.tbPassPre[k]] !== 0 || state.tbSufBad[state.tbPassSuf[k]] !== 0) continue;
    if (first < 0) { first = k; distinct = 1; continue; }
    const n = state.tbPassN[k] | 0;
    let same = n === (state.tbPassN[first] | 0) ? 1 : 0;
    if (same === 1) {
      const a = Math.imul(first, TB_MAX_SYMS);
      const b = Math.imul(k, TB_MAX_SYMS);
      for (let pos = 0; pos < n; pos++) if (state.tbPassSym[a + pos] !== state.tbPassSym[b + pos]) { same = 0; break; }
    }
    if (same === 0) distinct = 2;
  }
  if (distinct === 1 && capped === 0) {
    const n = state.tbPassN[first] | 0;
    const a = Math.imul(first, TB_MAX_SYMS);
    for (let pos = 0; pos < n; pos++) { state.symbols[pos] = state.tbPassSym[a + pos]; state.symbolConfsQ10[pos] = 512; }
    const payloadLen = decodeCode128SymbolsToBytes(state.symbols, n, state.payloadBytes);
    if (payloadLen <= 0) { state.tbRejected = (state.tbRejected + 1) | 0; return 0; }
    let out = 0;
    for (let k = first; k < passCount; k++) {
      if (state.tbPreBad[state.tbPassPre[k]] !== 0 || state.tbSufBad[state.tbPassSuf[k]] !== 0) continue;
      state.tbOutPre[out] = state.tbPassPre[k];
      state.tbOutSuf[out] = state.tbPassSuf[k];
      state.tbOutSeam[out] = state.tbPassSeam[k];
      state.tbOutErase[out] = state.tbPassErase[k];
      out++;
    }
    state.tbOutCount = out;
    state.symbolCount = n;
    state.payloadLen = payloadLen;
    state.checksumOk = 1;
    state.stopFound = 1;
    state.avgConfidenceQ10 = 512;
    state.minConfQ10 = 512;
    state.repaired = 4;
    state.repairPos0 = state.tbPassSeam[first];
    state.repairPos1 = state.tbPassErase[first];
    state.tbAccepted = (state.tbAccepted + 1) | 0;
    return 1;
  }
  if (distinct > 1 || capped === 1) state.tbAmbiguous = (state.tbAmbiguous + 1) | 0;
  else state.tbRejected = (state.tbRejected + 1) | 0;
  return 0;
}

/**
 * Pure 32-bit integer Code 128 decoder along `runWidthsQ8[0..runCount-1]` in direction `dir` (+1 or -1).
 * All scoring loops are inlined to guarantee zero V8 HeapNumber allocations.
 *
 * @returns {number} 2 = strict Mod-103 pass, 1 = soft Stop-anchored candidate, 0 = none
 */
function tryDecodeDirection(runWidthsQ8, runIsBar, runCount, dir, state, multiHit = 0) {
  const MAX_START_ERR_Q8 = 560; // ~2.19 modules combined L1
  const MAX_CHAR_ERR_Q8 = 680;  // ~2.66 modules combined L1
  const MAX_STOP_ERR_Q8 = 780;  // ~3.05 modules combined L1

  const MIN_CHAR_SUM_Q8 = 11 << 8;  // 11.0 px (modulePx >= 1.0)
  const MAX_CHAR_SUM_Q8 = 260 << 8; // 260.0 px (modulePx <= 23.6 for large 1080p carton labels)

  const workSymbols = state.workSymbols;
  const workConfsQ10 = state.workConfsQ10;
  const patQ8 = CODE128_PATTERNS_Q8;
  const eQ8 = CODE128_E_SUMS_Q8;

  const rc = runCount | 0;
  const step = dir | 0;
  if (rc < 25) return 0;

  const stopGuardOn = (state.flags & FLAG_STOP_GUARD) !== 0;
  const repairOn = (state.flags & FLAG_CHECKSUM_REPAIR) !== 0;
  const workNormQ8 = state.workNormQ8;
  const mfOn = (state.flags & FLAG_MATCH_FILTER) !== 0 && state.mfValid === 1;
  const mfStopCorr = mfOn ? state.mfStopCorr : null;
  const mfLineLen = mfOn ? (state.mfLineLen | 0) : 0;
  const mfOriginQ8 = mfOn ? (state.mfRunOriginQ8 | 0) : 0;
  const mfScaleQ8 = mfOn ? (state.mfScaleQ8 | 0) : 0;

  const startIdx = step === 1 ? 0 : (rc - 1);
  const endLimit = step === 1 ? (rc - 25) : 24;

  for (let i = startIdx; step === 1 ? (i <= endLimit) : (i >= endLimit); i = (i + step) | 0) {
    if (runIsBar[i] !== 1) continue;

    const r0 = runWidthsQ8[i] | 0;
    const r1 = runWidthsQ8[(i + step) | 0] | 0;
    const r2 = runWidthsQ8[(i + (step << 1)) | 0] | 0;
    const r3 = runWidthsQ8[(i + Math.imul(3, step)) | 0] | 0;
    const r4 = runWidthsQ8[(i + (step << 2)) | 0] | 0;
    const r5 = runWidthsQ8[(i + Math.imul(5, step)) | 0] | 0;

    const startSum = (r0 + r1 + r2 + r3 + r4 + r5) | 0;
    if (startSum < MIN_CHAR_SUM_Q8 || startSum > MAX_CHAR_SUM_Q8) continue;

    // Quiet-zone guard before Start bar (>= ~3.2 modules if explicit space precedes)
    const quietIdx = (i - step) | 0;
    if (quietIdx >= 0 && quietIdx < rc) {
      if (runWidthsQ8[quietIdx] < ((Math.imul(startSum, 74) >> 8) | 0)) continue;
    }

    // Normalize 6 runs to Q8 module units (sum = 11 * 256 = 2816)
    const halfSum = startSum >> 1;
    const n0 = ((Math.imul(r0, 2816) + halfSum) / startSum) | 0;
    const n1 = ((Math.imul(r1, 2816) + halfSum) / startSum) | 0;
    const n2 = ((Math.imul(r2, 2816) + halfSum) / startSum) | 0;
    const n3 = ((Math.imul(r3, 2816) + halfSum) / startSum) | 0;
    const n4 = ((Math.imul(r4, 2816) + halfSum) / startSum) | 0;
    const n5 = ((Math.imul(r5, 2816) + halfSum) / startSum) | 0;
    const e0 = (n0 + n1) | 0;
    const e1 = (n1 + n2) | 0;
    const e2 = (n2 + n3) | 0;
    const e3 = (n3 + n4) | 0;

    // Score Start A (103), Start B (104), Start C (105) inline
    let bestStart = CODE128_START_A;
    let bestStartErr = 999999;
    for (let code = CODE128_START_A; code <= CODE128_START_C; code++) {
      const p = Math.imul(code, 6);
      const ep = code << 2;

      let d = (e0 - eQ8[ep]) | 0;
      let err = d < 0 ? -d : d;
      d = (e1 - eQ8[ep + 1]) | 0;
      err = (err + (d < 0 ? -d : d)) | 0;
      d = (e2 - eQ8[ep + 2]) | 0;
      err = (err + (d < 0 ? -d : d)) | 0;
      d = (e3 - eQ8[ep + 3]) | 0;
      err = (err + (d < 0 ? -d : d)) | 0;

      let ind = 0;
      d = (n0 - patQ8[p]) | 0;
      ind = (ind + (d < 0 ? -d : d)) | 0;
      d = (n1 - patQ8[p + 1]) | 0;
      ind = (ind + (d < 0 ? -d : d)) | 0;
      d = (n2 - patQ8[p + 2]) | 0;
      ind = (ind + (d < 0 ? -d : d)) | 0;
      d = (n3 - patQ8[p + 3]) | 0;
      ind = (ind + (d < 0 ? -d : d)) | 0;
      d = (n4 - patQ8[p + 4]) | 0;
      ind = (ind + (d < 0 ? -d : d)) | 0;
      d = (n5 - patQ8[p + 5]) | 0;
      ind = (ind + (d < 0 ? -d : d)) | 0;

      const totalErr = (err + ((Math.imul(ind, 115) >> 8) | 0)) | 0;
      if (totalErr < bestStartErr) {
        bestStartErr = totalErr;
        bestStart = code;
      }
    }

    // BL3 (`matchFilter`): compute Start bar-0 pixel offset (Q8) when mfOn; if a strong
    // matched-filter Start B hit aligns right here, allow modest blur/print-gain tolerance.
    let startRunPxQ8 = 0;
    let mfSeededStart = 0;
    if (mfOn) {
      if (multiHit === 1) {
        startRunPxQ8 = step === 1 ? state.prefixPosQ8[i] : state.prefixPosQ8[(i + 1) | 0];
      } else {
        const endR = step === 1 ? i : ((i + 1) | 0);
        for (let r = 0; r < endR; r++) startRunPxQ8 = (startRunPxQ8 + runWidthsQ8[r]) | 0;
      }
      if (bestStart === CODE128_START_B && state.mfStartScore >= 640 && state.mfDir === step && mfScaleQ8 >= 256) {
        let posDiff = (((mfOriginQ8 + startRunPxQ8) | 0) - state.mfStartPosQ8) | 0;
        if (posDiff < 0) posDiff = -posDiff;
        if (posDiff <= Math.imul(mfScaleQ8, 4)) {
          mfSeededStart = 1;
        }
      }
    }
    const startErrCap = mfSeededStart === 1 ? 720 : MAX_START_ERR_Q8;
    if (bestStartErr > startErrCap) continue;

    // Anchor accepted -> traverse character by character
    workSymbols[0] = bestStart;
    const startConf = (1024 - ((Math.imul(bestStartErr, 1024) / (MAX_START_ERR_Q8 + 128)) | 0)) | 0;
    workConfsQ10[0] = startConf > 64 ? startConf : 64;
    let symCount = 1;
    let confSum = workConfsQ10[0] | 0;
    let prevCharW = startSum;
    if (mfSeededStart === 1 && mfScaleQ8 >= 256) {
      // Blend distorted Start width with matched-filter scale seed so symbol #1 window stays centered
      const mfCharW = Math.imul(mfScaleQ8, 11);
      if (startSum >= ((Math.imul(mfCharW, 179) >> 8) | 0) && startSum <= ((Math.imul(mfCharW, 333) >> 8) | 0)) {
        prevCharW = ((Math.imul(startSum, 160) + Math.imul(mfCharW, 96)) >> 8) | 0;
      }
    }
    let dataSpanQ8 = startSum;
    let stopSpanQ8 = 0;
    let cursor = (i + Math.imul(6, step)) | 0;
    let stopped = 0;

    // W3 / H6 (flagged `cribMatch`): match 44-module StartB+'t'+'s'+'X' crib for rock-solid module scale
    let cribLocalMatched = 0;
    let cribTotal44 = 0;
    const cribFlagOn = (state.flags & FLAG_CRIB_MATCH) !== 0;
    if (
      cribFlagOn &&
      bestStart === CODE128_START_B &&
      ((step === 1 && cursor + 18 < rc) || (step === -1 && cursor - 18 >= 0))
    ) {
      let cribSum = 0;
      for (let k = 0; k < 18; k++) {
        cribSum = (cribSum + runWidthsQ8[(cursor + Math.imul(k, step)) | 0]) | 0;
      }
      const total44 = (startSum + cribSum) | 0;
      if (total44 >= (startSum << 1) && total44 <= (startSum << 3) && total44 > 256) {
        // Single division replaces 18 per-run divisions: 44 * 256 * 16384 = 184549376 (< 2^31)
        const scaleQ22 = ((184549376 + (total44 >> 1)) / total44) | 0;
        const maxCribRunQ8 = total44 >> 3; // 5.5 modules -> prevents int32 overflow & fast-rejects >4 mod runs
        let cribErr = 0;
        for (let k = 0; k < 18; k++) {
          const rw = runWidthsQ8[(cursor + Math.imul(k, step)) | 0] | 0;
          if (rw > maxCribRunQ8) { cribErr = 2200; break; }
          const normQ8 = ((Math.imul(rw, scaleQ22) + 8192) >> 14) | 0;
          const d = (normQ8 - TSX_CRIB_RUNS_Q8[k]) | 0;
          cribErr = (cribErr + (d < 0 ? -d : d)) | 0;
          if (cribErr >= 2200) break; // early bailout on non-tsX labels
        }
        if (cribErr < 2200) { // ~0.48 modules avg L1 error across all 18 runs
          cribLocalMatched = 1;
          cribTotal44 = total44;
          state.cribMatched = 1;
          state.cribModulePxQ8 = ((total44 + 22) / 44) | 0;
          state.cribErrQ8 = cribErr;
          state.cribDir = step;
          // Sub-pixel Q8 start-bar offset along scanline (for W5 prefix-aligned stacking)
          let posQ8 = 0;
          const endIdx = step === 1 ? i : ((i + 1) | 0);
          for (let r = 0; r < endIdx; r++) {
            posQ8 = (posQ8 + runWidthsQ8[r]) | 0;
          }
          state.cribStartPxQ8 = posQ8;
          // Seed char width from 44-module average (total44 / 4 = 11 modules!)
          prevCharW = total44 >> 2;
        }
      }
    }

    // H6 (`cribMatch` fast path): when the 44-module StartB+'t'+'s'+'X' crib matches, decode
    // remaining symbols directly via O(1) LUT using the crib-seeded character width window
    // (tolerance +/- 0.30 module per run, no 103-symbol search or per-symbol scale search).
    // Falls back cleanly to the existing full search on tolerance miss or Mod-103 checksum failure.
    let fastDecoded = 0;
    if (cribLocalMatched === 1) {
      state.cribFastAttempts = (state.cribFastAttempts + 1) | 0;
      const TOL_Q8 = 77; // +/- 0.30 module in Q8 (0.3 * 256 = 76.8)
      const fastLut = CODE128_FAST_LUT;

      workSymbols[1] = 84; // 't'
      workSymbols[2] = 83; // 's'
      workSymbols[3] = 56; // 'X'
      workConfsQ10[1] = 960;
      workConfsQ10[2] = 960;
      workConfsQ10[3] = 960;
      let fSymCount = 4;
      let fConfSum = (confSum + 2880) | 0;
      let fCharW = cribTotal44 >> 2; // 11-module width seeded from 44-module crib
      let fDataSpanQ8 = cribTotal44;
      let fStopSpanQ8 = 0;
      let fCursor = (cursor + Math.imul(18, step)) | 0;
      let fStopped = 0;
      let fAborted = 0;

      while (fSymCount < MAX_CODE128_SYMBOLS) {
        const stopEnd = (fCursor + Math.imul(6, step)) | 0;
        if (stopEnd < 0 || stopEnd >= rc) { fAborted = 1; break; }

        const s0 = runWidthsQ8[fCursor] | 0;
        const s1 = runWidthsQ8[(fCursor + step) | 0] | 0;
        const s2 = runWidthsQ8[(fCursor + (step << 1)) | 0] | 0;
        const s3 = runWidthsQ8[(fCursor + Math.imul(3, step)) | 0] | 0;
        const s4 = runWidthsQ8[(fCursor + (step << 2)) | 0] | 0;
        const s5 = runWidthsQ8[(fCursor + Math.imul(5, step)) | 0] | 0;
        const s6 = runWidthsQ8[(fCursor + Math.imul(6, step)) | 0] | 0;

        // Check Stop [2,3,3,1,1,1,2] (13 modules) within tight fixed-scale window [0.78x..1.28x]
        const stopSum = (s0 + s1 + s2 + s3 + s4 + s5 + s6) | 0;
        const expStopW = (Math.imul(fCharW, 303) >> 8) | 0; // 13/11 * fCharW
        if (
          stopSum > 256 &&
          stopSum >= ((Math.imul(expStopW, 200) >> 8) | 0) &&
          stopSum <= ((Math.imul(expStopW, 328) >> 8) | 0)
        ) {
          // 13 * 256 * 16384 = 54525952 (< 2^31; s_k <= stopSum so s_k * invStop <= 54.5M)
          const invStopQ22 = ((54525952 + (stopSum >> 1)) / stopSum) | 0;
          let d0 = (((Math.imul(s0, invStopQ22) + 8192) >> 14) - 512) | 0; if (d0 < 0) d0 = -d0;
          let d1 = (((Math.imul(s1, invStopQ22) + 8192) >> 14) - 768) | 0; if (d1 < 0) d1 = -d1;
          let d2 = (((Math.imul(s2, invStopQ22) + 8192) >> 14) - 768) | 0; if (d2 < 0) d2 = -d2;
          let d3 = (((Math.imul(s3, invStopQ22) + 8192) >> 14) - 256) | 0; if (d3 < 0) d3 = -d3;
          let d4 = (((Math.imul(s4, invStopQ22) + 8192) >> 14) - 256) | 0; if (d4 < 0) d4 = -d4;
          let d5 = (((Math.imul(s5, invStopQ22) + 8192) >> 14) - 256) | 0; if (d5 < 0) d5 = -d5;
          let d6 = (((Math.imul(s6, invStopQ22) + 8192) >> 14) - 512) | 0; if (d6 < 0) d6 = -d6;

          if (
            d0 <= TOL_Q8 && d1 <= TOL_Q8 && d2 <= TOL_Q8 && d3 <= TOL_Q8 &&
            d4 <= TOL_Q8 && d5 <= TOL_Q8 && d6 <= TOL_Q8
          ) {
            const trailIdx = (fCursor + Math.imul(7, step)) | 0;
            const minTrailW = (Math.imul(fCharW, 82) >> 8) | 0; // ~3.52 modules
            let trailOk = stopGuardOn
              ? (trailIdx >= 0 && trailIdx < rc && runIsBar[trailIdx] === 0 && runWidthsQ8[trailIdx] >= minTrailW)
              : (trailIdx < 0 || trailIdx >= rc || runWidthsQ8[trailIdx] >= minTrailW);
            if (trailOk && mfOn) {
              // BL3 (`matchFilter`) + F1 (`stopGuard`): verify Stop correlation & scale agreement
              let localStopScore = state.mfStopScore | 0;
              if (mfStopCorr !== null && mfLineLen > 0) {
                let stopCenterPx = 0;
                if (multiHit === 1) {
                  const runLo = step === 1 ? fCursor : ((fCursor - 6) | 0);
                  stopCenterPx = (mfOriginQ8 + state.prefixPosQ8[runLo] + (stopSum >> 1)) >> 8;
                } else if (step === 1) {
                  stopCenterPx = (mfOriginQ8 + startRunPxQ8 + fDataSpanQ8 + (stopSum >> 1)) >> 8;
                } else {
                  stopCenterPx = (mfOriginQ8 + startRunPxQ8 - fDataSpanQ8 - (stopSum >> 1)) >> 8;
                }
                let loP = (stopCenterPx - 5) | 0;
                if (loP < 0) loP = 0;
                let hiP = (stopCenterPx + 5) | 0;
                if (hiP >= mfLineLen) hiP = (mfLineLen - 1) | 0;
                localStopScore = 0;
                for (let p = loP; p <= hiP; p++) {
                  const sc = mfStopCorr[p] | 0;
                  if (sc > localStopScore) localStopScore = sc;
                }
              }
              state.lastStopCorrQ10 = localStopScore;
              const minStopCorr = stopGuardOn ? 380 : 300;
              if (localStopScore < minStopCorr) {
                trailOk = false;
              } else if (stopGuardOn && multiHit === 0 && mfScaleQ8 >= 256) {
                const expStopMF = Math.imul(mfScaleQ8, 13);
                if (
                  stopSum < ((Math.imul(expStopMF, 154) >> 8) | 0) ||
                  stopSum > ((Math.imul(expStopMF, 435) >> 8) | 0)
                ) {
                  trailOk = false;
                }
              }
            }
            if (trailOk) {
              fStopSpanQ8 = stopSum;
              fStopped = 1;
              break;
            }
          }
        }

        // Fixed-scale window [0.78x..1.28x] around crib-seeded width + O(1) LUT (no 103-way search)
        const charSum = (s0 + s1 + s2 + s3 + s4 + s5) | 0;
        if (
          charSum <= 256 ||
          charSum < ((Math.imul(fCharW, 200) >> 8) | 0) ||
          charSum > ((Math.imul(fCharW, 328) >> 8) | 0)
        ) {
          fAborted = 1;
          break;
        }

        // 11 * 256 * 16384 = 46137344 (< 2^31; s_k <= charSum so s_k * invChar <= 46.1M)
        const invCharQ22 = ((46137344 + (charSum >> 1)) / charSum) | 0;
        const m0 = ((Math.imul(s0, invCharQ22) + 8192) >> 14) | 0;
        const m1 = ((Math.imul(s1, invCharQ22) + 8192) >> 14) | 0;
        const m2 = ((Math.imul(s2, invCharQ22) + 8192) >> 14) | 0;
        const m3 = ((Math.imul(s3, invCharQ22) + 8192) >> 14) | 0;
        const m4 = ((Math.imul(s4, invCharQ22) + 8192) >> 14) | 0;
        const m5 = ((Math.imul(s5, invCharQ22) + 8192) >> 14) | 0;

        const q0 = (m0 + 128) >> 8;
        const q1 = (m1 + 128) >> 8;
        const q2 = (m2 + 128) >> 8;
        const q3 = (m3 + 128) >> 8;
        const q4 = (m4 + 128) >> 8;
        const q5 = (m5 + 128) >> 8;

        if (
          q0 < 1 || q0 > 4 || q1 < 1 || q1 > 4 || q2 < 1 || q2 > 4 ||
          q3 < 1 || q3 > 4 || q4 < 1 || q4 > 4 || q5 < 1 || q5 > 4 ||
          ((q0 + q1 + q2 + q3 + q4 + q5) | 0) !== 11
        ) {
          fAborted = 1;
          break;
        }

        let e0 = (m0 - (q0 << 8)) | 0; if (e0 < 0) e0 = -e0;
        let e1 = (m1 - (q1 << 8)) | 0; if (e1 < 0) e1 = -e1;
        let e2 = (m2 - (q2 << 8)) | 0; if (e2 < 0) e2 = -e2;
        let e3 = (m3 - (q3 << 8)) | 0; if (e3 < 0) e3 = -e3;
        let e4 = (m4 - (q4 << 8)) | 0; if (e4 < 0) e4 = -e4;
        let e5 = (m5 - (q5 << 8)) | 0; if (e5 < 0) e5 = -e5;

        if (e0 > TOL_Q8 || e1 > TOL_Q8 || e2 > TOL_Q8 || e3 > TOL_Q8 || e4 > TOL_Q8 || e5 > TOL_Q8) {
          fAborted = 1;
          break;
        }

        const key =
          ((q0 - 1) << 10) | ((q1 - 1) << 8) | ((q2 - 1) << 6) |
          ((q3 - 1) << 4) | ((q4 - 1) << 2) | (q5 - 1);
        const code = fastLut[key];
        if (code < 0) {
          fAborted = 1;
          break;
        }

        workSymbols[fSymCount] = code;
        workConfsQ10[fSymCount] = 960;
        fConfSum = (fConfSum + 960) | 0;
        fSymCount = (fSymCount + 1) | 0;
        if (stopGuardOn || mfOn) fDataSpanQ8 = (fDataSpanQ8 + charSum) | 0;
        fCharW = ((Math.imul(fCharW, 128) + Math.imul(charSum, 128)) >> 8) | 0;
        fCursor = (fCursor + Math.imul(6, step)) | 0;
      }

      if (fAborted === 0 && fStopped === 1 && fSymCount >= 5 && verifyCode128Checksum(workSymbols, fSymCount) === 1) {
        symCount = fSymCount;
        confSum = fConfSum;
        prevCharW = fCharW;
        dataSpanQ8 = fDataSpanQ8;
        stopSpanQ8 = fStopSpanQ8;
        cursor = fCursor;
        stopped = 1;
        fastDecoded = 1;
        state.cribFastSuccess = (state.cribFastSuccess + 1) | 0;
        state.cribSymbolsFast = (state.cribSymbolsFast + (fSymCount - 1)) | 0;
      } else {
        state.cribFastFallbacks = (state.cribFastFallbacks + 1) | 0;
      }
    }

    if (fastDecoded === 0) while (symCount < MAX_CODE128_SYMBOLS) {
      const stopEnd = (cursor + Math.imul(6, step)) | 0;
      if (stopEnd < 0 || stopEnd >= rc) break;

      // Check Stop pattern [2,3,3,1,1,1,2] (13 modules -> Q8 sum = 3328)
      if (symCount >= 3) {
        const s0 = runWidthsQ8[cursor] | 0;
        const s1 = runWidthsQ8[(cursor + step) | 0] | 0;
        const s2 = runWidthsQ8[(cursor + (step << 1)) | 0] | 0;
        const s3 = runWidthsQ8[(cursor + Math.imul(3, step)) | 0] | 0;
        const s4 = runWidthsQ8[(cursor + (step << 2)) | 0] | 0;
        const s5 = runWidthsQ8[(cursor + Math.imul(5, step)) | 0] | 0;
        const s6 = runWidthsQ8[(cursor + Math.imul(6, step)) | 0] | 0;
        const stopSum = (s0 + s1 + s2 + s3 + s4 + s5 + s6) | 0;

        // Expected stop width = prevCharW * 13 / 11; baseline allows [0.68x .. 1.42x],
        // F1 (`stopGuard`) tightens local Stop width to [0.76x .. 1.32x] and verifies global mean scale.
        const expStopW = ((Math.imul(prevCharW, 303) >> 8) | 0); // 303/256 ≈ 13/11
        const minStopW = (Math.imul(expStopW, stopGuardOn ? 195 : 174) >> 8) | 0;
        const maxStopW = (Math.imul(expStopW, stopGuardOn ? 338 : 364) >> 8) | 0;

        if (stopSum >= minStopW && stopSum <= maxStopW && stopSum > 256) {
          const hs = stopSum >> 1;
          const sn0 = ((Math.imul(s0, 3328) + hs) / stopSum) | 0;
          const sn1 = ((Math.imul(s1, 3328) + hs) / stopSum) | 0;
          const sn2 = ((Math.imul(s2, 3328) + hs) / stopSum) | 0;
          const sn3 = ((Math.imul(s3, 3328) + hs) / stopSum) | 0;
          const sn4 = ((Math.imul(s4, 3328) + hs) / stopSum) | 0;
          const sn5 = ((Math.imul(s5, 3328) + hs) / stopSum) | 0;
          const sn6 = ((Math.imul(s6, 3328) + hs) / stopSum) | 0;

          // Edge-to-similar-edge targets for [2,3,3,1,1,1,2] in Q8: [1280, 1536, 1024, 512, 512, 768]
          let d = ((sn0 + sn1) - 1280) | 0;
          let sErr = d < 0 ? -d : d;
          d = ((sn1 + sn2) - 1536) | 0;
          sErr = (sErr + (d < 0 ? -d : d)) | 0;
          d = ((sn2 + sn3) - 1024) | 0;
          sErr = (sErr + (d < 0 ? -d : d)) | 0;
          d = ((sn3 + sn4) - 512) | 0;
          sErr = (sErr + (d < 0 ? -d : d)) | 0;
          d = ((sn4 + sn5) - 512) | 0;
          sErr = (sErr + (d < 0 ? -d : d)) | 0;
          d = ((sn5 + sn6) - 768) | 0;
          sErr = (sErr + (d < 0 ? -d : d)) | 0;

          let sInd = 0;
          d = (sn0 - 512) | 0; sInd = (sInd + (d < 0 ? -d : d)) | 0;
          d = (sn1 - 768) | 0; sInd = (sInd + (d < 0 ? -d : d)) | 0;
          d = (sn2 - 768) | 0; sInd = (sInd + (d < 0 ? -d : d)) | 0;
          d = (sn3 - 256) | 0; sInd = (sInd + (d < 0 ? -d : d)) | 0;
          d = (sn4 - 256) | 0; sInd = (sInd + (d < 0 ? -d : d)) | 0;
          d = (sn5 - 256) | 0; sInd = (sInd + (d < 0 ? -d : d)) | 0;
          d = (sn6 - 512) | 0; sInd = (sInd + (d < 0 ? -d : d)) | 0;

          const totalStopErr = (sErr + ((Math.imul(sInd, 115) >> 8) | 0)) | 0;
          const stopErrCap = stopGuardOn ? 640 : MAX_STOP_ERR_Q8;
          if (totalStopErr <= stopErrCap) {
            const trailIdx = (cursor + Math.imul(7, step)) | 0;
            // H2/F1: When cribMatch or stopGuard is active, require >= ~3.52 modules trailing quiet zone
            // (strictly > 3.0) so Stop's own 3-module internal space cannot validate a false early Stop.
            // F1 (`stopGuard`) additionally requires an actually observed trailing light space (rejects
            // clipped tails ending on a bar at scanline boundary) and mean-scale Stop width consistency.
            const minTrailW = (stopGuardOn || cribFlagOn)
              ? ((Math.imul(prevCharW, 82) >> 8) | 0)
              : (prevCharW >> 2);
            let trailOk = stopGuardOn
              ? (trailIdx >= 0 && trailIdx < rc && runIsBar[trailIdx] === 0 && runWidthsQ8[trailIdx] >= minTrailW)
              : (trailIdx < 0 || trailIdx >= rc || runWidthsQ8[trailIdx] >= minTrailW);
            if (trailOk && stopGuardOn) {
              const meanCharW = (dataSpanQ8 / symCount) | 0;
              const expStopMean = (Math.imul(meanCharW, 303) >> 8) | 0;
              if (
                stopSum < ((Math.imul(expStopMean, 174) >> 8) | 0) ||
                stopSum > ((Math.imul(expStopMean, 371) >> 8) | 0)
              ) {
                trailOk = false;
              }
            }
            if (trailOk && mfOn) {
              // BL3 (`matchFilter`) + F1 (`stopGuard`): share Stop correlation & scale at Stop end
              let localStopScore = state.mfStopScore | 0;
              if (mfStopCorr !== null && mfLineLen > 0) {
                let stopCenterPx = 0;
                if (multiHit === 1) {
                  const runLo = step === 1 ? cursor : ((cursor - 6) | 0);
                  stopCenterPx = (mfOriginQ8 + state.prefixPosQ8[runLo] + (stopSum >> 1)) >> 8;
                } else if (step === 1) {
                  stopCenterPx = (mfOriginQ8 + startRunPxQ8 + dataSpanQ8 + (stopSum >> 1)) >> 8;
                } else {
                  stopCenterPx = (mfOriginQ8 + startRunPxQ8 - dataSpanQ8 - (stopSum >> 1)) >> 8;
                }
                let loP = (stopCenterPx - 5) | 0;
                if (loP < 0) loP = 0;
                let hiP = (stopCenterPx + 5) | 0;
                if (hiP >= mfLineLen) hiP = (mfLineLen - 1) | 0;
                localStopScore = 0;
                for (let p = loP; p <= hiP; p++) {
                  const sc = mfStopCorr[p] | 0;
                  if (sc > localStopScore) localStopScore = sc;
                }
              }
              state.lastStopCorrQ10 = localStopScore;
              const minStopCorr = stopGuardOn ? 380 : 300;
              if (localStopScore < minStopCorr) {
                trailOk = false;
              } else if (stopGuardOn && multiHit === 0 && mfScaleQ8 >= 256) {
                const expStopMF = Math.imul(mfScaleQ8, 13);
                if (
                  stopSum < ((Math.imul(expStopMF, 154) >> 8) | 0) ||
                  stopSum > ((Math.imul(expStopMF, 435) >> 8) | 0)
                ) {
                  trailOk = false;
                }
              }
            }
            if (trailOk) {
              stopSpanQ8 = stopSum;
              stopped = 1;
              break;
            }
          }
        }
      }

      // Decode next 6-run symbol (0..102)
      const cEnd = (cursor + Math.imul(5, step)) | 0;
      if (cEnd < 0 || cEnd >= rc) break;

      const c0 = runWidthsQ8[cursor] | 0;
      const c1 = runWidthsQ8[(cursor + step) | 0] | 0;
      const c2 = runWidthsQ8[(cursor + (step << 1)) | 0] | 0;
      const c3 = runWidthsQ8[(cursor + Math.imul(3, step)) | 0] | 0;
      const c4 = runWidthsQ8[(cursor + (step << 2)) | 0] | 0;
      const c5 = runWidthsQ8[(cursor + Math.imul(5, step)) | 0] | 0;
      const charSum = (c0 + c1 + c2 + c3 + c4 + c5) | 0;

      // Local character-width continuity check ([0.66x .. 1.46x])
      const minW = (Math.imul(prevCharW, 169) >> 8) | 0;
      const maxW = (Math.imul(prevCharW, 374) >> 8) | 0;
      if (charSum < minW || charSum > maxW) break;

      const hc = charSum >> 1;
      const cn0 = ((Math.imul(c0, 2816) + hc) / charSum) | 0;
      const cn1 = ((Math.imul(c1, 2816) + hc) / charSum) | 0;
      const cn2 = ((Math.imul(c2, 2816) + hc) / charSum) | 0;
      const cn3 = ((Math.imul(c3, 2816) + hc) / charSum) | 0;
      const cn4 = ((Math.imul(c4, 2816) + hc) / charSum) | 0;
      const cn5 = ((Math.imul(c5, 2816) + hc) / charSum) | 0;
      const ce0 = (cn0 + cn1) | 0;
      const ce1 = (cn1 + cn2) | 0;
      const ce2 = (cn2 + cn3) | 0;
      const ce3 = (cn3 + cn4) | 0;

      let bestCode = 0;
      let bestErr = 999999;
      for (let code = 0; code < 103; code++) {
        const p = Math.imul(code, 6);
        const ep = code << 2;

        let d = (ce0 - eQ8[ep]) | 0;
        let err = d < 0 ? -d : d;
        d = (ce1 - eQ8[ep + 1]) | 0;
        err = (err + (d < 0 ? -d : d)) | 0;
        d = (ce2 - eQ8[ep + 2]) | 0;
        err = (err + (d < 0 ? -d : d)) | 0;
        d = (ce3 - eQ8[ep + 3]) | 0;
        err = (err + (d < 0 ? -d : d)) | 0;

        if (err >= bestErr) continue; // fast branch prune

        let ind = 0;
        d = (cn0 - patQ8[p]) | 0;
        ind = (ind + (d < 0 ? -d : d)) | 0;
        d = (cn1 - patQ8[p + 1]) | 0;
        ind = (ind + (d < 0 ? -d : d)) | 0;
        d = (cn2 - patQ8[p + 2]) | 0;
        ind = (ind + (d < 0 ? -d : d)) | 0;
        d = (cn3 - patQ8[p + 3]) | 0;
        ind = (ind + (d < 0 ? -d : d)) | 0;
        d = (cn4 - patQ8[p + 4]) | 0;
        ind = (ind + (d < 0 ? -d : d)) | 0;
        d = (cn5 - patQ8[p + 5]) | 0;
        ind = (ind + (d < 0 ? -d : d)) | 0;

        const totalErr = (err + ((Math.imul(ind, 115) >> 8) | 0)) | 0;
        if (totalErr < bestErr) {
          bestErr = totalErr;
          bestCode = code;
        }
      }

      if (cribFlagOn) {
        state.cribSymbolsFull = (state.cribSymbolsFull + 1) | 0;
      }

      if (bestErr > MAX_CHAR_ERR_Q8) break;

      let conf = (1024 - ((Math.imul(bestErr, 1024) / (MAX_CHAR_ERR_Q8 + 150)) | 0)) | 0;
      if (conf < 48) conf = 48;
      workSymbols[symCount] = bestCode;
      workConfsQ10[symCount] = conf;
      if (repairOn) {
        const nb = Math.imul(symCount, 6);
        workNormQ8[nb] = cn0; workNormQ8[nb + 1] = cn1; workNormQ8[nb + 2] = cn2;
        workNormQ8[nb + 3] = cn3; workNormQ8[nb + 4] = cn4; workNormQ8[nb + 5] = cn5;
      }
      confSum = (confSum + conf) | 0;
      symCount = (symCount + 1) | 0;

      // Smooth integer tracking: prevCharW = (166 * prevCharW + 90 * charSum) >> 8
      if (stopGuardOn || mfOn) dataSpanQ8 = (dataSpanQ8 + charSum) | 0;
      prevCharW = ((Math.imul(prevCharW, 166) + Math.imul(charSum, 90)) >> 8) | 0;
      cursor = (cursor + Math.imul(6, step)) | 0;
    }

    if (stopped === 1 && symCount >= 3) {
      const avgConfQ10 = (confSum / symCount) | 0;

      // F1 (`stopGuard`): Pure-integer span consistency & oblique-tail Mod-103 collision guard.
      // Root cause on oblique low-PPM (~1.35 px/mod) tails (e.g. `fc-tele-30-3p5` cell R4C1
      // `tsX41A00013B` -> `tsX41A00013!`): the 2-px central-difference kernel (`s[i+1]-s[i-1]`)
      // pushes apart opposing edges of <1.5 px 1-module runs, severely distorting run ratios across
      // the barcode (`avgConfQ10 ~ 385..442`) and flipping both the last data symbol ('B'=34 -> '!'=1,
      // conf ~ 369..424) and Mod-103 check symbol (99 -> 12, conf ~ 261..332) into a Mod-103
      // coincidence (`12*(1-34) ≡ 12-99 mod 103`) repeated across adjacent scanlines.
      // Rejecting low-confidence/distorted or span-inconsistent candidates here lets consensus
      // fall through to the blur/low-PPM-resilient mid-crossing extractor (which decodes the true
      // label at `avgConfQ10 ~ 949`). Zero allocations, pure 32-bit integer arithmetic.
      let guardOk = 1;
      let confGuardOnly = 0; // R3: guard failed only on the symbol-confidence tests (a repair candidate), not on span
      if (stopGuardOn) {
        const meanCharW = (dataSpanQ8 / symCount) | 0;
        const totalSpanQ8 = (dataSpanQ8 + stopSpanQ8) | 0;
        const totalMods = (Math.imul(symCount, 11) + 13) | 0;
        const avgEndCharW = (startSum + prevCharW) >> 1;
        const expTotalQ8 = ((Math.imul(avgEndCharW, totalMods) + 5) / 11) | 0;

        if (
          prevCharW < ((Math.imul(startSum, 159) >> 8) | 0) ||
          prevCharW > ((Math.imul(startSum, 512) >> 8) | 0) ||
          prevCharW < ((Math.imul(meanCharW, 184) >> 8) | 0) ||
          prevCharW > ((Math.imul(meanCharW, 353) >> 8) | 0) ||
          totalSpanQ8 < ((Math.imul(expTotalQ8, 205) >> 8) | 0) ||
          totalSpanQ8 > ((Math.imul(expTotalQ8, 318) >> 8) | 0)
        ) {
          guardOk = 0;
        } else if (fastDecoded === 0) {
          const checkConf = workConfsQ10[(symCount - 1) | 0] | 0;
          const lastDataConf = workConfsQ10[(symCount - 2) | 0] | 0;
          if (avgConfQ10 < 480 || checkConf < 380 || ((lastDataConf + checkConf) | 0) < 820) {
            guardOk = 0;
            confGuardOnly = 1;
          } else {
            // Mod-103 is prime: any aligned false decode requires >= 2 simultaneously misread symbols.
            // Track the 2nd-lowest symbol confidence and reject if >= 2 symbols are weak (< 360).
            let min1 = 1024;
            let min2 = 1024;
            for (let k = 0; k < symCount; k++) {
              const ck = workConfsQ10[k] | 0;
              if (ck < min1) {
                min2 = min1;
                min1 = ck;
              } else if (ck < min2) {
                min2 = ck;
              }
            }
            if (min2 < 360) { guardOk = 0; confGuardOnly = 1; }
          }
        }
      }

      if (guardOk === 0) {
        // R3: a read the confidence guard would drop may still be a 1-2 weak-symbol repair candidate
        if (!(repairOn && confGuardOnly === 1 && fastDecoded === 0)) continue;
        if (verifyCode128Checksum(workSymbols, symCount) === 1) continue;
      }

      let modOk = guardOk === 0 ? 0 : verifyCode128Checksum(workSymbols, symCount);
      let repairTag = 0;
      if (modOk === 0 && repairOn && fastDecoded === 0) {
        state.repaired = 0;
        repairTag = repairChecksumRead(state, symCount);
        if (repairTag !== 0) modOk = 1;
      }
      if (modOk === 0 && guardOk === 0) continue;
      let minConfQ10 = 1024;
      if (modOk === 1 && repairOn) {
        for (let k = 0; k < symCount; k++) if (workConfsQ10[k] < minConfQ10) minConfQ10 = workConfsQ10[k];
        state.minConfQ10 = minConfQ10;
      }

      if (modOk === 1) {
        const payloadLen = decodeCode128SymbolsToBytes(workSymbols, symCount, state.payloadBytes);
        if (payloadLen > 0) {
          for (let k = 0; k < symCount; k++) {
            state.symbols[k] = workSymbols[k];
            state.symbolConfsQ10[k] = workConfsQ10[k];
          }
          state.symbolCount = symCount;
          state.checksumOk = 1;
          state.stopFound = 1;
          state.avgConfidenceQ10 = avgConfQ10;
          state.payloadLen = payloadLen;

          if (multiHit === 0) {
            state.spanRunA = i;
            state.spanRunB = (cursor + Math.imul(6, step)) | 0;
            return 2;
          }

          // Multi-hit mode: record unique hit + pixel span along scanline, then keep scanning
          const hcNow = state.hitCount | 0;
          let dup = 0;
          for (let h = 0; h < hcNow; h++) {
            if (state.hitPayloadLens[h] !== payloadLen) continue;
            const hBase = Math.imul(h, MAX_CODE128_PAYLOAD);
            let same = 1;
            for (let k = 0; k < payloadLen; k++) {
              if (state.hitPayloads[(hBase + k) | 0] !== state.payloadBytes[k]) {
                same = 0;
                break;
              }
            }
            if (same === 1) { dup = 1; break; }
          }
          if (dup === 0 && hcNow < MAX_LINE_HITS) {
            const pBase = Math.imul(hcNow, MAX_CODE128_PAYLOAD);
            for (let k = 0; k < payloadLen; k++) state.hitPayloads[(pBase + k) | 0] = state.payloadBytes[k];
            state.hitPayloadLens[hcNow] = payloadLen;

            const sBase = Math.imul(hcNow, MAX_CODE128_SYMBOLS);
            for (let k = 0; k < symCount; k++) state.hitSymbols[(sBase + k) | 0] = workSymbols[k];
            state.hitSymbolCounts[hcNow] = symCount;
            state.hitMinConf[hcNow] = minConfQ10;
            state.hitRepaired[hcNow] = repairTag;
            state.hitRepairPos0[hcNow] = repairTag !== 0 ? state.repairPos0 : -1;
            state.hitRepairPos1[hcNow] = repairTag !== 0 ? state.repairPos1 : -1;

            const runA = i;
            const runB = (cursor + Math.imul(6, step)) | 0;
            const loRun = runA < runB ? runA : runB;
            const hiRun = runA > runB ? runA : runB;
            state.hitStartPx[hcNow] = state.prefixPosQ8[loRun] / 256.0;
            state.hitEndPx[hcNow] = state.prefixPosQ8[hiRun + 1] / 256.0;
            state.hitCount = (hcNow + 1) | 0;
          }

          state.repaired = 0;
          // Jump past this barcode's Stop pattern and keep scanning this scanline
          i = (cursor + Math.imul(6, step)) | 0;
        }
      } else if (state.checksumOk === 0 && (state.stopFound === 0 || avgConfQ10 > state.avgConfidenceQ10)) {
        for (let k = 0; k < symCount; k++) {
          state.symbols[k] = workSymbols[k];
          state.symbolConfsQ10[k] = workConfsQ10[k];
        }
        state.symbolCount = symCount;
        state.stopFound = 1;
        state.avgConfidenceQ10 = avgConfQ10;
      }
    }
  }

  return multiHit === 1 ? (state.hitCount > 0 ? 2 : state.stopFound) : state.stopFound;
}

/**
 * Decodes a Code 128 candidate from Stage 3 Q8 fixed-point run widths (forward & reverse).
 * Strictly zero heap allocations and zero float boxing.
 */
export function decodeCode128FromRuns(runWidthsQ8, runIsBar, runCount, state) {
  state.repaired = 0;
  state.repairPos0 = -1;
  state.repairPos1 = -1;
  state.symbolCount = 0;
  state.checksumOk = 0;
  state.stopFound = 0;
  state.avgConfidenceQ10 = 0;
  state.payloadLen = 0;

  const firstDir = ((state.flags & FLAG_MATCH_FILTER) !== 0 && state.mfValid === 1 && state.mfDir === -1) ? -1 : 1;
  const first = tryDecodeDirection(runWidthsQ8, runIsBar, runCount, firstDir, state, 0);
  if (first === 2) return 2;

  const second = tryDecodeDirection(runWidthsQ8, runIsBar, runCount, -firstDir, state, 0);
  if (second === 2) return 2;

  // GR (`gapRepair`): plain (and checksumRepair) decode failed both ways: try bounded gap re-segmentation
  if ((state.flags & FLAG_GAP_REPAIR) !== 0 && gapRepairRuns(runWidthsQ8, runIsBar, runCount, state) === 1) {
    state.spanRunA = state.gapSpanLo;
    state.spanRunB = state.gapSpanHi;
    return 2;
  }

  return state.stopFound;
}

/**
 * Decodes ALL valid Code 128 barcodes crossed by a single scanline (both forward & reverse),
 * storing each unique hit + its exact pixel span along the scanline in `state.hit*`.
 * Essential when stacked cartons share a horizontal/vertical seam and merge into one cluster.
 *
 * @returns {number} Number of distinct Mod-103-valid Code 128 barcodes found on this scanline
 */
export function decodeAllCode128FromRuns(runWidthsQ8, runIsBar, runCount, state) {
  state.repaired = 0;
  state.symbolCount = 0;
  state.checksumOk = 0;
  state.stopFound = 0;
  state.avgConfidenceQ10 = 0;
  state.payloadLen = 0;
  state.hitCount = 0;

  // Build prefix pixel offsets once per scanline (Q8 integers, zero allocations)
  const rc = runCount | 0;
  const pref = state.prefixPosQ8;
  let acc = 0;
  pref[0] = 0;
  for (let r = 0; r < rc; r++) {
    acc = (acc + runWidthsQ8[r]) | 0;
    pref[r + 1] = acc;
  }

  tryDecodeDirection(runWidthsQ8, runIsBar, rc, 1, state, 1);
  tryDecodeDirection(runWidthsQ8, runIsBar, rc, -1, state, 1);
  // GR (`gapRepair`): no plain hit on this scanline: try bounded gap re-segmentation and bank it as one hit
  if (state.hitCount === 0 && (state.flags & FLAG_GAP_REPAIR) !== 0 &&
      gapRepairRuns(runWidthsQ8, runIsBar, rc, state) === 1) {
    const payloadLen = state.payloadLen | 0;
    for (let k = 0; k < payloadLen; k++) state.hitPayloads[k] = state.payloadBytes[k];
    state.hitPayloadLens[0] = payloadLen;
    const symCount = state.symbolCount | 0;
    for (let k = 0; k < symCount; k++) state.hitSymbols[k] = state.symbols[k];
    state.hitSymbolCounts[0] = symCount;
    state.hitMinConf[0] = state.minConfQ10;
    state.hitRepaired[0] = 3;
    state.hitRepairPos0[0] = state.repairPos0;
    state.hitRepairPos1[0] = state.repairPos1;
    state.hitStartPx[0] = pref[state.gapSpanLo] / 256.0;
    state.hitEndPx[0] = pref[state.gapSpanHi + 1] / 256.0;
    state.hitCount = 1;
    state.repaired = 0;
  }
  return state.hitCount;
}

/**
 * BL1 (`moduleEst`): Crib-first module-width estimator on Stage 3 Q8 runs.
 * Scans forward and reverse for Start B (104) + 't' (84), 's' (83), 'X' (56) (44 modules total)
 * and writes `moduleWidthQ8 = cribSpanQ8 / 44`, `modulePeakStrength` (Q10), and `moduleSource = 1`
 * onto `outScanState`. Pure 32-bit integer arithmetic, zero heap allocations.
 *
 * @returns {number} 1 if tsX crib matched, 0 otherwise
 */
export function findTsxCribModuleWidthQ8(runWidthsQ8, runIsBar, runCount, outScanState) {
  const rc = runCount | 0;
  if (rc < 25) return 0;

  const patQ8 = CODE128_PATTERNS_Q8;
  const eQ8 = CODE128_E_SUMS_Q8;
  const startP = CODE128_START_B * 6;
  const startEP = CODE128_START_B << 2;

  const MIN_CHAR_SUM_Q8 = 11 << 8;
  const MAX_CHAR_SUM_Q8 = 440 << 8; // supports close-range up to 40 px/mod
  const MAX_START_ERR_Q8 = 560;

  let bestErr = 2200;
  let bestModQ8 = 0;

  for (let dPass = 0; dPass < 2; dPass++) {
    const step = dPass === 0 ? 1 : -1;
    const startIdx = step === 1 ? 0 : ((rc - 1) | 0);
    const endLimit = step === 1 ? ((rc - 24) | 0) : 23;

    for (let i = startIdx; step === 1 ? (i <= endLimit) : (i >= endLimit); i = (i + step) | 0) {
      if (runIsBar[i] !== 1) continue;

      const r0 = runWidthsQ8[i] | 0;
      const r1 = runWidthsQ8[(i + step) | 0] | 0;
      const r2 = runWidthsQ8[(i + (step << 1)) | 0] | 0;
      const r3 = runWidthsQ8[(i + Math.imul(3, step)) | 0] | 0;
      const r4 = runWidthsQ8[(i + (step << 2)) | 0] | 0;
      const r5 = runWidthsQ8[(i + Math.imul(5, step)) | 0] | 0;

      const startSum = (r0 + r1 + r2 + r3 + r4 + r5) | 0;
      if (startSum < MIN_CHAR_SUM_Q8 || startSum > MAX_CHAR_SUM_Q8) continue;

      const quietIdx = (i - step) | 0;
      if (quietIdx >= 0 && quietIdx < rc) {
        if (runWidthsQ8[quietIdx] < ((Math.imul(startSum, 74) >> 8) | 0)) continue;
      }

      const halfSum = startSum >> 1;
      const n0 = ((Math.imul(r0, 2816) + halfSum) / startSum) | 0;
      const n1 = ((Math.imul(r1, 2816) + halfSum) / startSum) | 0;
      const n2 = ((Math.imul(r2, 2816) + halfSum) / startSum) | 0;
      const n3 = ((Math.imul(r3, 2816) + halfSum) / startSum) | 0;
      const n4 = ((Math.imul(r4, 2816) + halfSum) / startSum) | 0;
      const n5 = ((Math.imul(r5, 2816) + halfSum) / startSum) | 0;

      let d = ((n0 + n1) - eQ8[startEP]) | 0;
      let err = d < 0 ? -d : d;
      d = ((n1 + n2) - eQ8[startEP + 1]) | 0;
      err = (err + (d < 0 ? -d : d)) | 0;
      d = ((n2 + n3) - eQ8[startEP + 2]) | 0;
      err = (err + (d < 0 ? -d : d)) | 0;
      d = ((n3 + n4) - eQ8[startEP + 3]) | 0;
      err = (err + (d < 0 ? -d : d)) | 0;
      if (err > MAX_START_ERR_Q8) continue;

      let ind = 0;
      d = (n0 - patQ8[startP]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
      d = (n1 - patQ8[startP + 1]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
      d = (n2 - patQ8[startP + 2]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
      d = (n3 - patQ8[startP + 3]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
      d = (n4 - patQ8[startP + 4]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;
      d = (n5 - patQ8[startP + 5]) | 0; ind = (ind + (d < 0 ? -d : d)) | 0;

      const totalStartErr = (err + ((Math.imul(ind, 115) >> 8) | 0)) | 0;
      if (totalStartErr > MAX_START_ERR_Q8) continue;

      const cursor = (i + Math.imul(6, step)) | 0;
      let cribSum = 0;
      for (let k = 0; k < 18; k++) {
        cribSum = (cribSum + runWidthsQ8[(cursor + Math.imul(k, step)) | 0]) | 0;
      }
      const total44 = (startSum + cribSum) | 0;
      if (total44 < (startSum << 1) || total44 > (startSum << 3) || total44 <= 256) continue;

      const scaleQ22 = ((184549376 + (total44 >> 1)) / total44) | 0;
      const maxCribRunQ8 = total44 >> 3;
      let cribErr = 0;
      for (let k = 0; k < 18; k++) {
        const rw = runWidthsQ8[(cursor + Math.imul(k, step)) | 0] | 0;
        if (rw > maxCribRunQ8) { cribErr = 2200; break; }
        const normQ8 = ((Math.imul(rw, scaleQ22) + 8192) >> 14) | 0;
        const cd = (normQ8 - TSX_CRIB_RUNS_Q8[k]) | 0;
        cribErr = (cribErr + (cd < 0 ? -cd : cd)) | 0;
        if (cribErr >= bestErr) break;
      }
      if (cribErr < bestErr) {
        bestErr = cribErr;
        bestModQ8 = ((total44 + 22) / 44) | 0;
      }
    }
  }

  if (bestModQ8 > 0) {
    let strengthQ10 = (1024 - ((Math.imul(bestErr, 1024) / 2200) | 0)) | 0;
    if (strengthQ10 < 64) strengthQ10 = 64;
    else if (strengthQ10 > 1024) strengthQ10 = 1024;
    outScanState.moduleWidthQ8 = bestModQ8;
    outScanState.modulePeakStrength = strengthQ10;
    outScanState.moduleSource = 1;
    return 1;
  }
  return 0;
}
