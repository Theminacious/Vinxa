export type CaptureSource = 'mic' | 'tab';

export type CaptureHandlers = {
  onChunk: (source: CaptureSource, chunk: ArrayBuffer) => void;
  onLevel: (source: CaptureSource, level: number) => void;
  onTabEnded: () => void;
};

export type CaptureResult = { mic: boolean; tab: boolean; warnings: string[] };

export class CaptureError extends Error {}

/**
 * Chrome reports a blocked microphone as NotAllowedError without any prompt, so
 * the message has to say where the switch lives — and which source failed.
 */
function friendly(error: unknown, source: CaptureSource): string {
  const name = error instanceof DOMException ? error.name : '';
  const mic = source === 'mic';

  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return mic
      ? 'Microphone access is blocked for this site. Click the microphone (or sliders) icon at the right of the address bar, set Microphone to Allow, then try again. If Chrome still cannot use it, allow the microphone for Chrome in System Settings → Privacy & Security.'
      : 'Tab sharing was blocked. Allow this site to share a screen or tab, then try again.';
  }
  if (name === 'NotFoundError') {
    return mic ? 'No microphone was found on this device.' : 'That share had no audio track.';
  }
  if (name === 'NotReadableError') {
    return mic ? 'The microphone is in use by another app.' : 'The tab could not be captured.';
  }
  if (name === 'AbortError') {
    return mic ? 'The microphone request was cancelled.' : 'The tab share was cancelled.';
  }
  return error instanceof Error ? error.message : 'Could not start recording.';
}

/**
 * Captures the microphone and, optionally, a shared browser tab, downmixes both
 * to 16 kHz mono PCM, and forwards fixed-size chunks for streaming recognition.
 *
 * A denied microphone no longer kills the recording: if the tab share worked,
 * the call keeps transcribing the guest with a notice explaining the mic.
 */
export class AudioCapture {
  private context: AudioContext | null = null;
  private monitor: AudioContext | null = null;
  private streams: MediaStream[] = [];
  private nodes: AudioWorkletNode[] = [];

  started: CaptureResult = { mic: false, tab: false, warnings: [] };

  async start(options: { mic: boolean; tab: boolean }, handlers: CaptureHandlers): Promise<CaptureResult> {
    const warnings: string[] = [];
    let tabStream: MediaStream | null = null;
    let micStream: MediaStream | null = null;

    try {
      // Called first, straight from the click, because the screen picker needs
      // the user's transient activation.
      if (options.tab) {
        try {
          tabStream = await navigator.mediaDevices.getDisplayMedia({
            video: true,
            audio: {
              channelCount: 2,
              echoCancellation: false,
              noiseSuppression: false,
              autoGainControl: false,
            },
            // Chrome-specific hints; ignored where unsupported.
            ...({
              systemAudio: 'include',
              selfBrowserSurface: 'exclude',
              surfaceSwitching: 'include',
            } as object),
          });

          if (tabStream.getAudioTracks().length === 0) {
            for (const track of tabStream.getTracks()) track.stop();
            tabStream = null;
            throw new CaptureError('That share had no audio. Pick a tab and switch on "Also share tab audio".');
          }
        } catch (error) {
          tabStream = null;
          const message = error instanceof CaptureError ? error.message : friendly(error, 'tab');
          if (!options.mic) throw new CaptureError(message);
          warnings.push(`${message} Recording the microphone only.`);
        }
      }

      if (options.mic) {
        try {
          micStream = await navigator.mediaDevices.getUserMedia({
            audio: {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
              channelCount: 1,
            },
          });
        } catch (error) {
          micStream = null;
          const message = friendly(error, 'mic');
          if (!tabStream) throw new CaptureError(message);
          warnings.push(`${message} Recording the shared tab only.`);
        }
      }

      if (!tabStream && !micStream) throw new CaptureError('Choose at least one audio source.');

      this.context = new AudioContext({ sampleRate: 16000, latencyHint: 'interactive' });
      if (this.context.state === 'suspended') await this.context.resume();
      await this.context.audioWorklet.addModule('/pcm-worklet.js');

      const add = (stream: MediaStream, source: CaptureSource) => {
        this.streams.push(stream);
        const node = this.pipe(stream, source, handlers);
        this.nodes.push(node);
      };

      if (micStream) add(micStream, 'mic');
      if (tabStream) {
        add(tabStream, 'tab');
        // Tab capture removes the tab's audio from the speakers, so play it back
        // through a separate full-rate context; the user still has to hear the call.
        this.monitor = new AudioContext();
        const monitorSource = this.monitor.createMediaStreamSource(tabStream);
        monitorSource.connect(this.monitor.destination);

        const video = tabStream.getVideoTracks()[0];
        if (video) {
          video.onended = () => handlers.onTabEnded();
          void video
            .applyConstraints({ width: 320, height: 180, frameRate: 1 })
            .catch(() => undefined);
        }
      }

      this.started = { mic: Boolean(micStream), tab: Boolean(tabStream), warnings };
      return this.started;
    } catch (error) {
      if (tabStream) for (const track of tabStream.getTracks()) track.stop();
      if (micStream) for (const track of micStream.getTracks()) track.stop();
      this.stop();
      throw new CaptureError(error instanceof CaptureError ? error.message : friendly(error, 'mic'));
    }
  }

  private pipe(stream: MediaStream, source: CaptureSource, handlers: CaptureHandlers): AudioWorkletNode {
    const context = this.context as AudioContext;
    const input = context.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(context, 'pcm-collector', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      channelCountMode: 'explicit',
    });

    node.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
      const chunk = event.data;
      const samples = new Int16Array(chunk);
      let sum = 0;
      for (let i = 0; i < samples.length; i++) {
        const value = samples[i] / 32768;
        sum += value * value;
      }
      const rms = Math.sqrt(sum / Math.max(1, samples.length));
      handlers.onLevel(source, Math.min(1, rms * 7));
      handlers.onChunk(source, chunk);
    };

    input.connect(node);
    // A worklet with no downstream connection is not guaranteed to be pulled by
    // the graph, so route it into a muted gain node.
    const mute = context.createGain();
    mute.gain.value = 0;
    node.connect(mute);
    mute.connect(context.destination);

    return node;
  }

  stop(): void {
    for (const node of this.nodes) {
      node.port.onmessage = null;
      try {
        node.disconnect();
      } catch {
        /* already gone */
      }
    }
    this.nodes = [];

    for (const stream of this.streams) {
      for (const track of stream.getTracks()) {
        track.onended = null;
        track.stop();
      }
    }
    this.streams = [];

    for (const context of [this.context, this.monitor]) {
      if (!context) continue;
      void context.close().catch(() => undefined);
    }
    this.context = null;
    this.monitor = null;
    this.started = { mic: false, tab: false, warnings: [] };
  }
}
