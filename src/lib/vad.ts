/**
 * Energy-based voice activity detection for the on-device engine.
 *
 * whisper.cpp cannot stream: it transcribes a block of audio. So the gate
 * decides what is worth sending (speech, plus a little pre-roll so word starts
 * are not clipped) and when a sentence has ended (a short pause). Whisper is
 * also famous for hallucinating on silence, so nothing quiet ever reaches it.
 */

/** One worklet chunk: 2048 samples at 16 kHz, ~128 ms. */
export const FRAME_MS = 128;
export const SAMPLE_RATE = 16_000;
/** A pause this long ends the current sentence. */
export const SILENCE_MS = 400;
/** Audio kept from before the first speech frame. */
const PRE_ROLL_MS = 200;
/** Never gate below this, however quiet the room is measured to be. */
const MIN_THRESHOLD = 0.008;
/** Speech has to sit this far above the measured noise floor. */
const SNR = 2.6;
/** A loud room should not gate out every voice. */
const MAX_FLOOR = 0.05;

export function rmsOf(samples: Int16Array): number {
  let sum = 0;
  for (let index = 0; index < samples.length; index++) {
    const value = samples[index] / 32768;
    sum += value * value;
  }
  return samples.length === 0 ? 0 : Math.sqrt(sum / samples.length);
}

export type VadFrame = {
  speech: boolean;
  rms: number;
  /**
   * Frames from just before speech began. Set once, on the first speech frame
   * of a segment, so the caller can prepend them to the segment.
   */
  onset: Int16Array[] | null;
};

export class EnergyVad {
  private noiseFloor = 0.004;
  private ring: Int16Array[] = [];
  private readonly ringSize: number;
  private inSpeech = false;

  /** Milliseconds of consecutive quiet frames inside the current segment. */
  silentMs = 0;
  /** Milliseconds of speech heard in the current segment. */
  speechMs = 0;

  constructor(
    private readonly frameMs: number = FRAME_MS,
    preRollMs: number = PRE_ROLL_MS,
  ) {
    this.ringSize = Math.max(1, Math.ceil(preRollMs / frameMs));
  }

  push(chunk: Int16Array): VadFrame {
    const rms = rmsOf(chunk);
    const threshold = Math.max(MIN_THRESHOLD, this.noiseFloor * SNR);
    const speech = rms >= threshold;

    if (!this.inSpeech) {
      if (!speech) {
        // Remember the lead-in in case the next frame starts a word.
        this.ring.push(chunk);
        if (this.ring.length > this.ringSize) this.ring.shift();
        this.noiseFloor = Math.min(MAX_FLOOR, this.noiseFloor * 0.9 + Math.min(rms, threshold) * 0.1);
        this.silentMs = Math.min(10_000, this.silentMs + this.frameMs);
        return { speech, rms, onset: null };
      }

      const onset = this.ring.length > 0 ? this.ring.slice() : [];
      this.ring = [];
      this.inSpeech = true;
      this.silentMs = 0;
      this.speechMs = this.frameMs;
      return { speech, rms, onset };
    }

    if (speech) {
      this.silentMs = 0;
      this.speechMs += this.frameMs;
    } else {
      this.silentMs += this.frameMs;
      this.noiseFloor = Math.min(MAX_FLOOR, this.noiseFloor * 0.9 + Math.min(rms, threshold) * 0.1);
    }

    return { speech, rms, onset: null };
  }

  /** True once speech was heard and the speaker has paused long enough. */
  get settled(): boolean {
    return this.inSpeech && this.silentMs >= SILENCE_MS;
  }

  get speaking(): boolean {
    return this.inSpeech;
  }

  reset(): void {
    this.inSpeech = false;
    this.silentMs = 0;
    this.speechMs = 0;
    this.ring = [];
  }
}
