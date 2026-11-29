/**
 * P1 — Bottom-Row Dip & Label-Size Simulator Benchmark + Unit Tests.
 * Runs in Node.js ESM with zero dependencies:
 *   node tests/sim-bottom-row.test.js
 *
 * Measures Code 128 decode read rate and effective px/module (including cos(pitch) squash)
 * across downward pitches (0°, -20°, -30°, -45°, -60°) x label heights (3.5, 2.5, 2.0 in)
 * at 12 in (1x main), 20 in (1x main), and 30 in (3x tele) using the CPU renderer and
 * production worker pipeline (`processFrameMulti`), asserting 0 false positives.
 */

import assert from 'node:assert/strict';
import {
  PATH_DEFINITIONS,
  BOTTOM_ROW_PITCH_MIN_DEG,
  BOTTOM_ROW_PITCH_MAX_DEG,
  buildWallPolylines,
  computeEffectivePpm,
  sampleCameraPose,
  sampleBottomRowPose,
  mat4Perspective,
  mat4CameraView,
  mat4Multiply,
} from '../src/sim/paths.js';
import {
  ORIGINAL_PRESET_IDS,
  FC_PRESET_IDS,
  BOTTOM_ROW_PRESET_IDS,
  SIM_PRESETS,
  getPreset,
  createSceneForPreset,
} from '../src/sim/presets.js';
import { createScene } from '../src/sim/scene.js';
import {
  renderFrame,
  createCpuRenderContext,
  projectWallPointToPixel,
} from '../src/sim/cpu-render.js';
import {
  createPipelineState,
  createPipelineResult,
  processFrameMulti,
  extractMultiDetections,
} from '../src/worker/scanner.worker.js';

const DEG2RAD = Math.PI / 180;
const WIDTH = 1920;
const HEIGHT = 1080;
const FC_TOTAL_MODULES = 187; // 12-char Code 128B (`tsX...`) with 10-module quiet zones

const PITCHES_DEG = [0, -20, -30, -45, -60];
const LABEL_HEIGHTS_IN = [3.5, 2.5, 2.0];
const REGIMES = [
  { id: '1x-12in', label: '1x main (70.7°) @ 12 in', distanceIn: 12, hfovDeg: 70.7 },
  { id: '1x-20in', label: '1x main (70.7°) @ 20 in', distanceIn: 20, hfovDeg: 70.7 },
  { id: '3x-30in', label: '3x tele (26.0°) @ 30 in', distanceIn: 30, hfovDeg: 26.0 },
];

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

function measureProjectedPpm(pose, labelHeightIn, hfovDeg, width, height, totalModules) {
  const aspect = width / height;
  const halfTanH = Math.tan((hfovDeg * 0.5) * DEG2RAD);
  const vfovRad = 2 * Math.atan(halfTanH / aspect);
  const proj = mat4Perspective(vfovRad, aspect, 0.5, 500);
  const view = mat4CameraView(pose);
  const mvp = mat4Multiply(proj, view);
  const topOut = new Float64Array(3);
  const botOut = new Float64Array(3);
  const halfH = labelHeightIn * 0.5;
  projectWallPointToPixel(mvp, pose.targetX, pose.targetY + halfH, width, height, topOut, 0);
  projectWallPointToPixel(mvp, pose.targetX, pose.targetY - halfH, width, height, botOut, 0);
  const spanPx = Math.hypot(botOut[0] - topOut[0], botOut[1] - topOut[1]);
  return spanPx / totalModules;
}

console.log('Running P1 bottom-row dip path, preset & benchmark tests...');

test('bottom-row-dip path is registered, finite, sweeps bottom row (-20° to -60°), and aims at target', () => {
  assert.ok(PATH_DEFINITIONS.some((d) => d.id === 'bottom-row-dip'));
  const polys = buildWallPolylines();
  assert.ok(polys['bottom-row-dip']);
  assert.equal(polys['bottom-row-dip'].points[0].y, -24);
  assert.equal(polys['bottom-row-dip'].points[1].y, -24);

  const pStart = sampleCameraPose('bottom-row-dip', 0, { distanceIn: 12, speedInPerSec: 12, jitter: 0, loop: false });
  const pMid = sampleCameraPose('bottom-row-dip', pStart.durationSec * 0.5, { distanceIn: 12, speedInPerSec: 12, jitter: 0, loop: false });
  const pEnd = sampleCameraPose('bottom-row-dip', pStart.durationSec, { distanceIn: 12, speedInPerSec: 12, jitter: 0, loop: false });

  assert.ok(Math.abs(pStart.pitchDeg - BOTTOM_ROW_PITCH_MAX_DEG) < 1e-6);
  assert.ok(Math.abs(pMid.pitchDeg - -40) < 1e-6);
  assert.ok(Math.abs(pEnd.pitchDeg - BOTTOM_ROW_PITCH_MIN_DEG) < 1e-6);

  // Verify camera optical axis points directly at (targetX, targetY, 0) -> NDC (0, 0)
  const proj = mat4Perspective(Math.PI / 3, 16 / 9, 0.5, 500);
  for (const p of [pStart, pMid, pEnd]) {
    assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z));
    assert.ok(p.z >= 4);
    const view = mat4CameraView(p);
    const mvp = mat4Multiply(proj, view);
    const tx = mvp[0] * p.targetX + mvp[4] * p.targetY + mvp[12];
    const ty = mvp[1] * p.targetX + mvp[5] * p.targetY + mvp[13];
    const tw = mvp[3] * p.targetX + mvp[7] * p.targetY + mvp[15];
    assert.ok(Math.abs(tx / tw) < 1e-5, `expected NDC x=0, got ${tx / tw}`);
    assert.ok(Math.abs(ty / tw) < 1e-5, `expected NDC y=0, got ${ty / tw}`);
  }
});

test('sampleBottomRowPose supports static target and fixed-pitch slow-sweep modes', () => {
  const staticPose = sampleBottomRowPose(-45, 0, { distanceIn: 12, targetX: -7, targetY: -24 });
  assert.equal(staticPose.pitchDeg, -45);
  assert.equal(staticPose.targetX, -7);
  assert.equal(staticPose.targetY, -24);
  assert.equal(staticPose.speedInPerSec, 0);
  assert.ok(Math.abs(staticPose.z - 12 * Math.cos(45 * DEG2RAD)) < 1e-6);
  assert.ok(Math.abs(staticPose.y - (-24 + 12 * Math.sin(45 * DEG2RAD))) < 1e-6);

  const sweepPose = sampleBottomRowPose(-30, 1.0, { distanceIn: 12, speedInPerSec: 6, jitter: 0, loop: false });
  assert.equal(sweepPose.pitchDeg, -30);
  assert.equal(sweepPose.targetY, -24);
  assert.equal(sweepPose.speedInPerSec, 6);
  assert.ok(sweepPose.targetX > -23 && sweepPose.targetX < 23);
});

test('Additive bottom-row presets construct cleanly without altering ORIGINAL_PRESET_IDS or FC_PRESET_IDS', () => {
  assert.equal(ORIGINAL_PRESET_IDS.length, 4);
  assert.equal(FC_PRESET_IDS.length, 6);
  assert.deepEqual([...BOTTOM_ROW_PRESET_IDS], [
    'fc-bottom-dip-3p5',
    'fc-bottom-dip-2p5',
    'fc-bottom-dip-2p0',
    'fc-bottom-dip-tele-3p5',
    'fc-bottom-dip-tele-2p5',
    'fc-bottom-dip-tele-2p0',
  ]);

  const expectedHeights = {
    'fc-bottom-dip-3p5': 3.5,
    'fc-bottom-dip-2p5': 2.5,
    'fc-bottom-dip-2p0': 2.0,
    'fc-bottom-dip-tele-3p5': 3.5,
    'fc-bottom-dip-tele-2p5': 2.5,
    'fc-bottom-dip-tele-2p0': 2.0,
  };

  for (const id of BOTTOM_ROW_PRESET_IDS) {
    const preset = getPreset(id);
    assert.equal(preset, SIM_PRESETS[id]);
    assert.equal(preset.group, 'bottom-row');
    assert.equal(preset.pathId, 'bottom-row-dip');
    assert.equal(preset.fcMode, true);
    assert.equal(preset.labelHeightIn, expectedHeights[id]);
    const scene = createSceneForPreset(id);
    assert.equal(scene.fcMode, true);
    assert.equal(scene.label.heightIn, expectedHeights[id]);
    assert.equal(scene.cells.length, 16);
  }
});

test('Effective px/module decreases monotonically with pitch and smaller label height', () => {
  for (const regime of REGIMES) {
    // Monotonic decrease as pitch steepens: 0° > -20° > -30° > -45° > -60°
    for (const labelHeightIn of LABEL_HEIGHTS_IN) {
      let prev = Infinity;
      for (const pitchDeg of PITCHES_DEG) {
        const eff = computeEffectivePpm({
          distanceIn: regime.distanceIn,
          hfovDeg: regime.hfovDeg,
          widthPx: WIDTH,
          heightPx: HEIGHT,
          totalModules: FC_TOTAL_MODULES,
          labelHeightIn,
          pitchDeg,
        });
        assert.ok(eff.effectivePpm > 0 && eff.effectivePpm < prev,
          `${regime.id} h=${labelHeightIn} pitch=${pitchDeg}: expected ${eff.effectivePpm} < ${prev}`);
        prev = eff.effectivePpm;
      }
    }

    // Monotonic decrease as label height shrinks: 3.5 > 2.5 > 2.0
    for (const pitchDeg of PITCHES_DEG) {
      let prev = Infinity;
      for (const labelHeightIn of LABEL_HEIGHTS_IN) {
        const eff = computeEffectivePpm({
          distanceIn: regime.distanceIn,
          hfovDeg: regime.hfovDeg,
          widthPx: WIDTH,
          heightPx: HEIGHT,
          totalModules: FC_TOTAL_MODULES,
          labelHeightIn,
          pitchDeg,
        });
        assert.ok(eff.effectivePpm > 0 && eff.effectivePpm < prev,
          `${regime.id} pitch=${pitchDeg} h=${labelHeightIn}: expected ${eff.effectivePpm} < ${prev}`);
        prev = eff.effectivePpm;
      }
    }
  }
});

const benchRows = [];
let totalFalsePositives = 0;

test('Bottom-row dip CPU-render + worker decode benchmark across pitch x label height x distance (0 FP)', () => {
  const frameBuf = new Uint8Array(WIDTH * HEIGHT);
  const renderCtx = createCpuRenderContext(16);
  const state = createPipelineState(WIDTH, HEIGHT);
  const res = createPipelineResult();

  for (const labelHeightIn of LABEL_HEIGHTS_IN) {
    const scene = createScene({
      fcMode: true,
      label: { widthIn: 2, heightIn: labelHeightIn },
    });
    const validPayloads = new Set(scene.cells.map((c) => c.payload));
    const bottomCells = scene.cells.filter((c) => c.row === scene.rows - 1);
    assert.equal(bottomCells.length, 4);

    for (const regime of REGIMES) {
      for (const pitchDeg of PITCHES_DEG) {
        const opt = computeEffectivePpm({
          distanceIn: regime.distanceIn,
          hfovDeg: regime.hfovDeg,
          widthPx: WIDTH,
          heightPx: HEIGHT,
          totalModules: FC_TOTAL_MODULES,
          labelHeightIn,
          pitchDeg,
        });

        let reads = 0;
        let fp = 0;
        let projPpmSum = 0;

        for (let ci = 0; ci < bottomCells.length; ci++) {
          const cell = bottomCells[ci];
          const pose = sampleBottomRowPose(pitchDeg, 0, {
            distanceIn: regime.distanceIn,
            targetX: cell.cx,
            targetY: cell.cy,
            scene,
          });
          projPpmSum += measureProjectedPpm(pose, labelHeightIn, regime.hfovDeg, WIDTH, HEIGHT, FC_TOTAL_MODULES);

          renderFrame(scene, pose, {
            width: WIDTH,
            height: HEIGHT,
            hfovDeg: regime.hfovDeg,
            seed: 1000 + ci * 31 + Math.abs(pitchDeg) * 7 + Math.round(labelHeightIn * 10),
            ctx: renderCtx,
          }, frameBuf);

          processFrameMulti(frameBuf, WIDTH, HEIGHT, state, res, false);
          const dets = extractMultiDetections(state);

          let matchedTarget = false;
          for (const d of dets) {
            if (!validPayloads.has(d.payload)) {
              fp++;
              totalFalsePositives++;
            } else if (d.payload === cell.payload) {
              matchedTarget = true;
            }
          }
          if (matchedTarget) reads++;
        }

        const projPpm = projPpmSum / bottomCells.length;
        // Projected screen px/module must stay close to analytical cos(pitch) squash
        assert.ok(
          Math.abs(projPpm - opt.effectivePpm) / opt.effectivePpm < 0.05,
          `Projected ppm (${projPpm.toFixed(3)}) diverged from analytical cos(pitch) ppm (${opt.effectivePpm.toFixed(3)})`
        );

        benchRows.push({
          regimeId: regime.id,
          regimeLabel: regime.label,
          distanceIn: regime.distanceIn,
          hfovDeg: regime.hfovDeg,
          labelHeightIn,
          pitchDeg,
          cosSquash: opt.cosSquash,
          effPpm: opt.effectivePpm,
          projPpm,
          reads,
          trials: bottomCells.length,
          readRatePct: (reads / bottomCells.length) * 100,
          fp,
        });
      }
    }
  }

  assert.equal(totalFalsePositives, 0, `Expected 0 false positives across entire matrix, got ${totalFalsePositives}`);
});

// Print reproducible Markdown table sorted by regime -> labelHeightIn (desc) -> pitchDeg (0 to -60)
console.log('\n### Bottom-Row Dip Benchmark (1920x1080, FC 12-char Code 128B, 187 modules, 4 bottom-row totes/cell)\n');
console.log('| Regime | Label (in) | Pitch | cos(θ) | Eff px/mod | Proj px/mod | Reads | Read Rate | FP |');
console.log('| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');

for (const regime of REGIMES) {
  const rows = benchRows.filter((r) => r.regimeId === regime.id);
  for (const r of rows) {
    console.log(
      `| ${r.regimeLabel} | ${r.labelHeightIn.toFixed(1)} | ${r.pitchDeg}° | ${r.cosSquash.toFixed(3)} | ${r.effPpm.toFixed(2)} | ${r.projPpm.toFixed(2)} | ${r.reads}/${r.trials} | ${r.readRatePct.toFixed(0)}% | ${r.fp} |`
    );
  }
}

const fullReadRows = benchRows.filter((r) => r.reads === r.trials);
const partialOrFailRows = benchRows.filter((r) => r.reads < r.trials);
const zeroReadRows = benchRows.filter((r) => r.reads === 0);
const minFullPpm = fullReadRows.length ? Math.min(...fullReadRows.map((r) => r.effPpm)) : NaN;
const maxDropPpm = partialOrFailRows.length ? Math.max(...partialOrFailRows.map((r) => r.effPpm)) : NaN;
const maxZeroPpm = zeroReadRows.length ? Math.max(...zeroReadRows.map((r) => r.effPpm)) : NaN;

console.log('\n### Summary');
console.log(`- Total matrix cells: ${benchRows.length} (${benchRows.length * 4} frames), Total FP: ${totalFalsePositives}`);
console.log(`- Lowest eff px/mod with 100% (4/4) reads: ${Number.isFinite(minFullPpm) ? minFullPpm.toFixed(2) : 'n/a'}`);
console.log(`- Highest eff px/mod with <100% reads: ${Number.isFinite(maxDropPpm) ? maxDropPpm.toFixed(2) : 'n/a'}`);
console.log(`- Highest eff px/mod with 0% (0/4) reads: ${Number.isFinite(maxZeroPpm) ? maxZeroPpm.toFixed(2) : 'n/a'}`);
console.log(`\nAll ${passed} P1 bottom-row tests passed.`);
