import { useEffect, useState } from 'react';
import type { AppConfig } from '../../shared/types';

type Props = {
  open: boolean;
  config: AppConfig | null;
  sources: { mic: boolean; tab: boolean };
  onConfirm: () => void;
  onCancel: () => void;
};

/**
 * Deliberate, one-click consent gate. Nothing is captured until the box is
 * ticked and the primary button is pressed.
 */
export function Consent({ open, config, sources, onConfirm, onCancel }: Props) {
  const [acknowledged, setAcknowledged] = useState(false);

  useEffect(() => {
    if (!open) {
      setAcknowledged(false);
      return;
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onCancel]);

  if (!open) return null;

  const captures = sources.mic && sources.tab ? 'your microphone and the shared tab' : sources.tab ? 'the shared tab' : 'your microphone';

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onCancel();
      }}
    >
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="consent-title">
        <p className="eyebrow">
          <span className="pulse" aria-hidden="true" /> Before you record
        </p>

        <h2 id="consent-title">Confirm all participants have been informed this call is being transcribed.</h2>

        <p className="modal-body">
          Vinxa will listen to {captures} and write a live transcript with a speaker and timestamp on every line. When
          you stop, a read-only notes link is created.
        </p>

        <label className="consent-check">
          <input
            type="checkbox"
            checked={acknowledged}
            onChange={(event) => setAcknowledged(event.target.checked)}
            autoFocus
          />
          <span>Everyone on this call knows it is being recorded and transcribed.</span>
        </label>

        <p className="consent-note">
          Audio is streamed for recognition and never stored — only the transcript and notes are kept. What this
          recording captures:{' '}
          <strong>
            {sources.mic ? 'microphone' : ''}
            {sources.mic && sources.tab ? ' + ' : ''}
            {sources.tab ? 'meeting tab' : ''}
            {config?.stt === 'deepgram' || config?.stt === 'assemblyai'
              ? ' · streaming speech'
              : config?.local
                ? ' · on-device speech'
                : ' · browser recognition'}
          </strong>
          . Delete it permanently from the notes page at any time.
        </p>

        <div className="modal-actions">
          <button className="btn-ghost" onClick={onCancel}>
            Cancel
          </button>
          <button className="btn-primary" onClick={onConfirm} disabled={!acknowledged}>
            Start recording
          </button>
        </div>
      </div>
    </div>
  );
}
