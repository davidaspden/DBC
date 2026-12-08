/**
 * ZIG-36 — Shared floor-tape panel (`src/ui/tape-panel.js`) for index.html and array.html.
 *
 * One obvious Record button, an unmissable recording state (top banner + red frame glow) with a
 * live seconds / frames / MB counter, auto-stop at the caps, then a Save step (Web Share API where
 * the browser allows it, download fallback) with lighting / distance / notes for the sidecar.
 * The older detailed guide (`tape-help.js`) stays underneath, collapsed.
 *
 * Gated by the `tapeRecord` flag (`?tape=1`); when it is off only the short how-to and a
 * "Turn on tape mode" link are shown. `tapeCompact` sets the default of the Compact toggle.
 * Nothing here runs per frame unless a tape is recording.
 */

import { createTapeRecorder, TAPE_CAPS } from '../tape/record.js?v=7';
import { collectRoiBoxes } from '../tape/compact.js';
import { buildPlainTapeSidecar } from '../tape/sidecar.js';
import { collectRepairTags, accumulateRepairTags } from '../util/repair-stats.js';
import { mountTapeHelp } from './tape-help.js';
import { rememberFold } from './fold-memory.js?v=1';
import {
  SWEEP_MS, SWEEP_CAPTURE_PRESET, sweepStem, applySweepConfig, restoreFlags, snapshotFlags, createSweepCounter,
  cameraSnapshot, buildSweepBlock, formatSweepResult,
} from './sweep-test.js?v=1';

export const TAPE_QUICK_HOWTO = [
  'Tap ● REC, sweep the wall slowly for about a second, tap ■ Stop.',
  'Add lighting / distance, then Share or Download the .dbct + .json pair.',
  'At home: node tools/replay.mjs <tape>.dbct --worker-flags=0 --worker-flags=live',
];

function pad2(n) { return String(n).padStart(2, '0'); }

/** `dbc-<page>-YYYYMMDD-HHMMSS` */
export function makeTapeStem(page, d = new Date()) {
  return `dbc-${page}-${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

/** Current URL with `tape=1` added (keeps any other query parameters). */
export function tapeModeHref(loc) {
  if (!loc || !loc.href) return '?tape=1';
  try {
    const u = new URL(loc.href);
    u.searchParams.set('tape', '1');
    return u.toString();
  } catch {
    return '?tape=1';
  }
}

/** "3.2 s · 96 fr · 14.1/192 MB" (fits one line at 360 CSS px) */
export function formatTapeCounter(st) {
  const s = (st.durationMs || 0) / 1000;
  const mb = (st.storedBytes || 0) / 1048576;
  const capMb = (st.maxBytes || 0) / 1048576;
  return `${s.toFixed(1)} s · ${st.frameCount} fr · ${mb.toFixed(1)}/${Math.round(capMb)} MB`;
}

const CAP_TEXT = { frames: 'frame cap', bytes: 'size cap', duration: 'time cap' };

/**
 * DOM-free recording session: owns the recorder, the payload / repair tallies and the cap
 * auto-stop. `offerFrame` copies what it needs synchronously, so callers can recycle `luma`.
 */
export function createTapeSession({ page = 'index', caps = TAPE_CAPS, onUpdate = null, onCap = null, now = () => Date.now() } = {}) {
  let rec = null;
  let recording = false;
  let compact = false;
  let inFlight = 0;
  let startedAt = 0;
  let lastUpdate = 0;
  const payloads = new Set();
  const repairs = new Map();
  let reads = 0; // decoded labels summed over the recorded frames (a label seen in 5 frames is 5 reads)
  const pendingPushes = new Set(); // in-flight gzip pushes, awaited before export

  function start({ compact: wantCompact = false, meta = {} } = {}) {
    compact = wantCompact === true;
    const c = compact ? caps.compact : caps.full;
    rec = createTapeRecorder({
      maxFrames: c.maxFrames, maxBytes: c.maxBytes, maxDurationMs: c.maxDurationMs,
      everyNth: 1, compact, meta: { page, ...meta },
    });
    rec.start();
    payloads.clear();
    repairs.clear();
    reads = 0;
    inFlight = 0;
    startedAt = now();
    recording = true;
  }

  function stats() {
    if (!rec) return null;
    const st = rec.getStats();
    return { ...st, wallMs: recording ? now() - startedAt : st.durationMs };
  }

  function finishIfCapped() {
    if (!recording || !rec) return false;
    const st = rec.getStats();
    if (st.capReached || st.frameCount >= st.maxFrames || st.storedBytes >= st.maxBytes) {
      recording = false;
      rec.stop();
      if (onCap) onCap(st.capReason || (st.frameCount >= st.maxFrames ? 'frames' : 'bytes'), stats());
      return true;
    }
    return false;
  }

  /**
   * @param {{ msg: object, luma: Uint8Array, fps?: number, sensorSample?: object|null, extra?: object|null }} f
   */
  function offerFrame({ msg, luma, fps = null, sensorSample = null, extra = null }) {
    if (!recording || !rec || !msg || !luma) return false;
    if (finishIfCapped()) return false;
    const st = rec.getStats();
    if (st.frameCount + inFlight >= st.maxFrames) return false;
    const dets = Array.isArray(msg.detections) ? msg.detections : [];
    const det = dets.length > 0 ? dets.map((d) => d.payload).filter(Boolean) : (msg.payload ? [msg.payload] : []);
    for (let i = 0; i < det.length; i++) payloads.add(det[i]);
    reads += det.length;
    const repairRows = collectRepairTags(dets);
    accumulateRepairTags(repairs, repairRows);
    const live = {
      flags: msg.flags | 0,
      clusterCount: msg.clusterCount | 0,
      medianLabelLenPx: Number.isFinite(msg.medianLabelLenPx) ? Math.round(msg.medianLabelLenPx * 10) / 10 : null,
      decodes: dets.map((d) => ({
        payload: d.payload, repaired: d.repaired | 0,
        cx: Math.round(d.roiCenterX), cy: Math.round(d.roiCenterY), len: Math.round(d.roiMajorLen),
        theta: Math.round((d.thetaDeg || 0) * 10) / 10, conf: Math.round((d.roiConfidence || 0) * 100) / 100,
      })),
      ...(extra && typeof extra === 'object' ? extra : null),
    };
    inFlight++;
    const pr = rec.pushFrame({
      frameId: msg.frameId || 0,
      tFrameMs: msg.tFrameMs || (typeof performance !== 'undefined' ? performance.now() : now()),
      fps,
      width: msg.frameW,
      height: msg.frameH,
      cropX: msg.cropX || 0,
      cropY: msg.cropY || 0,
      luma,
      expectedPayloads: det,
      repairs: repairRows,
      sensorSample,
      rois: compact ? collectRoiBoxes(msg) : null,
      extra: live,
    }).then(() => {
      pendingPushes.delete(pr);
      inFlight = Math.max(0, inFlight - 1);
      if (!finishIfCapped() && recording && onUpdate) {
        const t = now();
        if (t - lastUpdate >= 200) { lastUpdate = t; onUpdate(stats()); }
      }
    });
    pendingPushes.add(pr);
    return true;
  }

  function stop() {
    if (!rec) return null;
    recording = false;
    rec.stop();
    return stats();
  }

  return {
    start,
    stop,
    offerFrame,
    stats,
    isRecording: () => recording,
    isCompact: () => compact,
    wantsRois: () => recording && compact,
    payloads,
    repairs,
    readCount: () => reads,
    exportBytes: () => (rec ? rec.exportBytes() : null),
    /** Resolves once every frame offered before now is stored (call before exportBytes). */
    whenIdle: () => Promise.all([...pendingPushes]).then(() => undefined),
    discard: () => { rec = null; recording = false; payloads.clear(); repairs.clear(); reads = 0; },
  };
}

const STYLE_ID = 'dbc-tape-panel-style';
const CSS = `
.dbc-tp-howto{font-size:12px;line-height:1.45;color:#e2e8f0;background:rgba(15,23,42,.86);border:1px solid rgba(148,163,184,.3);border-radius:8px;padding:4px 8px;margin-bottom:6px}
.dbc-tp-howto>summary{cursor:pointer;user-select:none;font-weight:700;color:#fca5a5}
.dbc-tp-howto>summary .q{display:inline-block;width:16px;height:16px;line-height:16px;text-align:center;border-radius:50%;background:#334155;color:#e2e8f0;font-size:11px;margin-left:4px}
.dbc-tp-howto>summary .st{color:#94a3b8;font-weight:600}
.dbc-tp-howto .body{margin-top:4px}
.dbc-tp-status{font-size:12px;line-height:1.35;margin:2px 0 4px;color:#fbbf24}
.dbc-tp-howto b{color:#fca5a5}
.dbc-tp-howto a{color:#7dd3fc}
.dbc-tp-row{display:flex;align-items:center;gap:10px;margin-top:4px;flex-wrap:wrap}
.dbc-tp-row label{display:flex;align-items:center;gap:4px;font-size:12px;color:#cbd5e1}
.dbc-tp-fab{position:fixed;right:14px;bottom:calc(env(safe-area-inset-bottom,0px) + 110px);z-index:2147483000;width:64px;height:64px;border-radius:50%;border:3px solid #fff;background:#dc2626;color:#fff;font:800 15px/1 system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.55);touch-action:manipulation}
.dbc-tp-fab.inline{position:static;z-index:auto;width:auto;height:auto;min-height:44px;flex:1 1 0;padding:0 12px;border-width:2px;border-radius:8px;box-shadow:none;font-size:13px}
.dbc-tp-fab.rec{border-radius:14px;background:#111827;border-color:#ef4444;color:#fecaca}
.dbc-tp-banner{position:fixed;left:0;right:0;top:0;z-index:2147483001;display:flex;align-items:center;gap:10px;padding:calc(env(safe-area-inset-top,0px) + 8px) 12px 8px;background:#b91c1c;color:#fff;font:700 15px/1.2 system-ui,sans-serif;box-shadow:0 2px 12px rgba(0,0,0,.5)}
.dbc-tp-banner .dot{width:14px;height:14px;border-radius:50%;background:#fff;animation:dbcTpBlink 1s steps(2) infinite;flex:0 0 auto}
.dbc-tp-banner .txt{flex:1 1 auto;min-width:0;font-variant-numeric:tabular-nums}
.dbc-tp-banner button{flex:0 0 auto;min-height:44px;padding:0 18px;border-radius:10px;border:2px solid #fff;background:#fff;color:#b91c1c;font:800 16px system-ui,sans-serif}
.dbc-tp-glow{position:fixed;inset:0;z-index:2147482999;pointer-events:none;box-shadow:inset 0 0 0 6px #ef4444,inset 0 0 40px rgba(239,68,68,.55);animation:dbcTpPulse 1.2s ease-in-out infinite}
.dbc-tp-sheet{position:fixed;left:0;right:0;bottom:0;z-index:2147483002;background:#0f172a;color:#e2e8f0;border-top:2px solid #38bdf8;border-radius:14px 14px 0 0;padding:12px 14px calc(env(safe-area-inset-bottom,0px) + 12px);font:14px/1.35 system-ui,sans-serif;box-shadow:0 -6px 24px rgba(0,0,0,.6)}
.dbc-tp-sheet h3{margin:0 0 4px;font-size:16px}
.dbc-tp-sheet .sub{font-size:12px;color:#94a3b8;margin-bottom:8px}
.dbc-tp-sheet input{width:100%;box-sizing:border-box;min-height:40px;margin:3px 0;padding:6px 8px;border-radius:8px;border:1px solid #334155;background:#1e293b;color:#f8fafc;font-size:15px}
.dbc-tp-sheet .two{display:flex;gap:8px}
.dbc-tp-sheet .two input:first-child{flex:1 1 60%}
.dbc-tp-sheet .two input:last-child{flex:1 1 40%}
.dbc-tp-sheet .btns{display:flex;gap:8px;margin-top:8px}
.dbc-tp-sheet .btns button{flex:1 1 0;min-height:48px;border-radius:10px;border:0;font:800 15px system-ui,sans-serif}
.dbc-tp-share{background:#0ea5e9;color:#fff}
.dbc-tp-dl{background:#22c55e;color:#04210f}
.dbc-tp-discard{background:#334155;color:#e2e8f0;flex:0 0 28%!important}
.dbc-tp-sweep-res{position:fixed;left:8px;right:8px;top:calc(env(safe-area-inset-top,0px) + 6px);z-index:2147483001;padding:7px 10px;border-radius:10px;background:rgba(6,40,24,.94);border:1px solid #22c55e;color:#dcfce7;font:700 12px/1.35 system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.5)}
.dbc-tp-sweep-res small{display:block;font-weight:500;color:#86efac}
.dbc-tp-fab.sweep{background:#7c3aed}
.dbc-tp-sweepbox{margin-top:6px;padding-top:6px;border-top:1px solid rgba(148,163,184,.25)}
.dbc-tp-sweepbox button{min-height:30px;padding:0 10px;border-radius:8px;border:1px solid rgba(148,163,184,.35);background:rgba(30,41,59,.92);color:#f8fafc;font:700 11px system-ui,sans-serif}
@keyframes dbcTpBlink{50%{opacity:0}}
@keyframes dbcTpPulse{50%{box-shadow:inset 0 0 0 6px #f87171,inset 0 0 70px rgba(239,68,68,.75)}}
`;

function el(doc, tag, cls, text) {
  const n = doc.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

function downloadBlob(doc, blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = doc.createElement('a');
  a.href = url;
  a.download = filename;
  doc.body.appendChild(a);
  a.click();
  a.remove();
  // keep the blob URL alive: a 45 MB blob can take longer than 2 s to be picked up by the download manager
  const t = setTimeout(() => URL.revokeObjectURL(url), 120000);
  if (t && typeof t.unref === 'function') t.unref(); // Node test runners must not wait 2 min
}

/**
 * Chrome's Web Share limit: all files together must stay under 50 MiB (more is rejected with
 * NotAllowedError "Permission denied" before the share sheet even opens). Full tapes cap at 128 MB and
 * compact ones at 192 MB, so big tapes can only go out via Download.
 */
export const SHARE_MAX_BYTES = 50 * 1024 * 1024;

/**
 * Shares the `.dbct` + `.json` pair in ONE `navigator.share({ files: [dbct, json] })` call: native
 * file names first, then (Android Chrome only shares known file types) as `.dbct.txt` / `.json.txt`.
 * Call it straight from the tap handler (no `await` before it) so the click's user activation is
 * still alive; it is `async` but runs synchronously up to the first `nav.share`.
 *
 * Returns 'shared' | 'shared-txt' | 'cancelled' | 'too-large' | 'failed' | 'unsupported'. When given,
 * `out.error` receives the last DOMException name ('failed') so the sheet can say what went wrong
 * instead of silently falling through to a download.
 */
export async function shareTapeFiles(nav, { bytes, json, stem }, out = null) {
  if (!nav || typeof nav.share !== 'function' || typeof File === 'undefined') return 'unsupported';
  const total = (bytes ? bytes.byteLength : 0) + (typeof json === 'string' ? json.length : 0);
  if (total > SHARE_MAX_BYTES) return 'too-large';
  const attempts = [
    [new File([bytes], `${stem}.dbct`, { type: 'application/octet-stream' }), new File([json], `${stem}.json`, { type: 'application/json' })],
    [new File([bytes], `${stem}.dbct.txt`, { type: 'text/plain' }), new File([json], `${stem}.json.txt`, { type: 'text/plain' })],
  ];
  for (let i = 0; i < attempts.length; i++) {
    const files = attempts[i];
    if (typeof nav.canShare === 'function' && !nav.canShare({ files })) continue;
    try {
      await nav.share({ files, title: stem, text: `DBC tape ${stem}` });
      return i === 0 ? 'shared' : 'shared-txt';
    } catch (err) {
      if (err && err.name === 'AbortError') return 'cancelled';
      if (out) out.error = (err && err.name) || 'error';
    }
  }
  return out && out.error ? 'failed' : 'unsupported';
}

/**
 * Mounts the tape panel into `root` (the page's `#tape-help-root`).
 *
 * @param {Element|null} root
 * @param {{
 *   document?: Document, page: string, enabled: boolean, compactDefault?: boolean,
 *   getMeta?: () => object, getSidecarExtras?: () => object, onToast?: (msg: string) => void,
 *   navigator?: Navigator, location?: Location,
 *   fabHost?: Element,   // mount the REC button inline here instead of floating bottom-right
 * }} opts
 */
export function mountTapePanel(root, opts = {}) {
  const doc = opts.document || (typeof document !== 'undefined' ? document : null);
  const page = opts.page || 'index';
  const toast = typeof opts.onToast === 'function' ? opts.onToast : () => {};
  const nav = opts.navigator || (typeof navigator !== 'undefined' ? navigator : null);
  const loc = opts.location || (typeof location !== 'undefined' ? location : null);
  const enabled = opts.enabled === true;
  let compactWanted = opts.compactDefault === true;
  let fab = null;
  let banner = null;
  let bannerTxt = null;
  let glow = null;
  let sheet = null;
  let pending = null; // { bytes, stem, stats } after stop
  // Sweep test (default off; opts.sweep wires the page's flags, camera and 1080p capture)
  const sw = opts.sweep && enabled ? opts.sweep : null;
  let sweepOn = false;
  let sweepRun = null; // { cfg, run, stem, t0, last, w, h, fps } while a 1 s run is recording
  let sweepSnap = null; // flags before the mode was switched on
  let sweepStrip = null;
  const sweepLog = [];
  const sweepCounter = sw ? createSweepCounter(opts.storage) : null;

  const session = createTapeSession({
    page,
    onUpdate: (st) => { if (bannerTxt) bannerTxt.textContent = `REC ${st.compact ? 'compact ' : ''}${formatTapeCounter(st)}`; },
    onCap: (reason, st) => finish(`Auto-stopped at the ${CAP_TEXT[reason] || 'cap'}`, st),
  });

  if (!root || !doc) return api();

  if (!doc.getElementById || !doc.getElementById(STYLE_ID)) {
    const style = el(doc, 'style');
    style.id = STYLE_ID;
    style.textContent = CSS;
    (doc.head || doc.body || root).appendChild(style);
  }

  // The how-to is a closed fold (a small "?" chip); the Compact choice lives inside it and is echoed in the summary.
  const howto = el(doc, 'details', 'dbc-tp-howto');
  howto.id = 'dbc-tp-howto';
  howto.setAttribute('data-page', page);
  const sum = el(doc, 'summary');
  sum.appendChild(el(doc, 'span', '', 'Floor tape'));
  sum.appendChild(el(doc, 'span', 'q', '?'));
  const sumState = el(doc, 'span', 'st', '');
  sum.appendChild(sumState);
  howto.appendChild(sum);
  const hbody = el(doc, 'div', 'body');
  for (let i = 0; i < TAPE_QUICK_HOWTO.length; i++) {
    hbody.appendChild(el(doc, 'div', '', `${i + 1}. ${TAPE_QUICK_HOWTO[i]}`));
  }
  const row = el(doc, 'div', 'dbc-tp-row');
  const showState = () => { sumState.textContent = enabled ? ` · ${compactWanted ? 'compact' : 'full'}` : ' · off'; };
  if (enabled) {
    const lab = el(doc, 'label');
    const cb = el(doc, 'input');
    cb.type = 'checkbox';
    cb.checked = compactWanted;
    cb.addEventListener('change', () => { compactWanted = cb.checked === true; showState(); });
    lab.appendChild(cb);
    lab.appendChild(el(doc, 'span', '', 'Compact (about 3x smaller: RoI crops + 4x context)'));
    row.appendChild(lab);
  } else {
    const a = el(doc, 'a', '', 'Turn on tape mode');
    a.href = tapeModeHref(loc);
    row.appendChild(a);
    row.appendChild(el(doc, 'span', '', '(adds ?tape=1 and shows ● REC)'));
  }
  showState();
  hbody.appendChild(row);
  let sweepChk = null;
  if (sw) {
    const box = el(doc, 'div', 'dbc-tp-sweepbox');
    const lab = el(doc, 'label');
    sweepChk = el(doc, 'input');
    sweepChk.type = 'checkbox';
    sweepChk.checked = false; // always off after a reload
    sweepChk.addEventListener('change', () => setSweep(sweepChk.checked === true));
    lab.appendChild(sweepChk);
    lab.appendChild(el(doc, 'span', '', 'Sweep test: 1 s runs, alternating flags off / Monday on, auto-saved (1080p)'));
    box.appendChild(lab);
    const r2 = el(doc, 'div', 'dbc-tp-row');
    const bReset = el(doc, 'button', '', 'Restart at off #01');
    bReset.type = 'button';
    bReset.addEventListener('click', () => { sweepCounter.reset(); sweepLog.length = 0; if (sweepOn && !sweepRun) applyNextSweepConfig(); toast('Sweep numbering reset'); });
    const bCopy = el(doc, 'button', '', 'Copy run log');
    bCopy.type = 'button';
    bCopy.addEventListener('click', () => {
      const txt = sweepLog.join('\n');
      try { if (nav && nav.clipboard && nav.clipboard.writeText) nav.clipboard.writeText(txt); } catch {}
      toast(sweepLog.length ? `Copied ${sweepLog.length} run line(s)` : 'No sweep runs yet');
    });
    r2.appendChild(bReset);
    r2.appendChild(bCopy);
    box.appendChild(r2);
    hbody.appendChild(box);
  }
  howto.appendChild(hbody);
  root.appendChild(howto);
  rememberFold(howto, { storage: opts.storage });
  mountTapeHelp(root, { document: doc, page });

  if (enabled) {
    fab = el(doc, 'button', 'dbc-tp-fab', '● REC');
    fab.type = 'button';
    fab.setAttribute('aria-label', 'Record floor tape');
    fab.addEventListener('click', () => {
      if (sweepRun) abortSweep();
      else if (sweepOn) { if (!session.isRecording()) beginSweep(); }
      else if (session.isRecording()) finish('Stopped');
      else if (!pending) begin();
    });
    if (opts.fabHost) {
      fab.classList.add('inline');
      opts.fabHost.appendChild(fab);
    } else {
      doc.body.appendChild(fab);
    }
  }

  function begin() {
    const meta = typeof opts.getMeta === 'function' ? (opts.getMeta() || {}) : {};
    session.start({ compact: compactWanted, meta });
    fab.classList.add('rec');
    fab.textContent = '■ STOP';
    glow = el(doc, 'div', 'dbc-tp-glow');
    banner = el(doc, 'div', 'dbc-tp-banner');
    banner.appendChild(el(doc, 'span', 'dot'));
    bannerTxt = el(doc, 'span', 'txt', `REC ${compactWanted ? 'compact ' : ''}0.0 s · 0 fr · 0.0 MB`);
    banner.appendChild(bannerTxt);
    const stopBtn = el(doc, 'button', '', '■ Stop');
    stopBtn.type = 'button';
    stopBtn.addEventListener('click', () => finish('Stopped'));
    banner.appendChild(stopBtn);
    doc.body.appendChild(glow);
    doc.body.appendChild(banner);
  }

  function clearRecUi() {
    if (banner) banner.remove();
    if (glow) glow.remove();
    banner = null; bannerTxt = null; glow = null;
    if (fab) { fab.classList.remove('rec'); fab.textContent = sweepOn && sweepCounter ? sweepLabel() : '● REC'; }
  }

  function finish(why, stIn) {
    if (sweepRun) { finishSweep(); return; }
    const st = stIn || session.stop();
    clearRecUi();
    if (!st || st.frameCount === 0) {
      session.discard();
      toast(`${why}: no frames recorded`);
      return;
    }
    pending = { stem: makeTapeStem(page), stats: st };
    showSheet(why, st);
  }

  function showSheet(why, st) {
    sheet = el(doc, 'div', 'dbc-tp-sheet');
    sheet.appendChild(el(doc, 'h3', '', `${why} — tape ready`));
    const kind = st.compact ? `compact, ${st.skippedFrames} unchanged frames skipped` : 'full frames';
    sheet.appendChild(el(doc, 'div', 'sub', `${formatTapeCounter(st)} (${kind}) · ${session.payloads.size} labels read`));
    const inLight = el(doc, 'input');
    inLight.placeholder = 'Lighting (normal / dim / torch / glare)';
    const two = el(doc, 'div', 'two');
    const inNotes = el(doc, 'input');
    inNotes.placeholder = 'Notes (wall, flags, anything odd)';
    const inDist = el(doc, 'input');
    inDist.type = 'number';
    inDist.inputMode = 'numeric';
    inDist.placeholder = 'Distance (in)';
    const extras0 = typeof opts.getSidecarExtras === 'function' ? (opts.getSidecarExtras() || {}) : {};
    if (extras0.distanceIn) inDist.value = String(extras0.distanceIn);
    two.appendChild(inNotes);
    two.appendChild(inDist);
    sheet.appendChild(inLight);
    sheet.appendChild(two);
    const btns = el(doc, 'div', 'btns');
    const bShare = el(doc, 'button', 'dbc-tp-share', 'Share');
    const bDl = el(doc, 'button', 'dbc-tp-dl', 'Download');
    const bDiscard = el(doc, 'button', 'dbc-tp-discard', 'Discard');
    for (const b of [bShare, bDl, bDiscard]) { b.type = 'button'; btns.appendChild(b); }
    sheet.appendChild(btns);
    doc.body.appendChild(sheet);

    // Pack the bytes as soon as the sheet opens so Share / Download run synchronously inside the tap
    // (navigator.share needs the click's user activation, which an `await` on a 45 MB export can outlive).
    const p0 = pending;
    const status = el(doc, 'div', 'dbc-tp-status');
    sheet.insertBefore ? sheet.insertBefore(status, btns) : sheet.appendChild(status);
    const setBusy = (busy) => { bShare.disabled = busy; bDl.disabled = busy; };
    setBusy(true);
    p0.ready = session.whenIdle().then(() => {
      if (!p0.bytes) p0.bytes = session.exportBytes();
      setBusy(false);
    });
    const buildNow = () => {
      const extras = typeof opts.getSidecarExtras === 'function' ? (opts.getSidecarExtras() || {}) : {};
      const sidecar = buildPlainTapeSidecar({
        payloads: session.payloads,
        repairs: session.repairs,
        repairStats: extras.repairStats || null,
        device: (nav && nav.userAgent) || '',
        lighting: inLight.value,
        distanceIn: inDist.value,
        orientation: extras.orientation || 'ladder',
        notes: inNotes.value,
        tapeFilename: `${p0.stem}.dbct`,
      });
      sidecar.tapeStats = {
        compact: p0.stats.compact, frames: p0.stats.frameCount, offeredFrames: p0.stats.offeredFrames,
        skippedFrames: p0.stats.skippedFrames, bytes: p0.stats.storedBytes, durationMs: p0.stats.durationMs,
        capReason: p0.stats.capReason || null,
      };
      return { bytes: p0.bytes, json: `${JSON.stringify(sidecar, null, 2)}\n`, stem: p0.stem };
    };
    // fast path (bytes packed): run `fn` right now, inside the tap; slow path: wait, then run
    const withFiles = (fn) => (p0.bytes ? fn(buildNow()) : p0.ready.then(() => fn(buildNow())));
    const download = (f) => {
      downloadBlob(doc, new Blob([f.bytes], { type: 'application/octet-stream' }), `${f.stem}.dbct`);
      setTimeout(() => downloadBlob(doc, new Blob([f.json], { type: 'application/json' }), `${f.stem}.json`), 400);
      toast(`Downloaded ${f.stem}.dbct + .json`);
    };
    bShare.addEventListener('click', () => withFiles(async (f) => {
      const out = {};
      const r = await shareTapeFiles(nav, f, out);
      if (r === 'shared') { toast(`Shared ${f.stem}`); status.textContent = 'Shared. Check the .dbct arrived, then tap Done (or Download as a backup).'; bDiscard.textContent = 'Done'; }
      else if (r === 'shared-txt') { toast(`Shared as ${f.stem}.dbct.txt — replay.mjs reads it as-is`); status.textContent = 'Shared as .dbct.txt + .json.txt (replay.mjs reads it as-is). Tap Done when it has arrived.'; bDiscard.textContent = 'Done'; }
      else if (r === 'too-large') { status.textContent = `Tape is ${(f.bytes.byteLength / 1048576).toFixed(0)} MB; Chrome's Share limit is 50 MB. Tap Download instead.`; }
      else if (r === 'failed') { status.textContent = `Share failed (${out.error}). Tap Download instead; the tape is still here.`; }
      else if (r === 'unsupported') { download(f); status.textContent = 'No Share here, so both files were downloaded.'; close(); }
      // 'cancelled': stay on the sheet so the tape is not lost
    }));
    bDl.addEventListener('click', () => withFiles((f) => { download(f); close(); }));
    bDiscard.addEventListener('click', () => {
      if (bDiscard.textContent !== 'Done' && typeof confirm === 'function' && !confirm('Discard this tape?')) return;
      toast(bDiscard.textContent === 'Done' ? 'Tape cleared' : 'Tape discarded');
      close();
    });
  }

  function close() {
    if (sheet) sheet.remove();
    sheet = null;
    pending = null;
    session.discard();
  }

  // ---- Sweep test ---------------------------------------------------------------------------------
  const pad2s = (n) => String(n).padStart(2, '0');
  function sweepLabel() { const n = sweepCounter.peek(); return `● ${n.cfg} #${pad2s(n.run)}`; }
  const sweepFlagDeps = () => ({ defs: sw.defs, describeFlags: sw.describeFlags, setFlag: sw.setFlag, onChange: sw.onFlagChange || null });

  /** Sets the flags for the NEXT run now (so they are live while you aim) and shows it on the button. */
  function applyNextSweepConfig() {
    const n = sweepCounter.peek();
    applySweepConfig(n.cfg, sweepFlagDeps());
    if (fab && !session.isRecording()) { fab.textContent = sweepLabel(); fab.classList.add('sweep'); }
  }

  function setSweep(on) {
    if (!sw || on === sweepOn) return;
    if (on) {
      if (session.isRecording() || pending) { if (sweepChk) sweepChk.checked = false; toast('Finish the current tape first'); return; }
      sweepSnap = snapshotFlags(sw.describeFlags);
      sweepOn = true;
      if (typeof sw.setCapture1080 === 'function') sw.setCapture1080(true);
      applyNextSweepConfig();
      toast(`Sweep test on: tap ${sweepLabel()} to record ${SWEEP_MS / 1000} s at ${SWEEP_CAPTURE_PRESET}`);
    } else {
      if (sweepRun) abortSweep();
      sweepOn = false;
      if (sweepSnap) restoreFlags(sweepSnap, sweepFlagDeps());
      sweepSnap = null;
      if (typeof sw.setCapture1080 === 'function') sw.setCapture1080(false);
      if (sweepStrip) { sweepStrip.remove(); sweepStrip = null; }
      if (fab) { fab.classList.remove('sweep'); fab.textContent = '● REC'; }
      toast('Sweep test off: flags restored');
    }
  }

  function beginSweep() {
    if (sweepStrip) { sweepStrip.remove(); sweepStrip = null; }
    const n = sweepCounter.peek();
    const base = typeof opts.getMeta === 'function' ? (opts.getMeta() || {}) : {};
    sweepRun = { cfg: n.cfg, run: n.run, stem: sweepStem(page, n.cfg, n.run), t0: -1, last: -1, w: 0, h: 0, fps: null };
    session.start({ compact: false, meta: { ...base, sweep: { config: n.cfg, run: n.run, targetMs: SWEEP_MS } } });
    fab.classList.add('rec');
    fab.textContent = '■ abort';
    glow = el(doc, 'div', 'dbc-tp-glow');
    banner = el(doc, 'div', 'dbc-tp-banner');
    banner.appendChild(el(doc, 'span', 'dot'));
    bannerTxt = el(doc, 'span', 'txt', `SWEEP ${n.cfg} #${pad2s(n.run)} · hold the sweep…`);
    banner.appendChild(bannerTxt);
    const stopBtn = el(doc, 'button', '', 'Abort');
    stopBtn.type = 'button';
    stopBtn.addEventListener('click', () => abortSweep());
    banner.appendChild(stopBtn);
    doc.body.appendChild(glow);
    doc.body.appendChild(banner);
    // frames drive the 1.0 s clock (see offerFrameSweep); this only covers a camera that stops delivering
    sweepRun.guard = setTimeout(() => { if (sweepRun) finishSweep(); }, SWEEP_MS + 2500);
  }

  function abortSweep() {
    if (!sweepRun) return;
    clearTimeout(sweepRun.guard);
    sweepRun = null;
    session.stop();
    session.discard();
    clearRecUi();
    toast('Sweep run aborted (not saved, number kept)');
  }

  /** Wraps `session.offerFrame`: starts the clock at the first frame and ends the run on the first frame at/after 1.0 s. */
  function offerFrameSweep(f) {
    const r = sweepRun;
    if (!r) return session.offerFrame(f);
    const t = (f.msg && (f.msg.tFrameMs || 0)) || (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const ok = session.offerFrame(f);
    if (ok) {
      if (r.t0 < 0) r.t0 = t;
      r.last = t;
      r.w = f.msg.frameW | 0; r.h = f.msg.frameH | 0;
      if (typeof f.fps === 'number') r.fps = f.fps;
      if (t - r.t0 >= SWEEP_MS) finishSweep();
    }
    return ok;
  }

  async function finishSweep() {
    const r = sweepRun;
    if (!r) return;
    sweepRun = null;
    clearTimeout(r.guard);
    session.stop();
    clearRecUi();
    await session.whenIdle(); // the last frames are still being gzipped: read the stats only once they are stored
    const st = session.stats();
    if (!st || st.frameCount === 0) { session.discard(); toast('Sweep run: no frames recorded (number kept)'); return; }
    const bytes = session.exportBytes();
    const extras = typeof opts.getSidecarExtras === 'function' ? (opts.getSidecarExtras() || {}) : {};
    const camera = cameraSnapshot(typeof sw.getTrack === 'function' ? sw.getTrack() : null, r.w ? { frameWidth: r.w, frameHeight: r.h } : null);
    if (!camera.width && r.w) { camera.width = r.w; camera.height = r.h; }
    const durMs = st.durationMs || 0;
    const block = buildSweepBlock({
      page, cfg: r.cfg, run: r.run, stem: r.stem,
      flags: snapshotFlags(sw.describeFlags), workerMask: typeof sw.toWorkerMask === 'function' ? sw.toWorkerMask() : 0,
      fpsRecorded: durMs > 0 ? Math.round(((st.frameCount - 1) / (durMs / 1000)) * 10) / 10 : null,
      fpsLive: r.fps, camera, reads: session.readCount(), unique: session.payloads.size,
      durationMs: durMs, frames: st.frameCount, distanceIn: extras.distanceIn || null,
      autoD: extras.autoD || null,
    });
    const sidecar = buildPlainTapeSidecar({
      payloads: session.payloads, repairs: session.repairs, repairStats: extras.repairStats || null,
      device: (nav && nav.userAgent) || '', lighting: '', distanceIn: extras.distanceIn || null,
      orientation: extras.orientation || 'ladder', notes: `sweep ${r.cfg} #${pad2s(r.run)}`, tapeFilename: `${r.stem}.dbct`,
    });
    sidecar.tapeStats = {
      compact: st.compact, frames: st.frameCount, offeredFrames: st.offeredFrames, skippedFrames: st.skippedFrames,
      bytes: st.storedBytes, durationMs: st.durationMs, capReason: st.capReason || null,
    };
    sidecar.sweep = block;
    const json = `${JSON.stringify(sidecar, null, 2)}\n`;
    downloadBlob(doc, new Blob([bytes], { type: 'application/octet-stream' }), `${r.stem}.dbct`);
    setTimeout(() => downloadBlob(doc, new Blob([json], { type: 'application/json' }), `${r.stem}.json`), 400);
    const ids = [...session.payloads];
    session.discard();
    const line = formatSweepResult(block, ids);
    sweepLog.push(line);
    sweepCounter.complete();
    if (sweepOn) {
      showSweepResult(line, `${r.stem}.dbct + .json downloaded`);
      applyNextSweepConfig(); // next config is live while you line up the next sweep
    }
    toast(line);
  }

  function showSweepResult(line, sub) {
    if (sweepStrip) sweepStrip.remove();
    sweepStrip = el(doc, 'div', 'dbc-tp-sweep-res', line);
    sweepStrip.appendChild(el(doc, 'small', '', `${sub} · next: ${sweepLabel().slice(2)} · tap to hide`));
    sweepStrip.addEventListener('click', () => { if (sweepStrip) sweepStrip.remove(); sweepStrip = null; });
    doc.body.appendChild(sweepStrip);
  }

  function api() {
    return {
      isRecording: () => session.isRecording(),
      wantsRois: () => session.wantsRois(),
      offerFrame: (f) => (sweepRun ? offerFrameSweep(f) : session.offerFrame(f)),
      stop: () => { if (sweepRun) abortSweep(); else if (session.isRecording()) finish('Stopped'); },
      sweepActive: () => sweepOn,
      session,
      enabled,
    };
  }
  return api();
}
