import type { Speaker } from '../../shared/types';
import type { SttHandlers, SttStream } from './stt';
import { EnergyVad, SAMPLE_RATE } from './vad';

/** How often the live window is re-transcribed for a partial. */
const STEP_MS = 450;
/** Longest audio sent in one pass; past this the sentence is closed and reopened. */
const WINDOW_SEC = 8;
/** Shortest speech worth sending at all. */
const MIN_PARTIAL_SEC = 0.45;
/** Shortest segment worth committing as a line ("yes", "okay"). */
const MIN_SEGMENT_SEC = 0.3;
/** How many recent passes the latency chip averages. */
const LATENCY_SAMPLES = 5;

const JUNK = new Set([
  'thank you',
  'thanks for watching',
  'you',
  'bye',
  'please subscribe',
  'subtitles by the amara org community',
]);

function clean(text: string): string {
  return text
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isJunk(text: string): boolean {
  return JUNK.has(text.toLowerCase().replace(/[.!?,]+$/g, '').trim());
}

function flatten(chunks: Int16Array[]): ArrayBuffer {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const merged = new Int16Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged.buffer;
}

function sampleCount(chunks: Int16Array[]): number {
  return chunks.reduce((sum, chunk) => sum + chunk.length, 0);
}

function tokens(text: string): string[] {
  return text.split(/\s+/).filter(Boolean);
}

function normalized(word: string): string {
  return word.toLowerCase().replace(/[^a-z0-9']/g, '');
}

function commonPrefix(left: string[], right: string[]): number {
  let index = 0;
  while (index < left.length && index < right.length && normalized(left[index]) === normalized(right[index])) {
    index += 1;
  }
  return index;
}

/**
 * Whisper is given the previous sentence as context, which occasionally makes
 * it echo that sentence before the new words. Drop the echo when three or more
 * words line up with the prompt's tail.
 */
function stripPrompt(text: string, prompt: string): string {
  if (!prompt || !text) return text;
  const promptWords = tokens(prompt.toLowerCase()).map(normalized).filter(Boolean);
  const words = tokens(text);
  const flat = words.map(normalized);
  const max = Math.min(promptWords.length, flat.length);

  for (let size = max; size >= 3; size--) {
    const tail = promptWords.slice(-size).join(' ');
    if (flat.slice(0, size).join(' ') === tail) {
      return words.slice(size).join(' ');
    }
  }
  return text;
}

/**
 * Keyless streaming on top of whisper.cpp, with a voice-activity gate.
 *
 * Only speech is sent, and the audio is anchored at the start of the current
 * sentence rather than re-sent from the beginning of the call. Each pass
 * compares its words with the previous pass: the part that did not move is the
 * stable prefix (kept, rendered muted), and only the unstable tail is shown as
 * the live partial. A 400 ms pause commits the sentence as one line, and the
 * last committed line is passed back as the prompt so names and jargon stay
 * consistent.
 */
export class LocalWhisperStream implements SttStream {
  private readonly vad = new EnergyVad();
  /** Audio of the sentence in progress, pre-roll included. */
  private window: Int16Array[] = [];
  private windowStartSec = 0;
  /** Seconds of audio received, used for timestamps and freshness checks. */
  private audioSec = 0;
  /** Seconds of audio covered by the last hypothesis. */
  private transcribedSec = 0;

  private text = '';
  private stable: string[] = [];
  private tail: string[] = [];
  private previous: string[] = [];
  private prompt = '';

  private lastAudioAt = 0;
  private timer: number | null = null;
  private queue: Promise<void> = Promise.resolve();
  private pending = 0;
  private queued = false;
  private failures = 0;
  private done = false;
  private recent: number[] = [];

  constructor(
    private readonly speaker: Speaker,
    private readonly handlers: SttHandlers,
  ) {}

  start(): void {
    this.handlers.onStatus(this.speaker, 'live');
    this.timer = window.setInterval(() => this.tick(), STEP_MS);
  }

  send(chunk: ArrayBuffer): void {
    if (this.done) return;
    const samples = new Int16Array(chunk);
    if (samples.length === 0) return;

    this.lastAudioAt = performance.now();
    this.audioSec += samples.length / SAMPLE_RATE;

    const frame = this.vad.push(samples);

    if (frame.onset) {
      const preRollSec = sampleCount(frame.onset) / SAMPLE_RATE;
      this.window = [...frame.onset, samples];
      this.windowStartSec = Math.max(0, this.audioSec - preRollSec - samples.length / SAMPLE_RATE);
    } else if (this.window.length > 0) {
      this.window.push(samples);
    }

    if (this.window.length === 0) return;

    // One long monologue: close the line at the window cap and keep going, so
    // every request stays small and the transcript stays readable.
    if (this.windowSec() >= WINDOW_SEC - 0.2) {
      this.requestCommit();
      return;
    }

    if (this.vad.settled && this.vad.speechMs >= MIN_SEGMENT_SEC * 1000) {
      this.requestCommit();
    }
  }

  private windowSec(): number {
    return sampleCount(this.window) / SAMPLE_RATE;
  }

  private requestCommit(): void {
    if (this.queued) return;
    this.queued = true;
    this.enqueue(() => this.finalize());
  }

  private tick(): void {
    if (this.done || this.pending > 0 || this.window.length === 0) return;
    if (this.windowSec() < MIN_PARTIAL_SEC) return;
    // A cough or a door should not be sent to the model at all.
    if (this.vad.speechMs < MIN_SEGMENT_SEC * 1000) return;
    // Nothing new since the last pass: the partial is already on screen.
    if (this.audioSec <= this.transcribedSec + 0.02) return;
    this.enqueue(() => this.partial());
  }

  /**
   * Requests are serialised: whisper-server transcribes one at a time, and
   * queueing here keeps latency measurements honest.
   */
  private enqueue(task: () => Promise<void>): void {
    this.pending += 1;
    this.queue = this.queue.then(async () => {
      try {
        await task();
      } catch (error) {
        this.fail(error);
      } finally {
        this.pending -= 1;
      }
    });
  }

  private async partial(): Promise<void> {
    if (this.done || this.window.length === 0) return;
    const sentSec = this.audioSec;
    const text = await this.transcribe();
    this.transcribedSec = sentSec;
    if (this.done || this.window.length === 0) return;
    this.accept(text);
  }

  private async finalize(): Promise<void> {
    if (this.done) return;

    const frames = this.window.length;
    // Silence padded onto a blip is still not a sentence.
    if (this.vad.speechMs < MIN_SEGMENT_SEC * 1000) {
      this.clearSegment();
      return;
    }

    // The last partial may be older than the newest audio (someone said "yes"
    // and stopped), so re-transcribe once when there is anything new.
    let text = this.text;
    if (!text || this.audioSec > this.transcribedSec + 0.01) {
      const sentSec = this.audioSec;
      const fresh = await this.transcribe();
      this.transcribedSec = sentSec;
      if (this.done) return;
      if (fresh) text = fresh;
    }

    const finalText = clean(text);
    const start = Math.max(0, this.windowStartSec);

    if (finalText && !isJunk(finalText)) {
      this.handlers.onFinal(this.speaker, finalText, start);
      this.prompt = finalText;
    }

    this.clearSegment(frames);
  }

  private async transcribe(): Promise<string> {
    const audioEnd = this.lastAudioAt;
    const query = this.prompt ? `?prompt=${encodeURIComponent(this.prompt.slice(-200))}` : '';

    const response = await fetch(`/api/stt/local${query}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: flatten(this.window),
    });
    if (!response.ok) throw new Error(`local speech ${response.status}`);

    this.failures = 0;
    const data = (await response.json()) as { text?: string };
    this.measure(audioEnd);

    return stripPrompt(clean(data.text ?? ''), this.prompt);
  }

  /**
   * Audio in to text out: from the newest sample in the request to the text
   * landing on screen, so the step wait and the inference both count.
   */
  private measure(audioEnd: number): void {
    const ms = performance.now() - audioEnd;
    if (!Number.isFinite(ms) || ms < 0 || ms > 30_000) return;

    this.recent.push(ms);
    if (this.recent.length > LATENCY_SAMPLES) this.recent.shift();
    const average = this.recent.reduce((sum, value) => sum + value, 0) / this.recent.length;
    this.handlers.onLatency?.(this.speaker, average);
  }

  private accept(text: string): void {
    if (!text) return;

    const next = tokens(text);
    const same = commonPrefix(next, this.previous);
    // The newest word can still change; words held across two passes are stable.
    const keep = same > 1 ? same - 1 : this.stable.length;
    const stableCount = Math.max(0, Math.min(keep, next.length - 1));

    this.stable = next.slice(0, stableCount);
    this.tail = next.slice(stableCount);
    this.previous = next;
    this.text = text;

    this.handlers.onPartial(this.speaker, this.tail.join(' '), this.stable.join(' '));
  }

  /**
   * Reset the sentence, but keep audio that arrived while the last pass was in
   * flight: the next word usually started before the request came back.
   */
  private clearSegment(transcribedFrames = 0): void {
    const carry = transcribedFrames > 0 ? this.window.slice(transcribedFrames) : [];

    // Replay the carried audio through the gate. Frames that were only the
    // tail of a pause are dropped; otherwise whisper invents a "Thank you."
    // out of silence.
    this.vad.reset();
    for (const frame of carry) this.vad.push(frame);
    const keep = this.vad.speaking ? carry : [];
    const keepSec = sampleCount(keep) / SAMPLE_RATE;

    this.window = keep;
    this.windowStartSec = Math.max(0, this.audioSec - keepSec);
    this.text = '';
    this.stable = [];
    this.tail = [];
    this.previous = [];
    this.transcribedSec = this.audioSec;
    this.queued = false;

    this.handlers.onPartial(this.speaker, '', '');
  }

  private fail(error: unknown): void {
    if (this.done) return;
    this.failures += 1;
    if (this.failures < 3) return;

    this.handlers.onStatus(
      this.speaker,
      'error',
      'On-device transcription stopped responding. Check that whisper-server is installed and a model is in .data/models.',
    );
    this.clearSegment();
    void error;
  }

  close(): void {
    if (this.done) return;
    this.done = true;

    if (this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }

    // Stopping mid-sentence should not drop the words already recognised.
    const text = clean(this.text);
    if (text && !isJunk(text) && this.window.length > 0) {
      this.handlers.onFinal(this.speaker, text, Math.max(0, this.windowStartSec));
    }

    this.window = [];
    this.stable = [];
    this.tail = [];
    this.handlers.onPartial(this.speaker, '', '');
  }
}
