/**
 * Unit tests for P2 optical flow border-hit & clamped-seed rejection (`src/worker/flow.js`).
 */
import assert from 'node:assert/strict';
import {
  SEARCH_RADIUS,
  TENSOR_MAX_TILES,
  TENSOR_MIN_SPACING,
  createFlowState,
  computeOpticalFlow,
  selectTensorFlowTiles,
  resetFlowState,
} from '../src/worker/flow.js';
import {
  createPipelineState,
  createPipelineResult,
  processFrameMulti,
} from '../src/worker/scanner.worker.js';
import { FLAG_FLOW_ON, FLAG_FLOW_TENSOR_TILES } from '../src/worker/flagbits.js';
import { createScene } from '../src/sim/scene.js';
import { renderFrame } from '../src/sim/cpu-render.js';

let passed = 0;
function test(name, fn) {
  fn();
  console.log(`  PASS  ${name}`);
  passed++;
}

/**
 * Generates a rich, non-periodic 2D textured frame shifted by `(shiftX, shiftY)`.
 * Combines incommensurate sinusoids + smooth deterministic multi-scale blobs so
 * shifts beyond SEARCH_RADIUS do not alias onto an interior false minimum.
 */
function makeTexturedFrame(w, h, shiftX = 0, shiftY = 0) {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const sy = y - shiftY;
    for (let x = 0; x < w; x++) {
      const sx = x - shiftX;
      const p1 = Math.sin(sx * 0.13 + Math.cos(sy * 0.09) * 1.7) * 42;
      const p2 = Math.cos(sy * 0.17 - Math.sin(sx * 0.11) * 1.5) * 40;
      const p3 = Math.sin((sx * 0.23 - sy * 0.19) + 0.4) * 28;
      const p4 = Math.cos((sx * 0.07 + sy * 0.29)) * 18;
      let v = Math.round(128 + p1 + p2 + p3 + p4);
      if (v < 0) v = 0;
      if (v > 255) v = 255;
      out[y * w + x] = v;
    }
  }
  return out;
}

test('P2 rejects unseeded shift of R + 2 ds-px and never returns ±R as valid', () => {
  const dsW = 320;
  const dsH = 180;
  const state = createFlowState(dsW, dsH);
  const f0 = makeTexturedFrame(dsW, dsH, 0, 0);

  const outOfRange = [
    [SEARCH_RADIUS + 2, 0],
    [-(SEARCH_RADIUS + 2), 0],
    [0, SEARCH_RADIUS + 2],
    [0, -(SEARCH_RADIUS + 2)],
    [SEARCH_RADIUS + 2, -(SEARCH_RADIUS + 2)],
  ];

  for (const [dx, dy] of outOfRange) {
    resetFlowState(state);
    const f1 = makeTexturedFrame(dsW, dsH, dx, dy);
    assert.equal(computeOpticalFlow(f0, dsW, dsH, 2, 0, 0, state), 0);
    const valid = computeOpticalFlow(f1, dsW, dsH, 2, 0, 0, state);

    if (valid === 1) {
      const estDxDs = state.dxFullPx / 4;
      const estDyDs = state.dyFullPx / 4;
      assert.ok(
        Math.abs(estDxDs) < SEARCH_RADIUS && Math.abs(estDyDs) < SEARCH_RADIUS,
        `returned border shift (${estDxDs}, ${estDyDs}) as valid for true shift (${dx}, ${dy})`
      );
    }
    assert.equal(
      valid,
      0,
      `expected valid=0 for out-of-range shift (${dx}, ${dy}), got valid=${valid} est=(${state.dxFullPx / 4}, ${state.dyFullPx / 4})`
    );
    assert.equal(state.conf, 0);
    assert.equal(state.tilesAccepted, 0);
    assert.ok(state.borderRejected > 0, `expected borderRejected > 0 for (${dx}, ${dy})`);
  }
});

test('P2 rejects seeded shift of seed + (R + 2) ds-px', () => {
  const dsW = 320;
  const dsH = 180;
  const state = createFlowState(dsW, dsH);
  const seedDx = 20;
  const seedDy = -10;
  const f0 = makeTexturedFrame(dsW, dsH, 0, 0);
  const f1 = makeTexturedFrame(dsW, dsH, seedDx + SEARCH_RADIUS + 2, seedDy);

  assert.equal(computeOpticalFlow(f0, dsW, dsH, 2, 0, 0, state), 0);
  const valid = computeOpticalFlow(f1, dsW, dsH, 2, seedDx, seedDy, state);
  assert.equal(valid, 0);
  assert.equal(state.conf, 0);
  assert.equal(state.tilesAccepted, 0);
  assert.ok(state.borderRejected > 0);
});

test('P2 accurately recovers unseeded and seeded shifts of R - 1 ds-px', () => {
  const dsW = 480;
  const dsH = 270;
  const state = createFlowState(dsW, dsH);
  const f0 = makeTexturedFrame(dsW, dsH, 0, 0);

  const inRange = [
    { dx: SEARCH_RADIUS - 1, dy: 0, sx: 0, sy: 0 },
    { dx: -(SEARCH_RADIUS - 1), dy: 0, sx: 0, sy: 0 },
    { dx: 0, dy: SEARCH_RADIUS - 1, sx: 0, sy: 0 },
    { dx: 0, dy: -(SEARCH_RADIUS - 1), sx: 0, sy: 0 },
    { dx: SEARCH_RADIUS - 1, dy: -(SEARCH_RADIUS - 1), sx: 0, sy: 0 },
    { dx: 24 + (SEARCH_RADIUS - 1), dy: -12, sx: 24, sy: -12 },
  ];

  for (const c of inRange) {
    resetFlowState(state);
    const f1 = makeTexturedFrame(dsW, dsH, c.dx, c.dy);
    assert.equal(computeOpticalFlow(f0, dsW, dsH, 2, 0, 0, state), 0);
    const valid = computeOpticalFlow(f1, dsW, dsH, 2, c.sx, c.sy, state);
    assert.equal(valid, 1, `expected valid=1 for in-range shift (${c.dx}, ${c.dy}) with seed (${c.sx}, ${c.sy})`);
    const estDxDs = state.dxFullPx / 4;
    const estDyDs = state.dyFullPx / 4;
    assert.ok(
      Math.abs(estDxDs - c.dx) < 0.5,
      `dx err too high: got ${estDxDs.toFixed(2)}, expected ${c.dx}`
    );
    assert.ok(
      Math.abs(estDyDs - c.dy) < 0.5,
      `dy err too high: got ${estDyDs.toFixed(2)}, expected ${c.dy}`
    );
    assert.ok(state.conf > 0.25, `low conf ${state.conf}`);
    assert.ok(state.tilesAccepted >= 5, `too few tiles ${state.tilesAccepted}`);
    assert.equal(state.seedClamped, 0);
  }
});

test('P2 rejects clamped or >35% frame-width/height predicted seeds with valid=0 and conf=0', () => {
  const dsW = 320;
  const dsH = 180;
  const state = createFlowState(dsW, dsH);
  const f0 = makeTexturedFrame(dsW, dsH, 0, 0);
  const f1 = makeTexturedFrame(dsW, dsH, 2, 0);

  const limX = Math.floor((dsW * 7) / 20); // 112 (35% of 320)
  const limY = Math.floor((dsH * 7) / 20); // 63 (35% of 180)

  const badSeeds = [
    [limX + 1, 0],         // just over 35% of frame width
    [-(limX + 1), 0],      // negative >35% of frame width
    [0, limY + 1],         // just over 35% of frame height
    [0, -(limY + 1)],      // negative >35% of frame height
    [dsW, 0],              // out-of-bounds frame width
    [-dsW, 0],             // negative out-of-bounds
    [0, dsH],              // out-of-bounds frame height
    [1e9, 0],              // huge overflow seed
    [Infinity, 0],         // non-finite
    [0, -Infinity],        // non-finite
    [NaN, 0],              // NaN
  ];

  for (const [predDx, predDy] of badSeeds) {
    resetFlowState(state);
    assert.equal(computeOpticalFlow(f0, dsW, dsH, 2, 0, 0, state), 0);
    const valid = computeOpticalFlow(f1, dsW, dsH, 2, predDx, predDy, state);
    assert.equal(valid, 0, `expected valid=0 for clamped seed (${predDx}, ${predDy})`);
    assert.equal(state.conf, 0);
    assert.equal(state.tilesAccepted, 0);
    assert.equal(state.dxFullPx, 0);
    assert.equal(state.dyFullPx, 0);
    assert.equal(state.seedClamped, 1);
  }

  // After a clamped-seed frame, prevLuma was refreshed and the next valid frame recovers normally
  const f2 = makeTexturedFrame(dsW, dsH, 5, -2); // shift of (+3, -2) from f1
  const okAfter = computeOpticalFlow(f2, dsW, dsH, 2, 0, 0, state);
  assert.equal(okAfter, 1);
  assert.equal(state.seedClamped, 0);
  assert.ok(Math.abs(state.dxFullPx / 4 - 3) < 0.5);
  assert.ok(Math.abs(state.dyFullPx / 4 - (-2)) < 0.5);
});

test('P2 zero heap allocations in hot loop across interior, border-hit, and clamped-seed frames', () => {
  const dsW = 320;
  const dsH = 180;
  const state = createFlowState(dsW, dsH);
  const fBase = makeTexturedFrame(dsW, dsH, 0, 0);
  const fIn = makeTexturedFrame(dsW, dsH, SEARCH_RADIUS - 1, -2);
  const fOut = makeTexturedFrame(dsW, dsH, SEARCH_RADIUS + 2, 0);

  // Warm up V8 JIT on all three code paths
  computeOpticalFlow(fBase, dsW, dsH, 2, 0, 0, state, false);
  for (let i = 0; i < 60; i++) {
    computeOpticalFlow(fIn, dsW, dsH, 2, 0, 0, state, false);
    computeOpticalFlow(fBase, dsW, dsH, 2, 0, 0, state, false);
    computeOpticalFlow(fOut, dsW, dsH, 2, 0, 0, state, false);
    computeOpticalFlow(fBase, dsW, dsH, 2, 150, 0, state, false);
  }

  const hasGc = typeof global.gc === 'function';
  let heapBefore = 0;
  if (hasGc) {
    global.gc();
    global.gc();
    heapBefore = process.memoryUsage().heapUsed;
  }

  for (let i = 0; i < 200; i++) {
    computeOpticalFlow(fIn, dsW, dsH, 2, 0, 0, state, false);
    computeOpticalFlow(fBase, dsW, dsH, 2, 0, 0, state, false);
    computeOpticalFlow(fOut, dsW, dsH, 2, 0, 0, state, false);
    computeOpticalFlow(fBase, dsW, dsH, 2, 150, 0, state, false);
  }

  if (hasGc) {
    global.gc();
    global.gc();
    const heapAfter = process.memoryUsage().heapUsed;
    const delta = heapAfter - heapBefore;
    assert.ok(
      delta <= 4096,
      `expected zero hot-loop allocations (heap delta <= 4096 B), got ${delta} B`
    );
  } else {
    console.log('    [note] --expose-gc not enabled; skipping strict heap delta check');
  }
});

test('P4 tensor-placed 24px flow tiles on CPU-rendered 4x4 sim wall: >=3 tiles accepted, still within 1 ds-px, spacing >= 24 ds-px', () => {
  const width = 1280;
  const height = 720;
  const scene = createScene({ fcMode: true });
  const pose = {
    x: 0,
    y: 0,
    z: 62,
    yawDeg: 0,
    pitchDeg: 0,
    rollDeg: 0,
  };
  const frame0 = renderFrame(scene, pose, { width, height, hfovDeg: 66, seed: 101 });
  const frame1 = renderFrame(scene, pose, { width, height, hfovDeg: 66, seed: 102 });

  const pipeState = createPipelineState(width, height);
  const pipeRes = createPipelineResult();
  pipeState.flags = FLAG_FLOW_ON | FLAG_FLOW_TENSOR_TILES;

  // Frame 0: initializes prevLuma and selects next-frame tensor tiles from Stage 1 structure tensors
  processFrameMulti(frame0, width, height, pipeState, pipeRes, false);
  const picked = pipeState.flow.nextTileCount;
  assert.ok(picked >= 3 && picked <= TENSOR_MAX_TILES, `expected 3..${TENSOR_MAX_TILES} tensor picks, got ${picked}`);

  // Verify greedy non-max spacing >= 24 ds-px
  for (let i = 0; i < picked; i++) {
    for (let j = i + 1; j < picked; j++) {
      const dx = pipeState.flow.nextTileX[i] - pipeState.flow.nextTileX[j];
      const dy = pipeState.flow.nextTileY[i] - pipeState.flow.nextTileY[j];
      const dist = Math.hypot(dx, dy);
      assert.ok(
        dist >= TENSOR_MIN_SPACING,
        `tiles ${i} and ${j} too close: ${dist.toFixed(1)} < ${TENSOR_MIN_SPACING}`
      );
    }
  }

  // Frame 1 (still): matches using tensor-placed 24px tiles
  processFrameMulti(frame1, width, height, pipeState, pipeRes, false);
  assert.equal(pipeState.flow.usedTensorTiles, 1, 'expected frame 1 to use tensor-placed tiles');
  assert.ok(
    pipeState.flow.tilesAccepted >= 3,
    `expected >=3 tensor tiles accepted on sim wall, got ${pipeState.flow.tilesAccepted}`
  );
  const scale = 1 << pipeState.roi.dsShift;
  const estDxDs = pipeState.flow.dxFullPx / scale;
  const estDyDs = pipeState.flow.dyFullPx / scale;
  assert.ok(Math.abs(estDxDs) <= 1.0, `still frame dx ${estDxDs.toFixed(3)} ds-px > 1.0`);
  assert.ok(Math.abs(estDyDs) <= 1.0, `still frame dy ${estDyDs.toFixed(3)} ds-px > 1.0`);

  // Verify fallback to 3x3 grid when fewer than 3 valid picks exist
  pipeState.flow.nextTileCount = 2;
  const okFallback = computeOpticalFlow(
    pipeState.roi.downsampled,
    pipeState.roi.dsW,
    pipeState.roi.dsH,
    pipeState.roi.dsShift,
    0,
    0,
    pipeState.flow,
    false,
    true
  );
  assert.equal(pipeState.flow.usedTensorTiles, 0, 'expected fallback to 3x3 grid when nextTileCount < 3');
  assert.equal(okFallback, 1);
});

test('P4 zero heap allocations in hot loop for tensor-tile selection + matching', () => {
  const width = 1280;
  const height = 720;
  const scene = createScene({ fcMode: true });
  const pose = { x: 0, y: 0, z: 62, yawDeg: 0, pitchDeg: 0, rollDeg: 0 };
  const frame0 = renderFrame(scene, pose, { width, height, hfovDeg: 66, seed: 201 });
  const frame1 = renderFrame(scene, pose, { width, height, hfovDeg: 66, seed: 202 });

  const pipeState = createPipelineState(width, height);
  const pipeRes = createPipelineResult();
  pipeState.flags = FLAG_FLOW_ON | FLAG_FLOW_TENSOR_TILES;

  // Populate roi tensors once and get two downsampled frames
  processFrameMulti(frame0, width, height, pipeState, pipeRes, false);
  const ds0 = new Uint8Array(pipeState.roi.downsampled);
  processFrameMulti(frame1, width, height, pipeState, pipeRes, false);
  const ds1 = new Uint8Array(pipeState.roi.downsampled);
  const dsW = pipeState.roi.dsW;
  const dsH = pipeState.roi.dsH;
  const dsShift = pipeState.roi.dsShift;

  // Warm up V8 JIT
  for (let i = 0; i < 40; i++) {
    computeOpticalFlow((i & 1) ? ds0 : ds1, dsW, dsH, dsShift, 0, 0, pipeState.flow, false, true);
    selectTensorFlowTiles(pipeState.roi, pipeState.flow);
  }

  const hasGc = typeof global.gc === 'function';
  let heapBefore = 0;
  if (hasGc) {
    global.gc();
    global.gc();
    heapBefore = process.memoryUsage().heapUsed;
  }

  for (let i = 0; i < 200; i++) {
    computeOpticalFlow((i & 1) ? ds0 : ds1, dsW, dsH, dsShift, 0, 0, pipeState.flow, false, true);
    selectTensorFlowTiles(pipeState.roi, pipeState.flow);
  }

  if (hasGc) {
    global.gc();
    global.gc();
    const heapAfter = process.memoryUsage().heapUsed;
    const delta = heapAfter - heapBefore;
    assert.ok(
      delta <= 4096,
      `expected zero hot-loop allocations for P4 tensor flow (heap delta <= 4096 B), got ${delta} B`
    );
  } else {
    console.log('    [note] --expose-gc not enabled; skipping strict heap delta check');
  }
});

console.log(`All ${passed} P2/P4 flow border/seed/tensor-tile tests passed.`);
