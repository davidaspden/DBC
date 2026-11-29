/**
 * Static / synthetic preview on index.html must post toWorkerMask() so default-on
 * decodeAnchor actually runs. Without it the green box and purple scanline sit
 * up-left of the bars on rotated fixtures (cyan GT box is in image space and stays
 * correct). Reproduces c128c_37deg_clean — the 37° Code 128C label in David's shot.
 *
 *   node tests/static-overlay-flags.test.js
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { synthesizeFixture, SYNTHETIC_CODE128_SPECS } from './harness.js';
import {
  createPipelineState,
  createPipelineResult,
  processFrameMulti,
  extractMultiDetections,
} from '../src/worker/scanner.worker.js';
import { FLAG_DECODE_ANCHOR } from '../src/worker/flagbits.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
function test(name, fn) {
  fn();
  console.log(`  PASS  ${name}`);
  passed++;
}

const SPEC = SYNTHETIC_CODE128_SPECS.find((s) => s.id === 'c128c_37deg_clean');

function runFixture(mask) {
  const fx = synthesizeFixture(SPEC);
  const state = createPipelineState(fx.width, fx.height);
  state.flags = mask | 0;
  const result = createPipelineResult();
  for (let k = 0; k < 2; k++) processFrameMulti(fx.luma, fx.width, fx.height, state, result, false);
  const d = extractMultiDetections(state).find((x) => x.payload === SPEC.payload);
  assert.ok(d, 'expected the 37° fixture to decode');
  const gt = fx.bbox;
  return {
    d,
    gt,
    gtCx: (gt.minX + gt.maxX) * 0.5,
    gtCy: (gt.minY + gt.maxY) * 0.5,
    payload: d.payload,
  };
}

test('c128c_37deg_clean (rotated, RoI off origin): flags-off box and scanline sit up-left of the GT bars', () => {
  const { d, gt, gtCx, gtCy } = runFixture(0);
  assert.equal(d.payload, '98765432109876');
  // Same offset David saw: centre ~65 px left and ~48 px up of the label centre,
  // scanline starts left of the first bar and stops short of the last.
  assert.ok(gtCx - d.roiCenterX > 40, `centre should sit left, dx=${d.roiCenterX - gtCx}`);
  assert.ok(gtCy - d.roiCenterY > 30, `centre should sit high, dy=${d.roiCenterY - gtCy}`);
  assert.ok(d.x0 < gt.minX, `scanline start x ${d.x0} should be left of bars minX ${gt.minX}`);
  assert.ok(d.x1 < gt.maxX - 40, `scanline end x ${d.x1} should stop short of bars maxX ${gt.maxX}`);
});

test('decodeAnchor on the same fixture lands the box and scanline on the bars; payload unchanged', () => {
  const off = runFixture(0);
  const on = runFixture(FLAG_DECODE_ANCHOR);
  assert.equal(on.payload, off.payload);
  assert.ok(Math.abs(on.d.roiCenterX - on.gtCx) < 5, `anchored cx ${on.d.roiCenterX} vs ${on.gtCx}`);
  assert.ok(Math.abs(on.d.roiCenterY - on.gtCy) < 5, `anchored cy ${on.d.roiCenterY} vs ${on.gtCy}`);
  assert.ok(on.d.x0 >= on.gt.minX - 20, `anchored scanline start ${on.d.x0} should be on the bars`);
  assert.ok(on.d.x1 <= on.gt.maxX + 20, `anchored scanline end ${on.d.x1} should be on the bars`);
  assert.ok(on.d.roiX >= on.gt.minX - 20);
  assert.ok(on.d.roiY >= on.gt.minY - 20);
});

test('every worker init/frame postMessage in src/main.js includes flags: toWorkerMask()', () => {
  const src = readFileSync(join(ROOT, 'src/main.js'), 'utf8');
  const posts = [];
  const needle = 'postMessage(';
  let from = 0;
  while (from < src.length) {
    const i = src.indexOf(needle, from);
    if (i < 0) break;
    const open = src.indexOf('{', i);
    if (open < 0) break;
    let depth = 0;
    let j = open;
    for (; j < src.length; j++) {
      if (src[j] === '{') depth++;
      else if (src[j] === '}') {
        depth--;
        if (depth === 0) {
          j++;
          break;
        }
      }
    }
    const body = src.slice(open, j);
    if (/type:\s*'init'/.test(body) || /type:\s*'frame'/.test(body)) {
      posts.push({
        line: src.slice(0, i).split('\n').length,
        type: /type:\s*'init'/.test(body) ? 'init' : 'frame',
        hasFlags: /flags:\s*toWorkerMask\(\)/.test(body),
        body,
      });
    }
    from = i + needle.length;
  }
  assert.ok(posts.length >= 8, `expected live + static init/frame posts, got ${posts.length}`);
  const missing = posts.filter((p) => !p.hasFlags);
  assert.equal(
    missing.length,
    0,
    `worker posts missing flags: toWorkerMask(): ${missing.map((p) => `${p.type}@${p.line}`).join(', ')}`
  );
});

console.log(`All ${passed} static overlay flag tests passed.`);
