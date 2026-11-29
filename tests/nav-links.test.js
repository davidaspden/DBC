/**
 * AT1 — Verify navigation cross-links across all 5 HTML pages and the AR enable button.
 *   node tests/nav-links.test.js
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

function readPage(file) {
  return fs.readFileSync(path.join(ROOT, file), 'utf8');
}

function hasHref(html, href) {
  const escaped = href.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`href=["']${escaped}["']`).test(html);
}

console.log('Running nav-links tests...');

test('index.html links to Array Scan, 3D Sim, AR Wall, and Device check', () => {
  const html = readPage('index.html');
  assert.ok(hasHref(html, './array.html'), 'index.html missing ./array.html');
  assert.ok(hasHref(html, './sim.html'), 'index.html missing ./sim.html');
  assert.ok(hasHref(html, './ar.html?sim=arWall'), 'index.html missing ./ar.html?sim=arWall');
  assert.ok(hasHref(html, './diag.html'), 'index.html missing ./diag.html');
});

test('array.html links to Scanner, 3D Sim, AR Wall, and Device Check', () => {
  const html = readPage('array.html');
  assert.ok(hasHref(html, './index.html'), 'array.html missing ./index.html');
  assert.ok(hasHref(html, './sim.html'), 'array.html missing ./sim.html');
  assert.ok(hasHref(html, './ar.html?sim=arWall'), 'array.html missing ./ar.html?sim=arWall');
  assert.ok(hasHref(html, './diag.html'), 'array.html missing ./diag.html');
});

test('sim.html links to Live Scanner, Array Scan, AR Wall, and Device Check', () => {
  const html = readPage('sim.html');
  assert.ok(hasHref(html, './index.html'), 'sim.html missing ./index.html');
  assert.ok(hasHref(html, './array.html'), 'sim.html missing ./array.html');
  assert.ok(hasHref(html, './ar.html?sim=arWall'), 'sim.html missing ./ar.html?sim=arWall');
  assert.ok(hasHref(html, './diag.html'), 'sim.html missing ./diag.html');
});

test('diag.html links to Scanner and AR Wall', () => {
  const html = readPage('diag.html');
  assert.ok(hasHref(html, './index.html'), 'diag.html missing ./index.html');
  assert.ok(hasHref(html, './ar.html?sim=arWall'), 'diag.html missing ./ar.html?sim=arWall');
});

test('ar.html has top nav links and Enable AR wall mode button inside disabled view', () => {
  const html = readPage('ar.html');
  assert.ok(hasHref(html, './index.html'), 'ar.html missing ./index.html');
  assert.ok(hasHref(html, './array.html'), 'ar.html missing ./array.html');
  assert.ok(hasHref(html, './sim.html'), 'ar.html missing ./sim.html');
  assert.ok(/id=["']btn-enable-ar["']/.test(html), 'ar.html missing #btn-enable-ar');
  assert.ok(html.includes('Enable AR wall mode'), 'ar.html missing Enable AR wall mode label');
  assert.ok(html.includes('AR wall mode is disabled'), 'ar.html must keep AR_DISABLED_MESSAGE text');
});

console.log(`All ${passed} nav-links tests passed.`);
