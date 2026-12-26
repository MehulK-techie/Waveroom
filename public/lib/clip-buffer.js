// Rolling replay buffer. Holds encoded video as whole groups of pictures (GOPs, each starting on a keyframe) plus
// encoded audio packets, and drops the oldest GOP once the rest still covers the window. Memory is bounded twice:
// by the window length and by a byte budget.

export const CLIP_WINDOWS = [15, 30, 60, 90];

export class ClipBuffer {
  /** @param {{ windowSec?: number, maxBytes?: number }} [opts] */
  constructor({ windowSec = 30, maxBytes = 96 * 1024 * 1024 } = {}) {
    this.windowUs = windowSec * 1e6;
    this.maxBytes = maxBytes;
    this.clear();
  }

  clear() {
    this.gops = []; // { startUs, endUs, bytes, packets: [] }
    this.audio = []; // packets
    this.audioHead = 0;
    this.bytes = 0;
  }

  setWindow(windowSec) {
    this.windowUs = windowSec * 1e6;
    this.#evict();
  }

  /** packet: { key, timestampUs, durationUs, data: Uint8Array } */
  pushVideo(packet) {
    if (packet.key) this.gops.push({ startUs: packet.timestampUs, endUs: packet.timestampUs, bytes: 0, packets: [] });
    const gop = this.gops[this.gops.length - 1];
    if (!gop) return false; // a delta frame before the first keyframe can never be decoded
    gop.packets.push(packet);
    gop.bytes += packet.data.byteLength;
    gop.endUs = Math.max(gop.endUs, packet.timestampUs + (packet.durationUs || 0));
    this.bytes += packet.data.byteLength;
    this.#evict();
    return true;
  }

  pushAudio(packet) {
    this.audio.push(packet);
    this.bytes += packet.data.byteLength;
    this.#evict();
  }

  get endUs() { return this.gops.length ? this.gops[this.gops.length - 1].endUs : 0; }
  get startUs() { return this.gops.length ? this.gops[0].startUs : 0; }
  get seconds() { return (this.endUs - this.startUs) / 1e6; }
  get packetCount() { return this.gops.reduce((n, g) => n + g.packets.length, 0) + this.audio.length - this.audioHead; }

  #evict() {
    // The oldest GOP goes only when the next one already reaches back a full window. One GOP is always kept.
    while (this.gops.length > 1 && (this.endUs - this.gops[1].startUs >= this.windowUs || this.bytes > this.maxBytes)) {
      this.bytes -= this.gops.shift().bytes;
    }
    // With no video yet, keep one window of audio so a late first keyframe can't let it grow.
    const lastAudio = this.audio[this.audio.length - 1];
    const floor = this.gops.length ? this.startUs : (lastAudio ? lastAudio.timestampUs - this.windowUs : 0);
    while (this.audioHead < this.audio.length && this.audio[this.audioHead].timestampUs + (this.audio[this.audioHead].durationUs || 0) < floor) {
      this.bytes -= this.audio[this.audioHead].data.byteLength;
      this.audio[this.audioHead] = null;
      this.audioHead += 1;
    }
    if (this.audioHead > 512) { this.audio.splice(0, this.audioHead); this.audioHead = 0; }
  }

  /** Packets for the last `seconds`, starting on the keyframe at or before the cut and rebased to zero. */
  snapshot(seconds = this.windowUs / 1e6) {
    if (!this.gops.length) return null;
    const cut = this.endUs - seconds * 1e6;
    let first = 0;
    for (let i = 0; i < this.gops.length; i++) if (this.gops[i].startUs <= cut) first = i;
    const startUs = this.gops[first].startUs;
    const rebase = (p) => ({ ...p, timestampUs: p.timestampUs - startUs });
    return {
      video: this.gops.slice(first).flatMap((g) => g.packets).map(rebase),
      audio: this.audio.slice(this.audioHead).filter((p) => p.timestampUs >= startUs).map(rebase),
      durationSec: (this.endUs - startUs) / 1e6
    };
  }
}
