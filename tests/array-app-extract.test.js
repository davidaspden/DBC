/**
 * H8 (B0) — Verification that `array.html`'s inline `<script type="module">` was
 * extracted verbatim (with only relative module/worker paths adjusted) into `src/array/app.js`.
 *   node tests/array-app-extract.test.js
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

const html = fs.readFileSync(path.join(rootDir, 'array.html'), 'utf8');
const appPath = path.join(rootDir, 'src', 'array', 'app.js');
const appSrc = fs.readFileSync(appPath, 'utf8');

test('H8 array.html references ./src/array/app.js with no inline module script body', () => {
  assert.match(html, /<script\s+type="module"\s+src="\.\/src\/array\/app\.js(?:\?v=\d+)?"><\/script>/);
  const inlineMatches = html.match(/<script\b[^>]*type="module"[^>]*>([\s\S]*?)<\/script>/g) || [];
  assert.equal(inlineMatches.length, 1);
  assert.equal(inlineMatches[0].replace(/<\/?script[^>]*>/g, '').trim(), '');
});

test('H8 every static import and Worker URL in src/array/app.js resolves to an existing file', () => {
  const importMatches = [...appSrc.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.ok(importMatches.length >= 14, `expected >= 14 imports, got ${importMatches.length}`);
  for (const spec of importMatches) {
    const clean = spec.split('?')[0];
    const resolved = path.resolve(path.dirname(appPath), clean);
    assert.ok(fs.existsSync(resolved), `missing imported module: ${spec} -> ${resolved}`);
  }

  const workerMatches = [...appSrc.matchAll(/new URL\(\s*['"]([^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g)].map((m) => m[1]);
  assert.equal(workerMatches.length, 1, 'expected scanner worker URL');
  const workerPath = path.resolve(path.dirname(appPath), workerMatches[0].split('?')[0]);
  assert.ok(fs.existsSync(workerPath), `missing worker URL target: ${workerPath}`);
});

test('H8 extracted src/array/app.js preserves core array page entrypoints and hooks', () => {
  for (const token of [
    'startCamera',
    'createOrientationTracker',
    'createPanArrayMapper',
    'createSlideWallMapper',
    'createTapeRecorder',
    'applyZeroAtCorner',
    'uiLoop',
  ]) {
    assert.ok(appSrc.includes(token), `expected token ${token} in src/array/app.js`);
  }
});

console.log(`All ${passed} H8 extraction tests passed.`);
