import type { Speaker, SpeakerSource, TranscriptLine } from './types';

type LineSource = 'mic' | 'tab';

/**
 * Speaker ids are stable for the life of a meeting and namespaced by the audio
 * source, so a `tab-1` can never collide with `mic-1`. They survive reloads and
 * session recovery because every transcript line carries its own id.
 */
export function speakerIdFor(source: LineSource, sid?: number): string {
  const index = typeof sid === 'number' && Number.isInteger(sid) && sid >= 0 && sid < 50 ? sid : 0;
  return `${source}-${index}`;
}

export function sourceOf(line: TranscriptLine): LineSource {
  return line.speaker === 'guest' ? 'tab' : 'mic';
}

export function lineSpeakerId(line: TranscriptLine): string {
  if (typeof line.speakerId === 'string' && /^(?:mic|tab|unknown)-\d{1,2}$/.test(line.speakerId)) {
    return line.speakerId;
  }
  return speakerIdFor(sourceOf(line), line.sid);
}

function cleanName(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const name = value.replace(/\s+/g, ' ').trim().slice(0, 40);
  return name || fallback;
}

/** Stored speakers are user data: repair them instead of trusting the payload. */
export function sanitizeSpeakers(input: unknown): Speaker[] {
  if (!Array.isArray(input)) return [];
  const speakers: Speaker[] = [];
  const seen = new Set<string>();

  for (const raw of input.slice(0, 40)) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const id = typeof item.id === 'string' ? item.id : '';
    if (!/^(?:mic|tab|unknown)-\d{1,2}$/.test(id) || seen.has(id)) continue;
    seen.add(id);

    const source: SpeakerSource = id.startsWith('tab') ? 'tab' : id.startsWith('mic') ? 'mic' : 'unknown';
    const name = cleanName(item.name, source === 'tab' ? 'Guest' : 'You');
    speakers.push({
      id,
      name,
      source,
      diarized: item.diarized === true,
      isNamed: item.isNamed === true,
    });
  }

  return speakers;
}

/**
 * Derive the meeting's speaker list from its transcript, keeping any names a
 * user already gave. Numbering follows first appearance, so it is stable for a
 * given transcript: the mic is "You", a single un-diarized tab is "Guest", and
 * genuinely separated voices become "Speaker 1", "Speaker 2", …
 */
export function buildSpeakers(lines: TranscriptLine[], stored: unknown = []): Speaker[] {
  const saved = new Map(sanitizeSpeakers(stored).map((speaker) => [speaker.id, speaker]));
  const byId = new Map<string, Speaker>();
  let numbered = 1;

  for (const line of lines) {
    const id = lineSpeakerId(line);
    const diarized = typeof line.sid === 'number';
    const existing = byId.get(id);
    if (existing) {
      if (diarized) existing.diarized = true;
      continue;
    }

    const previous = saved.get(id);
    if (previous) {
      byId.set(id, { ...previous, diarized: previous.diarized || diarized });
      continue;
    }

    const source: SpeakerSource = id.startsWith('tab') ? 'tab' : id.startsWith('mic') ? 'mic' : 'unknown';
    let name: string;
    if (source === 'mic' && id === 'mic-0') name = 'You';
    else if (source === 'tab' && !diarized) name = 'Guest';
    else name = `Speaker ${numbered++}`;

    byId.set(id, { id, name, source, diarized, isNamed: false });
  }

  return [...byId.values()];
}

export function speakerName(line: TranscriptLine, speakers: Speaker[]): string {
  const id = lineSpeakerId(line);
  const found = speakers.find((speaker) => speaker.id === id);
  if (found) return found.name;
  return line.speaker === 'guest' ? 'Guest' : 'You';
}

/** True when an engine separated voices, rather than one label per source. */
export function hasDiarization(speakers: Speaker[]): boolean {
  return speakers.some((speaker) => speaker.diarized);
}
