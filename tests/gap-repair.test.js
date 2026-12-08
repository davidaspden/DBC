/**
 * GR (`gapRepair`): bidirectional gap re-segmentation of split / merged / spurious runs.
 *   node tests/gap-repair.test.js            (DBC_GAP_FP_TRIALS=20000 for a deeper FP sweep)
 */
import assert from 'node:assert/strict';
import {
  createCode128State, decodeCode128FromRuns, decodeAllCode128FromRuns, verifyCode128Checksum,
  CODE128_PATTERNS, GAP_MAX_PER_FRAME, GAP_MIN_SYMS, GAP_MAX_SYMS, GAP_MAX_EDITS, GAP_MAX_GAP_SYMS,
} from '../src/worker/decoders/code128.js';
import {
  FLAG_GAP_REPAIR, FLAG_CHECKSUM_REPAIR, FLAG_REQUIRE_PREFIX_STRICT, FLAG_STOP_GUARD, WORKER_FLAG_BITS,
} from '../src/worker/flagbits.js';
import { FLAG_DEFS } from '../src/flags.js';
import { MONDAY_ON } from '../src/ui/flag-presets.js';
import { createConsensusState, noteSlotRepairVote, slotLocked, slotEffectiveRepairTag } from '../src/worker/consensus.js';
import { REPAIR_LABELS } from '../src/util/repair-stats.js';
import { mulberry, symbolsFor, runsFor, toQ8, randomText, corrupt } from './helpers/synth-code128.js';

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

const GR = FLAG_GAP_REPAIR;
const FP_TRIALS = Number(process.env.DBC_GAP_FP_TRIALS) || 4000;
const W = new Int32Array(400);
const B = new Uint8Array(400);
const payloadOf = (st) => String.fromCharCode(...st.payloadBytes.slice(0, st.payloadLen));

function decodeRuns(runs, flags, st, modPx = 3, rng = null, sigma = 0) {
  const n = toQ8(runs, modPx, rng, sigma, W, B);
  st.flags = flags;
  st.gapBudget = 99;
  st.repairBudget = 99;
  return decodeCode128FromRuns(W, B, n, st);
}

// Run-level faults on module-unit run arrays (runs[0] = quiet zone, symbol s occupies runs[1+6s .. 6+6s])
const splitBar = (runs, idx, a) => { const w = runs[idx]; if (w < 3 || a < 1 || a > w - 2) return null; const r = runs.slice(); r.splice(idx, 1, a, 1, w - a - 1); return r; };
const mergeRuns = (runs, idx) => { if (runs[idx + 1] !== 1) return null; const r = runs.slice(); r.splice(idx, 3, runs[idx] + runs[idx + 1] + runs[idx + 2]); return r; };
const thinRun = (runs, idx) => { const w = runs[idx]; if (w < 1) return null; const r = runs.slice(); const a = Math.max(0.4, w * 0.5 - 0.2); r.splice(idx, 1, a, 0.4, w - a); return r; };

console.log('Running GR gapRepair tests...');

test('flag is registered default-off on worker bit 29, mapped, tagged GR, and not in the Monday preset', () => {
  const def = FLAG_DEFS.find((d) => d.name === 'gapRepair');
  assert.ok(def);
  assert.equal(def.default, false);
  assert.equal(def.item, 'GR');
  assert.equal(FLAG_GAP_REPAIR, 1 << 29);
  assert.equal(WORKER_FLAG_BITS.gapRepair, FLAG_GAP_REPAIR);
  assert.ok(!MONDAY_ON.includes('gapRepair'));
  assert.equal(REPAIR_LABELS[3], 'GR');
  assert.ok(GAP_MIN_SYMS <= 13 && GAP_MAX_SYMS >= 14 && GAP_MAX_EDITS === 2 && GAP_MAX_GAP_SYMS === 2);
});

for (const [kind, make] of [['(a) one bar split', (r, i) => splitBar(r, i, 1)], ['(b) two bars merged', mergeRuns], ['(c) spurious thin run', thinRun]]) {
  test(`${kind} near start / middle / end: flag off fails, flag on recovers the true payload (never a wrong one)`, () => {
    const st = createCode128State();
    const rng = mulberry(kind.length * 31);
    const zones = { start: [0, 0, 0], middle: [0, 0, 0], end: [0, 0, 0] }; // [trials, rescued, wrong]
    let plainWrong = 0;
    for (let t = 0; t < 60; t++) {
      const text = t === 0 ? 'tsX41A00013B' : t === 1 ? 'tsX07wz7py1' : randomText(rng, 11 + (t & 1), true);
      const syms = symbolsFor(text);
      const runs = runsFor(syms);
      const nSym = syms.length;
      for (let idx = 7; idx < runs.length - 8; idx++) {
        const r = make(runs, idx);
        if (!r) continue;
        const symIdx = Math.floor((idx - 1) / 6);
        const zone = symIdx <= 3 ? 'start' : symIdx >= nSym - 3 ? 'end' : 'middle';
        const off = decodeRuns(r, FLAG_CHECKSUM_REPAIR, st);
        if (off === 2) { if (payloadOf(st) !== text) plainWrong++; continue; } // pre-existing plain/R3 behaviour, untouched
        assert.equal(st.repaired === 3, false, 'flag off never yields a gap repair');
        zones[zone][0]++;
        const on = decodeRuns(r, FLAG_CHECKSUM_REPAIR | GR, st);
        if (on !== 2) continue;
        assert.equal(st.repaired, 3);
        assert.equal(verifyCode128Checksum(st.symbols, st.symbolCount), 1);
        if (payloadOf(st) === text) {
          zones[zone][1]++;
          assert.ok(st.repairPos0 >= 1 && st.repairPos0 < st.symbolCount, 'repairPos0 names a data/check symbol');
        } else zones[zone][2]++;
      }
    }
    console.log(`      ${kind}: ` + Object.entries(zones).map(([z, [n, ok, bad]]) => `${z} ${ok}/${n} rescued, ${bad} wrong`).join(' | ') + ` (plain path already misread ${plainWrong})`);
    for (const [z, [n, ok, bad]] of Object.entries(zones)) {
      assert.equal(bad, 0, `${z}: wrong payload`);
      assert.ok(n > 0 && ok / n >= 0.7, `${z}: rescue rate ${ok}/${n} too low`);
    }
  });
}

test('recovers under pixel jitter and different module sizes (reversed reading direction too)', () => {
  const st = createCode128State();
  const rng = mulberry(99);
  let n = 0, ok = 0, bad = 0, rev = 0;
  for (let t = 0; t < 400; t++) {
    const text = randomText(rng, 11 + (t & 1), true);
    const runs = runsFor(symbolsFor(text));
    const idx = 7 + Math.floor(rng() * (runs.length - 15));
    let r = (t % 3 === 0 ? splitBar(runs, idx, 1) : t % 3 === 1 ? mergeRuns(runs, idx) : thinRun(runs, idx));
    if (!r) continue;
    if (t & 4) { r = r.slice().reverse(); if (r.length % 2 === 0) continue; }
    const mod = 2 + rng() * 3;
    const seed = Math.floor(rng() * 1e9);
    if (decodeRuns(r, 0, st, mod, mulberry(seed), 0.03) === 2) continue;
    n++;
    if (decodeRuns(r, GR, st, mod, mulberry(seed), 0.03) === 2) {
      if (payloadOf(st) === text) { ok++; if (t & 4) rev++; } else bad++;
    }
  }
  console.log(`      jitter 3%, 2-5 px/module: ${ok}/${n} rescued (${rev} reversed), ${bad} wrong`);
  assert.equal(bad, 0);
  assert.ok(ok / n >= 0.6, `rescue rate ${ok}/${n}`);
  assert.ok(rev > 0);
});

test('flag off is unchanged: no gap counter moves and clean / plain-decodable reads are identical with the flag on', () => {
  const rng = mulberry(7);
  const a = createCode128State();
  const b = createCode128State();
  for (let t = 0; t < 400; t++) {
    const text = randomText(rng, 9 + Math.floor(rng() * 5), (t & 1) === 0);
    const syms = symbolsFor(text);
    const runs = runsFor(syms);
    if (t & 2) corrupt(runs, syms.length, rng, 1, new Set());
    if (t & 4) { const r = splitBar(runs, 7 + Math.floor(rng() * (runs.length - 15)), 1); if (r) runs.splice(0, runs.length, ...r); }
    const seed = Math.floor(rng() * 1e9);
    const r0 = decodeRuns(runs, FLAG_CHECKSUM_REPAIR, a, 3, mulberry(seed), 0.02);
    assert.equal(a.gapAttempted + a.gapAccepted + a.gapRejected + a.gapAmbiguous + a.gapSkipped, 0);
    const r1 = decodeRuns(runs, FLAG_CHECKSUM_REPAIR | GR, b, 3, mulberry(seed), 0.02);
    if (r0 === 2) {
      assert.equal(r1, 2);
      assert.equal(b.repaired === 3, false, 'a read that already decodes is never touched');
      assert.equal(payloadOf(a), payloadOf(b));
      assert.deepEqual([...a.symbols.slice(0, a.symbolCount)], [...b.symbols.slice(0, b.symbolCount)]);
      assert.equal(a.repaired, b.repaired);
    }
  }
});

test('random garbage between Start B + tsX and Stop with a run-count fault never yields an accepted read', () => {
  const rng = mulberry(31337);
  for (const flags of [GR, GR | FLAG_CHECKSUM_REPAIR, GR | FLAG_CHECKSUM_REPAIR | FLAG_STOP_GUARD | FLAG_REQUIRE_PREFIX_STRICT]) {
    const st = createCode128State();
    let accepted = 0, trials = 0;
    for (let t = 0; t < FP_TRIALS; t++) {
      const runs = [10, 2, 1, 1, 2, 1, 4, 1, 2, 4, 1, 1, 2, 1, 1, 4, 2, 1, 2, 3, 3, 1, 1, 2, 1];
      const nRand = 6 * (8 + Math.floor(rng() * 4)) + [-4, -2, 2, 4][Math.floor(rng() * 4)];
      for (let k = 0; k < nRand; k++) runs.push(1 + Math.floor(rng() * 4));
      runs.push(2, 3, 3, 1, 1, 1, 2, 10);
      trials++;
      const r = decodeRuns(runs, flags, st, 2 + rng() * 3, rng, rng() * 0.05);
      if (r === 2 && st.repaired === 3) accepted++;
    }
    console.log(`      garbage flags=0x${(flags >>> 0).toString(16)}: ${trials} trials, ${st.gapAttempted} attempts, ${accepted} accepted`);
    assert.equal(accepted, 0);
  }
});

test(`wrong-payload stress: ${FP_TRIALS} labels x (1-3 run faults + 0-2 edge shifts), 3 scanlines each; nothing wrong is emitted with the lock rule`, () => {
  const rng = mulberry(424242);
  const fault = (runs) => {
    for (let g = 0; g < 50; g++) {
      const idx = 7 + Math.floor(rng() * (runs.length - 15));
      const k = rng();
      if (k < 0.33) { const w = runs[idx]; if (w < 3) continue; const a = 1 + Math.floor(rng() * (w - 2)); runs.splice(idx, 1, a, 1, w - a - 1); return; }
      if (k < 0.66) { runs.splice(idx, 3, runs[idx] + runs[idx + 1] + runs[idx + 2]); return; }
      const w = runs[idx]; const a = rng() * (w - 0.6) + 0.3; runs.splice(idx, 1, a, 0.3 + rng() * 0.5, Math.max(0.2, w - a)); return;
    }
  };
  for (const [name, flags] of [['main', GR | FLAG_CHECKSUM_REPAIR], ['array strict + stopGuard', GR | FLAG_CHECKSUM_REPAIR | FLAG_REQUIRE_PREFIX_STRICT | FLAG_STOP_GUARD]]) {
    const st = createCode128State();
    const cs = createConsensusState();
    let gapReads = 0, gapRight = 0, gapWrong = 0, emitted = 0, emittedWrong = 0, emittedRight = 0;
    for (let t = 0; t < FP_TRIALS; t++) {
      const text = randomText(rng, 9 + Math.floor(rng() * 5), (t & 3) !== 3);
      const syms = symbolsFor(text);
      const mk = () => {
        const r = runsFor(syms);
        const nf = 1 + Math.floor(rng() * 3);
        for (let k = 0; k < nf; k++) fault(r);
        if (rng() < 0.5) corrupt(r, syms.length, rng, 1 + Math.floor(rng() * 2), new Set());
        return r;
      };
      const rA = mk(), rB = mk();
      const reads = [];
      for (const runs of [rA, rB, rA]) { // independent pair (A, B) + fully correlated pair (A, A')
        const res = decodeRuns(runs, flags, st, 2 + rng() * 3, rng, 0.03);
        if (res !== 2) { reads.push(null); continue; }
        const p = payloadOf(st);
        if (st.repaired === 3) { gapReads++; if (p === text) gapRight++; else gapWrong++; }
        reads.push([p, st.repaired, st.repairPos0, st.minConfQ10]);
      }
      const lockOf = (x, y) => {
        if (!x || !y || x[0] !== y[0] || (x[1] !== 3 && y[1] !== 3)) return null;
        noteSlotRepairVote(cs, 0, x[1], x[2], -1, 1, x[3]); cs.slotVotes[0] = 1;
        noteSlotRepairVote(cs, 0, y[1], y[2], -1, 0, y[3]); cs.slotVotes[0] = 2;
        return slotLocked(cs, 0) ? x[0] : null;
      };
      for (const [x, y] of [[reads[0], reads[1]], [reads[0], reads[2]]]) {
        const got = lockOf(x, y);
        if (got === null) continue;
        emitted++;
        if (got === text) emittedRight++; else emittedWrong++;
      }
    }
    console.log(`      ${name}: ${gapReads} gap-repaired reads (${gapRight} right, ${gapWrong} wrong at decoder level), ${emitted} locks involving a gap fix (${emittedRight} right, ${emittedWrong} wrong)`);
    assert.equal(emittedWrong, 0, 'no wrong payload may lock');
    assert.ok(gapRight > 0);
    assert.ok(gapWrong / Math.max(1, gapReads) < 0.03, `decoder-level wrong share ${gapWrong}/${gapReads} must stay small`);
  }
});

test(`invalid-source stress: ${FP_TRIALS} checksum-INVALID tsX streams (clean templates) + a run fault; decoder-level inventions are reported, none lock`, () => {
  const rng = mulberry(8080);
  const st = createCode128State();
  const cs = createConsensusState();
  const runFault = (runs) => {
    for (let g = 0; g < 50; g++) {
      const idx = 7 + Math.floor(rng() * (runs.length - 15));
      if (rng() < 0.5) { const w = runs[idx]; if (w < 3) continue; const a = 1 + Math.floor(rng() * (w - 2)); runs.splice(idx, 1, a, 1, w - a - 1); return; }
      runs.splice(idx, 3, runs[idx] + runs[idx + 1] + runs[idx + 2]); return;
    }
  };
  let sources = 0, attempts = 0, invented = 0, locks = 0;
  for (let t = 0; t < FP_TRIALS; t++) {
    const n = 12 + Math.floor(rng() * 3);
    const syms = [104, 84, 83, 56];
    while (syms.length < n) syms.push(Math.floor(rng() * 103));
    if (verifyCode128Checksum(Uint8Array.from(syms), n) === 1) continue;
    sources++;
    const base = [10];
    for (const c of syms) for (let k = 0; k < 6; k++) base.push(CODE128_PATTERNS[c * 6 + k]);
    base.push(2, 3, 3, 1, 1, 1, 2, 10);
    const rA = base.slice(); runFault(rA);
    const rB = base.slice(); runFault(rB);
    const reads = [];
    for (const runs of [rA, rB, rA]) {
      const a0 = st.gapAttempted;
      const res = decodeRuns(runs, GR | FLAG_CHECKSUM_REPAIR, st, 2 + rng() * 3, rng, 0.02);
      attempts += st.gapAttempted - a0;
      if (res === 2) { invented++; reads.push([payloadOf(st), st.repaired, st.repairPos0, st.minConfQ10]); } else reads.push(null);
    }
    for (const [x, y] of [[reads[0], reads[1]], [reads[0], reads[2]]]) {
      if (!x || !y || x[0] !== y[0]) continue;
      noteSlotRepairVote(cs, 0, x[1], x[2], -1, 1, x[3]); cs.slotVotes[0] = 1;
      noteSlotRepairVote(cs, 0, y[1], y[2], -1, 0, y[3]); cs.slotVotes[0] = 2;
      if (slotLocked(cs, 0)) locks++;
    }
  }
  console.log(`      ${sources} invalid sources, ${attempts} gap attempts, ${invented} invented reads at decoder level (${(100 * invented / Math.max(1, attempts)).toFixed(2)}% per attempt; plain Mod-103 on a random stream is ~0.97%), ${locks} locked`);
  assert.equal(locks, 0, 'an invented read must never lock');
  assert.ok(invented / Math.max(1, attempts) < 0.03);
});

test('consensus lock rule: gap fixes need independent support; repeated same-position gap fixes never lock', () => {
  const cs = createConsensusState();
  const vote = (tag, pos, isNew) => { noteSlotRepairVote(cs, 0, tag, pos, -1, isNew, 900); cs.slotVotes[0] = isNew ? 1 : cs.slotVotes[0] + 1; };
  vote(3, 5, 1); vote(3, 5, 0);
  assert.equal(slotLocked(cs, 0), false, 'same fault on correlated scanlines');
  vote(3, 5, 0);
  assert.equal(slotLocked(cs, 0), false, 'more correlated votes do not help');
  vote(3, 8, 0);
  assert.equal(slotLocked(cs, 0), true, 'a second gap fix at another position is independent support');
  assert.equal(slotEffectiveRepairTag(cs, 0), 3);
  vote(3, 5, 1); vote(0, -1, 0);
  assert.equal(slotLocked(cs, 0), true, 'gap fix + plain read of the same payload');
  vote(3, 5, 1); vote(1, 6, 0);
  assert.equal(slotLocked(cs, 0), true, 'gap fix + R1 read');
  vote(1, 6, 1); vote(3, 5, 0);
  assert.equal(slotLocked(cs, 0), true, 'R1 read then gap fix');
  vote(3, 5, 1);
  assert.equal(slotLocked(cs, 0), false, 'one vote never locks');
  // a slot without gap votes behaves exactly as before
  vote(0, -1, 1); vote(0, -1, 0);
  assert.equal(slotLocked(cs, 0), true);
  assert.equal(cs.slotGapVotes[0], 0);
});

test('multi-hit path banks the gap fix as one tagged hit with a pixel span', () => {
  const st = createCode128State();
  const text = 'tsX41A00013B';
  const r = mergeRuns(runsFor(symbolsFor(text)), 1 + 6 * 7 + 1) || splitBar(runsFor(symbolsFor(text)), 1 + 6 * 7 + 2, 1);
  const n = toQ8(r, 3, null, 0, W, B);
  st.flags = 0;
  assert.equal(decodeAllCode128FromRuns(W, B, n, st), 0);
  st.flags = GR;
  st.gapBudget = 9;
  assert.equal(decodeAllCode128FromRuns(W, B, n, st), 1);
  assert.equal(st.hitRepaired[0], 3);
  assert.equal(String.fromCharCode(...st.hitPayloads.slice(0, st.hitPayloadLens[0])), text);
  assert.ok(st.hitEndPx[0] > st.hitStartPx[0] && st.hitStartPx[0] >= 29);
});

test(`per-frame budget: at most GAP_MAX_PER_FRAME (${GAP_MAX_PER_FRAME}) attempts until the budget is reset`, () => {
  const st = createCode128State();
  const clean = runsFor(symbolsFor('tsX41A00013B'));
  let r = null;
  for (let idx = 1 + 6 * 6; !r; idx++) r = splitBar(clean, idx, 1);
  const n = toQ8(r, 3, null, 0, W, B);
  st.flags = GR;
  st.gapBudget = GAP_MAX_PER_FRAME;
  let ok = 0;
  for (let k = 0; k < GAP_MAX_PER_FRAME + 3; k++) if (decodeCode128FromRuns(W, B, n, st) === 2) ok++;
  assert.equal(ok, GAP_MAX_PER_FRAME);
  assert.equal(st.gapAttempted, GAP_MAX_PER_FRAME);
});

test('cost: average time per gap-repair attempt stays well under a millisecond', () => {
  const st = createCode128State();
  const rng = mulberry(5);
  const cases = [];
  for (let t = 0; t < 300; t++) {
    const runs = runsFor(symbolsFor(randomText(rng, 12, true)));
    const idx = 7 + Math.floor(rng() * (runs.length - 15));
    const r = t % 2 ? splitBar(runs, idx, 1) : mergeRuns(runs, idx);
    if (r) cases.push(r);
  }
  const timeIt = (flags) => {
    const t0 = process.hrtime.bigint();
    for (let rep = 0; rep < 5; rep++) for (const r of cases) decodeRuns(r, flags, st);
    return Number(process.hrtime.bigint() - t0) / 1000 / (5 * cases.length);
  };
  timeIt(0); timeIt(GR);
  const a0 = st.gapAttempted;
  const off = timeIt(0);
  const on = timeIt(GR);
  const att = (st.gapAttempted - a0) / (5 * cases.length);
  console.log(`      plain miss ${off.toFixed(1)} us/scanline, with gapRepair ${on.toFixed(1)} us/scanline (${att.toFixed(2)} attempts each) -> ~${((on - off) / Math.max(att, 1e-9)).toFixed(1)} us per attempt, ${(st.gapCandsTotal / Math.max(1, st.gapAttempted)).toFixed(1)} candidates/attempt`);
  assert.ok(on - off < 1000);
});

console.log(`All ${passed} GR gapRepair tests passed.`);
