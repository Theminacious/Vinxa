import { useCallback, useEffect, useState } from 'react';
import type { AppConfig, RecordingSession } from '../../shared/types';
import { hasBrowserSpeech } from '../lib/browserSpeech';
import { describeMicError, listMicrophones, queryMicPermission, type MicPermission, type NoiseMode } from '../lib/capture';
import { dateLabel } from '../lib/format';
import type { RecordingOptions } from '../lib/useRecording';
import { Archive } from './Archive';
import { Brand } from './Brand';
import { Consent } from './Consent';

type Props = {
  config: AppConfig | null;
  error: string | null;
  onStart: (options: RecordingOptions) => void;
  onSample: () => void;
  onOpenNote: (id: string) => void;
  /** A saved transcript was turned into notes: open them. */
  onRecover: (id: string) => void;
};

function micStatusText(permission: MicPermission): string {
  if (permission === 'granted') return 'Microphone ready.';
  if (permission === 'denied') return 'Microphone blocked — allow it in the address bar. The tab can still be recorded on its own.';
  if (permission === 'prompt') return 'Chrome will ask for the microphone when you start.';
  return 'This browser does not report microphone permission, so Chrome will ask when you start.';
}

export function Home({ config, error, onStart, onSample, onOpenNote, onRecover }: Props) {
  const [mic, setMic] = useState(true);
  const [tab, setTab] = useState(true);
  const [confirming, setConfirming] = useState(false);
  const [noise, setNoise] = useState<NoiseMode>('auto');
  const [deviceId, setDeviceId] = useState('');
  const [mics, setMics] = useState<{ id: string; label: string }[]>([]);
  const [permission, setPermission] = useState<MicPermission>('unsupported');
  const [probing, setProbing] = useState(false);
  const [preflight, setPreflight] = useState<string | null>(null);
  const [recovery, setRecovery] = useState<RecordingSession[]>([]);
  const [recovering, setRecovering] = useState<string | null>(null);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);

  const browserSpeech = hasBrowserSpeech();
  const cloud = config?.stt === 'deepgram' || config?.stt === 'assemblyai';
  const local = config?.local === true;
  const canTranscribeTab = cloud || local;
  const noSource = !mic && !tab;

  // Without a speech engine the tab can be captured but never transcribed, so
  // do not offer a share picker that cannot produce a single line.
  useEffect(() => {
    if (config && !config.local && config.stt === 'none') setTab(false);
  }, [config]);

  const refreshMics = useCallback(async () => {
    setMics(await listMicrophones());
  }, []);

  useEffect(() => {
    void queryMicPermission().then(setPermission);
    void refreshMics();
  }, [refreshMics]);

  // Anything a crash, refresh or dead network left saved on the server.
  useEffect(() => {
    let active = true;
    fetch('/api/sessions/unfinished')
      .then(async (response) => (response.ok ? ((await response.json()) as { sessions?: RecordingSession[] }) : null))
      .then((data) => {
        if (active) setRecovery(Array.isArray(data?.sessions) ? data.sessions : []);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  /**
   * Check the microphone before the tab picker opens. Chrome does not prompt
   * for a microphone it has already blocked, so the user would otherwise share
   * a tab and only then discover the mic never worked. A denial is only a hint:
   * getUserMedia still handles every case the Permissions API cannot report.
   */
  const begin = useCallback(async () => {
    setPreflight(null);
    if (!mic) {
      setConfirming(true);
      return;
    }

    const current = await queryMicPermission();
    setPermission(current);
    if (current === 'denied') {
      setPreflight(
        'Chrome is blocking the microphone for this site, so the tab picker has not opened yet. Allow the microphone in the address bar, then try again — or record the meeting tab only.',
      );
      return;
    }
    setConfirming(true);
  }, [mic]);

  const tryMic = useCallback(async () => {
    setProbing(true);
    setPreflight(null);
    try {
      const process = noise !== 'off';
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: process, noiseSuppression: process, autoGainControl: process },
      });
      for (const track of stream.getTracks()) track.stop();
      setPermission('granted');
      await refreshMics();
    } catch (micError) {
      setPermission('denied');
      setPreflight(describeMicError(micError));
    } finally {
      setProbing(false);
    }
  }, [noise, refreshMics]);

  const recover = useCallback(
    async (session: RecordingSession) => {
      setRecovering(session.id);
      setRecoveryError(null);
      try {
        const response = await fetch(`/api/sessions/${session.id}/finalize`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            durationSec: session.durationSec,
            sources: session.sources,
            engine: session.engine,
          }),
        });
        if (!response.ok) {
          const detail = (await response.json().catch(() => null)) as { error?: string } | null;
          throw new Error(detail?.error ?? 'Could not write the notes.');
        }
        const notes = (await response.json()) as { id: string };
        setRecovery((previous) => previous.filter((item) => item.id !== session.id));
        onRecover(notes.id);
      } catch (recoverError) {
        setRecoveryError(recoverError instanceof Error ? recoverError.message : 'Could not recover that recording.');
      } finally {
        setRecovering(null);
      }
    },
    [onRecover],
  );

  const discard = useCallback(async (id: string) => {
    setRecoveryError(null);
    try {
      const response = await fetch(`/api/sessions/${id}`, { method: 'DELETE' });
      if (!response.ok) throw new Error('Could not discard that recording.');
      setRecovery((previous) => previous.filter((item) => item.id !== id));
    } catch (discardError) {
      setRecoveryError(discardError instanceof Error ? discardError.message : 'Could not discard that recording.');
    }
  }, []);

  return (
    <div className="shell">
      <header className="topbar">
        <Brand />
        <div className="topbar-right">
          <button className="stage-fallback" onClick={onSample} title="Plays a scripted two-person call">
            Stage fallback: sample call
          </button>
          <span className="topbar-note">No install · Chrome &amp; Edge</span>
        </div>
      </header>

      {recovery.length > 0 && (
        <section className="recovery" aria-label="Unfinished recording">
          <div className="recovery-head">
            <h2>Unfinished recording</h2>
            <span>{recovery.length === 1 ? 'Transcript saved before the call ended' : `${recovery.length} saved transcripts`}</span>
          </div>

          {recoveryError && <p className="field-error">{recoveryError}</p>}

          <ul className="recovery-list">
            {recovery.map((session) => (
              <li key={session.id}>
                <div className="recovery-text">
                  <strong>{dateLabel(session.startedAt)}</strong>
                  <span>
                    {session.lineCount} {session.lineCount === 1 ? 'line' : 'lines'} saved
                    {session.preview ? ` · “${session.preview.slice(0, 90)}${session.preview.length > 90 ? '…' : ''}”` : ''}
                  </span>
                </div>
                <div className="recovery-actions">
                  <button className="btn-primary" onClick={() => void recover(session)} disabled={recovering === session.id}>
                    {recovering === session.id ? 'Writing notes…' : 'Write the notes'}
                  </button>
                  <button className="btn-ghost" onClick={() => void discard(session.id)} disabled={recovering === session.id}>
                    Discard
                  </button>
                </div>
              </li>
            ))}
          </ul>

          <p className="recovery-note">
            Nothing is recording. Vinxa only reopens the transcript it already saved — the microphone and the tab are
            not restarted.
          </p>
        </section>
      )}

      <main className="hero">
        <p className="eyebrow">
          <span className="pulse" aria-hidden="true" /> Live meeting notes
        </p>

        <h1 className="headline">
          Open a tab.
          <br />
          <em>Start talking.</em>
        </h1>

        <p className="lede">
          Vinxa listens to your microphone and the meeting tab at the same time, writes every line with a speaker and a
          timestamp, and hands you notes you can share before the next call starts.
        </p>

        <div className="board">
          <div className="sources">
            <SourceToggle
              label="Microphone"
              hint="You"
              checked={mic}
              onChange={() => setMic((value) => !value)}
            />
            <SourceToggle
              label="Meeting tab"
              hint={canTranscribeTab ? 'Guest' : 'Needs a speech engine'}
              checked={tab}
              disabled={!canTranscribeTab}
              onChange={() => setTab((value) => !value)}
            />
          </div>

          {mic && (
            <p className="mic-status" data-state={permission}>
              {micStatusText(permission)}
            </p>
          )}

          {preflight && (
            <div className="preflight">
              <p className="field-error">{preflight}</p>
              <button className="btn-ghost" onClick={() => void tryMic()} disabled={probing}>
                {probing ? 'Checking…' : 'Try microphone access'}
              </button>
            </div>
          )}

          <button className="record" onClick={() => void begin()} disabled={noSource}>
            <span className="record-dot" aria-hidden="true" />
            Start recording
          </button>

          <p className="field-note">
            {noSource
              ? 'Pick at least one source.'
              : cloud
                ? `Streaming speech ready · summaries ${config?.llm ? 'by your LLM' : 'written on this machine'}`
                : local
                  ? `On-device speech ready — no API key needed · summaries ${config?.llm ? 'by your LLM' : 'written on this machine'}`
                  : browserSpeech
                  ? "Live speech uses this browser's own recognizer. Add a DEEPGRAM_API_KEY (or ASSEMBLYAI_API_KEY) for streaming tab audio and separate speaker labels."
                  : 'This browser cannot transcribe speech. Add a speech key on the server, or open Vinxa in Chrome or Edge.'}
          </p>

          {error && <p className="field-error">{error}</p>}

          <details
            className="mic-setup"
            onToggle={(event) => {
              if ((event.currentTarget as HTMLDetailsElement).open) void refreshMics();
            }}
          >
            <summary>Microphone settings</summary>
            <div className="mic-setup-grid">
              <label>
                <span>Input</span>
                <select value={deviceId} onChange={(event) => setDeviceId(event.target.value)} disabled={!mic}>
                  <option value="">System default</option>
                  {mics.map((device) => (
                    <option key={device.id} value={device.id}>
                      {device.label}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                <span>Noise suppression</span>
                <select value={noise} onChange={(event) => setNoise(event.target.value as NoiseMode)} disabled={!mic}>
                  <option value="auto">Auto (recommended)</option>
                  <option value="on">On — warn if unavailable</option>
                  <option value="off">Off — keep the raw mic</option>
                </select>
              </label>
            </div>
            <p className="mic-setup-note">
              Echo cancellation, noise suppression and auto gain are asked for on the microphone only — never on the
              shared tab, whose audio already arrives clean. An 85 Hz high-pass filter always runs on the mic to cut fan
              and desk rumble. Chrome decides what it can apply to your device; the live panel reports what it used.
            </p>
          </details>
        </div>

        <ol className="steps">
          <li>
            <span>01</span> Tell the room, then share the tab and your mic.
          </li>
          <li>
            <span>02</span> Watch the transcript land as people talk.
          </li>
          <li>
            <span>03</span> Stop, then send the link.
          </li>
        </ol>
      </main>

      <Archive onOpen={onOpenNote} />

      <footer className="foot">
        No audio is stored. Only the transcript, the notes and the link — and you can delete any of it for good.
      </footer>

      <Consent
        open={confirming}
        config={config}
        sources={{ mic, tab }}
        onCancel={() => setConfirming(false)}
        onConfirm={() => {
          setConfirming(false);
          onStart({ mic, tab, noise, deviceId: deviceId || null, monitor: false });
        }}
      />
    </div>
  );
}

function SourceToggle({
  label,
  hint,
  checked,
  disabled = false,
  onChange,
}: {
  label: string;
  hint: string;
  checked: boolean;
  disabled?: boolean;
  onChange: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-disabled={disabled}
      className="source"
      data-on={checked}
      disabled={disabled}
      onClick={onChange}
    >
      <span className="source-check" aria-hidden="true">
        {checked ? '✓' : ''}
      </span>
      <span className="source-text">
        <strong>{label}</strong>
        <small>{hint}</small>
      </span>
    </button>
  );
}
