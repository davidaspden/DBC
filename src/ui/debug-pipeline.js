/**
 * Shared live tensor / RoI / scanline pipeline visualiser used by index.html
 * and array.html. Built only for the debug drawer: callers must request
 * worker `debug: true` frames solely while the debug UI is open.
 *
 * Canvas bitmaps follow the downsampled luma size (including tall portrait
 * 2160×3840 → 540×960). CSS constrains them to the panel width / a max
 * height so a phone portrait layout does not overflow horizontally.
 */

/** Tensor block colour: hue = 180 + 2·θ (θ = block orientation 0..180°), same formula as the canvas. */
export function tensorHueForDeg(deg) {
  return (180 + deg * 2) % 360;
}

const TENSOR_KEY_STOPS_CSS = [0, 22.5, 45, 67.5, 90, 112.5, 135, 157.5, 180]
  .map((d) => `hsl(${tensorHueForDeg(d)}, 92%, 50%) ${((d / 180) * 100).toFixed(1)}%`)
  .join(', ');
export const DEBUG_PIPELINE_STYLE_ID = 'dbc-debug-pipeline-css';

export const DEBUG_PIPELINE_CSS = `
.dbg-pipeline { display:flex; flex-direction:column; gap:6px; min-width:0; max-width:100%; overflow-x:hidden; }
.dbg-pipeline-title { font-size:10px; text-transform:uppercase; letter-spacing:0.05em; color:#38bdf8; font-weight:700; display:flex; justify-content:space-between; gap:8px; min-width:0; }
.dbg-pipeline-title span { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.dbg-pipeline-grid { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr); gap:6px; min-width:0; }
.dbg-pipeline-card { background:rgba(15,23,42,0.85); border:1px solid rgba(148,163,184,0.22); border-radius:6px; padding:5px; display:flex; flex-direction:column; gap:4px; min-width:0; }
.dbg-pipeline-card canvas { width:100%; height:auto; max-width:100%; display:block; background:#020617; border-radius:4px; image-rendering:pixelated; }
.dbg-pipeline-luma, .dbg-pipeline-tensor { max-height:32dvh; object-fit:contain; object-position:top center; }
.dbg-pipeline-wave { max-height:120px; }
.dbg-pipeline-caption { font-size:9px; color:#94a3b8; display:flex; justify-content:space-between; gap:6px; min-width:0; }
.dbg-pipeline-caption span { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.dbg-tensor-key { font-size:9px; line-height:1.35; color:#94a3b8; display:flex; flex-direction:column; gap:2px; min-width:0; }
.dbg-tensor-key-strip { height:6px; border-radius:2px; background:linear-gradient(90deg, ${TENSOR_KEY_STOPS_CSS}); }
.dbg-tensor-key-ticks { display:flex; justify-content:space-between; }
.dbg-tensor-key-row { display:flex; flex-wrap:wrap; gap:2px 8px; }
.dbg-tensor-key-row i { display:inline-block; width:9px; height:7px; margin-right:3px; vertical-align:middle; font-style:normal; }
.dbg-pipeline-hex { font-size:10px; color:#cbd5e1; line-height:1.4; word-break:break-all; background:#020617; border-radius:4px; padding:6px; }
`;

export function ensureDebugPipelineStyles(doc) {
  if (!doc || !doc.head || !doc.getElementById || doc.getElementById(DEBUG_PIPELINE_STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = DEBUG_PIPELINE_STYLE_ID;
  style.textContent = DEBUG_PIPELINE_CSS;
  doc.head.appendChild(style);
}

function el(doc, tag, attrs, kids) {
  const node = doc.createElement(tag);
  if (attrs) {
    if (attrs.className) node.className = attrs.className;
    if (attrs.id) node.id = attrs.id;
    if (attrs.text) node.textContent = attrs.text;
  }
  if (kids) {
    for (let i = 0; i < kids.length; i++) node.appendChild(kids[i]);
  }
  return node;
}

/**
 * Debug-only colour key for "1b. Tensor θ / Top-K": hue strip for 0..180°, bright vs dim
 * blocks, and the three box styles. Static DOM, built once.
 * @param {Document} doc
 * @returns {HTMLElement}
 */
export function buildTensorKey(doc) {
  const sw = (bg, border) => {
    const i = doc.createElement('i');
    if (bg) i.style.background = bg;
    if (border) i.style.border = border;
    return i;
  };
  const item = (swatch, text) => {
    const span = doc.createElement('span');
    span.appendChild(swatch);
    span.appendChild(doc.createTextNode(text));
    return span;
  };
  const ticks = el(doc, 'div', { className: 'dbg-tensor-key-ticks' }, ['0°', '45°', '90°', '135°', '180°'].map((t) => el(doc, 'span', { text: t })));
  const rowA = el(doc, 'div', { className: 'dbg-tensor-key-row' }, [
    item(sw('hsl(270, 92%, 55%)'), 'bright = active block'),
    item(sw('hsl(270, 35%, 18%)'), 'dim = inactive'),
  ]);
  const rowB = el(doc, 'div', { className: 'dbg-tensor-key-row' }, [
    item(sw('', '1px solid #f59e0b'), 'candidate RoI'),
    item(sw('', '1px solid #4ade80'), 'cluster #0'),
    item(sw('', '2px solid #4ade80'), 'decoded hit'),
  ]);
  return el(doc, 'div', { id: 'dbg-tensor-key', className: 'dbg-tensor-key' }, [
    el(doc, 'div', { className: 'dbg-tensor-key-strip' }),
    ticks,
    rowA,
    rowB,
  ]);
}

/**
 * Builds the compact pipeline slot DOM (same 1a/1b/2–3/4–5 layout as index.html).
 * @param {Document} doc
 * @returns {HTMLElement}
 */
export function buildDebugPipelineSlot(doc) {
  ensureDebugPipelineStyles(doc);
  const dims = el(doc, 'span', { id: 'dbg-dims', text: '--' });
  const dsInfo = el(doc, 'span', { id: 'dbg-ds-info', text: '--' });
  const clusterInfo = el(doc, 'span', { id: 'dbg-cluster-info', text: '--' });
  const runInfo = el(doc, 'span', { id: 'dbg-run-info', text: '--' });
  const luma = el(doc, 'canvas', { id: 'dbg-luma', className: 'dbg-pipeline-luma' });
  luma.width = 160;
  luma.height = 90;
  const tensor = el(doc, 'canvas', { id: 'dbg-tensor', className: 'dbg-pipeline-tensor' });
  tensor.width = 160;
  tensor.height = 90;
  const wave = el(doc, 'canvas', { id: 'dbg-wave', className: 'dbg-pipeline-wave' });
  wave.width = 340;
  wave.height = 92;
  const hex = el(doc, 'div', { id: 'dbg-hex-box', className: 'dbg-pipeline-hex', text: 'Waiting for decode…' });

  const root = el(doc, 'div', { id: 'dbg-pipeline', className: 'dbg-pipeline' }, [
    el(doc, 'div', { className: 'dbg-pipeline-title' }, [
      el(doc, 'span', { text: 'Pipeline Intermediates' }),
      dims,
    ]),
    el(doc, 'div', { className: 'dbg-pipeline-grid' }, [
      el(doc, 'div', { className: 'dbg-pipeline-card' }, [
        el(doc, 'div', { className: 'dbg-pipeline-caption' }, [
          el(doc, 'span', { text: '1a. Downsampled Y' }),
          dsInfo,
        ]),
        luma,
      ]),
      el(doc, 'div', { className: 'dbg-pipeline-card' }, [
        el(doc, 'div', { className: 'dbg-pipeline-caption' }, [
          el(doc, 'span', { text: '1b. Tensor θ / Top-K' }),
          clusterInfo,
        ]),
        tensor,
        buildTensorKey(doc),
      ]),
    ]),
    el(doc, 'div', { className: 'dbg-pipeline-card' }, [
      el(doc, 'div', { className: 'dbg-pipeline-caption' }, [
        el(doc, 'span', { text: '2–3. Scanline Waveform + Extracted Bar/Space Strip' }),
        runInfo,
      ]),
      wave,
    ]),
    el(doc, 'div', { className: 'dbg-pipeline-card' }, [
      el(doc, 'div', { className: 'dbg-pipeline-caption' }, [
        el(doc, 'span', { text: '4–5. Hex & Code 128 Raw Symbols' }),
      ]),
      hex,
    ]),
  ]);
  return root;
}

/**
 * Binds an existing or freshly built #dbg-pipeline root to canvas contexts.
 * @param {HTMLElement | null} root
 * @returns {object | null}
 */
export function bindDebugPipeline(root) {
  if (!root) return null;
  const lumaCanvas = root.querySelector('#dbg-luma');
  const tensorCanvas = root.querySelector('#dbg-tensor');
  const waveCanvas = root.querySelector('#dbg-wave');
  if (!lumaCanvas || !tensorCanvas || !waveCanvas) return null;
  const lumaCtx = lumaCanvas.getContext('2d');
  const tensorCtx = tensorCanvas.getContext('2d');
  const waveCtx = waveCanvas.getContext('2d');
  if (!lumaCtx || !tensorCtx || !waveCtx) return null;
  // Tensor colour key under the tensor canvas (index.html has static markup without it)
  const doc = root.ownerDocument;
  if (doc && !root.querySelector('#dbg-tensor-key') && tensorCanvas.parentNode) {
    ensureDebugPipelineStyles(doc);
    tensorCanvas.parentNode.insertBefore(buildTensorKey(doc), tensorCanvas.nextSibling);
  }
  lumaCanvas.classList.add('dbg-pipeline-luma');
  tensorCanvas.classList.add('dbg-pipeline-tensor');
  waveCanvas.classList.add('dbg-pipeline-wave');
  root.classList.add('dbg-pipeline');
  return {
    root,
    dims: root.querySelector('#dbg-dims'),
    dsInfo: root.querySelector('#dbg-ds-info'),
    clusterInfo: root.querySelector('#dbg-cluster-info'),
    runInfo: root.querySelector('#dbg-run-info'),
    lumaCanvas,
    tensorCanvas,
    waveCanvas,
    hexBox: root.querySelector('#dbg-hex-box'),
    lumaCtx,
    tensorCtx,
    waveCtx,
    lumaImg: null,
    lumaImgW: 0,
    lumaImgH: 0,
  };
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function setText(node, text) {
  if (node && node.textContent !== text) node.textContent = text;
}

/**
 * Paints a worker debug snapshot onto a bound pipeline view.
 * Safe to call only when `msg.debug` is present (debug UI open).
 *
 * @param {object} view  Result of bindDebugPipeline
 * @param {object} msg   Worker result message
 * @param {number} frameW
 * @param {number} frameH
 */
export function renderDebugPipeline(view, msg, frameW, frameH) {
  if (!view || !msg || !msg.debug) return;
  const dbg = msg.debug;
  const dsScale = 1 << dbg.dsShift;
  const fullW = frameW | 0;
  const fullH = frameH | 0;
  setText(view.dims, `${fullW}×${fullH} (÷${dsScale})`);
  setText(view.dsInfo, `${dbg.dsW}×${dbg.dsH}`);
  setText(view.clusterInfo, `${dbg.clusters.length} RoI`);
  const waveSrc = Array.isArray(msg.detections) && msg.detections.length > 0 ? 'hit #1 centre' : `RoI #0 line L${dbg.waveLineIdx}`;
  setText(view.runInfo, `wave: ${waveSrc} · ${dbg.runCount} runs`);

  const lumaCanvas = view.lumaCanvas;
  const lumaCtx = view.lumaCtx;
  if (lumaCanvas.width !== dbg.dsW || lumaCanvas.height !== dbg.dsH) {
    lumaCanvas.width = dbg.dsW;
    lumaCanvas.height = dbg.dsH;
    view.lumaImg = null;
  }
  if (!view.lumaImg || view.lumaImgW !== dbg.dsW || view.lumaImgH !== dbg.dsH) {
    view.lumaImg = lumaCtx.createImageData(dbg.dsW, dbg.dsH);
    view.lumaImgW = dbg.dsW;
    view.lumaImgH = dbg.dsH;
  }
  const lumaRgba = view.lumaImg.data;
  const ds = dbg.downsampled;
  for (let i = 0, j = 0; i < ds.length; i++, j += 4) {
    const v = ds[i];
    lumaRgba[j] = v;
    lumaRgba[j + 1] = v;
    lumaRgba[j + 2] = v;
    lumaRgba[j + 3] = 255;
  }
  lumaCtx.putImageData(view.lumaImg, 0, 0);

  const invDs = 1 / dsScale;
  for (let i = 0; i < dbg.scanlines.length; i++) {
    const s = dbg.scanlines[i];
    lumaCtx.strokeStyle = s.active ? '#22d3ee' : 'rgba(250, 204, 21, 0.55)';
    lumaCtx.lineWidth = s.active ? 2 : 1;
    lumaCtx.beginPath();
    lumaCtx.moveTo(s.x0 * invDs, s.y0 * invDs);
    lumaCtx.lineTo(s.x1 * invDs, s.y1 * invDs);
    lumaCtx.stroke();
  }

  const tensorCanvas = view.tensorCanvas;
  const tensorCtx = view.tensorCtx;
  if (tensorCanvas.width !== dbg.dsW || tensorCanvas.height !== dbg.dsH) {
    tensorCanvas.width = dbg.dsW;
    tensorCanvas.height = dbg.dsH;
  }
  tensorCtx.fillStyle = '#020617';
  tensorCtx.fillRect(0, 0, dbg.dsW, dbg.dsH);

  const cellPx = 8;
  for (let by = 0; by < dbg.gridH; by++) {
    for (let bx = 0; bx < dbg.gridW; bx++) {
      const idx = by * dbg.gridW + bx;
      const coh = dbg.blockCoherence[idx];
      if (coh <= 0.1) continue;
      const active = dbg.blockState[idx] > 0;
      const angRad = 0.5 * Math.atan2(dbg.blockDirSin2[idx], dbg.blockDirCos2[idx]);
      let deg = (angRad * 180) / Math.PI;
      if (deg < 0) deg += 180;
      const hue = tensorHueForDeg(deg);
      const light = active ? Math.min(62, 18 + coh * 45) : Math.min(26, coh * 22);
      const sat = active ? 92 : 35;
      tensorCtx.fillStyle = 'hsl(' + hue.toFixed(0) + ', ' + sat + '%, ' + light.toFixed(0) + '%)';
      tensorCtx.fillRect(bx * cellPx, by * cellPx, cellPx - 1, cellPx - 1);
    }
  }

  const detList = Array.isArray(msg.detections) && msg.detections.length > 0 ? msg.detections : null;
  tensorCtx.font = 'bold 10px monospace';
  const showClusterLabels = dbg.clusters.length <= 6;
  for (let c = 0; c < dbg.clusters.length; c++) {
    const cl = dbg.clusters[c];
    tensorCtx.strokeStyle = detList ? 'rgba(245, 158, 11, 0.5)' : (c === 0 ? '#4ade80' : '#f59e0b');
    tensorCtx.lineWidth = 1;
    const rx = cl.x * invDs;
    const ry = cl.y * invDs;
    const rw = cl.w * invDs;
    const rh = cl.h * invDs;
    tensorCtx.strokeRect(rx, ry, rw, rh);
    if (showClusterLabels) {
      tensorCtx.fillStyle = c === 0 ? '#4ade80' : '#f59e0b';
      tensorCtx.fillText('#' + c, rx + 2, Math.max(10, ry + 10));
    }
  }
  if (detList) {
    tensorCtx.strokeStyle = '#4ade80';
    tensorCtx.lineWidth = 2;
    for (let d = 0; d < detList.length; d++) {
      const det = detList[d];
      tensorCtx.strokeRect(det.roiX * invDs, det.roiY * invDs, det.roiW * invDs, det.roiH * invDs);
    }
    setText(view.clusterInfo, detList.length + ' hit / ' + dbg.clusters.length + ' RoI');
  }

  const wCanvas = view.waveCanvas;
  const waveCtx = view.waveCtx;
  const wW = wCanvas.width;
  const wH = wCanvas.height;
  waveCtx.fillStyle = '#020617';
  waveCtx.fillRect(0, 0, wW, wH);

  const wave = dbg.waveLuma;
  const waveTop = 4;
  const waveH = 54;
  const stripTop = 64;
  const stripH = 24;

  waveCtx.strokeStyle = 'rgba(148, 163, 184, 0.2)';
  waveCtx.lineWidth = 1;
  waveCtx.beginPath();
  waveCtx.moveTo(0, waveTop + waveH * 0.5);
  waveCtx.lineTo(wW, waveTop + waveH * 0.5);
  waveCtx.stroke();

  if (wave.length > 1) {
    const xScale = wW / (wave.length - 1);
    waveCtx.strokeStyle = '#38bdf8';
    waveCtx.lineWidth = 1.25;
    waveCtx.beginPath();
    for (let i = 0; i < wave.length; i++) {
      const px = i * xScale;
      const py = waveTop + waveH - (wave[i] / 255) * waveH;
      if (i === 0) waveCtx.moveTo(px, py);
      else waveCtx.lineTo(px, py);
    }
    waveCtx.stroke();

    waveCtx.fillStyle = '#e2e8f0';
    waveCtx.fillRect(0, stripTop, wW, stripH);

    let posPx = 0;
    const scaleRun = wW / wave.length;
    for (let r = 0; r < dbg.runCount; r++) {
      const runPx = dbg.runWidthsQ8[r] / 256;
      const x0 = posPx * scaleRun;
      const rw = Math.max(0.75, runPx * scaleRun);
      if (dbg.runIsBar[r] === 1) {
        waveCtx.fillStyle = '#090d14';
        waveCtx.fillRect(x0, stripTop, rw, stripH);
      }
      waveCtx.fillStyle = dbg.runIsBar[r] === 1 ? '#22c55e' : '#f43f5e';
      waveCtx.fillRect(x0, stripTop - 4, 1, 4);
      posPx += runPx;
    }
  }

  if (view.hexBox) {
    if (detList && detList.length > 1) {
      let html = '<div style="color:#4ade80;font-weight:700;margin-bottom:3px;">' + detList.length + ' CODE 128 DECODED (wave shows #1: ' + escapeHtml(detList[0].payload) + ')</div>';
      html += '<div style="color:#facc15;margin-bottom:4px;">#1 SYMS: ' + escapeHtml(detList[0].symbolsHex || '') + '</div>';
      for (let i = 0; i < detList.length; i++) {
        const d = detList[i];
        html += '<div><span style="color:#4ade80;">#' + (i + 1) + ' ' + escapeHtml(d.payload) + '</span> <span style="color:#7dd3fc;">[' + escapeHtml(d.payloadHex || '') + ']</span></div>';
      }
      view.hexBox.innerHTML = html;
    } else if (msg.detected === 1 && msg.payload) {
      view.hexBox.innerHTML =
        '<div style="color:#4ade80;font-weight:700;">ASCII: ' + escapeHtml(msg.payload) + '</div>' +
        '<div style="color:#7dd3fc;">HEX  : ' + escapeHtml(msg.payloadHex || '') + '</div>' +
        '<div style="color:#facc15;">SYMS : ' + escapeHtml(msg.symbolsHex || '') + '</div>';
    } else {
      view.hexBox.textContent =
        'No Code 128 lock (RoI conf=' + (msg.roiConfidence || 0).toFixed(2) + ', θ=' + (msg.thetaDeg || 0).toFixed(1) + '°, runs=' + dbg.runCount + ')';
    }
  }
}
