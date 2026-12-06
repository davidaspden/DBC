/**
 * AT5 — Pure plain-tape sidecar builder (`docs/floor-capture-kit.md` §3 / `tools/gate/tape-score.mjs`).
 *
 * Produces JSON compatible with `tools/gate/tape-score.mjs` (`expectedPayloadsFor` / `scoreParsedTape`):
 *   { device, lighting, distanceIn, orientation, labels: [{ payload }], notes, tapeFilename? }
 */

/**
 * Normalizes a list/set of decoded payloads into deduplicated non-empty strings.
 * @param {Iterable<string>|null|undefined} payloads
 * @returns {string[]}
 */
function normalizePayloads(payloads) {
  if (!payloads) return [];
  const seen = new Set();
  const out = [];
  for (const item of payloads) {
    const raw = typeof item === 'string' ? item : (item && typeof item.payload === 'string' ? item.payload : '');
    const p = raw.trim();
    if (!p || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}

/**
 * Pure builder for a plain `.dbct` tape sidecar JSON object.
 *
 * @param {{
 *   payloads?: Iterable<string>,
 *   device?: string,
 *   lighting?: string,
 *   distanceIn?: number|string|null,
 *   orientation?: string,
 *   notes?: string,
 *   tapeFilename?: string,
 * }} [opts]
 */
export function buildPlainTapeSidecar({
  payloads = [],
  device = '',
  lighting = '',
  distanceIn = null,
  orientation = 'ladder',
  notes = '',
  tapeFilename = '',
  repairs = null,
  repairStats = null,
} = {}) {
  const uniquePayloads = normalizePayloads(payloads);
  let dist = null;
  if (distanceIn !== null && distanceIn !== undefined && String(distanceIn).trim() !== '') {
    const n = Number(distanceIn);
    if (Number.isFinite(n) && n > 0) dist = n;
  }

  const orient = orientation && String(orientation).trim() ? String(orientation).trim() : 'ladder';
  const sidecar = {
    device: device ? String(device).trim() : '',
    lighting: lighting ? String(lighting).trim() : '',
    distanceIn: dist,
    orientation: orient,
    labels: uniquePayloads.map((p) => ({ payload: p })),
    notes: notes ? String(notes).trim() : '',
  };

  if (tapeFilename && String(tapeFilename).trim()) {
    sidecar.tapeFilename = String(tapeFilename).trim();
  }
  // R3 (`checksumRepair`): which labels were read via a repair (1 single-erasure / 2 list decode) and the live counters
  if (repairs && repairs.size > 0) {
    sidecar.repairedLabels = [];
    for (const [payload, r] of repairs) {
      sidecar.repairedLabels.push({ payload, repaired: r.repaired, pos: [r.pos0, r.pos1].filter((x) => x >= 0), frames: r.frames });
    }
  }
  if (repairStats) sidecar.repairStats = { ...repairStats };
  return sidecar;
}

/**
 * Triggers a browser download of `<stem>.json` for a built sidecar object.
 * @param {object} sidecar
 * @param {string} filename
 * @returns {boolean}
 */
export function downloadPlainTapeSidecar(sidecar, filename) {
  if (typeof document === 'undefined' || typeof Blob === 'undefined') return false;
  const json = `${JSON.stringify(sidecar, null, 2)}\n`;
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}
