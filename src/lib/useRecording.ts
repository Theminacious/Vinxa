import { useCallback, useEffect, useRef, useState } from 'react';
import type { AppConfig, Channel, MeetingNotes, MeetingSources, SttEngine, TranscriptLine } from '../../shared/types';
import { speakerIdFor } from '../../shared/speakers';
import { pickReconcileTarget, type GnaniUtterance } from '../../shared/reconcile';
import { HinglishStream, type HinglishState } from './gnani';
import { BrowserSpeechStream, hasBrowserSpeech } from './browserSpeech';
import { AudioCapture, describeMicError, type CaptureResult, type CaptureSource, type MicProcessing, type NoiseMode } from './capture';
import { LocalWhisperStream } from './localWhisper';
import { TranscriptSession, type SaveState } from './session';
import { AssemblyAiStream, DeepgramStream, DemoStream, type SttHandlers, type SttState, type SttStream } from './stt';

export type RecorderState = 'idle' | 'starting' | 'live' | 'finishing' | 'error';

export type RecordingOptions = {
  mic: boolean;
  tab: boolean;
  /** Microphone cleanup: ask the browser, insist on it, or leave it alone. */
  noise?: NoiseMode;
  deviceId?: string | null;
  /** Replay the shared tab through the speakers (causes echo; off by default). */
  monitor?: boolean;
};

export type StartMode = 'live' | 'sample';

/** Hinglish text enhancement: only ever rewrites words, never speakers. */
export type HinglishStatus = {
  state: HinglishState;
  enhanced: number;
  detail: string | null;
};

/** Rough health of the microphone signal, from the levels capture already sends. */
export type MicHealth = 'idle' | 'ok' | 'quiet' | 'noisy';

const EMPTY_INTERIM: Record<Channel, string> = { you: '', guest: '' };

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
  const [interim, setInterim] = useState<Record<Channel, string>>(EMPTY_INTERIM);
  const [interimStable, setInterimStable] = useState<Record<Channel, string>>(EMPTY_INTERIM);
  const [levels, setLevels] = useState<Record<Channel, number>>({ you: 0, guest: 0 });
  const [micHealth, setMicHealth] = useState<MicHealth>('idle');
  const [latency, setLatency] = useState<number | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [engine, setEngine] = useState<SttEngine>('browser');
  const [sources, setSources] = useState<MeetingSources>({ mic: false, tab: false });
  const [status, setStatus] = useState<Record<Channel, SttState>>({ you: 'closed', guest: 'closed' });
  const [statusDetail, setStatusDetail] = useState<Record<Channel, string | null>>({ you: null, guest: null });
  const [save, setSave] = useState<{ state: SaveState; pending: number }>({ state: 'saved', pending: 0 });
  const [micLost, setMicLost] = useState(false);
  const [micRetry, setMicRetry] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });
  const [micProcessing, setMicProcessing] = useState<MicProcessing | null>(null);
  const [monitoring, setMonitoring] = useState(false);
  const [hinglish, setHinglish] = useState<HinglishStatus>({ state: 'off', enhanced: 0, detail: null });

  const stateRef = useRef<RecorderState>('idle');
  const linesRef = useRef<TranscriptLine[]>([]);
  const interimRef = useRef<Record<Channel, string>>({ ...EMPTY_INTERIM });
  const stableRef = useRef<Record<Channel, string>>({ ...EMPTY_INTERIM });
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
  const sessionRef = useRef<TranscriptSession | null>(null);
  const configRef = useRef<AppConfig | null>(null);
  const optionsRef = useRef<{ noise: NoiseMode; deviceId: string | null }>({ noise: 'auto', deviceId: null });
  const handlersRef = useRef<SttHandlers | null>(null);
  const captureHandlersRef = useRef<Parameters<AudioCapture['addMic']>[0] | null>(null);
  const micRetryingRef = useRef(false);
  const hinglishRef = useRef<Record<'mic' | 'tab', HinglishStream | null>>({ mic: null, tab: null });
  const hinglishStatesRef = useRef<Record<'mic' | 'tab', HinglishState>>({ mic: 'off', tab: 'off' });
  const hinglishDetailRef = useRef<string | null>(null);
  const enhancedRef = useRef(0);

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
    hinglishRef.current.mic?.close();
    hinglishRef.current.tab?.close();
    hinglishRef.current = { mic: null, tab: null };
    hinglishStatesRef.current = { mic: 'off', tab: 'off' };
    demoRef.current?.close();
    micStreamRef.current = null;
    guestStreamRef.current = null;
    demoRef.current = null;
    captureRef.current?.stop();
    captureRef.current = null;
    handlersRef.current = null;
    captureHandlersRef.current = null;
    setLevels({ you: 0, guest: 0 });
    setMonitoring(false);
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
    sessionRef.current = null;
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
    setSave({ state: 'saved', pending: 0 });
    setMicLost(false);
    setMicRetry({ busy: false, error: null });
    setMicProcessing(null);
    setMonitoring(false);
    hinglishRef.current = { mic: null, tab: null };
    hinglishStatesRef.current = { mic: 'off', tab: 'off' };
    hinglishDetailRef.current = null;
    enhancedRef.current = 0;
    setHinglish({ state: 'off', enhanced: 0, detail: null });
  }, []);

  const publishHinglish = useCallback(() => {
    const states = Object.values(hinglishStatesRef.current);
    const state: HinglishState = states.includes('live')
      ? 'live'
      : states.includes('connecting')
        ? 'connecting'
        : states.includes('unavailable')
          ? 'unavailable'
          : 'off';
    setHinglish({ state, enhanced: enhancedRef.current, detail: hinglishDetailRef.current });
  }, []);

  /**
   * A Gnani transcript arrives after the line is already final. Timestamps and
   * the speaker id stay exactly as Deepgram reported them; only the words may
   * change, and only when the utterance maps to one unambiguous line.
   */
  const applyHinglish = useCallback(
    (channel: Channel, utterance: GnaniUtterance) => {
      const target = pickReconcileTarget(linesRef.current, channel, utterance);
      if (!target || utterance.text === target.text) return;

      linesRef.current = linesRef.current.map((line) =>
        line.id === target.id ? { ...line, text: utterance.text, textSource: 'gnani' as const } : line,
      );
      setLines(linesRef.current);
      enhancedRef.current += 1;
      publishHinglish();

      const session = sessionRef.current;
      if (!session) return;

      // The line may still be sitting in the save queue; one retry covers that.
      const patch = (attempt: number) => {
        void fetch(`/api/sessions/${session.id}/lines/${target.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: utterance.text, textSource: 'gnani' }),
        })
          .then((response) => {
            if (!response.ok && attempt === 0 && response.status === 404) {
              window.setTimeout(() => patch(1), 1200);
            }
          })
          .catch(() => undefined);
      };
      patch(0);
    },
    [publishHinglish],
  );

  /**
   * Open one Gnani relay per audio source, next to Deepgram. Enabled only when
   * Deepgram is live: without its speaker ids there is nothing to attribute the
   * improved text to, so no enhancement is attempted on other engines.
   */
  const startHinglishFor = useCallback(
    (wanted: ('mic' | 'tab')[], config: AppConfig | null) => {
      const settings = config?.hinglish;
      if (!settings?.available || engineRef.current !== 'deepgram') return;

      for (const source of wanted) {
        if (!settings.sources.includes(source) || hinglishRef.current[source]) continue;
        const channel: Channel = source === 'mic' ? 'you' : 'guest';
        hinglishStatesRef.current[source] = 'connecting';
        const stream = new HinglishStream(channel, {
          onState: (state, detail) => {
            hinglishStatesRef.current[source] = state;
            if (detail) hinglishDetailRef.current = detail;
            publishHinglish();
          },
          onTranscript: (utterance) => applyHinglish(channel, utterance),
        });
        hinglishRef.current[source] = stream;
        void stream.open().catch(() => undefined);
      }

      publishHinglish();
    },
    [applyHinglish, publishHinglish],
  );

  /**
   * Attach a recognizer to a microphone that was added after the recording
   * started. Mirrors the engine chosen at start, and falls back to the on-device
   * model when the cloud socket refuses — the tab socket is left untouched.
   */
  const attachMicStream = useCallback(async (handlers: SttHandlers): Promise<void> => {
    const engine = engineRef.current;

    if (engine === 'local') {
      const stream = new LocalWhisperStream('you', handlers);
      stream.start();
      micStreamRef.current = stream;
      return;
    }

    if (engine === 'browser') {
      const speech = new BrowserSpeechStream(handlers);
      if (!speech.start()) throw new Error('Speech recognition could not start in this browser.');
      micStreamRef.current = speech;
      return;
    }

    if (engine !== 'deepgram' && engine !== 'assemblyai') return;

    try {
      const response = await fetch(`/api/stt/token?provider=${engine}`, { method: 'POST' });
      if (!response.ok) throw new Error('The speech service did not answer.');
      const { token } = (await response.json()) as { token: string };
      const stream =
        engine === 'deepgram'
          ? new DeepgramStream('you', token, handlers, { diarize: true })
          : new AssemblyAiStream('you', token, handlers);
      await stream.open();
      micStreamRef.current = stream;
    } catch (streamError) {
      if (configRef.current?.local !== true) throw streamError;
      const fallback = new LocalWhisperStream('you', handlers);
      fallback.start();
      micStreamRef.current = fallback;
      setNotice('The speech service did not answer, so the microphone is back on the on-device engine.');
    }
  }, []);

  const start = useCallback(
    async (options: RecordingOptions, config: AppConfig | null, mode: StartMode = 'live') => {
      reset();
      setRecorderState('starting');
      configRef.current = config;
      if (config?.hinglish && !config.hinglish.available) {
        hinglishDetailRef.current = 'no GNANI_API_KEY on the server';
        setHinglish({ state: 'off', enhanced: 0, detail: 'no GNANI_API_KEY on the server' });
      }
      optionsRef.current = { noise: options.noise ?? 'auto', deviceId: options.deviceId ?? null };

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
          // Source and speaker are separate: the tab is one audio source that
          // may contain several voices, each with its own stable id.
          const line: TranscriptLine = {
            id: crypto.randomUUID(),
            speaker,
            ...(typeof sid === 'number' ? { sid } : {}),
            speakerId: speakerIdFor(speaker === 'you' ? 'mic' : 'tab', sid),
            text,
            start: Math.max(0, Math.round(startSec * 10) / 10),
          };
          linesRef.current = [...linesRef.current, line];
          setLines(linesRef.current);
          // Crash safety: the line is queued for the server the moment it is final.
          sessionRef.current?.add(line);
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
      handlersRef.current = handlers;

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
          // The same processed frame goes to both engines: no extra copy, and a
          // Gnani stall never blocks Deepgram or the capture graph.
          if (source === 'mic') {
            micStreamRef.current?.send(chunk);
            hinglishRef.current.mic?.send(chunk);
          } else {
            guestStreamRef.current?.send(chunk);
            hinglishRef.current.tab?.send(chunk);
          }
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
        onMicEnded: () => {
          // Unplugged, muted by the OS, or grabbed by another app: the tab keeps
          // streaming and the rail offers a retry instead of ending the call.
          micStreamRef.current?.close();
          micStreamRef.current = null;
          sourcesRef.current = { ...sourcesRef.current, mic: false };
          setSources((previous) => ({ ...previous, mic: false }));
          setLevels((previous) => ({ ...previous, you: 0 }));
          setMicLost(true);
        },
      };
      captureHandlersRef.current = captureHandlers;

      let started: CaptureResult;
      try {
        started = await capture.start(
          {
            mic: options.mic,
            tab: options.tab,
            noise: optionsRef.current.noise,
            deviceId: optionsRef.current.deviceId,
            monitor: options.monitor === true,
          },
          captureHandlers,
        );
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
      setMicProcessing(started.processing);
      setMonitoring(capture.monitoringTab);
      startedAtRef.current = Date.now();
      setRecorderState('live');
      startTimer();

      // The transcript now has a home on the server before a single line lands.
      const session = new TranscriptSession(
        crypto.randomUUID(),
        () => ({
          durationSec: Math.max(0, Math.round((Date.now() - startedAtRef.current) / 1000)),
          sources: sourcesRef.current,
          engine: engineRef.current,
        }),
        (nextState, pending) =>
          setSave((previous) =>
            previous.state === nextState && previous.pending === pending
              ? previous
              : { state: nextState, pending },
          ),
      );
      sessionRef.current = session;
      void session.create();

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
            // Diarization on the tab too: one shared tab can hold several
            // remote participants, and each should keep its own voice id.
            const guestStream: DeepgramStream | AssemblyAiStream =
              provider === 'deepgram'
                ? new DeepgramStream('guest', token, handlers, { diarize: true })
                : new AssemblyAiStream('guest', token, handlers);
            await guestStream.open();
            guestStreamRef.current = guestStream;
          }

          engineRef.current = provider;
          setEngine(provider);

          if (provider === 'deepgram') {
            const enhanced: ('mic' | 'tab')[] = [];
            if (started.mic) enhanced.push('mic');
            if (started.tab) enhanced.push('tab');
            startHinglishFor(enhanced, config);
          }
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
    [reset, setRecorderState, startHinglishFor, startTimer, teardown],
  );

  /** Add the microphone back to a live recording without touching the tab. */
  const retryMic = useCallback(async (): Promise<void> => {
    const capture = captureRef.current;
    const handlers = handlersRef.current;
    const captureHandlers = captureHandlersRef.current;
    if (!capture || !handlers || !captureHandlers || stateRef.current !== 'live' || micRetryingRef.current) return;

    micRetryingRef.current = true;
    setMicRetry({ busy: true, error: null });

    try {
      const { processing, warnings } = await capture.addMic(captureHandlers, {
        noise: optionsRef.current.noise,
        deviceId: optionsRef.current.deviceId,
      });
      await attachMicStream(handlers);

      sourcesRef.current = { ...sourcesRef.current, mic: true };
      setSources((previous) => ({ ...previous, mic: true }));
      startHinglishFor(['mic'], configRef.current);
      setMicProcessing(processing);
      setMicLost(false);
      setMicHealth('idle');
      micHistoryRef.current = [];
      setNotice(warnings.length > 0 ? warnings.join(' ') : null);
      setMicRetry({ busy: false, error: null });
    } catch (error) {
      setMicRetry({ busy: false, error: describeMicError(error) });
    } finally {
      micRetryingRef.current = false;
    }
  }, [attachMicStream, startHinglishFor]);

  const toggleMonitor = useCallback((on: boolean) => {
    const capture = captureRef.current;
    if (!capture) return;
    const ok = capture.setMonitor(on);
    setMonitoring(ok && on);
    if (!ok && on) setNotice('The shared tab is no longer available, so its audio cannot be played back.');
  }, []);

  const finish = useCallback(async (): Promise<MeetingNotes | null> => {
    if (stateRef.current !== 'live' && stateRef.current !== 'starting') return null;

    setRecorderState('finishing');
    const durationSec = Math.max(1, Math.round((Date.now() - startedAtRef.current) / 1000));
    const sources = sourcesRef.current;
    const engine = engineRef.current;

    teardown();

    const session = sessionRef.current;
    const carryOver: TranscriptLine[] = [];
    for (const speaker of ['you', 'guest'] as Channel[]) {
      const text = interimRef.current[speaker]?.trim();
      if (!text) continue;
      const line: TranscriptLine = {
        id: crypto.randomUUID(),
        speaker,
        text,
        start: Math.max(0, durationSec - 1),
      };
      carryOver.push(line);
      session?.add(line);
      interimRef.current = { ...interimRef.current, [speaker]: '' };
      stableRef.current = { ...stableRef.current, [speaker]: '' };
      setInterim(interimRef.current);
      setInterimStable(stableRef.current);
    }

    const finalLines = [...linesRef.current, ...carryOver];
    linesRef.current = finalLines;
    setLines(finalLines);

    if (finalLines.length === 0) {
      sessionRef.current = null;
      if (session) {
        session.close();
        void session.discard();
      }
      setError('Nothing was transcribed, so there are no notes to write.');
      setRecorderState('error');
      return null;
    }

    // The sample call has no server session; write it the direct way.
    if (!session) {
      try {
        const response = await fetch('/api/notes', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ durationSec, sources, engine, lines: finalLines }),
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
    }

    const allSaved = await session.settle();
    if (!allSaved) {
      // Stay on the live screen: the queue keeps retrying, and Stop can be
      // pressed again. Nothing was thrown away.
      setError(
        'Some transcript lines could not be saved yet. Vinxa is still retrying — keep this tab open, then press Stop & summarize again. The saved part is already on the server.',
      );
      setRecorderState('live');
      return null;
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const notes = await session.finalize(durationSec, sources, engine);
        session.close();
        sessionRef.current = null;
        setRecorderState('idle');
        return notes;
      } catch (writeError) {
        if (attempt === 0) {
          await new Promise((resolve) => setTimeout(resolve, 600));
          continue;
        }
        const message = writeError instanceof Error ? writeError.message : 'Could not write the notes.';
        setError(`${message} The transcript is saved on this server — reload and recover it from the home screen.`);
        setRecorderState('live');
        return null;
      }
    }

    return null;
  }, [setRecorderState, teardown]);

  const cancel = useCallback(() => {
    const session = sessionRef.current;
    sessionRef.current = null;
    teardown();
    if (session) void session.discard();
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
    save,
    micLost,
    micRetry,
    micProcessing,
    monitoring,
    hinglish,
    start,
    retryMic,
    toggleMonitor,
    finish,
    cancel,
    reset,
  };
}
