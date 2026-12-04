import { useEffect, useState } from 'react';
import type { AppConfig } from '../../shared/types';
import { hasBrowserSpeech } from '../lib/browserSpeech';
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
};

export function Home({ config, error, onStart, onSample, onOpenNote }: Props) {
  const [mic, setMic] = useState(true);
  const [tab, setTab] = useState(true);
  const [confirming, setConfirming] = useState(false);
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

          <button className="record" onClick={() => setConfirming(true)} disabled={noSource}>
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
          onStart({ mic, tab });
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
