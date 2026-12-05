/**
 * M1 — Motion Lab page controller (`motion.html`). Standalone: records devicemotion/deviceorientation into
 * preallocated ring buffers, runs the pure `sweep.js` tracker live, and plots/export/imports recordings.
 * Nothing here is imported by the scanner.
 */
import {
  createSweepTracker, createMotionRecorder, recorderReset, recorderPush, recorderPushOrient, recorderSpan,
  recordingToJSON, recordingFromJSON, analyseRecording, focalPx, pxPerModuleAt, DIR_LABELS, EV_NAMES,
  mapRotationRate, feedTracker, detectGyroMapping,
  GYRO_MAP_W3C, GYRO_MAP_CYCLIC, GYRO_MAP_AUTO, GYRO_MAP_NAMES,
} from './sweep.js';
import { generateSweep } from './sweep-synth.js';

export const DIR_ARROWS = ['\u00b7', '\u2190', '\u2192', '\u2191', '\u2193'];
export const STROKE_COLOURS = ['#38bdf8', '#22c55e', '#f59e0b', '#e879f9', '#f87171', '#a3e635', '#2dd4bf', '#fb923c'];

/** Parses "2160x3840" -> [w, h]. */
export function parseRes(v) {
  const m = /^(\d+)x(\d+)$/.exec(String(v));
  return m ? [parseInt(m[1], 10), parseInt(m[2], 10)] : [2160, 3840];
}

/** Settings object shared by live tracking, analysis and the export meta. */
export function buildSettings(ui) {
  const [w, h] = parseRes(ui.res);
  const fPx = focalPx(w, h, 70.7);
  const expDen = ui.expDen > 0 ? ui.expDen : 120;
  const gyroMapSel = ui.gyroMap == null ? 'auto' : String(ui.gyroMap);
  return {
    cfg: {
      standoffIn: ui.dIn > 0 ? ui.dIn : 36, pitchHIn: ui.pitchH > 0 ? ui.pitchH : 14,
      fuseAccel: !!ui.fuse, invertPan: !!ui.invPan, invertTilt: !!ui.invTilt,
      fPx, exposureMs: 1000 / expDen,
    },
    frameW: w, frameH: h, fPx, exposureMs: 1000 / expDen, expDen,
    gyroMap: gyroMapSel, // 'auto' | 'w3c' | 'cyclic'
  };
}

export function exportFileName(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `dbc-motion-${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}.json`;
}

// ---------------------------------------------------------------- plotting helpers (post-recording only)
function setupCanvas(cv) {
  const dpr = Math.min(2, (typeof window !== 'undefined' && window.devicePixelRatio) || 1);
  const cssW = cv.clientWidth || 600, cssH = parseInt(cv.getAttribute('height'), 10) || 150;
  cv.width = Math.round(cssW * dpr); cv.height = Math.round(cssH * dpr);
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);
  return { ctx, w: cssW, h: cssH };
}

function niceRange(lo, hi, minSpan) {
  if (!(hi - lo > minSpan)) { const m = (hi + lo) / 2; lo = m - minSpan / 2; hi = m + minSpan / 2; }
  const pad = (hi - lo) * 0.08;
  return [lo - pad, hi + pad];
}

function drawAxes(ctx, w, h, x0, x1, y0, y1, ml, yLabel) {
  ctx.strokeStyle = 'rgba(148,163,184,0.18)'; ctx.fillStyle = '#94a3b8'; ctx.lineWidth = 1; ctx.font = '10px ui-monospace, monospace';
  const mb = 14;
  for (let i = 0; i <= 4; i++) {
    const y = 4 + (h - mb - 8) * (i / 4);
    ctx.beginPath(); ctx.moveTo(ml, y); ctx.lineTo(w - 4, y); ctx.stroke();
    ctx.fillText((y1 - (y1 - y0) * (i / 4)).toFixed(Math.abs(y1 - y0) < 5 ? 1 : 0), 2, y + 3);
  }
  for (let i = 0; i <= 4; i++) {
    const x = ml + (w - ml - 4) * (i / 4);
    ctx.fillText((x0 + (x1 - x0) * (i / 4)).toFixed(1) + 's', x - 8, h - 2);
  }
  if (y0 < 0 && y1 > 0) {
    const yz = 4 + (h - mb - 8) * (y1 / (y1 - y0));
    ctx.strokeStyle = 'rgba(148,163,184,0.45)'; ctx.beginPath(); ctx.moveTo(ml, yz); ctx.lineTo(w - 4, yz); ctx.stroke();
  }
  if (yLabel) ctx.fillText(yLabel, w - 60, 12);
}

export function plotSeries(cv, t, series, opts = {}) {
  const { ctx, w, h } = setupCanvas(cv);
  const n = t.length;
  if (!n) { ctx.fillStyle = '#64748b'; ctx.fillText('no data', 10, 20); return; }
  let lo = Infinity, hi = -Infinity;
  for (const s of series) for (let i = 0; i < n; i++) { const v = s.data[i]; if (v === v) { if (v < lo) lo = v; if (v > hi) hi = v; } }
  if (opts.min !== undefined) lo = Math.min(lo, opts.min);
  if (opts.max !== undefined) hi = Math.max(hi, opts.max);
  const [y0, y1] = niceRange(lo, hi, opts.minSpan || 1);
  const t0 = t[0], t1 = t[n - 1] > t0 ? t[n - 1] : t0 + 1;
  const ml = 30;
  drawAxes(ctx, w, h, t0, t1, y0, y1, ml, opts.yLabel);
  const X = (tt) => ml + (w - ml - 4) * ((tt - t0) / (t1 - t0));
  const Y = (v) => 4 + (h - 22) * ((y1 - v) / (y1 - y0));
  if (opts.bands) for (const b of opts.bands) { ctx.fillStyle = b.fill; ctx.beginPath(); for (let i = 0; i < n; i++) ctx.lineTo(X(t[i]), Y(b.hi[i])); for (let i = n - 1; i >= 0; i--) ctx.lineTo(X(t[i]), Y(b.lo[i])); ctx.closePath(); ctx.fill(); }
  for (const s of series) {
    ctx.strokeStyle = s.colour; ctx.lineWidth = s.width || 1.5; ctx.setLineDash(s.dash || []); ctx.beginPath();
    let started = false;
    for (let i = 0; i < n; i++) { const v = s.data[i]; if (v !== v) continue; if (!started) { ctx.moveTo(X(t[i]), Y(v)); started = true; } else ctx.lineTo(X(t[i]), Y(v)); }
    ctx.stroke(); ctx.setLineDash([]);
  }
  if (opts.hlines) for (const hl of opts.hlines) { ctx.strokeStyle = hl.colour; ctx.setLineDash([4, 3]); ctx.beginPath(); ctx.moveTo(ml, Y(hl.v)); ctx.lineTo(w - 4, Y(hl.v)); ctx.stroke(); ctx.setLineDash([]); }
  if (opts.events) for (const e of opts.events) {
    const x = X(e.t); ctx.strokeStyle = e.colour; ctx.globalAlpha = 0.55; ctx.beginPath(); ctx.moveTo(x, 4); ctx.lineTo(x, h - 18); ctx.stroke(); ctx.globalAlpha = 1;
  }
}

export function plotPath(cv, an, cfg) {
  const { ctx, w, h } = setupCanvas(cv);
  const tr = an.traces, n = an.n;
  if (!n) return;
  let xl = Infinity, xh = -Infinity, yl = Infinity, yh = -Infinity;
  const arrs = [[tr.xGyroIn, tr.yGyroIn], [tr.xAccIn, tr.yAccIn], [tr.xFuseIn, tr.yFuseIn]];
  for (const [xa, ya] of arrs) for (let i = 0; i < n; i++) { if (xa[i] < xl) xl = xa[i]; if (xa[i] > xh) xh = xa[i]; if (ya[i] < yl) yl = ya[i]; if (ya[i] > yh) yh = ya[i]; }
  const pitchW = 16, pitchH = cfg.pitchHIn || 14;
  xl = Math.min(xl, -pitchW); xh = Math.max(xh, pitchW); yl = Math.min(yl, -pitchH); yh = Math.max(yh, pitchH);
  const span = Math.max(xh - xl, (yh - yl) * (w / h), 1) * 1.1;
  const cx = (xl + xh) / 2, cy = (yl + yh) / 2, sc = (w - 20) / span;
  const X = (v) => w / 2 + (v - cx) * sc, Y = (v) => h / 2 + (v - cy) * sc;
  // tote pitch grid
  ctx.strokeStyle = 'rgba(148,163,184,0.14)'; ctx.lineWidth = 1;
  for (let gx = Math.floor((xl - pitchW) / pitchW) * pitchW; gx <= xh + pitchW; gx += pitchW) { ctx.beginPath(); ctx.moveTo(X(gx), 0); ctx.lineTo(X(gx), h); ctx.stroke(); }
  for (let gy = Math.floor((yl - pitchH) / pitchH) * pitchH; gy <= yh + pitchH; gy += pitchH) { ctx.beginPath(); ctx.moveTo(0, Y(gy)); ctx.lineTo(w, Y(gy)); ctx.stroke(); }
  const line = (xa, ya, colour, wid, dash) => { ctx.strokeStyle = colour; ctx.lineWidth = wid; ctx.setLineDash(dash || []); ctx.beginPath(); for (let i = 0; i < n; i++) ctx.lineTo(X(xa[i]), Y(ya[i])); ctx.stroke(); ctx.setLineDash([]); };
  line(tr.xGyroIn, tr.yGyroIn, '#94a3b8', 1, [3, 3]);
  line(tr.xAccIn, tr.yAccIn, '#f472b6', 1, [2, 4]);
  // fused path coloured per stroke
  ctx.lineWidth = 2.5;
  for (let i = 1; i < n; i++) {
    const id = tr.strokeId[i];
    ctx.strokeStyle = id ? STROKE_COLOURS[(id - 1) % STROKE_COLOURS.length] : '#475569';
    ctx.beginPath(); ctx.moveTo(X(tr.xFuseIn[i - 1]), Y(tr.yFuseIn[i - 1])); ctx.lineTo(X(tr.xFuseIn[i]), Y(tr.yFuseIn[i])); ctx.stroke();
  }
  // event markers at the fused position
  const idxAt = (tt) => { let lo = 0, hi = n - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (tr.t[m] < tt) lo = m + 1; else hi = m; } return lo; };
  for (const e of an.events) {
    if (e.type !== 3 && e.type !== 4) continue;
    const i = idxAt(e.t), x = X(tr.xFuseIn[i]), y = Y(tr.yFuseIn[i]);
    ctx.fillStyle = e.type === 3 ? '#ef4444' : '#facc15';
    ctx.beginPath(); if (e.type === 3) ctx.arc(x, y, 5, 0, 6.283); else { ctx.moveTo(x, y - 6); ctx.lineTo(x + 6, y); ctx.lineTo(x, y + 6); ctx.lineTo(x - 6, y); ctx.closePath(); } ctx.fill();
  }
  ctx.fillStyle = '#22c55e'; ctx.beginPath(); ctx.arc(X(tr.xFuseIn[0]), Y(tr.yFuseIn[0]), 4, 0, 6.283); ctx.fill();
  ctx.fillStyle = '#94a3b8'; ctx.font = '10px ui-monospace, monospace';
  ctx.fillText(`wall inches  grid = ${pitchW}x${pitchH} tote pitch  (D=${cfg.standoffIn})`, 6, h - 6);
}

// ---------------------------------------------------------------- page wiring
function init() {
  const $ = (id) => document.getElementById(id);
  const rec = createMotionRecorder(32768, 16384);
  let settings = null, tracker = null, recording = false, lastAnalysis = null, lastPaint = 0, raf = 0, current = rec;
  let sawLinear = false, sawOrient = false, sawRot = false;
  let startPerf = 0, recT0 = 0, t0Set = false;

  const status = (msg, cls) => { const el = $('status'); el.textContent = msg; el.className = 'status mono' + (cls ? ' ' + cls : ''); };
  const readUi = () => buildSettings({
    dIn: parseFloat($('in-d').value), expDen: parseFloat($('in-exp').value), res: $('in-res').value,
    pitchH: parseFloat($('in-ph').value), fuse: $('chk-fuse').checked, invPan: $('chk-invpan').checked, invTilt: $('chk-invtilt').checked,
    gyroMap: $('sel-gyromap').value,
  });
  let liveMapId = GYRO_MAP_W3C, mapLocked = false, lastMapNote = '', biasAnnounced = false;

  function requestedMap() {
    const v = (settings && settings.gyroMap) || $('sel-gyromap').value || 'auto';
    if (v === 'w3c') return GYRO_MAP_W3C;
    if (v === 'cyclic') return GYRO_MAP_CYCLIC;
    return GYRO_MAP_AUTO;
  }

  function onMotion(ev) {
    const t = ev.timeStamp > 0 ? ev.timeStamp : performance.now();
    const rr = ev.rotationRate, ag = ev.accelerationIncludingGravity, la = ev.acceleration;
    const alpha = rr && rr.alpha != null ? rr.alpha : 0, beta = rr && rr.beta != null ? rr.beta : 0, gamma = rr && rr.gamma != null ? rr.gamma : 0;
    if (rr && (rr.beta != null || rr.gamma != null || rr.alpha != null)) sawRot = true;
    const ax = ag && ag.x != null ? ag.x : NaN, ay = ag && ag.y != null ? ag.y : NaN, az = ag && ag.z != null ? ag.z : NaN;
    const lx = la && la.x != null ? la.x : NaN, ly = la && la.y != null ? la.y : NaN, lz = la && la.z != null ? la.z : NaN;
    if (lx === lx) sawLinear = true;
    if (!t0Set) { recT0 = t; t0Set = true; }
    // Store packed as W3C (beta, gamma, alpha) so auto-detect and older logs share one convention.
    recorderPush(rec, t, ax, ay, az, lx, ly, lz, beta, gamma, alpha, ev.interval || 0);
    const w = mapRotationRate(alpha, beta, gamma, liveMapId);
    tracker.push(t, ax, ay, az, lx, ly, lz, w[0], w[1], w[2]);
    if (!mapLocked && rec.count >= 90 && rec.count % 30 === 0) maybeDetectLive();
  }

  function maybeDetectLive() {
    if (requestedMap() !== GYRO_MAP_AUTO) return;
    const det = detectGyroMapping(rec);
    if (!det.confident) return;
    mapLocked = true;
    lastMapNote = `gyro ${det.name} (auto, margin ${det.margin.toFixed(1)}°)`;
    if (det.mapId !== liveMapId) {
      liveMapId = det.mapId;
      tracker.reset();
      const [a, b] = recorderSpan(rec);
      for (let i = a; i < b; i++) feedTracker(tracker, rec, i, liveMapId);
    }
  }
  function onOrient(ev) {
    const t = ev.timeStamp > 0 ? ev.timeStamp : performance.now();
    sawOrient = true;
    recorderPushOrient(rec, t, ev.alpha || 0, ev.beta || 0, ev.gamma || 0);
  }

  async function start() {
    try {
      if (typeof DeviceMotionEvent === 'undefined') throw new Error('DeviceMotionEvent not supported here');
      if (typeof DeviceMotionEvent.requestPermission === 'function') {
        const r = await DeviceMotionEvent.requestPermission();
        if (r !== 'granted') throw new Error('motion permission ' + r);
        if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
          try { await DeviceOrientationEvent.requestPermission(); } catch { /* orientation is optional */ }
        }
      }
    } catch (e) { status('Could not start: ' + e.message, 'err'); return; }
    settings = readUi();
    tracker = createSweepTracker(settings.cfg);
    recorderReset(rec); current = rec; sawLinear = sawOrient = sawRot = false; t0Set = false;
    const req = requestedMap();
    liveMapId = req === GYRO_MAP_AUTO ? GYRO_MAP_W3C : req;
    mapLocked = req !== GYRO_MAP_AUTO;
    lastMapNote = req === GYRO_MAP_AUTO ? 'gyro auto (W3C until decided)' : `gyro ${GYRO_MAP_NAMES[liveMapId]} (manual)`;
    biasAnnounced = false;
    window.addEventListener('devicemotion', onMotion);
    window.addEventListener('deviceorientation', onOrient);
    recording = true; startPerf = performance.now();
    $('state').textContent = 'recording'; $('btn-start').disabled = true; $('btn-stop').disabled = false; $('btn-stop').className = 'rec';
    status('Hold still ~1 s so the gyro bias can be learned, then sweep.');
    $('v-gyromap').textContent = lastMapNote;
    raf = requestAnimationFrame(paintLive);
    setTimeout(() => { if (recording && rec.count === 0) status('No motion events yet. Desktop browsers and non-HTTPS pages have no sensors.', 'err'); }, 1500);
  }

  function stop() {
    if (!recording) return;
    recording = false;
    window.removeEventListener('devicemotion', onMotion);
    window.removeEventListener('deviceorientation', onOrient);
    cancelAnimationFrame(raf);
    $('state').textContent = 'idle'; $('btn-start').disabled = false; $('btn-stop').disabled = true; $('btn-stop').className = '';
    if (!rec.count) { status('No samples recorded.', 'err'); return; }
    analyseAndShow(rec, settings, 'recorded');
  }

  function analyseAndShow(r, s, label) {
    const req = (s && s.gyroMap) || 'auto';
    const an = analyseRecording(r, s.cfg, { fPx: s.fPx, exposureMs: s.exposureMs, gyroMap: req });
    lastAnalysis = an; current = r;
    $('btn-export').disabled = false;
    const f = an.final;
    const gm = an.gyroMap || {};
    const mapLabel = gm.source === 'manual' ? `${gm.name} (manual)` : (gm.confident ? `${gm.name} (auto, margin ${(gm.detect && gm.detect.margin || 0).toFixed(1)}°)` : `${gm.name} (default — not enough motion to decide)`);
    $('summary').textContent = `${an.n} samples ${(an.traces.t[an.n - 1] || 0).toFixed(2)}s  ·  gyro ${mapLabel}`;
    $('v-gyromap').textContent = 'gyro ' + mapLabel;
    lastMapNote = 'gyro ' + mapLabel;
    status(`${label}: ${an.n} samples, ~${f.rateHz.toFixed(0)} Hz, linear accel ${sawLinear || hasLinear(r) ? 'from OS' : 'gravity-tracked fallback'}, ${mapLabel}.`, 'ok');
    drawAll(an, r, s);
    $('events').textContent = an.events.filter((e) => e.type !== 5 || true).map((e) => `${e.t.toFixed(3).padStart(7)}s  ${(EV_NAMES[e.type] || e.type).padEnd(9)} ${fmtEv(e)}`).join('\n') || 'no events';
  }
  const hasLinear = (r) => { const [a] = recorderSpan(r); return r.count > 0 && r.lin[(a % r.cap) * 3] === r.lin[(a % r.cap) * 3]; };
  function fmtEv(e) {
    if (e.type === 1) return DIR_LABELS[e.value];
    if (e.type === 2) return `${e.value.toFixed(1)} in`;
    if (e.type === 3) return `-> ${DIR_LABELS[e.value]} (confirmed ${((e.tEmit - e.t) * 1000).toFixed(0)} ms later)`;
    if (e.type === 4) return `${e.value > 0 ? '+' : ''}${e.value} row${Math.abs(e.value) === 1 ? '' : 's'} ${e.value > 0 ? 'down' : 'up'}`;
    if (e.type === 5) return e.value ? 'enter' : 'leave';
    if (e.type === 6) return e.value > 0 ? 'approaching' : e.value < 0 ? 'retreating' : 'stopped';
    return String(e.value);
  }

  function drawAll(an, r, s) {
    const tr = an.traces, n = an.n;
    const evLines = an.events.filter((e) => e.type === 3 || e.type === 4).map((e) => ({ t: e.t, colour: e.type === 3 ? '#ef4444' : '#facc15' }));
    // OS orientation, relative to its first sample, resampled onto the analysis timebase
    const [a] = recorderSpan(r);
    const t0 = r.t[a % r.cap];
    const bO = new Float32Array(n).fill(NaN), gO = new Float32Array(n).fill(NaN);
    if (r.countO > 0) {
      const b0 = r.ori[1], g0 = r.ori[2];
      let j = 0;
      for (let i = 0; i < n; i++) {
        const tt = tr.t[i] * 1000 + t0;
        while (j + 1 < r.countO && r.tO[(j + 1) % r.capO] <= tt) j++;
        bO[i] = r.ori[(j % r.capO) * 3 + 1] - b0; gO[i] = r.ori[(j % r.capO) * 3 + 2] - g0;
      }
    }
    plotSeries($('cv-angle'), tr.t, [
      { data: tr.panDeg, colour: '#38bdf8' }, { data: tr.tiltDeg, colour: '#f59e0b' },
      { data: gO, colour: '#64748b', dash: [3, 3], width: 1 }, { data: bO, colour: '#64748b', dash: [1, 3], width: 1 },
    ], { yLabel: 'deg', events: evLines, minSpan: 10 });
    const lx = new Float32Array(n), ly = new Float32Array(n), lz = new Float32Array(n);
    let m0x = 0, m0y = 0, m0z = 0, cnt0 = 0;
    for (let i = 0; i < n; i++) {
      const k = ((a + i) % r.cap) * 3;
      let vx = r.lin[k], vy = r.lin[k + 1], vz = r.lin[k + 2];
      if (vx !== vx) { vx = r.acc[k]; vy = r.acc[k + 1]; vz = r.acc[k + 2]; } // fallback: raw incl. gravity, mean removed below
      lx[i] = vx; ly[i] = vy; lz[i] = vz;
      if (tr.t[i] < 0.5) { m0x += vx; m0y += vy; m0z += vz; cnt0++; }
    }
    if (cnt0) for (let i = 0; i < n; i++) { lx[i] -= m0x / cnt0; ly[i] -= m0y / cnt0; lz[i] -= m0z / cnt0; }
    plotSeries($('cv-acc'), tr.t, [{ data: lx, colour: '#38bdf8', width: 1 }, { data: ly, colour: '#22c55e', width: 1 }, { data: lz, colour: '#f59e0b', width: 1 }], { yLabel: 'm/s2', minSpan: 2, events: evLines });
    plotPath($('cv-path'), an, s.cfg);
    const pxm = pxPerModuleAt(s.cfg.standoffIn, s.fPx);
    const lo = new Float32Array(n), hi = new Float32Array(n);
    for (let i = 0; i < n; i++) { lo[i] = tr.dDIn[i] - tr.dDSigmaIn[i]; hi[i] = tr.dDIn[i] + tr.dDSigmaIn[i]; }
    plotSeries($('cv-blur'), tr.t, [{ data: tr.blurPx, colour: '#ef4444' }, { data: tr.dDIn, colour: '#38bdf8', width: 1.2 }], {
      yLabel: 'px | in', minSpan: 4, hlines: [{ v: pxm, colour: '#22c55e' }], bands: [{ lo, hi, fill: 'rgba(56,189,248,0.12)' }],
    });
  }

  function paintLive(now) {
    if (!recording) return;
    raf = requestAnimationFrame(paintLive);
    if (now - lastPaint < 66) return;
    lastPaint = now;
    const o = tracker.out;
    $('rate').textContent = `${o.rateHz.toFixed(0)} Hz  ${((now - startPerf) / 1000).toFixed(1)}s`;
    $('dir-big').textContent = DIR_ARROWS[o.dirCode];
    $('dir-conf').textContent = 'conf ' + o.dirConf.toFixed(2);
    $('v-rev').textContent = o.reversals; $('v-strokes').textContent = o.strokes + ' strokes';
    $('v-rows').textContent = o.rowSwitches; $('v-rowsmoved').textContent = 'net ' + o.rowsMoved;
    $('v-rates').textContent = `${o.panRateDps.toFixed(0)} / ${o.tiltRateDps.toFixed(0)}`;
    $('v-roll').textContent = o.rollRateDps.toFixed(0);
    if (!o.biasReady) {
      const need = tracker.cfg.biasCalMs, got = o.stillAccumMs;
      const pct = Math.max(0, Math.min(100, Math.round((got / need) * 100)));
      $('v-still').textContent = o.still ? `hold still ${pct}%` : 'hold still…';
      status(`Hold still… ${(got / 1000).toFixed(1)} / ${(need / 1000).toFixed(1)} s so the gyro bias can be learned.`);
    } else {
      if (!biasAnnounced) {
        biasAnnounced = true;
        status('Bias learned — sweep when ready.', 'ok');
      }
      $('v-still').textContent = o.still ? 'still, bias ok' : 'moving';
    }
    $('v-gyromap').textContent = lastMapNote;
    $('v-xy').textContent = `${o.xGyroIn.toFixed(0)}, ${o.yGyroIn.toFixed(0)}`; $('v-sigma').textContent = `\u00b1${o.sigmaGyroXIn.toFixed(0)} in`;
    $('v-fuse').textContent = `${o.xFuseIn.toFixed(0)}, ${o.yFuseIn.toFixed(0)}`;
    $('v-dd').textContent = `${o.dDIn.toFixed(0)} in`;
    $('v-app').textContent = (o.approach > 0 ? 'approaching' : o.approach < 0 ? 'retreating' : 'steady') + ` \u00b1${o.dDSigmaIn.toFixed(0)}`;
    $('v-blur').textContent = `${o.blurPx.toFixed(0)} px`; $('v-blurm').textContent = `${o.blurModules.toFixed(1)} modules @${(o.blurAngleDeg).toFixed(0)}\u00b0`;
    $('v-src').textContent = sawRot ? 'gyro ok' : 'no gyro'; $('v-lin').textContent = 'linear: ' + (sawLinear ? 'OS' : 'fallback') + (sawOrient ? ' + orient' : '');
  }

  function demo() {
    settings = readUi();
    const sim = generateSweep({ standoffIn: settings.cfg.standoffIn, durationS: 2, rotFrac: 0.85, seed: 3 });
    sawLinear = true;
    analyseAndShow(sim.rec, settings, 'synthetic 4x4 serpentine (2 s)');
  }

  function doExport() {
    if (!current.count) return;
    const gm = lastAnalysis && lastAnalysis.gyroMap;
    const meta = {
      ua: navigator.userAgent, settings: settings && settings.cfg, frame: settings && [settings.frameW, settings.frameH],
      exportedAt: new Date().toISOString(), sawLinear, sawOrient,
      gyroMap: (gm && gm.name) || GYRO_MAP_NAMES[liveMapId] || 'w3c',
      gyroMapSource: (gm && gm.source) || (mapLocked ? 'auto' : 'default-w3c'),
      rotPacked: 'w3c', // rot[] is always (beta, gamma, alpha), even when the cyclic map was used for analysis
      gyroMapDetect: gm && gm.detect ? { confident: gm.detect.confident, margin: gm.detect.margin, gTravel: gm.detect.gTravel, holdMean: gm.detect.holdMean, winnerName: gm.detect.winnerName } : null,
    };
    const blob = new Blob([JSON.stringify(recordingToJSON(current, meta))], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = exportFileName(); document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  async function doImport(file) {
    try {
      const obj = JSON.parse(await file.text());
      const r = recordingFromJSON(obj);
      const m = obj.meta || {};
      if (m.settings) {
        if (m.settings.standoffIn) $('in-d').value = m.settings.standoffIn;
        if (m.settings.exposureMs) $('in-exp').value = Math.round(1000 / m.settings.exposureMs);
      }
      if (m.frame) $('in-res').value = m.frame[0] + 'x' + m.frame[1];
      sawLinear = !!m.sawLinear || hasLinear(r);
      settings = readUi();
      analyseAndShow(r, settings, 'imported ' + file.name);
    } catch (e) { status('Import failed: ' + e.message, 'err'); }
  }

  $('btn-start').addEventListener('click', start);
  $('btn-stop').addEventListener('click', stop);
  $('btn-demo').addEventListener('click', demo);
  if (/[?&]demo=1/.test(location.search)) demo();
  $('btn-export').addEventListener('click', doExport);
  $('btn-import').addEventListener('click', () => $('file-import').click());
  $('file-import').addEventListener('change', (e) => { const f = e.target.files && e.target.files[0]; if (f) doImport(f); e.target.value = ''; });
  // re-run analysis with the new settings when inputs change after a recording
  for (const id of ['in-d', 'in-exp', 'in-res', 'in-ph', 'chk-fuse', 'chk-invpan', 'chk-invtilt', 'sel-gyromap']) {
    $(id).addEventListener('change', () => { if (!recording && current.count) { settings = readUi(); analyseAndShow(current, settings, 're-analysed'); } });
  }
}

if (typeof document !== 'undefined' && document.getElementById('btn-start')) init();
