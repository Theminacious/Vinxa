# Vinxa

Records your microphone and a shared meeting tab at the same time, writes a live
transcript with a speaker and timestamp on every line, and turns it into
read-only notes with a summary, decisions and action items when you stop.

- Nothing to install for the people in the call: Chrome or Edge.
- Speech runs on this machine with whisper.cpp by default; a Deepgram or
  AssemblyAI key upgrades it with diarization and faster streaming.
- Audio is streamed for recognition and never stored. Only the transcript, the
  notes and the link are kept, and any recording can be deleted for good.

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

## Notes

- Capture needs a secure context, so use `http://127.0.0.1` or HTTPS, not a
  LAN address.
- Share links are `${origin}/n/<id>`, so they only open for someone else once
  the app is deployed on a real host.
