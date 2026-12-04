class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.packetType = options?.processorOptions?.packetType || 1;
    this.mono = Boolean(options?.processorOptions?.mono);
    const frames = 512;
    const samples = this.mono ? frames : frames * 2;
    this.buffer = new Int16Array(1 + samples);
    this.buffer[0] = this.packetType;
    this.offset = 1;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input.length) return true;
    const left = input[0];
    const right = input[1] || input[0];
    if (!left) return true;

    for (let i = 0; i < left.length; i++) {
      if (this.mono) {
        const m = Math.max(-1, Math.min(1, left[i]));
        this.buffer[this.offset++] = m < 0 ? m * 0x8000 : m * 0x7fff;
      } else {
        const l = Math.max(-1, Math.min(1, left[i]));
        const r = Math.max(-1, Math.min(1, right[i]));
        this.buffer[this.offset++] = l < 0 ? l * 0x8000 : l * 0x7fff;
        this.buffer[this.offset++] = r < 0 ? r * 0x8000 : r * 0x7fff;
      }

      if (this.offset >= this.buffer.length) {
        const packet = this.buffer.slice();
        this.port.postMessage(packet.buffer, [packet.buffer]);
        this.buffer[0] = this.packetType;
        this.offset = 1;
      }
    }
    return true;
  }
}

registerProcessor('pcm-capture-processor', PcmCaptureProcessor);
