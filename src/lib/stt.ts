import type { Channel } from '../../shared/types';

export type SttState = 'connecting' | 'live' | 'error' | 'closed';

export type SttHandlers = {
  /**
   * `stable` is the part of the sentence already held steady by the on-device
   * engine; `text` is only the tail that is still changing.
   */
  onPartial: (speaker: Channel, text: string, stable?: string) => void;
  onFinal: (speaker: Channel, text: string, startSec: number, sid?: number) => void;
  onStatus: (speaker: Channel, state: SttState, detail?: string) => void;
  /** Audio in to text out, rolling average. On-device engine only. */
  onLatency?: (speaker: Channel, ms: number) => void;
};

export interface SttStream {
  send(chunk: ArrayBuffer): void;
  close(): void;
}

const ENDPOINT = 'wss://api.deepgram.com/v1/listen';

type DeepgramWord = {
  word?: string;
  punctuated_word?: string;
  speaker?: number;
  start?: number;
};

function listenUrl(diarize: boolean): string {
  const params = new URLSearchParams({
    model: 'nova-3',
    language: 'en',
    encoding: 'linear16',
    sample_rate: '16000',
    channels: '1',
    interim_results: 'true',
    punctuate: 'true',
    smart_format: 'true',
    vad_events: 'true',
    utterance_end_ms: '1200',
    endpointing: '300',
  });
  // One laptop mic, two people on stage: let the model split the voices.
  if (diarize) params.set('diarize', 'true');
  return `${ENDPOINT}?${params.toString()}`;
}

type Segment = { sid: number | undefined; text: string; start: number };

function segmentsFromWords(words: DeepgramWord[], fallbackStart: number): Segment[] {
  const segments: Segment[] = [];
  let current: Segment | null = null;

  for (const word of words) {
    const text = (word.punctuated_word ?? word.word ?? '').trim();
    if (!text) continue;
    const sid = typeof word.speaker === 'number' ? word.speaker : undefined;
    const start = typeof word.start === 'number' ? word.start : fallbackStart;

    if (current && current.sid === sid) {
      current.text = `${current.text} ${text}`;
      continue;
    }
    if (current) segments.push(current);
    current = { sid, text, start };
  }
  if (current) segments.push(current);

  return segments
    .map((segment) => ({ ...segment, text: segment.text.replace(/\s+/g, ' ').trim() }))
    .filter((segment) => segment.text.length > 0);
}

/**
 * One socket per audio source. Because the mic and the shared tab are separate
 * streams, speaker labels fall out of the routing instead of a diarization guess
 * — and on the mic Deepgram diarization splits two people sharing one laptop.
 */
export class DeepgramStream implements SttStream {
  private socket: WebSocket | null = null;
  private pending = '';
  private pendingStart = 0;
  private keepAliveTimer: number | null = null;
  private lastSent = 0;
  private startedAt = performance.now();
  private done = false;

  constructor(
    private readonly speaker: Channel,
    private readonly token: string,
    private readonly handlers: SttHandlers,
    private readonly options: { diarize?: boolean } = {},
  ) {}

  open(): Promise<void> {
    this.startedAt = performance.now();
    this.handlers.onStatus(this.speaker, 'connecting');
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(listenUrl(this.options.diarize === true), ['token', this.token]);
      socket.binaryType = 'arraybuffer';
      this.socket = socket;

      const fail = (message: string) => {
        this.handlers.onStatus(this.speaker, 'error', message);
        reject(new Error(message));
      };

      socket.onopen = () => {
        this.handlers.onStatus(this.speaker, 'live');
        this.keepAliveTimer = window.setInterval(() => {
          if (this.socket?.readyState === WebSocket.OPEN && performance.now() - this.lastSent > 5000) {
            this.socket.send(JSON.stringify({ type: 'KeepAlive' }));
          }
        }, 4000);
        resolve();
      };

      socket.onerror = () => fail('Could not open the speech stream.');

      socket.onclose = () => {
        if (!this.done) this.handlers.onStatus(this.speaker, 'closed');
        this.stopTimers();
      };

      socket.onmessage = (event) => {
        let data: Record<string, unknown>;
        try {
          data = JSON.parse(String(event.data)) as Record<string, unknown>;
        } catch {
          return;
        }

        if (data.type === 'UtteranceEnd') {
          this.commit();
          return;
        }
        if (data.type !== 'Results') return;

        const channel = data.channel as
          | { alternatives?: { transcript?: string; words?: DeepgramWord[] }[] }
          | undefined;
        const alternative = channel?.alternatives?.[0];
        const text = alternative?.transcript?.trim() ?? '';
        if (!text) return;

        if (data.is_final) {
          const words = alternative?.words;

          // Diarized finals arrive with per-word speaker ids, so one result can
          // hold a turn change. Split it into one line per voice.
          if (this.options.diarize && Array.isArray(words) && words.some((word) => typeof word.speaker === 'number')) {
            const segments = segmentsFromWords(words, this.elapsed());
            this.pending = '';
            this.pendingStart = 0;
            this.handlers.onPartial(this.speaker, '');
            for (const segment of segments) {
              this.handlers.onFinal(this.speaker, segment.text, Math.max(0, segment.start), segment.sid);
            }
            return;
          }

          if (!this.pending) this.pendingStart = this.elapsed();
          this.pending = this.pending ? `${this.pending} ${text}` : text;
          if (data.speech_final) this.commit();
          else this.handlers.onPartial(this.speaker, this.pending);
        } else {
          this.handlers.onPartial(this.speaker, this.pending ? `${this.pending} ${text}` : text);
        }
      };
    });
  }

  private elapsed(): number {
    return Math.max(0, (performance.now() - this.startedAt) / 1000);
  }

  private commit(): void {
    const text = this.pending.trim();
    this.pending = '';
    if (!text) return;
    this.handlers.onPartial(this.speaker, '');
    this.handlers.onFinal(this.speaker, text, this.pendingStart);
  }

  send(chunk: ArrayBuffer): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    this.socket.send(chunk);
    this.lastSent = performance.now();
  }

  private stopTimers(): void {
    if (this.keepAliveTimer !== null) {
      window.clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
  }

  close(): void {
    this.done = true;
    this.stopTimers();
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;
    try {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'CloseStream' }));
      }
      socket.close();
    } catch {
      /* already closed */
    }
  }
}

const ASSEMBLY_ENDPOINT = 'wss://streaming.assemblyai.com/v3/ws';

type AssemblyTurn = {
  type?: string;
  transcript?: string;
  end_of_turn?: boolean;
  words?: { start?: number }[];
};

/**
 * AssemblyAI's realtime socket, used only when ASSEMBLYAI_API_KEY is the key
 * this machine can reach. Audio goes over as raw binary frames; each finalized
 * turn becomes one line.
 */
export class AssemblyAiStream implements SttStream {
  private socket: WebSocket | null = null;
  private startedAt = performance.now();
  private done = false;

  constructor(
    private readonly speaker: Channel,
    private readonly token: string,
    private readonly handlers: SttHandlers,
  ) {}

  open(): Promise<void> {
    this.startedAt = performance.now();
    this.handlers.onStatus(this.speaker, 'connecting');

    return new Promise((resolve, reject) => {
      const params = new URLSearchParams({ token: this.token, sample_rate: '16000', encoding: 'pcm_s16le' });
      const socket = new WebSocket(`${ASSEMBLY_ENDPOINT}?${params.toString()}`);
      socket.binaryType = 'arraybuffer';
      this.socket = socket;

      socket.onopen = () => {
        this.handlers.onStatus(this.speaker, 'live');
        resolve();
      };

      socket.onerror = () => {
        this.handlers.onStatus(this.speaker, 'error', 'Could not open the speech stream.');
        reject(new Error('Could not open the speech stream.'));
      };

      socket.onclose = () => {
        if (!this.done) this.handlers.onStatus(this.speaker, 'closed');
      };

      socket.onmessage = (event) => {
        let data: AssemblyTurn;
        try {
          data = JSON.parse(String(event.data)) as AssemblyTurn;
        } catch {
          return;
        }

        if (data.type !== 'Turn') return;
        const text = (data.transcript ?? '').replace(/\s+/g, ' ').trim();
        if (!text) return;

        if (data.end_of_turn) {
          const first = data.words?.[0]?.start;
          const start = typeof first === 'number' ? first / 1000 : this.elapsed();
          this.handlers.onPartial(this.speaker, '');
          this.handlers.onFinal(this.speaker, text, Math.max(0, start));
          return;
        }

        this.handlers.onPartial(this.speaker, text);
      };
    });
  }

  private elapsed(): number {
    return Math.max(0, (performance.now() - this.startedAt) / 1000);
  }

  send(chunk: ArrayBuffer): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    this.socket.send(chunk);
  }

  close(): void {
    this.done = true;
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;
    try {
      // Terminate flushes the open turn before the socket goes away.
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'Terminate' }));
      socket.close();
    } catch {
      /* already closed */
    }
  }
}

type ScriptLine = { speaker: Channel; text: string };

const SCRIPT: ScriptLine[] = [
  { speaker: 'you', text: "Okay, we're recording. Let's start with the launch timeline." },
  {
    speaker: 'guest',
    text: 'Right. The beta went out to about forty teams last week and activation is sitting at sixty two percent.',
  },
  { speaker: 'you', text: "That's ahead of plan. What's still blocking the public launch?" },
  {
    speaker: 'guest',
    text: "Two things. Billing edge cases on annual plans, and the onboarding email sequence isn't written yet.",
  },
  {
    speaker: 'you',
    text: "Then we hold the launch until the billing fixes are in. Let's go with October fourteenth instead of the first.",
  },
  { speaker: 'guest', text: 'Agreed. That buys us two more weeks of testing.' },
  {
    speaker: 'you',
    text: "On pricing, the team decided we're shipping the team tier at nineteen dollars per seat with a fourteen day trial.",
  },
  { speaker: 'guest', text: 'Does that include recording storage?' },
  {
    speaker: 'you',
    text: "Yes, two hundred hours per seat. Enterprise stays custom for now, we're not publishing that number yet.",
  },
  {
    speaker: 'guest',
    text: "Understood. I'll draft the onboarding emails this week and send them to you for review by Thursday.",
  },
  {
    speaker: 'you',
    text: "Perfect. I'll follow up with the billing team and get the annual plan fixes scheduled for Monday.",
  },
  { speaker: 'guest', text: 'Should we tell the beta customers about the date change?' },
  {
    speaker: 'you',
    text: 'Yes, please. Can you send a short note to the beta list as soon as the date is confirmed?',
  },
  {
    speaker: 'guest',
    text: "I'll take care of that. And I'll book the room for the launch review next Wednesday.",
  },
  { speaker: 'you', text: 'Good. Last thing, the demo video needs a re-record with the new interface.' },
  { speaker: 'guest', text: "I'll set that up with the design team on Friday." },
];

/**
 * Stage fallback: replays a fixed two-person conversation so the live
 * transcript, summary and share link can still be demoed when the venue network
 * drops. Clearly labelled in the UI — it never transcribes the room.
 */
export class DemoStream implements SttStream {
  private timers: number[] = [];
  private done = false;
  private startedAt = performance.now();

  constructor(private readonly handlers: SttHandlers) {}

  start(): void {
    this.handlers.onStatus('you', 'live');
    this.handlers.onStatus('guest', 'live');

    let at = 1400;

    for (const line of SCRIPT) {
      const words = line.text.split(' ');
      const wordDelay = 105;

      for (let index = 1; index <= words.length; index++) {
        const partial = words.slice(0, index).join(' ');
        this.schedule(at + index * wordDelay, () => {
          this.handlers.onPartial(line.speaker, partial);
        });
      }

      const finishAt = at + words.length * wordDelay + 220;
      this.schedule(finishAt, () => {
        this.handlers.onPartial(line.speaker, '');
        this.handlers.onFinal(line.speaker, line.text, Math.max(0, (finishAt - 1400) / 1000));
      });

      at = finishAt + 620;
    }
  }

  private schedule(delay: number, action: () => void): void {
    this.timers.push(
      window.setTimeout(() => {
        if (!this.done) action();
      }, delay),
    );
  }

  elapsed(): number {
    return (performance.now() - this.startedAt) / 1000;
  }

  send(): void {
    /* the demo does not consume audio */
  }

  close(): void {
    this.done = true;
    for (const timer of this.timers) window.clearTimeout(timer);
    this.timers = [];
  }
}
