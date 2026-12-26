// Playback clock sync for Movie Night and Music Jam. Pure functions, shared by the browser client and unit tests.
//
// The server stores { paused, positionSec, updatedAt } with `updatedAt` on its own clock. Every client estimates the
// offset to that clock from ping/pong samples, works out where playback should be, and corrects its own player.

export const FILE_TUNING = { settleMs: 40, nudgeMs: 150, snapMs: 400, maxRate: 0.08, cooldownMs: 1200 };
// The YouTube player only seeks to roughly a keyframe and has no fine playback rates, so it snaps later and less often.
export const YOUTUBE_TUNING = { settleMs: 250, nudgeMs: Infinity, snapMs: 1000, maxRate: 0, cooldownMs: 5000 };

export function expectedPosition(playback, serverNowMs, durationSec = Infinity) {
  if (!playback) return 0;
  const base = Number(playback.positionSec) || 0;
  const pos = playback.paused ? base : base + Math.max(0, serverNowMs - (Number(playback.updatedAt) || serverNowMs)) / 1000;
  return Math.max(0, Math.min(Number.isFinite(durationSec) ? durationSec : Infinity, pos));
}

/**
 * Decides how to correct a player.
 *   over 400 ms         snap (seek)
 *   150 to 400 ms       nudge playbackRate by up to 8 %, aiming to close the gap in about 4 s
 *   while nudging       keep going until the drift is under `settleMs`, so the rate doesn't flap around 150 ms
 */
export function driftCorrection({ actualSec, expectedSec, paused = false, nudging = false, sinceSnapMs = Infinity }, tuning = FILE_TUNING) {
  const driftMs = (actualSec - expectedSec) * 1000; // positive: this player is ahead
  const abs = Math.abs(driftMs);
  if (!Number.isFinite(driftMs)) return { action: 'none', rate: 1, driftMs: 0 };
  if (abs > tuning.snapMs) {
    // A seek needs time to buffer. Seeking again straight away would never let it catch up.
    if (sinceSnapMs < tuning.cooldownMs) return { action: 'none', rate: 1, driftMs };
    return { action: 'snap', rate: 1, seekTo: expectedSec, driftMs };
  }
  if (paused) return { action: 'none', rate: 1, driftMs };
  if (abs >= tuning.nudgeMs || (nudging && abs > tuning.settleMs)) {
    const delta = Math.min(tuning.maxRate, Math.max(0.01, abs / 4000));
    return { action: 'nudge', rate: 1 - Math.sign(driftMs) * delta, driftMs };
  }
  return { action: 'none', rate: 1, driftMs };
}

/** NTP-style offset estimate. The samples with the lowest round trip are the most trustworthy. */
export class ServerClock {
  constructor(maxSamples = 12) {
    this.max = maxSamples;
    this.samples = [];
  }
  add(sentAt, serverTime, receivedAt) {
    const rtt = receivedAt - sentAt;
    if (!(rtt >= 0) || !Number.isFinite(serverTime)) return;
    this.samples.push({ rtt, offset: serverTime + rtt / 2 - receivedAt });
    if (this.samples.length > this.max) this.samples.shift();
  }
  get offset() {
    if (!this.samples.length) return 0;
    const best = [...this.samples].sort((a, b) => a.rtt - b.rtt).slice(0, 3);
    return best.reduce((n, s) => n + s.offset, 0) / best.length;
  }
  now(local = Date.now()) { return local + this.offset; }
  reset() { this.samples = []; }
}
