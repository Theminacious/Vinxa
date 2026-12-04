import type { ServerWebSocket } from 'bun';
import type { HinglishConfig } from '../shared/types';

/**
 * Gnani Prisma v3.0 realtime relay.
 *
 * The browser cannot open Gnani's socket: its `WebSocket` constructor cannot
 * send headers and `x-api-key-id` must never reach the page. Gnani's own docs
 * say to run a small relay on the server, and this is that relay: the browser
 * sends only PCM, the relay adds the key and the documented headers, and only
 * Gnani's JSON text frames travel back.
 *
 * Streaming has no speaker labels (Batch is the only API with diarization), so
 * nothing here invents one. Text is paired with Deepgram's speaker ids by the
 * client, which owns the audio clock.
 */

const DEFAULT_URL = 'wss://api.vachana.ai/stt/v3/stream';
const CONNECT_TIMEOUT_MS = 10_000;

export type GnaniSettings = {
  enabled: boolean;
  key: string;
  model: string;
  format: 'codemix' | 'transliterate';
  languages: string;
  sampleRate: number;
  sources: ('mic' | 'tab')[];
  url: string;
  keyterms: string;
};

export type RelayData = {
  source: 'mic' | 'tab' | null;
  upstream: WebSocket | null;
  closed: boolean;
  timer: ReturnType<typeof setTimeout> | null;
};

export function gnaniSettings(): GnaniSettings {
  const key = process.env.GNANI_API_KEY?.trim() ?? '';
  const requested = (process.env.GNANI_SOURCES ?? 'mic,tab')
    .split(',')
    .map((item) => item.trim())
    .filter((item): item is 'mic' | 'tab' => item === 'mic' || item === 'tab');

  return {
    enabled: key.length > 0,
    key,
    model: process.env.GNANI_MODEL?.trim() || 'prisma-v3.0',
    format: process.env.GNANI_FORMAT?.trim() === 'transliterate' ? 'transliterate' : 'codemix',
    // Prisma v3.0 accepts one code, a list of up to four, or indic-auto.
    languages: process.env.GNANI_LANGUAGE_CODE?.trim() || 'hi-IN,en-IN',
    sampleRate: 16000,
    sources: requested.length > 0 ? requested : ['mic', 'tab'],
    url: process.env.GNANI_URL?.trim() || DEFAULT_URL,
    keyterms: process.env.GNANI_KEYTERMS?.trim() || '',
  };
}

export function hinglishConfig(): HinglishConfig {
  const settings = gnaniSettings();
  return {
    available: settings.enabled,
    model: settings.model,
    format: settings.format,
    languages: settings.languages,
    sources: settings.sources,
  };
}

function sendJson(ws: ServerWebSocket<RelayData>, payload: Record<string, unknown>): void {
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    /* the browser is gone */
  }
}

function clearConnectTimer(ws: ServerWebSocket<RelayData>): void {
  if (ws.data.timer !== null) {
    clearTimeout(ws.data.timer);
    ws.data.timer = null;
  }
}

export function openGnaniRelay(ws: ServerWebSocket<RelayData>): void {
  const settings = gnaniSettings();
  const source = ws.data.source;

  if (!settings.enabled || !source) {
    sendJson(ws, {
      type: 'relay_unavailable',
      reason: settings.enabled ? 'Unknown audio source' : 'GNANI_API_KEY is not set on the server',
    });
    ws.close(1000, 'unavailable');
    return;
  }

  const headers: Record<string, string> = {
    'x-api-key-id': settings.key,
    model: settings.model,
    language_code: settings.languages,
    format: settings.format,
    'x-sample-rate': String(settings.sampleRate),
  };
  if (settings.keyterms) headers.keyterms = settings.keyterms;

  let upstream: WebSocket;
  try {
    // Bun takes connection headers here; the DOM signature only knows protocols.
    upstream = new WebSocket(settings.url, { headers } as unknown as string[]);
  } catch (error) {
    sendJson(ws, {
      type: 'relay_unavailable',
      reason: error instanceof Error ? error.message : 'Could not open the Gnani connection',
    });
    ws.close(1011, 'connect failed');
    return;
  }

  ws.data.upstream = upstream;

  ws.data.timer = setTimeout(() => {
    if (ws.data.closed) return;
    sendJson(ws, { type: 'error', message: 'Gnani did not confirm the session in time' });
    try {
      upstream.close();
    } catch {
      /* already gone */
    }
    try {
      ws.close(1011, 'timeout');
    } catch {
      /* already gone */
    }
  }, CONNECT_TIMEOUT_MS);

  upstream.onmessage = (event: MessageEvent) => {
    if (ws.data.closed) return;
    const data = event.data;
    if (typeof data !== 'string') return; // Gnani sends JSON text frames only
    clearConnectTimer(ws);
    try {
      ws.send(data);
    } catch {
      /* the browser is gone */
    }
  };

  upstream.onerror = () => {
    if (ws.data.closed) return;
    sendJson(ws, { type: 'error', message: 'The Gnani connection failed' });
    try {
      ws.close(1011, 'upstream error');
    } catch {
      /* already gone */
    }
  };

  upstream.onclose = (event: CloseEvent) => {
    clearConnectTimer(ws);
    if (ws.data.closed) return;
    sendJson(ws, { type: 'relay_closed', code: event?.code ?? 1006 });
    try {
      ws.close(1000, 'upstream closed');
    } catch {
      /* already gone */
    }
  };
}

/**
 * The page may only send audio plus two control words. Anything else is ignored,
 * so a page cannot change settings or reach another part of the account.
 */
export function gnaniRelayMessage(ws: ServerWebSocket<RelayData>, message: string | Uint8Array): void {
  const upstream = ws.data.upstream;
  if (!upstream || upstream.readyState !== WebSocket.OPEN) return;

  if (typeof message === 'string') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      return;
    }
    const type = (parsed as { type?: unknown })?.type;
    if (type === 'commit') upstream.send(JSON.stringify({ type: 'commit' }));
    else if (type === 'close') upstream.close();
    return;
  }

  try {
    upstream.send(message);
  } catch {
    /* dropped: a buffered copy would grow without bound while Gnani is away */
  }
}

export function closeGnaniRelay(ws: ServerWebSocket<RelayData>): void {
  ws.data.closed = true;
  clearConnectTimer(ws);
  const upstream = ws.data.upstream;
  ws.data.upstream = null;
  if (!upstream) return;
  try {
    upstream.close();
  } catch {
    /* already gone */
  }
}
