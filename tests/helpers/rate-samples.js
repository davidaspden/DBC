/**
 * Shared nod-then-pan DeviceMotion sample builder for rotationRate mapping tests.
 */
const D2R = Math.PI / 180;

/** Noise-free nod-then-pan script: 20° tilt then 50° pan, upright start. */
export function scriptDeviceRates(tSec) {
  let wx = 0, wy = 0, wz = 0;
  if (tSec >= 0.4 && tSec < 1.2) wx = 25; // 20 deg nod
  if (tSec >= 1.2 && tSec < 2.2) wy = 50; // 50 deg pan
  return [wx, wy, wz];
}

export function makeRateSamples({ pack = 'w3c', fps = 60, durationSec = 2.5, still = false } = {}) {
  const n = Math.round(durationSec * fps) + 1;
  const samples = [];
  let gx = 0, gy = 9.81, gz = 0;
  let pan = 0, tilt = 0, roll = 0;
  for (let i = 0; i < n; i++) {
    const t = i / fps;
    const [wx, wy, wz] = still ? [0, 0, 0] : scriptDeviceRates(t);
    const rotRate = pack === 'cyclic'
      ? { alpha: wx, beta: wy, gamma: wz }
      : { alpha: wz, beta: wx, gamma: wy };
    samples.push({
      t: t * 1000,
      tMs: t * 1000,
      acc: { x: gx, y: gy, z: gz },
      rotRate,
      truth: { wx, wy, wz, pan, tilt, roll },
    });
    if (i + 1 < n) {
      const dt = 1 / fps;
      const wrx = wx * D2R, wry = wy * D2R, wrz = wz * D2R;
      const dgx = -(wry * gz - wrz * gy);
      const dgy = -(wrz * gx - wrx * gz);
      const dgz = -(wrx * gy - wry * gx);
      gx += dgx * dt; gy += dgy * dt; gz += dgz * dt;
      const ng = Math.hypot(gx, gy, gz) || 9.81;
      const s = 9.81 / ng;
      gx *= s; gy *= s; gz *= s;
      pan += wy * dt;
      tilt += wx * dt;
      roll += wz * dt;
    }
  }
  return samples;
}
