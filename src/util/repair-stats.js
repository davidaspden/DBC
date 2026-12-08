/**
 * R3 (`checksumRepair`) visibility helpers shared by index.html, array.html and the offline tools.
 *
 * Worker result messages carry `repairStats` (cumulative decoder counters `[attempted, accepted, ambiguous,
 * rejected, skipped]`) and every detection carries `repaired` (0 plain, 1 single-erasure solve, 2 list decode)
 * plus `repairPos0/repairPos1` (changed symbol indices, -1 none). Nothing here allocates per frame on the plain path.
 */

export const REPAIR_LABELS = ['', 'R1', 'R2', 'GR', 'TB']; // GR = `gapRepair` (tag 3), TB = `twoBanks` (tag 4)
export const REPAIR_KIND_NAMES = ['plain', 'single-erasure', 'list-decode', 'gap-repair', 'two-banks'];
const NO_REPAIRS = Object.freeze([]);

export function createRepairView() {
  return { attempted: 0, accepted: 0, ambiguous: 0, rejected: 0, skipped: 0, readsRepaired: 0, readsPlain: 0, readsList: 0 };
}

/** Folds one worker result message (+ its detections array) into `view`. */
export function noteRepairMessage(view, msg, dets) {
  const rs = msg && msg.repairStats;
  if (rs) {
    view.attempted = rs[0] | 0;
    view.accepted = rs[1] | 0;
    view.ambiguous = rs[2] | 0;
    view.rejected = rs[3] | 0;
    view.skipped = rs[4] | 0;
  }
  if (!dets) return;
  for (let i = 0; i < dets.length; i++) {
    const t = dets[i].repaired | 0;
    if (t === 0) view.readsPlain++;
    else {
      view.readsRepaired++;
      if (t === 2) view.readsList++;
    }
  }
}

/** Repaired detections of a frame as `{ payload, repaired, pos0, pos1 }` rows (shared empty array when none). */
export function collectRepairTags(dets) {
  if (!dets) return NO_REPAIRS;
  let out = null;
  for (let i = 0; i < dets.length; i++) {
    const d = dets[i];
    if ((d.repaired | 0) === 0 || !d.payload) continue;
    if (out === null) out = [];
    out.push({ payload: d.payload, repaired: d.repaired | 0, pos0: d.repairPos0 | 0, pos1: d.repairPos1 | 0 });
  }
  return out === null ? NO_REPAIRS : out;
}

/** Records tag rows into a payload-keyed Map (tape sidecar), keeping the first tag and counting frames. */
export function accumulateRepairTags(map, rows) {
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const cur = map.get(r.payload);
    if (cur) cur.frames++;
    else map.set(r.payload, { repaired: r.repaired, pos0: r.pos0, pos1: r.pos1, frames: 1 });
  }
}

/** One-line summary used by the debug panel and the CLI tools. */
export function formatRepairSummary(v) {
  return `att ${v.attempted} · ok ${v.accepted} · ambig ${v.ambiguous} · rej ${v.rejected} · skip ${v.skipped} · reads repaired/plain ${v.readsRepaired}/${v.readsPlain}`;
}

/** Small amber "R1"/"R2" badge at the top-right corner (x, y) of a detection box. No allocations. */
export function drawRepairMarker(ctx, x, y, kind, fontPx) {
  const fs = fontPx | 0 || 12;
  const w = fs * 2 + 6;
  const h = fs + 6;
  ctx.fillStyle = '#f59e0b';
  ctx.fillRect(x - w, y - h * 0.5, w, h);
  ctx.fillStyle = '#1c1917';
  ctx.fillText(REPAIR_LABELS[kind] || 'R', x - w + 4, y + fs * 0.35);
}
