import type { Channel, TranscriptLine } from './types';

/**
 * Gnani's realtime protocol returns no audio offsets: a transcript carries the
 * utterance text, `audio_duration_ms`, an arrival timestamp and `latency`, but
 * never a start or end time (docs.gnani.ai/api/STT/stt-websocket). Deepgram, by
 * contrast, times every word. So the two providers are lined up on the audio
 * clock the browser already keeps: the number of PCM seconds handed to Gnani at
 * the moment its message arrived, minus what the server said it spent working.
 *
 * The estimate is deliberately conservative. Anything that does not line up with
 * exactly one finished Deepgram line is dropped, and the Deepgram text — with
 * its speaker id and timestamp — is kept.
 */

export type GnaniUtterance = {
  /** `segment_id` (or `utterance_id`) from Gnani, used for deduplication. */
  segmentId: string;
  text: string;
  durationSec: number;
  /** Estimated position in the recording where the utterance ended. */
  endSec: number;
};

export type Window = { start: number; end: number };

/** Network jitter plus the audio frame that was in flight when it arrived. */
const LEAD_SEC = 0.4;
const TAIL_SEC = 0.5;
/** A final Deepgram line with no successor is treated as at most this long. */
const OPEN_LINE_SEC = 8;
/** Less overlap than this is a coincidence, not an alignment. */
const MIN_OVERLAP_SEC = 0.15;
/** One Deepgram line never covers more than a few seconds of speech. */
const MAX_LEAD_SEC = 3;

export function utteranceWindow(utterance: GnaniUtterance): Window {
  const end = Math.max(0, utterance.endSec + TAIL_SEC);
  const duration = Number.isFinite(utterance.durationSec) ? Math.max(0.4, utterance.durationSec) : 0.4;
  return { start: Math.max(0, end - duration - LEAD_SEC), end };
}

function overlap(a: Window, b: Window): number {
  return Math.min(a.end, b.end) - Math.max(a.start, b.start);
}

/**
 * The one Deepgram line this Gnani utterance may safely rewrite, or null.
 *
 * Rules: only the newest line of that source can be rewritten; it must still
 * carry a speaker id; and no other line may overlap the estimated window. A
 * late or out-of-order utterance can therefore never move text onto a different
 * speaker, and a segment that covers a turn change keeps Deepgram's words.
 */
export function pickReconcileTarget(
  lines: TranscriptLine[],
  source: Channel,
  utterance: GnaniUtterance,
): TranscriptLine | null {
  if (!utterance.text.trim()) return null;

  const window = utteranceWindow(utterance);
  const sourceLines = lines.filter((line) => line.speaker === source);
  if (sourceLines.length === 0) return null;

  const last = sourceLines[sourceLines.length - 1];
  if (last.textSource === 'gnani') return null;
  if (!last.speakerId) return null;
  // The utterance starts well before this line: it spans older speech too.
  if (window.start - last.start > MAX_LEAD_SEC) return null;
  // The line starts after the utterance already ended.
  if (last.start > window.end) return null;

  const lastSpan: Window = { start: last.start, end: last.start + OPEN_LINE_SEC };
  if (overlap(lastSpan, window) < MIN_OVERLAP_SEC) return null;

  for (let index = 0; index < sourceLines.length - 1; index++) {
    const line = sourceLines[index];
    const span: Window = { start: line.start, end: sourceLines[index + 1].start };
    if (overlap(span, window) >= MIN_OVERLAP_SEC) return null;
  }

  return last;
}

/** Gnani text is already formatted; only whitespace and length are enforced. */
export function cleanGnaniText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 2000);
}
