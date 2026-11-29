# Bottom-Row Dip & Label-Size Benchmark (P1)

Reproducible baseline measurement of Code 128 decode read rate and effective `px/module` (including `cos(pitch)` perspective foreshortening along the vertical ladder scan axis) across downward camera pitch angles, FC label heights, and stand-off regimes.

## Reproduction

```bash
node tests/sim-bottom-row.test.js
```

## Methodology

- **Renderer:** Headless analytical CPU renderer `renderFrame` (`src/sim/cpu-render.js`) at `1920×1080`, default lighting/glare/shadow/noise (`shadowStrength: 0.35`, `noiseStrength: 0.015`, `glareStrength: 0.16`), sharp single pose (no shutter blur).
- **Decoder:** Production worker pipeline `processFrameMulti` (`src/worker/scanner.worker.js`) with baseline flags (`state.flags = 0`).
- **Targets:** All 4 bottom-row totes (`R4C1`, `R4C2`, `R4C3`, `R4C4`, `y = -24 in` on the canonical 4×4 `14×16 in` wall) carrying FC 12-char `tsX...` Code 128B vertical ladder labels (`187` modules including 10-module quiet zones, `2.0 in` wide).
- **Pose Geometry:** `sampleBottomRowPose(pitchDeg, 0, { distanceIn, targetX, targetY, scene })` (`src/sim/paths.js`) keeps the camera at constant slant distance `distanceIn` from `(targetX, targetY, 0)` with optical axis aimed directly at the label center, so `eff px/mod = ppm_0(distanceIn) * cos(pitchDeg)`. `Proj px/mod` independently verifies the rendered top-to-bottom pixel span via `projectWallPointToPixel / 187`.
- **Additive Simulator Scenarios:**
  - Camera path: `bottom-row-dip` (`src/sim/paths.js`), sweeping across the bottom row while pitching from `-20°` to `-60°` (or pinned via `cfg.pitchDeg` / `sampleBottomRowPose`).
  - Presets (`BOTTOM_ROW_PRESET_IDS` in `src/sim/presets.js`): `fc-bottom-dip-3p5`, `fc-bottom-dip-2p5`, `fc-bottom-dip-2p0` (`1x @ 12 in`) and `fc-bottom-dip-tele-3p5`, `fc-bottom-dip-tele-2p5`, `fc-bottom-dip-tele-2p0` (`3x tele @ 30 in`).

## Measured Matrix (`1920×1080`, 187 modules, 4 bottom-row totes/cell)

| Regime | Label (in) | Pitch | cos(θ) | Eff px/mod | Proj px/mod | Reads | Read Rate | FP |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1x main (70.7°) @ 12 in | 3.5 | 0° | 1.000 | 2.11 | 2.11 | 4/4 | 100% | 0 |
| 1x main (70.7°) @ 12 in | 3.5 | -20° | 0.940 | 1.98 | 1.99 | 4/4 | 100% | 0 |
| 1x main (70.7°) @ 12 in | 3.5 | -30° | 0.866 | 1.83 | 1.84 | 4/4 | 100% | 0 |
| 1x main (70.7°) @ 12 in | 3.5 | -45° | 0.707 | 1.49 | 1.51 | 4/4 | 100% | 0 |
| 1x main (70.7°) @ 12 in | 3.5 | -60° | 0.500 | 1.06 | 1.07 | 0/4 | 0% | 0 |
| 1x main (70.7°) @ 12 in | 2.5 | 0° | 1.000 | 1.51 | 1.51 | 4/4 | 100% | 0 |
| 1x main (70.7°) @ 12 in | 2.5 | -20° | 0.940 | 1.42 | 1.42 | 4/4 | 100% | 0 |
| 1x main (70.7°) @ 12 in | 2.5 | -30° | 0.866 | 1.31 | 1.31 | 4/4 | 100% | 0 |
| 1x main (70.7°) @ 12 in | 2.5 | -45° | 0.707 | 1.07 | 1.07 | 2/4 | 50% | 0 |
| 1x main (70.7°) @ 12 in | 2.5 | -60° | 0.500 | 0.75 | 0.76 | 0/4 | 0% | 0 |
| 1x main (70.7°) @ 12 in | 2.0 | 0° | 1.000 | 1.21 | 1.21 | 4/4 | 100% | 0 |
| 1x main (70.7°) @ 12 in | 2.0 | -20° | 0.940 | 1.13 | 1.13 | 4/4 | 100% | 0 |
| 1x main (70.7°) @ 12 in | 2.0 | -30° | 0.866 | 1.04 | 1.05 | 1/4 | 25% | 0 |
| 1x main (70.7°) @ 12 in | 2.0 | -45° | 0.707 | 0.85 | 0.86 | 0/4 | 0% | 0 |
| 1x main (70.7°) @ 12 in | 2.0 | -60° | 0.500 | 0.60 | 0.61 | 0/4 | 0% | 0 |
| 1x main (70.7°) @ 20 in | 3.5 | 0° | 1.000 | 1.27 | 1.27 | 4/4 | 100% | 0 |
| 1x main (70.7°) @ 20 in | 3.5 | -20° | 0.940 | 1.19 | 1.19 | 4/4 | 100% | 0 |
| 1x main (70.7°) @ 20 in | 3.5 | -30° | 0.866 | 1.10 | 1.10 | 3/4 | 75% | 0 |
| 1x main (70.7°) @ 20 in | 3.5 | -45° | 0.707 | 0.90 | 0.90 | 0/4 | 0% | 0 |
| 1x main (70.7°) @ 20 in | 3.5 | -60° | 0.500 | 0.63 | 0.64 | 0/4 | 0% | 0 |
| 1x main (70.7°) @ 20 in | 2.5 | 0° | 1.000 | 0.90 | 0.90 | 0/4 | 0% | 0 |
| 1x main (70.7°) @ 20 in | 2.5 | -20° | 0.940 | 0.85 | 0.85 | 0/4 | 0% | 0 |
| 1x main (70.7°) @ 20 in | 2.5 | -30° | 0.866 | 0.78 | 0.78 | 0/4 | 0% | 0 |
| 1x main (70.7°) @ 20 in | 2.5 | -45° | 0.707 | 0.64 | 0.64 | 0/4 | 0% | 0 |
| 1x main (70.7°) @ 20 in | 2.5 | -60° | 0.500 | 0.45 | 0.45 | 0/4 | 0% | 0 |
| 1x main (70.7°) @ 20 in | 2.0 | 0° | 1.000 | 0.72 | 0.72 | 0/4 | 0% | 0 |
| 1x main (70.7°) @ 20 in | 2.0 | -20° | 0.940 | 0.68 | 0.68 | 0/4 | 0% | 0 |
| 1x main (70.7°) @ 20 in | 2.0 | -30° | 0.866 | 0.63 | 0.63 | 0/4 | 0% | 0 |
| 1x main (70.7°) @ 20 in | 2.0 | -45° | 0.707 | 0.51 | 0.51 | 0/4 | 0% | 0 |
| 1x main (70.7°) @ 20 in | 2.0 | -60° | 0.500 | 0.36 | 0.36 | 0/4 | 0% | 0 |
| 3x tele (26.0°) @ 30 in | 3.5 | 0° | 1.000 | 2.59 | 2.59 | 4/4 | 100% | 0 |
| 3x tele (26.0°) @ 30 in | 3.5 | -20° | 0.940 | 2.44 | 2.44 | 4/4 | 100% | 0 |
| 3x tele (26.0°) @ 30 in | 3.5 | -30° | 0.866 | 2.25 | 2.25 | 4/4 | 100% | 0 |
| 3x tele (26.0°) @ 30 in | 3.5 | -45° | 0.707 | 1.83 | 1.84 | 4/4 | 100% | 0 |
| 3x tele (26.0°) @ 30 in | 3.5 | -60° | 0.500 | 1.30 | 1.30 | 4/4 | 100% | 0 |
| 3x tele (26.0°) @ 30 in | 2.5 | 0° | 1.000 | 1.85 | 1.85 | 4/4 | 100% | 0 |
| 3x tele (26.0°) @ 30 in | 2.5 | -20° | 0.940 | 1.74 | 1.74 | 4/4 | 100% | 0 |
| 3x tele (26.0°) @ 30 in | 2.5 | -30° | 0.866 | 1.60 | 1.61 | 4/4 | 100% | 0 |
| 3x tele (26.0°) @ 30 in | 2.5 | -45° | 0.707 | 1.31 | 1.31 | 4/4 | 100% | 0 |
| 3x tele (26.0°) @ 30 in | 2.5 | -60° | 0.500 | 0.93 | 0.93 | 0/4 | 0% | 0 |
| 3x tele (26.0°) @ 30 in | 2.0 | 0° | 1.000 | 1.48 | 1.48 | 4/4 | 100% | 0 |
| 3x tele (26.0°) @ 30 in | 2.0 | -20° | 0.940 | 1.39 | 1.39 | 4/4 | 100% | 0 |
| 3x tele (26.0°) @ 30 in | 2.0 | -30° | 0.866 | 1.28 | 1.28 | 4/4 | 100% | 0 |
| 3x tele (26.0°) @ 30 in | 2.0 | -45° | 0.707 | 1.05 | 1.05 | 3/4 | 75% | 0 |
| 3x tele (26.0°) @ 30 in | 2.0 | -60° | 0.500 | 0.74 | 0.74 | 0/4 | 0% | 0 |

## Key Findings (for P16, P17 & North Star Budget)

- **Zero False Positives:** `0` false positives across all `45` matrix cells (`180` rendered 1080p frames).
- **Sharp Empirical `px/module` Cliff (~`1.04–1.13 px/mod`):**
  - **100% (4/4) read floor:** Every cell at or above **`1.13 px/mod`** achieved 100% decode.
  - **Drop-off band (`1.04–1.10 px/mod`):** Partial reads (`25%–75%`) appear between `1.04` and `1.10 px/mod`, with steep `-60°` pitch at `1.06 px/mod` (`1x @ 12 in`, `3.5 in` label) dropping to `0/4` due to perspective gradient across the label height.
  - **Hard 0% floor:** Every cell below **`1.04 px/mod`** (`<= 0.93 px/mod`) read `0/4`.
- **Operational Pitch Limits by Regime & Label Height (100% Read Envelope, Sharp Frames):**
  - **`1x main @ 12 in`:** `3.5 in` passes through `-45°` (fails at `-60°`); `2.5 in` passes through `-30°` (`50%` at `-45°`); `2.0 in` passes through `-20°` (`25%` at `-30°`, `0%` at `-45°`).
  - **`1x main @ 20 in`:** `3.5 in` passes only through `-20°` (`75%` at `-30°`, `0%` at `-45°`); `2.5 in` and `2.0 in` are already below `1.0 px/mod` even head-on (`0°`) and fail completely (`0%`).
  - **`3x tele @ 30 in`:** `3.5 in` passes all the way through `-60°` (`1.30 px/mod`); `2.5 in` passes through `-45°` (fails at `-60°`); `2.0 in` passes through `-30°` (`75%` at `-45°`, `0%` at `-60°`).
- **Note on Constant Wall-Normal Standoff:** These numbers use constant *slant* distance (`z = D * cos(pitch)`), isolating the `cos(pitch)` foreshortening term. If an operator instead holds constant wall-normal distance `z` and tilts down without stepping closer, slant distance grows as `1 / cos(pitch)` and effective `px/module` drops by `cos²(pitch)` (halving again at `-60°`).
