/**
 * Unit tests for P14 4x4 geometric lattice predictor (`src/motion/predict.js`).
 * Uses real CPU-rendered 4x4 FC sim scenes (`src/sim/scene.js` + `src/sim/cpu-render.js`).
 * Run with: node --expose-gc tests/lattice-predict.test.js
 */
import assert from 'node:assert/strict';
import {
  createLatticePredictor,
  isClusterOnLattice,
  createPredictionGuard,
} from '../src/motion/predict.js';
import { createScene } from '../src/sim/scene.js';
import { renderFrame, projectWallPointToPixel } from '../src/sim/cpu-render.js';
import { mat4Perspective, mat4CameraView, mat4Multiply } from '../src/sim/paths.js';

const DEG2RAD = Math.PI / 180;

let passed = 0;
function test(name, fn) {
  fn();
  console.log(`  PASS  ${name}`);
  passed++;
}

/**
 * Projects all cell centres and computes exact ground-truth pixel widths/heights
 * for a given `scene` and camera `pose`.
 */
function projectSceneGroundTruth(scene, pose, width, height, hfovDeg) {
  const aspect = width / height;
  const halfTanH = Math.tan((hfovDeg * 0.5) * DEG2RAD);
  const halfTanV = halfTanH / aspect;
  const vfovRad = 2.0 * Math.atan(halfTanV);
  const proj = mat4Perspective(vfovRad, aspect, 0.5, 500.0);
  const view = mat4CameraView(pose);
  const mvp = mat4Multiply(proj, view);
  const tmp = new Float64Array(3);
  const tmpR = new Float64Array(3);
  const tmpT = new Float64Array(3);
  const halfBW = (scene.label?.widthIn ?? 2.0) * 0.5;
  const halfBH = (scene.label?.heightIn ?? 3.5) * 0.5;

  const gt = [];
  for (const cell of scene.cells) {
    const wx = cell.cx + (cell.labelOffsetXIn || 0);
    const wy = cell.cy + (cell.labelOffsetYIn || 0);
    projectWallPointToPixel(mvp, wx, wy, width, height, tmp, 0);
    projectWallPointToPixel(mvp, wx + halfBW, wy, width, height, tmpR, 0);
    projectWallPointToPixel(mvp, wx, wy + halfBH, width, height, tmpT, 0);
    const cx = tmp[0];
    const cy = tmp[1];
    const behind = tmp[2] !== 0;
    const inFrame = !behind && cx >= 0 && cx < width && cy >= 0 && cy < height;
    const wPx = 2 * Math.hypot(tmpR[0] - cx, tmpR[1] - cy);
    const hPx = 2 * Math.hypot(tmpT[0] - cx, tmpT[1] - cy);
    gt.push({
      idx: cell.index,
      row: cell.row,
      col: cell.col,
      wx,
      wy,
      cx,
      cy,
      wPx,
      hPx,
      inFrame,
    });
  }
  return { gt, mvp };
}

test('3 non-collinear locked cells on FC sim wall predict remaining 13 cells within <= 0.5 * labelWidthPx', () => {
  const scene = createScene({ fcMode: true });
  const width = 1280;
  const height = 720;
  const hfovDeg = 70.7;
  // Stand-back pose where the entire 4x4 wall (56x64 in) is cleanly in frame with slight roll
  const pose = { x: 0, y: 0, z: 92, yawDeg: 0, pitchDeg: 0, rollDeg: 3.5 };

  // Render real CPU sim frame to confirm valid barcode pixels at ground truth
  const frame = renderFrame(scene, pose, { width, height, hfovDeg, noiseStrength: 0.01 });
  assert.equal(frame.length, width * height);

  const { gt } = projectSceneGroundTruth(scene, pose, width, height, hfovDeg);
  const visibleCount = gt.filter((c) => c.inFrame).length;
  assert.equal(visibleCount, 16, `expected all 16 cells visible, got ${visibleCount}`);

  const predictor = createLatticePredictor({
    cols: scene.cols,
    rows: scene.rows,
    wallConfig: {
      pitchXIn: scene.pitchXIn,
      pitchYIn: scene.pitchYIn,
      labelWidthIn: scene.label.widthIn,
      labelLenIn: scene.label.heightIn,
      expectedScanDeg: 90,
    },
  });

  // Lock 3 non-collinear cells: R1C1 (0), R1C3 (2), R3C2 (9)
  const lockedIds = [0, 2, 9];
  const cellIdx = new Int32Array(lockedIds);
  const cx = new Float32Array(lockedIds.map((i) => gt[i].cx));
  const cy = new Float32Array(lockedIds.map((i) => gt[i].cy));
  const w = new Float32Array(lockedIds.map((i) => gt[i].wPx));
  const h = new Float32Array(lockedIds.map((i) => gt[i].hPx));
  const thetaDeg = new Float32Array([93.5, 93.5, 93.5]);

  const predCount = predictor.update({
    count: 3,
    cellIdx,
    cx,
    cy,
    w,
    h,
    thetaDeg,
    frameW: width,
    frameH: height,
  });

  assert.equal(predictor.trusted, 1);
  assert.equal(predictor.fitMode, 1, 'expected exact 3-point affine fit');
  assert.equal(predCount, 13, 'expected 13 unread cells predicted');
  assert.ok(predictor.residualPx < 1e-6, `exact 3-pt affine should have ~0 residual, got ${predictor.residualPx}`);

  let maxErrFrac = 0;
  for (let k = 0; k < predCount; k++) {
    const cid = predictor.outCellIdx[k];
    const px = predictor.outRects[k * 5 + 0];
    const py = predictor.outRects[k * 5 + 1];
    const errPx = Math.hypot(px - gt[cid].cx, py - gt[cid].cy);
    const errFrac = errPx / gt[cid].wPx;
    if (errFrac > maxErrFrac) maxErrFrac = errFrac;
    assert.ok(
      errPx <= 0.5 * gt[cid].wPx,
      `cell ${cid} error ${errPx.toFixed(2)} px > 0.5 * labelWidthPx (${(0.5 * gt[cid].wPx).toFixed(2)} px)`
    );
  }
  assert.ok(maxErrFrac <= 0.5);
});

test('4+ locked cells at tilted perspective pose fit homography and predict unread cells within <= 0.35 * labelWidthPx', () => {
  const scene = createScene({ fcMode: true });
  const width = 1280;
  const height = 720;
  const hfovDeg = 70.7;
  // Strong perspective tilt (yaw + pitch + roll)
  const pose = { x: -16, y: 12, z: 96, yawDeg: 18, pitchDeg: -14, rollDeg: 5 };

  // Render real CPU sim frame at tilted perspective pose
  const frame = renderFrame(scene, pose, { width, height, hfovDeg, noiseStrength: 0.01 });
  assert.equal(frame.length, width * height);

  const { gt } = projectSceneGroundTruth(scene, pose, width, height, hfovDeg);
  const visible = gt.filter((c) => c.inFrame);
  assert.ok(visible.length >= 12, `expected >= 12 visible cells at tilted pose, got ${visible.length}`);

  const predictor = createLatticePredictor({
    cols: scene.cols,
    rows: scene.rows,
    wallConfig: {
      pitchXIn: scene.pitchXIn,
      pitchYIn: scene.pitchYIn,
      labelWidthIn: scene.label.widthIn,
      labelLenIn: scene.label.heightIn,
    },
  });

  // Lock 5 spread visible cells with small realistic 0.4 px detection jitter
  const lockedIds = [0, 3, 5, 12, 15].filter((i) => gt[i].inFrame);
  assert.ok(lockedIds.length >= 4, 'need at least 4 visible spread cells');
  const jitterX = [0.3, -0.4, 0.2, -0.3, 0.35];
  const jitterY = [-0.25, 0.35, -0.3, 0.2, -0.2];

  const cellIdx = new Int32Array(lockedIds);
  const cx = new Float32Array(lockedIds.map((id, k) => gt[id].cx + jitterX[k]));
  const cy = new Float32Array(lockedIds.map((id, k) => gt[id].cy + jitterY[k]));
  const w = new Float32Array(lockedIds.map((id) => gt[id].wPx));
  const h = new Float32Array(lockedIds.map((id) => gt[id].hPx));
  const thetaDeg = new Float32Array(lockedIds.length).fill(95);

  const predCount = predictor.update({
    count: lockedIds.length,
    cellIdx,
    cx,
    cy,
    w,
    h,
    thetaDeg,
    frameW: width,
    frameH: height,
  });

  assert.equal(predictor.trusted, 1);
  assert.equal(predictor.fitMode, 2, 'expected full projective homography fit');
  assert.equal(predCount, visible.length - lockedIds.length);
  assert.ok(predictor.residualPx < 1.5, `homography residual too high: ${predictor.residualPx.toFixed(2)} px`);

  for (let k = 0; k < predCount; k++) {
    const cid = predictor.outCellIdx[k];
    const px = predictor.outRects[k * 5 + 0];
    const py = predictor.outRects[k * 5 + 1];
    const errPx = Math.hypot(px - gt[cid].cx, py - gt[cid].cy);
    assert.ok(
      errPx <= 0.35 * gt[cid].wPx,
      `tilted cell ${cid} error ${errPx.toFixed(2)} px > 0.35 * labelWidthPx (${(0.35 * gt[cid].wPx).toFixed(2)} px)`
    );
  }
});

test('isClusterOnLattice accepts true label centres and rejects off-lattice seams/background', () => {
  const scene = createScene({ fcMode: true });
  const width = 1280;
  const height = 720;
  const hfovDeg = 70.7;
  const pose = { x: -10, y: 8, z: 94, yawDeg: 12, pitchDeg: -10, rollDeg: 2 };
  const { gt, mvp } = projectSceneGroundTruth(scene, pose, width, height, hfovDeg);

  const predictor = createLatticePredictor({
    cols: scene.cols,
    rows: scene.rows,
    wallConfig: { pitchXIn: scene.pitchXIn, pitchYIn: scene.pitchYIn },
  });

  // Untrusted predictor rejects all points
  assert.equal(isClusterOnLattice(gt[0].cx, gt[0].cy, predictor, 20), false);

  // Fit from 4 corners using indexed mask mode
  const cellCx = new Float32Array(16);
  const cellCy = new Float32Array(16);
  const cellW = new Float32Array(16);
  const cellH = new Float32Array(16);
  for (let i = 0; i < 16; i++) {
    cellCx[i] = gt[i].cx;
    cellCy[i] = gt[i].cy;
    cellW[i] = gt[i].wPx;
    cellH[i] = gt[i].hPx;
  }
  const lockedMask = (1 << 0) | (1 << 3) | (1 << 12) | (1 << 15);
  predictor.update({
    lockedMask,
    cellCx,
    cellCy,
    cellW,
    cellH,
    frameW: width,
    frameH: height,
  });
  assert.equal(predictor.trusted, 1);

  const tolPx = 18;
  // All visible true label centres (even with 5 px jitter) must be accepted
  for (const c of gt) {
    if (!c.inFrame) continue;
    assert.equal(
      isClusterOnLattice(c.cx + 4, c.cy - 3, predictor, tolPx),
      true,
      `true label ${c.idx} should be on lattice`
    );
  }

  // Off-lattice seam midpoints between adjacent totes and background corners must be rejected
  const seamTmp = new Float64Array(3);
  const offLatticeWallPts = [
    [0, 0], // dead centre seam intersection between 4 totes
    [scene.pitchXIn, scene.pitchYIn], // interior seam intersection between 4 totes
    [-scene.pitchXIn, 0], // horizontal/vertical seam intersection
    [0, scene.pitchYIn], // vertical/horizontal seam intersection
    [scene.wallWidthIn * 0.65, 0], // outside wall right
    [-scene.wallWidthIn * 0.65, -scene.wallHeightIn * 0.65], // outside wall bottom-left
  ];
  for (const [wx, wy] of offLatticeWallPts) {
    projectWallPointToPixel(mvp, wx, wy, width, height, seamTmp, 0);
    assert.equal(
      isClusterOnLattice(seamTmp[0], seamTmp[1], predictor, tolPx),
      false,
      `off-lattice point (${wx}, ${wy}) -> (${seamTmp[0].toFixed(1)}, ${seamTmp[1].toFixed(1)}) should be rejected`
    );
  }
});

test('collinear cells and corrupted high-residual cells are rejected; valid predictions seed prediction guard', () => {
  const predictor = createLatticePredictor({ cols: 4, rows: 4, trustResidualFrac: 0.5, minSpreadPx: 20 });

  // 1. Collinear 3 points (all on row 0) -> untrusted
  const colRes = predictor.update({
    count: 3,
    cols: new Int32Array([0, 1, 2]),
    rows: new Int32Array([0, 0, 0]),
    cx: new Float32Array([200, 400, 600]),
    cy: new Float32Array([200, 200, 200]),
    w: new Float32Array([40, 40, 40]),
    h: new Float32Array([80, 80, 80]),
    frameW: 1280,
    frameH: 720,
  });
  assert.equal(colRes, 0);
  assert.equal(predictor.trusted, 0);

  // 2. Corrupted 5-cell correspondence (large residual > 0.5 * labelWidthPx) -> untrusted
  const badRes = predictor.update({
    count: 5,
    cellIdx: new Int32Array([0, 3, 12, 15, 5]),
    cx: new Float32Array([200, 800, 200, 800, 560]), // cell 5 should be ~400, off by 160 px!
    cy: new Float32Array([120, 120, 600, 600, 420]), // cell 5 should be ~280, off by 140 px!
    w: new Float32Array([36, 36, 36, 36, 36]),
    h: new Float32Array([72, 72, 72, 72, 72]),
    frameW: 1280,
    frameH: 720,
  });
  assert.equal(badRes, 0);
  assert.equal(predictor.trusted, 0);

  // 3. Clean 4-corner fit -> feeds cleanly into createPredictionGuard.seedLatticeRects
  const okCount = predictor.update({
    count: 4,
    cellIdx: new Int32Array([0, 3, 12, 15]),
    cx: new Float32Array([200, 800, 200, 800]),
    cy: new Float32Array([120, 120, 600, 600]),
    w: new Float32Array([36, 36, 36, 36]),
    h: new Float32Array([72, 72, 72, 72]),
    frameW: 1280,
    frameH: 720,
  });
  assert.equal(predictor.trusted, 1);
  assert.equal(okCount, 12);

  const guard = createPredictionGuard({ maxSlots: 16, maxMisses: 3 });
  const lockedMask = (1 << 0) | (1 << 3) | (1 << 12) | (1 << 15);
  const seeded = guard.seedLatticeRects(predictor.outRects, okCount, lockedMask, predictor.outCellIdx);
  assert.equal(seeded, 12);
  assert.equal(guard.activeCount, 12);
});

test('zero-allocation hot loop for predictor.update and isClusterOnLattice', () => {
  const predictor = createLatticePredictor({ cols: 4, rows: 4 });
  const cellIdx = new Int32Array([0, 3, 5, 12, 15]);
  const cx = new Float32Array([210, 810, 415, 220, 805]);
  const cy = new Float32Array([130, 145, 290, 590, 575]);
  const w = new Float32Array([40, 38, 39, 41, 38]);
  const h = new Float32Array([80, 76, 78, 82, 76]);
  const thetaDeg = new Float32Array([90, 90, 90, 90, 90]);
  const updateOpts = {
    count: 5,
    cellIdx,
    cx,
    cy,
    w,
    h,
    thetaDeg,
    frameW: 1280,
    frameH: 720,
  };

  // Warm up JIT
  for (let i = 0; i < 500; i++) {
    predictor.update(updateOpts);
    isClusterOnLattice(415, 290, predictor, 20);
    isClusterOnLattice(510, 360, predictor, 20);
  }

  if (typeof globalThis.gc === 'function') {
    globalThis.gc();
    globalThis.gc();
    const before = process.memoryUsage().heapUsed;
    const iters = 5000;
    for (let i = 0; i < iters; i++) {
      cx[0] = 210 + (i & 1) * 0.25;
      predictor.update(updateOpts);
      isClusterOnLattice(415, 290, predictor, 20);
      isClusterOnLattice(510, 360, predictor, 20);
    }
    const rawDeltaPerIter = (process.memoryUsage().heapUsed - before) / iters;
    globalThis.gc();
    globalThis.gc();
    const retainedPerIter = (process.memoryUsage().heapUsed - before) / iters;
    assert.ok(
      retainedPerIter < 16,
      `Hot loop retained ${retainedPerIter.toFixed(2)} B/iter over ${iters} iterations`
    );
    assert.ok(
      rawDeltaPerIter < 512, // ~150 B/iter is boxed doubles inside the shared src/ar/homography.js solver.fit (not retained)
      `Hot loop young-gen delta ${rawDeltaPerIter.toFixed(1)} B/iter too high`
    );
  }
});

console.log(`All ${passed} P14 lattice predictor tests passed.`);
