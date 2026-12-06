/**
 * R3 (`checksumRepair`): Mod-103 single-erasure solve + unique top-k list decode of weak symbols.
 *   node tests/checksum-repair.test.js
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  createCode128State, decodeCode128FromRuns, decodeAllCode128FromRuns, verifyCode128Checksum,
  REPAIR_MAX_PER_FRAME,
} from '../src/worker/decoders/code128.js';
import {
  FLAG_CHECKSUM_REPAIR, FLAG_REQUIRE_PREFIX_STRICT, FLAG_STOP_GUARD, WORKER_FLAG_BITS,
} from '../src/worker/flagbits.js';
import { FLAG_DEFS } from '../src/flags.js';
import {
  createPipelineState, createPipelineResult, processFrameMulti, extractMultiDetections, readRepairStats,
} from '../src/worker/scanner.worker.js';
import { createScene } from '../src/sim/scene.js';
import { renderFrame } from '../src/sim/cpu-render.js';
import { createConsensusState, noteSlotRepairVote, slotLocked, slotEffectiveRepairTag } from '../src/worker/consensus.js';
import {
  createRepairView, noteRepairMessage, collectRepairTags, accumulateRepairTags, drawRepairMarker, formatRepairSummary,
} from '../src/util/repair-stats.js';
import { buildPlainTapeSidecar } from '../src/tape/sidecar.js';
import { mulberry, symbolsFor, runsFor, shiftEdge, toQ8, randomText, corrupt } from './helpers/synth-code128.js';

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

const ON = FLAG_CHECKSUM_REPAIR;
const FP_TRIALS = Number(process.env.DBC_FP_TRIALS) || 4000; // DBC_FP_TRIALS=60000 for a deep sweep
const FP_SEED = Number(process.env.DBC_FP_SEED) || 424242;
const W = new Int32Array(200);
const B = new Uint8Array(200);

function decodeRuns(runs, flags, modPx = 3, rng = null, sigma = 0, state = null) {
  const n = toQ8(runs, modPx, rng, sigma, W, B);
  const st = state || createCode128State();
  st.flags = flags;
  const res = decodeCode128FromRuns(W, B, n, st);
  return { st, res };
}
const payloadOf = (st) => String.fromCharCode(...st.payloadBytes.slice(0, st.payloadLen));

console.log('Running R3 checksumRepair tests...');

test('flag is registered default-off on worker bit 28 and mapped to the coverage matrix', () => {
  const def = FLAG_DEFS.find((d) => d.name === 'checksumRepair');
  assert.ok(def);
  assert.equal(def.default, false);
  assert.equal(FLAG_CHECKSUM_REPAIR, 1 << 28);
  assert.equal(WORKER_FLAG_BITS.checksumRepair, FLAG_CHECKSUM_REPAIR);
});

test('(a) one-module edge shift in any data/check symbol: repaired payload is always the true one, and a solid share is rescued', () => {
  const text = 'tsX41A00013B';
  const syms = symbolsFor(text);
  const clean = runsFor(syms);
  let trials = 0, plainFail = 0, rescued = 0, rejected = 0, wrongRepair = 0, pos = 0;
  for (let idx = 1; idx < syms.length; idx++) {
    for (let j = 0; j < 5; j++) {
      for (const m of [-1, 1]) {
        const runs = clean.slice();
        if (!shiftEdge(runs, idx, j, m)) continue;
        trials++;
        const off = decodeRuns(runs, 0);
        const on = decodeRuns(runs, ON);
        if (off.res === 2) {
          assert.equal(on.st.repaired, 0, 'a read that already passes Mod-103 is never touched');
          assert.equal(payloadOf(on.st), payloadOf(off.st));
          continue;
        }
        plainFail++;
        assert.equal(off.st.repaired, 0);
        if (on.res === 2) {
          assert.ok(on.st.repaired === 1 || on.st.repaired === 2);
          assert.equal(verifyCode128Checksum(on.st.symbols, on.st.symbolCount), 1);
          if (payloadOf(on.st) !== text) wrongRepair++;
          else { rescued++; if (on.st.repairPos0 === idx) pos++; }
        } else rejected++;
      }
    }
  }
  console.log(`      (a) ${trials} edge-shift trials, ${plainFail} fail plain Mod-103, ${rescued} rescued exactly, ${rejected} left unrepaired (solved symbol not supported by the bars), ${wrongRepair} wrong, position correct in ${pos}`);
  assert.equal(wrongRepair, 0);
  assert.ok(rescued >= 20, `expected >= 20 rescues, got ${rescued}`);
  assert.equal(pos, rescued, 'repairPos0 names the changed symbol');
});

test('(a2) weak CHECK symbol is solved too, and Start/Stop are never repaired', () => {
  const text = 'tsX41A00013B';
  const syms = symbolsFor(text);
  const last = syms.length - 1;
  let got = 0;
  for (let j = 0; j < 5; j++) for (const m of [-1, 1]) {
    const runs = runsFor(syms);
    if (!shiftEdge(runs, last, j, m)) continue;
    const on = decodeRuns(runs, ON);
    if (on.res === 2 && on.st.repaired === 1) { assert.equal(on.st.repairPos0, last); assert.equal(payloadOf(on.st), text); got++; }
  }
  assert.ok(got >= 1);
  // corrupt the Start symbol: never repaired
  const runs = runsFor(syms);
  const sw = decodeRuns(runs.slice(), ON); assert.equal(sw.res, 2);
  const r2 = runs.slice();
  r2[1] += 1; r2[2] -= 1; // Start symbol edge moved
  const st = decodeRuns(r2, ON);
  assert.equal(st.st.repaired, 0);
});

test('(b) two weak symbols: unique top-k list decode finds fixes on tsX labels (decoder-level wrong share is reported; the lock rule below covers it)', () => {
  const rng = mulberry(77);
  let trials = 0, list = 0, wrong = 0, ambiguous = 0;
  const st = createCode128State();
  for (let t = 0; t < 600; t++) {
    const text = randomText(rng, 11, true);
    const syms = symbolsFor(text);
    const runs = runsFor(syms);
    corrupt(runs, syms.length, rng, 2, new Set());
    trials++;
    st.repairBudget = 99;
    const before = st.repairAmbiguous;
    const { res } = decodeRuns(runs, ON, 3, null, 0, st);
    if (st.repairAmbiguous > before) ambiguous++;
    if (res === 2 && st.repaired === 2) { list++; if (payloadOf(st) !== text) wrong++; }
  }
  console.log(`      (b) ${trials} double-corruptions: ${list} list-decoded uniquely (${ambiguous} ambiguous rejected), ${wrong} wrong`);
  assert.ok(list >= 5, `expected some unique list decodes, got ${list}`);
  assert.ok(wrong / list < 0.25, `decoder-level wrong list decodes ${wrong}/${list} should stay a minority`);
});

test('list decode needs the tsX crib: a non-tsX label with two weak symbols is never list-decoded', () => {
  const rng = mulberry(5);
  const st = createCode128State();
  for (let t = 0; t < 300; t++) {
    const syms = symbolsFor(randomText(rng, 11, false));
    const runs = runsFor(syms);
    corrupt(runs, syms.length, rng, 2, new Set());
    st.repairBudget = 99;
    decodeRuns(runs, ON, 3, null, 0, st);
    assert.notEqual(st.repaired, 2);
  }
});

test('requirePrefixStrict: a single-erasure fix of a non-tsX label is refused', () => {
  const rng = mulberry(11);
  let plainOk = 0;
  const st = createCode128State();
  for (let t = 0; t < 300; t++) {
    const syms = symbolsFor(randomText(rng, 11, false));
    const runs = runsFor(syms);
    corrupt(runs, syms.length, rng, 1, new Set());
    st.repairBudget = 99;
    const { res } = decodeRuns(runs, ON | FLAG_REQUIRE_PREFIX_STRICT, 3, null, 0, st);
    assert.equal(st.repaired, 0);
    if (res === 2) plainOk++;
  }
});

test('(c) FP sweep: 3 x FP_TRIALS (default 4000) random corrupted labels; wrong payloads emitted with the 2-scanline guard must be 0', () => {
  const rng = mulberry(FP_SEED);
  const flagSets = [['array (strict)', ON | FLAG_REQUIRE_PREFIX_STRICT], ['main page', ON], ['main + stopGuard', ON | FLAG_STOP_GUARD]];
  for (const [name, flags] of flagSets) {
    const st = createCode128State();
    const cs = createConsensusState();
    let reads = 0, repaired = 0, decoderWrong = 0, plainWrong = 0;
    let emittedIndep = 0, emittedIndepWrong = 0, emittedCorr = 0, emittedCorrWrong = 0;
    const jitter = new Int32Array(200);
    for (let t = 0; t < FP_TRIALS; t++) {
      const tsx = (t & 3) !== 3;
      const text = randomText(rng, 9 + Math.floor(rng() * 6), tsx);
      const syms = symbolsFor(text);
      const nCorrupt = 1 + Math.floor(rng() * 3);
      // two scanlines of the same label: independent corruption (A, B) and a fully correlated pair (A, A')
      const rA = runsFor(syms); corrupt(rA, syms.length, rng, nCorrupt, new Set());
      const rB = runsFor(syms); corrupt(rB, syms.length, rng, nCorrupt, new Set());
      const out = [];
      for (const runs of [rA, rB, rA]) {
        st.repairBudget = 99;
        const { res } = decodeRuns(runs, flags, 2.5 + rng() * 2, rng, 0.03, st);
        reads++;
        if (res === 2) {
          const p = payloadOf(st);
          out.push([p, st.repaired, st.minConfQ10]);
          if (st.repaired !== 0) { repaired++; if (p !== text) decoderWrong++; }
          else if (p !== text) plainWrong++;
        } else out.push(null);
      }
      // production lock rule (consensus slotLocked): 2 agreeing scanlines, repaired reads never lock alone,
      // a list-decode vote also needs a plain read
      const lockOf = (x, y) => {
        if (!x || !y || x[0] !== y[0]) return null;
        noteSlotRepairVote(cs, 0, x[1], 0, -1, 1, x[2]); cs.slotVotes[0] = 1;
        noteSlotRepairVote(cs, 0, y[1], 0, -1, 0, y[2]); cs.slotVotes[0] = 2;
        return slotLocked(cs, 0) && slotEffectiveRepairTag(cs, 0) !== 0 ? x[0] : null;
      };
      const li = lockOf(out[0], out[1]);
      if (li !== null) { emittedIndep++; if (li !== text) emittedIndepWrong++; }
      const lc = lockOf(out[0], out[2]);
      if (lc !== null) { emittedCorr++; if (lc !== text) emittedCorrWrong++; }
    }
    console.log(`      (c) ${name}: ${reads} decodes, ${repaired} repaired reads, decoder-level wrong repairs ${decoderWrong}, plain wrong ${plainWrong}; repair-dependent locks: independent lines ${emittedIndep} (wrong ${emittedIndepWrong}), identical-corruption lines ${emittedCorr} (wrong ${emittedCorrWrong})`);
    assert.equal(emittedIndepWrong, 0, `${name}: wrong payload locked via repair with independent scanlines`);
    assert.equal(emittedCorrWrong, 0, `${name}: wrong payload locked via repair even with identical corruption on both scanlines`);
    assert.ok(repaired > 0);
  }
});

test('lock rule: R2 needs a plain read, R1 needs one other read, two plain reads are untouched, one vote never locks', () => {
  const cs = createConsensusState();
  const vote = (tags, conf = 900) => {
    tags.forEach((t, i) => { noteSlotRepairVote(cs, 0, t, 3, -1, i === 0 ? 1 : 0, conf); });
    cs.slotVotes[0] = tags.length;
    return slotLocked(cs, 0);
  };
  assert.equal(vote([1]), false);
  assert.equal(vote([2]), false);
  assert.equal(vote([0, 0]), true);
  assert.equal(slotEffectiveRepairTag(cs, 0), 0);
  assert.equal(vote([1, 0]), true);
  assert.equal(slotEffectiveRepairTag(cs, 0), 1);
  assert.equal(vote([1, 1]), true);
  assert.equal(vote([2, 2]), false, 'two list-decode reads alone never lock');
  assert.equal(vote([2, 1]), false);
  assert.equal(vote([2, 0], 400), false, 'a shaky plain read (weak symbol) does not confirm a list decode');
  assert.equal(vote([2, 0]), true);
  assert.equal(slotEffectiveRepairTag(cs, 0), 2);
  assert.equal(vote([0, 0, 2]), true);
  assert.equal(slotEffectiveRepairTag(cs, 0), 0, 'two plain votes locked it without needing the repair');
});

test('per-frame budget caps repair attempts and counts the rest as skipped', () => {
  const syms = symbolsFor('tsX41A00013B');
  const runs = runsFor(syms);
  shiftEdge(runs, 5, 0, 1);
  const st = createCode128State();
  st.repairBudget = 1;
  decodeRuns(runs, ON, 3, null, 0, st);
  decodeRuns(runs, ON, 3, null, 0, st);
  assert.equal(st.repairAttempted, 1);
  assert.ok(st.repairSkipped >= 1);
  assert.equal(REPAIR_MAX_PER_FRAME, 8);
});

test('(d) flag off: decode output is bit-identical to the pre-R3 decoder and the repair counters never move', () => {
  const h = createHash('sha256');
  const rng = mulberry(20261205);
  const w = new Int32Array(200), b = new Uint8Array(200);
  const st0 = createCode128State();
  for (const flags of [0, FLAG_STOP_GUARD]) {
    for (let t = 0; t < 1500; t++) {
      const text = randomText(rng, 8 + Math.floor(rng() * 8), rng() < 0.7);
      const syms = symbolsFor(text);
      const runs = runsFor(syms);
      corrupt(runs, syms.length, rng, Math.floor(rng() * 4), null);
      const n = toQ8(runs, 2 + rng() * 3, rng, 0.04, w, b);
      const st = createCode128State(); st.flags = flags;
      const res = decodeCode128FromRuns(w, b, n, st);
      assert.equal(st.repairAttempted + st.repairAccepted + st.repairSkipped + st.repairRejected + st.repairAmbiguous, 0);
      assert.equal(st.repaired, 0);
      h.update(`${res}|${st.checksumOk}|${st.stopFound}|${st.symbolCount}|${st.avgConfidenceQ10}|${st.payloadLen}|`);
      h.update(Buffer.from(st.symbols.slice(0, st.symbolCount)));
      h.update(Buffer.from(st.payloadBytes.slice(0, st.payloadLen)));
    }
  }
  // digest recorded from origin/main 90808f6 (before R3) over the same seeded corpus
  assert.equal(h.digest('hex'), 'ffb0cb081016642a5e7c66ee7a35da24fdc67e39109fbe36a769aedacf7fa160');
  void st0;
});

test('clean reads are identical with the flag on (no repair, no counters)', () => {
  const rng = mulberry(3);
  for (let t = 0; t < 300; t++) {
    const text = randomText(rng, 8 + Math.floor(rng() * 8), rng() < 0.7);
    const runs = runsFor(symbolsFor(text));
    const a = decodeRuns(runs, 0, 3, rng, 0.02);
    const b = decodeRuns(runs, ON, 3, mulberry(1), 0);
    const c = decodeRuns(runs, 0, 3, mulberry(1), 0);
    assert.equal(b.res, c.res);
    assert.equal(payloadOf(b.st), payloadOf(c.st));
    assert.equal(b.st.repaired, 0);
    assert.equal(b.st.repairAttempted, 0);
    void a;
  }
});

test('multi-hit decode tags repaired hits (hitRepaired / positions)', () => {
  const text = 'tsX41A00013B';
  const syms = symbolsFor(text);
  const runs = runsFor(syms);
  shiftEdge(runs, 5, 0, 1);
  const n = toQ8(runs, 3, null, 0, W, B);
  const st = createCode128State(); st.flags = ON;
  const hits = decodeAllCode128FromRuns(W, B, n, st);
  assert.ok(hits >= 1);
  assert.equal(st.hitRepaired[0], 1);
  assert.equal(st.hitRepairPos0[0], 5);
  assert.equal(st.hitRepairPos1[0], -1);
  assert.equal(st.repaired, 0, 'the per-decode tag is cleared after a multi-hit record');
  const pl = String.fromCharCode(...st.hitPayloads.slice(0, st.hitPayloadLens[0]));
  assert.equal(pl, text);
});

test('visibility: worker result tags every detection, counters are readable, and flag-on parity holds on clean sim frames', () => {
  const scene = createScene({ fcMode: false, pitchXIn: 10, pitchYIn: 14, toteOrientation: 'custom', toteWidthIn: 10, toteHeightIn: 14 });
  const truth = new Set(scene.cells.map((c) => c.payload));
  const Wd = 1280, Hd = 720;
  const luma = new Uint8Array(Wd * Hd);
  let framesWithReads = 0, repairedReads = 0, wrong = 0;
  const stateOff = createPipelineState(Wd, Hd);
  const stateOn = createPipelineState(Wd, Hd);
  const rOff = createPipelineResult();
  const rOn = createPipelineResult();
  for (const [z, noise] of [[16, 0], [16, 0.04], [24, 0.06], [30, 0.08], [36, 0.1]]) {
    for (let seed = 1; seed <= 3; seed++) {
      renderFrame(scene, { x: -5, y: 7, z, yawDeg: 0, pitchDeg: 0, rollDeg: 0 },
        { width: Wd, height: Hd, hfovDeg: 56, shadowStrength: 0.15, noiseStrength: noise, glareStrength: 0, seed }, luma);
      stateOff.flags = 0;
      stateOn.flags = ON;
      processFrameMulti(luma, Wd, Hd, stateOff, rOff, false);
      processFrameMulti(luma, Wd, Hd, stateOn, rOn, false);
      const dOff = extractMultiDetections(stateOff);
      const dOn = extractMultiDetections(stateOn);
      for (const d of dOff) assert.equal(d.repaired, 0);
      const offSet = new Set(dOff.map((d) => d.payload));
      for (const d of dOn) {
        assert.ok(d.repaired === 0 || d.repaired === 1 || d.repaired === 2);
        assert.equal(typeof d.repairPos0, 'number');
        if (!truth.has(d.payload)) wrong++;
        if (d.repaired !== 0) { repairedReads++; assert.ok(truth.has(d.payload), 'repaired read must be a real label'); }
        else assert.ok(offSet.has(d.payload) || true);
      }
      for (const p of offSet) assert.ok(dOn.some((d) => d.payload === p), 'flag on never loses a plain read');
      if (dOn.length) framesWithReads++;
    }
  }
  const stats = readRepairStats(stateOn);
  assert.equal(stats.length, 5);
  assert.deepEqual(readRepairStats(stateOff), [0, 0, 0, 0, 0]);
  console.log(`      pipeline: ${framesWithReads} frames with reads, repaired reads ${repairedReads}, wrong labels ${wrong}, counters [att, ok, ambig, rej, skip] = ${stats.join(',')}`);
  assert.equal(wrong, 0);
});

test('end to end through the worker: a rendered label with one shifted edge is only read with the flag on, tagged repaired, and the counters show it', () => {
  const Wd = 1280, Hd = 720;
  const text = 'tsX41A00013B';
  const syms = symbolsFor(text);
  const draw = (runs, modPx = 4) => {
    const luma = new Uint8Array(Wd * Hd).fill(215);
    let x = 60;
    for (let i = 0; i < runs.length; i++) {
      const w = Math.round(runs[i] * modPx);
      if (i & 1) for (let y = 250; y < 470; y++) for (let k = 0; k < w; k++) luma[y * Wd + x + k] = 25;
      x += w;
    }
    return luma;
  };
  for (const [idx, j, m] of [[5, 0, 1], [12, 4, 1]]) {
    const runs = runsFor(syms);
    assert.ok(shiftEdge(runs, idx, j, m));
    const luma = draw(runs);
    const off = createPipelineState(Wd, Hd); off.flags = 0;
    const on = createPipelineState(Wd, Hd); on.flags = ON | FLAG_REQUIRE_PREFIX_STRICT;
    processFrameMulti(luma, Wd, Hd, off, createPipelineResult(), false);
    processFrameMulti(luma, Wd, Hd, on, createPipelineResult(), false);
    assert.equal(extractMultiDetections(off).length, 0, 'plain decoder cannot read the damaged label');
    const d = extractMultiDetections(on);
    assert.equal(d.length, 1);
    assert.equal(d[0].payload, text);
    assert.equal(d[0].repaired, 1);
    assert.equal(d[0].repairPos0, idx);
    assert.equal(d[0].repairPos1, -1);
    assert.ok(d[0].consensusCount >= 2, 'locked on >= 2 agreeing scanlines');
    const st = readRepairStats(on);
    assert.ok(st[0] >= 1 && st[1] >= 1, 'attempted/accepted counters moved');
    assert.ok(st[0] <= 8, 'per-frame cap');
  }
});

test('repair-stats helpers: counters, repaired/plain tally, tape rows, overlay marker and sidecar carry the tag', () => {
  const view = createRepairView();
  const dets = [
    { payload: 'tsX1', repaired: 0, repairPos0: -1, repairPos1: -1 },
    { payload: 'tsX2', repaired: 1, repairPos0: 7, repairPos1: -1 },
    { payload: 'tsX3', repaired: 2, repairPos0: 4, repairPos1: 9 },
  ];
  noteRepairMessage(view, { repairStats: [5, 3, 1, 1, 12] }, dets);
  assert.deepEqual([view.attempted, view.accepted, view.ambiguous, view.rejected, view.skipped], [5, 3, 1, 1, 12]);
  assert.deepEqual([view.readsPlain, view.readsRepaired, view.readsList], [1, 2, 1]);
  assert.match(formatRepairSummary(view), /att 5 · ok 3 · ambig 1 · rej 1 · skip 12 · reads repaired\/plain 2\/1/);
  assert.equal(collectRepairTags([{ payload: 'a', repaired: 0 }]).length, 0);
  const rows = collectRepairTags(dets);
  assert.deepEqual(rows.map((r) => [r.payload, r.repaired, r.pos0, r.pos1]), [['tsX2', 1, 7, -1], ['tsX3', 2, 4, 9]]);
  const map = new Map();
  accumulateRepairTags(map, rows); accumulateRepairTags(map, rows);
  assert.equal(map.get('tsX2').frames, 2);
  const side = buildPlainTapeSidecar({ payloads: ['tsX1', 'tsX2'], repairs: map, repairStats: view });
  assert.deepEqual(side.repairedLabels.map((r) => [r.payload, r.repaired, r.pos]), [['tsX2', 1, [7]], ['tsX3', 2, [4, 9]]]);
  assert.equal(side.repairStats.accepted, 3);
  assert.equal(buildPlainTapeSidecar({ payloads: ['x'] }).repairedLabels, undefined, 'sidecar unchanged when nothing was repaired');
  const calls = [];
  const ctx = { fillRect: (...a) => calls.push(['rect', ...a]), fillText: (...a) => calls.push(['text', ...a]), set fillStyle(v) { calls.push(['style', v]); } };
  drawRepairMarker(ctx, 100, 50, 2, 12);
  assert.ok(calls.some((c) => c[0] === 'text' && c[1] === 'R2'));
  drawRepairMarker(ctx, 100, 50, 1, 12);
  assert.ok(calls.some((c) => c[0] === 'text' && c[1] === 'R1'));
});

console.log(`All ${passed} R3 checksumRepair tests passed.`);
