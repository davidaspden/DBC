/**
 * TB (`twoBanks`): cross-scanline stitching of a trusted prefix (Start B + tsX ...) and a trusted suffix (... check + Stop).
 *   node tests/two-banks.test.js            (node --expose-gc adds the full-pipeline heap check)
 */
import assert from 'node:assert/strict';
import inspector from 'node:inspector';
import {
  createCode128State, decodeCode128FromRuns, CODE128_PATTERNS,
  twoBanksLineReset, twoBanksResetBanks, twoBanksHarvestRuns, twoBanksStoreLine, twoBanksStoreLineQ16, twoBanksStitch, twoBanksFlush,
  TB_MAX_PER_FRAME, TB_MAX_HARVEST_PER_FRAME, TB_MAX_SCAN_PER_FRAME, TB_MIN_PREFIX,
} from '../src/worker/decoders/code128.js';
import { FLAG_TWO_BANKS, FLAG_GAP_REPAIR, FLAG_CHECKSUM_REPAIR, WORKER_FLAG_BITS } from '../src/worker/flagbits.js';
import { FLAG_DEFS } from '../src/flags.js';
import { MONDAY_ON } from '../src/ui/flag-presets.js';
import { createConsensusState, noteSlotRepairVote, slotLocked, slotEffectiveRepairTag } from '../src/worker/consensus.js';
import { createPipelineState, createPipelineResult, processFrame, processFrameMulti, extractMultiDetections, readTwoBanksStats } from '../src/worker/scanner.worker.js';
import { REPAIR_LABELS } from '../src/util/repair-stats.js';
import { synthesizeFixture } from './harness.js';
import { mulberry, symbolsFor, runsFor } from './helpers/synth-code128.js';

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

const TB = FLAG_TWO_BANKS;
const W = new Int32Array(600);
const B = new Uint8Array(600);
const payloadOf = (st) => String.fromCharCode(...st.payloadBytes.slice(0, st.payloadLen));
const ALNUM = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
const toteId = (rng) => { let t = 'tsX'; while (t.length < 11) t += ALNUM[Math.floor(rng() * 36)]; return t; };

// Module-unit runs (runs[0] = quiet zone, symbol s occupies runs[1 + 6s .. 6 + 6s], Stop after the check).
// Glare saturates to white: the lost runs merge into one wide space so every edge position outside it is preserved.
function keepFront(runs, k) { // symbols 0..k-1 survive; everything after (incl. Stop) is one white run
  const cut = 1 + 6 * k;
  const r = runs.slice(0, cut);
  let w = 0; for (let i = cut; i < runs.length; i++) w += runs[i];
  r[r.length - 1] += w;
  return r;
}
function keepBack(runs, k) { // symbols k.. (and Stop) survive; quiet zone + symbols 0..k-1 are one white run
  const cut = 1 + 6 * k;
  let w = 0; for (let i = 0; i < cut; i++) w += runs[i];
  return [w, ...runs.slice(cut)];
}
function setSymbol(runs, idx, code) { // replace symbol idx by another template (same 11-module width)
  const r = runs.slice();
  for (let k = 0; k < 6; k++) r[1 + 6 * idx + k] = CODE128_PATTERNS[code * 6 + k];
  return r;
}

/** Harvests module runs as one scanline at y = `y` (horizontal, `rev` = sampled right-to-left) into the banks. */
function bankLine(st, lineIdx, runs, { modPx = 3, y = 0, rev = false, jitter = null } = {}) {
  const r = rev ? runs.slice().reverse() : runs;
  const n = r.length;
  let total = 0;
  for (let i = 0; i < n; i++) {
    let v = r[i] * modPx;
    if (jitter) v *= 1 + (jitter() - 0.5) * 0.06;
    W[i] = Math.max(1, Math.round(v * 256));
    B[i] = (rev ? (n - 1 - i) : i) & 1; // bars sit at odd logical indices
    total += W[i];
  }
  twoBanksLineReset(st);
  twoBanksHarvestRuns(W, B, n, st, 0);
  // reversed line: sample 0 sits at the right end of the label and steps leftwards
  if (rev) twoBanksStoreLine(st, lineIdx, total / 256, y, -1, 0);
  else twoBanksStoreLine(st, lineIdx, 0, y, 1, 0);
  twoBanksFlush(st); // lazy banking: bank this line now so tests can inspect it (twoBanksStitch would do it anyway)
}

function fresh(flags = TB) {
  const st = createCode128State();
  st.flags = flags;
  st.tbBudget = 99;
  st.tbHarvestBudget = 999;
  twoBanksResetBanks(st);
  return st;
}

console.log('Running TB twoBanks tests...');

test('flag is registered default-off on worker bit 30, mapped, tagged TB, and not in the Monday preset', () => {
  const def = FLAG_DEFS.find((d) => d.name === 'twoBanks');
  assert.ok(def);
  assert.equal(def.default, false);
  assert.equal(def.item, 'TB');
  assert.equal(def.group, 'decode');
  assert.equal(FLAG_TWO_BANKS, 1 << 30);
  assert.equal(WORKER_FLAG_BITS.twoBanks, FLAG_TWO_BANKS);
  assert.notEqual(FLAG_TWO_BANKS, FLAG_GAP_REPAIR);
  assert.ok(!MONDAY_ON.includes('twoBanks'));
  assert.equal(REPAIR_LABELS[4], 'TB');
});

test('back half lost on line A + front half lost on line B: neither line decodes, the stitch recovers the exact payload', () => {
  const rng = mulberry(11);
  let n = 0, ok = 0;
  for (let t = 0; t < 120; t++) {
    const text = toteId(rng);
    const syms = symbolsFor(text);
    const N = syms.length;
    const runs = runsFor(syms);
    const kA = 5 + Math.floor(rng() * (N - 6));            // line A keeps Start .. kA-1
    // line B keeps kB .. check + Stop; the symbol touching the glare edge on line A is never trusted (its last space
    // merges into the white), so kB <= kA - 1 gives overlap or exact abutment of the TRUSTED symbols
    const kB = 1 + Math.floor(rng() * Math.min(kA - 1, N - 2));
    if (kB < 1 || N - kB < 2) continue;
    const a = keepFront(runs, kA);
    const b = keepBack(runs, kB);
    const st = fresh();
    for (const r of [a, b]) {
      const m = r.length; for (let i = 0; i < m; i++) { W[i] = r[i] * 768; B[i] = i & 1; }
      assert.notEqual(decodeCode128FromRuns(W, B, m, st), 2, 'each half alone must fail');
    }
    const mod = 2 + rng() * 2.5;
    bankLine(st, 2, a, { modPx: mod, y: 10, jitter: mulberry(t) });
    bankLine(st, 6, b, { modPx: mod, y: 22, jitter: mulberry(t + 500) });
    n++;
    if (twoBanksStitch(st) === 1) {
      assert.equal(payloadOf(st), text, 'never a wrong payload');
      assert.equal(st.repaired, 4);
      assert.equal(st.symbolCount, N);
      assert.equal(st.repairPos1, -1);
      ok++;
    }
  }
  console.log(`      ${ok}/${n} half/half pairs stitched (0 wrong)`);
  assert.ok(ok / n >= 0.95, `stitch rate ${ok}/${n}`);
});

test('reversed scanlines are normalised (either line, or both, sampled right-to-left)', () => {
  const rng = mulberry(12);
  for (const [ra, rb] of [[true, false], [false, true], [true, true]]) {
    let ok = 0;
    for (let t = 0; t < 30; t++) {
      const text = toteId(rng);
      const runs = runsFor(symbolsFor(text));
      const st = fresh();
      bankLine(st, 1, keepFront(runs, 9), { rev: ra, y: 0 });
      bankLine(st, 3, keepBack(runs, 7), { rev: rb, y: 8 });
      if (twoBanksStitch(st) === 1 && payloadOf(st) === text) ok++;
    }
    assert.equal(ok, 30, `rev ${ra}/${rb}`);
  }
  // a pair whose logical directions disagree (one line read the other label direction) never pairs
  const runs = runsFor(symbolsFor('tsX07wz7py1'));
  const st = fresh();
  bankLine(st, 1, keepFront(runs, 9), { y: 0 });
  // suffix line placed as if its Stop were on the LEFT of the Start: wrong direction
  twoBanksLineReset(st);
  const r = keepBack(runs, 7).reverse();
  for (let i = 0; i < r.length; i++) { W[i] = r[i] * 768; B[i] = (r.length - 1 - i) & 1; }
  twoBanksHarvestRuns(W, B, r.length, st, 0);
  twoBanksStoreLine(st, 3, 0, 8, 1, 0);
  assert.equal(twoBanksStitch(st), 0);
});

test('overlap disagreement is rejected (and vetoes both banks), never a payload', () => {
  const runs = runsFor(symbolsFor('tsX07wz7py1'));
  // line A trusts 0..7, line B trusts 6..check; B misreads symbol 7 (inside the overlap 6..7) as another template
  const st = fresh();
  bankLine(st, 1, keepFront(runs, 9), { y: 0 });
  bankLine(st, 4, keepBack(setSymbol(runs, 7, 17), 6), { y: 9 });
  assert.equal(twoBanksStitch(st), 0);
  assert.equal(st.tbConflicts, 1);
  assert.equal(st.tbRejected, 1);
  // a third, clean suffix line can not outvote the conflict on the vetoed prefix bank
  bankLine(st, 6, keepBack(runs, 7), { y: 14 });
  assert.equal(twoBanksStitch(st), 0);
});

test('no coverage (2 or more symbols seen by neither line) is rejected; abutting coverage is accepted', () => {
  const runs = runsFor(symbolsFor('tsX41b0ac13'));
  let st = fresh();
  bankLine(st, 1, keepFront(runs, 5), { y: 0 });
  bankLine(st, 4, keepBack(runs, 8), { y: 9 });
  assert.equal(twoBanksStitch(st), 0);
  assert.equal(st.tbRejected, 1);
  st = fresh();
  bankLine(st, 1, keepFront(runs, 8), { y: 0 }); // trusts 0..6
  bankLine(st, 4, keepBack(runs, 7), { y: 9 });  // trusts 7..check
  assert.equal(twoBanksStitch(st), 1, 'exact abutment');
  assert.equal(payloadOf(st), 'tsX41b0ac13');
  // same-line prefix + suffix never pair with each other
  st = fresh();
  twoBanksLineReset(st);
  const one = keepFront(runs, 13).slice(); // full label, but bank it as one line only
  for (let i = 0; i < one.length; i++) { W[i] = one[i] * 768; B[i] = i & 1; }
  twoBanksHarvestRuns(W, B, one.length, st, 0);
  twoBanksStoreLine(st, 2, 0, 0, 1, 0);
  assert.equal(twoBanksStitch(st), 0);
});

test('exactly one missing symbol: solved by Mod-103 only when it is a top-3 template of a line that saw it', () => {
  const text = 'tsX07wz7py1';
  const syms = symbolsFor(text);
  const runs = runsFor(syms);
  const P = 7; // line A trusts Start..6, sees a smeared symbol 7, then glare; line B trusts 8..check
  let found = 0;
  for (const shift of [0.35, 0.45, 0.55, 0.65, 0.75]) {
    for (let j = 0; j < 5 && found === 0; j++) {
      const a = keepFront(runs, P + 2); // symbol P keeps its width (P + 1 touches the glare)
      const base = 1 + 6 * P;
      a[base + j] += shift; a[base + j + 1] -= shift;
      if (a[base + j + 1] <= 0.2) continue;
      const st = fresh();
      bankLine(st, 1, a, { y: 0 });
      bankLine(st, 5, keepBack(runs, P + 1), { y: 12 });
      if (st.tbPreLen[0] !== P || st.tbPreN3[0] === 0) continue; // the smear must stop the trusted run but stay rankable
      const r = twoBanksStitch(st);
      if (r === 1) {
        assert.equal(payloadOf(st), text);
        assert.equal(st.repairPos1, P, 'the solved erasure is reported');
        found++;
      }
    }
  }
  assert.ok(found > 0, 'a smeared symbol inside the top-3 is solved');
  // nobody saw the missing symbol (glare covers it on both lines): never filled blind
  const st = fresh();
  bankLine(st, 1, keepFront(runs, P + 1), { y: 0 }); // trusts 0..P-1, symbol P merges into the glare
  bankLine(st, 5, keepBack(runs, P + 1), { y: 12 });
  assert.equal(st.tbPreLen[0], P);
  assert.equal(st.tbPreN3[0], 0);
  assert.equal(st.tbSufN3[0], 0);
  assert.equal(twoBanksStitch(st), 0);
});

test('ambiguity: two different stitched payloads that both pass Mod-103 + tsX are both rejected', () => {
  const text = 'tsX0000k7py';
  const X = symbolsFor(text);
  // Y: same check / suffix, symbols 4 and 5 changed so the weighted sum is unchanged (4*d4 + 5*d5 = 0 mod 103)
  let Y = null;
  for (let d4 = 1; d4 < 103 && !Y; d4++) {
    const d5 = ((-4 * d4 * 62) % 103 + 103) % 103; // 62 = 5^-1 mod 103
    const y = X.slice(); y[4] = (X[4] + d4) % 103; y[5] = (X[5] + d5) % 103;
    const al = (c) => (c >= 16 && c <= 25) || (c >= 33 && c <= 58) || (c >= 65 && c <= 90);
    if (al(y[4]) && al(y[5])) Y = y;
  }
  assert.ok(Y);
  const runsX = runsFor(X);
  const runsY = runsFor(Y);
  const st = fresh();
  bankLine(st, 1, keepFront(runsX, 8), { y: 0 });
  bankLine(st, 2, keepFront(runsY, 8), { y: 5 });
  bankLine(st, 6, keepBack(runsX, 7), { y: 12 });
  assert.equal(twoBanksStitch(st), 0);
  assert.equal(st.tbAmbiguous, 1);
  assert.equal(st.tbAccepted, 0);
});

test('geometry gates: wrong Start..Stop distance or lines too far apart across the axis never pair', () => {
  const runs = runsFor(symbolsFor('tsX07wz7py1'));
  const st = fresh();
  bankLine(st, 1, keepFront(runs, 9), { y: 0 });
  // shift the suffix line 2 symbols along the axis: N would not fit 11N + 13 within tolerance or would change N
  twoBanksLineReset(st);
  const b = keepBack(runs, 7);
  for (let i = 0; i < b.length; i++) { W[i] = b[i] * 768; B[i] = i & 1; }
  twoBanksHarvestRuns(W, B, b.length, st, 0);
  twoBanksStoreLine(st, 3, 6 * 3, 6, 1, 0); // +6 modules (half a symbol): length error 6 > 4.5
  assert.equal(twoBanksStitch(st), 0);
  const st2 = fresh();
  bankLine(st2, 1, keepFront(runs, 9), { y: 0 });
  bankLine(st2, 3, keepBack(runs, 7), { y: 3 * 60 }); // 60 modules across the bars
  assert.equal(twoBanksStitch(st2), 0);
});

test('random clean-template banks (independent streams, geometry forced to fit): inventions stay rare and never lock', () => {
  const rng = mulberry(4242);
  const cs = createConsensusState();
  let attempts = 0, accepted = 0, locks = 0;
  const sym = (c) => { const out = []; for (let k = 0; k < 6; k++) out.push(CODE128_PATTERNS[c * 6 + k]); return out; };
  for (let t = 0; t < 4000; t++) {
    const st = fresh();
    const N = 12 + Math.floor(rng() * 3);
    for (let line = 0; line < 4; line++) {
      const isPre = (line & 1) === 0;
      const r = [10];
      if (isPre) {
        const P = 4 + Math.floor(rng() * (N - 4));
        for (const c of [104, 84, 83, 56]) r.push(...sym(c));
        for (let k = 4; k < P; k++) r.push(...sym(Math.floor(rng() * 103)));
        r[r.length - 1] += 30; // glare after the trusted prefix
      } else {
        const S = 2 + Math.floor(rng() * (N - 3));
        r[0] = 30 + 11 * (N - S);
        for (let k = 0; k < S; k++) r.push(...sym(Math.floor(rng() * 103)));
        r.push(2, 3, 3, 1, 1, 1, 2, 10);
      }
      twoBanksLineReset(st);
      for (let i = 0; i < r.length; i++) { W[i] = r[i] * 768; B[i] = i & 1; }
      twoBanksHarvestRuns(W, B, r.length, st, 0);
      // suffix lines start where a real N-symbol label would put their first kept symbol
      twoBanksStoreLine(st, line, isPre ? 0 : (10 - 30) * 3, line * 4, 1, 0);
    }
    const a0 = st.tbAttempted;
    if (twoBanksStitch(st) === 1) {
      accepted++;
      // every passing pair of this frame as votes on one slot: correlated pairs never lock on their own
      for (let k = 0; k < st.tbOutCount; k++) {
        cs.tbCurMask = (1 << st.tbPreLine[st.tbOutPre[k]]) | (1 << st.tbSufLine[st.tbOutSuf[k]]);
        noteSlotRepairVote(cs, 0, 4, 7, -1, k === 0 ? 1 : 0, 512);
        cs.slotVotes[0] = k + 1;
      }
      if (slotLocked(cs, 0)) locks++;
    }
    attempts += st.tbAttempted - a0;
  }
  console.log(`      ${attempts} random-bank stitch attempts, ${accepted} invented at decoder level (${(100 * accepted / Math.max(1, attempts)).toFixed(2)}%), ${locks} would lock from 2 disjoint invented pairs`);
  assert.ok(attempts > 3000);
  assert.ok(accepted / attempts < 0.01, `invention rate ${accepted}/${attempts}`);
  assert.equal(locks, 0);
});

test('lock gating: a stitch never locks alone or with correlated stitches; plain / R-tag / disjoint-pair support locks it', () => {
  const cs = createConsensusState();
  const vote = (tag, mask, isNew) => {
    cs.tbCurMask = mask;
    noteSlotRepairVote(cs, 0, tag, 7, -1, isNew, 512);
    cs.slotVotes[0] = isNew ? 1 : cs.slotVotes[0] + 1;
  };
  const L = (a, b) => (1 << a) | (1 << b);
  vote(4, L(1, 5), 1);
  assert.equal(slotLocked(cs, 0), false, 'one stitch never locks');
  vote(4, L(1, 6), 0);
  assert.equal(slotLocked(cs, 0), false, 'a second stitch sharing line 1 is correlated');
  vote(4, L(5, 6), 0);
  assert.equal(slotLocked(cs, 0), false, 'still only lines 1, 5, 6');
  vote(4, L(2, 8), 0);
  assert.equal(slotLocked(cs, 0), true, 'a stitch from a disjoint pair of lines is independent support');
  assert.equal(slotEffectiveRepairTag(cs, 0), 4);
  vote(4, L(1, 5), 1); vote(0, 0, 0);
  assert.equal(slotLocked(cs, 0), true, 'stitch + plain read');
  vote(4, L(1, 5), 1); vote(1, 0, 0);
  assert.equal(slotLocked(cs, 0), true, 'stitch + R1 read');
  vote(3, 0, 1); vote(4, L(1, 5), 0);
  assert.equal(slotLocked(cs, 0), true, 'GR fix then stitch support each other');
  vote(4, L(1, 5), 1); vote(3, 0, 0);
  assert.equal(slotLocked(cs, 0), true, 'stitch then GR fix');
  // slots without stitches behave exactly as before
  vote(0, 0, 1); vote(0, 0, 0);
  assert.equal(slotLocked(cs, 0), true);
  assert.equal(cs.slotTbVotes[0], 0);
});

// Full pipeline: a label whose upper scanlines lose the back part and lower scanlines lose the front part to glare
function splitGlare(fx, cutBack, cutFront, vSplit, ramp) {
  const { luma, width, height } = fx;
  const a = fx.angleDeg * Math.PI / 180, ca = Math.cos(a), sa = Math.sin(a);
  const L = fx.totalModules * fx.modulePx, Hh = fx.barHeightPx / 2;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const dx = x - fx.centerX, dy = y - fx.centerY;
    const u = (dx * ca + dy * sa) / L + 0.5, v = (-dx * sa + dy * ca) / Hh;
    if (u < -0.1 || u > 1.1 || v < -1.3 || v > 1.3) continue;
    let g = v < vSplit ? (u - cutBack) / ramp : (cutFront - u) / ramp;
    if (g <= 0) continue; if (g > 1) g = 1;
    const i = y * width + x; luma[i] = Math.round(luma[i] + (255 - luma[i]) * g);
  }
}
const FIX = [];
{
  const rng = mulberry(77);
  for (let t = 0; t < 16; t++) {
    const payload = toteId(rng);
    const angle = Math.floor(rng() * 180);
    const fx = synthesizeFixture({ id: 'tb', seed: 300 + t, symbology: 'CODE_128', subset: 'B', payload, angleDeg: angle, modulePx: 2.4 + rng() * 1.4, barHeightPx: 100 + rng() * 60, noiseSigma: 3, background: 'gradient' });
    const mid = 0.42 + rng() * 0.16, ov = 0.06 + rng() * 0.2;
    splitGlare(fx, mid + ov / 2, mid - ov / 2, -0.2 + rng() * 0.4, 0.05);
    FIX.push(fx);
  }
}
const BASE = FLAG_CHECKSUM_REPAIR;
const detsOf = (st) => extractMultiDetections(st).map((d) => `${d.payload}|${d.repaired}|${d.consensusCount}|${d.roiX.toFixed(3)}|${d.roiY.toFixed(3)}|${d.roiW.toFixed(3)}`);

test('full pipeline on split-glare labels: flag off leaves every counter untouched; flag on rescues some, never a wrong payload', () => {
  const st = createPipelineState(1280, 720);
  const res = createPipelineResult();
  let offOk = 0, onOk = 0, wrong = 0, tbReads = 0;
  for (const fx of FIX) {
    st.flags = BASE;
    processFrameMulti(fx.luma, fx.width, fx.height, st, res, false);
    const off = extractMultiDetections(st);
    if (off.some((d) => d.payload === fx.payload)) offOk++;
    assert.ok(off.every((d) => d.repaired !== 4));
    st.flags = BASE | TB;
    processFrameMulti(fx.luma, fx.width, fx.height, st, res, false);
    const on = extractMultiDetections(st);
    if (on.some((d) => d.payload === fx.payload)) onOk++;
    for (const d of on) { if (d.payload !== fx.payload) wrong++; if (d.repaired === 4) tbReads++; }
  }
  const fresh2 = createPipelineState(1280, 720);
  fresh2.flags = BASE;
  for (const fx of FIX) processFrameMulti(fx.luma, fx.width, fx.height, fresh2, res, false);
  assert.deepEqual(readTwoBanksStats(fresh2), new Array(16).fill(0), 'flag off: no TB work at all');
  console.log(`      ${FIX.length} split-glare labels: flag off ${offOk} read, flag on ${onOk} read (${tbReads} tagged TB), ${wrong} wrong`);
  assert.equal(wrong, 0);
  assert.ok(onOk >= offOk);
  assert.ok(tbReads > 0, 'at least one stitched read locks');
});

test('flag on is bit-identical wherever the plain path already locks (clean labels)', () => {
  const st = createPipelineState(1280, 720);
  const res = createPipelineResult();
  const rng = mulberry(5);
  for (let t = 0; t < 8; t++) {
    const fx = synthesizeFixture({ id: 'c', seed: 900 + t, symbology: 'CODE_128', subset: 'B', payload: toteId(rng), angleDeg: Math.floor(rng() * 180), modulePx: 2.6 + rng(), barHeightPx: 120, noiseSigma: 3, background: 'gradient' });
    st.flags = BASE;
    processFrameMulti(fx.luma, fx.width, fx.height, st, res, false);
    const a = detsOf(st);
    st.flags = BASE | TB;
    processFrameMulti(fx.luma, fx.width, fx.height, st, res, false);
    assert.deepEqual(detsOf(st), a);
    assert.ok(a.some((x) => x.startsWith(fx.payload)));
  }
});

test(`per-frame budget: at most TB_MAX_PER_FRAME (${TB_MAX_PER_FRAME}) stitch attempts until reset`, () => {
  const runs = runsFor(symbolsFor('tsX07wz7py1'));
  const st = fresh();
  st.tbBudget = TB_MAX_PER_FRAME;
  bankLine(st, 1, keepFront(runs, 9), { y: 0 });
  bankLine(st, 3, keepBack(runs, 7), { y: 8 });
  let ok = 0;
  for (let k = 0; k < TB_MAX_PER_FRAME + 3; k++) ok += twoBanksStitch(st);
  assert.equal(ok, TB_MAX_PER_FRAME);
  assert.equal(st.tbSkipped, 3);
  assert.ok(TB_MIN_PREFIX === 4);
});

test('no per-frame allocations: harvest + bank + stitch loop does not grow the heap', () => {
  const runs = runsFor(symbolsFor('tsX07wz7py1'));
  const st = fresh();
  // pre-built Q8 scanlines (the decoder API is called with buffers only, like the worker does)
  const lines = [keepFront(runs, 9), keepBack(runs, 7), keepFront(runs, 10).reverse()].map((r, li) => {
    const w = new Int32Array(r.length), b = new Uint8Array(r.length);
    let tot = 0;
    for (let i = 0; i < r.length; i++) { w[i] = r[i] * 768; b[i] = (li === 2 ? r.length - 1 - i : i) & 1; tot += w[i]; }
    return { w, b, n: r.length, x0: li === 2 ? Math.round(tot * 256) : 0, sx: li === 2 ? -65536 : 65536 }; // geometry as Q16 ints, like the scanline plan
  });
  const L0 = lines[0], L1 = lines[1], L2 = lines[2];
  const loop = (n) => {
    for (let k = 0; k < n; k++) {
      st.tbBudget = 9; st.tbHarvestBudget = 99;
      twoBanksResetBanks(st);
      twoBanksLineReset(st); twoBanksHarvestRuns(L0.w, L0.b, L0.n, st, 0); twoBanksStoreLineQ16(st, 1, L0.x0, 0, L0.sx, 0);
      twoBanksLineReset(st); twoBanksHarvestRuns(L1.w, L1.b, L1.n, st, 0); twoBanksStoreLineQ16(st, 3, L1.x0, 8 * 65536, L1.sx, 0);
      twoBanksLineReset(st); twoBanksHarvestRuns(L2.w, L2.b, L2.n, st, 0); twoBanksStoreLineQ16(st, 5, L2.x0, 16 * 65536, L2.sx, 0);
      twoBanksStitch(st);
    }
  };
  loop(5000); // warm up / optimise
  assert.equal(st.tbAccepted > 0, true);
  const growth = (n) => {
    if (typeof globalThis.gc === 'function') globalThis.gc();
    const before = process.memoryUsage().heapUsed;
    loop(n);
    return process.memoryUsage().heapUsed - before;
  };
  // the JIT keeps compiling / tiering up in the background for a while: wait for two quiet rounds first
  for (let q = 0, quiet = 0; q < 40 && quiet < 2; q++) quiet = growth(4000) < 4096 ? quiet + 1 : 0;
  const g1 = growth(4000);
  const g2 = growth(16000);
  const perFrame = (g2 - g1) / 12000;
  console.log(`      heap growth: ${g1} B over 4000 stitch frames, ${g2} B over 16000 -> ${perFrame.toFixed(3)} B/frame`);
  assert.ok(perFrame < 2, `per-frame heap growth ${perFrame} B`);
  // exact check: V8's sampling heap profiler must attribute no allocation to the decoder over 20000 more stitch frames
  {
    const sess = new inspector.Session();
    sess.connect();
    let prof = null;
    sess.post('HeapProfiler.enable');
    sess.post('HeapProfiler.startSampling', { samplingInterval: 32 });
    loop(20000);
    sess.post('HeapProfiler.stopSampling', (e, r) => { prof = r && r.profile; });
    sess.disconnect();
    assert.ok(prof, 'heap sampling profile available');
    let bytes = 0;
    const walk = (n) => { if (/code128\.js$/.test(n.callFrame.url)) bytes += n.selfSize; for (const c of n.children || []) walk(c); };
    walk(prof.head);
    console.log(`      sampled allocations attributed to code128.js over 20000 stitch frames: ${bytes} B`);
    assert.equal(bytes, 0, 'decoder allocates nothing per frame');
  }
  if (typeof globalThis.gc === 'function') {
    const ps = createPipelineState(1280, 720);
    const res = createPipelineResult();
    ps.flags = BASE | TB;
    const pass = () => {
      globalThis.gc();
      const b0 = process.memoryUsage().heapUsed;
      for (let i = 0; i < 6; i++) for (const fx of FIX.slice(0, 3)) processFrameMulti(fx.luma, fx.width, fx.height, ps, res, false);
      globalThis.gc();
      return process.memoryUsage().heapUsed - b0;
    };
    let g = pass();
    for (let q = 0; q < 12 && g > 4096; q++) g = pass(); // JIT tier-up noise settles after a few rounds
    console.log(`      full pipeline with twoBanks: heap growth over 18 frames ${g} B`);
    assert.ok(g <= 4096, `unexpected pipeline heap growth ${g} B`);
  }
});

// ---- lazy banking -------------------------------------------------------------------------------------------------
/** Defers one scanline's run set exactly like the consensus loop does (no half-decode); `commit` = the line read nothing. */
function deferLine(st, lineIdx, runs, { modPx = 3, y = 0, rev = false, commit = true } = {}) {
  const r = rev ? runs.slice().reverse() : runs;
  const n = r.length;
  let total = 0;
  for (let i = 0; i < n; i++) { W[i] = Math.max(1, Math.round(r[i] * modPx * 256)); B[i] = (rev ? (n - 1 - i) : i) & 1; total += W[i]; }
  twoBanksLineReset(st);
  twoBanksHarvestRuns(W, B, n, st, 0);
  if (!commit) return;
  if (rev) twoBanksStoreLine(st, lineIdx, total / 256, y, -1, 0);
  else twoBanksStoreLine(st, lineIdx, 0, y, 1, 0);
}
const banksOf = (st) => JSON.stringify([st.tbPreCount, st.tbSufCount,
  Array.from(st.tbPreLen.slice(0, st.tbPreCount)), Array.from(st.tbPreSym.slice(0, st.tbPreCount * 16)),
  Array.from(st.tbSufLen.slice(0, st.tbSufCount)), Array.from(st.tbSufSym.slice(0, st.tbSufCount * 16)),
  Array.from(st.tbPreLine.slice(0, st.tbPreCount)), Array.from(st.tbSufLine.slice(0, st.tbSufCount)),
  Array.from(st.tbPreX.slice(0, st.tbPreCount)), Array.from(st.tbSufX.slice(0, st.tbSufCount))]);

test('lazy banking: a detection that reads plainly banks nothing (no half-decode, no pre-check, no banks)', () => {
  const runs = runsFor(symbolsFor('tsX07wz7py1'));
  // (1) consensus-loop shape: every line's first extractor failed (set deferred) but a later extractor read, so the line
  //     is never committed and the next twoBanksLineReset drops it
  const st = fresh();
  for (let l = 0; l < 9; l++) deferLine(st, l, keepFront(runs, 6 + (l % 4)), { y: l * 3, commit: false });
  twoBanksLineReset(st);
  assert.equal(st.tbDeferred, 9);
  assert.equal(st.tbDefCount, 0);
  // (2) lines that read nothing are committed, but the detection then locks (twoBanksStitch is never reached)
  const st2 = fresh();
  for (let l = 0; l < 9; l++) deferLine(st2, l, l & 1 ? keepBack(runs, 7) : keepFront(runs, 9), { y: l * 3 });
  assert.equal(st2.tbDefCommitted, 9);
  twoBanksResetBanks(st2); // the next detection starts
  for (const c of [st, st2]) {
    assert.equal(c.tbHarvested, 0, 'no half-decode');
    assert.equal(c.tbPrechecked, 0, 'no pre-check');
    assert.equal(c.tbPreBanked + c.tbSufBanked, 0, 'no bank entries');
    assert.equal(c.tbPreCount + c.tbSufCount, 0);
  }
  assert.equal(st2.tbDiscarded, 9);
  // (3) the same committed lines DO get half-decoded when the detection ends with no read
  const st3 = fresh();
  for (let l = 0; l < 9; l++) deferLine(st3, l, l & 1 ? keepBack(runs, 7) : keepFront(runs, 9), { y: l * 3 });
  assert.equal(st3.tbHarvested, 0, 'still nothing decoded while deferring');
  twoBanksStitch(st3);
  assert.equal(st3.tbHarvested, 9);
  assert.ok(st3.tbPreBanked > 0 && st3.tbSufBanked > 0);
  // (4) full pipeline: clean labels that read plainly never bank anything with the flag on. (A "merged" cluster, a very
  //     long RoI that may hold several stacked labels, still stitches whatever lines read nothing, so these labels stay
  //     below that size (roiMajorLen <= 360, ~1.4 px modules); the single-label path is checked with the same fixtures.)
  for (const single of [false, true]) {
    const ps = createPipelineState(1280, 720);
    const res = createPipelineResult();
    const rng = mulberry(5);
    ps.flags = BASE | TB;
    let reads = 0;
    for (let t = 0; t < 8; t++) {
      const fx = synthesizeFixture({ id: 'c', seed: 900 + t, symbology: 'CODE_128', subset: 'B', payload: toteId(rng), angleDeg: Math.floor(rng() * 180), modulePx: 1.3 + rng() * 0.15, barHeightPx: 120, noiseSigma: 3, background: 'gradient' });
      if (single) {
        processFrame(fx.luma, fx.width, fx.height, ps, res, false);
        if (res.found === 1 || res.payloadLen > 0) reads++;
      } else {
        processFrameMulti(fx.luma, fx.width, fx.height, ps, res, false);
        if (extractMultiDetections(ps).some((d) => d.payload === fx.payload)) reads++;
      }
    }
    const c = ps.consensus.c128;
    assert.ok(reads >= 7, `clean labels read (${reads}/8, single=${single})`);
    assert.equal(c.tbHarvested + c.tbPrechecked + c.tbPreBanked + c.tbSufBanked + c.tbAttempted, 0, `clean reads cost no banking work (single=${single})`);
  }
});

test('pre-check: lines with no Start B + tsX and no Stop get no bank entry; the pre-check never loses a bank', () => {
  const rng = mulberry(31);
  // (a) pure noise run sets (varied length / widths): never an anchor, never a half-decode
  const st = fresh();
  for (let l = 0; l < 12; l++) {
    const n = 30 + Math.floor(rng() * 90);
    const r = []; for (let i = 0; i < n; i++) r.push(0.5 + rng() * 4);
    deferLine(st, l, r, { y: l * 3 });
  }
  twoBanksFlush(st);
  assert.equal(st.tbPrechecked, 12);
  assert.equal(st.tbNoAnchor, 12);
  assert.equal(st.tbHarvested, 0);
  assert.equal(st.tbPreBanked + st.tbSufBanked, 0);
  // (b) a Start B whose crib is not tsX ("ABCDEFGH123" front half): no prefix anchor, and it has no Stop either
  const other = runsFor(symbolsFor('ABCDEFGH123'));
  const st2 = fresh();
  deferLine(st2, 1, keepFront(other, 9));
  deferLine(st2, 2, keepFront(other, 9), { rev: true });
  twoBanksFlush(st2);
  assert.equal(st2.tbNoAnchor, 2);
  assert.equal(st2.tbHarvested, 0);
  assert.equal(st2.tbPreBanked + st2.tbSufBanked, 0);
  // (c) real halves: the front half anchors a prefix (either direction), the back half anchors a suffix (either direction)
  const runs = runsFor(symbolsFor('tsX07wz7py1'));
  for (const rev of [false, true]) {
    const sa = fresh();
    deferLine(sa, 1, keepFront(runs, 9), { rev });
    twoBanksFlush(sa);
    assert.equal(sa.tbNoAnchor, 0);
    assert.equal(sa.tbHarvested, 1);
    assert.equal(sa.tbPreBanked, 1, `front half (reversed=${rev}) banks a prefix`);
    const sb = fresh();
    deferLine(sb, 1, keepBack(runs, 7), { rev });
    twoBanksFlush(sb);
    assert.equal(sb.tbSufBanked, 1, `back half (reversed=${rev}) banks a suffix`);
  }
  // (d) lossless: over many jittered / damaged / noisy sets the pre-check banks exactly what the full half-decode banks
  let anchored = 0, total = 0;
  for (let t = 0; t < 1200; t++) {
    const text = rng() < 0.7 ? toteId(rng) : 'ZZ' + toteId(rng).slice(2);
    const full = runsFor(symbolsFor(text));
    const kind = Math.floor(rng() * 5);
    let r;
    if (kind === 0) r = keepFront(full, 4 + Math.floor(rng() * 9));
    else if (kind === 1) r = keepBack(full, 1 + Math.floor(rng() * 10));
    else if (kind === 2) r = full.slice();
    else if (kind === 3) { r = []; const n = 25 + Math.floor(rng() * 80); for (let i = 0; i < n; i++) r.push(0.4 + rng() * 5); }
    else { r = full.slice(); const at = 2 + Math.floor(rng() * (r.length - 4)); r[at] += 1.5 + rng() * 2; r[at + 1] = Math.max(0.3, r[at + 1] - 1); } // one smeared edge
    const mod = 2 + rng() * 2.5;
    const lazy = fresh(), eager = fresh();
    const jit = mulberry(t + 7000);
    const amp = [0.12, 0.12, 0.5, 0.9][t & 3]; // mild, then heavy distortion (borderline Start / Stop shapes)
    const jv = []; for (let i = 0; i < r.length; i++) jv.push(1 + (jit() - 0.5) * amp);
    const rr = r.map((v, i) => v * jv[i]);
    const rev = rng() < 0.5;
    deferLine(lazy, 3, rr, { modPx: mod, rev });
    deferLine(eager, 3, rr, { modPx: mod, rev });
    twoBanksFlush(lazy, 0);
    twoBanksFlush(eager, 1);
    assert.equal(banksOf(lazy), banksOf(eager), `case ${t} kind ${kind}: pre-check changed the banks`);
    total++;
    if (lazy.tbNoAnchor === 0 && lazy.tbPrechecked === 1) anchored++;
  }
  assert.ok(anchored > 60 && anchored < total, `property test exercised both outcomes (${anchored}/${total} anchored)`);
});

test('lazy banking caps: half-decodes <= TB_MAX_HARVEST_PER_FRAME, pre-checks <= TB_MAX_SCAN_PER_FRAME, full pools drop (never overflow)', () => {
  const runs = runsFor(symbolsFor('tsX07wz7py1'));
  const st = fresh();
  st.tbHarvestBudget = TB_MAX_HARVEST_PER_FRAME;
  st.tbScanBudget = TB_MAX_SCAN_PER_FRAME;
  for (let d = 0; d < 40; d++) { // 40 detections, each with 12 anchored lines
    twoBanksResetBanks(st);
    for (let l = 0; l < 12; l++) deferLine(st, l, l & 1 ? keepBack(runs, 7) : keepFront(runs, 9), { y: l * 3 });
    twoBanksFlush(st);
  }
  assert.equal(st.tbHarvested, TB_MAX_HARVEST_PER_FRAME);
  assert.ok(st.tbPrechecked <= TB_MAX_SCAN_PER_FRAME);
  // set cap: more run sets than the pool holds are dropped, not overwritten
  const st2 = fresh();
  for (let l = 0; l < 15; l++) for (let k = 0; k < 8; k++) deferLine(st2, l, keepFront(runs, 9 + (k & 1)), { y: l * 3 });
  assert.ok(st2.tbDeferDropped > 0 && st2.tbDefCount <= 96);
  twoBanksFlush(st2);
  assert.ok(st2.tbPreCount <= 16);
});

test('cost: deferring a failed line, pre-checking / half-decoding it and stitching stay in the microsecond range', () => {
  const rng = mulberry(9);
  const cases = [];
  for (let t = 0; t < 60; t++) {
    const runs = runsFor(symbolsFor(toteId(rng)));
    cases.push([keepFront(runs, 6 + (t % 5)), keepBack(runs, 5 + (t % 4))]);
  }
  const noise = [];
  for (let t = 0; t < 60; t++) { const n = 40 + Math.floor(rng() * 60); const r = []; for (let i = 0; i < n; i++) r.push(0.5 + rng() * 4); noise.push(r); }
  const st = fresh();
  const time = (fn) => { const t0 = process.hrtime.bigint(); fn(); return Number(process.hrtime.bigint() - t0) / 1000; };
  const phases = () => {
    let defer = 0, flushA = 0, flushN = 0, stitch = 0, att = 0;
    for (let c = 0; c < cases.length; c++) {
      st.tbBudget = 9; st.tbHarvestBudget = 999; st.tbScanBudget = 999;
      twoBanksResetBanks(st);
      defer += time(() => { for (let l = 0; l < 12; l++) deferLine(st, l, l & 1 ? cases[c][1] : cases[c][0], { y: l * 3, modPx: 3 }); });
      flushA += time(() => twoBanksFlush(st));
      const a0 = st.tbAttempted;
      stitch += time(() => twoBanksStitch(st));
      att += st.tbAttempted - a0;
      twoBanksResetBanks(st);
      defer += time(() => { for (let l = 0; l < 12; l++) deferLine(st, l, noise[(c + l) % 60], { y: l * 3, modPx: 3 }); });
      flushN += time(() => twoBanksFlush(st));
    }
    return { defer: defer / (cases.length * 24), flushA: flushA / (cases.length * 12), flushN: flushN / (cases.length * 12), stitch: stitch / Math.max(1, att) };
  };
  phases(); phases();
  const p = phases();
  console.log(`      per failed line: defer (copy) ~${p.defer.toFixed(2)} us; later, if the detection read nothing: pre-check + half-decode ~${p.flushA.toFixed(2)} us (halves), ~${p.flushN.toFixed(2)} us (no Start/Stop: pre-check only); stitch ~${p.stitch.toFixed(1)} us per attempt`);
  assert.ok(p.defer < 20 && p.flushA < 200 && p.flushN < 200 && p.stitch < 500);
});

console.log(`All ${passed} TB twoBanks tests passed.`);
