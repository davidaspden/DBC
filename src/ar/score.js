/**
 * M9 — Offline & Live AR Replay Scoring Primitives (`src/ar/score.js`).
 *
 * Pure vanilla ESM with zero external dependencies and no Node-only imports so it can be
 * shared directly by both `tools/ar-replay.mjs` (offline Node replay) and M10 (live page).
 *
 * Measures:
 *  1. Decode scoring: per-label coverage, time-to-first lock, time-to-all, false positives
 *     (unexpected payload, decoded centre with no matching label under ROI, uncomposited dots).
 *  2. Localisation / overlay scoring: detection centre & ROI box vs homography-projected label
 *     quad (frame px error, fraction of label height, box IoU) and CSS-px screen error with
 *     `mapFrameToScreen` (`overlayAlign` ON vs legacy stretched OFF).
 *  3. Array mapper scoring: drives the real `createPanArrayMapper` + `createOrientationTracker`
 *     (+ optional `createAutoZeroStateMachine` / `solveAxisRemap` / wrong-start-orientation
 *     injection) with tape sensors and detections, scoring cell attribution vs tracker truth,
 *     aim drift in inches vs marker pose, time to correct zero, and conflicts.
 *  4. Tracker metrics: availability (`LOCKED / totalFrames`), mean/p50/p95/max reprojection RMS,
 *     coasting/lost frame counts, pose jitter, and optional error vs ground-truth pose.
 *  5. Perf & camera metrics: Node worker ms (p50/p95/max/mean), A53-scaled ms (`deviceFactor`),
 *     and tape-recorded camera summary (fps/exposure/ISO).
 *
 * Emits a `simgate`-compatible JSON summary (`schema: 'dbc-ar-replay-v1'`).
 */

import { median, percentileSorted } from '../util/stats.js';
import { project, invert3 } from './homography.js';
import {
  TRACK_DISABLED,
  TRACK_LOST,
  TRACK_COASTING,
  TRACK_LOCKED,
} from './tracker.js';
import { createFrameToScreenMapper } from '../ui/frame-map.js';
import {
  createOrientationTracker,
  quatFromPanTiltRollDeg,
  quatMultiply,
  extractPanTiltRollDeg,
} from '../array/orient.js';
import { createPanArrayMapper } from '../array/pan-mapper.js';
import { createAutoZeroStateMachine } from '../array/autozero.js';
import { classifyHold, solveAxisRemap } from '../array/setup.js';

export const AR_REPLAY_SCHEMA = 'dbc-ar-replay-v1';

const DEG = Math.PI / 180;
const RAD = 180 / Math.PI;
const ZERO_OK_FRAC = 0.3;
const LOOP_T0_MS = 1000;

export const AR_START_ORIENTATIONS = Object.freeze({
  upright: Object.freeze({ id: 'upright', alphaDeg: 0, rollOffsetDeg: 0 }),
  rot90: Object.freeze({ id: 'rot90', alphaDeg: 90, rollOffsetDeg: 0 }),
  rot180: Object.freeze({ id: 'rot180', alphaDeg: 180, rollOffsetDeg: 0 }),
  rot270: Object.freeze({ id: 'rot270', alphaDeg: 270, rollOffsetDeg: 0 }),
  tilted15: Object.freeze({ id: 'tilted15', alphaDeg: 0, rollOffsetDeg: 15 }),
  tilted: Object.freeze({ id: 'tilted', alphaDeg: 0, rollOffsetDeg: 25 }),
});

function round2(v) {
  return v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 100) / 100;
}

function round3(v) {
  return v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 1000) / 1000;
}

function round4(v) {
  return v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10000) / 10000;
}

function summarizeDist(values, roundFn = round3) {
  if (!values || values.length === 0) {
    return { mean: null, p50: null, p95: null, max: null };
  }
  let sum = 0;
  for (let i = 0; i < values.length; i++) sum += values[i];
  const sorted = values.slice().sort((a, b) => a - b);
  return {
    mean: roundFn(sum / values.length),
    p50: roundFn(median(sorted)),
    p95: roundFn(percentileSorted(sorted, 0.95)),
    max: roundFn(sorted[sorted.length - 1]),
  };
}

function qAxis(ax, ay, az, deg) {
  const h = deg * DEG * 0.5;
  const s = Math.sin(h);
  return new Float64Array([ax * s, ay * s, az * s, Math.cos(h)]);
}

function qMul(a, b) {
  return quatMultiply(a, b, new Float64Array(4));
}

function angleDiffDeg(a, b) {
  let d = ((a - b + 540) % 360) - 180;
  if (d < -180) d += 360;
  return Math.abs(d);
}

/**
 * Converts a scene cell's wall-centred (+y up) coordinates to layout/tracker wall coordinates
 * (origin top-left, +x right, +y down, inches). Matches `src/ar/compose.js`.
 */
export function sceneCellToWallIn(scene, cell) {
  const halfW = scene.wallWidthIn * 0.5;
  const halfH = scene.wallHeightIn * 0.5;
  const sx = cell.labelCx ?? cell.cx;
  const sy = cell.labelCy ?? cell.cy;
  return {
    x: sx + halfW,
    y: halfH - sy,
  };
}

/**
 * Converts layout/tracker wall coordinates (origin top-left, +x right, +y down) into
 * scene/array-mapper wall-centred coordinates (+x right, +y up).
 */
export function wallInToSceneCentered(scene, wallX, wallY) {
  return {
    x: wallX - scene.wallWidthIn * 0.5,
    y: scene.wallHeightIn * 0.5 - wallY,
  };
}

/**
 * Projects all scene labels through wall->image homography `H` (`Float64Array(9)` or length-9 array).
 */
export function projectSceneLabels(scene, H, width, height) {
  if (!scene || !Array.isArray(scene.cells) || !H || H.length < 9) return [];
  const halfBW = (scene.label?.widthIn || 2.0) * 0.5;
  const halfBH = (scene.label?.heightIn || 3.5) * 0.5;
  const pt = new Float64Array(2);
  const out = new Array(scene.cells.length);

  for (let i = 0; i < scene.cells.length; i++) {
    const cell = scene.cells[i];
    const wPos = sceneCellToWallIn(scene, cell);
    const wc = project(H, wPos.x, wPos.y, pt);
    const cx = pt[0];
    const cy = pt[1];

    const corners = new Array(4);
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let behind = !(wc > 1e-9);

    for (let k = 0; k < 4; k++) {
      const X = wPos.x + (k === 1 || k === 2 ? halfBW : -halfBW);
      const Y = wPos.y + (k >= 2 ? halfBH : -halfBH);
      const w = project(H, X, Y, pt);
      if (!(w > 1e-9)) behind = true;
      const u = pt[0];
      const v = pt[1];
      corners[k] = { x: u, y: v };
      if (u < minX) minX = u;
      if (u > maxX) maxX = u;
      if (v < minY) minY = v;
      if (v > maxY) maxY = v;
    }

    const topMidX = 0.5 * (corners[0].x + corners[1].x);
    const topMidY = 0.5 * (corners[0].y + corners[1].y);
    const botMidX = 0.5 * (corners[3].x + corners[2].x);
    const botMidY = 0.5 * (corners[3].y + corners[2].y);
    const leftMidX = 0.5 * (corners[0].x + corners[3].x);
    const leftMidY = 0.5 * (corners[0].y + corners[3].y);
    const rightMidX = 0.5 * (corners[1].x + corners[2].x);
    const rightMidY = 0.5 * (corners[1].y + corners[2].y);

    const heightPx = Math.hypot(botMidX - topMidX, botMidY - topMidY);
    const widthPx = Math.hypot(rightMidX - leftMidX, rightMidY - leftMidY);
    const visible = !behind && maxX >= 0 && maxY >= 0 && minX < width && minY < height;

    out[i] = {
      index: cell.index ?? i,
      row: cell.row,
      col: cell.col,
      payload: cell.payload,
      wallX: wPos.x,
      wallY: wPos.y,
      cx,
      cy,
      corners,
      bbox: { x: minX, y: minY, w: Math.max(0, maxX - minX), h: Math.max(0, maxY - minY) },
      widthPx,
      heightPx,
      visible,
    };
  }

  return out;
}

function boxIoU(a, b) {
  if (!a || !b || a.w <= 0 || a.h <= 0 || b.w <= 0 || b.h <= 0) return 0;
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w);
  const y1 = Math.min(a.y + a.h, b.y + b.h);
  const iw = Math.max(0, x1 - x0);
  const ih = Math.max(0, y1 - y0);
  const inter = iw * ih;
  if (inter <= 0) return 0;
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

function boxesOverlap(a, b, padPx = 0) {
  if (!a || !b || a.w <= 0 || a.h <= 0 || b.w <= 0 || b.h <= 0) return false;
  return (
    a.x <= b.x + b.w + padPx &&
    a.x + a.w >= b.x - padPx &&
    a.y <= b.y + b.h + padPx &&
    a.y + a.h >= b.y - padPx
  );
}

/**
 * Evaluates a single worker detection against expected scene payloads and projected label geometry.
 *
 * @param {object} det Worker detection from `extractMultiDetections`
 * @param {object} scene Canonical scene (`createScene`)
 * @param {ArrayLike<number>|null} H Wall->image homography (or null if tracker not locked/coasting)
 * @param {{
 *   composited?: boolean,
 *   expectedSet?: Set<string>,
 *   payloadToCell?: Map<string, number>,
 *   projectedLabels?: Array<object>,
 *   Hinv?: Float64Array | null,
 *   hitMarginFrac?: number,
 *   hitMarginIn?: number,
 * }} [opts]
 */
export function evaluateDetectionHit(det, scene, H, opts = {}) {
  const payload = det && typeof det.payload === 'string' ? det.payload : '';
  if (opts.composited === false) {
    return { ok: false, reason: 'uncomposited-negative', payload, cellIndex: -1 };
  }

  let expectedSet = opts.expectedSet;
  let payloadToCell = opts.payloadToCell;
  if (!expectedSet || !payloadToCell) {
    expectedSet = new Set();
    payloadToCell = new Map();
    if (scene && Array.isArray(scene.cells)) {
      for (let i = 0; i < scene.cells.length; i++) {
        const p = scene.cells[i].payload;
        expectedSet.add(p);
        payloadToCell.set(p, i);
      }
    }
  }

  if (!payload || !expectedSet.has(payload)) {
    return { ok: false, reason: 'unexpected-payload', payload, cellIndex: -1 };
  }

  const cellIndex = payloadToCell.get(payload);
  if (!H || !scene || cellIndex === undefined || cellIndex < 0) {
    return { ok: true, reason: 'payload-only', payload, cellIndex: cellIndex ?? -1 };
  }

  const projLabels = opts.projectedLabels || projectSceneLabels(scene, H, opts.width || 1e9, opts.height || 1e9);
  const pl = projLabels[cellIndex];
  if (!pl) {
    return { ok: false, reason: 'no-label-under-roi', payload, cellIndex };
  }

  const detCx = Number.isFinite(det.roiCenterX) ? det.roiCenterX : (det.roiX + det.roiW * 0.5);
  const detCy = Number.isFinite(det.roiCenterY) ? det.roiCenterY : (det.roiY + det.roiH * 0.5);
  const detBox = (det.roiW > 0 && det.roiH > 0)
    ? { x: det.roiX, y: det.roiY, w: det.roiW, h: det.roiH }
    : null;

  const halfBW = (scene.label?.widthIn || 2.0) * 0.5;
  const halfBH = (scene.label?.heightIn || 3.5) * 0.5;
  const marginFrac = opts.hitMarginFrac ?? 0.6;
  const marginIn = opts.hitMarginIn ?? 0.5;

  let hitWall = false;
  let Hinv = opts.Hinv || null;
  if (!Hinv) {
    Hinv = new Float64Array(9);
    if (!invert3(H, Hinv)) Hinv = null;
  }
  if (Hinv) {
    const wp = new Float64Array(2);
    const w = project(Hinv, detCx, detCy, wp);
    if (w > 1e-9 || w < -1e-9) {
      const dx = Math.abs(wp[0] - pl.wallX);
      const dy = Math.abs(wp[1] - pl.wallY);
      if (dx <= halfBW * (1 + marginFrac) + marginIn && dy <= halfBH * (1 + marginFrac) + marginIn) {
        hitWall = true;
      }
    }
  }

  const overlapBox = detBox ? boxesOverlap(detBox, pl.bbox, 6) : false;
  if (!pl.visible || (!hitWall && !overlapBox)) {
    return {
      ok: false,
      reason: 'no-label-under-roi',
      payload,
      cellIndex,
      trueCenter: { x: pl.cx, y: pl.cy },
      trueBbox: pl.bbox,
      trueHeightPx: pl.heightPx,
    };
  }

  const frameErrPx = Math.hypot(detCx - pl.cx, detCy - pl.cy);
  const errFracLabelHeight = pl.heightPx > 1e-6 ? frameErrPx / pl.heightPx : null;
  const iou = detBox ? boxIoU(detBox, pl.bbox) : null;

  return {
    ok: true,
    reason: 'matched',
    payload,
    cellIndex,
    detCenter: { x: detCx, y: detCy },
    trueCenter: { x: pl.cx, y: pl.cy },
    trueBbox: pl.bbox,
    trueHeightPx: pl.heightPx,
    frameErrPx,
    errFracLabelHeight,
    boxIou: iou,
  };
}

/**
 * Resolves a start-orientation specification (`'upright' | 'rot90' | 'rot180' | 'rot270' | 'tilted'`
 * or `{ id, alphaDeg, rollOffsetDeg }`) into canonical `{ id, alphaDeg, rollOffsetDeg }`.
 */
export function resolveStartOrientation(spec) {
  if (!spec) return AR_START_ORIENTATIONS.upright;
  if (typeof spec === 'string') {
    const found = AR_START_ORIENTATIONS[spec.trim()];
    if (!found) throw new Error(`Unknown startOrientation: ${spec}`);
    return found;
  }
  return {
    id: spec.id || 'custom',
    alphaDeg: Number(spec.alphaDeg) || 0,
    rollOffsetDeg: Number(spec.rollOffsetDeg) || 0,
  };
}

function extractFrameQuaternion(frame, qOut) {
  const s = frame.sensorSample;
  if (s && Array.isArray(s.q) && s.q.length >= 4) {
    const nrm = Math.hypot(s.q[0], s.q[1], s.q[2], s.q[3]);
    if (nrm > 1e-9) {
      qOut[0] = s.q[0] / nrm;
      qOut[1] = s.q[1] / nrm;
      qOut[2] = s.q[2] / nrm;
      qOut[3] = s.q[3] / nrm;
      return 'tape-q';
    }
  }
  if (s && Array.isArray(s.quaternion) && s.quaternion.length >= 4) {
    const nrm = Math.hypot(s.quaternion[0], s.quaternion[1], s.quaternion[2], s.quaternion[3]);
    if (nrm > 1e-9) {
      qOut[0] = s.quaternion[0] / nrm;
      qOut[1] = s.quaternion[1] / nrm;
      qOut[2] = s.quaternion[2] / nrm;
      qOut[3] = s.quaternion[3] / nrm;
      return 'tape-q';
    }
  }
  if (s && (Number.isFinite(s.yawDeg) || Number.isFinite(s.panDeg))) {
    const yaw = Number.isFinite(s.yawDeg) ? s.yawDeg : s.panDeg;
    const pitch = Number.isFinite(s.pitchDeg) ? s.pitchDeg : (Number.isFinite(s.tiltDeg) ? s.tiltDeg : 0);
    const roll = Number.isFinite(s.rollDeg) ? s.rollDeg : 0;
    const q = quatFromPanTiltRollDeg(yaw, pitch, roll);
    qOut.set(q);
    return 'tape-euler';
  }
  if (frame.poseValid && frame.pose) {
    const q = quatFromPanTiltRollDeg(frame.pose.yawDeg || 0, frame.pose.pitchDeg || 0, frame.pose.rollDeg || 0);
    qOut.set(q);
    return 'tracker-fallback';
  }
  qOut[0] = 0; qOut[1] = 0; qOut[2] = 0; qOut[3] = 1;
  return 'identity';
}

function withSimClock(fn) {
  const real = performance.now;
  let simNow = LOOP_T0_MS;
  performance.now = () => simNow;
  try {
    return fn((t) => { simNow = t; });
  } finally {
    performance.now = real;
  }
}

/**
 * Feeds recorded AR replay detections + tape sensor samples into the real array mapper
 * (`createPanArrayMapper` + `createOrientationTracker` + optional `createAutoZeroStateMachine`)
 * and scores attribution accuracy vs tracker truth cell, aim drift in inches vs marker pose,
 * time to correct zero, and conflicts.
 *
 * @param {{
 *   scene: object,
 *   frames: Array<{
 *     frameIndex: number,
 *     tSec: number,
 *     width: number,
 *     height: number,
 *     poseValid: boolean,
 *     pose?: { C: ArrayLike<number>, aimX: number, aimY: number, distanceIn: number, yawDeg: number, pitchDeg: number, rollDeg: number } | null,
 *     sensorSample?: object | null,
 *     detections: Array<object>,
 *   }>,
 *   width: number,
 *   height: number,
 *   hfovDeg?: number,
 *   arrayFlags?: Record<string, boolean>,
 *   startCorner?: 'top-left' | 'top-right' | 'center' | 'pose',
 *   startOrientation?: string | { id?: string, alphaDeg?: number, rollOffsetDeg?: number },
 *   userDistanceIn?: number,
 *   frameLatencyMs?: number,
 * }} opts
 */
export function scoreArrayMapperOnArRun(opts) {
  const scene = opts.scene;
  const frames = opts.frames || [];
  const frameW = opts.width | 0;
  const frameH = opts.height | 0;
  const hfovWidthDeg = opts.hfovDeg || 60;
  const startOrient = resolveStartOrientation(opts.startOrientation);
  const flags = {
    fcLabelDefaults: Boolean(scene?.fcMode),
    conflictHysteresis: false,
    dupCheck: false,
    nudgeDamp: false,
    driftFromLabel: false,
    autoZeroFromLabel: false,
    orientGravityZero: false,
    axisRemapAuto: false,
    panKalman: false,
    allocCleanup: false,
    ...(opts.arrayFlags || {}),
  };

  if (!scene || !Array.isArray(scene.cells) || frames.length === 0) {
    return null;
  }

  // Convert width-referenced HFOV to long-axis HFOV expected by `pan-mapper.js`
  const longPx = Math.max(frameW, frameH);
  const halfRadW = (hfovWidthDeg * 0.5) * DEG;
  const longFovDeg = 2 * Math.atan((longPx / Math.max(1, frameW)) * Math.tan(halfRadW)) * RAD;

  // Determine stance & initial pose from first locked frame
  let firstPose = null;
  for (let i = 0; i < frames.length; i++) {
    if (frames[i].poseValid && frames[i].pose) {
      firstPose = frames[i].pose;
      break;
    }
  }
  const initD = opts.userDistanceIn ?? (firstPose ? Math.max(4, Math.abs(firstPose.C ? firstPose.C[2] : firstPose.distanceIn)) : 24);
  const startCorner = opts.startCorner || 'pose';
  const latencyMs = opts.frameLatencyMs ?? 0;

  const payloadToCell = new Map();
  for (let i = 0; i < scene.cells.length; i++) {
    payloadToCell.set(scene.cells[i].payload, i);
  }

  return withSimClock((setNow) => {
    const orient = createOrientationTracker({ gravityZero: Boolean(flags.orientGravityZero) });
    const mapperOpts = {
      cols: scene.cols,
      rows: scene.rows,
      toteOrientation: scene.pitchXIn > scene.pitchYIn ? '16Wx14H' : '14Wx16H',
      pitchXIn: scene.pitchXIn,
      pitchYIn: scene.pitchYIn,
      distanceIn: initD,
      hfovDeg: longFovDeg,
      labelLenIn: scene.label?.heightIn || 3.5,
      conflictHysteresis: flags.conflictHysteresis,
      dupCheck: flags.dupCheck,
      nudgeDamp: flags.nudgeDamp,
      driftFromLabel: flags.driftFromLabel,
      panKalman: flags.panKalman,
      allocCleanup: flags.allocCleanup,
      camSensorOffsetMs: latencyMs,
    };
    if (flags.fcLabelDefaults && scene.fcMode) mapperOpts.fcLabelDefaults = true;
    const mapper = createPanArrayMapper(mapperOpts);
    if (flags.fcLabelDefaults && scene.fcMode) mapper.updateConfig({ distanceIn: initD });

    const autoZero = createAutoZeroStateMachine({
      expectedScanDeg: mapper.cfg.labelOrientation === 'picket' ? 0 : 90,
      labelLenIn: mapper.cfg.labelLenIn,
    });

    const qAlpha = qAxis(0, 0, 1, startOrient.alphaDeg);
    const qRoll = qAxis(0, 0, 1, startOrient.rollOffsetDeg);
    const qRaw = new Float64Array(4);
    const qFrame = new Float64Array(4);

    let sensorSource = 'none';
    let zeroed = false;
    let zeroEvents = 0;
    let lastHold = null;
    let autoZeroFiredAtSec = null;
    let remapFixes = 0;
    const recentRemapObs = [];

    const counts = {
      detections: 0,
      truthKnown: 0,
      placed: 0,
      correct: 0,
      wrong: 0,
      unplaced: 0,
    };
    const aimErrs = [];
    const aimErrByFrame = new Float64Array(frames.length);
    const aimErrOk = new Uint8Array(frames.length);
    const wrongLog = [];

    function applySensorSample(frame, tMs) {
      const src = extractFrameQuaternion(frame, qRaw);
      if (sensorSource === 'none') sensorSource = src;
      let qc = qRaw;
      if (startOrient.rollOffsetDeg !== 0) qc = qMul(qc, qRoll);
      if (startOrient.alphaDeg !== 0) qc = qMul(qc, qAlpha);
      setNow(tMs);
      orient.setDeviceQuaternion(qc, tMs);
    }

    function applyInitialZero(frame, tMs) {
      orient.setScreenAngle(startOrient.alphaDeg || 0);
      if (startCorner === 'pose' && frame.poseValid && frame.pose) {
        const camC = frame.pose.C
          ? wallInToSceneCentered(scene, frame.pose.C[0], frame.pose.C[1])
          : wallInToSceneCentered(scene, frame.pose.aimX, frame.pose.aimY);
        mapper.stance.px = camC.x;
        mapper.stance.py = camC.y;
        mapper.stance.d = opts.userDistanceIn ?? Math.max(4, Math.abs(frame.pose.C ? frame.pose.C[2] : frame.pose.distanceIn));
        mapper.stance.stanceWarning = false;
        const qInit = quatFromPanTiltRollDeg(
          frame.pose.yawDeg || 0,
          frame.pose.pitchDeg || 0,
          (frame.pose.rollDeg || 0) + startOrient.rollOffsetDeg
        );
        orient.zeroToQuaternion(qInit);
      } else {
        const corner = startCorner === 'pose' ? 'center' : startCorner;
        const aim = mapper.getStartCornerAim(corner);
        mapper.stance.px = 0;
        mapper.stance.py = 0;
        mapper.stance.stanceWarning = false;
        if (flags.orientGravityZero) {
          const setup = orient.getSetupInfo();
          const row = corner === 'center' ? null : 0;
          const col = corner === 'top-left' ? 0 : (corner === 'top-right' ? mapper.cfg.cols - 1 : null);
          orient.zeroYawOnly(0);
          mapper.setInFrontStanceForCell(row, col, setup.pitchDeg);
          lastHold = classifyHold({
            rollDeg: setup.rollDeg,
            pitchDeg: setup.pitchDeg,
            frameW,
            frameH,
            labelOrientation: mapper.cfg.labelOrientation,
          });
        } else {
          orient.zeroToQuaternion(aim.quat);
        }
      }
      zeroed = true;
      zeroEvents++;
      if (flags.autoZeroFromLabel) autoZero.arm();
    }

    for (let fi = 0; fi < frames.length; fi++) {
      const fr = frames[fi];
      const tCapMs = LOOP_T0_MS + fr.tSec * 1000;
      const tFrameMs = tCapMs + latencyMs;
      applySensorSample(fr, tCapMs);
      if (!zeroed && (fr.poseValid || fi === 0)) {
        applyInitialZero(fr, tCapMs);
      }
      setNow(tFrameMs);
      orient.getQuaternionAt(tCapMs, qFrame);

      // Drift in inches: mapped optical axis vs tracker marker-pose aim point
      if (fr.poseValid && fr.pose) {
        const truthAim = wallInToSceneCentered(scene, fr.pose.aimX, fr.pose.aimY);
        const pr = mapper.projectPixelToWall(qFrame, frameW * 0.5, frameH * 0.5, frameW, frameH);
        if (pr.ok) {
          const errIn = Math.hypot(pr.wx - truthAim.x, pr.wy - truthAim.y);
          aimErrByFrame[fi] = errIn;
          aimErrOk[fi] = 1;
          aimErrs.push(errIn);
        }
      }

      const dets = fr.detections || [];
      for (let di = 0; di < dets.length; di++) {
        const d = dets[di];
        if (!d.payload) continue;
        counts.detections++;
        const truthCell = payloadToCell.has(d.payload) ? payloadToCell.get(d.payload) : -1;
        if (truthCell >= 0) counts.truthKnown++;

        if (flags.autoZeroFromLabel && autoZero.isArmed()) {
          const setup = orient.getSetupInfo();
          const wDps = fr.sensorSample
            ? Math.hypot(fr.sensorSample.wPanDps || 0, fr.sensorSample.wPitchDps || 0)
            : 0;
          const az = autoZero.evaluate({
            payload: d.payload,
            cx: d.roiCenterX,
            cy: d.roiCenterY,
            lenPx: d.roiMajorLen,
            thetaDeg: d.thetaDeg,
            frameW,
            frameH,
            focalLengthPx: mapper.getFocalLengthPx(frameW, frameH),
            currentDistanceIn: mapper.stance.d,
            wTotalDps: wDps,
            rollDeg: setup.rollDeg || 0,
          });
          if (az.triggered) {
            mapper.stance.d = az.estimatedDistanceIn;
            applyInitialZero(fr, tCapMs);
            autoZeroFiredAtSec = round3(fr.tSec);
          }
        }

        const res = mapper.addObservation(
          {
            payload: d.payload,
            cx: d.roiCenterX,
            cy: d.roiCenterY,
            lenPx: d.roiMajorLen,
            consensus: d.consensusCount,
            prefixOk: d.prefixOk,
            tFrameMs,
          },
          qFrame,
          frameW,
          frameH
        );

        if (res.placed) {
          counts.placed++;
          if (truthCell >= 0) {
            if (res.cell.index === truthCell) {
              counts.correct++;
            } else {
              counts.wrong++;
              if (wrongLog.length < 8) {
                wrongLog.push({
                  frameIndex: fr.frameIndex,
                  payload: d.payload,
                  truthCell,
                  mappedCell: res.cell.index,
                });
              }
            }
          }
        } else {
          counts.unplaced++;
        }

        if (flags.axisRemapAuto && res.proj && res.proj.ok) {
          const dEff = Math.max(4, mapper.stance.d);
          const cell = res.cell || null;
          recentRemapObs.push({
            tx: (res.proj.wx - mapper.stance.px) / dEff,
            ty: (res.proj.wy - mapper.stance.py) / dEff,
            expectedX: cell ? cell.cx - mapper.stance.px : 0,
            expectedY: cell ? cell.cy - mapper.stance.py : 0,
          });
          if (recentRemapObs.length > 8) recentRemapObs.shift();
          if (mapper.stance.stanceWarning && recentRemapObs.length >= 3) {
            const sol = solveAxisRemap(recentRemapObs, {
              distanceIn: mapper.stance.d,
              pitchXIn: mapper.cfg.pitchXIn,
              pitchYIn: mapper.cfg.pitchYIn,
              currentRemapId: mapper.cfg.axisRemapId || 0,
            });
            if (sol.improved) {
              mapper.updateConfig({ axisRemapId: sol.remap.id });
              mapper.stance.stanceWarning = false;
              remapFixes++;
            }
          }
        }
      }
    }

    const cells = mapper.getCells();
    const nCells = cells.length;
    let readCells = 0;
    let correctCells = 0;
    let wrongCells = 0;
    let conflictCells = 0;
    for (let i = 0; i < nCells; i++) {
      const c = cells[i];
      if (c.state === 'READ') {
        readCells++;
        if (c.payload === scene.cells[i].payload) correctCells++;
        else wrongCells++;
      } else if (c.state === 'CONFLICT') {
        conflictCells++;
      }
    }

    const minPitch = Math.min(scene.pitchXIn, scene.pitchYIn);
    const okThreshIn = ZERO_OK_FRAC * minPitch;
    let timeToZeroSec = null;
    {
      let lastBad = -1;
      let anyOk = false;
      for (let i = 0; i < frames.length; i++) {
        if (aimErrOk[i] === 1) {
          anyOk = true;
          if (aimErrByFrame[i] > okThreshIn) lastBad = i;
        }
      }
      if (anyOk && lastBad < frames.length - 1) {
        const firstGood = lastBad < 0 ? 0 : lastBad + 1;
        timeToZeroSec = round3(frames[firstGood].tSec);
      }
    }

    const driftStats = summarizeDist(aimErrs, round2);
    const finalDrift = aimErrs.length ? round2(aimErrs[aimErrs.length - 1]) : null;
    const denom = counts.correct + counts.wrong;

    return {
      sensorSource,
      startCorner,
      startOrientation: startOrient.id,
      detections: counts.detections,
      placed: counts.placed,
      correct: counts.correct,
      wrong: counts.wrong,
      unplaced: counts.unplaced,
      attribution: denom > 0 ? round4(counts.correct / denom) : null,
      readCells,
      correctCells,
      wrongCells,
      conflictCells,
      falseConflicts: conflictCells,
      coverage: nCells > 0 ? round4(correctCells / nCells) : 0,
      driftIn: {
        mean: driftStats.mean,
        p95: driftStats.p95,
        max: driftStats.max,
        final: finalDrift,
      },
      timeToZeroSec,
      zeroEvents,
      autoZeroFiredAtSec,
      remapFixes,
      axisRemapId: mapper.cfg.axisRemapId || 0,
      hold: lastHold ? lastHold.verdict : null,
      wrongLog,
    };
  });
}

/**
 * Creates a stateful AR replay scorer (usable per-frame in both offline Node replay and M10 live).
 *
 * @param {{
 *   scene: object,
 *   width: number,
 *   height: number,
 *   hfovDeg?: number,
 *   composited?: boolean,
 *   expectedPayloads?: string[],
 *   viewport?: { cssW: number, cssH: number, fit?: 'cover' | 'contain' },
 *   hitMarginFrac?: number,
 *   hitMarginIn?: number,
 * }} opts
 */
export function createArScorer(opts) {
  const scene = opts.scene;
  const width = opts.width | 0;
  const height = opts.height | 0;
  const compositedDefault = opts.composited !== false;
  const hitMarginFrac = opts.hitMarginFrac ?? 0.6;
  const hitMarginIn = opts.hitMarginIn ?? 0.5;

  const viewport = {
    cssW: opts.viewport?.cssW || 412,
    cssH: opts.viewport?.cssH || 915,
    fit: opts.viewport?.fit === 'contain' ? 'contain' : 'cover',
  };

  const expectedList = Array.isArray(opts.expectedPayloads)
    ? opts.expectedPayloads.slice()
    : (compositedDefault && scene && Array.isArray(scene.cells)
        ? scene.cells.map((c) => c.payload)
        : []);
  const expectedSet = new Set(expectedList);
  const payloadToCell = new Map();
  if (scene && Array.isArray(scene.cells)) {
    for (let i = 0; i < scene.cells.length; i++) {
      payloadToCell.set(scene.cells[i].payload, i);
    }
  }

  // Decode accumulators
  const firstSeenSec = new Map(); // payload -> tSec
  const decodeFrameCounts = new Map(); // payload -> frames decoded
  const fpEvents = [];
  let fpUnexpected = 0;
  let fpNoLabelUnderRoi = 0;
  let fpUncomposited = 0;
  let timeToAllSec = null;

  // Overlay accumulators
  const frameErrPxList = [];
  let frameErrPxSum = 0;
  const errFracHeightList = [];
  const boxIouList = [];
  const alignOnCssPxList = [];
  const alignOffCssPxList = [];

  // Tracker accumulators
  let totalFrames = 0;
  let lockedFrames = 0;
  let coastingFrames = 0;
  let lostFrames = 0;
  let disabledFrames = 0;
  const rmsSamples = [];
  const lockedPoses = []; // { frameIndex, C, yawDeg, pitchDeg, rollDeg }
  const truthPosErrIn = [];
  const truthAngleErrDeg = [];

  // Perf accumulators
  const workerMsList = [];

  // Stored frame records for array mapper pass
  const mapperFrames = [];
  let t0Ms = null;
  const HinvScratch = new Float64Array(9);

  function recordFrame(entry) {
    const fi = entry.frameIndex ?? totalFrames;
    const fw = (entry.width | 0) || width;
    const fh = (entry.height | 0) || height;
    const tMs = Number.isFinite(entry.tFrameMs) ? entry.tFrameMs : fi * (1000 / 30);
    if (t0Ms === null) t0Ms = tMs;
    const tSec = Math.max(0, (tMs - t0Ms) / 1000);
    const isComposited = entry.composited !== undefined ? Boolean(entry.composited) : compositedDefault;

    totalFrames++;
    if (Number.isFinite(entry.workerMs)) {
      workerMsList.push(entry.workerMs);
    }

    const tr = entry.tracker || null;
    const state = tr ? tr.state : TRACK_DISABLED;
    let H = null;
    let poseCopy = null;

    if (state === TRACK_LOCKED) {
      lockedFrames++;
      if (Number.isFinite(tr.rmsPx)) rmsSamples.push(tr.rmsPx);
      if (tr.H) H = tr.H;
      if (tr.poseValid && tr.pose) {
        poseCopy = {
          C: [tr.pose.C[0], tr.pose.C[1], tr.pose.C[2]],
          aimX: tr.pose.aimX,
          aimY: tr.pose.aimY,
          distanceIn: tr.pose.distanceIn,
          yawDeg: tr.pose.yawDeg,
          pitchDeg: tr.pose.pitchDeg,
          rollDeg: tr.pose.rollDeg,
        };
        lockedPoses.push({ frameIndex: fi, ...poseCopy });
        if (entry.truthPose) {
          const tp = entry.truthPose;
          if (tp.C) {
            truthPosErrIn.push(Math.hypot(
              poseCopy.C[0] - tp.C[0],
              poseCopy.C[1] - tp.C[1],
              poseCopy.C[2] - tp.C[2]
            ));
          }
          if (Number.isFinite(tp.yawDeg) && Number.isFinite(tp.pitchDeg)) {
            truthAngleErrDeg.push(Math.max(
              angleDiffDeg(poseCopy.yawDeg, tp.yawDeg),
              angleDiffDeg(poseCopy.pitchDeg, tp.pitchDeg)
            ));
          }
        }
      }
    } else if (state === TRACK_COASTING) {
      coastingFrames++;
      if (tr.H) H = tr.H;
      if (tr.poseValid && tr.pose) {
        poseCopy = {
          C: [tr.pose.C[0], tr.pose.C[1], tr.pose.C[2]],
          aimX: tr.pose.aimX,
          aimY: tr.pose.aimY,
          distanceIn: tr.pose.distanceIn,
          yawDeg: tr.pose.yawDeg,
          pitchDeg: tr.pose.pitchDeg,
          rollDeg: tr.pose.rollDeg,
        };
      }
    } else if (state === TRACK_LOST) {
      lostFrames++;
    } else {
      disabledFrames++;
    }

    // Allow explicit ground-truth H fallback when tracker is disabled/absent
    if (!H && entry.H) H = entry.H;

    const hasValidH = Boolean(H && invert3(H, HinvScratch));
    const projectedLabels = (hasValidH && scene) ? projectSceneLabels(scene, H, fw, fh) : null;
    const screenMapper = createFrameToScreenMapper({
      frameW: fw,
      frameH: fh,
      cssW: viewport.cssW,
      cssH: viewport.cssH,
      fit: viewport.fit,
    });

    const dets = Array.isArray(entry.detections) ? entry.detections : [];
    const seenThisFrame = new Set();

    for (let d = 0; d < dets.length; d++) {
      const det = dets[d];
      if (!det || !det.payload) continue;
      const ev = evaluateDetectionHit(det, scene, hasValidH ? H : null, {
        composited: isComposited,
        expectedSet,
        payloadToCell,
        projectedLabels,
        Hinv: hasValidH ? HinvScratch : null,
        width: fw,
        height: fh,
        hitMarginFrac,
        hitMarginIn,
      });

      if (!ev.ok) {
        if (ev.reason === 'uncomposited-negative') fpUncomposited++;
        else if (ev.reason === 'no-label-under-roi') fpNoLabelUnderRoi++;
        else fpUnexpected++;
        fpEvents.push({
          frameIndex: fi,
          frameId: entry.frameId ?? fi,
          tSec: round4(tSec),
          payload: det.payload,
          reason: ev.reason,
        });
        continue;
      }

      if (!seenThisFrame.has(det.payload)) {
        seenThisFrame.add(det.payload);
        decodeFrameCounts.set(det.payload, (decodeFrameCounts.get(det.payload) || 0) + 1);
      }
      if (!firstSeenSec.has(det.payload)) {
        firstSeenSec.set(det.payload, round4(tSec));
        if (expectedSet.size > 0 && firstSeenSec.size === expectedSet.size && timeToAllSec === null) {
          timeToAllSec = round4(tSec);
        }
      }

      if (ev.frameErrPx !== undefined && Number.isFinite(ev.frameErrPx)) {
        frameErrPxList.push(ev.frameErrPx);
        frameErrPxSum += ev.frameErrPx;
        if (ev.errFracLabelHeight !== null && Number.isFinite(ev.errFracLabelHeight)) {
          errFracHeightList.push(ev.errFracLabelHeight);
        }
        if (ev.boxIou !== null && Number.isFinite(ev.boxIou)) {
          boxIouList.push(ev.boxIou);
        }

        // Screen-space error with overlayAlign ON vs OFF (legacy stretched canvas)
        const detScreenOn = screenMapper.mapFrameToScreen(ev.detCenter.x, ev.detCenter.y);
        const trueScreen = screenMapper.mapFrameToScreen(ev.trueCenter.x, ev.trueCenter.y);
        alignOnCssPxList.push(Math.hypot(detScreenOn.x - trueScreen.x, detScreenOn.y - trueScreen.y));

        const detScreenOffX = (ev.detCenter.x / Math.max(1, fw)) * viewport.cssW;
        const detScreenOffY = (ev.detCenter.y / Math.max(1, fh)) * viewport.cssH;
        alignOffCssPxList.push(Math.hypot(detScreenOffX - trueScreen.x, detScreenOffY - trueScreen.y));
      }
    }

    mapperFrames.push({
      frameIndex: fi,
      tSec,
      width: fw,
      height: fh,
      poseValid: Boolean(poseCopy),
      pose: poseCopy,
      sensorSample: entry.sensorSample || null,
      detections: dets,
    });
  }

  function computePoseJitter() {
    // Second-difference noise estimator on consecutive LOCKED triplets (separates jitter from smooth motion)
    const posDiffs = [];
    const angDiffs = [];
    const invSqrt6 = 1 / Math.sqrt(6);
    for (let i = 2; i < lockedPoses.length; i++) {
      const a = lockedPoses[i - 2];
      const b = lockedPoses[i - 1];
      const c = lockedPoses[i];
      if (b.frameIndex !== a.frameIndex + 1 || c.frameIndex !== b.frameIndex + 1) continue;
      const d2x = c.C[0] - 2 * b.C[0] + a.C[0];
      const d2y = c.C[1] - 2 * b.C[1] + a.C[1];
      const d2z = c.C[2] - 2 * b.C[2] + a.C[2];
      posDiffs.push(Math.hypot(d2x, d2y, d2z) * invSqrt6);
      const d2yaw = c.yawDeg - 2 * b.yawDeg + a.yawDeg;
      const d2pit = c.pitchDeg - 2 * b.pitchDeg + a.pitchDeg;
      angDiffs.push(Math.hypot(d2yaw, d2pit) * invSqrt6);
    }
    return {
      samples: posDiffs.length,
      posIn: posDiffs.length ? round4(median(posDiffs)) : null,
      angleDeg: angDiffs.length ? round4(median(angDiffs)) : null,
    };
  }

  /**
   * Produces the final `simgate`-compatible JSON summary (`schema: 'dbc-ar-replay-v1'`).
   */
  function finalize(finOpts = {}) {
    const deviceFactor = Number.isFinite(finOpts.deviceFactor) && finOpts.deviceFactor > 0
      ? finOpts.deviceFactor
      : 1;

    const decodedPayloads = Array.from(firstSeenSec.keys()).sort();
    const missingPayloads = expectedList.filter((p) => !firstSeenSec.has(p)).sort();
    const timeToFirstSecByLabel = {};
    const perLabel = {};
    for (let i = 0; i < decodedPayloads.length; i++) {
      const p = decodedPayloads[i];
      timeToFirstSecByLabel[p] = firstSeenSec.get(p);
    }
    for (let i = 0; i < expectedList.length; i++) {
      const p = expectedList[i];
      perLabel[p] = {
        decoded: firstSeenSec.has(p),
        framesDecoded: decodeFrameCounts.get(p) || 0,
        timeToFirstSec: firstSeenSec.has(p) ? firstSeenSec.get(p) : null,
      };
    }

    const expectedCount = expectedSet.size;
    const decodedCount = decodedPayloads.length;
    const ratio = expectedCount > 0 ? round4(decodedCount / expectedCount) : (compositedDefault ? 0 : 1);

    const workerStats = summarizeDist(workerMsList, round3);
    const workerA53 = {
      deviceFactor: round3(deviceFactor),
      p50: workerStats.p50 !== null ? round3(workerStats.p50 * deviceFactor) : null,
      p95: workerStats.p95 !== null ? round3(workerStats.p95 * deviceFactor) : null,
      max: workerStats.max !== null ? round3(workerStats.max * deviceFactor) : null,
      mean: workerStats.mean !== null ? round3(workerStats.mean * deviceFactor) : null,
    };

    const iouStats = summarizeDist(boxIouList, round4);
    const arrayMapper = finOpts.arrayMapperResult !== undefined
      ? finOpts.arrayMapperResult
      : (finOpts.runArrayMapper !== false && compositedDefault && scene
          ? scoreArrayMapperOnArRun({
              scene,
              frames: mapperFrames,
              width,
              height,
              hfovDeg: opts.hfovDeg || 60,
              ...(finOpts.arrayMapperOpts || {}),
            })
          : null);

    return {
      schema: AR_REPLAY_SCHEMA,
      composited: compositedDefault,
      framesProcessed: totalFrames,
      coverage: {
        decodedCount,
        expectedCount,
        ratio,
        lockedAll: expectedCount > 0 && decodedCount === expectedCount,
        decodedPayloads,
        missingPayloads,
        timeToFirstSecByLabel,
        perLabel,
      },
      falsePositives: {
        total: fpEvents.length,
        unexpectedPayload: fpUnexpected,
        noLabelUnderRoi: fpNoLabelUnderRoi,
        uncompositedNegative: fpUncomposited,
        events: fpEvents,
      },
      timeToAllSec,
      workerMs: {
        ...workerStats,
        samples: workerMsList.length,
      },
      workerMsA53: workerA53,
      tracker: {
        totalFrames,
        lockedFrames,
        coastingFrames,
        lostFrames,
        disabledFrames,
        availability: totalFrames > 0 ? round4(lockedFrames / totalFrames) : 0,
        rmsPx: summarizeDist(rmsSamples, round4),
        poseJitter: computePoseJitter(),
        truthErr: truthPosErrIn.length > 0
          ? {
              posIn: summarizeDist(truthPosErrIn, round4),
              angleDeg: summarizeDist(truthAngleErrDeg, round4),
            }
          : null,
      },
      overlay: {
        samples: frameErrPxList.length,
        frameErrPx: summarizeDist(frameErrPxList, round3),
        errFracLabelHeight: summarizeDist(errFracHeightList, round4),
        boxIou: { mean: iouStats.mean, p50: iouStats.p50 },
        overlayAlignOnCssPx: summarizeDist(alignOnCssPxList, round3),
        overlayAlignOffCssPx: summarizeDist(alignOffCssPxList, round3),
        viewport,
      },
      arrayMapper,
      camera: finOpts.cameraSummary || null,
      flags: finOpts.flags || {
        id: 'off',
        worker: [],
        page: [],
        workerMask: 0,
        verticalMode: false,
      },
    };
  }

  function getLiveStats(out) {
    const expectedCount = expectedSet.size;
    const decodedCount = firstSeenSec.size;
    const ratio = expectedCount > 0 ? round4(decodedCount / expectedCount) : (compositedDefault ? 0 : 1);
    const target = out || {};
    target.decodedCount = decodedCount;
    target.expectedCount = expectedCount;
    target.decodeCoverage = ratio;
    target.falsePositives = fpEvents.length;
    target.overlayErrPx = frameErrPxList.length > 0 ? round3(frameErrPxSum / frameErrPxList.length) : null;
    return target;
  }

  return {
    recordFrame,
    finalize,
    getLiveStats,
    getMapperFrames: () => mapperFrames,
  };
}

/**
 * Strips non-deterministic wall-clock worker timing fields (`workerMs`, `workerMsA53`)
 * so two deterministic replay runs on the same tape + seed compare byte-identically.
 */
export function stripVolatileArMetrics(summary) {
  if (!summary || typeof summary !== 'object') return summary;
  const { workerMs: _w, workerMsA53: _wa, ...rest } = summary;
  return rest;
}

// ============================================================================
// M10 — Live Frame-by-Frame AR Array-Mapper Scoring Controller
// ============================================================================

function wallCenteredToCellIndex(scene, wx, wy, out) {
  const halfW = scene.wallWidthIn * 0.5;
  const halfH = scene.wallHeightIn * 0.5;
  const wallX = wx + halfW;
  const wallY = halfH - wy;
  const cols = scene.cols | 0;
  const rows = scene.rows | 0;
  const rawCol = Math.floor(wallX / scene.pitchXIn);
  const rawRow = Math.floor(wallY / scene.pitchYIn);
  const inBounds = rawCol >= 0 && rawCol < cols && rawRow >= 0 && rawRow < rows;
  const col = Math.min(cols - 1, Math.max(0, rawCol));
  const row = Math.min(rows - 1, Math.max(0, rawRow));
  out.row = row;
  out.col = col;
  out.index = row * cols + col;
  out.inBounds = inBounds;
  return out;
}

/**
 * Creates a live, frame-by-frame AR scoring controller (M10) sharing the exact same
 * scoring primitives as M9 (`createArScorer`, `createPanArrayMapper`, `createOrientationTracker`,
 * `createAutoZeroStateMachine`, `classifyHold`, `solveAxisRemap`, `resolveStartOrientation`).
 *
 * Designed for both the live `ar.html` Scoring Panel and offline parity tests against
 * `replayArTape` (`tools/ar-replay.mjs`).
 *
 * @param {{
 *   scene: object,
 *   width: number,
 *   height: number,
 *   hfovDeg?: number,
 *   composited?: boolean,
 *   expectedPayloads?: string[],
 *   viewport?: { cssW: number, cssH: number, fit?: 'cover' | 'contain' },
 *   arrayFlags?: Record<string, boolean>,
 *   startCorner?: 'top-left' | 'top-right' | 'center' | 'pose',
 *   startOrientation?: string | { id?: string, alphaDeg?: number, rollOffsetDeg?: number },
 *   userDistanceIn?: number,
 *   frameLatencyMs?: number,
 * }} opts
 */
export function createLiveArScorer(opts) {
  const scene = opts.scene;
  const width = (opts.width | 0) || 1280;
  const height = (opts.height | 0) || 720;
  const hfovWidthDeg = opts.hfovDeg || 60;
  const startCorner = opts.startCorner || 'pose';
  const latencyMs = opts.frameLatencyMs ?? 0;

  let startOrient = resolveStartOrientation(opts.startOrientation);
  let flags = {
    fcLabelDefaults: Boolean(scene?.fcMode),
    conflictHysteresis: false,
    dupCheck: false,
    nudgeDamp: false,
    driftFromLabel: false,
    autoZeroFromLabel: false,
    orientGravityZero: false,
    axisRemapAuto: false,
    panKalman: false,
    allocCleanup: false,
    orientPreflight: false,
    orientLock: false,
    ...(opts.arrayFlags || {}),
  };

  // Pre-allocated scratch buffers (zero hot-loop allocations)
  const qRaw = new Float64Array(4);
  const qTmp = new Float64Array(4);
  const qFrame = new Float64Array(4);
  const qAlpha = new Float64Array(4);
  const qRoll = new Float64Array(4);
  const anglesScratch = { panDeg: 0, tiltDeg: 0, rollDeg: 0 };
  const truthCellScratch = { row: 0, col: 0, index: 0, inBounds: false };
  const mapperCellScratch = { row: 0, col: 0, index: 0, inBounds: false };
  const baseLiveScratch = { decodedCount: 0, expectedCount: 0, decodeCoverage: 0, falsePositives: 0, overlayErrPx: null };

  const payloadToCell = new Map();
  if (scene && Array.isArray(scene.cells)) {
    for (let i = 0; i < scene.cells.length; i++) {
      payloadToCell.set(scene.cells[i].payload, i);
    }
  }

  let baseScorer = null;
  let orient = null;
  let mapper = null;
  let autoZero = null;

  let frameIndex = 0;
  let t0Ms = null;
  let sensorSource = 'none';
  let zeroed = false;
  let zeroEvents = 0;
  let lastHold = null;
  let autoZeroFiredAtSec = null;
  let remapFixes = 0;
  const recentRemapObs = [];
  const counts = {
    detections: 0,
    truthKnown: 0,
    placed: 0,
    correct: 0,
    wrong: 0,
    unplaced: 0,
  };
  const aimErrs = [];
  const orientErrs = [];
  const aimFrameTSec = [];
  const aimFrameErr = [];
  const aimFrameOk = [];
  const wrongLog = [];

  // Pre-allocated live snapshot returned by `stepFrame` / `getSnapshot`
  const snapshot = {
    framesProcessed: 0,
    startOrientation: startOrient.id,
    alphaDeg: startOrient.alphaDeg,
    rollOffsetDeg: startOrient.rollOffsetDeg,
    truthCell: null,
    mapperCell: null,
    cellMatch: null,
    orientErrDeg: null,
    orientErrMeanDeg: null,
    driftIn: null,
    driftMeanIn: null,
    attribution: null,
    correct: 0,
    wrong: 0,
    placed: 0,
    detections: 0,
    conflictCells: 0,
    readCells: 0,
    correctCells: 0,
    wrongCells: 0,
    decodedCount: 0,
    expectedCount: scene && Array.isArray(scene.cells) ? scene.cells.length : 0,
    decodeCoverage: 0,
    falsePositives: 0,
    overlayErrPx: null,
    holdVerdict: null,
    axisRemapId: 0,
    autoZeroFiredAtSec: null,
    zeroEvents: 0,
  };

  function updateStartQuats() {
    const qa = qAxis(0, 0, 1, startOrient.alphaDeg);
    const qr = qAxis(0, 0, 1, startOrient.rollOffsetDeg);
    qAlpha.set(qa);
    qRoll.set(qr);
  }

  function initInnerState() {
    updateStartQuats();
    const longPx = Math.max(width, height);
    const halfRadW = (hfovWidthDeg * 0.5) * DEG;
    const longFovDeg = 2 * Math.atan((longPx / Math.max(1, width)) * Math.tan(halfRadW)) * RAD;
    const initD = opts.userDistanceIn ?? 24;

    baseScorer = createArScorer({
      scene,
      width,
      height,
      hfovDeg: hfovWidthDeg,
      composited: opts.composited !== false,
      expectedPayloads: opts.expectedPayloads,
      viewport: opts.viewport,
    });

    orient = createOrientationTracker({ gravityZero: Boolean(flags.orientGravityZero) });
    const mapperOpts = {
      cols: scene.cols,
      rows: scene.rows,
      toteOrientation: scene.pitchXIn > scene.pitchYIn ? '16Wx14H' : '14Wx16H',
      pitchXIn: scene.pitchXIn,
      pitchYIn: scene.pitchYIn,
      distanceIn: initD,
      hfovDeg: longFovDeg,
      labelLenIn: scene.label?.heightIn || 3.5,
      conflictHysteresis: flags.conflictHysteresis,
      dupCheck: flags.dupCheck,
      nudgeDamp: flags.nudgeDamp,
      driftFromLabel: flags.driftFromLabel,
      panKalman: flags.panKalman,
      allocCleanup: flags.allocCleanup,
      camSensorOffsetMs: latencyMs,
    };
    if (flags.fcLabelDefaults && scene.fcMode) mapperOpts.fcLabelDefaults = true;
    mapper = createPanArrayMapper(mapperOpts);
    if (flags.fcLabelDefaults && scene.fcMode) mapper.updateConfig({ distanceIn: initD });

    autoZero = createAutoZeroStateMachine({
      expectedScanDeg: mapper.cfg.labelOrientation === 'picket' ? 0 : 90,
      labelLenIn: mapper.cfg.labelLenIn,
    });

    frameIndex = 0;
    t0Ms = null;
    sensorSource = 'none';
    zeroed = false;
    zeroEvents = 0;
    lastHold = null;
    autoZeroFiredAtSec = null;
    remapFixes = 0;
    recentRemapObs.length = 0;
    counts.detections = 0;
    counts.truthKnown = 0;
    counts.placed = 0;
    counts.correct = 0;
    counts.wrong = 0;
    counts.unplaced = 0;
    aimErrs.length = 0;
    orientErrs.length = 0;
    aimFrameTSec.length = 0;
    aimFrameErr.length = 0;
    aimFrameOk.length = 0;
    wrongLog.length = 0;

    snapshot.framesProcessed = 0;
    snapshot.startOrientation = startOrient.id;
    snapshot.alphaDeg = startOrient.alphaDeg;
    snapshot.rollOffsetDeg = startOrient.rollOffsetDeg;
    snapshot.truthCell = null;
    snapshot.mapperCell = null;
    snapshot.cellMatch = null;
    snapshot.orientErrDeg = null;
    snapshot.orientErrMeanDeg = null;
    snapshot.driftIn = null;
    snapshot.driftMeanIn = null;
    snapshot.attribution = null;
    snapshot.correct = 0;
    snapshot.wrong = 0;
    snapshot.placed = 0;
    snapshot.detections = 0;
    snapshot.conflictCells = 0;
    snapshot.readCells = 0;
    snapshot.correctCells = 0;
    snapshot.wrongCells = 0;
    snapshot.decodedCount = 0;
    snapshot.decodeCoverage = 0;
    snapshot.falsePositives = 0;
    snapshot.overlayErrPx = null;
    snapshot.holdVerdict = null;
    snapshot.axisRemapId = 0;
    snapshot.autoZeroFiredAtSec = null;
    snapshot.zeroEvents = 0;
  }

  initInnerState();

  function applyInitialZero(pose, fw, fh) {
    orient.setScreenAngle(startOrient.alphaDeg || 0);
    if (startCorner === 'pose' && pose) {
      const camC = pose.C
        ? wallInToSceneCentered(scene, pose.C[0], pose.C[1])
        : wallInToSceneCentered(scene, pose.aimX, pose.aimY);
      mapper.stance.px = camC.x;
      mapper.stance.py = camC.y;
      mapper.stance.d = opts.userDistanceIn ?? Math.max(4, Math.abs(pose.C ? pose.C[2] : pose.distanceIn));
      mapper.stance.stanceWarning = false;
      const qInit = quatFromPanTiltRollDeg(
        pose.yawDeg || 0,
        pose.pitchDeg || 0,
        (pose.rollDeg || 0) + startOrient.rollOffsetDeg
      );
      orient.zeroToQuaternion(qInit);
    } else {
      const corner = startCorner === 'pose' ? 'center' : startCorner;
      const aim = mapper.getStartCornerAim(corner);
      mapper.stance.px = 0;
      mapper.stance.py = 0;
      mapper.stance.stanceWarning = false;
      if (flags.orientGravityZero) {
        const setup = orient.getSetupInfo();
        const row = corner === 'center' ? null : 0;
        const col = corner === 'top-left' ? 0 : (corner === 'top-right' ? mapper.cfg.cols - 1 : null);
        orient.zeroYawOnly(0);
        mapper.setInFrontStanceForCell(row, col, setup.pitchDeg);
        lastHold = classifyHold({
          rollDeg: setup.rollDeg,
          pitchDeg: setup.pitchDeg,
          frameW: fw,
          frameH: fh,
          labelOrientation: mapper.cfg.labelOrientation,
        });
      } else {
        orient.zeroToQuaternion(aim.quat);
      }
    }
    if (flags.orientPreflight && !lastHold) {
      const setup = orient.getSetupInfo();
      lastHold = classifyHold({
        rollDeg: setup.rollDeg,
        pitchDeg: setup.pitchDeg,
        frameW: fw,
        frameH: fh,
        labelOrientation: mapper.cfg.labelOrientation,
      });
    }
    zeroed = true;
    zeroEvents++;
    if (flags.autoZeroFromLabel) autoZero.arm();
  }

  function stepFrame(entry) {
    const fi = entry.frameIndex ?? frameIndex;
    const fw = (entry.width | 0) || width;
    const fh = (entry.height | 0) || height;
    const tMs = Number.isFinite(entry.tFrameMs) ? entry.tFrameMs : fi * (1000 / 30);
    if (t0Ms === null) t0Ms = tMs;
    const tSec = Math.max(0, (tMs - t0Ms) / 1000);
    const tCapMs = LOOP_T0_MS + tSec * 1000;
    const tFrameMs = tCapMs + latencyMs;

    // 1. Record into base M9 scorer for decode coverage, FP, overlay px, tracker & worker ms
    baseScorer.recordFrame({
      ...entry,
      frameIndex: fi,
      tFrameMs: tMs,
      width: fw,
      height: fh,
    });

    // Extract tracker pose if LOCKED or COASTING
    const tr = entry.tracker || null;
    const trState = tr ? tr.state : TRACK_DISABLED;
    const poseValid = Boolean(
      tr && (trState === TRACK_LOCKED || trState === TRACK_COASTING) && tr.poseValid && tr.pose
    );
    const pose = poseValid ? tr.pose : null;

    // 2. Apply sensor quaternion + startOrientation rotation (zero-alloc scratch)
    const src = extractFrameQuaternion({
      sensorSample: entry.sensorSample || null,
      poseValid,
      pose,
    }, qRaw);
    if (sensorSource === 'none') sensorSource = src;

    let qc = qRaw;
    if (startOrient.rollOffsetDeg !== 0) {
      quatMultiply(qc, qRoll, qTmp);
      qc = qTmp;
    }
    if (startOrient.alphaDeg !== 0) {
      if (qc === qTmp) {
        quatMultiply(qTmp, qAlpha, qRaw);
        qc = qRaw;
      } else {
        quatMultiply(qc, qAlpha, qTmp);
        qc = qTmp;
      }
    }
    orient.setDeviceQuaternion(qc, tCapMs);

    if (!zeroed && (poseValid || fi === 0)) {
      applyInitialZero(pose, fw, fh);
    }

    orient.getQuaternionAt(tCapMs, qFrame);

    // 3. Orientation error (deg), truth cell vs mapper cell, and aim drift (in)
    let curOrientErr = null;
    let curDriftIn = null;
    let curTruthCell = null;
    let curMapperCell = null;

    const pr = mapper.projectPixelToWall(qFrame, fw * 0.5, fh * 0.5, fw, fh);
    if (pr.ok) {
      curMapperCell = wallCenteredToCellIndex(scene, pr.wx, pr.wy, mapperCellScratch);
    }

    if (pose) {
      const truthAim = wallInToSceneCentered(scene, pose.aimX, pose.aimY);
      curTruthCell = wallCenteredToCellIndex(scene, truthAim.x, truthAim.y, truthCellScratch);

      extractPanTiltRollDeg(qFrame, anglesScratch);
      const yawErr = angleDiffDeg(anglesScratch.panDeg, pose.yawDeg || 0);
      const pitchErr = angleDiffDeg(anglesScratch.tiltDeg, pose.pitchDeg || 0);
      curOrientErr = Math.hypot(yawErr, pitchErr);
      orientErrs.push(curOrientErr);

      if (pr.ok) {
        curDriftIn = Math.hypot(pr.wx - truthAim.x, pr.wy - truthAim.y);
        aimErrs.push(curDriftIn);
        aimFrameTSec.push(tSec);
        aimFrameErr.push(curDriftIn);
        aimFrameOk.push(1);
      } else {
        aimFrameTSec.push(tSec);
        aimFrameErr.push(0);
        aimFrameOk.push(0);
      }
    } else {
      aimFrameTSec.push(tSec);
      aimFrameErr.push(0);
      aimFrameOk.push(0);
    }

    // 4. Feed detections into pan array mapper + autoZero + axisRemapAuto
    const dets = Array.isArray(entry.detections) ? entry.detections : [];
    for (let di = 0; di < dets.length; di++) {
      const d = dets[di];
      if (!d || !d.payload) continue;
      counts.detections++;
      const truthCellIdx = payloadToCell.has(d.payload) ? payloadToCell.get(d.payload) : -1;
      if (truthCellIdx >= 0) counts.truthKnown++;

      if (flags.autoZeroFromLabel && autoZero.isArmed()) {
        const setup = orient.getSetupInfo();
        const wDps = entry.sensorSample
          ? Math.hypot(entry.sensorSample.wPanDps || 0, entry.sensorSample.wPitchDps || 0)
          : 0;
        const az = autoZero.evaluate({
          payload: d.payload,
          cx: d.roiCenterX,
          cy: d.roiCenterY,
          lenPx: d.roiMajorLen,
          thetaDeg: d.thetaDeg,
          frameW: fw,
          frameH: fh,
          focalLengthPx: mapper.getFocalLengthPx(fw, fh),
          currentDistanceIn: mapper.stance.d,
          wTotalDps: wDps,
          rollDeg: setup.rollDeg || 0,
        });
        if (az.triggered) {
          mapper.stance.d = az.estimatedDistanceIn;
          applyInitialZero(pose, fw, fh);
          autoZeroFiredAtSec = round3(tSec);
        }
      }

      const res = mapper.addObservation(
        {
          payload: d.payload,
          cx: d.roiCenterX,
          cy: d.roiCenterY,
          lenPx: d.roiMajorLen,
          consensus: d.consensusCount,
          prefixOk: d.prefixOk,
          tFrameMs,
        },
        qFrame,
        fw,
        fh
      );

      if (res.placed) {
        counts.placed++;
        if (truthCellIdx >= 0) {
          if (res.cell.index === truthCellIdx) {
            counts.correct++;
          } else {
            counts.wrong++;
            if (wrongLog.length < 8) {
              wrongLog.push({
                frameIndex: fi,
                payload: d.payload,
                truthCell: truthCellIdx,
                mappedCell: res.cell.index,
              });
            }
          }
        }
      } else {
        counts.unplaced++;
      }

      if (flags.axisRemapAuto && res.proj && res.proj.ok) {
        const dEff = Math.max(4, mapper.stance.d);
        const cell = res.cell || null;
        recentRemapObs.push({
          tx: (res.proj.wx - mapper.stance.px) / dEff,
          ty: (res.proj.wy - mapper.stance.py) / dEff,
          expectedX: cell ? cell.cx - mapper.stance.px : 0,
          expectedY: cell ? cell.cy - mapper.stance.py : 0,
        });
        if (recentRemapObs.length > 8) recentRemapObs.shift();
        if (mapper.stance.stanceWarning && recentRemapObs.length >= 3) {
          const sol = solveAxisRemap(recentRemapObs, {
            distanceIn: mapper.stance.d,
            pitchXIn: mapper.cfg.pitchXIn,
            pitchYIn: mapper.cfg.pitchYIn,
            currentRemapId: mapper.cfg.axisRemapId || 0,
          });
          if (sol.improved) {
            mapper.updateConfig({ axisRemapId: sol.remap.id });
            mapper.stance.stanceWarning = false;
            remapFixes++;
          }
        }
      }
    }

    frameIndex++;

    // 5. Update live snapshot (in-place)
    const cells = mapper.getCells();
    let readCells = 0;
    let correctCells = 0;
    let wrongCells = 0;
    let conflictCells = 0;
    for (let i = 0; i < cells.length; i++) {
      const c = cells[i];
      if (c.state === 'READ') {
        readCells++;
        if (c.payload === scene.cells[i].payload) correctCells++;
        else wrongCells++;
      } else if (c.state === 'CONFLICT') {
        conflictCells++;
      }
    }

    const baseLive = baseScorer.getLiveStats(baseLiveScratch);
    const denom = counts.correct + counts.wrong;
    let orientMean = null;
    if (orientErrs.length > 0) {
      let s = 0;
      for (let i = 0; i < orientErrs.length; i++) s += orientErrs[i];
      orientMean = round2(s / orientErrs.length);
    }
    let driftMean = null;
    if (aimErrs.length > 0) {
      let s = 0;
      for (let i = 0; i < aimErrs.length; i++) s += aimErrs[i];
      driftMean = round2(s / aimErrs.length);
    }

    snapshot.framesProcessed = frameIndex;
    snapshot.startOrientation = startOrient.id;
    snapshot.alphaDeg = startOrient.alphaDeg;
    snapshot.rollOffsetDeg = startOrient.rollOffsetDeg;
    snapshot.truthCell = curTruthCell
      ? { row: curTruthCell.row, col: curTruthCell.col, index: curTruthCell.index, cellId: `R${curTruthCell.row + 1}C${curTruthCell.col + 1}` }
      : null;
    snapshot.mapperCell = curMapperCell
      ? { row: curMapperCell.row, col: curMapperCell.col, index: curMapperCell.index, cellId: `R${curMapperCell.row + 1}C${curMapperCell.col + 1}` }
      : null;
    snapshot.cellMatch = curTruthCell && curMapperCell ? (curTruthCell.index === curMapperCell.index) : null;
    snapshot.orientErrDeg = curOrientErr !== null ? round2(curOrientErr) : null;
    snapshot.orientErrMeanDeg = orientMean;
    snapshot.driftIn = curDriftIn !== null ? round2(curDriftIn) : null;
    snapshot.driftMeanIn = driftMean;
    snapshot.attribution = denom > 0 ? round4(counts.correct / denom) : null;
    snapshot.correct = counts.correct;
    snapshot.wrong = counts.wrong;
    snapshot.placed = counts.placed;
    snapshot.detections = counts.detections;
    snapshot.conflictCells = conflictCells;
    snapshot.readCells = readCells;
    snapshot.correctCells = correctCells;
    snapshot.wrongCells = wrongCells;
    snapshot.decodedCount = baseLive.decodedCount;
    snapshot.expectedCount = baseLive.expectedCount;
    snapshot.decodeCoverage = baseLive.decodeCoverage;
    snapshot.falsePositives = baseLive.falsePositives;
    snapshot.overlayErrPx = baseLive.overlayErrPx;
    snapshot.holdVerdict = lastHold ? lastHold.verdict : null;
    snapshot.axisRemapId = mapper.cfg.axisRemapId || 0;
    snapshot.autoZeroFiredAtSec = autoZeroFiredAtSec;
    snapshot.zeroEvents = zeroEvents;

    return snapshot;
  }

  function buildArrayMapperSummary() {
    const cells = mapper.getCells();
    const nCells = cells.length;
    let readCells = 0;
    let correctCells = 0;
    let wrongCells = 0;
    let conflictCells = 0;
    for (let i = 0; i < nCells; i++) {
      const c = cells[i];
      if (c.state === 'READ') {
        readCells++;
        if (c.payload === scene.cells[i].payload) correctCells++;
        else wrongCells++;
      } else if (c.state === 'CONFLICT') {
        conflictCells++;
      }
    }

    const minPitch = Math.min(scene.pitchXIn, scene.pitchYIn);
    const okThreshIn = ZERO_OK_FRAC * minPitch;
    let timeToZeroSec = null;
    {
      let lastBad = -1;
      let anyOk = false;
      for (let i = 0; i < aimFrameOk.length; i++) {
        if (aimFrameOk[i] === 1) {
          anyOk = true;
          if (aimFrameErr[i] > okThreshIn) lastBad = i;
        }
      }
      if (anyOk && lastBad < aimFrameOk.length - 1) {
        const firstGood = lastBad < 0 ? 0 : lastBad + 1;
        timeToZeroSec = round3(aimFrameTSec[firstGood]);
      }
    }

    const driftStats = summarizeDist(aimErrs, round2);
    const orientStats = summarizeDist(orientErrs, round2);
    const finalDrift = aimErrs.length ? round2(aimErrs[aimErrs.length - 1]) : null;
    const denom = counts.correct + counts.wrong;

    return {
      sensorSource,
      startCorner,
      startOrientation: startOrient.id,
      detections: counts.detections,
      placed: counts.placed,
      correct: counts.correct,
      wrong: counts.wrong,
      unplaced: counts.unplaced,
      attribution: denom > 0 ? round4(counts.correct / denom) : null,
      readCells,
      correctCells,
      wrongCells,
      conflictCells,
      falseConflicts: conflictCells,
      coverage: nCells > 0 ? round4(correctCells / nCells) : 0,
      driftIn: {
        mean: driftStats.mean,
        p95: driftStats.p95,
        max: driftStats.max,
        final: finalDrift,
      },
      orientErrDeg: {
        mean: orientStats.mean,
        p95: orientStats.p95,
        max: orientStats.max,
      },
      timeToZeroSec,
      zeroEvents,
      autoZeroFiredAtSec,
      remapFixes,
      axisRemapId: mapper.cfg.axisRemapId || 0,
      hold: lastHold ? lastHold.verdict : null,
      wrongLog,
    };
  }

  function finalize(finOpts = {}) {
    return baseScorer.finalize({
      ...finOpts,
      arrayMapperResult: buildArrayMapperSummary(),
    });
  }

  function setStartOrientation(spec) {
    startOrient = resolveStartOrientation(spec);
    initInnerState();
    return startOrient;
  }

  function reset(newOpts = {}) {
    if (newOpts.startOrientation !== undefined) {
      startOrient = resolveStartOrientation(newOpts.startOrientation);
    }
    if (newOpts.arrayFlags) {
      flags = { ...flags, ...newOpts.arrayFlags };
    }
    initInnerState();
  }

  return {
    stepFrame,
    getSnapshot: () => snapshot,
    finalize,
    setStartOrientation,
    reset,
  };
}
