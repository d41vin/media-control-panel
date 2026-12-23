// PCM tap for song identification, loaded by the offscreen document into its
// 16 kHz AudioContext. It forwards mono Float32 blocks to the offscreen page,
// which converts them to Int16 and streams them to the service worker.
// Nothing is stored here. The offscreen graph routes its single output through
// a zero gain: Chrome does not continuously render a zero-output worklet, and
// the zero gain adds no audio.

const BLOCK = 1600; // 100 ms at 16 kHz

class PcmTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Float32Array(BLOCK);
    this.length = 0;
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    for (let i = 0; i < channel.length; i++) {
      this.buffer[this.length++] = channel[i];
      if (this.length === BLOCK) {
        this.port.postMessage(this.buffer);
        this.buffer = new Float32Array(BLOCK);
        this.length = 0;
      }
    }
    return true;
  }
}

registerProcessor('pcm-tap', PcmTap);
