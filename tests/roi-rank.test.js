/**
 * Unit tests for P9 RoI ranking by contrast × sharpness with per-frame time budget (`FLAG_ROI_RANK`, bit 24).
 */
import assert from 'node:assert/strict';
import {
  createPipelineState,
  createPipelineResult,
  processFrame,
  processFrameMulti,
  extractPayloadString,
  extractMultiDetections,
} from '../src/worker/scanner.worker.js';
import { FLAG_ROI_RANK } from '../src/worker/flagbits.js';
import { rankRoiClusters } from '../src/worker/roi.js';
import { encodeCode128B } from '../src/sim/label.js';
import { buildSyntheticTestMatrix } from './harness.js';

let passed = 0;
function test(name, fn) {
  fn();
  console.log(`  PASS  ${name}`);
  passed++;
}

/**
 * Stamps a horizontal Code 128B barcode into `luma` at `(x0, y0)` with configurable
 * contrast (`barLuma`, `spaceLuma`) and optional 1D box blur radius (`blurRadius`).
 */
function stampBarcode(luma, width, height, payload, x0, y0, modPx, barH, barLuma, spaceLuma, blurRadius = 0) {
  const enc = encodeCode128B(payload, 10);
  const spanPx = enc.modules.length * modPx;
  const row = new Float32Array(spanPx);
  for (let m = 0; m < enc.modules.length; m++) {
    const val = enc.modules[m] ? barLuma : spaceLuma;
    for (let k = 0; k < modPx; k++) {
      row[m * modPx + k] = val;
    }
  }
  const finalRow = new Uint8Array(spanPx);
  if (blurRadius > 0) {
    for (let x = 0; x < spanPx; x++) {
      let sum = 0;
      let cnt = 0;
      for (let d = -blurRadius; d <= blurRadius; d++) {
        const xx = x + d;
        if (xx >= 0 && xx < spanPx) {
          sum += row[xx];
          cnt++;
        }
      }
      finalRow[x] = Math.round(sum / cnt);
    }
  } else {
    for (let x = 0; x < spanPx; x++) finalRow[x] = Math.round(row[x]);
  }

  for (let y = y0; y < Math.min(height, y0 + barH); y++) {
    const rowOff = y * width;
    for (let x = 0; x < spanPx && x0 + x < width; x++) {
      luma[rowOff + x0 + x] = finalRow[x];
    }
  }
}

test('P9 ranks sharper, higher-contrast barcode cluster ahead of blurred low-contrast cluster', () => {
  const width = 1280;
  const height = 720;
  const luma = new Uint8Array(width * height).fill(128);

  // Top barcode: blurred & low contrast (placed first in raster scan order)
  stampBarcode(luma, width, height, 'tsX11BLUR01A', 200, 110, 3, 130, 88, 168, 4);
  // Bottom barcode: crisp & high contrast
  stampBarcode(luma, width, height, 'tsX22SHARP2B', 200, 440, 3, 130, 18, 238, 0);

  const st = createPipelineState(width, height);
  const res = createPipelineResult();
  st.flags = FLAG_ROI_RANK;

  const detCount = processFrameMulti(luma, width, height, st, res, false);
  const dets = extractMultiDetections(st);
  assert.ok(st.roi.clusterCount >= 2, `expected >= 2 clusters, got ${st.roi.clusterCount}`);

  const topCluster = st.roi.clusterOrder[0];
  const topCy = st.roi.clusterCenterY[topCluster];
  assert.ok(
    topCy > 360,
    `expected sharp bottom cluster (cy ~ 505) to rank #1, got cy=${topCy.toFixed(1)}`
  );

  // Verify scores are strictly non-increasing along clusterOrder
  for (let i = 1; i < st.roi.clusterCount; i++) {
    const prevScore = st.roi.clusterRankScore[st.roi.clusterOrder[i - 1]];
    const currScore = st.roi.clusterRankScore[st.roi.clusterOrder[i]];
    assert.ok(prevScore >= currScore, `clusterOrder not sorted descending at ${i}: ${prevScore} < ${currScore}`);
  }

  assert.ok(detCount >= 1);
  assert.equal(dets[0].payload, 'tsX22SHARP2B', `expected sharp barcode decoded first, got ${dets[0].payload}`);
});

test('P9 tight rankBudgetMs stops Top-K decode loop cleanly after #1 ranked cluster', () => {
  const width = 1280;
  const height = 720;
  const luma = new Uint8Array(width * height).fill(128);

  // Place 4 distinct barcodes in one frame
  stampBarcode(luma, width, height, 'tsX01LOW0001', 120, 60, 2, 110, 85, 170, 3);
  stampBarcode(luma, width, height, 'tsX02LOW0002', 700, 60, 2, 110, 85, 170, 3);
  stampBarcode(luma, width, height, 'tsX03LOW0003', 120, 440, 2, 110, 85, 170, 3);
  stampBarcode(luma, width, height, 'tsX04SHARP04', 700, 440, 2, 110, 15, 240, 0);

  const st = createPipelineState(width, height);
  const res = createPipelineResult();
  assert.equal(st.rankBudgetMs, 20, 'default rankBudgetMs must be 20 ms');

  // With generous default budget, all clusters are evaluated
  st.flags = FLAG_ROI_RANK;
  processFrameMulti(luma, width, height, st, res, false);
  const totalClusters = st.roi.clusterCount;
  assert.ok(totalClusters >= 4, `expected >= 4 clusters, got ${totalClusters}`);
  assert.equal(st.rankBudgetStopped, 0);
  assert.equal(st.clustersDecoded, totalClusters);

  // With ultra-tight budget, loop stops cleanly after decoding the #1 highest-ranked sharp cluster
  st.rankBudgetMs = 0.001;
  const tightCount = processFrameMulti(luma, width, height, st, res, false);
  assert.equal(st.rankBudgetStopped, 1, 'expected tight budget to set rankBudgetStopped = 1');
  assert.equal(st.clustersDecoded, 1, `expected tight budget to stop after 1 cluster, got ${st.clustersDecoded}`);
  assert.equal(tightCount, 1);
  const dets = extractMultiDetections(st);
  assert.equal(dets[0].payload, 'tsX04SHARP04', `expected #1 sharpest barcode decoded under tight budget, got ${dets[0].payload}`);
});

test('P9 preserves identical decoded payloads on 14/14 harness positive fixtures', () => {
  const matrix = buildSyntheticTestMatrix();
  const stOff = createPipelineState(1280, 720);
  const stOn = createPipelineState(1280, 720);
  const resOff = createPipelineResult();
  const resOn = createPipelineResult();
  stOff.flags = 0;
  stOn.flags = FLAG_ROI_RANK;

  let posCount = 0;
  for (const fx of matrix) {
    if (!fx.symbologyId) continue;
    posCount++;
    const decOff = processFrame(fx.luma, fx.width, fx.height, stOff, resOff, false);
    const decOn = processFrame(fx.luma, fx.width, fx.height, stOn, resOn, false);
    assert.equal(decOff, 1, `${fx.id}: flags-off failed`);
    assert.equal(decOn, 1, `${fx.id}: FLAG_ROI_RANK failed`);
    assert.equal(extractPayloadString(resOn), extractPayloadString(resOff), `${fx.id}: payload mismatch`);
  }
  assert.equal(posCount, 14);
});

test('P9 rankRoiClusters performs zero heap allocations in hot loop', () => {
  const width = 1280;
  const height = 720;
  const luma = new Uint8Array(width * height).fill(128);
  stampBarcode(luma, width, height, 'tsX11BLUR01A', 200, 110, 3, 130, 88, 168, 4);
  stampBarcode(luma, width, height, 'tsX22SHARP2B', 200, 440, 3, 130, 18, 238, 0);

  const st = createPipelineState(width, height);
  const res = createPipelineResult();
  st.flags = FLAG_ROI_RANK;
  processFrameMulti(luma, width, height, st, res, false);
  assert.ok(st.roi.clusterCount >= 2);

  // Warm up V8 JIT
  for (let i = 0; i < 100; i++) {
    rankRoiClusters(st.roi);
  }

  if (typeof global.gc === 'function') {
    global.gc();
    global.gc();
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < 500; i++) {
      rankRoiClusters(st.roi);
    }
    global.gc();
    global.gc();
    const delta = process.memoryUsage().heapUsed - before;
    assert.ok(delta <= 4096, `expected zero allocations in rankRoiClusters, got ${delta} B`);
  }
});

console.log(`All ${passed} P9 RoI contrast×sharpness ranking & budget tests passed.`);
