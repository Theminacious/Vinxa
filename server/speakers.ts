import type { MeetingNotes, SpeakerMerge } from '../shared/types';
import { lineSpeakerId } from '../shared/speakers';
import { getNotes, saveNotes } from './db';

export type SpeakerResult =
  | { kind: 'ok'; notes: MeetingNotes }
  | { kind: 'missing' }
  | { kind: 'invalid'; error: string };

const MAX_NAME = 40;
const MAX_MERGES = 12;

function cleanName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);
  return name.length > 0 ? name : null;
}

/** Rename one speaker; every line follows because lines point at the id. */
export function renameSpeaker(noteId: string, speakerId: string, rawName: unknown): SpeakerResult {
  const notes = getNotes(noteId);
  if (!notes) return { kind: 'missing' };

  const speaker = notes.speakers.find((item) => item.id === speakerId);
  if (!speaker) return { kind: 'invalid', error: 'Speaker not found' };

  const name = cleanName(rawName);
  if (!name) return { kind: 'invalid', error: 'A name is required' };

  // Action owners that were filled from this speaker's label follow the rename.
  // Only an exact match is rewritten, so a hand-typed owner is never touched.
  const tasks = notes.tasks.map((task) => (task.owner === speaker.name ? { ...task, owner: name } : task));

  const updated: MeetingNotes = {
    ...notes,
    tasks,
    speakers: notes.speakers.map((item) => (item.id === speakerId ? { ...item, name, isNamed: true } : item)),
  };
  saveNotes(updated);
  return { kind: 'ok', notes: updated };
}
/**
 * Merge one speaker into another. The transcript is rewritten in one place, so
 * every segment follows without touching each line by hand, and the old speaker
 * is remembered in `merges` so the merge can be undone.
 */
export function mergeSpeakers(noteId: string, fromId: string, intoId: string): SpeakerResult {
  const notes = getNotes(noteId);
  if (!notes) return { kind: 'missing' };
  if (fromId === intoId) return { kind: 'invalid', error: 'A speaker cannot be merged into itself' };

  const from = notes.speakers.find((item) => item.id === fromId);
  const into = notes.speakers.find((item) => item.id === intoId);
  if (!from || !into) return { kind: 'invalid', error: 'Speaker not found' };

  const lineIds = notes.lines.filter((line) => lineSpeakerId(line) === fromId).map((line) => line.id);
  const moved = new Set(lineIds);
  const merge: SpeakerMerge = {
    id: crypto.randomUUID(),
    from,
    intoId,
    lineIds,
    at: Date.now(),
  };

  const updated: MeetingNotes = {
    ...notes,
    lines: notes.lines.map((line) => (moved.has(line.id) ? { ...line, speakerId: intoId } : line)),
    speakers: notes.speakers.filter((item) => item.id !== fromId),
    merges: [...(notes.merges ?? []), merge].slice(-MAX_MERGES),
  };
  saveNotes(updated);
  return { kind: 'ok', notes: updated };
}

/** Undo a merge: restore the speaker and the lines it held at merge time. */
export function undoMerge(noteId: string, mergeId: string): SpeakerResult {
  const notes = getNotes(noteId);
  if (!notes) return { kind: 'missing' };

  const merge = (notes.merges ?? []).find((item) => item.id === mergeId);
  if (!merge) return { kind: 'invalid', error: 'That merge is no longer available' };

  const restore = new Set(merge.lineIds);
  const updated: MeetingNotes = {
    ...notes,
    lines: notes.lines.map((line) =>
      restore.has(line.id) && lineSpeakerId(line) === merge.intoId ? { ...line, speakerId: merge.from.id } : line,
    ),
    speakers: notes.speakers.some((item) => item.id === merge.from.id)
      ? notes.speakers
      : [...notes.speakers, merge.from],
    merges: (notes.merges ?? []).filter((item) => item.id !== mergeId),
  };
  saveNotes(updated);
  return { kind: 'ok', notes: updated };
}

/**
 * Move a single segment to another speaker. A speaker left with no lines stops
 * being listed, so the manager always reflects the transcript.
 */
export function reassignLine(noteId: string, lineId: string, speakerId: string): SpeakerResult {
  const notes = getNotes(noteId);
  if (!notes) return { kind: 'missing' };
  if (!notes.speakers.some((item) => item.id === speakerId)) {
    return { kind: 'invalid', error: 'Speaker not found' };
  }
  if (!notes.lines.some((line) => line.id === lineId)) {
    return { kind: 'invalid', error: 'Transcript line not found' };
  }

  const lines = notes.lines.map((line) => (line.id === lineId ? { ...line, speakerId } : line));
  const used = new Set(lines.map((line) => lineSpeakerId(line)));
  const updated: MeetingNotes = { ...notes, lines, speakers: notes.speakers.filter((item) => used.has(item.id)) };
  saveNotes(updated);
  return { kind: 'ok', notes: updated };
}
