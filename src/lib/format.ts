import type { Speaker, TranscriptLine } from '../../shared/types';
import { speakerName as speakerNameFor } from '../../shared/speakers';

export function mmss(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(total / 60);
  return `${String(minutes).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

export function durationLabel(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return minutes > 0 ? `${minutes}m ${String(rest).padStart(2, '0')}s` : `${rest}s`;
}

export function dateLabel(timestamp: number): string {
  return new Date(timestamp).toLocaleString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function speakerName(speaker: 'you' | 'guest'): string {
  return speaker === 'you' ? 'You' : 'Guest';
}

/** The name a line is shown under, after renames and merges. */
export function lineLabel(line: TranscriptLine, speakers: Speaker[]): string {
  return speakerNameFor(line, speakers);
}

export function slugify(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return slug || 'vinxa-notes';
}
