import { useEffect, useMemo, useRef } from 'react';
import { buildSpeakers } from '../../shared/speakers';
import type { Channel, SttEngine, TranscriptLine } from '../../shared/types';
import { lineLabel, mmss, speakerName } from '../lib/format';
import type { MicProcessing } from '../lib/capture';
import type { MicHealth, useRecording } from '../lib/useRecording';
import { Brand } from './Brand';
import { Waveform } from './Waveform';

type Recorder = ReturnType<typeof useRecording>;

const ENGINE_LABEL: Record<SttEngine, string> = {
  deepgram: 'Deepgram streaming',
  assemblyai: 'AssemblyAI streaming',
  local: 'On-device speech',
  browser: 'Browser speech',
  demo: 'Sample conversation',
};

const ENGINE_HINT: Record<SttEngine, string> = {
  deepgram: 'Each source has its own socket, and voices are separated on both streams.',
  assemblyai: 'Each source is transcribed on its own socket, but voices within a stream are not separated.',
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
  const speakers = useMemo(() => buildSpeakers(rec.lines), [rec.lines]);
  const hasTranscript = rec.lines.length > 0 || Boolean(interim.you) || Boolean(interim.guest);
  const speechProblem =
    rec.status.you === 'error' || rec.status.guest === 'error'
      ? (rec.statusDetail.you ?? rec.statusDetail.guest)
      : null;

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end', behavior: 'smooth' });
  }, [rec.lines.length, interim.you, interim.guest, stable.you, stable.guest]);

  const finishing = rec.state === 'finishing';
  const showSave = rec.engine !== 'demo' && rec.lines.length > 0;
  const separated = speakers.filter((speaker) => speaker.diarized).length;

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
            <LineRow key={line.id} line={line} label={lineLabel(line, speakers)} />
          ))}

          {(['you', 'guest'] as Channel[]).map((speaker) =>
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

            {rec.engine === 'deepgram' &&
              (rec.hinglish.state === 'live' ? (
                <p className="rail-hint">
                  Hinglish on — Gnani Prisma v3.0 re-writes the words, Deepgram keeps the speaker labels.{
                    rec.hinglish.enhanced > 0
                      ? ` ${rec.hinglish.enhanced} ${rec.hinglish.enhanced === 1 ? 'line' : 'lines'} re-transcribed so far.`
                      : ''
                  }
                </p>
              ) : rec.hinglish.state === 'connecting' ? (
                <p className="rail-hint">Hinglish: connecting to Gnani…</p>
              ) : rec.hinglish.state === 'unavailable' ? (
                <p className="rail-hint">
                  Hinglish unavailable — {rec.hinglish.detail ?? 'Gnani could not be reached'}. Deepgram text, speakers and
                  timestamps are unchanged.
                </p>
              ) : rec.hinglish.detail ? (
                <p className="rail-hint">Hinglish off — {rec.hinglish.detail}. Deepgram still separates speakers.</p>
              ) : null)}
          </div>

          {separated > 1 && (
            <p className="rail-tip">
              {separated} voices separated so far. Each keeps its own label; you can name them on the notes page.
            </p>
          )}

          {rec.sources.tab && rec.engine !== 'deepgram' && (
            <p className="rail-tip">
              This engine does not separate voices, so every line from the shared tab is attributed to one Guest
              source. Segments can be reassigned after the call.
            </p>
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
      <span className={`chip ${line.speaker}`} title={line.speaker === 'guest' ? 'Shared tab' : 'Microphone'}>
        {label}
      </span>
      <p>{line.text}</p>
    </div>
  );
}

function InterimRow({ speaker, text, stable }: { speaker: Channel; text: string; stable: string }) {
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
