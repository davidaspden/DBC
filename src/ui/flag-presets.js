/**
 * Flag presets for the shared debug panel (array page).
 *
 * Pure data + pure functions: no DOM, no globals. A preset resolves to the set of
 * flag changes needed from the current state; tape flags (`tapeRecord`, `tapeCompact`)
 * and exclusive gates (`requirePrefixStrict`) are never touched by a preset.
 *
 * Presets:
 *  - baseline: every flag off, including the default-on ones (same as `?flags=none`).
 *  - defaults: the registry defaults (same as the panel's Reset button).
 *  - monday:   defaults + the Speed Plan flags David measures on the floor with flags on.
 *              Edit MONDAY_ON to change the set; nothing else needs to change.
 */

/** Flags a preset must leave alone. */
export const PRESET_SKIP = Object.freeze(['tapeRecord', 'tapeCompact']);

/** Speed Plan flags switched on for the "flags on" sweeps (on top of the registry defaults). */
export const MONDAY_ON = Object.freeze([
  'flowOn', 'flowSeed', 'flowTensorTiles', 'rangeMode', 'predictGuard',
  'skipLocked', 'earlyReject', 'tiltScale', 'checksumRepair',
  'luckyFrames', 'plateSolve', 'bottomRowPass', 'candidateLock', 'overlayPredict',
]);

export const FLAG_PRESETS = Object.freeze([
  { id: 'baseline', label: 'Baseline', title: 'Baseline (all off): every flag off, even the default-on ones' },
  { id: 'defaults', label: 'Defaults', title: 'Registry defaults' },
  { id: 'monday', label: 'Monday on', title: 'Monday flags-on: defaults plus the Speed Plan flags' },
]);

/**
 * Wanted on/off per flag for a preset. Skipped and exclusive flags are omitted.
 * @param {string} id
 * @param {Array<{name:string, default?:boolean, exclusive?:boolean}>} defs
 * @returns {Record<string, boolean> | null} null for an unknown id
 */
export function presetTargets(id, defs) {
  if (id !== 'baseline' && id !== 'defaults' && id !== 'monday') return null;
  const out = {};
  for (let i = 0; i < defs.length; i++) {
    const d = defs[i];
    if (d.exclusive || PRESET_SKIP.indexOf(d.name) >= 0) continue;
    if (id === 'baseline') out[d.name] = false;
    else if (id === 'defaults') out[d.name] = Boolean(d.default);
    else out[d.name] = Boolean(d.default) || MONDAY_ON.indexOf(d.name) >= 0;
  }
  return out;
}

/**
 * Flags whose current state differs from the preset.
 * @param {Record<string, boolean>} targets
 * @param {Array<{name:string, enabled:boolean}>} current
 * @returns {Array<{name:string, enabled:boolean}>}
 */
export function presetChanges(targets, current) {
  const changes = [];
  for (let i = 0; i < current.length; i++) {
    const f = current[i];
    if (Object.prototype.hasOwnProperty.call(targets, f.name) && targets[f.name] !== Boolean(f.enabled)) {
      changes.push({ name: f.name, enabled: targets[f.name] });
    }
  }
  return changes;
}

/** The preset id whose targets equal the current state, or '' when none match. */
export function matchingPreset(defs, current) {
  for (let i = 0; i < FLAG_PRESETS.length; i++) {
    const t = presetTargets(FLAG_PRESETS[i].id, defs);
    if (t && presetChanges(t, current).length === 0) return FLAG_PRESETS[i].id;
  }
  return '';
}
