/**
 * Sweep test for floor tapes (`src/ui/sweep-test.js`), shared by index.html and array.html. DOM-free.
 *
 * One tap on REC records exactly SWEEP_MS, stops itself and saves the .dbct + .json pair (no stop sheet).
 * Runs alternate between two configs, starting with `off`:
 *   off = the debug panel's Baseline preset (every flag off, so worker mask 0 and no main-thread prediction)
 *   mon = the debug panel's Monday preset (registry defaults + MONDAY_ON), nothing else
 * Flags that need a page reload (`reload: true`: fcLabelDefaults, autoDistanceFromLabel), exclusive gates
 * (requirePrefixStrict, which array.html turns on page-wide) and the tape flags are never touched; the
 * sidecar records their real state. Flag changes are in-memory only (`setFlag(..., false)`): nothing is
 * written to localStorage['dbc.flags'], so a reload returns to the saved flags.
 * Files: dbc-<page>-sweep-<off|mon>-<NN>-<YYYYMMDD-HHMMSS>.dbct (+ .json). NN counts per config, so a pair
 * shares its number (off-03 then mon-03); the counters live in localStorage['dbc.sweep'].
 */

import { presetTargets } from './flag-presets.js';

export const SWEEP_MS = 1000;
export const SWEEP_CAPTURE_PRESET = '1080p';
export const SWEEP_CONFIGS = Object.freeze(['off', 'mon']);
const PRESET_OF = Object.freeze({ off: 'baseline', mon: 'monday' });
export const SWEEP_STORAGE_KEY = 'dbc.sweep';

/** The six main-thread prediction flags David asked to see spelled out in every sidecar. */
export const SWEEP_MAIN_FLAGS = Object.freeze(['plateSolve', 'rangeMode', 'predictGuard', 'candidateLock', 'overlayPredict', 'latticePredict']);

function pad2(n) { return String(n).padStart(2, '0'); }

/** `dbc-<page>-sweep-<cfg>-<NN>-YYYYMMDD-HHMMSS` */
export function sweepStem(page, cfg, run, d = new Date()) {
  const ts = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
  return `dbc-${page}-sweep-${cfg}-${pad2(run)}-${ts}`;
}

/**
 * Wanted on/off per flag for a sweep config: the preset targets minus flags that cannot change live.
 * @returns {Record<string, boolean>|null}
 */
export function sweepTargets(cfg, defs) {
  const preset = PRESET_OF[cfg];
  if (!preset) return null;
  const all = presetTargets(preset, defs);
  const out = {};
  for (let i = 0; i < defs.length; i++) {
    const d = defs[i];
    if (d.reload) continue;
    if (Object.prototype.hasOwnProperty.call(all, d.name)) out[d.name] = all[d.name];
  }
  return out;
}

/**
 * Applies a sweep config in memory. `describeFlags()` gives `[{ name, enabled }]`; `onChange(name, enabled)`
 * lets the page apply live side effects (mapper config, overlay predictors...).
 * @returns {Array<{name:string, enabled:boolean}>} the flags that changed
 */
export function applySweepConfig(cfg, { defs, describeFlags, setFlag, onChange = null }) {
  const targets = sweepTargets(cfg, defs);
  if (!targets) return [];
  const changed = [];
  const cur = describeFlags();
  for (let i = 0; i < cur.length; i++) {
    const f = cur[i];
    if (Object.prototype.hasOwnProperty.call(targets, f.name) && targets[f.name] !== Boolean(f.enabled)) {
      setFlag(f.name, targets[f.name], false);
      changed.push({ name: f.name, enabled: targets[f.name] });
      if (onChange) onChange(f.name, targets[f.name]);
    }
  }
  return changed;
}

/** Puts flags back to a snapshot taken with `snapshotFlags` (in memory). */
export function restoreFlags(snapshot, { describeFlags, setFlag, onChange = null }) {
  const cur = describeFlags();
  for (let i = 0; i < cur.length; i++) {
    const f = cur[i];
    if (Object.prototype.hasOwnProperty.call(snapshot, f.name) && snapshot[f.name] !== Boolean(f.enabled)) {
      setFlag(f.name, snapshot[f.name], false);
      if (onChange) onChange(f.name, snapshot[f.name]);
    }
  }
}

/** `{ flagName: boolean }` for every registered flag. */
export function snapshotFlags(describeFlags) {
  const out = {};
  const cur = describeFlags();
  for (let i = 0; i < cur.length; i++) out[cur[i].name] = Boolean(cur[i].enabled);
  return out;
}

/** Alternating run counter, persisted: `{ next: 'off'|'mon', off: n, mon: n }` (n = completed runs). */
export function createSweepCounter(storage = null) {
  let st = null;
  try { st = storage || (typeof localStorage !== 'undefined' ? localStorage : null); } catch { st = null; }
  let s = { next: 'off', off: 0, mon: 0 };
  try {
    const raw = st ? st.getItem(SWEEP_STORAGE_KEY) : null;
    const j = raw ? JSON.parse(raw) : null;
    if (j && (j.next === 'off' || j.next === 'mon')) s = { next: j.next, off: j.off | 0, mon: j.mon | 0 };
  } catch {}
  const save = () => { try { if (st) st.setItem(SWEEP_STORAGE_KEY, JSON.stringify(s)); } catch {} };
  return {
    /** config + 1-based run number of the NEXT run */
    peek: () => ({ cfg: s.next, run: s[s.next] + 1 }),
    /** a run finished and was saved: advance and flip the config */
    complete() { s[s.next] += 1; s.next = s.next === 'off' ? 'mon' : 'off'; save(); },
    reset() { s = { next: 'off', off: 0, mon: 0 }; save(); },
    state: () => ({ ...s }),
  };
}

/** Picks the interesting `track.getSettings()` fields (what exposure / ISO / fps the phone actually used). */
export function cameraSnapshot(track, extra = null) {
  const out = { width: null, height: null, frameRate: null, exposureMode: null, exposureTime: null, iso: null, exposureCompensation: null, focusMode: null, focusDistance: null, zoom: null, whiteBalanceMode: null };
  let s = null;
  try { s = track && typeof track.getSettings === 'function' ? track.getSettings() : null; } catch { s = null; }
  if (s) {
    for (const k of Object.keys(out)) if (s[k] !== undefined && s[k] !== null) out[k] = s[k];
  }
  if (extra && typeof extra === 'object') Object.assign(out, extra);
  return out;
}

/**
 * Sidecar block for one sweep run.
 * @param {{ page:string, cfg:string, run:number, stem:string, flags:Record<string,boolean>, workerMask:number,
 *   fpsRecorded:number|null, fpsLive:number|null, camera:object, reads:number, unique:number, durationMs:number,
 *   frames:number, distanceIn:number|null, autoD?:object|null }} i
 */
export function buildSweepBlock(i) {
  const main = {};
  for (let k = 0; k < SWEEP_MAIN_FLAGS.length; k++) main[SWEEP_MAIN_FLAGS[k]] = Boolean(i.flags[SWEEP_MAIN_FLAGS[k]]);
  return {
    page: i.page,
    config: i.cfg,
    run: i.run,
    preset: PRESET_OF[i.cfg] || null,
    stem: i.stem,
    targetMs: SWEEP_MS,
    durationMs: Math.round(i.durationMs),
    frames: i.frames,
    fpsRecorded: i.fpsRecorded,
    fpsLive: i.fpsLive,
    distanceIn: i.distanceIn,
    resolution: { width: i.camera.width, height: i.camera.height },
    camera: i.camera,
    workerMask: i.workerMask >>> 0,
    workerMaskHex: `0x${(i.workerMask >>> 0).toString(16)}`,
    mainThreadFlags: main,
    flags: { ...i.flags },
    reads: i.reads,
    uniqueIds: i.unique,
    ...(i.autoD ? { autoD: i.autoD } : null),
  };
}

/** One human line for the result strip / copy log. */
export function formatSweepResult(block, payloads = []) {
  const ids = payloads.length ? ` [${payloads.slice(0, 6).map((p) => String(p).slice(-4)).join(' ')}${payloads.length > 6 ? ' …' : ''}]` : '';
  const fps = block.fpsRecorded != null ? `${block.fpsRecorded.toFixed(0)} fps` : '- fps';
  return `${block.config} #${pad2(block.run)} · ${(block.durationMs / 1000).toFixed(1)} s · ${block.frames} fr (${fps}) · ${block.reads} reads · ${block.uniqueIds} unique${ids}`;
}
