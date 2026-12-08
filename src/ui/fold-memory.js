/**
 * Fold memory (`src/ui/fold-memory.js`): remembers which `<details data-remember id="...">` folds the
 * user left open (one `localStorage['dbc.folds']` JSON map) and can close a fold after one of its
 * buttons is tapped (`data-close-on-action`). Event-driven only; nothing runs per frame.
 */

export const FOLD_KEY = 'dbc.folds';

function safeStorage(storage) {
  if (storage) return storage;
  try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch { return null; }
}

function readMap(st) {
  try {
    const raw = st ? st.getItem(FOLD_KEY) : null;
    const m = raw ? JSON.parse(raw) : null;
    return m && typeof m === 'object' ? m : {};
  } catch { return {}; }
}

/**
 * Restores `details.open` from storage (when a saved value exists) and saves every later toggle.
 * @param {HTMLDetailsElement|null} details needs an `id`
 * @param {{ storage?: Storage|null }} [opts]
 * @returns {boolean} true when the fold is now remembered
 */
export function rememberFold(details, opts = {}) {
  if (!details || !details.id || typeof details.addEventListener !== 'function') return false;
  const st = safeStorage(opts.storage);
  if (!st) return false;
  const saved = readMap(st)[details.id];
  if (typeof saved === 'boolean') details.open = saved;
  details.addEventListener('toggle', () => {
    const m = readMap(st);
    m[details.id] = details.open === true;
    try { st.setItem(FOLD_KEY, JSON.stringify(m)); } catch {}
  });
  return true;
}

/** Closes `details` after a tap on any button inside it (so the camera is visible again). */
export function closeFoldOnAction(details) {
  if (!details || typeof details.addEventListener !== 'function') return;
  details.addEventListener('click', (e) => {
    const t = e && e.target;
    if (t && typeof t.closest === 'function' && t.closest('button')) details.open = false;
  });
}

/** Wires every `details[data-remember]` / `[data-close-on-action]` under `root`. */
export function initFolds(root, opts = {}) {
  if (!root || typeof root.querySelectorAll !== 'function') return 0;
  let n = 0;
  root.querySelectorAll('details[data-remember]').forEach((d) => { if (rememberFold(d, opts)) n++; });
  root.querySelectorAll('details[data-close-on-action]').forEach((d) => closeFoldOnAction(d));
  return n;
}
