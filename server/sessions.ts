import { speakerIdFor } from '../shared/speakers';
import type { MeetingNotes, MeetingSources, RecordingSession, SttEngine, TranscriptLine } from '../shared/types';
import { db, saveNotes } from './db';

/**
 * Recording sessions are the crash-safe half of a meeting: every finalized
 * transcript line is written here while the call is still running, so a
 * refresh, a crash or a failed final POST loses at most the last second of
 * text. Raw audio never comes near this table.
 *
 * Ordering travels with each line (`ord`), so batches that arrive late or out of
 * order still read back in the order they were spoken. `line_id` is the primary
 * key, so a retried append is ignored instead of duplicating the line.
 */
db.exec(`
  CREATE TABLE IF NOT EXISTS recording_sessions (
    id TEXT PRIMARY KEY,
    started_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'live',
    locked_at INTEGER,
    note_id TEXT,
    duration_sec INTEGER NOT NULL DEFAULT 0,
    sources TEXT NOT NULL DEFAULT '{"mic":false,"tab":false}',
    engine TEXT NOT NULL DEFAULT 'browser'
  );
  CREATE INDEX IF NOT EXISTS recording_sessions_status ON recording_sessions (status, started_at DESC);

  CREATE TABLE IF NOT EXISTS session_lines (
    session_id TEXT NOT NULL,
    line_id TEXT NOT NULL,
    ord INTEGER NOT NULL,
    speaker TEXT NOT NULL,
    sid INTEGER,
    speaker_id TEXT,
    text TEXT NOT NULL,
    start_sec REAL NOT NULL,
    text_source TEXT,
    PRIMARY KEY (session_id, line_id)
  );
`);

// Sessions recorded before speaker identity existed: add the column in place so
// their saved lines still finalize (the id is then derived from source + sid).
const lineColumns = db.prepare('PRAGMA table_info(session_lines)').all() as { name: string }[];
if (!lineColumns.some((column) => column.name === 'speaker_id')) {
  db.run('ALTER TABLE session_lines ADD COLUMN speaker_id TEXT');
}
// Lines re-transcribed by Gnani record which engine supplied the words.
if (!lineColumns.some((column) => column.name === 'text_source')) {
  db.run('ALTER TABLE session_lines ADD COLUMN text_source TEXT');
}

const SESSION_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** A finalize that died mid-flight (server restart) is retried after this. */
const FINALIZE_LOCK_MS = 120_000;

type SessionRow = {
  id: string;
  started_at: number;
  updated_at: number;
  status: string;
  locked_at: number | null;
  note_id: string | null;
  duration_sec: number;
  sources: string;
  engine: string;
};

export type SessionLineInput = {
  id: string;
  speaker: 'you' | 'guest';
  sid?: number;
  /** Stable meeting-wide speaker identity, so it survives a crash too. */
  speakerId?: string;
  /** `gnani` when a Hinglish re-transcription replaced Deepgram's words. */
  textSource?: 'gnani';
  text: string;
  start: number;
  ord: number;
};

export type SessionMeta = {
  durationSec?: number;
  sources?: MeetingSources;
  engine?: SttEngine;
};

export type FinalizeClaim =
  | { kind: 'missing' }
  | { kind: 'busy' }
  | { kind: 'empty' }
  | { kind: 'done'; noteId: string }
  | { kind: 'ready'; lines: TranscriptLine[]; meta: Required<SessionMeta> };

const insertSession = db.prepare(`
  INSERT INTO recording_sessions (id, started_at, updated_at, status, duration_sec, sources, engine)
  VALUES (?, ?, ?, 'live', 0, ?, ?)
  ON CONFLICT(id) DO NOTHING
`);
const selectSession = db.prepare('SELECT * FROM recording_sessions WHERE id = ?');
const insertLine = db.prepare(`
  INSERT OR IGNORE INTO session_lines (session_id, line_id, ord, speaker, sid, speaker_id, text, start_sec, text_source)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const countLines = db.prepare('SELECT COUNT(*) AS total FROM session_lines WHERE session_id = ?');
const selectLines = db.prepare(
  'SELECT line_id, speaker, sid, speaker_id, text, start_sec, text_source FROM session_lines WHERE session_id = ? ORDER BY ord ASC, start_sec ASC, line_id ASC',
);
const updateLineText = db.prepare(
  'UPDATE session_lines SET text = ?, text_source = ? WHERE session_id = ? AND line_id = ?',
);
const touchSession = db.prepare(`
  UPDATE recording_sessions
  SET updated_at = ?,
      duration_sec = COALESCE(?, duration_sec),
      sources = COALESCE(?, sources),
      engine = COALESCE(?, engine)
  WHERE id = ?
`);
const markFinalizing = db.prepare("UPDATE recording_sessions SET status = 'finalizing', locked_at = ? WHERE id = ?");
const releaseFinalize = db.prepare("UPDATE recording_sessions SET status = 'live', locked_at = NULL WHERE id = ?");
const markFinalized = db.prepare(`
  UPDATE recording_sessions
  SET status = 'finalized', locked_at = NULL, note_id = ?, updated_at = ?,
      duration_sec = ?, sources = ?, engine = ?
  WHERE id = ?
`);
const deleteLines = db.prepare('DELETE FROM session_lines WHERE session_id = ?');
const deleteSession = db.prepare('DELETE FROM recording_sessions WHERE id = ?');
const selectUnfinished = db.prepare(`
  SELECT s.*, COUNT(l.line_id) AS line_count
  FROM recording_sessions s
  JOIN session_lines l ON l.session_id = s.id
  WHERE s.status != 'finalized' AND s.note_id IS NULL
  GROUP BY s.id
  ORDER BY s.started_at DESC
  LIMIT 20
`);
const selectPreview = db.prepare(
  'SELECT text FROM session_lines WHERE session_id = ? ORDER BY ord ASC, start_sec ASC, line_id ASC LIMIT 1',
);

function tx<T>(run: () => T): T {
  return db.transaction(run)();
}

export function validSessionId(id: string): boolean {
  return SESSION_ID_RE.test(id);
}

export function createSession(id: string, startedAt: number, meta: SessionMeta = {}): { id: string; startedAt: number } | null {
  if (!validSessionId(id)) return null;
  const at = Number.isFinite(startedAt) && startedAt > 0 ? Math.round(startedAt) : Date.now();
  insertSession.run(id, at, Date.now(), JSON.stringify(meta.sources ?? { mic: false, tab: false }), meta.engine ?? 'browser');
  return { id, startedAt: at };
}

/**
 * Append finalized lines. Missing sessions are created here too, so a client
 * whose create call failed still gets its transcript persisted. A finalized
 * session ignores late arrivals: its lines already live inside the notes.
 */
export function appendLines(
  id: string,
  lines: SessionLineInput[],
  meta: SessionMeta = {},
  startedAt?: number,
): { saved: number; total: number; finalized: boolean } | null {
  if (!validSessionId(id)) return null;

  return tx(() => {
    const now = Date.now();
    const row = selectSession.get(id) as SessionRow | null;

    if (!row) {
      const at = Number.isFinite(startedAt) && (startedAt as number) > 0 ? Math.round(startedAt as number) : now;
      insertSession.run(
        id,
        at,
        now,
        JSON.stringify(meta.sources ?? { mic: false, tab: false }),
        meta.engine ?? 'browser',
      );
    } else if (row.note_id || row.status === 'finalized') {
      const total = (countLines.get(id) as { total: number }).total;
      return { saved: 0, total, finalized: true };
    }

    let saved = 0;
    for (const line of lines) {
      const result = insertLine.run(
        id,
        line.id,
        line.ord,
        line.speaker,
        line.sid === undefined ? null : line.sid,
        // Derive the identity here as well, so a recovered session exposes the
        // same speaker ids the live transcript had.
        line.speakerId ?? speakerIdFor(line.speaker === 'guest' ? 'tab' : 'mic', line.sid),
        line.text,
        line.start,
        line.textSource ?? null,
      );
      saved += result.changes;
    }

    touchSession.run(
      now,
      meta.durationSec === undefined ? null : Math.max(0, Math.round(meta.durationSec)),
      meta.sources === undefined ? null : JSON.stringify(meta.sources),
      meta.engine ?? null,
      id,
    );

    const total = (countLines.get(id) as { total: number }).total;
    return { saved, total, finalized: false };
  });
}

function linesOf(id: string): TranscriptLine[] {
  const rows = selectLines.all(id) as {
    line_id: string;
    speaker: string;
    sid: number | null;
    speaker_id: string | null;
    text: string;
    start_sec: number;
    text_source: string | null;
  }[];
  return rows.map((row) => ({
    id: row.line_id,
    speaker: row.speaker === 'guest' ? 'guest' : 'you',
    ...(typeof row.sid === 'number' ? { sid: row.sid } : {}),
    ...(row.speaker_id ? { speakerId: row.speaker_id } : {}),
    text: row.text,
    start: Math.max(0, Math.round(Number(row.start_sec) * 10) / 10),
    ...(row.text_source === 'gnani' ? { textSource: 'gnani' as const } : {}),
  }));
}

/**
 * Replace one saved line's words after a second engine improved them. The
 * speaker, source, timestamp and identity are untouched, and a finalized
 * session is never rewritten: those lines already live inside the notes.
 */
export function patchLineText(id: string, lineId: string, text: string, textSource: 'gnani'): boolean {
  if (!validSessionId(id)) return false;
  const row = selectSession.get(id) as SessionRow | null;
  if (!row || row.note_id || row.status !== 'live') return false;
  return updateLineText.run(text, textSource, id, lineId).changes > 0;
}

export function getSession(id: string): RecordingSession | null {
  if (!validSessionId(id)) return null;
  const row = selectSession.get(id) as SessionRow | null;
  if (!row) return null;
  const preview = selectPreview.get(id) as { text: string } | null;
  return {
    id: row.id,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
    lineCount: (countLines.get(id) as { total: number }).total,
    preview: preview?.text ?? '',
    durationSec: row.duration_sec,
    sources: parseSources(row.sources),
    engine: parseEngine(row.engine),
    noteId: row.note_id,
  };
}

export function sessionLines(id: string): TranscriptLine[] {
  if (!validSessionId(id)) return [];
  return linesOf(id);
}

/** Unfinished recordings that still hold text, newest first. */
export function listUnfinished(): RecordingSession[] {
  const rows = selectUnfinished.all() as (SessionRow & { line_count: number })[];
  return rows.map((row) => ({
    id: row.id,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
    lineCount: Number(row.line_count) || 0,
    preview: (selectPreview.get(row.id) as { text: string } | null)?.text ?? '',
    durationSec: row.duration_sec,
    sources: parseSources(row.sources),
    engine: parseEngine(row.engine),
    noteId: null,
  }));
}

function parseSources(value: string): MeetingSources {
  try {
    const parsed = JSON.parse(value) as Partial<MeetingSources>;
    return { mic: parsed.mic === true, tab: parsed.tab === true };
  } catch {
    return { mic: true, tab: false };
  }
}

function parseEngine(value: string): SttEngine {
  return value === 'deepgram' || value === 'assemblyai' || value === 'local' || value === 'demo' ? value : 'browser';
}

/**
 * Reserve the right to write the notes. One finalize wins; a concurrent retry
 * gets `busy` and a finished session hands back the note it already made, so a
 * double click or a repeated request can never create two notes.
 */
export function claimFinalize(id: string, meta: SessionMeta = {}): FinalizeClaim {
  if (!validSessionId(id)) return { kind: 'missing' };

  return tx(() => {
    const row = selectSession.get(id) as SessionRow | null;
    if (!row) return { kind: 'missing' } as FinalizeClaim;
    if (row.note_id) return { kind: 'done', noteId: row.note_id } as FinalizeClaim;
    if (row.status === 'finalized') return { kind: 'empty' } as FinalizeClaim;
    if (row.status === 'finalizing' && row.locked_at && Date.now() - row.locked_at < FINALIZE_LOCK_MS) {
      return { kind: 'busy' } as FinalizeClaim;
    }

    markFinalizing.run(Date.now(), id);
    const lines = linesOf(id);
    if (lines.length === 0) {
      releaseFinalize.run(id);
      return { kind: 'empty' } as FinalizeClaim;
    }

    return {
      kind: 'ready',
      lines,
      meta: {
        durationSec: meta.durationSec ?? row.duration_sec,
        sources: meta.sources ?? parseSources(row.sources),
        engine: meta.engine ?? parseEngine(row.engine),
      },
    } as FinalizeClaim;
  });
}

/** The note and the session flag land together, so neither can exist alone. */
export function completeFinalize(id: string, notes: MeetingNotes): MeetingNotes {
  tx(() => {
    saveNotes(notes);
    markFinalized.run(
      notes.id,
      Date.now(),
      notes.durationSec,
      JSON.stringify(notes.sources),
      notes.engine,
      id,
    );
    deleteLines.run(id);
  });
  return notes;
}

/** The summary call failed: put the session back so it can be retried. */
export function abandonFinalize(id: string): void {
  if (!validSessionId(id)) return;
  releaseFinalize.run(id);
}

export function discardSession(id: string): boolean {
  if (!validSessionId(id)) return false;
  return tx(() => {
    deleteLines.run(id);
    const result = deleteSession.run(id);
    return result.changes > 0;
  });
}
