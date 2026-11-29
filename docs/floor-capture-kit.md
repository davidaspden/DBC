# DBC Floor Capture Kit (G8)

Checklist for a quick trip to the floor with the **Galaxy A53 5G (SM-A536B)** so every real measurement flows cleanly into `tools/replay.mjs`, `tools/gate/tape-score.mjs`, `tools/ar-replay.mjs`, and Wave 4 `G7` calibration (`tools/fidelity.mjs`).

---

## 1. Before Leaving (On-Device Prep)
- Note build commit hash on the test URL or diagnostics page.
- Verify Chrome camera permission is granted and screen rotation is set per run (`portrait-primary`).
- If capturing AR dotted-wall sessions (`ar.html?sim=arWall,arRecordRaw`), confirm measured dot column/row coordinates (`measured.xs`, `measured.ys`) are saved in `.layout.json`.

---

## 2. Device Diagnostics (`diag.html`)
Run **`diag.html`** in target floor lighting once per hardware/browser change and export:
- Full JSON report + plain-text summary (no raw `deviceId` hashes).
- Verify reported `exposureTime` bounds (`100 µs` units on Chrome), `iso` range, `focusDistance` range, portrait vs landscape `videoWidth×videoHeight`, and rest gyro RMS.

---

## 3. Frame + Sensor Tapes (`?tape=1` or `ar.html`)
Capture **3–5 `.dbct` tapes** (keep clips **5–15 s** each so gzip sizes stay compact; crop to guide band or use `720p` for longer runs, always `< 400 MiB`):

| Clip | Lighting / Settings | Range & Motion | Purpose |
| :--- | :--- | :--- | :--- |
| **1. Near sharp** | Normal FC light | `8–10 in`, slow row pass | Baseline sharp decode & pixel/module floor |
| **2. Mid sharp** | Normal FC light | `12–16 in`, slow row pass | Scale & RoI stability near 1.5–2 px/mod |
| **3. Motion blur** | Normal FC light, AE | Fast sideways row sweep + step | Along-scan vs cross-scan motion blur & rolling shutter |
| **4. Low-light AE vs locked** | Dim aisle (`lock30fps` OFF, then ON) | Same distance & pass speed | Reproduce `~10 fps` AE collapse vs `30 fps` locked shutter |
| **5. Torch / glare** | Torch ON (`fastShutter` / AE) | Slight yaw/tilt across labels | Specular hotspot contrast loss & glare |

### Sidecar JSON Contract (`tapes/<name>.json`)
Pair every `tapes/<name>.dbct` with a small JSON sidecar alongside it:
```json
{
  "device": "Galaxy A53 5G (SM-A536B)",
  "lighting": "normal FC aisle (~300 lux) | dim (~20 lux) | torch",
  "distanceIn": 12,
  "orientation": "ladder",
  "labels": ["tsX07wz7py1", "..."],
  "notes": "any glare, damaged print, or manual focus observations"
}
```

---

## 4. Live HUD Screenshots
Capture screenshots showing HUD telemetry for each lighting regime:
- Delivered `fps` (`rVFC` rate vs worker fps), `exposureTime`, `iso`, active resolution, `focusMode`, and worker `t_total` (ms).

---

## 5. Physical Tote & Label Tape-Measure Photos (Open Questions OQ1–OQ8)
Take a square-on and oblique photo **with a tape measure visible** covering:
- **Horizontal & vertical pitch (`OQ1`):** centre-to-centre spacing between adjacent labels (`pitchX × pitchY` in inches, e.g. `14×16` vs `16×14`).
- **Lip & interlock geometry (`OQ8`):** tote lip height/depth from label plane (inches) and overlap between stacked totes.
- **Label stock (`OQ2`, `OQ3`, `OQ7`):** printed dimensions (e.g. `2 × 3.5 in`), bar orientation (ladder vs picket), payload character count/prefix, and stock finish (matte vs semi-gloss under overhead lights).
- **Stopwatch timing:** total wall time for a full 16-tote sweep (`4×4` section) for stand-back and close passes.

---

## 6. How Captured Data Enters the Gate
1. Place tapes + sidecars in `tapes/<name>.dbct` + `tapes/<name>.json`.
2. Verify baseline parity & superset rule:
   ```sh
   node tools/replay.mjs tapes/<name>.dbct --vertical
   node tools/gate/tape-score.mjs --dir tapes
   ```
3. For AR dotted-wall raw tapes, score across scenes/flags:
   ```sh
   node tools/ar-replay.mjs tapes/<ar-name>.dbct --layout tapes/<ar-name>.layout.json --flags=W-fc
   ```
4. Wave 4 `G7` (`tools/fidelity.mjs`) compares real tapes against synthetic profiles to promote A53 profiles from `uncalibrated` to `calibrated`.
