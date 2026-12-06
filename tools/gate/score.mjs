/**
 * G2 — SimGate Seed Runner, Metrics Aggregator & `worker_threads` Executor (`tools/gate/score.mjs`).
 *
 * Renders frames on the camera clock with `renderFrame` (`src/sim/cpu-render.js`),
 * feeds each frame to `processFrameMulti` (`src/worker/scanner.worker.js`),
 * scores coverage / time-to-all / time-to-first / false positives / worker timings / heap delta,
 * and supports parallel multi-seed execution via `node:worker_threads`.
 */

import { createHash } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { sampleCameraPose } from '../../src/sim/paths.js';
import { createCpuRenderContext, renderFrame, mulberry32 } from '../../src/sim/cpu-render.js';
import {
  createPipelineState,
  createPipelineResult,
  processFrameMulti,
  extractMultiDetections,
} from '../../src/worker/scanner.worker.js';
import { FLAG_VERTICAL_MODE } from '../../src/worker/flagbits.js';
import { createProfileRun } from '../../src/sim/camera-model/profile-run.js';
import { getDeviceFactorA53 } from './device-factor.mjs';
import { median, percentileSorted as percentile } from '../../src/util/stats.js';

export { getDeviceFactorA53, median, percentile };

function round3(x) {
  return Math.round(x * 1000) / 1000;
}

function round4(x) {
  return Math.round(x * 10000) / 10000;
}

/**
 * Runs a single seed of a scenario synchronously on the current thread.
 * Deterministic on all decode / coverage / timing-clock fields.
 *
 * @param {object} scenario
 * @param {number} seed
 * @param {{ deviceFactor?: number }} [opts]
 */
export function runScenarioSeed(scenario, seed, opts = {}) {
  const deviceFactor = opts.deviceFactor ?? getDeviceFactorA53();
  if (scenario.profile && scenario.profile !== 'ideal') {
    return runProfileScenarioSeed(scenario, seed, deviceFactor);
  }
  const width = scenario.width | 0;
  const height = scenario.height | 0;
  const fpsCap = scenario.fpsCap > 0 ? scenario.fpsCap : 30;
  const dtSec = 1.0 / fpsCap;
  const durationSec = Math.max(dtSec, scenario.durationSec);
  const frameCount = Math.max(1, Math.floor(durationSec * fpsCap + 1e-9));
  const shutterSec = (scenario.shutterMs || 0) * 0.001;
  const workerMask = (scenario.flags?.workerMask | 0) || 0;
  const isLadder = (scenario.scene.label?.orientation || 'ladder') === 'ladder';

  // Seeded phase offset in [0, dtSec) so distinct seeds sample distinct sweep phases deterministically
  const rng = mulberry32((Math.imul(seed | 0, 0x9e3779b1) ^ 0x13579bdf) >>> 0);
  const phaseOffsetSec = scenario.path === 'manual' ? 0 : rng() * dtSec;

  const expectedList = Array.isArray(scenario.expectedPayloads)
    ? scenario.expectedPayloads
    : scenario.scene.cells.map((c) => c.payload);
  const expectedSet = new Set(expectedList);
  const totalCells = expectedSet.size;

  const ctx = createCpuRenderContext(scenario.scene.cells.length);
  const luma = new Uint8Array(width * height);
  const workerState = createPipelineState(width, height);
  workerState.flags = workerMask;
  workerState.scanline.mode = (isLadder && (workerMask & FLAG_VERTICAL_MODE) !== 0) ? 1 : 0;
  const workerResult = createPipelineResult();

  const poseCfg = {
    distanceIn: scenario.distanceIn,
    speedInPerSec: scenario.speed,
    jitter: scenario.jitter,
    shake: scenario.shake || 'off',
    seed: scenario.seed ?? 1,
    loop: scenario.loop !== false,
    manualPose: scenario.manualPose || undefined,
  };

  const renderOpts = {
    width,
    height,
    hfovDeg: scenario.hfovDeg,
    shadowStrength: scenario.scene.shadowStrength,
    noiseStrength: scenario.scene.noiseStrength,
    glareStrength: scenario.scene.glareStrength,
    frameSeed: 0,
    ctx,
  };

  const timeToFirst = new Map(); // payload -> first simTimeSec
  const fpPayloads = [];
  let falsePositives = 0;
  let timeToAllSec = null;
  const workerMsSamples = new Array(frameCount);

  let heapBefore = 0;
  const measureHeap = typeof global.gc === 'function';
  if (measureHeap) {
    global.gc();
    heapBefore = process.memoryUsage().heapUsed;
  }

  for (let f = 0; f < frameCount; f++) {
    const tSec = phaseOffsetSec + f * dtSec;
    const pose = sampleCameraPose(scenario.path, tSec, poseCfg);

    let poses;
    if (shutterSec > 0 && scenario.path !== 'manual' && !pose.finished) {
      const subFrames = scenario.shutterMs >= 8 ? 7 : 5;
      poses = new Array(subFrames);
      for (let k = 0; k < subFrames; k++) {
        const frac = (k / (subFrames - 1)) - 0.5;
        const ts = Math.max(0, tSec + frac * shutterSec);
        poses[k] = sampleCameraPose(scenario.path, ts, poseCfg);
      }
    } else {
      poses = [pose];
    }

    renderOpts.frameSeed = seed * 100003 + f * 0.71;
    renderFrame(scenario.scene, poses, renderOpts, luma);

    workerState.flags = workerMask;
    workerState.scanline.mode = (isLadder && (workerMask & FLAG_VERTICAL_MODE) !== 0) ? 1 : 0;
    const tw0 = performance.now();
    processFrameMulti(luma, width, height, workerState, workerResult, false);
    workerMsSamples[f] = performance.now() - tw0;

    const dets = extractMultiDetections(workerState);
    for (let d = 0; d < dets.length; d++) {
      const payload = dets[d].payload;
      if (!payload) continue;
      if (!expectedSet.has(payload)) {
        falsePositives++;
        fpPayloads.push({ frame: f, tSec: round4(tSec), payload });
        continue;
      }
      if (!timeToFirst.has(payload)) {
        timeToFirst.set(payload, round4(tSec));
        if (timeToFirst.size === totalCells && timeToAllSec === null) {
          timeToAllSec = round4(tSec);
        }
      }
    }
  }

  let heapBytesPerFrame = null;
  if (measureHeap) {
    global.gc();
    const heapAfter = process.memoryUsage().heapUsed;
    heapBytesPerFrame = round3(Math.max(0, (heapAfter - heapBefore) / frameCount));
  }

  const sortedMs = [...workerMsSamples].sort((a, b) => a - b);
  const p50 = percentile(sortedMs, 0.5);
  const p95 = percentile(sortedMs, 0.95);
  const max = sortedMs.length ? sortedMs[sortedMs.length - 1] : 0;

  // Deterministic sorted map of payload -> timeToFirstSec
  const timeToFirstByLabel = {};
  const decodedPayloads = Array.from(timeToFirst.keys()).sort();
  for (const p of decodedPayloads) {
    timeToFirstByLabel[p] = timeToFirst.get(p);
  }

  const decodedCount = decodedPayloads.length;
  const coverageRatio = totalCells > 0 ? round4(decodedCount / totalCells) : 0;

  return {
    seed,
    framesRendered: frameCount,
    fpsDelivered: round3(frameCount / durationSec),
    decodedCount,
    totalCells,
    coverageRatio,
    lockedAll: decodedCount === totalCells && totalCells > 0,
    timeToAllSec,
    decodedPayloads,
    timeToFirstByLabel,
    falsePositives,
    falsePositivePayloads: fpPayloads,
    workerMs: {
      node: { p50: round3(p50), p95: round3(p95), max: round3(max) },
      a53Scaled: {
        p50: round3(p50 * deviceFactor),
        p95: round3(p95 * deviceFactor),
        max: round3(max * deviceFactor),
      },
    },
    heapBytesPerFrame,
  };
}

/**
 * K9: camera-profile seed. Frames come from the profile's camera clock (scheduler, exposure, rolling
 * shutter, sensor, optics, JPEG) instead of a fixed `fpsCap` step; everything else (decode, FP rules,
 * worker timing, heap) matches `runScenarioSeed`. `ideal` never takes this path.
 */
function runProfileScenarioSeed(scenario, seed, deviceFactor) {
  const run = createProfileRun(scenario, seed, (scenario.flags?.workerMask | 0) || 0, {
    pipeline: { createPipelineState, createPipelineResult, processFrameMulti, extractMultiDetections },
  });
  let heapBefore = 0;
  const measureHeap = typeof global.gc === 'function';
  if (measureHeap) {
    global.gc();
    heapBefore = process.memoryUsage().heapUsed;
  }
  while (run.step()) { /* one camera frame per step */ }
  const raw = run.finish();
  let heapBytesPerFrame = null;
  if (measureHeap) {
    global.gc();
    const heapAfter = process.memoryUsage().heapUsed;
    heapBytesPerFrame = round3(Math.max(0, (heapAfter - heapBefore) / Math.max(1, raw.cameraFrames)));
  }
  const sortedMs = [...raw.workerMsSamples].sort((a, b) => a - b);
  const p50 = percentile(sortedMs, 0.5);
  const p95 = percentile(sortedMs, 0.95);
  const max = sortedMs.length ? sortedMs[sortedMs.length - 1] : 0;
  const timeToFirstByLabel = {};
  for (const pl of raw.decodedPayloads) timeToFirstByLabel[pl] = raw.first.get(pl);
  const decodedCount = raw.decodedPayloads.length;
  const totalCells = raw.totalCells;
  return {
    seed,
    framesRendered: raw.framesRendered,
    fpsDelivered: round3(raw.framesRendered / raw.durationSec),
    decodedCount,
    totalCells,
    coverageRatio: totalCells > 0 ? round4(decodedCount / totalCells) : 0,
    lockedAll: decodedCount === totalCells && totalCells > 0,
    timeToAllSec: raw.timeToAllSec,
    decodedPayloads: raw.decodedPayloads,
    timeToFirstByLabel,
    falsePositives: raw.falsePositives,
    falsePositivePayloads: raw.falsePositivePayloads,
    camera: raw.camera,
    workerMs: {
      node: { p50: round3(p50), p95: round3(p95), max: round3(max) },
      a53Scaled: {
        p50: round3(p50 * deviceFactor),
        p95: round3(p95 * deviceFactor),
        max: round3(max * deviceFactor),
      },
    },
    heapBytesPerFrame,
  };
}

/**
 * Aggregates per-seed results into a canonical scenario summary.
 */
export function aggregateScenarioResults(scenario, seedResults, deviceFactor = getDeviceFactorA53()) {
  const ordered = [...seedResults].sort((a, b) => a.seed - b.seed);
  const totalCells = ordered.length ? ordered[0].totalCells : scenario.expectedPayloads.length;
  const coverages = ordered.map((r) => r.decodedCount);
  const timeToAllVals = ordered.map((r) => r.timeToAllSec).filter((v) => v !== null);
  const totalFp = ordered.reduce((acc, r) => acc + r.falsePositives, 0);
  const lockedAllCount = ordered.filter((r) => r.lockedAll).length;

  const nodeP50s = ordered.map((r) => r.workerMs.node.p50);
  const nodeP95s = ordered.map((r) => r.workerMs.node.p95);
  const nodeMaxs = ordered.map((r) => r.workerMs.node.max);
  const heapVals = ordered.map((r) => r.heapBytesPerFrame).filter((v) => v !== null);

  const medNodeP50 = round3(median(nodeP50s));
  const medNodeP95 = round3(median(nodeP95s));
  const worstNodeMax = round3(nodeMaxs.length ? Math.max(...nodeMaxs) : 0);

  const detPayload = {
    id: scenario.runId || scenario.id,
    presetId: scenario.presetId,
    profile: scenario.profile,
    flagSet: scenario.flags.id,
    workerMask: scenario.flags.workerMask,
    seeds: ordered.map((r) => ({
      seed: r.seed,
      framesRendered: r.framesRendered,
      fpsDelivered: r.fpsDelivered,
      decodedCount: r.decodedCount,
      totalCells: r.totalCells,
      lockedAll: r.lockedAll,
      timeToAllSec: r.timeToAllSec,
      decodedPayloads: r.decodedPayloads,
      timeToFirstByLabel: r.timeToFirstByLabel,
      falsePositives: r.falsePositives,
      falsePositivePayloads: r.falsePositivePayloads,
      ...(r.camera ? { camera: r.camera } : {}),
    })),
  };

  const deterministicHash = createHash('sha256')
    .update(JSON.stringify(detPayload))
    .digest('hex')
    .slice(0, 16);

  return {
    id: scenario.runId || scenario.id,
    scenarioId: scenario.id,
    group: scenario.group,
    presetId: scenario.presetId,
    profile: scenario.profile,
    fidelityStatus: scenario.fidelityStatus || 'uncalibrated',
    flagSet: scenario.flags.id,
    workerFlags: [...scenario.flags.worker],
    workerMask: scenario.flags.workerMask,
    width: scenario.width,
    height: scenario.height,
    fpsCap: scenario.fpsCap,
    loops: scenario.loops,
    durationSec: scenario.durationSec,
    fullDurationSec: scenario.fullDurationSec ?? scenario.durationSec,
    quickMode: Boolean(scenario.quickMode),
    truncated: Boolean(scenario.truncated),
    truncatedAtSec: scenario.truncatedAtSec ?? null,
    coverageGated: scenario.coverageGated !== false,
    fpGated: Boolean(scenario.fpGated),
    ppm: scenario.ppm,
    seedCount: ordered.length,
    totalCells,
    coverageMedian: round3(median(coverages)),
    coverageMin: coverages.length ? Math.min(...coverages) : 0,
    coverageMax: coverages.length ? Math.max(...coverages) : 0,
    lockedAllCount,
    timeToAllMedianSec: timeToAllVals.length ? round4(median(timeToAllVals)) : null,
    timeToAllSecBySeed: ordered.map((r) => r.timeToAllSec),
    falsePositivesTotal: totalFp,
    fpsDelivered: ordered.length ? ordered[0].fpsDelivered : 0,
    deterministicHash,
    ...(ordered.length && ordered[0].camera ? { camera: ordered[0].camera } : {}),
    workerMs: {
      deviceFactorA53: deviceFactor,
      node: { p50: medNodeP50, p95: medNodeP95, max: worstNodeMax },
      a53Scaled: {
        p50: round3(medNodeP50 * deviceFactor),
        p95: round3(medNodeP95 * deviceFactor),
        max: round3(worstNodeMax * deviceFactor),
      },
    },
    heapBytesPerFrame: heapVals.length ? round3(median(heapVals)) : null,
    seeds: ordered,
  };
}

/**
 * Strips non-deterministic wall-clock timing fields from a scenario summary or full report
 * so byte-identical determinism checks can compare the simulation output directly.
 */
export function stripVolatileMetrics(reportOrScenario) {
  const cleanScenario = (sc) => ({
    id: sc.id,
    scenarioId: sc.scenarioId,
    group: sc.group,
    presetId: sc.presetId,
    profile: sc.profile,
    fidelityStatus: sc.fidelityStatus,
    flagSet: sc.flagSet,
    workerFlags: sc.workerFlags,
    workerMask: sc.workerMask,
    width: sc.width,
    height: sc.height,
    fpsCap: sc.fpsCap,
    loops: sc.loops,
    durationSec: sc.durationSec,
    fullDurationSec: sc.fullDurationSec ?? sc.durationSec,
    quickMode: Boolean(sc.quickMode),
    truncated: Boolean(sc.truncated),
    truncatedAtSec: sc.truncatedAtSec ?? null,
    coverageGated: sc.coverageGated !== false,
    fpGated: Boolean(sc.fpGated),
    ppm: sc.ppm,
    seedCount: sc.seedCount,
    totalCells: sc.totalCells,
    coverageMedian: sc.coverageMedian,
    coverageMin: sc.coverageMin,
    coverageMax: sc.coverageMax,
    lockedAllCount: sc.lockedAllCount,
    timeToAllMedianSec: sc.timeToAllMedianSec,
    timeToAllSecBySeed: sc.timeToAllSecBySeed,
    falsePositivesTotal: sc.falsePositivesTotal,
    fpsDelivered: sc.fpsDelivered,
    deterministicHash: sc.deterministicHash,
    ...(sc.camera ? { camera: sc.camera } : {}),
    seeds: sc.seeds.map((s) => ({
      seed: s.seed,
      framesRendered: s.framesRendered,
      fpsDelivered: s.fpsDelivered,
      decodedCount: s.decodedCount,
      totalCells: s.totalCells,
      coverageRatio: s.coverageRatio,
      lockedAll: s.lockedAll,
      timeToAllSec: s.timeToAllSec,
      decodedPayloads: s.decodedPayloads,
      timeToFirstByLabel: s.timeToFirstByLabel,
      falsePositives: s.falsePositives,
      falsePositivePayloads: s.falsePositivePayloads,
      ...(s.camera ? { camera: s.camera } : {}),
    })),
  });

  if (Array.isArray(reportOrScenario.scenarios)) {
    return {
      schemaVersion: reportOrScenario.schemaVersion,
      renderer: reportOrScenario.renderer,
      fidelityStatus: reportOrScenario.fidelityStatus,
      scenarios: reportOrScenario.scenarios.map(cleanScenario),
    };
  }
  return cleanScenario(reportOrScenario);
}

/**
 * F6: Evaluates quick-mode SimGate results.
 * Coverage is NEVER gated in quick mode because 10 s sweeps are truncated.
 * Flagged quick scenarios (notably full-length `fc-tele-30-3p5[W-fc]`) MUST have 0 FP.
 */
export function evaluateQuickGate(scenarioResults) {
  const failures = [];
  for (const sc of scenarioResults) {
    if (!sc || !sc.fpGated) continue;
    if ((sc.falsePositivesTotal | 0) > 0) {
      const payloads = [];
      if (Array.isArray(sc.seeds)) {
        for (const s of sc.seeds) {
          if (Array.isArray(s.falsePositivePayloads)) {
            for (const p of s.falsePositivePayloads) {
              payloads.push(p.payload || String(p));
              if (payloads.length >= 4) break;
            }
          }
          if (payloads.length >= 4) break;
        }
      }
      const sampleStr = payloads.length ? ` [${payloads.join(', ')}]` : '';
      failures.push(`${sc.id}: ${sc.falsePositivesTotal} FP on FP-gated quick run${sampleStr}`);
    }
  }
  return {
    ok: failures.length === 0,
    coverageGate: 'disabled (truncated at 10s)',
    failures,
  };
}

/**
 * Strips non-cloneable functions (e.g. `scene.label.payloadFn`) before sending scenario to `worker_threads`.
 */
function serializeScenarioForWorker(scenario) {
  const { payloadFn: _unused, ...labelPlain } = scenario.scene.label || {};
  return {
    ...scenario,
    scene: {
      ...scenario.scene,
      label: labelPlain,
    },
  };
}

/**
 * Runs a list of scenarios across all their seeds, parallelising independent `(scenario, seed)`
 * tasks with `node:worker_threads` when there is more than one task and `jobs > 1`.
 */
export async function runScenarios(scenarios, opts = {}) {
  const deviceFactor = opts.deviceFactor ?? getDeviceFactorA53();
  const tasks = [];
  for (let si = 0; si < scenarios.length; si++) {
    const sc = scenarios[si];
    for (let ki = 0; ki < sc.seeds.length; ki++) {
      tasks.push({ scenarioIdx: si, seed: sc.seeds[ki] });
    }
  }

  const maxThreads = Number.isFinite(opts.jobs) && opts.jobs > 0
    ? (opts.jobs | 0)
    : Math.max(1, Math.min(availableParallelism(), 6));
  const useWorkers = opts.parallel !== false && tasks.length > 1 && maxThreads > 1;

  const resultsByScenario = scenarios.map(() => []);

  if (!useWorkers) {
    for (const t of tasks) {
      const res = runScenarioSeed(scenarios[t.scenarioIdx], t.seed, { deviceFactor });
      resultsByScenario[t.scenarioIdx].push(res);
    }
  } else {
    const workerCount = Math.min(maxThreads, tasks.length);
    const serializedScenarios = scenarios.map(serializeScenarioForWorker);
    let nextTask = 0;

    await new Promise((resolve, reject) => {
      let active = 0;
      let failed = false;

      const launchNext = () => {
        while (!failed && active < workerCount && nextTask < tasks.length) {
          const task = tasks[nextTask++];
          active++;
          const w = new Worker(new URL('./score.mjs', import.meta.url), {
            workerData: {
              scenario: serializedScenarios[task.scenarioIdx],
              seed: task.seed,
              deviceFactor,
            },
          });
          let settled = false;
          w.once('message', (msg) => {
            settled = true;
            resultsByScenario[task.scenarioIdx].push(msg);
          });
          w.once('error', (err) => {
            if (!failed) {
              failed = true;
              reject(err);
            }
          });
          w.once('exit', (code) => {
            active--;
            if (code !== 0 && !failed) {
              failed = true;
              reject(new Error(`SimGate worker exited with code ${code}`));
              return;
            }
            if (!settled && !failed) {
              failed = true;
              reject(new Error('SimGate worker exited without sending result'));
              return;
            }
            if (nextTask >= tasks.length && active === 0 && !failed) {
              resolve();
            } else {
              launchNext();
            }
          });
        }
      };

      launchNext();
    });
  }

  return scenarios.map((sc, idx) =>
    aggregateScenarioResults(sc, resultsByScenario[idx], deviceFactor)
  );
}

// Self-re-entry for `node:worker_threads` seed execution
if (!isMainThread && parentPort && workerData && workerData.scenario) {
  const res = runScenarioSeed(workerData.scenario, workerData.seed, {
    deviceFactor: workerData.deviceFactor,
  });
  parentPort.postMessage(res);
}
