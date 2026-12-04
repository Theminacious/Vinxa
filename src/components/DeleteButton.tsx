import { useEffect, useRef, useState } from 'react';

type Props = {
  onConfirm: () => void | Promise<void>;
  label?: string;
  confirmLabel?: string;
  className?: string;
};

/**
 * Two-step delete: the first press arms it, the second one really deletes. It
 * disarms itself after a few seconds so a stray tap cannot destroy a recording.
 */
export function DeleteButton({
  onConfirm,
  label = 'Delete permanently',
  confirmLabel = 'Confirm delete',
  className = 'btn-ghost',
}: Props) {
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const timer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  const arm = () => {
    setArmed(true);
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setArmed(false), 4000);
  };

  const run = async () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    setBusy(true);
    try {
      await onConfirm();
    } finally {
      setBusy(false);
      setArmed(false);
    }
  };

  return (
    <button
      type="button"
      className={`${className}${armed ? ' danger-armed' : ''}`}
      data-danger="true"
      onClick={() => (armed ? void run() : arm())}
      disabled={busy}
      aria-label={armed ? confirmLabel : label}
    >
      {busy ? 'Deleting…' : armed ? confirmLabel : label}
    </button>
  );
}
