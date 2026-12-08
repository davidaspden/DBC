/**
 * H3 — Single Source of Truth for Worker Feature-Flag Bitmasks (`src/worker/flagbits.js`).
 *
 * Pure constants only (no UI/DOM/localStorage dependencies) so both `src/flags.js`
 * and dedicated Web Workers (`src/worker/*.js`) import the exact same 32-bit integer
 * bit definitions cleanly. Hot loops check `(state.flags & FLAG_*) !== 0` with zero allocations.
 */

export const FLAG_VERT_FALLBACK = 1 << 0;          // W1
export const FLAG_EXTRA_LINES = 1 << 1;            // W2
export const FLAG_CRIB_MATCH = 1 << 2;             // W3
export const FLAG_REQUIRE_PREFIX = 1 << 3;         // W4
export const FLAG_REQUIRE_PREFIX_STRICT = 1 << 4;  // W4 (exclusive strict mode)
export const FLAG_PREFIX_STACK = 1 << 5;           // W5
export const FLAG_ILLUM_NORM = 1 << 6;             // W6
export const FLAG_SUBPIX_EDGES = 1 << 7;           // W7
export const FLAG_SCAN_SMOOTH = 1 << 8;            // W8
export const FLAG_ROI_SMALL_CODES = 1 << 9;        // W9
export const FLAG_VERTICAL_MODE = 1 << 10;         // W10
export const FLAG_DEBLUR_1D = 1 << 11;             // W12
export const FLAG_FLOW_ON = 1 << 12;               // W13
export const FLAG_STOP_GUARD = 1 << 13;            // F1
export const FLAG_DECODE_ANCHOR = 1 << 14;         // B8
export const FLAG_MODULE_EST = 1 << 15;            // BL1 - module width estimate (crib-first)
export const FLAG_BLUR_EDGES = 1 << 16;            // BL2 - fallback blur-resilient edges
export const FLAG_MATCH_FILTER = 1 << 17;          // BL3 - matched filter start/stop (extends cribMatch)
export const FLAG_ROI_MULTISCALE = 1 << 18;        // BL4 - multi-scale structure tensor
export const FLAG_SOFT_DECODE = 1 << 19;           // BL5 - soft/DP run decoding (guarded)
export const FLAG_FLOW_TENSOR_TILES = 1 << 20;     // P4  - tensor-placed flow tiles
export const FLAG_PREDICT_ROI = 1 << 21;           // P11 - predicted RoIs decoded first
export const FLAG_SKIP_LOCKED = 1 << 22;           // P13 - skip locked cells in Top-K
export const FLAG_EARLY_REJECT = 1 << 23;          // P8  - early false-candidate reject
export const FLAG_ROI_RANK = 1 << 24;              // P9  - contrast*sharpness RoI ranking + budget
export const FLAG_TILT_SCALE = 1 << 25;            // P16 - cos(pitch) tilt scaling for bottom row
export const FLAG_BAR_BLOOM = 1 << 26;              // R1  - shallow 1-mod bar mid-level retry (print gain / blur)
export const FLAG_SHEAR_FAILOVER = 1 << 27;         // R2  - sheared-label failover: rescan along the cluster PCA major axis
export const FLAG_CHECKSUM_REPAIR = 1 << 28;        // R3  - Mod-103 single-erasure solve + unique top-k list decode of weak symbols
export const FLAG_GAP_REPAIR = 1 << 29;             // GR  - bidirectional gap re-segmentation of split / merged runs
export const FLAG_TWO_BANKS = 1 << 30;              // TB  - cross-scanline stitch of a trusted prefix + trusted suffix

export const WORKER_FLAG_BITS = Object.freeze({
  vertFallback:        FLAG_VERT_FALLBACK,
  extraLines:          FLAG_EXTRA_LINES,
  cribMatch:           FLAG_CRIB_MATCH,
  requirePrefix:       FLAG_REQUIRE_PREFIX,
  requirePrefixStrict: FLAG_REQUIRE_PREFIX_STRICT,
  prefixStack:         FLAG_PREFIX_STACK,
  illumNorm:           FLAG_ILLUM_NORM,
  subpixEdges:         FLAG_SUBPIX_EDGES,
  scanSmooth:          FLAG_SCAN_SMOOTH,
  roiSmallCodes:       FLAG_ROI_SMALL_CODES,
  verticalMode:        FLAG_VERTICAL_MODE,
  deblur1d:            FLAG_DEBLUR_1D,
  flowOn:              FLAG_FLOW_ON,
  stopGuard:           FLAG_STOP_GUARD,
  decodeAnchor:        FLAG_DECODE_ANCHOR,
  moduleEst:           FLAG_MODULE_EST,
  blurEdges:           FLAG_BLUR_EDGES,
  matchFilter:         FLAG_MATCH_FILTER,
  roiMultiscale:       FLAG_ROI_MULTISCALE,
  softDecode:          FLAG_SOFT_DECODE,
  flowTensorTiles:     FLAG_FLOW_TENSOR_TILES,
  predictRoi:          FLAG_PREDICT_ROI,
  skipLocked:          FLAG_SKIP_LOCKED,
  earlyReject:         FLAG_EARLY_REJECT,
  roiRank:             FLAG_ROI_RANK,
  tiltScale:           FLAG_TILT_SCALE,
  barBloom:            FLAG_BAR_BLOOM,
  shearFailover:       FLAG_SHEAR_FAILOVER,
  checksumRepair:      FLAG_CHECKSUM_REPAIR,
  gapRepair:           FLAG_GAP_REPAIR,
  twoBanks:            FLAG_TWO_BANKS,
});
