# DBC Frame & Sensor Tape Format (`.dbct` v1)

Zero-dependency binary container for recording live phone Y-plane luma frames + sensor samples (`src/tape/record.js`) and replaying them deterministically in Node.js (`tools/replay.mjs`).

## Binary Layout

| Offset | Field | Format |
| :--- | :--- | :--- |
| `0..3` | Magic | ASCII `"DBCT"` |
| `4..7` | Version | `uint32 LE` (`1`) |
| `8..11` | Header JSON length `H` | `uint32 LE` |
| `12..12+H-1` | Header JSON (UTF-8) | `{ version: 1, createdUtc, width, height, codec: "gzip" \| "raw", sensorCount, frameCount, meta }` |
| Followed by `frameCount` Frame Records: | | |
| `+0..3` | Frame meta JSON length `M` | `uint32 LE` |
| `+4..7` | Luma payload byte length `L` | `uint32 LE` |
| `+8..8+M-1` | Frame meta JSON (UTF-8) | `{ frameId, tFrameMs, width, height, cropX, cropY, expectedPayloads, sensorSample }` |
| `+8+M..8+M+L-1` | Luma bytes (`width * height`) | Gzip-compressed (`codec === "gzip"`) or raw `Uint8Array` (`codec === "raw"`) |

## `sensorSample` fields read by the sim (T1, append-only)

`src/sim/tape-pose.js` (`readTapeSensors`) reads only the header and each frame's meta, never the luma. Fields used from `frameMeta.sensorSample` (all optional):

| Field | Meaning |
| :--- | :--- |
| `q` | `[x, y, z, w]` orientation, wall-normal frame (`quatFromPanTiltRollDeg`: pan right +, tilt up +, roll CCW +) |
| `wPanDps`, `wPitchDps` | angular rates in deg/s (pan right +, tilt up +) |
| `wRollDps` | roll rate in deg/s (roll CCW +) |
| `rotRate.alpha` | raw device roll rate; only used when the caller passes a `rollSign` |
| `accel` | `{x, y, z}` m/s^2; only used for the optional stance sway |
| `simPose` | `{x, y, z, yawDeg, pitchDeg, rollDeg}`, written by `tools/sim-to-tape.mjs` and the A10 slide-map log |

The tape clock is `frameMeta.tFrameMs`.

## AR Wall Mode Metadata Addendum (M8, append-only)

`src/ar/tape.js` (behind the `arRecordRaw` sim flag) wraps `src/tape/record.js` without altering the `.dbct` v1 binary layout. Older readers and `tools/replay.mjs` ignore the additive JSON keys below and replay AR tapes without error.

### Header `meta` additions

| Field | Type | Default | Meaning |
| :--- | :--- | :--- | :--- |
| `mode` | `string` | `"ar-raw"` | `"ar-raw"` for raw uncomposited frames, `"ar-composited"` when opt-in composited frames are recorded |
| `layoutId` | `string` | `"ar-unknown"` | Deterministic M0 layout identifier matching the paired `.layout.json` sidecar |
| `composited` | `boolean` | `false` | `false` when all frames are raw uncomposited Y-plane luma; `true` if composited mode was enabled globally or on any frame |
| `device`, `lighting`, `notes` | `string` | `""` | Optional capture session annotations |

### Per-frame `meta.camera` and `meta.ar`

Every AR frame record may carry additive `meta.camera` and `meta.ar` objects alongside the standard `.dbct` v1 keys. All fields are optional and default to `null` when unavailable (for example when PP2 `exposureTime` / `iso` / `fps` are unsupported by the browser or when tracker / photometry are not attached):

```json
{
  "camera": {
    "exposureTime": 40,
    "iso": 250,
    "fps": 30,
    "width": 1080,
    "height": 1920,
    "zoom": 1.0,
    "focusDistance": 0.35
  },
  "ar": {
    "layoutId": "ar-tierA-4x4-16x14",
    "composited": false,
    "tracker": {
      "state": "LOCKED",
      "nDots": 18,
      "inliers": 16,
      "rmsPx": 0.42,
      "H": [1, 0, 0, 0, 1, 0, 0, 0, 1],
      "pose": { "x": 32.0, "y": 28.0, "z": -36.0, "yaw": 1.2, "pitch": -0.8, "roll": 0.3 },
      "truthCell": { "row": 1, "col": 2 }
    },
    "photometry": {
      "valid": true,
      "whitePoint": 212.5,
      "blackPoint": 24.0,
      "shadingGx": -0.04,
      "shadingGy": 0.02,
      "noiseSigma": 2.15,
      "psfSigmaPx": 0.85,
      "psfSigmaMin": 0.78,
      "psfSigmaMax": 0.94
    },
    "camera": {
      "exposureTime": 40,
      "iso": 250,
      "fps": 30,
      "width": 1080,
      "height": 1920,
      "zoom": 1.0,
      "focusDistance": 0.35
    }
  }
}
```

- **Raw mode (default):** `composited: false`, `expectedPayloads: []`. Records uncomposited wall luma so offline AR replay can re-composite labels under multiple synthetic label/defect profiles.
- **Opt-in composited mode:** Pass `composited: true` to `createArTapeRecorder` or per-frame `pushFrame({ ..., composited: true })`. Sets `meta.ar.composited = true` on those frames and `header.meta.composited = true`.
- **Backwards compatibility:** `parseArFrameMeta(frameMeta)` tolerates legacy non-AR `.dbct` frames and missing optional fields (`exposureTime`, `iso`, `fps`, `tracker`, `photometry`) by returning `null` for absent values.

### `.layout.json` Sidecar Format

Each AR tape pairs with a JSON sidecar produced by `recorder.buildSidecar()` so offline replay can reconstruct the exact wall geometry and measured overrides via `deserializeArLayout(sidecar.layout)`:

```json
{
  "version": 1,
  "kind": "dbc-ar-tape-sidecar",
  "createdUtc": "2026-01-01T00:00:00.000Z",
  "tapeFilename": "dbc-ar-raw-session.dbct",
  "layoutId": "ar-tierA-4x4-16x14-m1234abcd",
  "composited": false,
  "device": "Galaxy-A53",
  "lighting": "normal",
  "notes": "",
  "cameraSummary": { "exposureTime": 40, "iso": 250, "fps": 30, "width": 1280, "height": 720, "zoom": 1, "focusDistance": 0.35 },
  "stats": { "frameCount": 300, "storedBytes": 18432000, "durationSec": 10.0 },
  "layout": { "...serializeArLayout(layout)..." }
}
```

### Size Guidance

- **Budget ceiling:** Keep recorded tapes **under 400 MB** (`AR_TAPE_MAX_BYTES_CEILING = 400 MiB`) for a **60 s** session at `1080x1920` gzipped.
- Uncropped `1080x1920` at 30 fps is ~3.56 GiB raw over 60 s; even with matte-wall gzip compression (~15–35%), high-ISO sensor noise can push full-frame 1080p above the 400 MB ceiling.
- **For long sessions:** Crop to the guide band (`computeCentreBandCrop`), switch capture resolution to **720p (`1280x720`)**, or increase `everyNth` (e.g. `2` or `3`) to stay comfortably below 400 MB and avoid mobile browser memory pressure.

## Compact frames (ZIG-36, `tapeCompact`)

Compact tapes are still `.dbct` v1 (same container, same parser). The header sets
`meta.compact = true`, `meta.compactScale = 4` and adds `offeredFrames`, `skippedFrames`,
`keepReasons` (`first | decode | roi | gyro | motion | heartbeat`) and `capReason`
(`frames | bytes | duration | null`).

Each kept frame's decompressed payload is:

1. **Context plane** `ctxW x ctxH` (`ceil(width/4) x ceil(height/4)`): 4x4 box mean with
   `(sum + 8) >> 4` rounding — the same grid as `roi.js` Pass 1a, so a nearest-neighbour
   re-expand gives Stage 1 the exact downsample it saw live.
2. **Crops** in `meta.compact.crops` order, each `[x, y, w, h]` (x, y 4-aligned) stored row by row
   at full resolution. Crops come from the decoded RoIs, the primary RoI and then the worker's
   Stage 1 clusters in rank order until `cropBudgetFrac` (30%) of the frame is covered.

`meta.compact = { v: 1, full: 0, scale: 4, ctxW, ctxH, crops, reason }`; when the decoded RoIs
alone cover > 85% of the frame the whole luma plane is stored and `full: 1`.
Optional `meta.live = { flags, ... }` records the live worker flags / estimates for the frame.

Frames are kept only on change: first frame, decode-set change, RoI move (> 24 px), gyro
> 15 deg/s, context mean-abs-diff >= 3, or every 10th offered frame (heartbeat).

`tools/replay.mjs` expands compact frames to full `width x height` luma before replay, so every
`--worker-flags=` combo runs unchanged. Pixels outside the crops are blocky 4x context, so a
label that was not in any crop live can only be found by Stage 1, not decoded.

Caps (`TAPE_CAPS` in `src/tape/record.js`): full 450 frames / 128 MiB / 30 s;
compact 2700 frames / 192 MiB / 120 s.
