const FRAME_CHUNK = 2048; // ~128ms of audio at 16kHz

class PcmCollector extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Int16Array(FRAME_CHUNK);
    this.offset = 0;
  }

  process(inputs) {
    const channels = inputs[0];
    if (!channels || channels.length === 0) return true;

    const frames = channels[0].length;
    const channelCount = channels.length;

    for (let i = 0; i < frames; i++) {
      let sample = 0;
      for (let c = 0; c < channelCount; c++) sample += channels[c][i];
      sample = sample / channelCount;

      if (sample > 1) sample = 1;
      else if (sample < -1) sample = -1;

      this.buffer[this.offset++] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;

      if (this.offset === this.buffer.length) this.flush();
    }

    return true;
  }

  flush() {
    const out = this.buffer;
    this.buffer = new Int16Array(FRAME_CHUNK);
    this.offset = 0;
    this.port.postMessage(out.buffer, [out.buffer]);
  }
}

registerProcessor('pcm-collector', PcmCollector);
