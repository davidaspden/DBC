#!/usr/bin/env node
/**
 * R9 — Zero-dependency headless Chrome / Chromium / Edge CDP smoke runner (`tools/browser-smoke.mjs`).
 *
 * Launches a local static HTTP server + headless browser (with SwiftShader WebGL) over
 * the Chrome DevTools Protocol using Node's built-in `http`, `WebSocket`, and `fetch`:
 *   1. Loads `array.html` and verifies DOM hooks + zero runtime/console errors.
 *   2. Loads `sim.html` (with optional `--preset` and `--flags`), runs for `--sim-sec`, and reads HUD metrics.
 *   3. Loads `tools/gl-parity.html` (unless `--skip-parity`), clicks `#run`, and reads `window.__parity`.
 *
 * When no Chrome/Chromium/Edge binary is found on the host, degrades cleanly to exit 0 ("skipped").
 *
 * Usage:
 *   node tools/browser-smoke.mjs [--browser path] [--preset a53-8-720] [--flags vertFallback,cribMatch]
 *                                [--sim-sec 4] [--skip-parity] [--timeout-ms 25000] [--json out.json]
 */

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, '..');

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.pgm': 'application/octet-stream',
  '.gz': 'application/gzip',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
});

export function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    browser: null,
    preset: 'a53-8-720',
    flags: '',
    simSec: 4,
    skipParity: false,
    timeoutMs: 25000,
    jsonPath: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--skip-parity') {
      opts.skipParity = true;
    } else if (a.startsWith('--browser=')) {
      opts.browser = a.slice('--browser='.length);
    } else if (a === '--browser' && argv[i + 1]) {
      opts.browser = argv[++i];
    } else if (a.startsWith('--preset=')) {
      opts.preset = a.slice('--preset='.length);
    } else if (a === '--preset' && argv[i + 1]) {
      opts.preset = argv[++i];
    } else if (a.startsWith('--flags=')) {
      opts.flags = a.slice('--flags='.length);
    } else if (a === '--flags' && argv[i + 1]) {
      opts.flags = argv[++i];
    } else if (a.startsWith('--sim-sec=')) {
      opts.simSec = Math.max(0.5, Number(a.slice('--sim-sec='.length)) || 4);
    } else if (a === '--sim-sec' && argv[i + 1]) {
      opts.simSec = Math.max(0.5, Number(argv[++i]) || 4);
    } else if (a.startsWith('--timeout-ms=')) {
      opts.timeoutMs = Math.max(2000, Number(a.slice('--timeout-ms='.length)) || 25000);
    } else if (a === '--timeout-ms' && argv[i + 1]) {
      opts.timeoutMs = Math.max(2000, Number(argv[++i]) || 25000);
    } else if (a.startsWith('--json=')) {
      opts.jsonPath = a.slice('--json='.length);
    } else if (a === '--json' && argv[i + 1]) {
      opts.jsonPath = argv[++i];
    }
  }
  return opts;
}

export function findBrowserBinary(explicitPath = null, env = process.env, existsFn = fs.existsSync) {
  if (explicitPath === 'none') return null;
  if (explicitPath) {
    return existsFn(explicitPath) ? explicitPath : null;
  }
  if (env && env.CHROME_PATH && existsFn(env.CHROME_PATH)) {
    return env.CHROME_PATH;
  }

  const pf = (env && env.ProgramFiles) || 'C:\\Program Files';
  const pf86 = (env && env['ProgramFiles(x86)']) || 'C:\\Program Files (x86)';
  const local = (env && env.LocalAppData) || '';

  const candidates = [
    // Windows Chrome / Edge
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    local ? path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
    path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    // Linux
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    // macOS
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ].filter(Boolean);

  for (const p of candidates) {
    if (existsFn(p)) return p;
  }
  return null;
}

export function createStaticRequestHandler(rootDir = DEFAULT_ROOT) {
  const resolvedRoot = path.resolve(rootDir);
  return (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      let rel = decodeURIComponent(reqUrl.pathname || '/');
      if (rel === '/') rel = '/index.html';
      const target = path.resolve(resolvedRoot, '.' + rel);
      const relCheck = path.relative(resolvedRoot, target);
      if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Forbidden');
        return;
      }
      if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not found');
        return;
      }
      const ext = path.extname(target).toLowerCase();
      const mime = MIME_TYPES[ext] || 'application/octet-stream';
      const data = fs.readFileSync(target);
      res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store' });
      res.end(data);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end(err && err.message ? err.message : String(err));
    }
  };
}

export function startStaticServer(rootDir = DEFAULT_ROOT) {
  const server = http.createServer(createStaticRequestHandler(rootDir));

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        port: addr.port,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

export function createCdpClient(wsUrl) {
  if (typeof WebSocket === 'undefined') {
    throw new Error('Built-in WebSocket is required (Node >= 22)');
  }
  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();
  const ws = new WebSocket(wsUrl);

  const openPromise = new Promise((resolve, reject) => {
    const onOpen = () => {
      ws.removeEventListener('error', onErr);
      resolve();
    };
    const onErr = (ev) => {
      ws.removeEventListener('open', onOpen);
      reject(new Error(`CDP WebSocket error: ${ev?.message || 'connection failed'}`));
    };
    ws.addEventListener('open', onOpen, { once: true });
    ws.addEventListener('error', onErr, { once: true });
  });

  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
    if (msg.id !== undefined) {
      const entry = pending.get(msg.id);
      if (entry) {
        pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(`${entry.method}: ${msg.error.message || JSON.stringify(msg.error)}`));
        else entry.resolve(msg.result || {});
      }
      return;
    }
    if (msg.method) {
      const list = listeners.get(msg.method);
      if (list) {
        for (const fn of list) fn(msg.params || {});
      }
    }
  });

  ws.addEventListener('close', () => {
    for (const [id, entry] of pending) {
      pending.delete(id);
      entry.reject(new Error(`CDP connection closed before ${entry.method} completed`));
    }
  });

  async function send(method, params = {}, timeoutMs = 15000) {
    await openPromise;
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) {
          reject(new Error(`CDP timeout waiting for ${method}`));
        }
      }, timeoutMs);
      pending.set(id, {
        method,
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  function on(method, fn) {
    if (!listeners.has(method)) listeners.set(method, []);
    listeners.get(method).push(fn);
  }

  function close() {
    try { ws.close(); } catch {}
  }

  return { send, on, close };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForDevToolsWs(child, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for browser DevTools endpoint. stderr:\n${stderr}`));
    }, timeoutMs);

    const onData = (chunk) => {
      stderr += chunk.toString('utf8');
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        child.stderr.off('data', onData);
        resolve(m[1]);
      }
    };
    child.stderr.on('data', onData);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Browser exited prematurely with code ${code}. stderr:\n${stderr}`));
    });
  });
}

async function resolvePageTargetWsUrl(browserWsUrl) {
  const u = new URL(browserWsUrl);
  const httpBase = `http://${u.hostname}:${u.port}`;
  for (let i = 0; i < 20; i++) {
    try {
      const res = await fetch(`${httpBase}/json/list`);
      if (res.ok) {
        const list = await res.json();
        const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) return page.webSocketDebuggerUrl;
      }
    } catch {}
    await sleep(100);
  }
  const createRes = await fetch(`${httpBase}/json/new?about:blank`, { method: 'PUT' });
  const created = await createRes.json();
  if (!created?.webSocketDebuggerUrl) {
    throw new Error('Could not acquire page WebSocket debugger URL');
  }
  return created.webSocketDebuggerUrl;
}

async function evalJs(cdp, expression, timeoutMs = 15000) {
  const res = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  }, timeoutMs);
  if (res.exceptionDetails) {
    const text = res.exceptionDetails.text || res.exceptionDetails.exception?.description || 'Runtime exception';
    throw new Error(text);
  }
  return res.result ? res.result.value : undefined;
}

async function navigateAndSettle(cdp, url, timeoutMs) {
  const loadDone = new Promise((resolve) => {
    const handler = () => resolve();
    cdp.on('Page.loadEventFired', handler);
    setTimeout(resolve, timeoutMs);
  });
  await cdp.send('Page.navigate', { url }, timeoutMs);
  await loadDone;
  await sleep(300);
}

export async function runBrowserSmoke(opts = {}) {
  const rootDir = opts.rootDir || DEFAULT_ROOT;
  const browserPath = findBrowserBinary(opts.browserPath ?? opts.browser ?? null);
  if (!browserPath) {
    return {
      ok: true,
      skipped: true,
      reason: 'no Chrome/Chromium/Edge binary found',
    };
  }

  const preset = opts.preset || 'a53-8-720';
  const flags = opts.flags || '';
  const simSec = Number.isFinite(opts.simSec) ? opts.simSec : 4;
  const skipParity = Boolean(opts.skipParity);
  const timeoutMs = opts.timeoutMs || 25000;

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbc-cdp-'));
  const srv = await startStaticServer(rootDir);
  let child = null;
  let cdp = null;

  const pageErrors = [];
  const consoleErrors = [];

  try {
    const args = [
      '--headless=new',
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--disable-gpu-sandbox',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--mute-audio',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ];
    child = spawn(browserPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    const browserWs = await waitForDevToolsWs(child, timeoutMs);
    const pageWs = await resolvePageTargetWsUrl(browserWs);
    cdp = createCdpClient(pageWs);

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');

    cdp.on('Runtime.exceptionThrown', (params) => {
      const desc = params?.exceptionDetails?.exception?.description
        || params?.exceptionDetails?.text
        || 'Unknown runtime exception';
      pageErrors.push(desc);
    });
    cdp.on('Runtime.consoleAPICalled', (params) => {
      if (params?.type === 'error') {
        const msg = (params.args || []).map((a) => a.value ?? a.description ?? '').join(' ').trim();
        if (msg) consoleErrors.push(msg);
      }
    });

    // 1. array.html check (H8 extracted module load + hooks)
    const errStartArray = pageErrors.length;
    await navigateAndSettle(cdp, `${srv.baseUrl}/array.html`, timeoutMs);
    await sleep(400);
    const arrayProbe = await evalJs(cdp, `({
      hasHud: Boolean(document.getElementById('cam-hud')),
      hasStart: Boolean(document.getElementById('btn-start')),
      hasCells: Boolean(document.getElementById('m-cells')),
      status: document.getElementById('status-text')?.textContent || '',
    })`);
    const arrayErrors = pageErrors.slice(errStartArray);

    // 2. sim.html check
    const errStartSim = pageErrors.length;
    const simQuery = flags ? `?flags=${encodeURIComponent(flags)}` : '';
    await navigateAndSettle(cdp, `${srv.baseUrl}/sim.html${simQuery}`, timeoutMs);
    await sleep(300);
    await evalJs(cdp, `(() => {
      const chip = document.querySelector('[data-preset=${JSON.stringify(preset)}]');
      if (chip) chip.click();
    })()`);
    await sleep(Math.round(simSec * 1000));
    const simMetrics = await evalJs(cdp, `({
      coverage: document.getElementById('m-cov')?.textContent?.trim() || '',
      time: document.getElementById('m-time')?.textContent?.trim() || '',
      worker: document.getElementById('m-worker')?.textContent?.trim() || '',
      fps: document.getElementById('m-fps')?.textContent?.trim() || '',
      ppm: document.getElementById('m-ppm')?.textContent?.trim() || '',
      blur: document.getElementById('m-blur')?.textContent?.trim() || '',
      flags: document.getElementById('m-flags')?.textContent?.trim() || '',
      summary: document.getElementById('m-lock-summary')?.textContent?.trim() || '',
    })`);
    const simErrors = pageErrors.slice(errStartSim);

    // 3. tools/gl-parity.html check
    let parity = { skipped: skipParity };
    let parityErrors = [];
    if (!skipParity) {
      const errStartParity = pageErrors.length;
      await navigateAndSettle(cdp, `${srv.baseUrl}/tools/gl-parity.html`, timeoutMs);
      await evalJs(cdp, `(() => { document.getElementById('run')?.click(); })()`);
      const deadline = Date.now() + timeoutMs;
      let result = null;
      while (Date.now() < deadline) {
        result = await evalJs(cdp, `window.__parity ? {
          allPass: Boolean(window.__parity.allPass),
          gpu: window.__parity.gpu || '',
          softwareRenderer: Boolean(window.__parity.swRender),
        } : null`);
        if (result) break;
        await sleep(250);
      }
      parityErrors = pageErrors.slice(errStartParity);
      parity = result
        ? { skipped: false, timedOut: false, ...result }
        : { skipped: false, timedOut: true, allPass: false };
    }

    const ok =
      arrayProbe.hasHud &&
      arrayProbe.hasStart &&
      arrayErrors.length === 0 &&
      simErrors.length === 0 &&
      parityErrors.length === 0 &&
      (skipParity || parity.allPass === true);

    return {
      ok,
      skipped: false,
      browserPath,
      preset,
      flags: flags || 'none',
      simSec,
      array: { ...arrayProbe, errors: arrayErrors },
      sim: { ...simMetrics, errors: simErrors },
      parity: { ...parity, errors: parityErrors },
      consoleErrors,
    };
  } finally {
    if (cdp) cdp.close();
    if (child && child.exitCode === null) {
      try { child.kill('SIGKILL'); } catch {}
    }
    await srv.close();
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const cli = parseCliArgs();
  runBrowserSmoke(cli)
    .then((res) => {
      if (cli.jsonPath) {
        fs.writeFileSync(path.resolve(cli.jsonPath), JSON.stringify(res, null, 2));
      }
      if (res.skipped) {
        console.log(`[browser-smoke] skipped: ${res.reason}`);
        process.exit(0);
      }
      console.log(`[browser-smoke] browser=${res.browserPath}`);
      console.log(`  array.html : hud=${res.array.hasHud} start=${res.array.hasStart} errors=${res.array.errors.length}`);
      console.log(`  sim.html   : preset=${res.preset} cov="${res.sim.coverage}" time="${res.sim.time}" worker="${res.sim.worker}" fps="${res.sim.fps}" flags="${res.sim.flags}" errors=${res.sim.errors.length}`);
      if (!res.parity.skipped) {
        console.log(`  gl-parity  : allPass=${res.parity.allPass} timedOut=${Boolean(res.parity.timedOut)} sw=${res.parity.softwareRenderer} gpu="${res.parity.gpu}" errors=${res.parity.errors.length}`);
      } else {
        console.log('  gl-parity  : skipped');
      }
      if (res.consoleErrors.length > 0) {
        console.log(`  consoleErr : ${res.consoleErrors.length} (${res.consoleErrors[0]})`);
      }
      process.exit(res.ok ? 0 : 1);
    })
    .catch((err) => {
      console.error('[browser-smoke] fatal:', err && err.stack ? err.stack : err);
      process.exit(1);
    });
}
