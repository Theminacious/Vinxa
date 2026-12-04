import { existsSync } from 'node:fs';
import type { AppConfig, MeetingNotes, SttEngine, TranscriptLine } from '../shared/types';
import { deleteNotes, getNotes, listNotes, newNoteId, saveNotes } from './db';
import { buildNotes } from './summarize';
import { warmLocalStt, localSttInfo, transcribePcm } from './localStt';
import { grantAssemblyToken, grantSttToken, preferredSttProvider } from './stt';

const PORT = Number(process.env.VINXA_PORT ?? 8787);
const DIST = new URL('../dist/', import.meta.url).pathname;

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
    lines.push({
      id: typeof line.id === 'string' && line.id ? line.id : crypto.randomUUID(),
      speaker,
      ...(sid === undefined ? {} : { sid }),
      text: text.slice(0, 2000),
      start: Number.isFinite(start) && start >= 0 ? Math.round(start * 10) / 10 : 0,
    });
  }
  return lines;
}

const server = Bun.serve({
  port: PORT,
  hostname: '127.0.0.1',
  async fetch(request) {
    const { pathname } = new URL(request.url);

    if (pathname === '/api/health') return json({ ok: true });

    if (pathname === '/api/config') {
      const local = localSttInfo().available;
      // A cloud key is only advertised once the provider has accepted it.
      const provider = await preferredSttProvider();
      const config: AppConfig = {
        stt: provider ?? (local ? 'local' : 'none'),
        local,
        llm: Boolean(process.env.OPENAI_API_KEY),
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
      const sourcesRaw = (body.sources ?? {}) as Record<string, unknown>;
      const engine: SttEngine =
        body.engine === 'deepgram' ||
        body.engine === 'assemblyai' ||
        body.engine === 'browser' ||
        body.engine === 'local'
          ? body.engine
          : 'demo';

      const draft = await buildNotes(lines);
      const notes: MeetingNotes = {
        id: newNoteId(),
        title: draft.title,
        createdAt: Date.now(),
        durationSec,
        sources: { mic: sourcesRaw.mic !== false, tab: sourcesRaw.tab === true },
        engine,
        summary: draft.summary,
        decisions: draft.decisions,
        actions: draft.actions,
        lines,
        summarySource: draft.summarySource,
      };

      saveNotes(notes);
      return json(notes, 201);
    }

    if (pathname.startsWith('/api/notes/')) {
      const id = pathname.slice('/api/notes/'.length);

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
