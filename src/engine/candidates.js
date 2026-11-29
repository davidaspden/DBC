/**
 * P18 (`candidateLock`) - PeerScanner candidate partial-read lock engine.
 *
 * A preloaded list of wanted Code 128 Set B labels lets us lock a label from a partial /
 * checksum-failed read, with a strict zero-false-positive guard. A partial locks ONLY when:
 *   1. the Start code is Start B (104) and it covers >= `minUniqueSymbols` data symbols;
 *   2. its data symbols match the prefix of EXACTLY ONE candidate (ambiguous / near-miss prefixes never lock);
 *   3. a SECOND independent observation (different frame or scanline source) of the same candidate
 *      arrives within `confirmWindowFrames` of the first, OR a full checksum-valid read (`observeFull`).
 * Hot-path `observePartial` is allocation-free and returns numeric status codes.
 */

export const START_B = 104;

export const CAND_UNREAD = 0;
export const CAND_PENDING = 1;
export const CAND_LOCKED_CANDIDATE = 2;
export const CAND_LOCKED = 3;

export const OBS_REJECTED = 0;   // bad start / too short / no candidate matches
export const OBS_AMBIGUOUS = 1;  // prefix matches more than one candidate
export const OBS_PENDING = 2;    // first unique observation recorded
export const OBS_CONFIRMED = 3;  // second independent observation: candidate-locked
export const OBS_ALREADY = 4;    // candidate already locked (candidate-locked or locked)

const STATE_NAMES = ['unread', 'candidate-pending', 'candidate-locked', 'locked'];

/** Set B symbol values for `text`, or null when any char is outside ASCII 32..126. */
function encodeSetB(text) {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 32 || c > 126) return null;
    out[i] = c - 32;
  }
  return out;
}

export function createCandidateLockEngine({ candidates = [], minUniqueSymbols = 6, confirmWindowFrames = 12 } = {}) {
  const names = [];
  const encoded = [];
  const index = new Map();
  let maxLen = 1;
  for (const text of candidates) {
    if (typeof text !== 'string' || index.has(text)) continue;
    const enc = encodeSetB(text);
    if (!enc || enc.length === 0) continue;
    index.set(text, names.length);
    names.push(text);
    encoded.push(enc);
    if (enc.length > maxLen) maxLen = enc.length;
  }
  const n = names.length;
  const candSyms = new Uint8Array(n * maxLen);
  const candLens = new Uint16Array(n);
  for (let i = 0; i < n; i++) {
    candLens[i] = encoded[i].length;
    candSyms.set(encoded[i], i * maxLen);
  }
  const state = new Uint8Array(n);
  const firstFrame = new Int32Array(n);
  const firstSource = new Int32Array(n);
  const minSyms = minUniqueSymbols | 0;
  const window = confirmWindowFrames | 0;

  const engine = {
    candidateCount: n,
    lockedCount: 0,
    candidateLockedCount: 0,
    lastMatchIdx: -1,
    observePartial,
    observeFull,
    getState,
    isAllLocked,
    reset,
  };

  function recount() {
    let l = 0;
    let c = 0;
    for (let i = 0; i < n; i++) {
      if (state[i] === CAND_LOCKED) l++;
      else if (state[i] === CAND_LOCKED_CANDIDATE) c++;
    }
    engine.lockedCount = l;
    engine.candidateLockedCount = c;
  }

  /**
   * @param {Uint8Array} symbols DATA symbol values only (no Start code, no check symbol)
   * @param {number} symCount number of data symbols in `symbols`
   * @param {number} startCode Code 128 start code of the read
   * @param {number} frameId monotonically increasing frame counter
   * @param {number} sourceId scanline / cluster id within the frame (independence key)
   * @returns {number} OBS_* status code (no allocation)
   */
  function observePartial(symbols, symCount, startCode, frameId, sourceId = 0) {
    engine.lastMatchIdx = -1;
    if (startCode !== START_B || symCount < minSyms || symCount < 1) return OBS_REJECTED;
    let matches = 0;
    let which = -1;
    for (let i = 0; i < n; i++) {
      if (candLens[i] < symCount) continue;
      const base = i * maxLen;
      let ok = 1;
      for (let k = 0; k < symCount; k++) {
        if (candSyms[base + k] !== symbols[k]) { ok = 0; break; }
      }
      if (ok === 1) {
        matches++;
        which = i;
        if (matches > 1) return OBS_AMBIGUOUS;
      }
    }
    if (matches !== 1) return OBS_REJECTED;
    engine.lastMatchIdx = which;
    const st = state[which];
    if (st === CAND_LOCKED || st === CAND_LOCKED_CANDIDATE) return OBS_ALREADY;
    if (st === CAND_PENDING) {
      if (frameId - firstFrame[which] > window) {
        // stale first observation: restart the window with this one
        firstFrame[which] = frameId;
        firstSource[which] = sourceId;
        return OBS_PENDING;
      }
      if (frameId !== firstFrame[which] || sourceId !== firstSource[which]) {
        state[which] = CAND_LOCKED_CANDIDATE;
        recount();
        return OBS_CONFIRMED;
      }
      return OBS_PENDING; // same observation repeated: not independent
    }
    state[which] = CAND_PENDING;
    firstFrame[which] = frameId;
    firstSource[which] = sourceId;
    return OBS_PENDING;
  }

  /** Full checksum-valid read (final result path; may allocate nothing). Returns candidate index or -1. */
  function observeFull(payload, frameId = 0) {
    const i = index.get(payload);
    if (i === undefined) return -1;
    state[i] = CAND_LOCKED;
    recount();
    return i;
  }

  function getState(payload) {
    const i = index.get(payload);
    return i === undefined ? 'unread' : STATE_NAMES[state[i]];
  }

  function isAllLocked() {
    if (n === 0) return false;
    for (let i = 0; i < n; i++) {
      if (state[i] < CAND_LOCKED_CANDIDATE) return false;
    }
    return true;
  }

  function reset() {
    state.fill(0);
    engine.lastMatchIdx = -1;
    recount();
  }

  return engine;
}
