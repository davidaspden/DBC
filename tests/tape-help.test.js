/**
 * AT6 — Unit tests for in-app Tapes & AR help guide (`src/ui/tape-help.js`)
 * and `docs/tape-workflow.md`.
 *   node tests/tape-help.test.js
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mountTapeHelp, TAPE_WORKFLOW_DOC_URL, TAPE_HELP_SUMMARY } from '../src/ui/tape-help.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function createMockDocument() {
  function makeNode(tag) {
    return {
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      style: {},
      attrs: {},
      children: [],
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
      appendChild(child) { this.children.push(child); return child; },
    };
  }
  return {
    createElement(tag) { return makeNode(tag); },
  };
}

function collectText(node) {
  let out = node.textContent || '';
  for (const c of node.children) out += '\n' + collectText(c);
  return out;
}

function findNodes(node, pred, acc = []) {
  if (pred(node)) acc.push(node);
  for (const c of node.children) findNodes(c, pred, acc);
  return acc;
}

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

console.log('Running AT6 tape-help & workflow doc unit tests...');

test('mountTapeHelp renders a collapsed <details> with required commands and GitHub doc link', () => {
  const doc = createMockDocument();
  const root = doc.createElement('div');
  const details = mountTapeHelp(root, { document: doc, page: 'index' });

  assert.ok(details, 'expected details element returned');
  assert.equal(details.tagName, 'DETAILS');
  assert.equal(details.getAttribute('open'), null, 'must be collapsed by default');
  assert.equal(details.getAttribute('data-page'), 'index');
  assert.equal(root.children.length, 1);

  const summaries = findNodes(details, (n) => n.tagName === 'SUMMARY');
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].textContent, TAPE_HELP_SUMMARY);

  const text = collectText(details);
  for (const token of ['?tape=1', 'replay.mjs', 'tape-score.mjs', 'ar-replay.mjs', 'ar-markers.mjs', 'simTapePose']) {
    assert.ok(text.includes(token), `expected tape-help content to contain ${token}`);
  }

  const links = findNodes(details, (n) => n.tagName === 'A');
  assert.ok(links.some((a) => a.getAttribute('href') === TAPE_WORKFLOW_DOC_URL), 'expected GitHub docs/tape-workflow.md link');
});

test('docs/tape-workflow.md exists and documents A/B/C workflows and commands', () => {
  const md = fs.readFileSync(path.join(ROOT, 'docs', 'tape-workflow.md'), 'utf8');
  for (const token of ['?tape=1', 'replay.mjs', 'tape-score.mjs', 'ar-replay.mjs', 'ar-markers.mjs', 'simTapePose']) {
    assert.ok(md.includes(token), `docs/tape-workflow.md missing ${token}`);
  }
});

test('index.html, array.html, and ar.html mount #tape-help-root', () => {
  for (const page of ['index.html', 'array.html', 'ar.html']) {
    const html = fs.readFileSync(path.join(ROOT, page), 'utf8');
    assert.ok(html.includes('id="tape-help-root"'), `${page} missing #tape-help-root`);
  }
});

console.log(`All ${passed} AT6 tape-help tests passed.`);
