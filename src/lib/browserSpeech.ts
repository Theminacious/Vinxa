import type { Channel } from '../../shared/types';
import type { SttHandlers, SttStream } from './stt';

type ResultLike = { isFinal: boolean; 0?: { transcript?: string } };
type ResultListLike = { length: number; [index: number]: ResultLike };
type RecognitionEventLike = { resultIndex: number; results: ResultListLike };
type RecognitionErrorLike = { error: string };

interface RecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  maxAlternatives: number;
  start(): void;
  abort(): void;
  onstart: (() => void) | null;
  onresult: ((event: RecognitionEventLike) => void) | null;
  onerror: ((event: RecognitionErrorLike) => void) | null;
  onend: (() => void) | null;
}

type RecognitionCtor = new () => RecognitionLike;

function recognitionCtor(): RecognitionCtor | null {
  const scope = window as unknown as {
    SpeechRecognition?: RecognitionCtor;
    webkitSpeechRecognition?: RecognitionCtor;
  };
  return scope.SpeechRecognition ?? scope.webkitSpeechRecognition ?? null;
}

export function hasBrowserSpeech(): boolean {
  return recognitionCtor() !== null;
}

function speechError(code: string): string {
  switch (code) {
    case 'network':
      return "Browser speech recognition could not reach its service. Use Chrome or Edge, or add a DEEPGRAM_API_KEY for streaming recognition.";
    case 'not-allowed':
    case 'service-not-allowed':
      return 'Microphone access for speech recognition was blocked.';
    case 'audio-capture':
      return 'No microphone was available for speech recognition.';
    default:
      return `Speech recognition stopped: ${code}`;
  }
}

/**
 * Zero-setup real transcription using the browser's own recognizer. It only
 * listens to the microphone, so every line is attributed to you; the shared tab
 * needs a cloud streaming key to get its own labels.
 */
export class BrowserSpeechStream implements SttStream {
  private recognition: RecognitionLike | null = null;
  private stopped = false;
  private restartTimer: number | null = null;
  private startedAt = performance.now();
  private utteranceStart: number | null = null;
  private failures = 0;
  private lastStart = 0;

  constructor(private readonly handlers: SttHandlers) {}

  start(): boolean {
    const Ctor = recognitionCtor();
    if (!Ctor) {
      this.handlers.onStatus('you', 'error', 'This browser has no built-in speech recognition.');
      return false;
    }
    if (!this.recognition) this.recognition = this.build(Ctor);
    try {
      this.lastStart = performance.now();
      this.recognition.start();
      return true;
    } catch {
      this.handlers.onStatus('you', 'error', 'Speech recognition could not start.');
      return false;
    }
  }

  private elapsed(): number {
    return Math.max(0, (performance.now() - this.startedAt) / 1000);
  }

  private build(Ctor: RecognitionCtor): RecognitionLike {
    const recognition = new Ctor();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;
    recognition.lang = navigator.language?.toLowerCase().startsWith('en') ? navigator.language : 'en-US';

    recognition.onstart = () => {
      this.failures = 0;
      this.handlers.onStatus('you', 'live');
    };

    recognition.onresult = (event) => {
      let interim = '';

      for (let index = event.resultIndex; index < event.results.length; index++) {
        const result = event.results[index];
        if (!result) continue;
        const text = (result[0]?.transcript ?? '').trim();
        if (!text) continue;

        if (result.isFinal) {
          this.handlers.onPartial('you', '');
          this.handlers.onFinal('you', text, this.utteranceStart ?? this.elapsed());
          this.utteranceStart = null;
        } else {
          if (this.utteranceStart === null) this.utteranceStart = this.elapsed();
          interim = interim ? `${interim} ${text}` : text;
        }
      }

      if (interim) this.handlers.onPartial('you', interim);
    };

    recognition.onerror = (event) => {
      if (event.error === 'no-speech' || event.error === 'aborted') return;
      this.failures += 1;
      this.handlers.onStatus('you', 'error', speechError(event.error));
      // These never recover on their own; restarting would just loop the error.
      if (event.error === 'network' || event.error === 'not-allowed' || event.error === 'service-not-allowed') {
        this.stopped = true;
      }
    };

    recognition.onend = () => {
      if (this.stopped || this.failures > 3) return;
      // Chrome ends the session after a pause; pick it back up, never faster
      // than once a second so a failing session cannot spin.
      const wait = Math.max(300, 1000 - (performance.now() - this.lastStart));
      this.restartTimer = window.setTimeout(() => {
        if (this.stopped) return;
        try {
          this.lastStart = performance.now();
          recognition.start();
        } catch {
          /* next restart attempt can try again */
        }
      }, wait);
    };

    return recognition;
  }

  send(): void {
    /* the browser recognizer reads the microphone itself */
  }

  close(): void {
    this.stopped = true;
    if (this.restartTimer !== null) {
      window.clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const recognition = this.recognition;
    this.recognition = null;
    try {
      recognition?.abort();
    } catch {
      /* already stopped */
    }
  }
}

export type BrowserSpeaker = Channel;
