/**
 * Shared debug panel for index.html and array.html (and optionally ar.html).
 *
 * Collapsible sections with aligned label:value rows, a grouped Flags section
 * (toggles, default / URL / saved badges, warnings, reset-to-defaults),
 * flag-tied live readouts (hidden when the flag is off), and a compact wall
 * matrix for the 4×4 tote array / U-boat grid.
 *
 * DOM is built once at mount. Live updates only write textContent / className
 * on pre-created nodes and should be throttled by the caller (~5 Hz) while
 * the panel is open. No per-frame allocations in the caller hot path: pass a
 * reused snapshot object.
 */

import { FLAG_PRESETS, presetTargets, presetChanges, matchingPreset } from './flag-presets.js';
import {
  FLAG_DEFS,
  FLAG_GROUPS,
  STORAGE_KEY,
  buildFlagSectionModel,
  describe,
  setFlag,
  toWorkerMask,
  resetToDefaults,
} from '../flags.js?v=21';

export const WALL_NORTH_STAR_SEC = 1;
export const WALL_MILESTONE_SEC = 4;
export const WALL_FLOOR_SEC = 8;
export const WALL_TARGET_SEC = WALL_FLOOR_SEC;
export const WALL_STRETCH_SEC = WALL_MILESTONE_SEC;
export const DEBUG_PANEL_STYLE_ID = 'dbc-debug-panel-css';

/** Snapshot cell codes, matching pan-mapper getCellStateSnapshot. */
export const CELL_EMPTY = 0;
export const CELL_READ = 1;
export const CELL_LOW_CONF = 2;
export const CELL_CONFLICT = 3;
export const CELL_MISSING = 4;

export const DEBUG_PANEL_CSS = `
.dbg-panel { display:flex; flex-direction:column; gap:6px; font-size:11px; color:#e2e8f0; font-family:ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; text-align:left; }
.dbg-panel * { box-sizing:border-box; }
.dbg-sec { background:rgba(15,23,42,0.88); border:1px solid rgba(148,163,184,0.22); border-radius:6px; padding:0; }
.dbg-sec > summary { cursor:pointer; list-style:none; display:flex; align-items:center; justify-content:flex-start; gap:8px; padding:6px 8px; font-size:10px; font-weight:700; letter-spacing:0.04em; text-transform:uppercase; color:#7dd3fc; user-select:none; }
.dbg-sec > summary::-webkit-details-marker { display:none; }
.dbg-sec > summary .dbg-v { margin-left:auto; }
.dbg-sec > summary::before { content:'▸'; color:#64748b; width:10px; flex:0 0 auto; }
.dbg-sec[open] > summary::before { content:'▾'; }
.dbg-sec-body { padding:4px 8px 8px; display:flex; flex-direction:column; gap:4px; }
.dbg-kv { display:grid; grid-template-columns:minmax(7.2em, 42%) 1fr; gap:2px 8px; align-items:baseline; }
.dbg-k { color:#94a3b8; font-size:10px; }
.dbg-v { font-variant-numeric:tabular-nums; font-family:ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; color:#f8fafc; text-align:right; word-break:break-word; }
.dbg-v.good { color:#86efac; }
.dbg-v.warn { color:#fbbf24; }
.dbg-v.bad { color:#fca5a5; }
.dbg-v.muted { color:#64748b; }
.dbg-flag-toolbar { display:flex; flex-wrap:wrap; align-items:center; gap:6px; margin:0 0 4px; }
.dbg-flag-toolbar button { flex:0 0 auto; min-height:28px; padding:0 8px; font-size:10px; }
.dbg-presets { display:flex; flex:1 1 100%; gap:0; border:1px solid rgba(148,163,184,0.35); border-radius:8px; overflow:hidden; }
.dbg-presets[hidden] { display:none !important; }
.dbg-presets button { flex:1 1 0; min-height:30px; padding:0 4px; font-size:10px; border:0; border-radius:0; background:rgba(30,41,59,0.92); color:#cbd5e1; }
.dbg-presets button + button { border-left:1px solid rgba(148,163,184,0.25); }
.dbg-presets button.on { background:rgba(14,165,233,0.35); color:#e0f2fe; }
.dbg-flag.on .dbg-flag-name > span:first-child { color:#7dd3fc; font-weight:700; }
.dbg-flag-note, .dbg-flag-hint { color:#94a3b8; font-size:10px; line-height:1.35; }
.dbg-flag-note { color:#fbbf24; }
.dbg-flag-group { border-top:1px solid rgba(148,163,184,0.14); }
.dbg-flag-group > summary { cursor:pointer; list-style:none; padding:5px 0; font-size:10px; font-weight:700; color:#cbd5e1; text-transform:none; letter-spacing:0; display:flex; justify-content:space-between; }
.dbg-flag-group > summary::-webkit-details-marker { display:none; }
.dbg-flag-list { display:flex; flex-direction:column; gap:3px; padding-bottom:6px; }
.dbg-flag { display:grid; grid-template-columns:auto 1fr; gap:2px 6px; align-items:center; font-size:11px; color:#e2e8f0; cursor:pointer; }
.dbg-flag input { margin:0; accent-color:#38bdf8; }
.dbg-flag-name { display:flex; flex-wrap:wrap; align-items:baseline; gap:4px; min-width:0; }
.dbg-flag-name em { font-style:normal; color:#64748b; font-size:9px; }
.dbg-badge { display:inline-block; font-size:8px; font-weight:700; letter-spacing:0.04em; text-transform:uppercase; border-radius:3px; padding:1px 4px; line-height:1.3; }
.dbg-badge-url { background:rgba(56,189,248,0.18); color:#7dd3fc; }
.dbg-badge-saved { background:rgba(167,139,250,0.18); color:#c4b5fd; }
.dbg-badge-def { background:rgba(34,197,94,0.16); color:#86efac; }
.dbg-badge-reload { background:rgba(148,163,184,0.16); color:#94a3b8; }
.dbg-badge-warn { background:rgba(245,158,11,0.2); color:#fbbf24; }
.dbg-wall-meta { display:grid; grid-template-columns:minmax(7.2em, 42%) 1fr; gap:2px 8px; }
.dbg-wall-grid { display:grid; grid-template-columns:repeat(4, minmax(0, 1fr)); gap:3px; margin-top:4px; }
.dbg-wall-cell { min-height:22px; border-radius:3px; display:flex; align-items:center; justify-content:center; font-size:9px; font-variant-numeric:tabular-nums; font-family:ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; border:1px solid rgba(148,163,184,0.25); color:#cbd5e1; background:rgba(15,23,42,0.9); }
.dbg-wall-cell.read { background:rgba(34,197,94,0.28); border-color:#22c55e; color:#bbf7d0; }
.dbg-wall-cell.retrying { background:rgba(245,158,11,0.28); border-color:#f59e0b; color:#fde68a; }
.dbg-wall-cell.missing { background:rgba(51,65,85,0.7); border-color:#475569; color:#94a3b8; }
.dbg-wall-cell.conflict { background:rgba(239,68,68,0.28); border-color:#ef4444; color:#fecaca; }
.dbg-live[hidden], .dbg-sec[hidden], .dbg-wall[hidden], .dbg-wall-cell[hidden], .dbg-flag-note[hidden], .dbg-panel button[hidden] { display:none !important; }
.dbg-slot { margin-top:2px; min-width:0; max-width:100%; overflow-x:hidden; }
.dbg-host { margin-top:6px; background:rgba(9,13,20,0.92); border:1px solid rgba(56,189,248,0.45); border-radius:10px; padding:8px 10px; box-shadow:0 8px 28px rgba(0,0,0,0.55); min-width:0; max-width:100%; overflow-x:hidden; }
.dbg-host > summary { cursor:pointer; list-style:none; display:flex; align-items:center; gap:8px; font-size:10px; font-weight:700; letter-spacing:0.04em; text-transform:uppercase; color:#7dd3fc; padding:2px 0 6px; user-select:none; }
.dbg-host > summary::-webkit-details-marker { display:none; }
.dbg-host > summary::before { content:'▸'; color:#64748b; width:10px; flex:0 0 auto; }
.dbg-host[open] > summary::before { content:'▾'; }
.dbg-host > summary + div { margin-top:4px; max-height:min(52dvh, 480px); overflow-y:auto; overflow-x:hidden; min-width:0; -webkit-overflow-scrolling:touch; }
@media (max-width:480px) {
  .dbg-host .dbg-flag-group > summary { padding:8px 0; font-size:11px; }
  .dbg-host .dbg-flag-list { gap:0; }
  .dbg-host .dbg-flag { min-height:30px; font-size:12px; gap:2px 8px; }
  .dbg-host .dbg-flag input { width:18px; height:18px; }
  .dbg-host .dbg-flag-toolbar button { min-height:34px; font-size:11px; }
}
`;

/**
 * Classify a mapper cell snapshot code into a compact grid status.
 * CONFLICT is kept distinct so a wrong vote is not painted as a clean retry.
 */
export function classifyWallCell(code) {
  const c = code | 0;
  if (c === CELL_READ) return 'read';
  if (c === CELL_LOW_CONF) return 'retrying';
  if (c === CELL_CONFLICT) return 'conflict';
  return 'missing';
}

/**
 * Pure wall-matrix model. `states` is a length rows*cols array / TypedArray of cell codes.
 * `pendingLabels` is optional pre-allocated string array reused by the caller; if omitted
 * a new array is created (tests / infrequent UI path only).
 */
export function buildWallMatrixModel(opts = {}) {
  const rows = Math.max(0, opts.rows | 0);
  const cols = Math.max(0, opts.cols | 0);
  const total = rows * cols;
  const states = opts.states || [];
  let read = 0;
  let retrying = 0;
  let missing = 0;
  let conflict = 0;
  const pending = opts.pendingLabels || [];
  let pendingCount = 0;
  for (let i = 0; i < total; i++) {
    const kind = classifyWallCell(states[i] | 0);
    if (kind === 'read') read++;
    else if (kind === 'retrying') retrying++;
    else if (kind === 'conflict') conflict++;
    else missing++;
    // Missed cells pending re-scan: MISSING (walked past) plus still-empty and low-conf/conflict.
    if (kind !== 'read') {
      const r = (i / cols) | 0;
      const c = i - r * cols;
      const label = `R${r + 1}C${c + 1}`;
      if (pendingCount < pending.length) pending[pendingCount] = label;
      else pending.push(label);
      pendingCount++;
    }
  }
  if (pending.length > pendingCount) pending.length = pendingCount;

  const northStarSec = opts.northStarSec == null ? WALL_NORTH_STAR_SEC : Number(opts.northStarSec);
  const milestoneSec = opts.milestoneSec == null
    ? (opts.stretchSec == null ? WALL_MILESTONE_SEC : Number(opts.stretchSec))
    : Number(opts.milestoneSec);
  const floorSec = opts.floorSec == null
    ? (opts.targetSec == null ? WALL_FLOOR_SEC : Number(opts.targetSec))
    : Number(opts.floorSec);
  const targetSec = floorSec;
  const stretchSec = milestoneSec;
  const nowMs = opts.nowMs == null ? 0 : Number(opts.nowMs);
  const sweepStartMs = opts.sweepStartMs == null || opts.sweepStartMs < 0 ? null : Number(opts.sweepStartMs);
  const completeMs = opts.completeMs == null || opts.completeMs < 0 ? null : Number(opts.completeMs);
  const elapsedMs = sweepStartMs == null ? null : Math.max(0, (completeMs != null ? completeMs : nowMs) - sweepStartMs);
  const finishMs = completeMs != null && sweepStartMs != null ? Math.max(0, completeMs - sweepStartMs) : null;

  let grade = 'idle';
  if (sweepStartMs != null) {
    const cmp = finishMs != null ? finishMs : elapsedMs;
    if (finishMs != null) {
      if (finishMs <= northStarSec * 1000) grade = 'north-star';
      else if (finishMs <= milestoneSec * 1000) grade = 'milestone';
      else if (finishMs <= floorSec * 1000) grade = 'floor';
      else grade = 'over';
    } else if (cmp != null && cmp > floorSec * 1000) {
      grade = 'over';
    } else {
      grade = 'pending';
    }
  }

  return {
    rows,
    cols,
    total,
    read,
    retrying,
    missing,
    conflict,
    pendingCount,
    pendingLabels: pending,
    elapsedMs,
    finishMs,
    northStarSec,
    milestoneSec,
    floorSec,
    targetSec,
    stretchSec,
    grade,
    complete: finishMs != null || (total > 0 && read === total && conflict === 0 && retrying === 0),
  };
}

export function formatMs(ms) {
  if (ms == null || !Number.isFinite(ms)) return '--';
  return `${(ms / 1000).toFixed(2)}s`;
}

export function wallGradeClass(grade) {
  if (grade === 'north-star' || grade === 'milestone' || grade === 'floor' || grade === 'stretch' || grade === 'target') return 'good';
  if (grade === 'over') return 'bad';
  if (grade === 'pending') return 'warn';
  return 'muted';
}

function el(doc, tag, props = {}, kids = []) {
  const e = doc.createElement(tag);
  for (const k of Object.keys(props)) {
    if (k === 'style') e.style.cssText = props[k];
    else if (k === 'text') e.textContent = props[k];
    else if (k === 'className') e.className = props[k];
    else if (k === 'attrs') {
      const a = props[k];
      for (const n of Object.keys(a)) e.setAttribute(n, a[n]);
    } else e[k] = props[k];
  }
  for (let i = 0; i < kids.length; i++) e.appendChild(kids[i]);
  return e;
}

export function ensureDebugPanelStyles(doc) {
  if (!doc || !doc.head) return null;
  let node = doc.getElementById(DEBUG_PANEL_STYLE_ID);
  if (node) return node;
  node = doc.createElement('style');
  node.id = DEBUG_PANEL_STYLE_ID;
  node.textContent = DEBUG_PANEL_CSS;
  doc.head.appendChild(node);
  return node;
}

function setText(node, value) {
  if (!node) return;
  const s = value == null ? '' : String(value);
  if (node.textContent !== s) node.textContent = s;
}

function badgeFor(doc, f) {
  const bits = [];
  if (f.source === 'url') bits.push(el(doc, 'span', { className: 'dbg-badge dbg-badge-url', text: 'URL' }));
  else if (f.source === 'storage') bits.push(el(doc, 'span', { className: 'dbg-badge dbg-badge-saved', text: 'saved' }));
  if (f.default) bits.push(el(doc, 'span', { className: 'dbg-badge dbg-badge-def', text: 'default on' }));
  if (f.reload) bits.push(el(doc, 'span', { className: 'dbg-badge dbg-badge-reload', text: 'reload' }));
  if (f.warn) bits.push(el(doc, 'span', { className: 'dbg-badge dbg-badge-warn', text: 'hurts' }));
  return bits;
}

function kvRow(doc, key, id) {
  const v = el(doc, 'span', { className: 'dbg-v', attrs: id ? { id } : {} }, []);
  v.textContent = '--';
  const row = { wrap: null, k: el(doc, 'span', { className: 'dbg-k', text: key }), v };
  return row;
}

/**
 * @param {*} container
 * @param {{
 *   document: *,
 *   describeFlags?: Function, setFlag?: Function, toWorkerMask?: Function, resetToDefaults?: Function,
 *   describeSimFlags?: Function, setSimFlag?: Function,
 *   onChange?: (name: string, enabled: boolean, meta: object) => void,
 *   onReset?: () => void,
 *   pipelineSlot?: * | null,
 *   showWall?: boolean,
 *   presets?: boolean,          // show the Baseline / Defaults / Monday-on preset row
 *   onPreset?: (id: string, changes: Array<{name: string, enabled: boolean}>) => void,
 *   summaryEl?: Element,        // optional host <summary> text: flags-on count + matching preset
 *   page?: string
 * }} deps
 */
export function mountDebugPanel(container, deps) {
  const doc = deps.document;
  ensureDebugPanelStyles(doc);
  const describeFlags = deps.describeFlags || describe;
  const setFlagFn = deps.setFlag || setFlag;
  const maskFn = deps.toWorkerMask || toWorkerMask;
  const resetFn = deps.resetToDefaults || resetToDefaults;
  const ui = {};
  const live = {};
  const maxCells = 64;
  const cellNodes = new Array(maxCells);
  const pendingScratch = [];

  const root = el(doc, 'div', { className: 'dbg-panel' });

  // ---- Flags ---------------------------------------------------------------
  const flagsBody = el(doc, 'div', { className: 'dbg-sec-body' });
  ui.mask = el(doc, 'span', { className: 'dbg-v', text: 'mask 0x0' });
  const flagsSec = el(doc, 'details', { className: 'dbg-sec', open: true }, [
    el(doc, 'summary', {}, [el(doc, 'span', { text: 'Flags' }), ui.mask]),
    flagsBody,
  ]);
  ui.reset = el(doc, 'button', { type: 'button', text: 'Reset to defaults' });
  ui.reload = el(doc, 'button', { type: 'button', text: 'Reload to apply', hidden: true });
  ui.hint = el(doc, 'div', { className: 'dbg-flag-hint', text: 'Worker flags apply on the next frame. Flags marked reload need a page reload.' });
  ui.note = el(doc, 'div', { className: 'dbg-flag-note', hidden: true, text: '' });
  ui.presets = el(doc, 'div', { className: 'dbg-presets', hidden: !deps.presets, attrs: { role: 'group', 'aria-label': 'Flag presets' } });
  ui.presetBtns = {};
  for (const pr of FLAG_PRESETS) {
    const b = el(doc, 'button', { type: 'button', text: pr.label, title: pr.title });
    ui.presetBtns[pr.id] = b;
    ui.presets.appendChild(b);
    b.addEventListener('click', () => {
      const changes = presetChanges(presetTargets(pr.id, FLAG_DEFS), describeFlags());
      let needsReload = false;
      const reloadByName = new Map(describeFlags().map((f) => [f.name, Boolean(f.reload)]));
      for (const c of changes) {
        setFlagFn(c.name, c.enabled, true);
        if (reloadByName.get(c.name)) needsReload = true;
      }
      ui.note.hidden = false;
      setText(ui.note, `${pr.title}: ${changes.length} flag${changes.length === 1 ? '' : 's'} changed.${needsReload ? ' Reload to apply the page-level ones.' : ''} URL ?flags= still wins.`);
      if (needsReload) ui.reload.hidden = false;
      if (deps.onPreset) deps.onPreset(pr.id, changes);
      renderFlags();
    });
  }
  flagsBody.appendChild(el(doc, 'div', { className: 'dbg-flag-toolbar' }, [ui.presets, ui.reset, ui.reload]));
  flagsBody.appendChild(ui.hint);
  flagsBody.appendChild(ui.note);
  ui.groupMounts = el(doc, 'div');
  flagsBody.appendChild(ui.groupMounts);

  // ---- Live sections (flag-tied) ------------------------------------------
  function makeLiveSection(id, title, rows) {
    const body = el(doc, 'div', { className: 'dbg-sec-body dbg-kv' });
    const nodes = {};
    for (const r of rows) {
      const row = kvRow(doc, r.label, r.id);
      body.appendChild(row.k);
      body.appendChild(row.v);
      nodes[r.key] = row.v;
    }
    const sec = el(doc, 'details', { className: 'dbg-sec dbg-live', open: true, hidden: true, attrs: { 'data-live': id } }, [
      el(doc, 'summary', {}, [el(doc, 'span', { text: title })]),
      body,
    ]);
    return { sec, nodes };
  }

  live.decode = makeLiveSection('decode', 'Detection / Decode', [
    { key: 'anchor', label: 'decodeAnchor err', id: 'dbg-live-anchor' },
    { key: 'theta', label: 'θ / agree', id: 'dbg-live-theta' },
    { key: 'plate', label: 'plateSolve', id: 'dbg-live-plate' },
    { key: 'repair', label: 'checksumRepair', id: 'dbg-live-repair' },
  ]);
  live.camera = makeLiveSection('camera', 'Camera / Exposure', [
    { key: 'crop', label: 'cropFollowRoi', id: 'dbg-live-crop' },
  ]);
  live.motion = makeLiveSection('motion', 'Motion / Blur', [
    { key: 'blur', label: 'blurGateV2', id: 'dbg-live-blur' },
    { key: 'lucky', label: 'luckyFrames', id: 'dbg-live-lucky' },
  ]);
  live.perf = makeLiveSection('perf', 'Performance / Timing', [
    { key: 'p95', label: 'p95 / lock', id: 'dbg-live-p95' },
    { key: 'ppm', label: 'ppm / speed', id: 'dbg-live-ppm' },
    { key: 'exp', label: 'zoom / exp', id: 'dbg-live-exp' },
  ]);
  live.ar = makeLiveSection('ar', 'AR / Sim', [
    { key: 'track', label: 'arWall state', id: 'dbg-live-track' },
    { key: 'compose', label: 'arCompose', id: 'dbg-live-compose' },
  ]);

  // ---- Wall matrix --------------------------------------------------------
  const wallBody = el(doc, 'div', { className: 'dbg-sec-body' });
  const wallRead = kvRow(doc, 'labels read');
  const wallElapsed = kvRow(doc, 'sweep time');
  const wallFinish = kvRow(doc, 'time to wall');
  const wallPending = kvRow(doc, 'pending re-scan');
  const wallMeta = el(doc, 'div', { className: 'dbg-wall-meta' }, [
    wallRead.k, wallRead.v, wallElapsed.k, wallElapsed.v, wallFinish.k, wallFinish.v, wallPending.k, wallPending.v,
  ]);
  ui.wallGrid = el(doc, 'div', { className: 'dbg-wall-grid', attrs: { 'aria-label': 'Wall cell status' } });
  for (let i = 0; i < maxCells; i++) {
    const cell = el(doc, 'div', { className: 'dbg-wall-cell missing', text: '', hidden: true });
    cell.hidden = true;
    cellNodes[i] = cell;
    ui.wallGrid.appendChild(cell);
  }
  wallBody.appendChild(wallMeta);
  wallBody.appendChild(ui.wallGrid);
  const wallTargetHint = el(doc, 'div', { className: 'dbg-flag-hint', text: `North Star ${WALL_NORTH_STAR_SEC}s · milestone ${WALL_MILESTONE_SEC}s · floor ${WALL_FLOOR_SEC}s` });
  wallBody.appendChild(wallTargetHint);
  ui.wallSec = el(doc, 'details', { className: 'dbg-sec dbg-wall', open: true, hidden: !(deps.showWall) }, [
    el(doc, 'summary', {}, [el(doc, 'span', { text: 'Matrix / Array' })]),
    wallBody,
  ]);
  ui.wallRead = wallRead.v;
  ui.wallElapsed = wallElapsed.v;
  ui.wallFinish = wallFinish.v;
  ui.wallPending = wallPending.v;

  // ---- Pipeline slot (existing canvases) ----------------------------------
  ui.pipelineBody = el(doc, 'div', { className: 'dbg-sec-body dbg-slot' });
  ui.pipelineSec = el(doc, 'details', { className: 'dbg-sec', open: true, hidden: !deps.pipelineSlot }, [
    el(doc, 'summary', {}, [el(doc, 'span', { text: 'Pipeline' })]),
    ui.pipelineBody,
  ]);
  if (deps.pipelineSlot) ui.pipelineBody.appendChild(deps.pipelineSlot);

  // Order: Flags, Matrix, live sections, Pipeline (images last so flags stay on top on a phone)
  root.appendChild(flagsSec);
  root.appendChild(ui.wallSec);
  root.appendChild(live.decode.sec);
  root.appendChild(live.camera.sec);
  root.appendChild(live.motion.sec);
  root.appendChild(live.perf.sec);
  root.appendChild(live.ar.sec);
  root.appendChild(ui.pipelineSec);
  container.appendChild(root);

  function renderFlags() {
    const model = buildFlagSectionModel({
      // Live in-session values (setFlag mutates activeFlags) via describeFlags when available.
      resolved: undefined,
    });
    // Prefer the live describe() list so in-session toggles (not yet in resolveFlags opts) show.
    const liveFlags = describeFlags();
    const byName = new Map(liveFlags.map((f) => [f.name, f]));
    // Rebuild groups from live describe, falling back to the pure model for grouping.
    const grouped = [];
    for (let g = 0; g < model.groups.length; g++) {
      const src = model.groups[g];
      const flags = src.flags.map((f) => byName.get(f.name) || f);
      grouped.push({ id: src.id, title: src.title, flags });
    }
    // Optional sim / AR flags land in the AR / Sim group.
    if (typeof deps.describeSimFlags === 'function') {
      const sims = deps.describeSimFlags();
      let ar = grouped.find((g) => g.id === 'ar');
      if (!ar) {
        ar = { id: 'ar', title: 'AR / Sim', flags: [] };
        grouped.push(ar);
      }
      for (let i = 0; i < sims.length; i++) {
        const f = sims[i];
        ar.flags.push({
          name: f.name,
          item: f.item,
          desc: f.desc,
          enabled: f.enabled,
          default: Boolean(f.default),
          exclusive: false,
          bit: null,
          warn: false,
          reload: true,
          source: f.source || 'default',
          sim: true,
        });
      }
    }

    ui.mask.textContent = `mask 0x${(maskFn() >>> 0).toString(16)}`;
    ui.groupMounts.textContent = '';
    for (const g of grouped) {
      if (!g.flags.length) continue;
      const onCount = g.flags.reduce((n, f) => n + (f.enabled ? 1 : 0), 0);
      const body = el(doc, 'div', { className: 'dbg-flag-list' });
      for (const f of g.flags) {
        const cb = el(doc, 'input', { type: 'checkbox', checked: f.enabled });
        cb.addEventListener('change', () => {
          if (f.sim && typeof deps.setSimFlag === 'function') deps.setSimFlag(f.name, cb.checked, true);
          else setFlagFn(f.name, cb.checked, true);
          const meta = { reload: Boolean(f.reload), sim: Boolean(f.sim), warn: Boolean(f.warn), bit: f.bit };
          if (f.reload) {
            ui.note.hidden = false;
            setText(ui.note, `${f.name} is saved; reload the page to apply it.`);
            ui.reload.hidden = false;
          }
          if (deps.onChange) deps.onChange(f.name, cb.checked, meta);
          renderFlags();
        });
        const nameWrap = el(doc, 'span', { className: 'dbg-flag-name' }, [
          el(doc, 'span', { text: f.name }),
          el(doc, 'em', { text: f.item || '' }),
          ...badgeFor(doc, f),
        ]);
        const lbl = el(doc, 'label', { className: f.enabled ? 'dbg-flag on' : 'dbg-flag', title: `${f.item}: ${f.desc}` }, [cb, nameWrap]);
        body.appendChild(lbl);
      }
      const grp = el(doc, 'details', { className: 'dbg-flag-group', open: onCount > 0 }, [
        el(doc, 'summary', {}, [el(doc, 'span', { text: `${g.title}` }), el(doc, 'em', { text: `${onCount}/${g.flags.length} on` })]),
        body,
      ]);
      ui.groupMounts.appendChild(grp);
    }
    if (deps.presets) {
      const flat = [];
      for (const g of grouped) for (const f of g.flags) if (!f.sim) flat.push(f);
      const cur = matchingPreset(FLAG_DEFS, flat);
      for (const id of Object.keys(ui.presetBtns)) {
        const on = id === cur;
        if (ui.presetBtns[id].classList.contains('on') !== on) ui.presetBtns[id].classList.toggle('on', on);
      }
      if (deps.summaryEl) {
        const nOn = flat.reduce((n, f) => n + (f.enabled ? 1 : 0), 0);
        const pr = FLAG_PRESETS.find((x) => x.id === cur);
        setText(deps.summaryEl, `Flags & debug \u00b7 ${nOn} on${pr ? ' \u00b7 ' + pr.label : ''}`);
      }
    }
    return grouped;
  }

  ui.reset.addEventListener('click', () => {
    resetFn();
    ui.note.hidden = false;
    setText(ui.note, `Cleared ${STORAGE_KEY}. Defaults are back; URL ?flags= still wins. Reload if a reload-marked flag changed.`);
    ui.reload.hidden = false;
    if (deps.onReset) deps.onReset();
    renderFlags();
  });
  ui.reload.addEventListener('click', () => {
    if (typeof location !== 'undefined' && typeof location.reload === 'function') location.reload();
  });

  renderFlags();

  function showSec(entry, on) {
    entry.sec.hidden = !on;
  }

  /**
   * Throttled live update. `snap` is a reused object; missing / off sections are hidden
   * and their values are not required. Call only when the debug view is open.
   *
   * snap.decodeAnchor: { on, errX, errY, errPx }
   * snap.blurGate: { on, modules, dps, warn, skip }
   * snap.plate: { on, stage, locks, rmsPx, pitchPx, assigned, moved, rejected } (AS2 plateSolve)
   * snap.repair: { on, attempted, accepted, ambiguous, rejected, skipped, readsRepaired, readsPlain } (R3 checksumRepair)
   * snap.lucky: { on, decision, sent, deferred, hopeless, forced, roiDropped } (AS1 luckyFrames)
   * snap.cropFollow: { on, x, y, w, h, srcW, srcH }
   * snap.hudStats: { on, p95, lockMs, ppm, speed, zoom, exp }
   * snap.arWall: { on, state }
   * snap.arCompose: { on, composeMs }
   * snap.theta / snap.agree optional (shown with decodeAnchor section if that flag is on, else hidden with it)
   * snap.wall: { visible, rows, cols, states, sweepStartMs, completeMs, nowMs }
   */
  function updateLive(snap) {
    if (!snap) return;
    const da = snap.decodeAnchor;
    const showDecode = !!(da && da.on);
    const ps = snap.plate;
    const showPlate = !!(ps && ps.on);
    const rp = snap.repair;
    const showRepair = !!(rp && rp.on);
    showSec(live.decode, showDecode || showPlate || showRepair);
    if (live.decode.nodes.repair) {
      if (!showRepair) setText(live.decode.nodes.repair, 'off');
      else setText(live.decode.nodes.repair, `att ${rp.attempted | 0} · ok ${rp.accepted | 0} · ambig ${rp.ambiguous | 0} · rej ${rp.rejected | 0} · skip ${rp.skipped | 0} · reads R/plain ${rp.readsRepaired | 0}/${rp.readsPlain | 0}`);
    }
    if (live.decode.nodes.plate) {
      if (!showPlate) setText(live.decode.nodes.plate, 'off');
      else {
        const stg = ['none', 'shift', 'similarity', 'affine'][ps.stage | 0] || 'none';
        setText(live.decode.nodes.plate, `${stg} · ${ps.locks | 0} locks · rms ${Number(ps.rmsPx || 0).toFixed(1)}/${Number(ps.pitchPx || 0).toFixed(0)} px · asg ${ps.assigned | 0} · moved ${ps.moved | 0} · rej ${ps.rejected | 0}`);
      }
    }
    if (showDecode) {
      const errPx = da.errPx != null ? da.errPx : Math.hypot(da.errX || 0, da.errY || 0);
      setText(live.decode.nodes.anchor, `${errPx.toFixed(1)} px  (${(da.errX || 0).toFixed(1)}, ${(da.errY || 0).toFixed(1)})`);
      const th = snap.theta;
      const ag = snap.agree;
      setText(live.decode.nodes.theta, th == null ? '--' : `${Number(th).toFixed(1)}° · ${ag == null ? 0 : ag}x`);
    }

    const crop = snap.cropFollow;
    const showCrop = !!(crop && crop.on);
    showSec(live.camera, showCrop);
    if (showCrop) {
      setText(live.camera.nodes.crop, `${crop.w | 0}×${crop.h | 0} @ ${crop.x | 0},${crop.y | 0}  (src ${crop.srcW | 0}×${crop.srcH | 0})`);
    }

    const blur = snap.blurGate;
    const showBlur = !!(blur && blur.on);
    const lk = snap.lucky;
    const showLucky = !!(lk && lk.on);
    showSec(live.motion, showBlur || showLucky);
    if (live.motion.nodes.lucky) {
      if (!showLucky) setText(live.motion.nodes.lucky, 'off');
      else {
        const d = ['send', 'DEFER', 'SKIP', 'forced'][lk.decision | 0] || 'send';
        setText(live.motion.nodes.lucky, `${d} · sent ${lk.sent | 0} · defer ${lk.deferred | 0} · skip ${lk.hopeless | 0} · forced ${lk.forced | 0} · box drop ${lk.roiDropped | 0}`);
      }
    }
    if (!showBlur && live.motion.nodes.blur) setText(live.motion.nodes.blur, 'off');
    if (showBlur) {
      const gate = blur.skip ? 'SKIP' : (blur.warn ? 'WARN' : 'ok');
      const cls = blur.skip ? 'bad' : (blur.warn ? 'warn' : 'good');
      setText(live.motion.nodes.blur, `${Number(blur.modules || 0).toFixed(2)} mod · ${Number(blur.dps || 0).toFixed(1)} °/s · ${gate}`);
      live.motion.nodes.blur.className = `dbg-v ${cls}`;
    }

    const hs = snap.hudStats;
    const showPerf = !!(hs && hs.on);
    showSec(live.perf, showPerf);
    if (showPerf) {
      const lock = hs.lockMs == null ? '--' : `${Number(hs.lockMs).toFixed(0)}ms`;
      const p95 = hs.p95 == null ? '--' : `${Number(hs.p95).toFixed(1)}ms`;
      setText(live.perf.nodes.p95, `${p95} · ${lock}`);
      const ppm = hs.ppm == null ? '--' : `${Number(hs.ppm).toFixed(2)}ppm`;
      const spd = hs.speed == null ? '--' : String(hs.speed);
      setText(live.perf.nodes.ppm, `${ppm} · ${spd}`);
      const zoom = hs.zoom == null ? 'n/a' : String(hs.zoom);
      const exp = hs.exp == null ? 'auto' : String(hs.exp);
      setText(live.perf.nodes.exp, `${zoom} · ${exp}`);
    }

    const wallF = snap.arWall;
    const cmp = snap.arCompose;
    const showAr = !!((wallF && wallF.on) || (cmp && cmp.on));
    showSec(live.ar, showAr);
    if (showAr) {
      if (wallF && wallF.on) {
        const st = wallF.state || 'LOST';
        setText(live.ar.nodes.track, st);
        live.ar.nodes.track.className = `dbg-v ${st === 'LOCKED' ? 'good' : (st === 'COASTING' ? 'warn' : 'bad')}`;
      } else {
        setText(live.ar.nodes.track, 'off');
        live.ar.nodes.track.className = 'dbg-v muted';
      }
      if (cmp && cmp.on) {
        setText(live.ar.nodes.compose, `${Number(cmp.composeMs || 0).toFixed(2)} ms`);
      } else {
        setText(live.ar.nodes.compose, 'off');
      }
    }

    const wall = snap.wall;
    if (!deps.showWall) {
      if (!ui.wallSec.hidden) ui.wallSec.hidden = true;
    } else if (wall && wall.visible) {
      ui.wallSec.hidden = false;
      const model = buildWallMatrixModel({
        rows: wall.rows,
        cols: wall.cols,
        states: wall.states,
        sweepStartMs: wall.sweepStartMs,
        completeMs: wall.completeMs,
        nowMs: wall.nowMs,
        pendingLabels: pendingScratch,
      });
      const n = model.total;
      ui.wallGrid.style.gridTemplateColumns = `repeat(${Math.max(1, model.cols)}, minmax(0, 1fr))`;
      for (let i = 0; i < maxCells; i++) {
        const node = cellNodes[i];
        if (i >= n) {
          if (!node.hidden) node.hidden = true;
          continue;
        }
        if (node.hidden) node.hidden = false;
        const kind = classifyWallCell(wall.states ? wall.states[i] : 0);
        const cls = `dbg-wall-cell ${kind}`;
        if (node.className !== cls) node.className = cls;
        const r = (i / model.cols) | 0;
        const c = i - r * model.cols;
        const label = `${r + 1}${c + 1}`;
        if (node.textContent !== label) node.textContent = label;
      }
      setText(ui.wallRead, `${model.read} / ${model.total}`);
      ui.wallRead.className = `dbg-v ${model.complete ? 'good' : (model.conflict || model.retrying ? 'warn' : '')}`;
      setText(ui.wallElapsed, formatMs(model.elapsedMs));
      const finishText = model.finishMs != null
        ? `${formatMs(model.finishMs)} (${model.grade})`
        : (model.grade === 'over' ? `${formatMs(model.elapsedMs)} (over ${WALL_FLOOR_SEC}s)` : `-- (North Star ${WALL_NORTH_STAR_SEC}s)`);
      setText(ui.wallFinish, finishText);
      ui.wallFinish.className = `dbg-v ${wallGradeClass(model.grade)}`;
      const pendingText = model.pendingCount ? pendingScratch.slice(0, model.pendingCount).join(' ') : 'none';
      setText(ui.wallPending, pendingText);
    } else if (deps.showWall) {
      ui.wallSec.hidden = false;
    } else {
      ui.wallSec.hidden = true;
    }
  }

  function setWallVisible(on) {
    ui.wallSec.hidden = !deps.showWall || !on;
  }

  return {
    refresh: renderFlags,
    updateLive,
    setWallVisible,
    ui,
    root,
  };
}
