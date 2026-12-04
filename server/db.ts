import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import type { ActionTask, MeetingNotes, NoteSummary, SpeakerMerge, SttEngine, TaskStatus } from '../shared/types';
import { buildSpeakers, lineSpeakerId } from '../shared/speakers';
import { normalizeTasks } from './tasks';

const dataDir = new URL('../.data/', import.meta.url).pathname;
mkdirSync(dataDir, { recursive: true });

export const db = new Database(`${dataDir}vinxa.db`, { create: true });

db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS notes (
    id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    title TEXT NOT NULL,
    duration_sec INTEGER NOT NULL,
    payload TEXT NOT NULL
  );
`);

const insertNotes = db.prepare(
  'INSERT OR REPLACE INTO notes (id, created_at, title, duration_sec, payload) VALUES (?, ?, ?, ?, ?)',
);
const selectNotes = db.prepare('SELECT payload FROM notes WHERE id = ?');
const selectList = db.prepare('SELECT payload FROM notes ORDER BY created_at DESC LIMIT 500');
const deleteNote = db.prepare('DELETE FROM notes WHERE id = ?');
const existsId = db.prepare('SELECT 1 AS found FROM notes WHERE id = ?');

const ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';

const ID_RE = /^[a-z0-9]{6,32}$/;

export function newNoteId(): string {
  for (let attempt = 0; attempt < 6; attempt++) {
    const bytes = crypto.getRandomValues(new Uint8Array(10));
    const id = Array.from(bytes, (byte) => ALPHABET[byte % ALPHABET.length]).join('');
    if (!existsId.get(id)) return id;
  }
  return crypto.randomUUID().replace(/-/g, '').slice(0, 12);
}

export function saveNotes(notes: MeetingNotes): void {
  insertNotes.run(
    notes.id,
    notes.createdAt,
    notes.title,
    notes.durationSec,
    JSON.stringify(notes),
  );
}

/**
 * Rows written by older versions hold `actions: string[]` instead of tasks, so
 * every read repairs the payload on the way out rather than migrating the file.
 */
function hydrate(payload: string): MeetingNotes | null {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(payload) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!raw || typeof raw.id !== 'string') return null;

  const tasks = normalizeTasks(raw.tasks, raw.actions);
  delete raw.actions;

  // Notes written before speaker identity existed get ids derived from their
  // source and diarization index, without rewriting the stored payload.
  const lines = Array.isArray(raw.lines) ? (raw.lines as MeetingNotes['lines']) : [];
  for (const line of lines) {
    if (!line || typeof line !== 'object') continue;
    if (!line.speakerId) line.speakerId = lineSpeakerId(line);
  }

  const speakers = buildSpeakers(lines, raw.speakers);
  const merges = Array.isArray(raw.merges)
    ? (raw.merges as SpeakerMerge[]).filter((merge) => merge && typeof merge.id === 'string' && merge.from)
    : [];

  return { ...(raw as unknown as MeetingNotes), tasks, speakers, merges, lines };
}

export function getNotes(id: string): MeetingNotes | null {
  if (!ID_RE.test(id)) return null;
  const row = selectNotes.get(id) as { payload: string } | null;
  if (!row) return null;
  return hydrate(row.payload);
}

export type TaskPatch = { status?: TaskStatus; owner?: string | null; due?: string | null };

/** One field at a time, so a status click never rewrites anybody else's edit. */
export function patchTask(id: string, taskId: string, patch: TaskPatch): MeetingNotes | null {
  const notes = getNotes(id);
  if (!notes) return null;

  const index = notes.tasks.findIndex((task) => task.id === taskId);
  if (index === -1) return null;

  const next: ActionTask = {
    ...notes.tasks[index],
    ...(patch.status ? { status: patch.status } : {}),
    ...('owner' in patch ? { owner: patch.owner?.trim() || null } : {}),
    ...('due' in patch ? { due: patch.due?.trim() || null } : {}),
  };

  const tasks = notes.tasks.slice();
  tasks[index] = next;

  const updated: MeetingNotes = { ...notes, tasks };
  saveNotes(updated);
  return updated;
}

/** Hard delete: the row leaves SQLite, there is no soft-delete flag to undo. */
export function deleteNotes(id: string): boolean {
  if (!ID_RE.test(id)) return false;
  const result = deleteNote.run(id);
  return result.changes > 0;
}

function countMatches(haystack: string, needle: string): number {
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

function snippetAround(haystack: string, needle: string, window = 90): string | null {
  const index = haystack.toLowerCase().indexOf(needle);
  if (index === -1) return null;
  const start = Math.max(0, index - window);
  const end = Math.min(haystack.length, index + needle.length + window);
  const body = haystack.slice(start, end).replace(/\s+/g, ' ').trim();
  return `${start > 0 ? '…' : ''}${body}${end < haystack.length ? '…' : ''}`;
}

/**
 * The archive list, optionally filtered. Search runs over the title, summary,
 * decisions, actions and every transcript line, so a phrase from any part of a
 * past meeting finds it.
 */
export function listNotes(query = ''): NoteSummary[] {
  const needle = query.trim().toLowerCase().slice(0, 80);
  const rows = selectList.all() as { payload: string }[];
  const out: NoteSummary[] = [];

  for (const row of rows) {
    const notes = hydrate(row.payload);
    if (!notes) continue;

    const lines = Array.isArray(notes.lines) ? notes.lines : [];
    const tasks = notes.tasks;
    const speakers = notes.speakers;
    let snippet: string | null = null;
    let matches = 0;

    if (needle) {
      const fields = [
        notes.title,
        ...(notes.summary ?? []),
        ...(notes.decisions ?? []),
        ...tasks.map((task) => task.text),
        ...speakers.map((speaker) => speaker.name),
        ...lines.map((line) => line.text),
      ];
      for (const field of fields) {
        if (typeof field !== 'string' || !field) continue;
        const hits = countMatches(field.toLowerCase(), needle);
        if (hits === 0) continue;
        matches += hits;
        snippet ??= snippetAround(field, needle);
      }
      if (matches === 0) continue;
    }

    const preview = ((notes.summary?.[0] ?? lines[0]?.text ?? '') as string)
      .replace(/\s+/g, ' ')
      .slice(0, 190);

    out.push({
      id: notes.id,
      title: notes.title || 'Meeting notes',
      createdAt: Number(notes.createdAt) || 0,
      durationSec: Number(notes.durationSec) || 0,
      engine: (notes.engine ?? 'demo') as SttEngine,
      sources: notes.sources ?? { mic: true, tab: false },
      lineCount: lines.length,
      decisionCount: notes.decisions?.length ?? 0,
      actionCount: tasks.length,
      speakerCount: speakers.length,
      doneCount: tasks.filter((task) => task.status === 'done').length,
      preview,
      snippet,
      matches,
    });
  }

  return out;
}
