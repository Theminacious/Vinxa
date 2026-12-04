# Vinxa

Records your microphone and a shared meeting tab at the same time, writes a live
transcript with a speaker and timestamp on every line, and turns it into
read-only notes with a summary, decisions and action items when you stop.

- Nothing to install for the people in the call: Chrome or Edge.
- Speech runs on this machine with whisper.cpp by default; a Deepgram or
  AssemblyAI key upgrades it with faster streaming, and Deepgram also separates
  speakers on both the microphone and the shared tab.
- Audio is streamed for recognition and never stored. Only the transcript, the
  notes and the link are kept, and any recording can be deleted for good.
- A Gnani Prisma v3.0 key adds a Hinglish pass on top of Deepgram: Hindi stays
  in Devanagari and English technical words stay in Latin script. Gnani's
  realtime API has no speaker labels, so Deepgram keeps every speaker id and
  timestamp; Gnani's words only replace a line whose audio aligns with exactly
  one Deepgram speaker.

## Run it

```bash
bun install
cp .env.example .env     # optional: cloud speech and summary keys
bun run model:small      # ~490 MB whisper model into .data/models
bun run dev              # http://127.0.0.1:5173 (API on :8787)
```

`bun run model` fetches the smaller base model if you would rather have lower
latency. On-device speech needs `whisper-server` on your PATH
(`brew install whisper-cpp`).

## Hinglish (Gnani Prisma v3.0)

Set `GNANI_API_KEY` to turn on Hindi-English code-mixed transcription. The key
stays on the server: the browser streams PCM to `/api/gnani/stream`, which opens
Gnani's socket with `x-api-key-id`, `model: prisma-v3.0`, `format: codemix`
(Hindi in Devanagari, English in Latin script) and `language_code: hi-IN,en-IN`.
Set `GNANI_FORMAT=transliterate` for all-Roman output, or
`GNANI_LANGUAGE_CODE=indic-auto` to let the model identify the language.

Gnani streams one transcript per utterance, with **no speaker ids and no audio
offsets** (its diarization exists only in the Batch API). Deepgram therefore
remains the only source of speaker identity: an utterance is used only when it
lines up with exactly one finished Deepgram line on the same audio source, and
then only the words change. Anything ambiguous keeps Deepgram's text, so a
speaker can never be assigned by guesswork. If Gnani is unreachable or slow (it
never blocks the recording), the transcript stays on Deepgram and the live rail
says so.

## Notes

- Capture needs a secure context, so use `http://127.0.0.1` or HTTPS, not a
  LAN address.
- Share links are `${origin}/n/<id>`, so they only open for someone else once
  the app is deployed on a real host.
