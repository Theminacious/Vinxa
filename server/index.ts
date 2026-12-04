import { existsSync } from 'node:fs';
import type { AppConfig, MeetingNotes, SttEngine, TranscriptLine } from '../shared/types';
import { deleteNotes, getNotes, listNotes, newNoteId, patchTask, saveNotes } from './db';
import {
  abandonFinalize,
  appendLines,
  claimFinalize,
  completeFinalize,
  createSession,
  discardSession,
  getSession,
  listUnfinished,
  patchLineText,
  sessionLines,
  validSessionId,
  type SessionLineInput,
} from './sessions';
import { buildNotes } from './summarize';
import { warmLocalStt, localSttInfo, transcribePcm } from './localStt';
import { isTaskStatus, tasksFromActions } from './tasks';
import { buildSpeakers, lineSpeakerId } from '../shared/speakers';
import {
  mergeSpeakers,
  reassignLine,
  renameSpeaker,
  undoMerge,
  type SpeakerResult,
} from './speakers';
import { grantAssemblyToken, grantSttToken, preferredSttProvider } from './stt';
import {
  closeGnaniRelay,
  gnaniRelayMessage,
  gnaniSettings,
  hinglishConfig,
  openGnaniRelay,
  type RelayData,
} from './gnani';
import type { ServerWebSocket } from 'bun';

const PORT = Number(process.env.VINXA_PORT ?? 8787);
const DIST = new URL('../dist/', import.meta.url).pathname;

function speakerResponse(result: SpeakerResult): Response {
  if (result.kind === 'missing') return json({ error: 'Notes not found' }, 404);
  if (result.kind === 'invalid') return json({ error: result.error }, 400);
  return json(result.notes);
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

async function serveStatic(pathname: string): Promise<Response> {
  const decoded = decodeURIComponent(pathname);

  if (decoded.includes('..')) return new Response('Bad request', { status: 400 });

  const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const file = Bun.file(DIST + relative);

  if (await file.exists()) {
    return new Response(file);
  }

  // Client-side routes (/n/:id) fall back to the app shell, but a missing asset
  // should stay a 404.
  if (/\.[a-z0-9]+$/i.test(relative)) {
    return new Response('Not found', { status: 404 });
  }

  const shell = Bun.file(`${DIST}index.html`);
  if (existsSync(`${DIST}index.html`)) {
    return new Response(shell, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  }

  return new Response('Vinxa is not built yet. Run `bun run build` or use `bun run dev`.', {
    status: 200,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
}

function asEngine(value: unknown): SttEngine {
  return value === 'deepgram' || value === 'assemblyai' || value === 'browser' || value === 'local' ? value : 'demo';
}

function asSources(value: unknown): { mic: boolean; tab: boolean } {
  const raw = (value ?? {}) as Record<string, unknown>;
  return { mic: raw.mic !== false, tab: raw.tab === true };
}

/** Notes are only ever built from a transcript that is already on disk. */
async function writeNotes(
  lines: TranscriptLine[],
  durationSec: number,
  sources: { mic: boolean; tab: boolean },
  engine: SttEngine,
): Promise<MeetingNotes> {
  const normalized = lines.map((line) => ({ ...line, speakerId: lineSpeakerId(line) }));
  const speakers = buildSpeakers(normalized);
  const draft = await buildNotes(normalized, speakers);

  return {
    id: newNoteId(),
    title: draft.title,
    createdAt: Date.now(),
    durationSec,
    sources,
    engine,
    summary: draft.summary,
    decisions: draft.decisions,
    tasks: tasksFromActions(draft.actions),
    speakers,
    merges: [],
    lines: normalized,
    summarySource: draft.summarySource,
  };
}

function sanitizeSessionLines(input: unknown): SessionLineInput[] {
  if (!Array.isArray(input)) return [];
  const out: SessionLineInput[] = [];
  const seen = new Set<string>();

  for (const raw of input.slice(0, 400)) {
    if (!raw || typeof raw !== 'object') continue;
    const line = raw as Record<string, unknown>;
    const text = typeof line.text === 'string' ? line.text.replace(/\s+/g, ' ').trim() : '';
    if (!text) continue;

    const id =
      typeof line.id === 'string' && /^[A-Za-z0-9_-]{6,64}$/.test(line.id) ? line.id : crypto.randomUUID();
    if (seen.has(id)) continue;
    seen.add(id);

    const start = Number(line.start);
    const ord = Number(line.ord);
    const sidRaw = Number(line.sid);
    const sid = Number.isInteger(sidRaw) && sidRaw >= 0 && sidRaw < 12 ? sidRaw : undefined;
    const speakerId =
      typeof line.speakerId === 'string' && /^(?:mic|tab|unknown)-\d{1,2}$/.test(line.speakerId)
        ? line.speakerId
        : undefined;

    out.push({
      id,
      speaker: line.speaker === 'guest' ? 'guest' : 'you',
      ...(sid === undefined ? {} : { sid }),
      ...(speakerId === undefined ? {} : { speakerId }),
      ...(line.textSource === 'gnani' ? { textSource: 'gnani' as const } : {}),
      text: text.slice(0, 2000),
      start: Number.isFinite(start) && start >= 0 ? Math.round(start * 10) / 10 : 0,
      ord: Number.isFinite(ord) && ord >= 0 ? Math.round(ord) : 0,
    });
  }

  return out;
}

function sanitizeLines(input: unknown): TranscriptLine[] {
  if (!Array.isArray(input)) return [];
  const lines: TranscriptLine[] = [];
  for (const raw of input.slice(0, 4000)) {
    if (!raw || typeof raw !== 'object') continue;
    const line = raw as Record<string, unknown>;
    const text = typeof line.text === 'string' ? line.text.replace(/\s+/g, ' ').trim() : '';
    if (!text) continue;
    const speaker = line.speaker === 'guest' ? 'guest' : 'you';
    const start = Number(line.start);
    const sidRaw = Number(line.sid);
    const sid = Number.isInteger(sidRaw) && sidRaw >= 0 && sidRaw < 12 ? sidRaw : undefined;
    const speakerId =
      typeof line.speakerId === 'string' && /^(?:mic|tab|unknown)-\d{1,2}$/.test(line.speakerId)
        ? line.speakerId
        : undefined;
    lines.push({
      id: typeof line.id === 'string' && line.id ? line.id : crypto.randomUUID(),
      speaker,
      ...(sid === undefined ? {} : { sid }),
      ...(speakerId === undefined ? {} : { speakerId }),
      ...(line.textSource === 'gnani' ? { textSource: 'gnani' as const } : {}),
      text: text.slice(0, 2000),
      start: Number.isFinite(start) && start >= 0 ? Math.round(start * 10) / 10 : 0,
    });
  }
  return lines;
}

const server = Bun.serve({
  port: PORT,
  hostname: '127.0.0.1',
  websocket: {
    open(ws: ServerWebSocket<RelayData>) {
      openGnaniRelay(ws);
    },
    message(ws: ServerWebSocket<RelayData>, message: string | Uint8Array) {
      gnaniRelayMessage(ws, message);
    },
    close(ws: ServerWebSocket<RelayData>) {
      closeGnaniRelay(ws);
    },
  },
  async fetch(request, server): Promise<Response | undefined> {
    const url = new URL(request.url);
    const { pathname } = url;

    // ---- Gnani Prisma v3.0 Hinglish relay: the key stays on this machine ----
    if (pathname === '/api/gnani/stream') {
      const settings = gnaniSettings();
      if (!settings.enabled) return json({ error: 'Hinglish enhancement is not configured' }, 503);

      const source = url.searchParams.get('source');
      if (source !== 'mic' && source !== 'tab') return json({ error: 'Unknown audio source' }, 400);
      if (!settings.sources.includes(source)) return json({ error: 'That source is not enhanced' }, 400);
      if (url.searchParams.get('rate') !== String(settings.sampleRate)) {
        return json({ error: 'Unsupported sample rate' }, 400);
      }

      // Only this app may open the relay, so another page cannot spend the key.
      const origin = request.headers.get('origin');
      if (origin) {
        let sameOrigin = false;
        try {
          sameOrigin = new URL(origin).host === request.headers.get('host');
        } catch {
          sameOrigin = false;
        }
        if (!sameOrigin) return json({ error: 'Forbidden' }, 403);
      }

      const data: RelayData = { source, upstream: null, closed: false, timer: null };
      return server.upgrade(request, { data }) ? undefined : json({ error: 'Upgrade failed' }, 400);
    }

    if (pathname === '/api/health') return json({ ok: true });

    if (pathname === '/api/config') {
      const local = localSttInfo().available;
      // A cloud key is only advertised once the provider has accepted it.
      const provider = await preferredSttProvider();
      const config: AppConfig = {
        stt: provider ?? (local ? 'local' : 'none'),
        local,
        llm: Boolean(process.env.OPENAI_API_KEY),
        hinglish: hinglishConfig(),
      };
      return json(config);
    }

    if (pathname === '/api/stt/local' && request.method === 'POST') {
      try {
        const prompt = new URL(request.url).searchParams.get('prompt') ?? '';
        const pcm = await request.arrayBuffer();
        return json({ text: await transcribePcm(pcm, prompt) });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Local speech is unavailable';
        console.warn('[vinxa]', message);
        return json({ error: message }, 502);
      }
    }

    if (pathname === '/api/stt/token' && request.method === 'POST') {
      try {
        const provider = new URL(request.url).searchParams.get('provider');
        return json(provider === 'assemblyai' ? await grantAssemblyToken() : await grantSttToken());
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Could not get a speech token';
        console.warn('[vinxa]', message);
        return json({ error: message }, 502);
      }
    }

    if (pathname === '/api/notes' && request.method === 'GET') {
      const query = new URL(request.url).searchParams.get('q') ?? '';
      return json({ notes: listNotes(query) });
    }

    if (pathname === '/api/notes' && request.method === 'POST') {
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return json({ error: 'Invalid JSON body' }, 400);
      }

      const lines = sanitizeLines(body.lines);
      if (lines.length === 0) return json({ error: 'A transcript is required' }, 400);

      const durationRaw = Number(body.durationSec);
      const durationSec = Number.isFinite(durationRaw) ? Math.max(0, Math.round(durationRaw)) : 0;

      const notes = await writeNotes(lines, durationSec, asSources(body.sources), asEngine(body.engine));
      saveNotes(notes);
      return json(notes, 201);
    }

    // ---- recording sessions: the crash-safe transcript of a call in progress ----

    if (pathname === '/api/sessions' && request.method === 'POST') {
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return json({ error: 'Invalid JSON body' }, 400);
      }

      const id = typeof body.id === 'string' ? body.id : '';
      if (!validSessionId(id)) return json({ error: 'A valid session id is required' }, 400);

      const session = createSession(id, Number(body.startedAt), {
        sources: asSources(body.sources),
        engine: asEngine(body.engine),
      });
      return json(session, 201);
    }

    if (pathname === '/api/sessions/unfinished' && request.method === 'GET') {
      return json({ sessions: listUnfinished() });
    }

    // One saved line's words, replaced by a second engine. Speaker untouched.
    const sessionLineMatch = pathname.match(/^\/api\/sessions\/([A-Za-z0-9_-]{8,64})\/lines\/([A-Za-z0-9_-]{1,64})$/);
    if (sessionLineMatch && request.method === 'PATCH') {
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return json({ error: 'Invalid JSON body' }, 400);
      }

      const text = typeof body.text === 'string' ? body.text.replace(/\s+/g, ' ').trim() : '';
      if (!text) return json({ error: 'A transcript is required' }, 400);
      if (body.textSource !== 'gnani') return json({ error: 'Unknown text source' }, 400);

      return patchLineText(sessionLineMatch[1], sessionLineMatch[2], text.slice(0, 2000), 'gnani')
        ? json({ updated: true, id: sessionLineMatch[2] })
        : json({ error: 'That line is not open for updates' }, 404);
    }

    const sessionMatch = pathname.match(/^\/api\/sessions\/([A-Za-z0-9_-]{8,64})(\/lines|\/finalize)?$/);
    if (sessionMatch) {
      const id = sessionMatch[1];
      const action = sessionMatch[2] ?? '';

      if (action === '/lines' && request.method === 'POST') {
        let body: Record<string, unknown>;
        try {
          body = (await request.json()) as Record<string, unknown>;
        } catch {
          return json({ error: 'Invalid JSON body' }, 400);
        }

        const lines = sanitizeSessionLines(body.lines);
        if (lines.length === 0) return json({ error: 'No transcript lines in this batch' }, 400);

        const result = appendLines(
          id,
          lines,
          {
            ...(Number.isFinite(Number(body.durationSec)) ? { durationSec: Number(body.durationSec) } : {}),
            ...(body.sources ? { sources: asSources(body.sources) } : {}),
            ...(body.engine ? { engine: asEngine(body.engine) } : {}),
          },
          Number(body.startedAt),
        );
        return result ? json(result) : json({ error: 'Invalid session id' }, 400);
      }

      if (action === '/finalize' && request.method === 'POST') {
        let body: Record<string, unknown> = {};
        try {
          const text = await request.text();
          body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
        } catch {
          return json({ error: 'Invalid JSON body' }, 400);
        }

        const durationRaw = Number(body.durationSec);
        const claim = claimFinalize(id, {
          ...(Number.isFinite(durationRaw) ? { durationSec: Math.max(0, Math.round(durationRaw)) } : {}),
          ...(body.sources ? { sources: asSources(body.sources) } : {}),
          ...(body.engine ? { engine: asEngine(body.engine) } : {}),
        });

        if (claim.kind === 'missing') return json({ error: 'Recording session not found' }, 404);
        if (claim.kind === 'busy') return json({ error: 'The notes for this recording are already being written' }, 409);
        if (claim.kind === 'empty') return json({ error: 'This recording has no saved transcript' }, 410);
        if (claim.kind === 'done') {
          const existing = getNotes(claim.noteId);
          return existing ? json(existing) : json({ error: 'Those notes were deleted' }, 410);
        }

        try {
          const notes = await writeNotes(claim.lines, claim.meta.durationSec, claim.meta.sources, claim.meta.engine);
          return json(completeFinalize(id, notes), 201);
        } catch (error) {
          abandonFinalize(id);
          const message = error instanceof Error ? error.message : 'Could not write the notes';
          console.warn('[vinxa]', message);
          return json({ error: message }, 502);
        }
      }

      if (action === '' && request.method === 'GET') {
        const session = getSession(id);
        if (!session) return json({ error: 'Recording session not found' }, 404);
        return json({ ...session, lines: sessionLines(id) });
      }

      if (action === '' && request.method === 'DELETE') {
        return discardSession(id) ? json({ deleted: true, id }) : json({ error: 'Recording session not found' }, 404);
      }
    }

    if (pathname.startsWith('/api/notes/')) {
      const rest = pathname.slice('/api/notes/'.length);

      // /api/notes/:id/tasks/:taskId — status, owner and due date of one task.
      const taskMatch = rest.match(/^([a-z0-9]{6,32})\/tasks\/([A-Za-z0-9-]{6,64})$/i);
      if (taskMatch && request.method === 'PATCH') {
        const [, noteId, taskId] = taskMatch;

        let body: Record<string, unknown>;
        try {
          body = (await request.json()) as Record<string, unknown>;
        } catch {
          return json({ error: 'Invalid JSON body' }, 400);
        }

        const patch: { status?: 'pending' | 'progress' | 'done'; owner?: string | null; due?: string | null } = {};

        if ('status' in body) {
          if (!isTaskStatus(body.status)) return json({ error: 'Unknown task status' }, 400);
          patch.status = body.status;
        }
        for (const field of ['owner', 'due'] as const) {
          if (!(field in body)) continue;
          const value = body[field];
          if (value !== null && typeof value !== 'string') return json({ error: `Invalid ${field}` }, 400);
          if (typeof value === 'string' && value.length > 60) return json({ error: `That ${field} is too long` }, 400);
          patch[field] = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() || null : null;
        }

        if (Object.keys(patch).length === 0) return json({ error: 'Nothing to update' }, 400);

        const updated = patchTask(noteId, taskId, patch);
        return updated ? json(updated) : json({ error: 'Task not found' }, 404);
      }

      // /api/notes/:id/speakers/:speakerId — rename a person once, everywhere.
      const speakerMatch = rest.match(/^([a-z0-9]{6,32})\/speakers\/((?:mic|tab|unknown)-\d{1,2})$/i);
      if (speakerMatch && request.method === 'PATCH') {
        let body: Record<string, unknown>;
        try {
          body = (await request.json()) as Record<string, unknown>;
        } catch {
          return json({ error: 'Invalid JSON body' }, 400);
        }
        return speakerResponse(renameSpeaker(speakerMatch[1], speakerMatch[2], body.name));
      }

      // /api/notes/:id/speakers/:speakerId/merge — fold a duplicate voice into one.
      const mergeMatch = rest.match(/^([a-z0-9]{6,32})\/speakers\/((?:mic|tab|unknown)-\d{1,2})\/merge$/i);
      if (mergeMatch && request.method === 'POST') {
        let body: Record<string, unknown>;
        try {
          body = (await request.json()) as Record<string, unknown>;
        } catch {
          return json({ error: 'Invalid JSON body' }, 400);
        }
        const into = typeof body.into === 'string' ? body.into : '';
        if (!/^(?:mic|tab|unknown)-\d{1,2}$/.test(into)) {
          return json({ error: 'Choose a speaker to merge into' }, 400);
        }
        return speakerResponse(mergeSpeakers(mergeMatch[1], mergeMatch[2], into));
      }

      // /api/notes/:id/merges/:mergeId/undo — restore a merge that was wrong.
      const undoMatch = rest.match(/^([a-z0-9]{6,32})\/merges\/([A-Za-z0-9-]{6,64})\/undo$/i);
      if (undoMatch && request.method === 'POST') {
        return speakerResponse(undoMerge(undoMatch[1], undoMatch[2]));
      }

      // /api/notes/:id/lines/:lineId — correct one segment's speaker.
      const lineMatch = rest.match(/^([a-z0-9]{6,32})\/lines\/([A-Za-z0-9_-]{1,64})$/i);
      if (lineMatch && request.method === 'PATCH') {
        let body: Record<string, unknown>;
        try {
          body = (await request.json()) as Record<string, unknown>;
        } catch {
          return json({ error: 'Invalid JSON body' }, 400);
        }
        const speakerId = typeof body.speakerId === 'string' ? body.speakerId : '';
        if (!/^(?:mic|tab|unknown)-\d{1,2}$/.test(speakerId)) {
          return json({ error: 'Choose a speaker' }, 400);
        }
        return speakerResponse(reassignLine(lineMatch[1], lineMatch[2], speakerId));
      }

      const id = rest;

      if (request.method === 'DELETE') {
        return deleteNotes(id)
          ? json({ deleted: true, id })
          : json({ error: 'Notes not found' }, 404);
      }

      if (request.method === 'GET') {
        const notes = getNotes(id);
        if (!notes) return json({ error: 'Notes not found' }, 404);
        return json(notes);
      }
    }

    if (pathname.startsWith('/api/')) return json({ error: 'Not found' }, 404);

    return serveStatic(pathname);
  },
});

warmLocalStt();

console.log(`[vinxa] api listening on http://127.0.0.1:${server.port}`);

void preferredSttProvider().then((provider) => {
  const local = localSttInfo();
  const model = local.model?.split('/').pop();
  const engine = provider ?? (local.available ? `local whisper (${model})` : 'browser speech');
  console.log(`[vinxa] speech engine: ${engine}`);
});
