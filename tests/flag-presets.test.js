/**
 * Flag presets for the array page debug panel (`src/ui/flag-presets.js`).
 *   node tests/flag-presets.test.js
 */
import assert from 'node:assert/strict';
import { FLAG_DEFS } from '../src/flags.js';
import { FLAG_PRESETS, MONDAY_ON, PRESET_SKIP, presetTargets, presetChanges, matchingPreset } from '../src/ui/flag-presets.js';

let passed = 0;
function test(name, fn) { fn(); passed++; console.log(`  PASS  ${name}`); }
const names = new Set(FLAG_DEFS.map((d) => d.name));
const current = (over = {}) => FLAG_DEFS.map((d) => ({ name: d.name, enabled: over[d.name] ?? Boolean(d.default) }));

test('every MONDAY_ON flag exists, is not a warn/exclusive flag, and is off by default', () => {
  for (const n of MONDAY_ON) {
    assert.ok(names.has(n), `unknown flag ${n}`);
    const d = FLAG_DEFS.find((x) => x.name === n);
    assert.ok(!d.warn && !d.exclusive, `${n} must not be a hurts/exclusive flag`);
    assert.equal(Boolean(d.default), false, `${n} should not already be default-on`);
  }
});

test('baseline turns every non-skipped, non-exclusive flag off, defaults included', () => {
  const t = presetTargets('baseline', FLAG_DEFS);
  for (const d of FLAG_DEFS) {
    if (d.exclusive || PRESET_SKIP.includes(d.name)) assert.ok(!(d.name in t), `${d.name} must be untouched`);
    else assert.equal(t[d.name], false, d.name);
  }
  assert.equal(t.decodeAnchor, false);
});

test('defaults and monday targets: monday = defaults + MONDAY_ON, tape flags never touched', () => {
  const dft = presetTargets('defaults', FLAG_DEFS);
  const mon = presetTargets('monday', FLAG_DEFS);
  for (const d of FLAG_DEFS) {
    if (d.exclusive || PRESET_SKIP.includes(d.name)) continue;
    assert.equal(dft[d.name], Boolean(d.default), d.name);
    assert.equal(mon[d.name], Boolean(d.default) || MONDAY_ON.includes(d.name), d.name);
  }
  assert.ok(!('tapeRecord' in mon) && !('tapeCompact' in mon) && !('requirePrefixStrict' in mon));
  assert.equal(presetTargets('nope', FLAG_DEFS), null);
});

test('presetChanges lists only the flags that differ; applying them makes the preset match', () => {
  const cur = current({ tiltScale: true, decodeAnchor: false });
  const changes = presetChanges(presetTargets('baseline', FLAG_DEFS), cur);
  assert.equal(changes.length, cur.filter((f) => f.enabled && !PRESET_SKIP.includes(f.name)).length);
  assert.ok(changes.every((c) => c.enabled === false));
  const applied = cur.map((f) => {
    const c = changes.find((x) => x.name === f.name);
    return c ? { name: f.name, enabled: c.enabled } : f;
  });
  assert.equal(matchingPreset(FLAG_DEFS, applied), 'baseline');
});

test('matchingPreset recognises defaults, monday, and a hand-picked mix as none', () => {
  assert.equal(matchingPreset(FLAG_DEFS, current()), 'defaults');
  const mon = {};
  for (const n of MONDAY_ON) mon[n] = true;
  assert.equal(matchingPreset(FLAG_DEFS, current(mon)), 'monday');
  assert.equal(matchingPreset(FLAG_DEFS, current({ cribMatch: true })), '');
  assert.deepEqual(FLAG_PRESETS.map((p) => p.id), ['baseline', 'defaults', 'monday']);
});

console.log(`flag-presets tests: ${passed} passed`);
