import { useEffect, useRef } from 'react';
import type { Speaker, SttEngine, TranscriptLine } from '../../shared/types';
import { diarizedMic, lineLabel, mmss, speakerName } from '../lib/format';
import type { MicProcessing } from '../lib/capture';
import type { MicHealth, useRecording } from '../lib/useRecording';
import { Brand } from './Brand';
import { Waveform } from './Waveform';

type Recorder = ReturnType<typeof useRecording>;

const ENGINE_LABEL: Record<SttEngine, string> = {
  deepgram: 'Streaming speech',
  assemblyai: 'Streaming speech',
  local: 'On-device speech',
  browser: 'Browser speech',
  demo: 'Sample conversation',
};

const ENGINE_HINT: Record<SttEngine, string> = {
  deepgram: 'Each source is transcribed on its own socket, so speaker labels stay honest.',
  assemblyai: 'Each source is transcribed on its own socket, so speaker labels stay honest.',
  local: 'whisper.cpp is running on this machine — no key, speech only, about a second behind.',
  browser: "Your browser's recognizer is listening to the microphone only.",
  demo: 'Labelled sample call — not your audio.',
};

const HEALTH_HINT: Record<MicHealth, string> = {
  idle: 'Capturing',
  ok: 'Level looks good',
  quiet: 'Too quiet — move closer or raise the input level',
  noisy: 'Too noisy — try a headset or a quieter room',
};

function flag(value: boolean | null, name: string): string {
  if (value === null) return `${name} not reported`;
  return value ? `${name} on` : `${name} off`;
}

/** What Chrome actually applied, rather than what was asked for. */
function processingLabel(processing: MicProcessing | null): string {
  if (!processing) return 'Microphone filters: waiting for the device.';
  return `Mic: ${[
    flag(processing.echoCancellation, 'echo cancel'),
    flag(processing.noiseSuppression, 'noise suppression'),
    flag(processing.autoGainControl, 'auto gain'),
  ].join(' · ')} · 85 Hz high-pass on · tab audio untouched.`;
}

type Props = {
  rec: Recorder;
  onStop: () => void;
  onCancel: () => void;
};

export function Live({ rec, onStop, onCancel }: Props) {
  const bottom = useRef<HTMLDivElement>(null);

  const interim = rec.interim;
  const stable = rec.interimStable;
  const hasTranscript = rec.lines.length > 0 || Boolean(interim.you) || Boolean(interim.guest);
  const diarized = diarizedMic(rec.lines);
  const speechProblem =
    rec.status.you === 'error' || rec.status.guest === 'error'
      ? (rec.statusDetail.you ?? rec.statusDetail.guest)
      : null;

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end', behavior: 'smooth' });
  }, [rec.lines.length, interim.you, interim.guest, stable.you, stable.guest]);

  const finishing = rec.state === 'finishing';
  const showSave = rec.engine !== 'demo' && rec.lines.length > 0;

  return (
    <div className="shell live-shell">
      <header className="livebar">
        <Brand />

        <div className="livebar-status">
          <span className="rec-pill live">
            <span className="rec-dot" aria-hidden="true" /> LIVE REC
          </span>
          <span className="clock">{mmss(rec.elapsed)}</span>
          {rec.latency !== null && (
            <span className="latency-chip" title="Audio in to text out, rolling average">
              <i>lat</i>
              {rec.latency < 1000 ? `${Math.round(rec.latency)} ms` : `${(rec.latency / 1000).toFixed(1)} s`}
            </span>
          )}
          {showSave && (
            <span className="save-chip" data-state={rec.save.state} title="Finalized lines are written to the server as they arrive">
              {rec.save.state === 'saved'
                ? 'Transcript saved'
                : rec.save.state === 'saving'
                  ? 'Saving…'
                  : `${rec.save.pending} ${rec.save.pending === 1 ? 'line' : 'lines'} not saved`}
            </span>
          )}
        </div>

        {rec.engine !== 'demo' && (
          <Waveform you={rec.levels.you} guest={rec.levels.guest} guestActive={rec.sources.tab} />
        )}

        <div className="livebar-actions">
          <button className="btn-ghost" onClick={onCancel} disabled={finishing}>
            Discard
          </button>
          <button className="btn-stop" onClick={onStop} disabled={finishing}>
            {finishing ? 'Writing notes…' : 'Stop & summarize'}
          </button>
        </div>
      </header>

      {rec.notice && <p className="notice">{rec.notice}</p>}
      {rec.micLost && (
        <div className="notice notice-action">
          <span>
            The microphone stopped — it was unplugged, muted or taken by another app.
            {rec.sources.tab ? ' The shared tab is still recording.' : ' Nothing is being recorded now.'}
          </span>
          <button className="btn-ghost" onClick={() => void rec.retryMic()} disabled={rec.micRetry.busy}>
            {rec.micRetry.busy ? 'Reconnecting…' : 'Reconnect microphone'}
          </button>
        </div>
      )}
      {rec.micRetry.error && <p className="field-error notice-error">{rec.micRetry.error}</p>}
      {rec.error && <p className="field-error notice-error">{rec.error}</p>}
      {speechProblem && <p className="field-error notice-error">{speechProblem}</p>}

      <div className="live-grid">
        <section className="transcript" aria-live="polite">
          {!hasTranscript && (
            <p className="waiting">
              <span className="waiting-bars" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
              Listening. Say something.
            </p>
          )}

          {rec.lines.map((line) => (
            <LineRow key={line.id} line={line} label={lineLabel(line, diarized)} />
          ))}

          {(['you', 'guest'] as Speaker[]).map((speaker) =>
            interim[speaker] || stable[speaker] ? (
              <InterimRow key={`interim-${speaker}`} speaker={speaker} text={interim[speaker]} stable={stable[speaker]} />
            ) : null,
          )}

          <div ref={bottom} />
        </section>

        <aside className="rail">
          {rec.engine !== 'demo' && (
            <>
              <StreamMeter
                label="Microphone"
                channel="You"
                level={rec.levels.you}
                active={rec.sources.mic}
                health={rec.micHealth}
              />
              {rec.sources.mic && <p className="rail-tip">{processingLabel(rec.micProcessing)}</p>}
              <StreamMeter label="Shared tab" channel="Guest" level={rec.levels.guest} active={rec.sources.tab} />
            </>
          )}

          <div className="rail-card">
            <h3>Engine</h3>
            <p className="rail-value">
              {ENGINE_LABEL[rec.engine]}
              <span className="dot-sep" />
              {mmss(rec.elapsed)}
            </p>
            <p className="rail-hint">{ENGINE_HINT[rec.engine]}</p>
          </div>

          {diarized && rec.engine === 'deepgram' && (
            <p className="rail-tip">Two voices on this microphone — Deepgram split them into Speaker 1 and Speaker 2.</p>
          )}

          {rec.sources.tab && (
            <div className="rail-card monitor">
              <div className="meter-head">
                <h3>Guest audio</h3>
                <span className="chip guest">Guest</span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={rec.monitoring}
                className="monitor-toggle"
                data-on={rec.monitoring}
                onClick={() => rec.toggleMonitor(!rec.monitoring)}
              >
                {rec.monitoring ? 'Playing in this room' : 'Captured silently'}
              </button>
              <p className="rail-hint">
                {rec.monitoring
                  ? 'Headphones required — the microphone can hear the speakers and transcribe the guest twice.'
                  : 'The tab is transcribed without being played back, so the microphone cannot echo it.'}
              </p>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}

function LineRow({ line, label }: { line: TranscriptLine; label: string }) {
  return (
    <div className="line">
      <time>{mmss(line.start)}</time>
      <span className={`chip ${line.speaker}`}>{label}</span>
      <p>{line.text}</p>
    </div>
  );
}

function InterimRow({ speaker, text, stable }: { speaker: Speaker; text: string; stable: string }) {
  return (
    <div className="line interim">
      <time>--:--</time>
      <span className={`chip ${speaker}`}>{speakerName(speaker)}</span>
      <p>
        {stable && <span className="interim-stable">{stable} </span>}
        {text}
        <span className="caret" aria-hidden="true" />
      </p>
    </div>
  );
}

function StreamMeter({
  label,
  channel,
  level,
  active,
  health,
}: {
  label: string;
  channel: string;
  level: number;
  active: boolean;
  health?: MicHealth;
}) {
  const warn = health === 'quiet' || health === 'noisy';

  return (
    <div className="rail-card meter" data-active={active}>
      <div className="meter-head">
        <h3>{label}</h3>
        <span className={`chip ${channel === 'You' ? 'you' : 'guest'}`}>{channel}</span>
      </div>
      <div className="bar" aria-hidden="true">
        <span style={{ transform: `scaleX(${active ? Math.max(0.02, level) : 0})` }} />
      </div>
      <p className={`rail-hint${warn ? ` health-${health}` : ''}`}>
        {active ? (health ? HEALTH_HINT[health] : 'Capturing') : 'Not shared'}
      </p>
    </div>
  );
}
