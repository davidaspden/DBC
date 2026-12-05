/** AS1 (`luckyFrames`): src/array/lucky.js frame deferral and per-box smear ranking. */
import assert from 'node:assert/strict';
import {
  createLuckyState, luckyUpdateRate, luckyFrameDecision, luckyFilterRois,
  LUCKY_MAX_DEFER, LUCKY_MAX_HOPELESS,
} from '../src/array/lucky.js';
import { FLAG_DEFS } from '../src/flags.js';

let passed = 0;
function test(name, fn) { fn(); console.log(`  PASS  ${name}`); passed++; }

test('flag registered, default off', () => {
  const d = FLAG_DEFS.find((f) => f.name === 'luckyFrames');
  assert.ok(d && d.default === false && d.bit === null);
});

test('steady blur above defer threshold is never deferred (no sharper frame predicted)', () => {
  const st = createLuckyState();
  for (let i = 0; i < 20; i++) {
    luckyUpdateRate(st, 40, i * 33);
    assert.equal(luckyFrameDecision(st, 1.6), 0);
  }
});

test('decelerating tilt defers, bounded to LUCKY_MAX_DEFER in a row', () => {
  const st = createLuckyState();
  let run = 0; let maxRun = 0; let deferred = 0;
  for (let i = 0; i < 12; i++) {
    const rate = Math.max(0, 100 - i * 15);
    luckyUpdateRate(st, rate, i * 33);
    const m = rate * 0.024; // 2.4 mod at 100 dps
    const d = luckyFrameDecision(st, m);
    if (d === 1) { run++; deferred++; } else run = 0;
    if (run > maxRun) maxRun = run;
  }
  assert.ok(deferred >= 1);
  assert.ok(maxRun <= LUCKY_MAX_DEFER);
});

test('hopeless frames skipped, but one forced through after LUCKY_MAX_HOPELESS', () => {
  const st = createLuckyState();
  const seq = [];
  for (let i = 0; i < 2 * (LUCKY_MAX_HOPELESS + 1); i++) { luckyUpdateRate(st, 200, i * 33); seq.push(luckyFrameDecision(st, 6)); }
  assert.equal(seq.filter((d) => d === 3).length, 2);
  assert.equal(seq.filter((d) => d === 2).length, 2 * LUCKY_MAX_HOPELESS);
});

test('pan is harmless for ladder boxes, tilt is not; sharpest first; hopeless dropped unless leaving', () => {
  const st = createLuckyState();
  const rects = new Float32Array(16 * 5);
  // three ladder boxes (theta 90): centre, near bottom edge, and a tilted 60 deg box
  const set = (k, cx, cy, w, h, th) => { rects.set([cx, cy, w, h, th], k * 5); };
  const p = { wPanDps: 120, wPitchDps: 0, wRollDps: 0, exposureSec: 1 / 60, focalLengthPx: 3000, frameW: 2160, frameH: 3840, padLen: 1.35, labelModules: 176 };
  set(0, 1080, 1920, 120, 360, 90);
  set(1, 1080, 3700, 120, 360, 90);
  set(2, 600, 1000, 120, 360, 60);
  let n = luckyFilterRois(st, rects, 3, p);
  assert.equal(n, 2, 'tilted box picks up pan smear across its bars and is dropped');
  assert.ok(st.roiBlur[0] < 0.01 && st.roiBlur[1] < 0.01, 'pure pan: ladder boxes ~0 modules');
  p.wPanDps = 0; p.wPitchDps = 6;
  set(0, 1080, 1920, 120, 360, 90);
  set(1, 1080, 3830, 120, 360, 90);
  set(2, 1080, 1000, 240, 720, 90); // bigger label: fewer modules of smear
  n = luckyFilterRois(st, rects, 3, p);
  // 6 dps tilt -> ~5.2 px over 1/60 s; ~3.5 mod (small labels) vs ~1.7 mod (big) -> centre small box hopeless & dropped,
  // bottom one is about to leave the frame so it is kept
  assert.equal(n, 2);
  assert.equal(rects[1], 1000, 'big (sharpest in modules) box first');
  assert.equal(rects[5 + 1], 3830, 'leaving box kept');
  assert.ok(st.roiBlur[0] <= st.roiBlur[1]);
});

console.log(`lucky-frames: ${passed} passed`);
