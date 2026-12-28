// The maths behind the Music Jam turntable. Pure functions, shared by the browser client and unit tests.
// Lengths are in the units of the deck's SVG viewBox (124 x 106), angles in degrees, times in milliseconds.

export const FULL_SPEED = 0.2; // 33⅓ rpm: 200 degrees a second
export const TURN_MS = 360 / FULL_SPEED;
const SPIN_UP_MS = 700;
const SPIN_DOWN_MS = 1000;

/** One change of speed: a constant acceleration from `v0` to `v1`, then `v1` for good. */
export function speedRamp(angle, v0, v1) {
  const full = v1 > v0 ? SPIN_UP_MS : SPIN_DOWN_MS;
  const ms = full * Math.abs(v1 - v0) / FULL_SPEED;
  const sweep = (v0 + v1) / 2 * ms;
  return {
    angle, v0, v1, ms, sweep,
    // Constant acceleration is a parabola, and a cubic bezier draws a parabola exactly. So the compositor can run it.
    easing: sweep ? `cubic-bezier(0.33333, ${(v0 * ms / (3 * sweep)).toFixed(5)}, 0.66667, ${(1 - v1 * ms / (3 * sweep)).toFixed(5)})` : 'linear'
  };
}
export function rampAt(r, t) {
  if (t >= r.ms) return { angle: r.angle + r.sweep + r.v1 * (t - r.ms), speed: r.v1 };
  return { angle: r.angle + r.v0 * t + (r.v1 - r.v0) * t * t / (2 * r.ms), speed: r.v0 + (r.v1 - r.v0) * t / r.ms };
}

// ---------- tonearm ----------
export const DECK = { w: 124, h: 106, cx: 62, cy: 53, disc: 50, pivotX: 117, pivotY: 12, arm: 62 };
const OUTER_GROOVE = 46.5;
const INNER_GROOVE = 21;
export const ARM_REST = -2; // hangs straight down beside the record

/** How far the arm turns from hanging straight down for its needle to sit `radius` away from the spindle. */
export function armAngleFor(radius) {
  const dx = DECK.cx - DECK.pivotX;
  const dy = DECK.cy - DECK.pivotY;
  const d = Math.hypot(dx, dy);
  const toSpindle = Math.atan2(-dx, dy);
  const off = Math.acos((DECK.arm ** 2 + d ** 2 - radius ** 2) / (2 * DECK.arm * d));
  return (toSpindle - off) * 180 / Math.PI;
}
export const clamp01 = (n) => Math.min(1, Math.max(0, Number(n) || 0));
export const armAngle = (progress) => armAngleFor(OUTER_GROOVE + (INNER_GROOVE - OUTER_GROOVE) * clamp01(progress));

// ---------- progress ring ----------
/** Share of the ring from 12 o'clock, clockwise, for a point relative to the spindle. */
export const ringFraction = (x, y) => (Math.atan2(x, -y) / (2 * Math.PI) + 1) % 1;
/** While dragging, crossing 12 o'clock stops at that end instead of jumping to the other one. */
export function dragFraction(previous, next) {
  if (Math.abs(next - previous) <= 0.5) return next;
  return previous > 0.5 ? 1 : 0;
}
/** Seeking right to the end would count as finished and skip the song, so stop just short of it. */
export const seekTarget = (fraction, duration) => Math.max(0, Math.min(duration - 1, clamp01(fraction) * duration));
