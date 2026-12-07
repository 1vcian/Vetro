// AudioWorkletProcessor for Vetro's virtio-snd PCM output (web/app/audio.mjs).
// Receives interleaved stereo f32 chunks already resampled to AudioContext's
// sampleRate, holds them in a bounded ring buffer, and smoothly fades to zero
// on underrun to avoid clicks or pops.

class VetroPcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    // 16,384 stereo frames (~340 ms at 48 kHz) ceiling; trims above ~220 ms so
    // latency never drifts if the host temporarily pauses.
    this.capFrames = 16384;
    this.trimFrames = 10560;
    this.buf = new Float32Array(this.capFrames * 2);
    this.r = 0;
    this.w = 0;
    this.len = 0;
    this.lastL = 0;
    this.lastR = 0;
    this.port.onmessage = (e) => {
      const msg = e.data;
      if (msg?.type === 'clear') {
        this.r = 0;
        this.w = 0;
        this.len = 0;
        this.lastL = 0;
        this.lastR = 0;
        return;
      }
      const samples = msg?.samples;
      if (!(samples instanceof Float32Array)) return;
      const frames = samples.length >> 1;
      for (let i = 0; i < frames; i++) {
        if (this.len >= this.capFrames) {
          this.r = (this.r + 1) % this.capFrames;
          this.len--;
        }
        const wi = this.w * 2;
        this.buf[wi] = samples[i * 2];
        this.buf[wi + 1] = samples[i * 2 + 1];
        this.w = (this.w + 1) % this.capFrames;
        this.len++;
      }
      if (this.len > this.trimFrames) {
        const drop = this.len - this.trimFrames;
        this.r = (this.r + drop) % this.capFrames;
        this.len -= drop;
      }
    };
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const left = out[0];
    const right = out[1] ?? null;
    const n = left.length;
    for (let i = 0; i < n; i++) {
      let l;
      let r;
      if (this.len > 0) {
        const ri = this.r * 2;
        l = this.buf[ri];
        r = this.buf[ri + 1];
        this.r = (this.r + 1) % this.capFrames;
        this.len--;
        this.lastL = l;
        this.lastR = r;
      } else {
        // Gentle exponential decay (~32 samples) avoids clicks on underrun.
        this.lastL *= 0.9;
        this.lastR *= 0.9;
        if (Math.abs(this.lastL) < 1e-5) this.lastL = 0;
        if (Math.abs(this.lastR) < 1e-5) this.lastR = 0;
        l = this.lastL;
        r = this.lastR;
      }
      left[i] = l;
      if (right) right[i] = r;
    }
    return true;
  }
}

registerProcessor('vetro-pcm', VetroPcmProcessor);
