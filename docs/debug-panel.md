# Debug panel (flags, live readouts, wall matrix)

The Debug View on `index.html` (and the Debug card on `array.html`) is a shared module, `src/ui/debug-panel.js`. It is also the flag toggle UI that used to be a flat Labs list on the array page.

## Sections

Collapsible, with aligned label:value rows and tabular-nums, laid out for an A53 portrait screen (~412 CSS px).

- **Flags** — every product flag from `src/flags.js`, grouped (Detection / Decode, Overlay, Camera / Exposure, Motion / Blur, Performance / Timing, Array, AR / Sim). Each row shows the current toggle, the item id, and badges for **default on**, **saved** (`localStorage['dbc.flags']`), **URL** (`?flags=`), **reload** (needs a page reload), and **hurts** (known to hurt recognition: `verticalMode`, `requirePrefixStrict`, `extraLines`, `matchFilter`). **Reset to defaults** clears `dbc.flags` and re-applies defaults; a URL `?flags=` still wins. Worker-bit flags apply on the next frame via `toWorkerMask()`. Reload-marked flags are saved and take effect after reload.
- **Matrix / Array** — compact per-cell grid (read / missing / retrying / conflict), labels read vs total, time since sweep start, time-to-complete-wall (target 8 s, stretch 4 s), and missed cells pending re-scan. Shown on the array page always, and on `index.html` after a U-boat grid run.
- **Flag-tied live readouts** — appear only while that flag is on, using counters the page already keeps. No extra hot-path work when the flag is off.
  - `decodeAnchor` — offset of the anchored centre from the raw box centre, in pixels
  - `cropFollowRoi` — current crop rect and source frame size
  - `blurGateV2` — blur modules, along-scan °/s, WARN / SKIP / ok
  - `hudStats` — p95, lock, ppm, zoom, exposure
  - `arWall` — tracker state LOCKED / COASTING / LOST (on `ar.html` when wired)
  - `arCompose` — compositor milliseconds
- **Pipeline** — the existing intermediate canvases (index page only).

DOM updates are throttled (~5 Hz) and only run while the debug view is open. Flags-off decode behaviour is unchanged.
