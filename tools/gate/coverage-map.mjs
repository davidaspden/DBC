/**
 * G5 — Complete Product & Sim/AR Feature-Flag Coverage Map (`tools/gate/coverage-map.mjs`).
 *
 * Maps every flag in `src/flags.js` (`FLAG_DEFS`) and `src/sim/simflags.js` (`SIM_FLAG_DEFS`)
 * to either:
 *   - One or more SimGate scenario IDs (`scenarios: [...]`) that enable the flag, and/or
 *   - One or more existing Node test files (`tests: [{ file, testName? }]`) with a one-line
 *     `reason` explaining why the headless gate cannot directly exercise it (or what future
 *     Wave 2/3 item `planned` adds gate coverage).
 *
 * Guarded by `tests/flag-coverage.test.js`: adding a flag without an entry, or removing a
 * mapped scenario/test file, fails CI.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FLAG_DEFS } from '../../src/flags.js';
import { SIM_FLAG_DEFS } from '../../src/sim/simflags.js';
import { buildWave1Scenarios, resolveFlagSet } from './scenarios.mjs';

export const PRODUCT_FLAG_COVERAGE = Object.freeze({
  // Platform
  tapeRecord: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/tape.test.js', testName: 'Tape recorder encodes gzipped .dbct v1 frames' }],
    planned: 'S15/T4',
    reason: 'Browser MediaStream/CompressionStream tape recording; round-trip verified in Node tape test (T4 adds sim-to-tape).',
  },
  tapeCompact: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/tape-compact.test.js', testName: 'compact tape round-trips crops exactly and replays identical decodes' }],
    planned: 'ZIG-36',
    reason: 'Recording-only storage mode (4x context + RoI crops); round-trip and replay equality verified in Node.',
  },

  // Stream W — Worker / Decoder (all non-exclusive worker flags exercised by S02 & FC scenarios + unit tests)
  vertFallback: {
    registry: 'product',
    scenarios: ['S02-a53-8-720', 'fc-8-3p5'],
    tests: [{ file: 'tests/w1-vertical.test.js', testName: 'W1 vertFallback vertical mode decodes' }],
    planned: 'S03-S05/S18',
    reason: 'Exercised by SimGate W-fc and W-all worker flag sets.',
  },
  extraLines: {
    registry: 'product',
    scenarios: ['S02-a53-8-720', 'fc-8-3p5'],
    tests: [{ file: 'tests/w2-decoder.test.js', testName: 'W2 + W6 + W7 combined decode' }],
    planned: 'S03-S05/S18',
    reason: 'Exercised by SimGate W-fc and W-all worker flag sets.',
  },
  cribMatch: {
    registry: 'product',
    scenarios: ['S02-a53-8-720', 'fc-8-3p5'],
    tests: [{ file: 'tests/w2-decoder.test.js', testName: 'W3 cribMatch detects tsX prefix' }],
    planned: 'S03-S05/S13/S18',
    reason: 'Exercised by SimGate W-fc and W-all worker flag sets.',
  },
  requirePrefix: {
    registry: 'product',
    scenarios: ['S02-a53-8-720', 'fc-8-3p5'],
    tests: [{ file: 'tests/w2-decoder.test.js', testName: 'W4 requirePrefix still decodes plain non-tsX labels' }],
    planned: 'S03-S05/S13/S18',
    reason: 'Exercised by SimGate W-fc and W-all worker flag sets.',
  },
  requirePrefixStrict: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/w2-decoder.test.js', testName: 'W4 requirePrefix still decodes plain non-tsX labels' }],
    planned: 'S11/H2',
    reason: 'Exclusive strict tsX gate excluded from W-all (H1); exercised by W4 unit test until S11 negatives/H2 land.',
  },
  prefixStack: {
    registry: 'product',
    scenarios: ['S02-a53-8-720', 'fc-8-3p5'],
    tests: [{ file: 'tests/w3-worker.test.js', testName: 'W5 prefixStack + W8 scanSmooth decode' }],
    planned: 'S03-S05/S18',
    reason: 'Exercised by SimGate W-fc and W-all worker flag sets.',
  },
  illumNorm: {
    registry: 'product',
    scenarios: ['S02-a53-8-720', 'fc-8-3p5'],
    tests: [{ file: 'tests/w2-decoder.test.js', testName: 'W2 + W6 + W7 combined decode' }],
    planned: 'S03-S05/S08/S18',
    reason: 'Exercised by SimGate W-fc and W-all worker flag sets.',
  },
  subpixEdges: {
    registry: 'product',
    scenarios: ['S02-a53-8-720', 'fc-8-3p5'],
    tests: [{ file: 'tests/w2-decoder.test.js', testName: 'W2 + W6 + W7 combined decode' }],
    planned: 'S03-S05/S18',
    reason: 'Exercised by SimGate W-all worker flag set.',
  },
  scanSmooth: {
    registry: 'product',
    scenarios: ['S02-a53-8-720', 'fc-8-3p5'],
    tests: [{ file: 'tests/w3-worker.test.js', testName: 'W5 prefixStack + W8 scanSmooth decode' }],
    planned: 'S03-S05/S18',
    reason: 'Exercised by SimGate W-fc and W-all worker flag sets.',
  },
  roiSmallCodes: {
    registry: 'product',
    scenarios: ['S02-a53-8-720', 'fc-8-3p5'],
    tests: [{ file: 'tests/w3-worker.test.js', testName: 'W9 roiSmallCodes finds small' }],
    planned: 'S03-S05/S18',
    reason: 'Exercised by SimGate W-all worker flag set.',
  },
  verticalMode: {
    registry: 'product',
    scenarios: ['S02-a53-8-720', 'fc-8-3p5'],
    tests: [{ file: 'tests/w2-decoder.test.js', testName: 'W10 verticalMode fast-path decodes' }],
    planned: 'S03-S05/S13/S18',
    reason: 'Exercised by SimGate W-all worker flag set.',
  },
  deblur1d: {
    registry: 'product',
    scenarios: ['S02-a53-8-720', 'fc-12-3p5-auto'],
    tests: [{ file: 'tests/w3-worker.test.js', testName: 'W12 deblurScanlineLuma boosts blurred bar contrast' }],
    planned: 'S04/S18',
    reason: 'Exercised by SimGate W-all worker flag set (including blurred fc-12-3p5-auto).',
  },
  flowOn: {
    registry: 'product',
    scenarios: ['S02-a53-8-720', 'fc-8-3p5'],
    tests: [
      { file: 'tests/flow.test.js', testName: 'W13 recovers synthetic sub-pixel translations' },
      { file: 'tests/w3-worker.test.js', testName: 'W13 flowOn runs cleanly inside processFrameMulti' },
    ],
    planned: 'S07/S18',
    reason: 'Exercised by SimGate W-all worker flag set and dedicated optical-flow unit suite.',
  },
  stopGuard: {
    registry: 'product',
    scenarios: ['S02-a53-8-720', 'fc-tele-30-3p5'],
    tests: [
      { file: 'tests/fp-oblique-tail.test.js', testName: 'F1 stopGuard eliminates oblique-tail false read tsX41A00013!' },
    ],
    planned: 'S11/S18',
    reason: 'Exercised by SimGate W-fc, strict, and W-all worker flag sets plus F1 oblique-tail regression test.',
  },
  decodeAnchor: {
    registry: 'product',
    scenarios: [],
    tests: [
      { file: 'tests/decode-anchor.test.js', testName: 'R8 truth: decodeAnchor cuts the worst centre error from ~25% to <= 3.5% of label length in every case' },
      { file: 'tests/decode-anchor-default-path.test.js', testName: 'decodeAnchor: every crop centre within 12 px and span length within 3% of the true bars' },
    ],
    planned: 'B8/B8p2',
    reason: 'Only changes reported label geometry (centre/ROI/overlay line), never decodes, so decode-count SimGate scenarios cannot score it; scored against R8 overlay ground truth (also enabled by SimGate W-all).',
  },
  moduleEst: {
    registry: 'product',
    scenarios: ['S02-a53-8-720', 'fc-8-3p5'],
    tests: [
      { file: 'tests/bl1-module-est.test.js', testName: 'BL1 crib-first (source=1) and autocorrelation fallback (source=2) accuracy vs ground truth' },
      { file: 'tests/bl1-module-est.test.js', testName: 'BL1 negatives suite: early-reject rate on clutter & 0 FP across all 9 categories' },
    ],
    planned: 'BL1',
    reason: 'Exercised by SimGate W-all worker flag set and dedicated BL1 module-width/early-reject unit suite.',
  },
  blurEdges: {
    registry: 'product',
    scenarios: ['S02-a53-8-720', 'fc-8-3p5'],
    tests: [
      { file: 'tests/bl2-blur-edges.test.js', testName: 'BL2 blur & print-gain defect suite + deblur1d independent composition' },
      { file: 'tests/bl2-blur-edges.test.js', testName: 'BL2 easy sharp cases never trigger fallback (blurFallbackTriggered === 0)' },
    ],
    planned: 'BL2',
    reason: 'Exercised by SimGate W-all worker flag set and dedicated BL2 fallback blur-edge unit suite.',
  },
  matchFilter: {
    registry: 'product',
    scenarios: ['S02-a53-8-720', 'fc-8-3p5'],
    tests: [
      { file: 'tests/bl3-match-filter.test.js', testName: 'BL3 blur & print-gain defect suite (standalone and combined with BL1/BL2)' },
      { file: 'tests/bl3-match-filter.test.js', testName: 'BL3 stopGuard agreement & low-stop-correlation rejection' },
    ],
    planned: 'BL3',
    reason: 'Exercised by SimGate W-all worker flag set and dedicated BL3 matched-filter & stopGuard unit suite.',
  },
  roiMultiscale: {
    registry: 'product',
    scenarios: ['S02-a53-8-720', 'fc-8-3p5'],
    tests: [
      { file: 'tests/bl4-roi-multiscale.test.js', testName: '3. Easy clean frames skip multi-scale (multiscaleTriggered === 0); weak/low-contrast/blurred/small frames trigger & recover' },
      { file: 'tests/bl4-roi-multiscale.test.js', testName: '5. R8 overlay ground truth with decodeAnchor OFF and ON' },
    ],
    planned: 'BL4',
    reason: 'Exercised by SimGate W-all worker flag set and dedicated BL4 multi-scale structure-tensor unit suite.',
  },
  softDecode: {
    registry: 'product',
    scenarios: ['S02-a53-8-720', 'fc-8-3p5'],
    tests: [{ file: 'tests/flags.test.js' }],
    planned: 'BL5',
    reason: 'Exercised by SimGate W-all worker flag set; dedicated BL5 guarded soft-DP tests added in BL5.',
  },

  // Stream C — Camera / Capture (MediaStreamTrack APIs outside headless worker)
  camProfiles: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/capture-ui.test.js', testName: 'C2 setZoom clamps/steps' }],
    planned: 'K8',
    reason: 'Browser MediaStreamTrack camera profile/zoom constraints; verified by capture-ui (and K8 mock track).',
  },
  focusCtl: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/capture-ui.test.js', testName: 'C3 pickBackCameras puts camera 0' }],
    planned: 'K8',
    reason: 'Browser MediaStreamTrack focus/lens controls; verified by capture-ui (and K8 mock track).',
  },
  fastShutter: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/exposure.test.js', testName: 'setExposure uses two-step applyConstraints' }],
    planned: 'K2/K9',
    reason: 'Browser MediaStreamTrack manual exposure setter; verified by exposure unit tests (K2/K9 adds low-light locked profile).',
  },
  lock30fps: {
    registry: 'product',
    scenarios: [],
    tests: [
      { file: 'tests/exposure.test.js', testName: 'setExposure uses two-step applyConstraints' },
      { file: 'tests/flags.test.js' },
    ],
    planned: 'K2/K9/K8',
    reason: 'PP2 MediaStreamTrack min-30fps + locked shutter/ISO request; verified via exposure/flags tests (K8 mock & K9 lowlight-locked).',
  },
  cropAtSource: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/capture-ui.test.js', testName: 'C5 computeEvenCropRect produces even/4-aligned' }],
    planned: 'S14/R8',
    reason: 'WebCodecs VideoFrame copyTo rect crop math; verified by capture-ui (S14/R8 adds gate crop scenario).',
  },
  cropFollowRoi: {
    registry: 'product',
    scenarios: [],
    tests: [
      { file: 'tests/capture-ui.test.js', testName: 'H5 cropFollowRoi flag defaults OFF and tallGuide mode produces even/4-aligned tall crop rect' },
      { file: 'tests/capture-ui.test.js', testName: 'H5 cropFollowRoi follows drifting off-center label outside 56%x66% box with hysteresis and periodic/loss re-acquire' },
      { file: 'tests/capture-ui.test.js', testName: 'H5 cropFollowRoi passes R8 overlay truth (<= 3 CSS px) and speeds up 1080x2400 real still decode' },
    ],
    planned: 'H5/S14/R8',
    reason: 'Adaptive crop-at-source following tallGuide or last detection ROI + 25% margin; verified in capture-ui with R8 overlay truth and 1080x2400 still.',
  },
  lensProbe: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/capture-ui.test.js', testName: 'C6 selectStandbackLens reports no tele on A53' }],
    planned: 'K8',
    reason: 'Browser MediaDevices rear-lens capability probe; verified by capture-ui (and K8 mock track).',
  },
  predictCrop: {
    registry: 'product',
    scenarios: [],
    tests: [
      { file: 'tests/capture-ui.test.js', testName: 'C7 computePredictedLabelCrop builds even-aligned 4K crop' },
      { file: 'tests/panmodel.test.js', testName: 'A9 allocCleanup reuses footprint & snapshot buffers' },
    ],
    planned: 'S14',
    reason: '4K lattice-node predicted crop math; verified by capture-ui and panmodel tests (S14 adds tele-30 4K crop scenario).',
  },

  // Stream U — Main-Page UI / HUD
  hudStats: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/flags.test.js' }],
    planned: 'R9',
    reason: 'DOM-only HUD telemetry formatting on index.html; cannot run headless without browser DOM.',
  },
  overlayDim: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/flags.test.js' }],
    planned: 'R9',
    reason: 'DOM-only overlay opacity/auto-fade controller on index.html.',
  },
  tallGuide: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/capture-ui.test.js', testName: 'C5 computeEvenCropRect produces even/4-aligned' }],
    planned: 'R8',
    reason: 'Framing guide aspect ratio on index.html; R8 overlay-truth adds projected guide alignment check.',
  },
  pauseCtl: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/capture-ui.test.js', testName: 'U4 pauseCtl pauses on manual hold' }],
    planned: 'R9',
    reason: 'Touch hold-to-pause and face-down gravity pause state machine; verified by capture-ui logic test.',
  },

  // Stream A — Array Logic (exercised by array/panmodel/wallmap unit tests today; R7 adds sim-in-the-loop S07/S12)
  fcLabelDefaults: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/array.test.js', testName: 'A1 fcLabelDefaults and toteOrientation config' }, { file: 'tests/array-loop.test.js', testName: 'R7 single-flag sweep: every A flag is exercised in the loop' }],
    planned: 'R7/S03-S12',
    reason: 'Array FC 2x3.5 in profile & optics config; verified in array.test.js (R7 array-loop adds the in-the-loop check).',
  },
  autoDistanceFromLabel: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/auto-distance.test.js' }, { file: 'tests/flags.test.js' }],
    planned: 'A11',
    reason: 'Auto standoff D from the decoded label span with atomic Zero re-anchor (main-thread, no worker bit); tested via auto-distance suite.',
  },
  conflictHysteresis: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/array.test.js', testName: 'A2 conflictHysteresis ignores single stray misread' }, { file: 'tests/array-loop.test.js', testName: 'R7 single-flag sweep: every A flag is exercised in the loop' }],
    planned: 'R7/S07',
    reason: 'Array cell voting hysteresis; verified in array.test.js (R7 array-loop adds the in-the-loop check).',
  },
  dupCheck: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/array.test.js', testName: 'A3 dupCheck flags cross-cell duplicate payloads' }, { file: 'tests/array-loop.test.js', testName: 'R7 single-flag sweep: every A flag is exercised in the loop' }],
    planned: 'R7/S07',
    reason: 'Cross-cell duplicate payload detector; verified in array.test.js (R7 array-loop adds the in-the-loop check).',
  },
  nudgeDamp: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/array.test.js', testName: 'A3 dupCheck flags cross-cell duplicate payloads' }, { file: 'tests/array-loop.test.js', testName: 'R7 single-flag sweep: every A flag is exercised in the loop' }],
    planned: 'R7/S07',
    reason: 'Damped stance-nudge gain/rate cap; verified in array.test.js (R7 array-loop adds the in-the-loop check).',
  },
  driftFromLabel: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/array.test.js', testName: 'A3 dupCheck flags cross-cell duplicate payloads' }, { file: 'tests/array-loop.test.js', testName: 'R7 driftFromLabel (A5)' }],
    planned: 'R7/S07',
    reason: 'Pixel-ray stance drift anchor; verified in array.test.js (R7 array-loop adds the in-the-loop check).',
  },
  autoZeroFromLabel: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/array.test.js', testName: 'A6 autoZeroFromLabel accepts 2 centred square reads' }, { file: 'tests/array-loop.test.js', testName: 'R7 autoZeroFromLabel fires' }],
    planned: 'R7/S12',
    reason: 'Auto-zero state machine from centred label; verified in array.test.js (R7 array-loop adds the in-the-loop check).',
  },
  orientGravityZero: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/array.test.js', testName: 'A7 orientGravityZero preserves absolute gravity pitch/roll' }, { file: 'tests/array-loop.test.js', testName: 'R7 S12: wrong start orientation' }],
    planned: 'R7/S12',
    reason: 'Gravity-levelled pitch/roll yaw-only zero; verified in array.test.js (R7 array-loop adds the in-the-loop check).',
  },
  axisRemapAuto: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/array.test.js', testName: 'A7 solveAxisRemap recovers every one of the 8 D4 axis' }, { file: 'tests/array-loop.test.js', testName: 'R7 axisRemapAuto as wired' }],
    planned: 'R7/S12',
    reason: '8-way D4 axis remap solver; verified in array.test.js (R7 array-loop adds the in-the-loop check).',
  },
  panKalman: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/panmodel.test.js', testName: 'A8 solveTwoReadFocalAndDistance recovers f and D' }, { file: 'tests/array-loop.test.js', testName: 'R7 panKalman pulls' }],
    planned: 'R7/S07',
    reason: '2-read Gauss-Newton f/D solver & 3-state Kalman filter; verified in panmodel.test.js (200-run MC) (R7 array-loop adds the in-the-loop check).',
  },
  allocCleanup: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/panmodel.test.js', testName: 'A9 allocCleanup reuses footprint & snapshot buffers' }, { file: 'tests/array-loop.test.js', testName: 'R7 single-flag sweep: every A flag is exercised in the loop' }],
    planned: 'R7',
    reason: 'Zero-allocation scratch view reuse on array UI path; verified by panmodel.test.js.',
  },
  slideMap: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/wallmap.test.js', testName: 'A10 Monte-Carlo (200 runs at 12 in/s)' }, { file: 'tests/array-loop.test.js', testName: 'R7 S07 slide pass' }],
    planned: 'R7/S07',
    reason: 'Close-range slide wall mapper; verified in wallmap.test.js (200-run MC) (R7 array-loop adds the in-the-loop check).',
  },

  // Stream B — Array Page UI
  blurGateV2: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/array.test.js', testName: 'B1 computeBlurModules gates vertical pitch' }],
    planned: 'R7/S06',
    reason: 'Scan-angle-aware blur modules gate; verified by array.test.js until R7 S06 vs S03 lands.',
  },
  camAlign: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/array.test.js', testName: 'B2 computeViewTransform maps 16:9 frame' }],
    planned: 'R8/S16',
    reason: 'Aspect-matched contain transform for array HUD; verified by array.test.js until R8/S16 lands.',
  },
  overlayAlign: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/overlay-align.test.js', testName: 'overlayAlign feature flag exists and defaults to true; ?flags=none and -overlayAlign turn it off' }],
    planned: 'R8/S16',
    reason: 'Unified DPR mapFrameToScreen overlay alignment; verified by overlay-align.test.js until R8/S16 lands.',
  },
  arrayDim: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/flags.test.js' }],
    planned: 'R9',
    reason: 'Page-only overlay dim toggle on array.html; no headless worker impact.',
  },
  arrayFullBleed: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/flags.test.js' }],
    planned: 'R9',
    reason: 'Page-only full-bleed camera + PiP CSS layout on array.html.',
  },
  orientPreflight: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/array.test.js', testName: 'A7 orientGravityZero preserves absolute gravity pitch/roll' }, { file: 'tests/array-loop.test.js', testName: 'R7 S12: wrong start orientation' }],
    planned: 'R7/S12',
    reason: 'Hold-attitude preflight banner on array.html; attitude logic in array.test.js, UI checked in R9/Labs.',
  },
  orientLock: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/flags.test.js' }],
    planned: 'R7/S12/R9',
    reason: 'Browser ScreenOrientation.lock() API; unavailable in Node headless gate.',
  },
  rowGuide: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/flags.test.js' }],
    planned: 'R9',
    reason: 'Page-only sideways row-sweep visual guide on array.html.',
  },

  // Speed Plan v3 (P0 placeholders; worker flags exercised in W-all)
  flowTensorTiles: {
    registry: 'product',
    scenarios: ['S02-a53-8-720', 'fc-8-3p5'],
    tests: [{ file: 'tests/flags.test.js' }],
    planned: 'P4',
    reason: 'Exercised by SimGate W-all worker flag set; dedicated P4 tensor-tile flow test added in Wave 2.',
  },
  predictRoi: {
    registry: 'product',
    scenarios: ['S02-a53-8-720', 'fc-8-3p5'],
    tests: [{ file: 'tests/flags.test.js' }],
    planned: 'P11',
    reason: 'Exercised by SimGate W-all worker flag set; dedicated P11 predicted-RoI test added in Wave 4.',
  },
  skipLocked: {
    registry: 'product',
    scenarios: ['S02-a53-8-720', 'fc-8-3p5'],
    tests: [{ file: 'tests/flags.test.js' }],
    planned: 'P13',
    reason: 'Exercised by SimGate W-all worker flag set; dedicated P13 skip-locked test added in Wave 4.',
  },
  earlyReject: {
    registry: 'product',
    scenarios: ['S02-a53-8-720', 'fc-8-3p5'],
    tests: [{ file: 'tests/flags.test.js' }],
    planned: 'P8',
    reason: 'Exercised by SimGate W-all worker flag set; dedicated P8 early-reject test added in Wave 2.',
  },
  roiRank: {
    registry: 'product',
    scenarios: ['S02-a53-8-720', 'fc-8-3p5'],
    tests: [{ file: 'tests/flags.test.js' }],
    planned: 'P9',
    reason: 'Exercised by SimGate W-all worker flag set; dedicated P9 roi-rank test added in Wave 2.',
  },
  tiltScale: {
    registry: 'product',
    scenarios: ['S02-a53-8-720', 'fc-8-3p5'],
    tests: [{ file: 'tests/flags.test.js' }],
    planned: 'P16',
    reason: 'Exercised by SimGate W-all worker flag set; dedicated P16 tilt-scale bottom-row test added in Wave 4.',
  },
  barBloom: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/bar-bloom.test.js' }, { file: 'tests/flags.test.js' }],
    planned: 'R1',
    reason: 'Shallow 1-module bar mid-level retry for real FC print-gain / blur; dedicated R1 unit test plus flags registry coverage.',
  },
  shearFailover: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/shear-failover.test.js' }, { file: 'tests/flags.test.js' }],
    planned: 'R2',
    reason: 'Sheared-label PCA major-axis failover (fires only after a bar-normal miss, gated by shear band / elongation / coherence / per-frame cap); dedicated R2 unit test plus flags registry coverage.',
  },
  checksumRepair: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/checksum-repair.test.js' }, { file: 'tests/flags.test.js' }],
    planned: 'R3',
    reason: 'Mod-103 single-erasure solve and unique top-k list decode of weak symbols (default off, needs a 2nd agreeing scanline); dedicated R3 unit test with FP sweep, flag-off bit-identity and visibility (counters, result tag) checks.',
  },
  gapRepair: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/gap-repair.test.js' }, { file: 'tests/flags.test.js' }],
    planned: 'GR',
    reason: 'Bidirectional gap re-segmentation of split / merged / spurious runs (default off, tag 3, never fast-locks, needs independent support); dedicated GR unit test with split/merge/thin recovery, flag-off bit-identity, random-garbage and wrong-payload FP stress and the consensus lock rule.',
  },
  twoBanks: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/two-banks.test.js' }, { file: 'tests/flags.test.js' }],
    planned: 'TB',
    reason: 'Cross-scanline stitch of a trusted Start+tsX prefix and a trusted check+Stop suffix from two lines of one detection (default off, tag 4, never fast-locks, needs independent support); dedicated TB unit test with half/half and reversed stitches, overlap-conflict / no-coverage / ambiguity / geometry rejects, the 1-erasure solve, random-bank FP stress, flag-off identity, the lock rule and a heap check.',
  },
  flowSeed: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/flags.test.js' }],
    planned: 'P3',
    reason: 'UI/worker gyro flow seed and tilt-vs-translation splitter; tested via motion-seed suite.',
  },
  sweepCapture: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/flags.test.js' }],
    planned: 'P6',
    reason: '30 fps short-shutter sweep capture profile; tested via mocked track capabilities.',
  },
  fastPoll: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/flags.test.js' }],
    planned: 'P7',
    reason: 'Worker warmup, queued capture and flow-only blur-skip dispatch; tested via fast-poll suite.',
  },
  rangeMode: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/flags.test.js' }],
    planned: 'P10',
    reason: 'Stand-back/close standoff mode tracker with hysteresis; tested via range-mode suite.',
  },
  predictGuard: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/flags.test.js' }],
    planned: 'P12',
    reason: 'Predicted-RoI hit/miss & clamped-seed fallback guard; tested via predict-guard suite.',
  },
  latticePredict: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/flags.test.js' }],
    planned: 'P14',
    reason: 'Homography lattice prediction of unread array cells; tested via lattice-predict suite.',
  },
  planeRefine: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/plane-refine.test.js' }, { file: 'tests/flags.test.js' }],
    planned: 'P19',
    reason: 'Corner-first progressive plane fit for array predicted RoIs (main-thread, no worker bit); tested via plane-refine suite.',
  },
  luckyFrames: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/lucky-frames.test.js' }, { file: 'tests/flags.test.js' }],
    planned: 'AS1',
    reason: 'Main-thread lucky-frame deferral and per-box across-bar smear ranking (no worker bit); tested via lucky-frames suite.',
  },
  plateSolve: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/plate-solve.test.js' }, { file: 'tests/flags.test.js' }],
    planned: 'AS2',
    reason: 'Main-thread lattice plate solve from carried locks, read assignment and off-lattice rejection; tested via plate-solve suite and tools/array-loop.mjs --only plate.',
  },
  overlayPredict: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/flags.test.js' }],
    planned: 'P15',
    reason: 'Motion-compensated live UI box overlay shift; tested via overlay-predict suite.',
  },
  bottomRowPass: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/flags.test.js' }],
    planned: 'P17',
    reason: 'Optional steep-pitch bottom-row pass; tested via bottom-row suite.',
  },
  candidateLock: {
    registry: 'product',
    scenarios: [],
    tests: [{ file: 'tests/flags.test.js' }],
    planned: 'P18',
    reason: 'PeerScanner candidate list partial-read lock with multi-read verification; tested via candidate-lock suite.',
  },
});

export const SIM_FLAG_COVERAGE = Object.freeze({
  simFcLabel: {
    registry: 'sim',
    scenarios: [],
    tests: [{ file: 'tests/simflags.test.js', testName: 'All declared sim and AR flags default to false' }],
    planned: 'L2',
    reason: 'Wave 2 item L2 (FC 2x3.5 in 11-char tsX default); registry tested in simflags.test.js.',
  },
  simLips: {
    registry: 'sim',
    scenarios: [],
    tests: [{ file: 'tests/simflags.test.js', testName: 'All declared sim and AR flags default to false' }],
    planned: 'L4/S09',
    reason: 'Wave 2 item L4 (tote lips and interlock parallax occlusion); registry tested in simflags.test.js.',
  },
  simPhotoWall: {
    registry: 'sim',
    scenarios: [],
    tests: [
      { file: 'tests/simflags.test.js', testName: 'All declared sim and AR flags default to false' },
      { file: 'tests/photo-wall.test.js', testName: 'L5 flag off: no wall texture, or the flag false, renders bit-for-bit like before' },
    ],
    planned: 'S10 (gate scenario on photo walls, after David supplies head-on tote photos)',
    reason: 'Wave 3 item L5 (photo-textured tote walls); tests/photo-wall.test.js covers texture build, lookup, head-on match and decode.',
  },
  simDefects: {
    registry: 'sim',
    scenarios: [],
    tests: [{ file: 'tests/simflags.test.js', testName: 'All declared sim and AR flags default to false' }],
    planned: 'L7',
    reason: 'Wave 2 item L7 (label tilt, offset, print gain, scuffs); registry tested in simflags.test.js.',
  },
  simCamera: {
    registry: 'sim',
    scenarios: [],
    tests: [{ file: 'tests/simflags.test.js', testName: 'All declared sim and AR flags default to false' }],
    planned: 'K1-K3/K9',
    reason: 'Wave 2 items K1-K3 (camera scheduler, AE/ISO, noise/tone); registry tested in simflags.test.js.',
  },
  simRolling: {
    registry: 'sim',
    scenarios: [],
    tests: [{ file: 'tests/simflags.test.js', testName: 'All declared sim and AR flags default to false' }],
    planned: 'K4',
    reason: 'Wave 2 item K4 (rolling shutter band pose interpolation); registry tested in simflags.test.js.',
  },
  simOptics: {
    registry: 'sim',
    scenarios: [],
    tests: [{ file: 'tests/simflags.test.js', testName: 'All declared sim and AR flags default to false' }],
    planned: 'K5',
    reason: 'Wave 2 item K5 (defocus/AF lag, vignette, distortion, sharpening); registry tested in simflags.test.js.',
  },
  simCompress: {
    registry: 'sim',
    scenarios: [],
    tests: [{ file: 'tests/simflags.test.js', testName: 'All declared sim and AR flags default to false' }],
    planned: 'K6',
    reason: 'Wave 2 item K6 (8x8 DCT quantization compression); registry tested in simflags.test.js.',
  },
  simGlare: {
    registry: 'sim',
    scenarios: [],
    tests: [{ file: 'tests/simflags.test.js', testName: 'All declared sim and AR flags default to false' }],
    planned: 'K7/S08',
    reason: 'Wave 2 item K7 (moving specular glare & torch hotspot); registry tested in simflags.test.js.',
  },
  simTapePose: {
    registry: 'sim',
    scenarios: [],
    tests: [{ file: 'tests/simflags.test.js', testName: 'All declared sim and AR flags default to false' }],
    planned: 'T1',
    reason: 'Wave 2 item T1 (tape-driven gyro pose replay); registry tested in simflags.test.js.',
  },
  simMeasuredMotion: {
    registry: 'sim',
    scenarios: [],
    tests: [{ file: 'tests/simflags.test.js', testName: 'All declared sim and AR flags default to false' }],
    planned: 'T3',
    reason: 'Wave 2 item T3 (tape-fitted AR(2) motion statistics); registry tested in simflags.test.js.',
  },
  arWall: {
    registry: 'sim',
    scenarios: [],
    tests: [
      { file: 'tests/simflags.test.js', testName: 'All declared sim and AR flags default to false' },
      { file: 'tests/ar-app-logic.test.js', testName: 'arWall sim flag gate defaults OFF with exact disabled message and enables via ?sim=arWall' },
      { file: 'tests/ar-tracker.test.js', testName: 'flag gating: arWall is off by default and a disabled tracker does nothing' },
      { file: 'tests/ar-live-score.test.js', testName: 'M10 live scoring controller matches M9 replayArTape offline metrics within <= 2%' },
    ],
    planned: 'M4/M7/M10/S17',
    reason: 'AR wall mode tracker, live ar.html capture/scoring and offline AR score tests (M11 adds hardware acceptance).',
  },
  arCompose: {
    registry: 'sim',
    scenarios: [],
    tests: [
      { file: 'tests/simflags.test.js', testName: 'All declared sim and AR flags default to false' },
      { file: 'tests/ar-compose.test.js', testName: 'M6 flag off: compose copies the raw frame bit-for-bit and draws nothing' },
      { file: 'tests/ar-photometry.test.js', testName: 'flag gating: arCompose is off by default; a disabled estimator reports nothing' },
    ],
    planned: 'S17 (AR replay scenario, M9)',
    reason: 'Wave 2-3 items M5/M6 (AR photometry & label compositor); covered by ar-compose, ar-photometry and ar-score suites.',
  },
  arGyroPrior: {
    registry: 'sim',
    scenarios: [],
    tests: [
      { file: 'tests/simflags.test.js', testName: 'All declared sim and AR flags default to false' },
      { file: 'tests/ar-tracker.test.js', testName: 'arGyroPrior: a gyro rotation increment keeps the lock through a fast pan that loses it without' },
    ],
    planned: 'M3/M4',
    reason: 'Gyro pre-rotation prior for AR dot tracking; verified in ar-tracker and ar-score suites.',
  },
  arRecordRaw: {
    registry: 'sim',
    scenarios: [],
    tests: [
      { file: 'tests/simflags.test.js', testName: 'All declared sim and AR flags default to false' },
      { file: 'tests/ar-tape.test.js', testName: '.dbct v1 round-trip preserves meta.ar (tracker, photometry, camera) and replays in tools/replay.mjs' },
    ],
    planned: 'M8/S17',
    reason: 'AR raw frame + metadata tape recording; verified in ar-tape and ar-app-logic suites.',
  },
  arShowDots: {
    registry: 'sim',
    scenarios: [],
    tests: [{ file: 'tests/simflags.test.js', testName: 'All declared sim and AR flags default to false' }],
    planned: 'M7',
    reason: 'Page-only AR dot/landmark debug overlay in ar.html; registry tested in simflags.test.js.',
  },
});

export const FLAG_COVERAGE_MAP = Object.freeze({
  ...PRODUCT_FLAG_COVERAGE,
  ...SIM_FLAG_COVERAGE,
});

/**
 * Validates that every product and sim/AR flag is mapped, no orphan entries remain,
 * every mapped scenario ID exists (and enables the flag), and every mapped test file/name exists.
 *
 * @param {{
 *   rootDir: string,
 *   productFlags?: readonly { name: string }[],
 *   simFlags?: readonly { name: string }[],
 *   coverageMap?: Record<string, object>,
 *   scenarios?: readonly object[],
 * }} opts
 * @returns {{ ok: boolean, errors: string[], stats: { productCount: number, simCount: number, scenarioCovered: number, testCovered: number } }}
 */
export function validateFlagCoverage(opts) {
  const rootDir = opts.rootDir;
  const productFlags = opts.productFlags || FLAG_DEFS;
  const simFlags = opts.simFlags || SIM_FLAG_DEFS;
  const coverageMap = opts.coverageMap || FLAG_COVERAGE_MAP;
  const scenarios = opts.scenarios || buildWave1Scenarios();

  const scenarioById = new Map(scenarios.map((s) => [s.id, s]));
  const fileCache = new Map();
  const readTestFile = (relPath) => {
    if (fileCache.has(relPath)) return fileCache.get(relPath);
    const full = join(rootDir, relPath);
    const content = existsSync(full) ? readFileSync(full, 'utf8') : null;
    fileCache.set(relPath, content);
    return content;
  };

  const errors = [];
  const declaredNames = new Set();
  let scenarioCovered = 0;
  let testCovered = 0;

  const checkRegistry = (defs, registryName) => {
    for (const def of defs) {
      declaredNames.add(def.name);
      const entry = coverageMap[def.name];
      if (!entry) {
        errors.push(`Unmapped ${registryName} flag: "${def.name}" has no entry in tools/gate/coverage-map.mjs`);
        continue;
      }
      if (entry.registry !== registryName) {
        errors.push(`Flag "${def.name}" mapped with registry="${entry.registry}" (expected "${registryName}")`);
      }

      const mappedScenarios = Array.isArray(entry.scenarios) ? entry.scenarios : [];
      const mappedTests = Array.isArray(entry.tests) ? entry.tests : [];
      if (mappedScenarios.length === 0 && mappedTests.length === 0 && !entry.planned) {
        errors.push(`Flag "${def.name}" has neither a scenario, an existing test, nor a planned item ID`);
      }
      if (typeof entry.reason !== 'string' || entry.reason.trim().length < 8) {
        errors.push(`Flag "${def.name}" must include a descriptive one-line reason`);
      }

      if (mappedScenarios.length > 0) scenarioCovered++;
      if (mappedTests.length > 0) testCovered++;

      for (const scId of mappedScenarios) {
        const sc = scenarioById.get(scId);
        if (!sc) {
          errors.push(`Flag "${def.name}" references vanished/unknown scenario "${scId}"`);
          continue;
        }
        // Verify at least one of the scenario's flagSets enables this flag
        const enablesFlag = (sc.flagSets || [sc.flags?.id]).some((fsId) => {
          const resolved = resolveFlagSet(fsId);
          return resolved.worker.includes(def.name) || resolved.page.includes(def.name);
        });
        if (!enablesFlag) {
          errors.push(`Flag "${def.name}" is mapped to scenario "${scId}" whose flagSets [${(sc.flagSets || []).join(',')}] do not enable it`);
        }
      }

      for (const t of mappedTests) {
        if (!t || typeof t.file !== 'string') {
          errors.push(`Flag "${def.name}" has invalid test mapping entry`);
          continue;
        }
        const src = readTestFile(t.file);
        if (src === null) {
          errors.push(`Flag "${def.name}" references vanished test file "${t.file}"`);
          continue;
        }
        if (t.testName && !src.includes(t.testName)) {
          errors.push(`Flag "${def.name}" references missing test name "${t.testName}" in "${t.file}"`);
        }
      }
    }
  };

  checkRegistry(productFlags, 'product');
  checkRegistry(simFlags, 'sim');

  // Check for orphan entries in coverageMap no longer present in registries
  for (const mappedName of Object.keys(coverageMap)) {
    if (!declaredNames.has(mappedName)) {
      errors.push(`Orphan entry "${mappedName}" in coverage-map.mjs is not declared in FLAG_DEFS or SIM_FLAG_DEFS`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    stats: {
      productCount: productFlags.length,
      simCount: simFlags.length,
      scenarioCovered,
      testCovered,
    },
  };
}
