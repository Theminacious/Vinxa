export type CaptureSource = 'mic' | 'tab';

/** How hard Chrome should work on background noise before the audio is encoded. */
export type NoiseMode = 'auto' | 'on' | 'off';

/** What the browser reports it actually applied to the microphone track. */
export type MicProcessing = {
  label: string | null;
  noiseSuppression: boolean | null;
  echoCancellation: boolean | null;
  autoGainControl: boolean | null;
  sampleRate: number | null;
};

export type CaptureHandlers = {
  onChunk: (source: CaptureSource, chunk: ArrayBuffer) => void;
  onLevel: (source: CaptureSource, level: number) => void;
  onTabEnded: () => void;
  /** The microphone track ended on its own: unplugged, muted by the OS, taken away. */
  onMicEnded: () => void;
};

export type CaptureResult = {
  mic: boolean;
  tab: boolean;
  warnings: string[];
  /** Settings Chrome actually applied, not what was requested. */
  processing: MicProcessing | null;
};

export type CaptureOptions = {
  mic: boolean;
  tab: boolean;
  /** 'auto' asks for echo cancellation, noise suppression and auto gain. */
  noise?: NoiseMode;
  deviceId?: string | null;
  /** Replay the tab through the speakers. Off by default: it causes echo. */
  monitor?: boolean;
};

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
  if (name === 'OverconstrainedError') {
    return 'That microphone is no longer connected. Pick another input.';
  }
  return error instanceof Error ? error.message : 'Could not start recording.';
}

/** Public form of the microphone error message, for the pre-recording screen. */
export function describeMicError(error: unknown): string {
  return friendly(error, 'mic');
}

/**
 * The Permissions API is not implemented everywhere (and Chrome did not report
 * `microphone` for a long time), so "unsupported" is a normal answer. It is only
 * ever a hint: getUserMedia still decides.
 */
export type MicPermission = 'granted' | 'denied' | 'prompt' | 'unsupported';

export async function queryMicPermission(): Promise<MicPermission> {
  try {
    const permissions = navigator.permissions;
    if (!permissions?.query) return 'unsupported';
    const status = await permissions.query({ name: 'microphone' as PermissionName });
    const state = status.state;
    return state === 'granted' || state === 'denied' || state === 'prompt' ? state : 'unsupported';
  } catch {
    return 'unsupported';
  }
}

export async function listMicrophones(): Promise<{ id: string; label: string }[]> {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices
      .filter((device) => device.kind === 'audioinput')
      .map((device, index) => ({ id: device.deviceId, label: device.label || `Microphone ${index + 1}` }));
  } catch {
    return [];
  }
}

function processingOf(track: MediaStreamTrack): MicProcessing {
  const settings = typeof track.getSettings === 'function' ? track.getSettings() : {};
  const flag = (key: 'noiseSuppression' | 'echoCancellation' | 'autoGainControl'): boolean | null =>
    typeof settings[key] === 'boolean' ? (settings[key] as boolean) : null;

  return {
    label: track.label || null,
    noiseSuppression: flag('noiseSuppression'),
    echoCancellation: flag('echoCancellation'),
    autoGainControl: flag('autoGainControl'),
    sampleRate: typeof settings.sampleRate === 'number' ? settings.sampleRate : null,
  };
}

/**
 * The only filter Vinxa adds itself. Fan, AC and desk rumble live below 85 Hz,
 * where speech has almost no energy; the shallow 0.7 Q slope keeps vowels and
 * quiet word endings intact. Exported so its response can be measured.
 */
export function createMicHighpass(context: BaseAudioContext): BiquadFilterNode {
  const highpass = context.createBiquadFilter();
  highpass.type = 'highpass';
  highpass.frequency.value = 85;
  highpass.Q.value = 0.7;
  return highpass;
}

function micConstraints(noise: NoiseMode, deviceId?: string | null): MediaTrackConstraints {
  const process = noise !== 'off';
  const constraints: MediaTrackConstraints = {
    channelCount: 1,
    echoCancellation: process,
    noiseSuppression: process,
    autoGainControl: process,
  };
  if (deviceId) constraints.deviceId = { exact: deviceId };
  return constraints;
}

/**
 * Captures the microphone and, optionally, a shared browser tab, downmixes both
 * to 16 kHz mono PCM, and forwards fixed-size chunks for streaming recognition.
 *
 * Microphone cleanup is three layers deep and none of it touches the tab:
 *   1. the browser's own echo cancellation, noise suppression and auto gain;
 *   2. an 85 Hz high-pass filter, which removes fan rumble and desk thumps that
 *      live well below the speech band;
 *   3. nothing else — no compression or gating, so quiet words survive.
 *
 * A denied microphone no longer kills the recording: if the tab share worked,
 * the call keeps transcribing the guest with a notice explaining the mic.
 */
export class AudioCapture {
  private context: AudioContext | null = null;
  private monitor: AudioContext | null = null;
  private streams: MediaStream[] = [];
  private nodes: AudioWorkletNode[] = [];
  private tabStream: MediaStream | null = null;
  private micStream: MediaStream | null = null;
  private monitoring = false;

  started: CaptureResult = { mic: false, tab: false, warnings: [], processing: null };
  processing: MicProcessing | null = null;

  get monitoringTab(): boolean {
    return this.monitoring;
  }

  get hasMic(): boolean {
    return this.micStream !== null;
  }

  async start(options: CaptureOptions, handlers: CaptureHandlers): Promise<CaptureResult> {
    const warnings: string[] = [];
    let tabStream: MediaStream | null = null;
    let micStream: MediaStream | null = null;
    let processing: MicProcessing | null = null;
    const noise = options.noise ?? 'auto';

    try {
      // Called first, straight from the click, because the screen picker needs
      // the user's transient activation.
      if (options.tab) {
        try {
          tabStream = await navigator.mediaDevices.getDisplayMedia({
            video: true,
            audio: {
              channelCount: 2,
              // The guest's audio is already clean; processing it would only
              // change the far end of the call. Mic cleanup never applies here.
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
          const opened = await this.openMic(noise, options.deviceId ?? null);
          micStream = opened.stream;
          processing = opened.processing;
          warnings.push(...opened.warnings);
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

      if (micStream) this.mountMic(micStream, handlers);

      if (tabStream) {
        this.tabStream = tabStream;
        this.streams.push(tabStream);
        this.nodes.push(this.pipe(tabStream, 'tab', handlers));

        const video = tabStream.getVideoTracks()[0];
        if (video) {
          video.onended = () => handlers.onTabEnded();
          void video
            .applyConstraints({ width: 320, height: 180, frameRate: 1 })
            .catch(() => undefined);
        }

        // Off by default: a replayed tab is picked up by the laptop microphone
        // and transcribed twice. The user can turn it on in the live rail.
        if (options.monitor) this.setMonitor(true);
      }

      this.processing = processing;
      this.started = { mic: Boolean(micStream), tab: Boolean(tabStream), warnings, processing };
      return this.started;
    } catch (error) {
      if (tabStream) for (const track of tabStream.getTracks()) track.stop();
      if (micStream) for (const track of micStream.getTracks()) track.stop();
      this.stop();
      throw new CaptureError(error instanceof CaptureError ? error.message : friendly(error, 'mic'));
    }
  }

  /**
   * Acquire the microphone and report what Chrome actually applied. A named
   * device that has gone away falls back to the system default instead of
   * failing the whole recording.
   */
  private async openMic(
    noise: NoiseMode,
    deviceId: string | null,
  ): Promise<{ stream: MediaStream; processing: MicProcessing; warnings: string[] }> {
    const warnings: string[] = [];
    let stream: MediaStream;

    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: micConstraints(noise, deviceId) });
    } catch (error) {
      const name = error instanceof DOMException ? error.name : '';
      if (deviceId && (name === 'OverconstrainedError' || name === 'NotFoundError')) {
        warnings.push('That microphone was not available, so the system default is recording.');
        stream = await navigator.mediaDevices.getUserMedia({ audio: micConstraints(noise, null) });
      } else {
        throw error;
      }
    }

    const track = stream.getAudioTracks()[0];
    if (!track) {
      for (const item of stream.getTracks()) item.stop();
      throw new CaptureError('No microphone was found on this device.');
    }

    const processing = processingOf(track);
    if (noise !== 'off' && processing.noiseSuppression === false) {
      warnings.push(
        'This microphone did not apply browser noise suppression, so room noise may still reach the transcript. The 85 Hz high-pass filter is still running on it.',
      );
    }

    return { stream, processing, warnings };
  }

  private mountMic(stream: MediaStream, handlers: CaptureHandlers): void {
    this.micStream = stream;
    this.streams.push(stream);

    const node = this.pipe(stream, 'mic', handlers);
    this.nodes.push(node);

    const track = stream.getAudioTracks()[0];
    if (!track) return;
    track.onended = () => {
      this.micStream = null;
      this.streams = this.streams.filter((item) => item !== stream);
      this.started = { ...this.started, mic: false };
      handlers.onMicEnded();
    };
  }

  /**
   * Add the microphone to a running recording (after a failure or a device
   * change). The tab keeps streaming exactly as it was; only the mic leg is new.
   */
  async addMic(
    handlers: CaptureHandlers,
    options: { noise?: NoiseMode; deviceId?: string | null } = {},
  ): Promise<{ processing: MicProcessing; warnings: string[] }> {
    if (!this.context) throw new CaptureError('Recording is not running.');
    if (this.micStream) throw new CaptureError('The microphone is already recording.');

    const opened = await this.openMic(options.noise ?? 'auto', options.deviceId ?? null);
    this.mountMic(opened.stream, handlers);
    this.processing = opened.processing;
    this.started = {
      ...this.started,
      mic: true,
      processing: opened.processing,
      warnings: opened.warnings,
    };
    return { processing: opened.processing, warnings: opened.warnings };
  }

  /**
   * Tab capture takes the audio away from the tab, so the browser can stop
   * playing it. Monitoring puts it back through the speakers — convenient
   * without headphones, and the direct cause of echo when the mic is live.
   */
  setMonitor(on: boolean): boolean {
    if (!this.tabStream) return false;
    if (on === this.monitoring) return true;

    if (!on) {
      if (this.monitor) {
        void this.monitor.close().catch(() => undefined);
        this.monitor = null;
      }
      this.monitoring = false;
      return true;
    }

    try {
      const monitor = new AudioContext();
      monitor.createMediaStreamSource(this.tabStream).connect(monitor.destination);
      this.monitor = monitor;
      this.monitoring = true;
      return true;
    } catch {
      this.monitoring = false;
      return false;
    }
  }

  private pipe(stream: MediaStream, source: CaptureSource, handlers: CaptureHandlers): AudioWorkletNode {
    const context = this.context as AudioContext;
    const input = context.createMediaStreamSource(stream);

    let head: AudioNode = input;
    if (source === 'mic') {
      const highpass = createMicHighpass(context);
      input.connect(highpass);
      head = highpass;
    }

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

    head.connect(node);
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
    this.micStream = null;
    this.tabStream = null;

    for (const context of [this.context, this.monitor]) {
      if (!context) continue;
      void context.close().catch(() => undefined);
    }
    this.context = null;
    this.monitor = null;
    this.monitoring = false;
    this.processing = null;
    this.started = { mic: false, tab: false, warnings: [], processing: null };
  }
}
