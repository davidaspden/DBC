# M9 — Offline AR Replay & Scoring (`src/ar/score.js`, `tools/ar-replay.mjs`)

Deterministic offline replay and scoring harness for raw dotted-wall `.dbct` v1 AR tapes.
Replays each frame through the real M4 wall tracker (`src/ar/tracker.js`), M5 photometry estimator
(`src/ar/photometry.js`), M6 label compositor (`src/ar/compose.js`), real Code 128 worker
(`processFrameMulti`), and the real array mapper (`createPanArrayMapper` / `createOrientationTracker`).

## CLI Usage

```bash
node tools/ar-replay.mjs <tape.dbct> [options]
```

Options:
- `--layout <file.json>` — M0 layout JSON or `.layout.json` sidecar (auto-discovered next to `<tape.dbct>` if omitted).
- `--flags=<spec>` — Worker flag set (`off`, `W-fc`, `W-all`, `strict`, or comma-separated flag names such as `cribMatch,requirePrefix`). Default: `off`.
- `--seed=<int>` — Seed for `mulberry32` PRNG (never `Math.random`). Default: `1`.
- `--hfov=<deg>` — Horizontal FOV across frame width in degrees. Default: tape header `meta.hfovDeg` or `60`.
- `--raw` / `--no-compose` — Skip M6 compositing to run a dots-as-negatives false-positive check.
- `--fc` / `--legacy-label` — Use FC `2x3.5 in` (`tsX...`) labels (default) or legacy `2x6 in` labels.
- `--start-orientation=<id>` — Array mapper start orientation (`upright`, `rot90`, `rot180`, `rot270`, `tilted`). Default: `upright`.
- `--deterministic` — Suppress volatile wall-clock `workerMs` samples so repeated runs emit byte-identical JSON.
- `--json <out.json>` — Write JSON report to a file instead of stdout.

## Programmatic API

- `replayArTape(parsedTape, opts)` (`tools/ar-replay.mjs`): runs the full M4 -> M5 -> M6 -> worker -> scorer pipeline on a `parseTapeBytes()` result.
- `createArScorer(opts)` (`src/ar/score.js`): browser- and Node-compatible per-frame scorer (reusable by M10 live AR page).
- `scoreArrayMapperOnArRun(opts)` (`src/ar/score.js`): drives the real array mapper from recorded detections and sensor samples.
- `stripVolatileArMetrics(summary)` (`src/ar/score.js`): strips wall-clock `workerMs` and `workerMsA53` for byte-identical determinism checks.

## Output Schema (`dbc-ar-replay-v1`)

`simgate`-compatible summary object:

```json
{
  "schema": "dbc-ar-replay-v1",
  "composited": true,
  "framesProcessed": 8,
  "seed": 1,
  "layoutId": "ar-tierB-4x4-16x14",
  "hfovDeg": 38,
  "coverage": {
    "decodedCount": 1,
    "expectedCount": 16,
    "ratio": 0.0625,
    "lockedAll": false,
    "decodedPayloads": ["tsX..."],
    "missingPayloads": ["..."],
    "timeToFirstSecByLabel": { "tsX...": 0 },
    "perLabel": { "tsX...": { "decoded": true, "framesDecoded": 8, "timeToFirstSec": 0 } }
  },
  "falsePositives": {
    "total": 0,
    "unexpectedPayload": 0,
    "noLabelUnderRoi": 0,
    "uncompositedNegative": 0,
    "events": []
  },
  "timeToAllSec": null,
  "workerMs": { "mean": 4.2, "p50": 4.1, "p95": 5.0, "max": 5.2, "samples": 8 },
  "workerMsA53": { "deviceFactor": 2.5, "mean": 10.5, "p50": 10.25, "p95": 12.5, "max": 13.0 },
  "tracker": {
    "totalFrames": 8,
    "lockedFrames": 8,
    "coastingFrames": 0,
    "lostFrames": 0,
    "disabledFrames": 0,
    "availability": 1,
    "rmsPx": { "mean": 0.12, "p50": 0.11, "p95": 0.18, "max": 0.19 },
    "poseJitter": { "samples": 6, "posIn": 0.01, "angleDeg": 0.02 },
    "truthErr": null
  },
  "overlay": {
    "samples": 8,
    "frameErrPx": { "mean": 8.4, "p50": 8.1, "p95": 11.2, "max": 11.5 },
    "errFracLabelHeight": { "mean": 0.023, "p50": 0.022, "p95": 0.031, "max": 0.032 },
    "boxIou": { "mean": 0.72, "p50": 0.73 },
    "overlayAlignOnCssPx": { "mean": 3.8, "p50": 3.7, "p95": 5.1, "max": 5.2 },
    "overlayAlignOffCssPx": { "mean": 24.5, "p50": 24.1, "p95": 28.0, "max": 29.1 },
    "viewport": { "cssW": 412, "cssH": 915, "fit": "cover" }
  },
  "arrayMapper": {
    "sensorSource": "tape-q",
    "startCorner": "pose",
    "startOrientation": "upright",
    "detections": 8,
    "placed": 8,
    "correct": 8,
    "wrong": 0,
    "unplaced": 0,
    "attribution": 1,
    "readCells": 1,
    "correctCells": 1,
    "wrongCells": 0,
    "conflictCells": 0,
    "falseConflicts": 0,
    "coverage": 0.0625,
    "driftIn": { "mean": 0.05, "p95": 0.1, "max": 0.12, "final": 0.08 },
    "timeToZeroSec": 0,
    "zeroEvents": 1,
    "autoZeroFiredAtSec": null,
    "remapFixes": 0,
    "axisRemapId": 0,
    "hold": null,
    "wrongLog": []
  },
  "camera": {
    "fps": 30,
    "derivedFps": 30,
    "exposureMs": null,
    "exposureTimeRaw": 20,
    "iso": 200,
    "width": 1080,
    "height": 1920
  },
  "flags": {
    "id": "off",
    "worker": [],
    "page": [],
    "workerMask": 0,
    "verticalMode": false
  }
}
```
