class PcmPlayerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = 96000;
    this.leftRing = new Float32Array(this.capacity);
    this.rightRing = new Float32Array(this.capacity);
    this.readPos = 0;
    this.writePos = 0;
    this.available = 0;

    this.voiceCap = 48000;
    this.voiceRing = new Float32Array(this.voiceCap);
    this.vRead = 0;
    this.vWrite = 0;
    this.vAvail = 0;

    this.baseBufferFrames = Math.floor(sampleRate * 0.045);
    this.extraDelayFrames = 0;
    this.primed = false;
    this.gain = 1.0;
    this.targetGain = 1.0;

    this.port.onmessage = (e) => {
      const data = e.data;
      if (data && data.type === 'config') {
        if (typeof data.extraDelayMs === 'number') {
          this.extraDelayFrames = Math.max(0, Math.floor(sampleRate * (data.extraDelayMs / 1000)));
        }
        if (typeof data.gain === 'number') {
          this.targetGain = Math.max(0, Math.min(1.5, data.gain));
        }
        if (data.flush) {
          this.readPos = this.writePos;
          this.available = 0;
          this.primed = false;
        }
        return;
      }

      const int16 = new Int16Array(data);
      if (int16.length < 2) return;
      const packetType = int16[0];

      if (packetType === 1) {
        const frames = (int16.length - 1) >> 1;
        for (let i = 0; i < frames; i++) {
          const base = 1 + i * 2;
          this.leftRing[this.writePos] = int16[base] / 32768;
          this.rightRing[this.writePos] = int16[base + 1] / 32768;
          this.writePos = (this.writePos + 1) % this.capacity;
        }
        this.available = Math.min(this.capacity, this.available + frames);

        const maxAllowed = this.baseBufferFrames + this.extraDelayFrames + Math.floor(sampleRate * 0.18);
        if (this.available > maxAllowed) {
          const drop = this.available - (this.baseBufferFrames + this.extraDelayFrames);
          this.readPos = (this.readPos + drop) % this.capacity;
          this.available -= drop;
        }
      } else if (packetType === 2) {
        const samples = int16.length - 1;
        for (let i = 0; i < samples; i++) {
          this.voiceRing[this.vWrite] = int16[1 + i] / 32768;
          this.vWrite = (this.vWrite + 1) % this.voiceCap;
        }
        this.vAvail = Math.min(this.voiceCap, this.vAvail + samples);
        if (this.vAvail > sampleRate * 0.25) {
          const drop = this.vAvail - Math.floor(sampleRate * 0.06);
          this.vRead = (this.vRead + drop) % this.voiceCap;
          this.vAvail -= drop;
        }
      }
    };
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || !out.length) return true;
    const outL = out[0];
    const outR = out[1] || out[0];

    const threshold = this.baseBufferFrames + this.extraDelayFrames;
    if (!this.primed && this.available >= threshold) this.primed = true;

    for (let i = 0; i < outL.length; i++) {
      this.gain += (this.targetGain - this.gain) * 0.015;
      let sL = 0;
      let sR = 0;
      if (this.primed && this.available > 0) {
        sL = this.leftRing[this.readPos] * this.gain;
        sR = this.rightRing[this.readPos] * this.gain;
        this.readPos = (this.readPos + 1) % this.capacity;
        this.available--;
      } else if (this.available === 0) {
        this.primed = false;
      }

      if (this.vAvail > 0) {
        const voice = this.voiceRing[this.vRead] * 0.95;
        this.vRead = (this.vRead + 1) % this.voiceCap;
        this.vAvail--;
        sL = Math.max(-1, Math.min(1, sL + voice));
        sR = Math.max(-1, Math.min(1, sR + voice));
      }

      outL[i] = sL;
      if (outR !== outL) outR[i] = sR;
    }
    return true;
  }
}

registerProcessor('pcm-player-processor', PcmPlayerProcessor);
