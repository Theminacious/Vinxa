import { useCallback, useEffect, useRef, useState } from 'react';
import type { AppConfig, MeetingNotes, MeetingSources, Speaker, SttEngine, TranscriptLine } from '../../shared/types';
import { BrowserSpeechStream, hasBrowserSpeech } from './browserSpeech';
import { AudioCapture, type CaptureResult, type CaptureSource } from './capture';
import { LocalWhisperStream } from './localWhisper';
import { AssemblyAiStream, DeepgramStream, DemoStream, type SttHandlers, type SttState, type SttStream } from './stt';

export type RecorderState = 'idle' | 'starting' | 'live' | 'finishing' | 'error';

export type RecordingOptions = { mic: boolean; tab: boolean };

export type StartMode = 'live' | 'sample';

/** Rough health of the microphone signal, from the levels capture already sends. */
export type MicHealth = 'idle' | 'ok' | 'quiet' | 'noisy';

const EMPTY_INTERIM: Record<Speaker, string> = { you: '', guest: '' };

/** ~3 s of audio at one level update per 128 ms chunk. */
const HEALTH_WINDOW = 24;

function healthOf(history: number[]): MicHealth {
  if (history.length < 12) return 'idle';

  const peak = Math.max(...history);
  const sorted = [...history].sort((left, right) => left - right);
  const floor = sorted[Math.floor(sorted.length * 0.25)];

  // Even the loudest moment is tiny: the mic is barely hearing anything.
  if (peak < 0.05) return 'quiet';
  // Loud all the time with little contrast: constant hum or room noise.
  if (floor > 0.28 && peak - floor < 0.2) return 'noisy';
  return 'ok';
}

export function useRecording() {
  const [state, setState] = useState<RecorderState>('idle');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [lines, setLines] = useState<TranscriptLine[]>([]);
  const [interim, setInterim] = useState<Record<Speaker, string>>(EMPTY_INTERIM);
  const [interimStable, setInterimStable] = useState<Record<Speaker, string>>(EMPTY_INTERIM);
  const [levels, setLevels] = useState<Record<Speaker, number>>({ you: 0, guest: 0 });
  const [micHealth, setMicHealth] = useState<MicHealth>('idle');
  const [latency, setLatency] = useState<number | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [engine, setEngine] = useState<SttEngine>('browser');
  const [sources, setSources] = useState<MeetingSources>({ mic: false, tab: false });
  const [status, setStatus] = useState<Record<Speaker, SttState>>({ you: 'closed', guest: 'closed' });
  const [statusDetail, setStatusDetail] = useState<Record<Speaker, string | null>>({ you: null, guest: null });

  const stateRef = useRef<RecorderState>('idle');
  const linesRef = useRef<TranscriptLine[]>([]);
  const interimRef = useRef<Record<Speaker, string>>({ ...EMPTY_INTERIM });
  const stableRef = useRef<Record<Speaker, string>>({ ...EMPTY_INTERIM });
  const micHistoryRef = useRef<number[]>([]);
  const micHealthRef = useRef<MicHealth>('idle');
  const engineRef = useRef<SttEngine>('browser');
  const sourcesRef = useRef<MeetingSources>({ mic: false, tab: false });
  const startedAtRef = useRef<number>(0);
  const captureRef = useRef<AudioCapture | null>(null);
  const micStreamRef = useRef<SttStream | null>(null);
  const guestStreamRef = useRef<SttStream | null>(null);
  const demoRef = useRef<DemoStream | null>(null);
  const timerRef = useRef<number | null>(null);

  const setRecorderState = useCallback((next: RecorderState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const stopTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const startTimer = useCallback(() => {
    stopTimer();
    timerRef.current = window.setInterval(() => {
      setElapsed((Date.now() - startedAtRef.current) / 1000);
    }, 200);
  }, [stopTimer]);

  const teardown = useCallback(() => {
    stopTimer();
    micStreamRef.current?.close();
    guestStreamRef.current?.close();
    demoRef.current?.close();
    micStreamRef.current = null;
    guestStreamRef.current = null;
    demoRef.current = null;
    captureRef.current?.stop();
    captureRef.current = null;
    setLevels({ you: 0, guest: 0 });
  }, [stopTimer]);

  useEffect(
    () => () => {
      teardown();
    },
    [teardown],
  );

  const reset = useCallback(() => {
    linesRef.current = [];
    interimRef.current = { ...EMPTY_INTERIM };
    stableRef.current = { ...EMPTY_INTERIM };
    micHistoryRef.current = [];
    micHealthRef.current = 'idle';
    setLines([]);
    setInterim(EMPTY_INTERIM);
    setInterimStable(EMPTY_INTERIM);
    setMicHealth('idle');
    setLatency(null);
    setElapsed(0);
    setError(null);
    setNotice(null);
    setStatus({ you: 'closed', guest: 'closed' });
    setStatusDetail({ you: null, guest: null });
  }, []);

  const start = useCallback(
    async (options: RecordingOptions, config: AppConfig | null, mode: StartMode = 'live') => {
      reset();
      setRecorderState('starting');

      const handlers: SttHandlers = {
        onPartial: (speaker, text, stable) => {
          interimRef.current = { ...interimRef.current, [speaker]: text };
          stableRef.current = { ...stableRef.current, [speaker]: stable ?? '' };
          setInterim(interimRef.current);
          setInterimStable(stableRef.current);
        },
        onFinal: (speaker, text, startSec, sid) => {
          interimRef.current = { ...interimRef.current, [speaker]: '' };
          stableRef.current = { ...stableRef.current, [speaker]: '' };
          setInterim(interimRef.current);
          setInterimStable(stableRef.current);
          const line: TranscriptLine = {
            id: crypto.randomUUID(),
            speaker,
            ...(typeof sid === 'number' ? { sid } : {}),
            text,
            start: Math.max(0, Math.round(startSec * 10) / 10),
          };
          linesRef.current = [...linesRef.current, line];
          setLines(linesRef.current);
        },
        onStatus: (speaker, next, detail) => {
          setStatus((previous) => ({ ...previous, [speaker]: next }));
          if (detail) setStatusDetail((previous) => ({ ...previous, [speaker]: detail }));
        },
        // With the mic off, the shared tab is the only thing talking.
        onLatency: (speaker, ms) => {
          if (speaker === 'you' || !sourcesRef.current.mic) setLatency(Math.round(ms));
        },
      };

      // The sample call is a deliberate demo: no permissions, no capture.
      if (mode === 'sample') {
        startedAtRef.current = Date.now();
        sourcesRef.current = { mic: false, tab: false };
        setSources({ mic: false, tab: false });
        engineRef.current = 'demo';
        setEngine('demo');
        setRecorderState('live');
        startTimer();
        const demo = new DemoStream(handlers);
        demo.start();
        demoRef.current = demo;
        return;
      }

      const provider = config?.stt === 'deepgram' || config?.stt === 'assemblyai' ? config.stt : null;
      const local = config?.local === true;

      if (!provider && !local) {
        if (!hasBrowserSpeech()) {
          setError(
            'This machine has no speech engine. Add a DEEPGRAM_API_KEY, install whisper.cpp with a model, or open Vinxa in Chrome or Edge.',
          );
          setRecorderState('error');
          return;
        }
        if (!options.mic) {
          setError('The built-in recognizer only hears the microphone. Turn the microphone on, or install whisper.cpp for shared-tab transcription.');
          setRecorderState('error');
          return;
        }
      }

      const capture = new AudioCapture();
      captureRef.current = capture;

      const captureHandlers = {
        onChunk: (source: CaptureSource, chunk: ArrayBuffer) => {
          if (source === 'mic') micStreamRef.current?.send(chunk);
          else guestStreamRef.current?.send(chunk);
        },
        onLevel: (source: CaptureSource, level: number) => {
          setLevels((previous) => ({ ...previous, [source === 'mic' ? 'you' : 'guest']: level }));
          if (source !== 'mic') return;

          const history = [...micHistoryRef.current, level].slice(-HEALTH_WINDOW);
          micHistoryRef.current = history;
          const next = healthOf(history);
          if (next === micHealthRef.current) return;
          micHealthRef.current = next;
          setMicHealth(next);
        },
        onTabEnded: () => {
          setNotice('The shared tab stopped sharing. The microphone is still recording.');
        },
      };

      let started: CaptureResult;
      try {
        started = await capture.start({ mic: options.mic, tab: options.tab }, captureHandlers);
      } catch (captureError) {
        captureRef.current = null;
        setError(captureError instanceof Error ? captureError.message : 'Could not start recording.');
        setRecorderState('error');
        return;
      }

      // A blocked microphone still leaves the tab recording; say so up front.
      if (started.warnings.length > 0) setNotice(started.warnings.join(' '));

      sourcesRef.current = { mic: started.mic, tab: started.tab };
      setSources({ mic: started.mic, tab: started.tab });
      startedAtRef.current = Date.now();
      setRecorderState('live');
      startTimer();

      // On-device Whisper: no account, no key, and it hears the shared tab too.
      const attachLocal = () => {
        if (started.mic) {
          const micStream = new LocalWhisperStream('you', handlers);
          micStream.start();
          micStreamRef.current = micStream;
        }
        if (started.tab) {
          const guestStream = new LocalWhisperStream('guest', handlers);
          guestStream.start();
          guestStreamRef.current = guestStream;
        }
        engineRef.current = 'local';
        setEngine('local');
      };

      if (provider) {
        try {
          const response = await fetch(`/api/stt/token?provider=${provider}`, { method: 'POST' });
          if (!response.ok) {
            const detail = (await response.json().catch(() => null)) as { error?: string } | null;
            throw new Error(detail?.error ?? 'Speech service unavailable');
          }
          const { token } = (await response.json()) as { token: string };

          if (started.mic) {
            // Diarization only on the mic: the tab already has its own socket and
            // its own "Guest" label, and two people can share one laptop mic.
            const micStream: DeepgramStream | AssemblyAiStream =
              provider === 'deepgram'
                ? new DeepgramStream('you', token, handlers, { diarize: true })
                : new AssemblyAiStream('you', token, handlers);
            await micStream.open();
            micStreamRef.current = micStream;
          }
          if (started.tab) {
            const guestStream: DeepgramStream | AssemblyAiStream =
              provider === 'deepgram'
                ? new DeepgramStream('guest', token, handlers)
                : new AssemblyAiStream('guest', token, handlers);
            await guestStream.open();
            guestStreamRef.current = guestStream;
          }

          engineRef.current = provider;
          setEngine(provider);
          return;
        } catch (streamError) {
          micStreamRef.current?.close();
          guestStreamRef.current?.close();
          micStreamRef.current = null;
          guestStreamRef.current = null;
          const detail = streamError instanceof Error ? streamError.message : 'Speech service unavailable';

          if (local) {
            attachLocal();
            setNotice(`${detail} Switched to on-device transcription, so the call keeps recording.`);
            return;
          }

          if (!hasBrowserSpeech()) {
            teardown();
            setError(`${detail}. Check the speech key on the server.`);
            setRecorderState('error');
            return;
          }
          setNotice(`${detail} — falling back to this browser's recognizer.`);
        }
      }

      if (local) {
        attachLocal();
        return;
      }

      if (!started.mic) {
        teardown();
        setError(
          'The browser recognizer needs the microphone, and Chrome has blocked it for this site. Allow the microphone in the address bar, then try again.',
        );
        setRecorderState('error');
        return;
      }

      const speech = new BrowserSpeechStream(handlers);
      if (!speech.start()) {
        teardown();
        setError('Speech recognition could not start in this browser.');
        setRecorderState('error');
        return;
      }

      micStreamRef.current = speech;
      engineRef.current = 'browser';
      setEngine('browser');

      if (started.tab) {
        setNotice('The tab is being recorded, but without a cloud speech key only the microphone is transcribed, so every line is labelled you.');
      }
    },
    [reset, setRecorderState, startTimer, teardown],
  );

  const finish = useCallback(async (): Promise<MeetingNotes | null> => {
    if (stateRef.current !== 'live' && stateRef.current !== 'starting') return null;

    setRecorderState('finishing');
    const durationSec = Math.max(1, Math.round((Date.now() - startedAtRef.current) / 1000));

    teardown();

    const carryOver: TranscriptLine[] = [];
    for (const speaker of ['you', 'guest'] as Speaker[]) {
      const text = interimRef.current[speaker]?.trim();
      if (!text) continue;
      carryOver.push({
        id: crypto.randomUUID(),
        speaker,
        text,
        start: Math.max(0, durationSec - 1),
      });
      interimRef.current = { ...interimRef.current, [speaker]: '' };
      stableRef.current = { ...stableRef.current, [speaker]: '' };
      setInterim(interimRef.current);
      setInterimStable(stableRef.current);
    }

    const finalLines = [...linesRef.current, ...carryOver];
    linesRef.current = finalLines;
    setLines(finalLines);

    if (finalLines.length === 0) {
      setError('Nothing was transcribed, so there are no notes to write.');
      setRecorderState('error');
      return null;
    }

    try {
      const response = await fetch('/api/notes', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          durationSec,
          sources: sourcesRef.current,
          engine: engineRef.current,
          lines: finalLines,
        }),
      });
      if (!response.ok) {
        const detail = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(detail?.error ?? 'Could not write the notes.');
      }
      const notes = (await response.json()) as MeetingNotes;
      setRecorderState('idle');
      return notes;
    } catch (writeError) {
      setError(writeError instanceof Error ? writeError.message : 'Could not write the notes.');
      setRecorderState('error');
      return null;
    }
  }, [setRecorderState, teardown]);

  const cancel = useCallback(() => {
    teardown();
    reset();
    setRecorderState('idle');
  }, [reset, setRecorderState, teardown]);

  return {
    state,
    error,
    notice,
    lines,
    interim,
    interimStable,
    levels,
    micHealth,
    latency,
    elapsed,
    engine,
    sources,
    status,
    statusDetail,
    start,
    finish,
    cancel,
    reset,
  };
}
