# DBC

Browser-based Code 128 scanner for warehouse aisles and tote walls. It runs in Android Chrome with no build step and no runtime dependencies. Image processing, region finding, scanline extraction, decoding, and consensus all run in a Web Worker on pre-allocated typed arrays.

The operator should be the limit, not the scanner. A phone pans or walks a wall of totes; each tote carries a Code 128 label. The scanner locks those labels quickly, under aisle lighting, without inventing a payload.

Active symbology is **Code 128 only**. It does not search other formats on a failed frame.

## Goals

### Speed

Targets are for a mid-range Android phone (reference handset: Galaxy A53 5G) at a delivered 30 fps:

| Target | Budget |
| :--- | :--- |
| End-to-end lock-on | **< 100 ms** |
| Per-frame processing | **10–30 ms** (hard budget **≤ 25 ms** median on `1280×720`) |
| `1920×1080` or a native crop | median **≤ 25 ms**, p95 **≤ 33 ms** |
| Full 4×4 tote wall | every label locked in **≤ 1 s**, **0** false positives, **≥ 30 fps** delivered |

`720p` is the capture default. `4K` is avoided except as an explicit crop. Hot loops allocate nothing: no object or array literals, no string building, no fresh typed-array views inside the per-frame path. That keeps garbage collection off the frame budget.

### Resilience

Warehouse frames are tilted, shadowed, glared, and sometimes blurred. DBC does not globally threshold the frame. A global cut (Otsu or a hybrid binarizer) collapses under a shadow gradient or a glare ramp. Edges come from a local 1D derivative, gated by a running envelope of edge strength, so a dark region and a bright region on the same label can both keep their bars.

Other checks that keep false payloads near zero:

- A structure-tensor angle estimate, then oriented scanlines, with a small fallback fan when confidence is low.
- Several scanlines must agree before a payload is accepted.
- Code 128's Mod 103 checksum is required.

Clipped specular glare and crushed blacks still fail: if ink and paper become the same luma, there is no edge to find. Below about one pixel per module the bars were never sampled. Another scanline can still vote if the hotspot does not cover the whole label.

## Pipeline

| Stage | What it does |
| :--- | :--- |
| Capture | Rear camera, `1280×720`, continuous focus. Luma comes from the WebCodecs Y plane when the browser provides it, otherwise from a canvas readback. |
| Region & angle | 4× downsample, gradients, block structure tensor, bounding box and dominant angle. |
| Scanlines | Parallel 1D samples along that angle inside the region. |
| Edges | First-derivative peaks and sub-pixel zero crossings. No full-frame threshold. |
| Decode | Code 128 guard patterns, module-width ratios, cross-scanline vote, Mod 103. |

Live timing is on the HUD: `t_capture`, `t_roi`, `t_decode`, `t_total`, plus resolution, focus mode, angle, and how many scanlines agreed.

## Run

Source is plain ES modules. Serve the repo over HTTP (camera and workers need a real origin, not `file://`):

```bash
python3 -m http.server 8080
```

| Page | Use |
| :--- | :--- |
| [index.html](index.html) | Live scanner and telemetry HUD |
| [array.html](array.html) | Tilt-and-pan scanner for a tote wall |
| [sim.html](sim.html) | Interactive tote-wall camera simulator |
| [diag.html](diag.html) | On-device camera, sensor, and capture check |
| [ar.html](ar.html) | Optional wall-tracking and capture mode |

Feature flags default off, except overlay alignment and decode anchoring. Enable a named set with `?flags=name,name`, force the baseline with `?flags=none`, or turn one default off with `?flags=-decodeAnchor`. Unknown names are rejected. New decode behaviour ships behind a flag until simulation and device tapes both show no new false payloads.

### Drop-in

Copy `src/scanner.js`, `src/camera.js`, and `src/worker/` into another page:

```js
import { Code128Scanner } from './src/scanner.js';

const scanner = new Code128Scanner({
  video: document.querySelector('video'),
  resolution: '720p',
  multi: true,
  onDetect(detections) {
    for (const d of detections) console.log(d.payload);
  },
});
await scanner.start();
```

## Simulation

Synthetic walls exercise angle, distance, pitch, glare, shadow, noise, and shutter blur without a phone on the floor.

- **Interactive.** [sim.html](sim.html) renders a tote wall in WebGL and drives camera paths across it, including perspective on the lower rows.
- **Headless gate.** The same worker decodes CPU-rendered frames. Scenarios are seeded, so a regression is a changed decode set or a new false positive, not a flaky frame.

```bash
node tools/simgate.mjs --list
node tools/simgate.mjs --quick          # short subset; report JSON in gate-results/
node tests/harness.js                   # stills: 0°, 15°, 37°, 90°, shadow, glare, blur, negatives
node tools/verify.mjs                   # unit suites + same-machine A/B vs HEAD~1
node tools/verify.mjs --gate            # adds the quick SimGate, judged against baseline/thresholds.json
```

`--gate --full` is the long matrix. Hold it for a wave check rather than every edit. Threshold rules are in [docs/gate.md](docs/gate.md).

Sim numbers are not a phone. Camera profiles stay uncalibrated until device tapes are scored against them.

## Device benchmarking

Use a rear camera on the target handset, in the lighting the aisle actually has.

1. Open [diag.html](diag.html). It probes cameras, frame delivery, sensors, and an optional live Code 128 read, then exports a text and JSON report. It does not call the network. Raw camera device ids are hashed before they land in a report.
2. Scan from [index.html](index.html) or [array.html](array.html) and watch `t_total`, delivered frame rate, focus mode, and pixels per module. A label much under about 1.5 px/module is marginal; under about 1 px/module it will not read.
3. Record a short tape with `?tape=1` (or from the AR capture page). Tapes are gzip Y-plane frames plus sensor samples (`.dbct`). Keep clips short. Pair each tape with a sidecar JSON describing device, lighting, distance, and the payloads that were in view. See [tapes/README.md](tapes/README.md) and [tools/tape-format.md](tools/tape-format.md).
4. Replay on a workstation through the same worker:

```bash
node tools/replay.mjs path/to/tape.dbct
node tools/replay.mjs path/to/tape.dbct --flags=illumNorm,blurEdges
```

A flag is a candidate for default-on only when the full simulation gate passes with zero false positives **and** real tapes decode at least as well as flags-off, with no new false payloads.

## Layout

```text
index.html, array.html, sim.html, diag.html, ar.html
src/main.js, camera.js, flags.js, scanner.js
src/worker/          pipeline, derivative scanlines, Code 128 decoder
src/sim/             tote-wall simulator
src/diag/            device-check modules
tools/verify.mjs     regression and gate runner
tools/simgate.mjs    headless simulation gate
tools/replay.mjs     device-tape replay
tests/harness.js     synthetic stills and timing
docs/gate.md         how to read a gate report
```

Contributor performance rules and the zero-allocation contract are in [AGENTS.md](AGENTS.md).
