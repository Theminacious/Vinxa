import { existsSync } from 'node:fs';
import { cpus } from 'node:os';

/**
 * Keyless, on-device transcription using whisper.cpp's `whisper-server`, which
 * keeps the model warm. Chosen so the app still records a real two-person call
 * when nobody can get a cloud speech key.
 */

const PORT = Number(process.env.WHISPER_PORT ?? 8790);
const HOST = '127.0.0.1';

type Resolved = { binary: string | null; model: string | null };

let resolved: Resolved | null = null;

function resolve(): Resolved {
  if (resolved) return resolved;

  const explicitBinary = process.env.WHISPER_SERVER;
  const binary =
    explicitBinary && existsSync(explicitBinary) ? explicitBinary : (Bun.which('whisper-server') ?? null);

  // Best quality that is actually on disk. `bun run model:small` adds the small
  // model, which then becomes the default without any configuration.
  const candidates = [
    process.env.WHISPER_MODEL,
    new URL('../.data/models/ggml-small.en.bin', import.meta.url).pathname,
    new URL('../.data/models/ggml-base.en.bin', import.meta.url).pathname,
    new URL('../.data/models/ggml-tiny.en.bin', import.meta.url).pathname,
  ].filter((path): path is string => Boolean(path));

  const model = candidates.find((path) => existsSync(path)) ?? null;
  resolved = { binary, model };
  return resolved;
}

export function localSttInfo(): { available: boolean; model: string | null; port: number } {
  const { binary, model } = resolve();
  return { available: Boolean(binary && model), model, port: PORT };
}

let child: ReturnType<typeof Bun.spawn> | null = null;
let starting: Promise<void> | null = null;

async function probe(): Promise<boolean> {
  try {
    await fetch(`http://${HOST}:${PORT}/`, { signal: AbortSignal.timeout(400) });
    return true;
  } catch {
    return false;
  }
}

async function waitUntilReady(timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probe()) return;
    await Bun.sleep(200);
  }
  throw new Error('Local speech server did not start in time.');
}

function spawnServer(): void {
  const { binary, model } = resolve();
  if (!binary || !model) throw new Error('Local speech is not installed.');

  const threads = Math.max(2, Math.min(8, cpus().length - 1));
  const language = process.env.WHISPER_LANG ?? 'en';

  const args = [
    binary,
    '-m',
    model,
    '--host',
    HOST,
    '--port',
    String(PORT),
    '-t',
    String(threads),
    // Greedy decoding: one beam is the fastest and is plenty for short lines.
    '-bs',
    '1',
    '-l',
    language,
  ];
  // Metal/CUDA is on by default in current builds, so -ng is only passed when
  // a machine explicitly cannot use it.
  if (process.env.WHISPER_NO_GPU === '1') args.push('-ng');

  child = Bun.spawn(args, {
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
  });
}

async function ensureReady(): Promise<void> {
  // A whisper-server may already be running (a previous boot, or the CLI).
  if (await probe()) return;

  if (!starting) {
    starting = (async () => {
      spawnServer();
      await waitUntilReady(60_000);
    })().catch((error) => {
      starting = null;
      throw error;
    });
  }
  await starting;
}

/** Kick the model into memory at boot so the first line is not slow. */
export function warmLocalStt(): void {
  if (!localSttInfo().available) return;
  void ensureReady().catch((error) => {
    console.warn('[vinxa] local speech warmup failed:', error instanceof Error ? error.message : error);
  });
}

function toWav(pcm: ArrayBuffer): ArrayBuffer {
  const buffer = new ArrayBuffer(44 + pcm.byteLength);
  const out = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const ascii = (offset: number, text: string) => {
    for (let index = 0; index < text.length; index++) out[offset + index] = text.charCodeAt(index);
  };

  ascii(0, 'RIFF');
  view.setUint32(4, 36 + pcm.byteLength, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, 16_000, true);
  view.setUint32(28, 16_000 * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, pcm.byteLength, true);
  out.set(new Uint8Array(pcm), 44);
  return buffer;
}

// The server handles one request at a time; queue instead of piling on.
let chain: Promise<unknown> = Promise.resolve();

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = chain.then(task, task);
  chain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export async function transcribePcm(pcm: ArrayBuffer, prompt = ''): Promise<string> {
  if (pcm.byteLength < 6_400) return '';
  await ensureReady();

  return enqueue(async () => {
    const form = new FormData();
    form.append('file', new Blob([toWav(pcm)], { type: 'audio/wav' }), 'chunk.wav');
    form.append('temperature', '0');
    // Hallucination guard: never invent a line out of noise.
    form.append('suppress_non_speech', 'true');
    // The last committed sentence keeps spelling, names and jargon consistent.
    if (prompt) form.append('prompt', prompt.slice(-200));

    const response = await fetch(`http://${HOST}:${PORT}/inference?response_format=json`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(30_000),
    });

    if (!response.ok) throw new Error(`Local speech failed (${response.status})`);
    const data = (await response.json()) as { text?: string };
    return (data.text ?? '').trim();
  });
}

function shutdown(): void {
  child?.kill();
  child = null;
}

process.on('exit', shutdown);
process.on('SIGINT', () => {
  shutdown();
  starting = null;
});
process.on('SIGTERM', shutdown);
