import { existsSync, mkdirSync } from 'node:fs';

/**
 * Downloads a whisper.cpp GGML model into .data/models so the keyless engine
 * has something to run. Usage: bun run model [tiny.en|base.en|small.en]
 */

const MODELS: Record<string, string> = {
  'tiny.en': 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.en.bin',
  'base.en': 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin',
  'small.en': 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.en.bin',
};

const name = process.argv[2] ?? 'base.en';
const url = MODELS[name];
if (!url) {
  console.error(`Unknown model "${name}". Pick one of: ${Object.keys(MODELS).join(', ')}`);
  process.exit(1);
}

const dir = new URL('../.data/models/', import.meta.url).pathname;
mkdirSync(dir, { recursive: true });
const file = `${dir}ggml-${name}.bin`;

if (existsSync(file)) {
  console.log(`Already here: .data/models/ggml-${name}.bin`);
  process.exit(0);
}

console.log(`Downloading ggml-${name}.bin …`);
const response = await fetch(url);
if (!response.ok || !response.body) {
  console.error(`Download failed (${response.status})`);
  process.exit(1);
}
await Bun.write(file, response);
console.log(`Saved to .data/models/ggml-${name}.bin`);
