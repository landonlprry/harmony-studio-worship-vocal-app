// Hands raw microphone samples to the page, stamped with their exact position in time.
class Recorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Float32Array(2048);
    this.fill = 0;
    this.live = true;
    this.port.onmessage = () => {
      this.flush();
      this.live = false;
      this.port.postMessage({ done: true });
    };
  }
  flush() {
    if (!this.fill) return;
    const samples = this.buffer.slice(0, this.fill);
    this.port.postMessage({ samples, frame: this.at }, [samples.buffer]);
    this.fill = 0;
  }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel && this.live) {
      if (this.fill === 0) this.at = currentFrame;
      this.buffer.set(channel, this.fill);
      this.fill += channel.length;
      if (this.fill + 128 > this.buffer.length) this.flush();
    }
    return this.live;
  }
}
registerProcessor("recorder", Recorder);
