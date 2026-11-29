/**
 * P3 — Gyro Optical Flow Seed & Tilt-vs-Translation Splitter (`src/motion/seed.js`).
 *
 * Pre-allocated, zero-allocation hot-path estimator that:
 *  1. Predicts optical flow seed `(predDxDs, predDyDs)` in downsampled pixels from gyro
 *     angular velocity `f_px * tan(omega * dt) / dsScale`, timed with `camSensorOffsetMs`
 *     (`tSensorMs = tFrameMs - camSensorOffsetMs`), falling back to last valid flow
 *     (constant velocity), then zero (`source: 'gyro' | 'flow' | 'zero'`).
 *  2. Subtracts crop-offset delta `(cropX - prevCropX) / dsScale`, `(cropY - prevCropY) / dsScale`.
 *  3. Splits camera rotation (tilt/pan) vs translation from afar by subtracting the
 *     gyro-explained pixel shift from measured flow (`flowDxDs`, `flowDyDs`) and exposing
 *     residual translation in inches (`transXIn`, `transYIn`), aligning with `src/wallmap.js`
 *     de-rotation conventions.
 *  4. Exposes `setLatticePerspectiveCheck(fn)` / `applyLatticeCrossCheck(pose)` so P14 can
 *     cross-check tilt vs slide once the wall lattice locks.
 */

import { quatConjugate, quatMultiply } from '../array/orient.js';

const DEG_TO_RAD = Math.PI / 180;
const MAX_TAN_RAD = 1.2; // ~68.7 deg per-frame clamp so Math.tan never explodes
const GYRO_RING_SIZE = 128;
const GYRO_RING_MASK = GYRO_RING_SIZE - 1;
const GYRO_STRIDE = 3; // [tsMs, gyroRadX, gyroRadY]

/**
 * Computes pinhole focal length in full-res pixels from frame dimensions and horizontal FOV.
 */
export function computeFocalLengthPx(frameW = 1920, frameH = 1080, hfovDeg = 70.7) {
  const longPx = frameW > frameH ? frameW : frameH;
  return (longPx * 0.5) / Math.tan((hfovDeg * 0.5) * DEG_TO_RAD);
}

function clampAngleRad(rad) {
  if (rad > MAX_TAN_RAD) return MAX_TAN_RAD;
  if (rad < -MAX_TAN_RAD) return -MAX_TAN_RAD;
  return rad;
}

/**
 * Creates a zero-allocation flow seed & tilt-vs-translation estimator.
 *
 * Sign conventions (aligned with `src/worker/flow.js`, `src/wallmap.js`, `src/array/orient.js`):
 *  - `+flowDxDs` / `+predDxDs`: image content moves right (`+x`).
 *  - `+flowDyDs` / `+predDyDs`: image content moves down (`+y`).
 *  - `+gyroRadY` (yaw CCW / left) -> image moves right (`+fPx * tan(gyroRadY * dt)`).
 *    Equivalently `gyroRadY = -panRightDps * DEG_TO_RAD`.
 *  - `+gyroRadX` (pitch up) -> image moves down (`+fPx * tan(gyroRadX * dt)`).
 *    Equivalently `gyroRadX = pitchUpDps * DEG_TO_RAD`.
 *  - `+transXIn`: camera translated right (`+X` wall coord, opposite to `+flowDx`).
 *  - `+transYIn`: camera translated up (`+Y` wall coord, same sign as `+flowDy`).
 *
 * @param {object} [opts]
 */
export function createFlowSeedEstimator(opts) {
  const cfg = opts || {};
  const defaultFrameW = cfg.frameW > 0 ? cfg.frameW : 1920;
  const defaultFrameH = cfg.frameH > 0 ? cfg.frameH : 1080;
  const defaultHfovDeg = cfg.hfovDeg > 0 ? cfg.hfovDeg : 70.7;
  const minFlowConf = Number.isFinite(cfg.minFlowConf) ? cfg.minFlowConf : 0.22;
  const maxFlowAgeMs = Number.isFinite(cfg.maxFlowAgeMs) ? cfg.maxFlowAgeMs : 250;
  const maxGyroStaleMs = Number.isFinite(cfg.maxGyroStaleMs) ? cfg.maxGyroStaleMs : 150;
  const orientTracker = cfg.orient || null;

  // Pre-allocated scalar state in TypedArrays (eliminates V8 closure-slot HeapNumber boxing)
  // fState: [0]=defaultFPx, [1]=defaultDsScale, [2]=camSensorOffsetMs, [3]=defaultDistanceIn,
  //         [4]=prevFrameMs, [5]=prevCropX, [6]=prevCropY,
  //         [7]=lastFlowVelDsX, [8]=lastFlowVelDsY, [9]=lastFlowTsMs
  const fState = new Float64Array(10);
  fState[0] = cfg.fPx > 0 ? cfg.fPx : computeFocalLengthPx(defaultFrameW, defaultFrameH, defaultHfovDeg);
  fState[1] = cfg.dsScale > 0 ? cfg.dsScale : 4;
  fState[2] = Number.isFinite(cfg.camSensorOffsetMs) ? cfg.camSensorOffsetMs : 50;
  fState[3] = cfg.distanceIn > 0 ? cfg.distanceIn : 24;
  const initHasPrevCrop = Number.isFinite(cfg.prevCropX) && Number.isFinite(cfg.prevCropY);
  fState[5] = initHasPrevCrop ? cfg.prevCropX : 0;
  fState[6] = initHasPrevCrop ? cfg.prevCropY : 0;

  // Pre-allocated gyro rate ring buffer: [tsMs, gyroRadX, gyroRadY]
  const gyroRing = new Float64Array(GYRO_RING_SIZE * GYRO_STRIDE);
  let gyroHead = 0;
  let gyroCount = 0;

  // Pre-allocated quaternion scratch buffers (zero alloc when sampling orientTracker)
  const qPrevScratch = new Float64Array(4);
  const qCurScratch = new Float64Array(4);
  const qConjScratch = new Float64Array(4);
  const qDeltaScratch = new Float64Array(4);
  const ratePairScratch = new Float64Array(2);

  // Frame-to-frame boolean/integer state
  let hasPrevFrame = 0;
  let hasPrevCrop = initHasPrevCrop ? 1 : 0;
  let hasValidFlow = 0;

  // Optional P14 lattice perspective cross-check hook
  let latticeCheckFn = typeof cfg.latticePerspectiveCheck === 'function'
    ? cfg.latticePerspectiveCheck
    : null;

  // Pre-allocated output structs (mutated in-place, strictly zero allocation per call)
  const seedOut = {
    predDxDs: 0,
    predDyDs: 0,
    gyroDxDs: 0,
    gyroDyDs: 0,
    cropDeltaDsX: 0,
    cropDeltaDsY: 0,
    source: 'zero', // 'gyro' | 'flow' | 'zero'
    dtSec: 0,
    tSensorMs: 0,
    fPx: fState[0],
    dsScale: fState[1],
  };

  const splitOut = {
    flowDxDs: 0,
    flowDyDs: 0,
    gyroDxDs: 0,
    gyroDyDs: 0,
    gyroPxX: 0,
    gyroPxY: 0,
    residualDsX: 0,
    residualDsY: 0,
    residualPxX: 0,
    residualPxY: 0,
    transXIn: 0,
    transYIn: 0,
    gyroAngleXRad: 0,
    gyroAngleYRad: 0,
    distanceIn: fState[3],
    fPx: fState[0],
    dsScale: fState[1],
    motionType: 'stationary', // 'stationary' | 'tilt' | 'slide' | 'mixed'
    crossCheckAgree: 0,       // 0 = not run, 1 = agreed, -1 = disagreed
  };

  const crossCheckOut = {
    active: 0,
    agrees: 0,
    mode: 'none',
    tiltConfidence: 0,
    slideConfidence: 0,
    residualDiscrepancyIn: 0,
  };

  /**
   * Pushes a raw gyro angular velocity sample (rad/s, wallmap.js convention) into the ring buffer.
   */
  function pushGyroSample(tsMs, gyroRadX, gyroRadY) {
    const off = gyroHead * GYRO_STRIDE;
    gyroRing[off] = tsMs;
    gyroRing[off + 1] = gyroRadX;
    gyroRing[off + 2] = gyroRadY;
    gyroHead = (gyroHead + 1) & GYRO_RING_MASK;
    if (gyroCount < GYRO_RING_SIZE) gyroCount++;
  }

  /**
   * Pushes an `orient.js`-style angular rate sample (panRightDps, pitchUpDps) in deg/s.
   */
  function pushGyroDps(tsMs, panRightDps, pitchUpDps) {
    pushGyroSample(tsMs, pitchUpDps * DEG_TO_RAD, -panRightDps * DEG_TO_RAD);
  }

  /**
   * Looks up interpolated gyro rate `[gyroRadX, gyroRadY]` at `targetTsMs` into `ratePairScratch`.
   * Returns 1 if a fresh sample within `maxGyroStaleMs` was found, 0 otherwise.
   */
  function sampleGyroRingAt(targetTsMs) {
    if (gyroCount === 0) return 0;

    const newestIdx = (gyroHead - 1) & GYRO_RING_MASK;
    const newestOff = newestIdx * GYRO_STRIDE;
    const tNewest = gyroRing[newestOff];

    if (targetTsMs >= tNewest) {
      if (targetTsMs - tNewest > maxGyroStaleMs) return 0;
      ratePairScratch[0] = gyroRing[newestOff + 1];
      ratePairScratch[1] = gyroRing[newestOff + 2];
      return 1;
    }

    if (gyroCount === 1) {
      if (tNewest - targetTsMs > maxGyroStaleMs) return 0;
      ratePairScratch[0] = gyroRing[newestOff + 1];
      ratePairScratch[1] = gyroRing[newestOff + 2];
      return 1;
    }

    let curIdx = newestIdx;
    for (let i = 1; i < gyroCount; i++) {
      const prevIdx = (curIdx - 1) & GYRO_RING_MASK;
      const oCur = curIdx * GYRO_STRIDE;
      const oPrev = prevIdx * GYRO_STRIDE;
      const tCur = gyroRing[oCur];
      const tPrev = gyroRing[oPrev];
      if (targetTsMs >= tPrev && targetTsMs <= tCur) {
        const span = tCur - tPrev;
        const alpha = span > 1e-4 ? (targetTsMs - tPrev) / span : 1;
        ratePairScratch[0] = gyroRing[oPrev + 1] + (gyroRing[oCur + 1] - gyroRing[oPrev + 1]) * alpha;
        ratePairScratch[1] = gyroRing[oPrev + 2] + (gyroRing[oCur + 2] - gyroRing[oPrev + 2]) * alpha;
        return 1;
      }
      curIdx = prevIdx;
    }

    const oldestOff = curIdx * GYRO_STRIDE;
    if (gyroRing[oldestOff] - targetTsMs > maxGyroStaleMs) return 0;
    ratePairScratch[0] = gyroRing[oldestOff + 1];
    ratePairScratch[1] = gyroRing[oldestOff + 2];
    return 1;
  }

  /**
   * Computes incremental gyro rotation rates `(gyroRadX, gyroRadY)` over `[tPrevSensorMs, tCurSensorMs]`
   * from an `orient.js` tracker into `ratePairScratch`. Zero allocations.
   */
  function sampleOrientDelta(tracker, tPrevSensorMs, tCurSensorMs, dtSec) {
    if (!tracker || typeof tracker.getQuaternionAt !== 'function' || dtSec <= 1e-4) return 0;
    tracker.getQuaternionAt(tPrevSensorMs, qPrevScratch);
    tracker.getQuaternionAt(tCurSensorMs, qCurScratch);
    quatConjugate(qPrevScratch, qConjScratch);
    quatMultiply(qConjScratch, qCurScratch, qDeltaScratch);
    if (qDeltaScratch[3] < 0) {
      qDeltaScratch[0] = -qDeltaScratch[0];
      qDeltaScratch[1] = -qDeltaScratch[1];
      qDeltaScratch[2] = -qDeltaScratch[2];
      qDeltaScratch[3] = -qDeltaScratch[3];
    }
    const sinHalf = Math.hypot(qDeltaScratch[0], qDeltaScratch[1], qDeltaScratch[2]);
    if (sinHalf > 1e-7) {
      const angle = 2 * Math.atan2(sinHalf, qDeltaScratch[3]);
      const scale = (angle / sinHalf) / dtSec;
      ratePairScratch[0] = qDeltaScratch[0] * scale;
      ratePairScratch[1] = qDeltaScratch[1] * scale;
    } else {
      ratePairScratch[0] = 0;
      ratePairScratch[1] = 0;
    }
    return 1;
  }

  /**
   * Predicts the downsampled optical flow seed `(predDxDs, predDyDs)` for the current frame.
   * Mutates and returns the pre-allocated `seedOut` struct (zero allocations).
   */
  function predict(input) {
    const inp = input || null;
    const fPx = (inp && inp.fPx > 0) ? inp.fPx : fState[0];
    const dsScale = (inp && inp.dsScale > 0) ? inp.dsScale : fState[1];
    const offsetMs = (inp && Number.isFinite(inp.camSensorOffsetMs))
      ? inp.camSensorOffsetMs
      : fState[2];

    const hasTFrame = Boolean(inp && Number.isFinite(inp.tFrameMs));
    const prevFrameMsVal = fState[4];
    const tFrameMs = hasTFrame ? inp.tFrameMs : (hasPrevFrame ? prevFrameMsVal + 33.333333333333336 : 0);

    let dtMs;
    if (inp && Number.isFinite(inp.dtMs) && inp.dtMs > 0) {
      dtMs = inp.dtMs;
    } else if (inp && Number.isFinite(inp.dtSec) && inp.dtSec > 0) {
      dtMs = inp.dtSec * 1000;
    } else if (hasPrevFrame && hasTFrame && tFrameMs > prevFrameMsVal) {
      dtMs = tFrameMs - prevFrameMsVal;
    } else {
      dtMs = 33.333333333333336;
    }
    const dtSec = Math.max(0.001, Math.min(0.25, dtMs * 0.001));
    const tSensorMs = tFrameMs - offsetMs;
    const tPrevSensorMs = tSensorMs - dtSec * 1000;

    // Crop-offset delta subtraction: (cropX - prevCropX) / dsScale
    const hasCropX = Boolean(inp && Number.isFinite(inp.cropX));
    const hasCropY = Boolean(inp && Number.isFinite(inp.cropY));
    const curCropX = hasCropX ? inp.cropX : fState[5];
    const curCropY = hasCropY ? inp.cropY : fState[6];
    const explicitPrevCrop = Boolean(
      inp && Number.isFinite(inp.prevCropX) && Number.isFinite(inp.prevCropY)
    );

    let cropDeltaDsX = 0;
    let cropDeltaDsY = 0;
    if (explicitPrevCrop) {
      cropDeltaDsX = (curCropX - inp.prevCropX) / dsScale;
      cropDeltaDsY = (curCropY - inp.prevCropY) / dsScale;
    } else if (hasPrevCrop) {
      cropDeltaDsX = (curCropX - fState[5]) / dsScale;
      cropDeltaDsY = (curCropY - fState[6]) / dsScale;
    }
    if (hasCropX || hasCropY || explicitPrevCrop) {
      fState[5] = curCropX;
      fState[6] = curCropY;
      hasPrevCrop = 1;
    }

    // Resolve gyro angular velocity (rad/s): explicit -> ring buffer -> orient tracker
    let hasGyro = 0;
    let gyroRadX = 0;
    let gyroRadY = 0;
    const gyroAllowed = !(inp && inp.gyroValid === false);

    if (gyroAllowed && inp) {
      if (Number.isFinite(inp.gyroRadX) || Number.isFinite(inp.gyroRadY)) {
        gyroRadX = Number.isFinite(inp.gyroRadX) ? inp.gyroRadX : 0;
        gyroRadY = Number.isFinite(inp.gyroRadY) ? inp.gyroRadY : 0;
        hasGyro = 1;
      } else if (Number.isFinite(inp.gyroPanDps) || Number.isFinite(inp.gyroPitchDps)) {
        gyroRadX = (Number.isFinite(inp.gyroPitchDps) ? inp.gyroPitchDps : 0) * DEG_TO_RAD;
        gyroRadY = -(Number.isFinite(inp.gyroPanDps) ? inp.gyroPanDps : 0) * DEG_TO_RAD;
        hasGyro = 1;
      }
    }

    if (hasGyro === 0 && gyroAllowed && gyroCount > 0) {
      const midSensorMs = 0.5 * (tPrevSensorMs + tSensorMs);
      if (sampleGyroRingAt(midSensorMs) === 1) {
        gyroRadX = ratePairScratch[0];
        gyroRadY = ratePairScratch[1];
        hasGyro = 1;
      }
    }

    if (hasGyro === 0 && gyroAllowed) {
      const tracker = (inp && inp.orient) ? inp.orient : orientTracker;
      if (tracker && sampleOrientDelta(tracker, tPrevSensorMs, tSensorMs, dtSec) === 1) {
        gyroRadX = ratePairScratch[0];
        gyroRadY = ratePairScratch[1];
        hasGyro = 1;
      }
    }

    let rawPredDxDs = 0;
    let rawPredDyDs = 0;
    let gyroDxDs = 0;
    let gyroDyDs = 0;
    let source = 'zero';

    if (hasGyro === 1) {
      const invDs = 1 / dsScale;
      gyroDxDs = (fPx * Math.tan(clampAngleRad(gyroRadY * dtSec))) * invDs;
      gyroDyDs = (fPx * Math.tan(clampAngleRad(gyroRadX * dtSec))) * invDs;
      rawPredDxDs = gyroDxDs;
      rawPredDyDs = gyroDyDs;
      source = 'gyro';
    } else if (hasValidFlow === 1) {
      const ageMs = hasTFrame ? (tFrameMs - fState[9]) : (dtSec * 1000);
      if (ageMs >= 0 && ageMs <= maxFlowAgeMs) {
        rawPredDxDs = fState[7] * dtSec;
        rawPredDyDs = fState[8] * dtSec;
        source = 'flow';
      } else {
        hasValidFlow = 0;
      }
    }

    seedOut.predDxDs = rawPredDxDs - cropDeltaDsX;
    seedOut.predDyDs = rawPredDyDs - cropDeltaDsY;
    seedOut.gyroDxDs = gyroDxDs;
    seedOut.gyroDyDs = gyroDyDs;
    seedOut.cropDeltaDsX = cropDeltaDsX;
    seedOut.cropDeltaDsY = cropDeltaDsY;
    seedOut.source = source;
    seedOut.dtSec = dtSec;
    seedOut.tSensorMs = tSensorMs;
    seedOut.fPx = fPx;
    seedOut.dsScale = dsScale;

    fState[4] = tFrameMs;
    hasPrevFrame = 1;

    return seedOut;
  }

  /**
   * Splits measured optical flow into gyro-explained rotation vs residual camera translation
   * in inches (`transXIn`, `transYIn`), and updates the constant-velocity flow fallback state
   * when `flowConf >= minFlowConf`. Mutates and returns pre-allocated `splitOut`.
   */
  function splitFlow(input) {
    const inp = input || null;
    const fPx = (inp && inp.fPx > 0) ? inp.fPx : seedOut.fPx;
    const dsScale = (inp && inp.dsScale > 0) ? inp.dsScale : seedOut.dsScale;
    const D = (inp && inp.distanceIn > 0)
      ? inp.distanceIn
      : ((inp && inp.D > 0) ? inp.D : fState[3]);
    const dtSec = (inp && inp.dtSec > 0)
      ? inp.dtSec
      : ((inp && inp.dtMs > 0) ? inp.dtMs * 0.001 : (seedOut.dtSec > 0 ? seedOut.dtSec : 1 / 30));

    let flowDxDs = 0;
    let flowDyDs = 0;
    if (inp) {
      if (Number.isFinite(inp.flowDxDs) || Number.isFinite(inp.flowDyDs)) {
        flowDxDs = Number.isFinite(inp.flowDxDs) ? inp.flowDxDs : 0;
        flowDyDs = Number.isFinite(inp.flowDyDs) ? inp.flowDyDs : 0;
      } else if (Number.isFinite(inp.flowDxFull) || Number.isFinite(inp.flowDyFull)) {
        const invDs = 1 / dsScale;
        flowDxDs = (Number.isFinite(inp.flowDxFull) ? inp.flowDxFull : 0) * invDs;
        flowDyDs = (Number.isFinite(inp.flowDyFull) ? inp.flowDyFull : 0) * invDs;
      }
    }

    const cropDeltaDsX = (inp && Number.isFinite(inp.cropDeltaDsX))
      ? inp.cropDeltaDsX
      : seedOut.cropDeltaDsX;
    const cropDeltaDsY = (inp && Number.isFinite(inp.cropDeltaDsY))
      ? inp.cropDeltaDsY
      : seedOut.cropDeltaDsY;

    let gyroDxDs = seedOut.gyroDxDs;
    let gyroDyDs = seedOut.gyroDyDs;
    if (inp) {
      if (Number.isFinite(inp.gyroDxDs) || Number.isFinite(inp.gyroDyDs)) {
        gyroDxDs = Number.isFinite(inp.gyroDxDs) ? inp.gyroDxDs : 0;
        gyroDyDs = Number.isFinite(inp.gyroDyDs) ? inp.gyroDyDs : 0;
      } else if (Number.isFinite(inp.gyroRadX) || Number.isFinite(inp.gyroRadY)) {
        const invDs = 1 / dsScale;
        const gX = Number.isFinite(inp.gyroRadX) ? inp.gyroRadX : 0;
        const gY = Number.isFinite(inp.gyroRadY) ? inp.gyroRadY : 0;
        gyroDxDs = (fPx * Math.tan(clampAngleRad(gY * dtSec))) * invDs;
        gyroDyDs = (fPx * Math.tan(clampAngleRad(gX * dtSec))) * invDs;
      } else if (Number.isFinite(inp.gyroPanDps) || Number.isFinite(inp.gyroPitchDps)) {
        const invDs = 1 / dsScale;
        const gX = (Number.isFinite(inp.gyroPitchDps) ? inp.gyroPitchDps : 0) * DEG_TO_RAD;
        const gY = -(Number.isFinite(inp.gyroPanDps) ? inp.gyroPanDps : 0) * DEG_TO_RAD;
        gyroDxDs = (fPx * Math.tan(clampAngleRad(gY * dtSec))) * invDs;
        gyroDyDs = (fPx * Math.tan(clampAngleRad(gX * dtSec))) * invDs;
      }
    }

    // Undo crop offset so trueFlowDs reflects scene motion in uncropped image coordinates
    const trueFlowDsX = flowDxDs + cropDeltaDsX;
    const trueFlowDsY = flowDyDs + cropDeltaDsY;

    // De-rotate flow by subtracting gyro-explained pixel shift (aligned with src/wallmap.js)
    const derotDsX = trueFlowDsX - gyroDxDs;
    const derotDsY = trueFlowDsY - gyroDyDs;

    // Convert to full-res pixels & camera-translation wall-frame sign convention:
    // (+flowDx right => camera moved left; +flowDy down => camera moved up in +Y wall coords)
    const residualPxX = -derotDsX * dsScale;
    const residualPxY = derotDsY * dsScale;
    const gyroPxX = gyroDxDs * dsScale;
    const gyroPxY = gyroDyDs * dsScale;

    const inPerPx = D / fPx;
    const transXIn = residualPxX * inPerPx;
    const transYIn = residualPxY * inPerPx;

    // Classify dominant motion mode (2 full-res px deadband)
    const gyroMagPx = Math.hypot(gyroPxX, gyroPxY);
    const transMagPx = Math.hypot(residualPxX, residualPxY);
    let motionType = 'stationary';
    if (gyroMagPx >= 2.0 || transMagPx >= 2.0) {
      if (gyroMagPx >= 2.0 && transMagPx < 2.0) {
        motionType = 'tilt';
      } else if (transMagPx >= 2.0 && gyroMagPx < 2.0) {
        motionType = 'slide';
      } else if (gyroMagPx > transMagPx * 3.0) {
        motionType = 'tilt';
      } else if (transMagPx > gyroMagPx * 3.0) {
        motionType = 'slide';
      } else {
        motionType = 'mixed';
      }
    }

    splitOut.flowDxDs = flowDxDs;
    splitOut.flowDyDs = flowDyDs;
    splitOut.gyroDxDs = gyroDxDs;
    splitOut.gyroDyDs = gyroDyDs;
    splitOut.gyroPxX = gyroPxX;
    splitOut.gyroPxY = gyroPxY;
    splitOut.residualDsX = -derotDsX;
    splitOut.residualDsY = derotDsY;
    splitOut.residualPxX = residualPxX;
    splitOut.residualPxY = residualPxY;
    splitOut.transXIn = transXIn;
    splitOut.transYIn = transYIn;
    splitOut.gyroAngleXRad = Math.atan(gyroPxX / fPx);
    splitOut.gyroAngleYRad = Math.atan(gyroPxY / fPx);
    splitOut.distanceIn = D;
    splitOut.fPx = fPx;
    splitOut.dsScale = dsScale;
    splitOut.motionType = motionType;
    splitOut.crossCheckAgree = 0;

    // Update constant-velocity flow fallback when flow measurement is confident
    const flowConf = (inp && Number.isFinite(inp.flowConf)) ? inp.flowConf : 1.0;
    if (flowConf >= minFlowConf && dtSec > 1e-4) {
      fState[7] = trueFlowDsX / dtSec;
      fState[8] = trueFlowDsY / dtSec;
      fState[9] = (inp && Number.isFinite(inp.tFrameMs)) ? inp.tFrameMs : fState[4];
      hasValidFlow = 1;
    }

    return splitOut;
  }

  /**
   * Registers (or clears) a P14 lattice perspective cross-check callback.
   * Callback signature: `fn(pose, splitOut, crossCheckOut) => boolean | void`.
   */
  function setLatticePerspectiveCheck(fn) {
    latticeCheckFn = typeof fn === 'function' ? fn : null;
  }

  /**
   * Invokes the registered P14 lattice perspective cross-check against the latest
   * tilt-vs-translation split (`splitOut`). Mutates and returns pre-allocated `crossCheckOut`.
   */
  function applyLatticeCrossCheck(pose) {
    crossCheckOut.active = 0;
    crossCheckOut.agrees = 0;
    crossCheckOut.mode = 'none';
    crossCheckOut.tiltConfidence = 0;
    crossCheckOut.slideConfidence = 0;
    crossCheckOut.residualDiscrepancyIn = 0;

    if (!latticeCheckFn || !pose) {
      splitOut.crossCheckAgree = 0;
      return crossCheckOut;
    }

    crossCheckOut.active = 1;
    const res = latticeCheckFn(pose, splitOut, crossCheckOut);
    if (typeof res === 'boolean') {
      crossCheckOut.agrees = res ? 1 : 0;
    } else if (typeof res === 'number') {
      crossCheckOut.agrees = res > 0 ? 1 : 0;
    }
    splitOut.crossCheckAgree = crossCheckOut.agrees ? 1 : -1;
    return crossCheckOut;
  }

  function setCamSensorOffsetMs(ms) {
    if (Number.isFinite(ms)) fState[2] = ms;
  }

  function setOptics(fPx, dsScale, distanceIn) {
    if (fPx > 0) fState[0] = fPx;
    if (dsScale > 0) fState[1] = dsScale;
    if (distanceIn > 0) fState[3] = distanceIn;
  }

  function reset() {
    gyroHead = 0;
    gyroCount = 0;
    hasPrevFrame = 0;
    fState[4] = 0;
    hasPrevCrop = 0;
    fState[5] = 0;
    fState[6] = 0;
    hasValidFlow = 0;
    fState[7] = 0;
    fState[8] = 0;
    fState[9] = 0;

    seedOut.predDxDs = 0;
    seedOut.predDyDs = 0;
    seedOut.gyroDxDs = 0;
    seedOut.gyroDyDs = 0;
    seedOut.cropDeltaDsX = 0;
    seedOut.cropDeltaDsY = 0;
    seedOut.source = 'zero';
    seedOut.dtSec = 0;
    seedOut.tSensorMs = 0;

    splitOut.flowDxDs = 0;
    splitOut.flowDyDs = 0;
    splitOut.gyroDxDs = 0;
    splitOut.gyroDyDs = 0;
    splitOut.gyroPxX = 0;
    splitOut.gyroPxY = 0;
    splitOut.residualDsX = 0;
    splitOut.residualDsY = 0;
    splitOut.residualPxX = 0;
    splitOut.residualPxY = 0;
    splitOut.transXIn = 0;
    splitOut.transYIn = 0;
    splitOut.gyroAngleXRad = 0;
    splitOut.gyroAngleYRad = 0;
    splitOut.motionType = 'stationary';
    splitOut.crossCheckAgree = 0;
  }

  return {
    predict,
    splitFlow,
    updateFlow: splitFlow,
    pushGyroSample,
    pushGyroDps,
    setLatticePerspectiveCheck,
    applyLatticeCrossCheck,
    setCamSensorOffsetMs,
    setOptics,
    reset,
    seedOut,
    splitOut,
    crossCheckOut,
  };
}
