/**
 * Cloud speech keys never leave the server: the browser only ever sees a
 * short-lived token. A key is preferred only after the provider has actually
 * accepted it, so a revoked key cannot stall a recording — the app quietly
 * uses the on-device model instead.
 */

export type CloudStt = 'deepgram' | 'assemblyai';

const PROBE_TTL_MS = 60_000;
const PROBE_TIMEOUT_MS = 4_000;

let cached: { at: number; provider: CloudStt | null } | null = null;
let inflight: Promise<CloudStt | null> | null = null;

function deepgramKey(): string | null {
  const key = process.env.DEEPGRAM_API_KEY?.trim();
  return key ? key : null;
}

function assemblyKey(): string | null {
  const key = process.env.ASSEMBLYAI_API_KEY?.trim();
  return key ? key : null;
}

async function deepgramAccepts(key: string): Promise<boolean> {
  try {
    const response = await fetch('https://api.deepgram.com/v1/auth/grant', {
      method: 'POST',
      headers: { Authorization: `Token ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttl_seconds: 30 }),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    return response.ok;
  } catch {
    return false;
  }
}

async function assemblyAccepts(key: string): Promise<boolean> {
  try {
    const response = await fetch('https://token.assemblyai.com/v1/token', {
      method: 'POST',
      headers: { Authorization: key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ product: 'streaming', expires_in_seconds: 30 }),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Which cloud engine, if any, this machine may use. Deepgram wins when both
 * keys work; the answer is cached briefly so /api/config stays cheap.
 */
export async function preferredSttProvider(): Promise<CloudStt | null> {
  if (cached && Date.now() - cached.at < PROBE_TTL_MS) return cached.provider;
  if (inflight) return inflight;

  inflight = (async () => {
    const deepgram = deepgramKey();
    const assembly = assemblyKey();
    let provider: CloudStt | null = null;

    if (deepgram && (await deepgramAccepts(deepgram))) provider = 'deepgram';
    else if (assembly && (await assemblyAccepts(assembly))) provider = 'assemblyai';

    if (!provider && (deepgram || assembly)) {
      console.warn('[vinxa] cloud speech key present but not accepted; using on-device speech.');
    }

    cached = { at: Date.now(), provider };
    return provider;
  })().finally(() => {
    inflight = null;
  });

  return inflight;
}

/** Deepgram's short-lived browser token. */
export async function grantSttToken(): Promise<{ token: string; expiresIn: number }> {
  const apiKey = deepgramKey();
  if (!apiKey) throw new Error('DEEPGRAM_API_KEY is not set');

  const response = await fetch('https://api.deepgram.com/v1/auth/grant', {
    method: 'POST',
    headers: {
      Authorization: `Token ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ ttl_seconds: 120 }),
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    if (response.status === 400 || response.status === 401 || response.status === 403) {
      throw new Error(
        'Deepgram rejected the API key on this machine — it is deactivated or revoked. Put a fresh key in .env and restart the server.',
      );
    }
    throw new Error(`Deepgram token request failed (${response.status})${detail ? `: ${detail.slice(0, 160)}` : ''}`);
  }

  const data = (await response.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) throw new Error('Deepgram did not return a token');

  return { token: data.access_token, expiresIn: data.expires_in ?? 120 };
}

/** AssemblyAI's temporary token, minted per connection by the browser. */
export async function grantAssemblyToken(): Promise<{ token: string; expiresIn: number }> {
  const apiKey = assemblyKey();
  if (!apiKey) throw new Error('ASSEMBLYAI_API_KEY is not set');

  const response = await fetch('https://token.assemblyai.com/v1/token', {
    method: 'POST',
    headers: { Authorization: apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ product: 'streaming', expires_in_seconds: 60 }),
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    if (response.status === 401 || response.status === 403) {
      throw new Error(
        'AssemblyAI rejected the API key on this machine. Put a fresh key in .env and restart the server.',
      );
    }
    throw new Error(`AssemblyAI token request failed (${response.status})${detail ? `: ${detail.slice(0, 160)}` : ''}`);
  }

  const data = (await response.json()) as { token?: string; expires_in_seconds?: number };
  if (!data.token) throw new Error('AssemblyAI did not return a token');

  return { token: data.token, expiresIn: data.expires_in_seconds ?? 60 };
}
