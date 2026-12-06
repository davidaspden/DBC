# DBC Tape & AR Capture Workflow

Concise reference for recording `.dbct` frame/sensor tapes across the three capture modes (**A. Plain tapes**, **B. AR dotted-wall tapes**, **C. Simulator tapes**) and replaying/scoring them offline in Node.js.

---

## A. Plain Tapes (`index.html?tape=1` or `array.html?tape=1`)

Use plain tapes to capture real camera frames (plus gyro/quaternion samples on `array.html`) on the floor or at a desk.

1. Open `index.html?tape=1` or `array.html?tape=1` (enables the `tapeRecord` flag), or tap **Turn on tape mode** under the tape how-to.
2. Start the camera. Tick **Compact** for long or repeated sweeps (default from the `tapeCompact` flag).
3. Tap the red **● REC** button. A red banner across the top shows `REC s · frames · MB/cap` and the screen edge glows red.
   - Tap **■ Stop** (banner or button), or it auto-stops at the cap: full 450 frames / 128 MB / 30 s, compact 2700 frames / 192 MB / 120 s.
4. A sheet slides up: fill **Lighting**, **Notes** and **Distance (in)** (pre-filled on `array.html`), then
   **Share** (Web Share; Android Chrome only shares known file types, so it may send `<stem>.dbct.txt` + `.json.txt`, which `replay.mjs` reads as-is) or **Download** (`dbc-<page>-<YYYYMMDD-HHMMSS>.dbct` plus the `.json` sidecar). **Discard** drops it.
5. Place both files in `tapes/` and replay/score offline:
   ```sh
   node tools/replay.mjs tapes/dbc-index-20261129-170000.dbct --vertical
   node tools/gate/tape-score.mjs --dir tapes
   ```

---

## B. AR Dotted-Wall Tapes (`ar.html?sim=arWall`)

Use AR dotted-wall tapes to record real camera optics, shutter blur, lighting, and gyro motion against a calibrated dot lattice, then composite synthetic Code 128 labels deterministically offline or live.

1. Generate printable wall dot markers and layout JSON with `tools/ar-markers.mjs`:
   ```sh
   node tools/ar-markers.mjs --tier B --cols 4 --rows 4 --out ar-markers/
   ```
2. Open `ar.html?sim=arWall` (or tap **Enable AR wall mode** on `ar.html`).
3. Verify or import your wall layout (including any tape-measured `xs`/`ys` coordinates) in the **Wall Marker Layout Editor**.
4. Start camera & sensors, tap the video to seed a cell if needed, and tap **Record Raw Tape (.dbct)** plus **Download Layout Sidecar**.
5. Replay and score deterministically offline across flag sets:
   ```sh
   node tools/ar-replay.mjs tapes/<ar-name>.dbct --layout tapes/<ar-name>.layout.json --flags=W-fc
   ```

---

## C. Simulator Tapes (`sim.html?sim=simTapePose`)

Use the WebGL 4×4 tote-wall simulator to export deterministic synthetic `.dbct` tapes with embedded ground-truth `expectedPayloads` (and camera pose metadata when `simTapePose` is enabled).

1. Open `sim.html?sim=simTapePose` (or toggle `simTapePose` in the Debug panel).
2. Pick a motion path / camera profile and export a `.dbct` tape from the simulator controls.
3. Replay and score with the same offline tools:
   ```sh
   node tools/replay.mjs tapes/<sim-name>.dbct --vertical
   node tools/gate/tape-score.mjs tapes/<sim-name>.dbct
   ```

---

## Related Docs
- [`docs/floor-capture-kit.md`](floor-capture-kit.md) — Galaxy A53 5G floor capture checklist and sidecar JSON schema.
- [`docs/ar-replay.md`](ar-replay.md) — Offline AR replay & scoring options.
- [`tools/tape-format.md`](../tools/tape-format.md) — Binary `.dbct` v1 and `meta.ar` format specification.

## Compact tapes and flag combos (ZIG-36)

Tick **Compact** in the tape panel (default from the `tapeCompact` flag) to store a 4x context frame
plus full-res RoI crops, and only frames that changed. That is roughly a third of the full-frame size
on floor sweeps (about 10–16 MB per second at 1080x1920), so one tape per one-second sweep is cheap.

Replay one tape across several worker-flag combos and compare what each gained or lost against the first:

```bash
node tools/replay.mjs dbc-tape.dbct --worker-flags=0 --worker-flags=live --worker-flags=0x10000000
```

`live` uses the flags recorded with the tape (header `meta.workerFlags` or frame `meta.live.flags`).
