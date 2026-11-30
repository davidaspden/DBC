/**
 * P18 (`candidateLock`): consensus partial capture + `src/engine/candidates.js` lock engine.
 */
import assert from 'node:assert/strict';
import {
  createCandidateLockEngine, OBS_REJECTED, OBS_AMBIGUOUS, OBS_PENDING, OBS_CONFIRMED, OBS_ALREADY,
} from '../src/engine/candidates.js';
import { extractConsensusPartialSymbols } from '../src/worker/consensus.js';
import { createPipelineState, createPipelineResult, processFrame, processFrameMulti, extractMultiDetections, extractPayloadString } from '../src/worker/scanner.worker.js';
import { createScene } from '../src/sim/scene.js';
import { renderFrame } from '../src/sim/cpu-render.js';
import { generateNegativeSuite } from '../src/sim/negatives.js';

let passed = 0;
function test(name, fn) {
  fn();
  console.log(`  PASS  ${name}`);
  passed++;
}

const toSyms = (text) => Uint8Array.from(text, (c) => c.charCodeAt(0) - 32);
const W = 1280;
const H = 720;

function renderNoisy(z, noise, seed) {
  const scene = createScene({ fcMode: false, pitchXIn: 10, pitchYIn: 14, toteOrientation: 'custom', toteWidthIn: 10, toteHeightIn: 14 });
  const luma = new Uint8Array(W * H);
  renderFrame(scene, { x: -5, y: 7, z, yawDeg: 0, pitchDeg: 0, rollDeg: 0 },
    { width: W, height: H, hfovDeg: 56, shadowStrength: 0.15, noiseStrength: noise, glareStrength: 0, seed }, luma);
  return luma;
}

test('P18 unique prefix needs a 2nd independent observation: pending -> candidate-locked -> locked', () => {
  const e = createCandidateLockEngine({ candidates: ['TOTE-R2C2-000606', 'ZZZZZZ-AAAA'], minUniqueSymbols: 6, confirmWindowFrames: 12 });
  const pre = toSyms('TOTE-R2');
  assert.equal(e.observePartial(pre, pre.length, 104, 10, 0), OBS_PENDING);
  assert.equal(e.getState('TOTE-R2C2-000606'), 'candidate-pending');
  assert.equal(e.observePartial(pre, pre.length, 104, 10, 0), OBS_PENDING, 'same observation repeated is not independent');
  assert.equal(e.observePartial(pre, pre.length, 104, 11, 0), OBS_CONFIRMED);
  assert.equal(e.getState('TOTE-R2C2-000606'), 'candidate-locked');
  assert.equal(e.observePartial(pre, pre.length, 104, 12, 0), OBS_ALREADY);
  assert.equal(e.isAllLocked(), false);
  e.observeFull('ZZZZZZ-AAAA', 13);
  assert.equal(e.getState('ZZZZZZ-AAAA'), 'locked');
  assert.equal(e.isAllLocked(), true);
  e.reset();
  assert.equal(e.getState('TOTE-R2C2-000606'), 'unread');
});

test('P18 near-miss candidates (1 symbol apart) never lock on a shared prefix', () => {
  const e = createCandidateLockEngine({ candidates: ['TOTE-R2C2-000606', 'TOTE-R2C3-000606'], minUniqueSymbols: 6 });
  const shared = toSyms('TOTE-R2');
  for (let f = 0; f < 30; f++) assert.equal(e.observePartial(shared, shared.length, 104, f, f & 3), OBS_AMBIGUOUS);
  assert.equal(e.candidateLockedCount, 0);
  // the discriminating symbol makes it unique again
  const full = toSyms('TOTE-R2C2');
  assert.equal(e.observePartial(full, full.length, 104, 40, 0), OBS_PENDING);
  assert.equal(e.observePartial(full, full.length, 104, 41, 0), OBS_CONFIRMED);
  assert.equal(e.getState('TOTE-R2C2-000606'), 'candidate-locked');
  assert.equal(e.getState('TOTE-R2C3-000606'), 'unread');
});

test('P18 rejects wrong start code, short prefixes, mismatches, and stale first observations', () => {
  const e = createCandidateLockEngine({ candidates: ['TOTE-R2C2-000606'], minUniqueSymbols: 6, confirmWindowFrames: 5 });
  const pre = toSyms('TOTE-R2');
  assert.equal(e.observePartial(pre, pre.length, 103, 1), OBS_REJECTED);
  assert.equal(e.observePartial(pre, pre.length, 105, 1), OBS_REJECTED);
  assert.equal(e.observePartial(toSyms('TOTE-'), 5, 104, 1), OBS_REJECTED);
  const bad = toSyms('TONE-R2');
  assert.equal(e.observePartial(bad, bad.length, 104, 1), OBS_REJECTED);
  assert.equal(e.observePartial(pre, pre.length, 104, 100), OBS_PENDING);
  assert.equal(e.observePartial(pre, pre.length, 104, 120, 1), OBS_PENDING, 'confirmation outside window restarts');
  assert.equal(e.candidateLockedCount, 0);
});

test('P18 real checksum-failed partials from noisy sim renders: captured read-only, payload bytes unchanged', () => {
  const cases = [[18, 0.25, 2], [24, 0.15, 10], [24, 0.25, 1]];
  let captured = 0;
  const out = new Uint8Array(64);
  for (const [z, noise, seed] of cases) {
    const luma = renderNoisy(z, noise, seed);
    const off = createPipelineState(W, H);
    const resOff = createPipelineResult();
    const nOff = processFrame(luma, W, H, off, resOff, false);
    const payloadOff = nOff > 0 ? extractPayloadString(resOff) : null;
    assert.equal(off.consensus.partialValidStart, 0, 'capture is off by default');

    const on = createPipelineState(W, H);
    on.consensus.capturePartials = true;
    const resOn = createPipelineResult();
    const nOn = processFrame(luma, W, H, on, resOn, false);
    assert.equal(nOn, nOff);
    assert.equal(nOn > 0 ? extractPayloadString(resOn) : null, payloadOff, 'decoder payload unchanged by capturePartials');
    if (on.consensus.partialValidStart === 1) {
      captured++;
      const k = extractConsensusPartialSymbols(on.consensus, out);
      assert.ok(k >= 6, `partial data symbols ${k}`);
      assert.equal(on.consensus.partialStartCode, 104);
    }
  }
  assert.ok(captured >= 1, 'expected >= 1 captured checksum-failed partial from the noisy cases');
});

test('P18 captured sim partials: misread symbols never lock; truncated clean prefix locks after confirmation', () => {
  const luma = renderNoisy(24, 0.25, 1);
  const st = createPipelineState(W, H);
  st.consensus.capturePartials = true;
  processFrame(luma, W, H, st, createPipelineResult(), false);
  assert.equal(st.consensus.partialValidStart, 1);
  const syms = new Uint8Array(64);
  const k = extractConsensusPartialSymbols(st.consensus, syms);
  const e = createCandidateLockEngine({ candidates: ['TOTE-R2C2-000606', 'TOTE-R3C1-000607'], minUniqueSymbols: 6 });
  // the raw (misread) partial must not lock anything it does not exactly prefix-match
  const wanted = toSyms('TOTE-R2C2-000606');
  let exact = 1;
  for (let i = 0; i < k; i++) if (syms[i] !== wanted[i]) exact = 0;
  if (exact === 0) {
    assert.ok(e.observePartial(syms, k, st.consensus.partialStartCode, 1, 0) <= OBS_AMBIGUOUS);
    assert.equal(e.candidateLockedCount, 0);
  }
  // longest clean prefix of the same read locks after a 2nd independent observation
  let clean = 0;
  while (clean < k && syms[clean] === wanted[clean]) clean++;
  assert.ok(clean >= 6, `clean prefix ${clean}`);
  assert.equal(e.observePartial(syms, clean, 104, 5, 0), OBS_PENDING);
  assert.equal(e.observePartial(syms, clean, 104, 6, 0), OBS_CONFIRMED);
  assert.equal(e.getState('TOTE-R2C2-000606'), 'candidate-locked');
});

test('P18 negatives suite and random clutter never lock (0 FP) with capturePartials on', () => {
  const suite = generateNegativeSuite({ seed: 3 });
  const e = createCandidateLockEngine({ candidates: ['TOTE-R2C2-000606', 'tsX07wz7py1', 'tsX41A00013B', 'tsX41A00013C'], minUniqueSymbols: 6 });
  const out = new Uint8Array(64);
  let frame = 0;
  for (const fx of suite) {
    const st = createPipelineState(fx.width, fx.height);
    st.consensus.capturePartials = true;
    processFrame(fx.luma, fx.width, fx.height, st, createPipelineResult(), false);
    const k = extractConsensusPartialSymbols(st.consensus, out);
    if (k > 0) {
      e.observePartial(out, k, st.consensus.partialStartCode, frame++, 0);
      e.observePartial(out, k, st.consensus.partialStartCode, frame++, 1);
    }
  }
  assert.equal(e.candidateLockedCount, 0);
  assert.equal(e.lockedCount, 0);
  let s = 12345;
  const rnd = new Uint8Array(20);
  for (let i = 0; i < 20000; i++) {
    for (let j = 0; j < 20; j++) { s = (Math.imul(s, 1664525) + 1013904223) | 0; rnd[j] = (s >>> 8) % 95; }
    e.observePartial(rnd, 20, 104, i, i & 7);
  }
  assert.equal(e.candidateLockedCount, 0);
});

test('P18 zero-alloc observePartial hot path (when --expose-gc)', () => {
  const e = createCandidateLockEngine({ candidates: ['TOTE-R2C2-000606', 'TOTE-R2C3-000606', 'tsX07wz7py1'], minUniqueSymbols: 6 });
  const a = toSyms('TOTE-R2');
  const b = toSyms('tsX07wz');
  for (let i = 0; i < 2000; i++) { e.observePartial(a, a.length, 104, i); e.observePartial(b, b.length, 104, i); }
  if (typeof globalThis.gc === 'function') {
    globalThis.gc(); globalThis.gc();
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < 20000; i++) { e.observePartial(a, a.length, 104, i); e.observePartial(b, b.length, 104, i); }
    globalThis.gc(); globalThis.gc();
    const per = (process.memoryUsage().heapUsed - before) / 20000;
    assert.ok(per < 16, `retained ${per.toFixed(2)} B/iter`);
  } else {
    console.log('    [note] --expose-gc not enabled; skipping strict heap delta check');
  }
});

console.log(`All ${passed} P18 candidateLock tests passed.`);

test('P18 multi path (array page): partials captured read-only, best per frame, reset each frame', () => {
  const cases = [[18, 0.25, 2], [24, 0.15, 10], [24, 0.25, 1]];
  let captured = 0;
  const out = new Uint8Array(64);
  for (const [z, noise, seed] of cases) {
    const luma = renderNoisy(z, noise, seed);
    const off = createPipelineState(W, H);
    const nOff = processFrameMulti(luma, W, H, off, createPipelineResult(), false);
    const detsOff = nOff > 0 ? extractMultiDetections(off).map((d) => d.payload).join('|') : '';
    assert.equal(off.consensus.partialValidStart, 0, 'capture is off by default');
    const on = createPipelineState(W, H);
    on.consensus.capturePartials = true;
    const nOn = processFrameMulti(luma, W, H, on, createPipelineResult(), false);
    assert.equal(nOn, nOff);
    assert.equal(nOn > 0 ? extractMultiDetections(on).map((d) => d.payload).join('|') : '', detsOff, 'multi payloads unchanged');
    if (on.consensus.partialValidStart === 1) {
      captured++;
      const k = extractConsensusPartialSymbols(on.consensus, out);
      assert.ok(k >= 1, `partial data symbols ${k}`);
      // next frame with nothing in it clears the partial
      processFrameMulti(new Uint8Array(W * H).fill(200), W, H, on, createPipelineResult(), false);
      assert.equal(on.consensus.partialValidStart, 0, 'partial reset per frame');
    }
  }
  assert.ok(captured >= 1, 'expected >= 1 captured partial in the multi path');
});
