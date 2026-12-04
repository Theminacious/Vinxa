import { cleanGnaniText, type GnaniUtterance } from '../../shared/reconcile';
import type { Channel } from '../../shared/types';

/**
 * Hinglish enhancement, browser side. Gnani's socket needs the API key in a
 * header the page cannot set, so this talks to the same-origin relay instead and
 * sends nothing but the PCM frames Deepgram is already receiving.
 *
 * Streaming carries no speaker labels and no audio offsets. The transcript is
 * therefore handed to `pickReconcileTarget`, which may rewrite one finished
 * Deepgram line's words — never its speaker, source or timestamp.
 */

export type HinglishState = 'off' | 'connecting' | 'live' | 'unavailable';

export type HinglishHandlers = {
  onState: (state: HinglishState, detail?: string) => void;
  onTranscript: (utterance: GnaniUtterance) => void;
};

/** 16 kHz mono, 16-bit: 32,000 bytes per second of audio. */
const BYTES_PER_SECOND = 32_000;

export class HinglishStream {
  private socket: WebSocket | null = null;
  private sentBytes = 0;
  private lastProcessingSec: number | null = null;
  private seen = new Set<string>();
  private done = false;

  constructor(
    private readonly channel: Channel,
    private readonly handlers: HinglishHandlers,
  ) {}

  open(): Promise<void> {
    const source = this.channel === 'you' ? 'mic' : 'tab';
    const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const url = `${scheme}://${window.location.host}/api/gnani/stream?source=${source}&rate=16000`;

    this.handlers.onState('connecting');
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      socket.binaryType = 'arraybuffer';
      this.socket = socket;

      socket.onopen = () => resolve();
      socket.onerror = () => {
        this.handlers.onState('unavailable', 'the Hinglish relay did not answer');
        reject(new Error('the Hinglish relay did not answer'));
      };
      socket.onclose = () => {
        if (!this.done) this.handlers.onState('unavailable', 'the Hinglish connection closed');
      };
      socket.onmessage = (event) => this.handle(event);
    });
  }

  private audioSeconds(): number {
    return this.sentBytes / BYTES_PER_SECOND;
  }

  private handle(event: MessageEvent): void {
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(String(event.data)) as Record<string, unknown>;
    } catch {
      return;
    }

    const type = data.type;

    if (type === 'connected') {
      this.handlers.onState('live');
      return;
    }

    // Gnani's VAD marks the end of speech here; the audio sent by now is the
    // closest position this protocol gives us for the segment's end.
    if (type === 'processing') {
      this.lastProcessingSec = this.audioSeconds();
      return;
    }

    if (type === 'transcript') {
      const text = cleanGnaniText(typeof data.text === 'string' ? data.text : '');
      if (!text) return;

      // `segment_id` is stable per utterance; a resent or duplicated frame is
      // ignored instead of being appended twice.
      const id = String(data.segment_id ?? data.utterance_id ?? '');
      if (id) {
        if (this.seen.has(id)) return;
        this.seen.add(id);
      }

      const durationSec = Number(data.audio_duration_ms) / 1000;
      const endSec = this.lastProcessingSec ?? this.audioSeconds();
      this.lastProcessingSec = null;

      this.handlers.onTranscript({
        segmentId: id || `${this.channel}-${endSec.toFixed(2)}`,
        text,
        durationSec: Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0.5,
        endSec,
      });
      return;
    }

    if (type === 'relay_unavailable') {
      this.handlers.onState('unavailable', String(data.reason ?? 'Hinglish is not configured'));
      this.shutdown();
      return;
    }
    if (type === 'error') {
      this.handlers.onState('unavailable', String(data.message ?? 'Gnani reported an error'));
      this.shutdown();
      return;
    }
    if (type === 'relay_closed') {
      this.handlers.onState('unavailable', 'the Hinglish connection closed');
      this.shutdown();
    }
  }

  /** Frames are dropped while the socket is down, never queued. */
  send(chunk: ArrayBuffer): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    try {
      this.socket.send(chunk);
      this.sentBytes += chunk.byteLength;
    } catch {
      /* the socket closed between the check and the send */
    }
  }

  private shutdown(): void {
    this.done = true;
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;
    try {
      socket.close();
    } catch {
      /* already closed */
    }
  }

  close(): void {
    this.shutdown();
  }
}
