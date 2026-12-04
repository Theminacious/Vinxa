import type { Speaker, TranscriptLine } from '../../shared/types';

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

export function speakerName(speaker: Speaker): string {
  return speaker === 'you' ? 'You' : 'Guest';
}

/**
 * Diarization is only shown once the mic actually heard two voices; a solo
 * laptop stays "You" instead of turning into "Speaker 1".
 */
export function diarizedMic(lines: TranscriptLine[]): boolean {
  const seen = new Set<number>();
  for (const line of lines) {
    if (line.speaker === 'you' && typeof line.sid === 'number') seen.add(line.sid);
    if (seen.size > 1) return true;
  }
  return false;
}

export function lineLabel(line: TranscriptLine, diarized: boolean): string {
  if (diarized && line.speaker === 'you' && typeof line.sid === 'number') return `Speaker ${line.sid + 1}`;
  return speakerName(line.speaker);
}

export function slugify(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return slug || 'vinxa-notes';
}
