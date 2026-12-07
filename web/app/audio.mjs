// Web Audio playback for Vetro's virtio-snd device (ABI 28).
// Pure DSP/ring helpers (resampleStereo, AudioRing) are unit-tested in Node
// (tests/web/unit.mjs); AudioPlayer manages the browser's AudioContext and
// AudioWorkletNode while respecting browser autoplay policies.

/**
 * Linearly resamples interleaved stereo f32 PCM from `srcRate` Hz to `dstRate`
 * Hz. Returns `samples` unchanged when the rates already match.
 */
export function resampleStereo(samples, srcRate, dstRate) {
  if (!samples || samples.length < 2 || !srcRate || !dstRate || srcRate === dstRate) {
    return samples;
  }
  const srcFrames = samples.length >> 1;
  const dstFrames = Math.max(1, Math.round((srcFrames * dstRate) / srcRate));
  const out = new Float32Array(dstFrames * 2);
  const ratio = srcRate / dstRate;
  for (let i = 0; i < dstFrames; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const i0 = Math.min(idx, srcFrames - 1) * 2;
    const i1 = Math.min(idx + 1, srcFrames - 1) * 2;
    out[i * 2] = samples[i0] + (samples[i1] - samples[i0]) * frac;
    out[i * 2 + 1] = samples[i0 + 1] + (samples[i1 + 1] - samples[i0 + 1]) * frac;
  }
  return out;
}

/**
 * Stereo ring buffer matching `audio-worklet.js` (used for Node unit tests and
 * ScriptProcessor fallback where AudioWorklet is unavailable).
 */
export class AudioRing {
  constructor(capFrames = 16384, trimFrames = 10560) {
    this.capFrames = capFrames;
    this.trimFrames = Math.min(trimFrames, capFrames);
    this.buf = new Float32Array(capFrames * 2);
    this.r = 0;
    this.w = 0;
    this.len = 0;
    this.droppedFrames = 0;
  }

  push(samples) {
    const frames = samples.length >> 1;
    for (let i = 0; i < frames; i++) {
      if (this.len >= this.capFrames) {
        this.r = (this.r + 1) % this.capFrames;
        this.len--;
        this.droppedFrames++;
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
      this.droppedFrames += drop;
    }
  }

  pull(left, right) {
    const n = left.length;
    for (let i = 0; i < n; i++) {
      if (this.len > 0) {
        const ri = this.r * 2;
        left[i] = this.buf[ri];
        if (right) right[i] = this.buf[ri + 1];
        this.r = (this.r + 1) % this.capFrames;
        this.len--;
      } else {
        left[i] = 0;
        if (right) right[i] = 0;
      }
    }
  }

  clear() {
    this.r = 0;
    this.w = 0;
    this.len = 0;
  }
}

/**
 * Browser audio output driver for the machine's Worker.
 * Lazily opens and resumes an AudioContext on the first user gesture so it
 * never triggers autoplay warnings; discards samples cleanly while locked or
 * muted so latency and memory stay bounded.
 */
export class AudioPlayer {
  constructor({ onState = () => {} } = {}) {
    this.onState = onState;
    this.ctx = null;
    this.node = null;
    this.gain = null;
    this.starting = null;
    this.muted = false;
    this.framesPlayed = 0;
    this.lastSampleRate = 0;
  }

  /** Call from a user gesture (click, pointerdown, keydown) to start/resume playback. */
  async unlock() {
    const Ctx = globalThis.AudioContext ?? globalThis.webkitAudioContext;
    if (!Ctx) return false;
    if (!this.ctx) {
      if (!this.starting) {
        this.starting = (async () => {
          const ctx = new Ctx({ latencyHint: 'interactive' });
          const gain = ctx.createGain();
          gain.gain.value = this.muted ? 0 : 1;
          gain.connect(ctx.destination);
          let node = null;
          if (ctx.audioWorklet?.addModule) {
            await ctx.audioWorklet.addModule(new URL('./audio-worklet.js', import.meta.url));
            node = new AudioWorkletNode(ctx, 'vetro-pcm', {
              numberOfInputs: 0,
              numberOfOutputs: 1,
              outputChannelCount: [2],
            });
            node.connect(gain);
          }
          this.ctx = ctx;
          this.gain = gain;
          this.node = node;
          this.onState(this.state());
        })().catch(() => {
          this.starting = null;
        });
      }
      await this.starting;
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      await this.ctx.resume().catch(() => {});
      this.onState(this.state());
    }
    return this.ctx?.state === 'running';
  }

  /** Receives an interleaved stereo Float32Array from the Worker. */
  push(samples, sampleRate) {
    if (!samples || samples.length < 2) return;
    this.lastSampleRate = sampleRate;
    if (this.muted || !this.ctx || this.ctx.state !== 'running' || !this.node) return;
    const resampled = resampleStereo(samples, sampleRate, this.ctx.sampleRate);
    this.framesPlayed += resampled.length >> 1;
    this.node.port.postMessage({ samples: resampled }, [resampled.buffer]);
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    if (this.gain && this.ctx) {
      this.gain.gain.setValueAtTime(this.muted ? 0 : 1, this.ctx.currentTime);
    }
    if (!this.muted && this.node) {
      this.node.port.postMessage({ type: 'clear' });
    }
    this.onState(this.state());
  }

  toggleMute() {
    this.setMuted(!this.muted);
    return this.muted;
  }

  state() {
    return {
      running: this.ctx?.state === 'running',
      muted: this.muted,
      sampleRate: this.ctx?.sampleRate ?? this.lastSampleRate,
      framesPlayed: this.framesPlayed,
    };
  }

  close() {
    this.node?.disconnect();
    this.gain?.disconnect();
    this.ctx?.close().catch(() => {});
    this.ctx = null;
    this.node = null;
    this.gain = null;
    this.starting = null;
  }
}
