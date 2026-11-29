/**
 * Unit tests for P5 optical flow continuity across same-size crop moves (`src/worker/scanner.worker.js`).
 */
import assert from 'node:assert/strict';
import {
  createPipelineResult,
  prepareWorkerFrameState,
  processFrameMulti,
} from '../src/worker/scanner.worker.js';
import { FLAG_FLOW_ON } from '../src/worker/flagbits.js';

let passed = 0;
function test(name, fn) {
  fn();
  console.log(`  PASS  ${name}`);
  passed++;
}

/**
 * Generates a rich, non-periodic 2D textured full-resolution frame (`fullW x fullH`)
 * shifted by `(camDx, camDy)` and extracts a `(cropW x cropH)` crop at `(cropX, cropY)`.
 */
function renderCroppedTexturedFrame(cropW, cropH, cropX, cropY, camDx = 0, camDy = 0) {
  const out = new Uint8Array(cropW * cropH);
  for (let y = 0; y < cropH; y++) {
    const wy = (cropY + y - camDy) * 0.25; // scale to ds-px frequency
    for (let x = 0; x < cropW; x++) {
      const wx = (cropX + x - camDx) * 0.25;
      const p1 = Math.sin(wx * 0.17 + Math.cos(wy * 0.11) * 1.6) * 42;
      const p2 = Math.cos(wy * 0.19 - Math.sin(wx * 0.13) * 1.4) * 38;
      const p3 = Math.sin((wx * 0.23 - wy * 0.21) + 0.5) * 28;
      const p4 = Math.cos(wx * 0.09 + wy * 0.27) * 18;
      let v = Math.round(128 + p1 + p2 + p3 + p4);
      if (v < 0) v = 0;
      if (v > 255) v = 255;
      out[y * cropW + x] = v;
    }
  }
  return out;
}

test('P5 preserves pipelineState and flowState across same-size crop moves and adjusts predicted seed', () => {
  const w = 1280;
  const h = 720;
  const result = createPipelineResult();

  let state = prepareWorkerFrameState(null, {
    width: w,
    height: h,
    cropX: 100,
    cropY: 80,
    flags: FLAG_FLOW_ON,
    predFlowDxDs: 2,
    predFlowDyDs: -1,
  });
  const initialStateRef = state;
  const initialFlowRef = state.flow;
  assert.equal(state.cropDeltaX, 0);
  assert.equal(state.cropDeltaY, 0);
  assert.equal(state.predFlowDxDs, 2);
  assert.equal(state.predFlowDyDs, -1);

  const f0 = renderCroppedTexturedFrame(w, h, 100, 80, 0, 0);
  processFrameMulti(f0, w, h, state, result, false);
  assert.equal(state.flow.hasPrev, 1);

  // Move crop by (+32, -16) full-px -> (+8, -4) ds-px at 4x downsample
  state = prepareWorkerFrameState(state, {
    width: w,
    height: h,
    cropX: 132,
    cropY: 64,
    flags: FLAG_FLOW_ON,
    predFlowDxDs: 3,
    predFlowDyDs: 1,
  });
  assert.strictEqual(state, initialStateRef, 'pipeline state must not rebuild on same-size crop move');
  assert.strictEqual(state.flow, initialFlowRef, 'flowState must be preserved on same-size crop move');
  assert.equal(state.flow.hasPrev, 1, 'flow history must remain intact');
  assert.equal(state.cropDeltaX, 32);
  assert.equal(state.cropDeltaY, -16);
  // Adjusted seed = rawPred - (dCrop >> 2)
  assert.equal(state.predFlowDxDs, 3 - (32 >> 2));
  assert.equal(state.predFlowDyDs, 1 - (-16 >> 2));
});

test('P5 does not mistake crop motion for camera motion on static and moving scenes', () => {
  const w = 1280;
  const h = 720;
  const result = createPipelineResult();

  // Frame 0 at crop (64, 48), camera static
  let state = prepareWorkerFrameState(null, {
    width: w,
    height: h,
    cropX: 64,
    cropY: 48,
    flags: FLAG_FLOW_ON,
    predFlowDxDs: 0,
    predFlowDyDs: 0,
  });
  const f0 = renderCroppedTexturedFrame(w, h, 64, 48, 0, 0);
  processFrameMulti(f0, w, h, state, result, false);

  // Frame 1: camera STILL (camDx=0, camDy=0), crop jumps by (+40, -24) full-px (+10, -6 ds-px — beyond ±6 R without compensation!)
  state = prepareWorkerFrameState(state, {
    width: w,
    height: h,
    cropX: 104,
    cropY: 24,
    flags: FLAG_FLOW_ON,
    predFlowDxDs: 0,
    predFlowDyDs: 0,
  });
  const f1 = renderCroppedTexturedFrame(w, h, 104, 24, 0, 0);
  processFrameMulti(f1, w, h, state, result, false);

  assert.ok(result.flowTiles >= 5, `expected >=5 tiles accepted across crop move, got ${result.flowTiles}`);
  assert.ok(result.flowConf > 0.25, `expected valid flow conf, got ${result.flowConf}`);
  assert.ok(
    Math.abs(result.flowDx) < 2.0,
    `static scene with crop shift reported bogus camera dx=${result.flowDx.toFixed(2)}`
  );
  assert.ok(
    Math.abs(result.flowDy) < 2.0,
    `static scene with crop shift reported bogus camera dy=${result.flowDy.toFixed(2)}`
  );

  // Frame 2: camera moves (+12, +8) full-px (+3, +2 ds-px) while crop moves (-28, +16) full-px
  state = prepareWorkerFrameState(state, {
    width: w,
    height: h,
    cropX: 76,
    cropY: 40,
    flags: FLAG_FLOW_ON,
    predFlowDxDs: 3,
    predFlowDyDs: 2,
  });
  const f2 = renderCroppedTexturedFrame(w, h, 76, 40, 12, 8);
  processFrameMulti(f2, w, h, state, result, false);

  assert.ok(result.flowTiles >= 5, `expected >=5 tiles accepted on moving+crop frame, got ${result.flowTiles}`);
  assert.ok(
    Math.abs(result.flowDx - 12) < 2.0,
    `expected camera dx ~ 12 full-px, got ${result.flowDx.toFixed(2)}`
  );
  assert.ok(
    Math.abs(result.flowDy - 8) < 2.0,
    `expected camera dy ~ 8 full-px, got ${result.flowDy.toFixed(2)}`
  );
});

test('P5 rebuilds pipeline state only when (width, height) actually changes', () => {
  let state = prepareWorkerFrameState(null, {
    width: 1280,
    height: 720,
    cropX: 40,
    cropY: 20,
    flags: FLAG_FLOW_ON,
  });
  state.flow.hasPrev = 1;
  const oldRef = state;

  // Different dimensions -> rebuilds state cleanly with reset flow history
  state = prepareWorkerFrameState(state, {
    width: 960,
    height: 540,
    cropX: 80,
    cropY: 60,
    flags: FLAG_FLOW_ON,
    predFlowDxDs: 2,
    predFlowDyDs: -2,
  });
  assert.notStrictEqual(state, oldRef, 'expected new pipeline state when width/height changed');
  assert.equal(state.flow.hasPrev, 0, 'new state must start with clean flow history');
  assert.equal(state.cropDeltaX, 0, 'first frame after resize must not compute cross-size crop delta');
  assert.equal(state.cropDeltaY, 0);
  assert.equal(state.predFlowDxDs, 2);
  assert.equal(state.predFlowDyDs, -2);
});

test('P5 leaves predicted flow seed untouched when FLAG_FLOW_ON is off', () => {
  let state = prepareWorkerFrameState(null, {
    width: 1280,
    height: 720,
    cropX: 0,
    cropY: 0,
    flags: 0,
    predFlowDxDs: 1,
    predFlowDyDs: 1,
  });
  state = prepareWorkerFrameState(state, {
    width: 1280,
    height: 720,
    cropX: 32,
    cropY: 16,
    flags: 0,
    predFlowDxDs: 5,
    predFlowDyDs: -3,
  });
  assert.equal(state.predFlowDxDs, 5);
  assert.equal(state.predFlowDyDs, -3);
});

console.log(`All ${passed} P5 flow-crop continuity tests passed.`);
