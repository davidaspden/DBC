# Motion Lab (`motion.html`, `src/motion/sweep.js`)

Standalone gyro + accelerometer test page and a pure analysis module. **Nothing is wired into the scanner yet**; the
module is shaped so each output can be consumed later by the scanner worker/main thread.

## Page
`motion.html` (HTTPS, real Android Chrome device). Start/Stop records `devicemotion` (rotationRate, acceleration,
accelerationIncludingGravity, interval) and `deviceorientation` into preallocated typed-array rings
(`createMotionRecorder`). Live readouts come from `createSweepTracker().out`. After Stop it plots angle traces,
linear acceleration, the fused aim path (coloured per stroke, reversal/row markers) and blur px + dD with sigma band.
Export JSON downloads every raw sample + settings; Import JSON replays a saved log. "Synthetic demo" runs a 4x4
serpentine through the same code (works on desktop). `?demo=1` auto-runs it.

## Conventions
Portrait phone, back camera at the wall. Device x right / y up / z out of screen. rotationRate (deg/s): beta about x
(+ = camera tilts UP), gamma about y (+ = pans LEFT), alpha about z. Pan + = aimed right; tilt + = aimed up. Wall inches:
x right, y DOWN. Blur image axes: x right, y down (upright portrait frame).

## Signals (fusion-ready outputs of `createSweepTracker(cfg)`)
`tracker.push(tMs, ax,ay,az, lx,ly,lz, rx,ry,rz)` (NaN for missing accel channels; r = beta,gamma,alpha). No per-sample
allocation. Read `tracker.out` (mutated in place) and `tracker.events` (ring, `eventAt(i)` -> [type,t,value,tEmit]).

| Signal | Fields | Meaning |
| --- | --- | --- |
| direction | `dirCode` (1 L, 2 R, 3 U, 4 D), `dirConf`, `hDir`, `vDir` | dominant sweep direction from fused aim velocity (gyro rate + leaky accel velocity / D) |
| events | `EV_STROKE_START/END`, `EV_REVERSAL`, `EV_ROW_SWITCH`, `EV_STILL`, `EV_APPROACH` | reversal t = zero-crossing time, `tEmit` = confirmation; row value = signed rows (+ = down) |
| reversal lead | `tReverseMs`, `panAccDps2` | time to zero horizontal velocity while decelerating (-1 if not) |
| aim displacement | `xGyroIn,yGyroIn` (+ `sigmaGyroXIn`), `xFuseIn,yFuseIn` (+ `sigmaXIn`) | gyro x D, and gyro x D + camera translation from accel; wall inches |
| accel path | `xAccIn,yAccIn,vxAcc,vyAcc` | double-integrated, ZUPT at stillness; short-window only |
| approach prior | `dDIn`, `dDSigmaIn`, `approach`, `vFwdMps` | camera-axis travel since last anchor (- = toward wall); sigma grows only while moving |
| blur | `blurX,blurY,blurPx,blurAngleDeg,blurModules` ; `blurForWindow(rec,t0,t1,f,dst,bias)` | px smear over one exposure; use `blurAcrossBars()` for the bar-normal component |

`anchorStandoff(inches)` re-bases dD (call when auto-D commits). `setStandoff(inches)` updates D for gyro x D.

## How each signal would plug into the scanner (not done here)
- **predictRoi / latticePredict**: seed the next-frame shift from `xFuseIn/yFuseIn` deltas between frame timestamps
  (px = f * dx / D), widen the search on the leading edge using `dirCode`, and pre-warm the next column on
  `tReverseMs` / `EV_REVERSAL` (loop-back = second chance for edge totes).
- **planeRefine**: `EV_ROW_SWITCH` + signed row count is a cheap row-index prior for assigning decodes to rows;
  `panDeg/tiltDeg` give the relative pose between frames to extend the plane fit before the next corner decodes.
- **auto-D (A11)**: `dDIn` +/- `dDSigmaIn` is an independent cross-check during an approach: gate a commit when the
  label-span D disagrees with `D0 + dD` by more than ~2 sigma, and call `anchorStandoff()` after each commit.
- **decode**: `blurX/blurY` per frame (via `blurForWindow` over the frame's exposure window, shifted by the camera
  sensor offset) -> choose the 1D deblur/sharpen kernel along the blur direction, skip scanlines whose bar-normal
  blur exceeds ~0.7 module, and prefer the sharpest frame of a sweep for bottom rows.
