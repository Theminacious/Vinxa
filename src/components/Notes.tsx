import { useEffect, useState } from 'react';
import type { MeetingNotes } from '../../shared/types';
import { dateLabel, diarizedMic, durationLabel, lineLabel, mmss, slugify } from '../lib/format';
import { notesToMarkdown } from '../lib/markdown';
import { Brand } from './Brand';
import { DeleteButton } from './DeleteButton';

type Props = {
  id: string;
  initial: MeetingNotes | null;
  onNew: () => void;
  onDeleted: () => void;
};

export function Notes({ id, initial, onNew, onDeleted }: Props) {
  const [notes, setNotes] = useState<MeetingNotes | null>(initial);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<'link' | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  useEffect(() => {
    if (notes) return;
    let alive = true;
    fetch(`/api/notes/${id}`)
      .then(async (response) => {
        if (!response.ok) throw new Error('These notes could not be found. The link may have expired or been deleted.');
        return (await response.json()) as MeetingNotes;
      })
      .then((data) => {
        if (alive) setNotes(data);
      })
      .catch((fetchError: Error) => {
        if (alive) setError(fetchError.message);
      });
    return () => {
      alive = false;
    };
  }, [id, notes]);

  if (error) {
    return (
      <div className="shell">
        <header className="topbar">
          <Brand />
        </header>
        <main className="empty-state">
          <h1>Nothing here.</h1>
          <p>{error}</p>
          <button className="record" onClick={onNew}>
            Record a meeting
          </button>
        </main>
      </div>
    );
  }

  if (!notes) {
    return (
      <div className="shell">
        <header className="topbar">
          <Brand />
        </header>
        <main className="empty-state">
          <p className="loading">Opening notes…</p>
        </main>
      </div>
    );
  }

  const shareLink = `${window.location.origin}/n/${notes.id}`;
  const diarized = diarizedMic(notes.lines);

  const copyLink = async () => {
    await navigator.clipboard.writeText(shareLink);
    setCopied('link');
    window.setTimeout(() => setCopied(null), 1800);
  };

  const exportMarkdown = () => {
    const blob = new Blob([notesToMarkdown(notes)], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${slugify(notes.title)}.md`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  // The print stylesheet turns the document itself into a clean PDF page, so
  // "Save as PDF" in the browser dialog needs no extra dependency.
  const exportPdf = () => window.print();

  const remove = async () => {
    setDeleteError(null);
    const response = await fetch(`/api/notes/${notes.id}`, { method: 'DELETE' });
    if (!response.ok) {
      setDeleteError('That recording could not be deleted. Try again.');
      return;
    }
    onDeleted();
  };

  return (
    <div className="shell notes-shell">
      <header className="topbar">
        <Brand />
        <div className="topbar-actions">
          <DeleteButton className="btn-ghost btn-danger" onConfirm={remove} />
          <button className="btn-ghost" onClick={onNew}>
            New meeting
          </button>
        </div>
      </header>

      {deleteError && <p className="field-error notice-error">{deleteError}</p>}

      <article className="doc">
        <div className="doc-head">
          <p className="eyebrow">
            Shared notes · read only{notes.engine === 'demo' ? ' · sample transcript' : ''}
          </p>
          <h1>{notes.title}</h1>
          <p className="meta">
            {dateLabel(notes.createdAt)}
            <span className="dot-sep" />
            {durationLabel(notes.durationSec)}
            <span className="dot-sep" />
            {notes.engine === 'demo'
              ? 'Sample conversation'
              : notes.engine === 'browser'
                ? 'Microphone · browser speech'
                : notes.engine === 'local'
                  ? `On-device speech${notes.sources.tab ? ' · mic + shared tab' : ''}`
                  : notes.sources.tab
                    ? 'Mic + shared tab'
                    : 'Microphone only'}
            <span className="dot-sep" />
            {notes.lines.length} lines
          </p>
        </div>

        <section className="block">
          <h2>Summary</h2>
          {notes.summary.length > 0 ? (
            <ul className="summary">
              {notes.summary.map((item, index) => (
                <li key={index}>{item}</li>
              ))}
            </ul>
          ) : (
            <p className="empty">The summary came back empty.</p>
          )}
        </section>

        <section className="block">
          <h2>Decisions</h2>
          {notes.decisions.length > 0 ? (
            <ol className="decisions">
              {notes.decisions.map((item, index) => (
                <li key={index}>{item}</li>
              ))}
            </ol>
          ) : (
            <p className="empty">No explicit decisions were captured.</p>
          )}
        </section>

        <section className="block">
          <h2>Action items</h2>
          {notes.actions.length > 0 ? (
            <ul className="actions">
              {notes.actions.map((item, index) => (
                <li key={index}>
                  <span className="action-box" aria-hidden="true" />
                  {item}
                </li>
              ))}
            </ul>
          ) : (
            <p className="empty">No action items were captured.</p>
          )}
        </section>

        <section className="block">
          <h2>Transcript</h2>
          <div className="transcript transcript-static">
            {notes.lines.map((line) => (
              <div className="line" key={line.id}>
                <time>{mmss(line.start)}</time>
                <span className={`chip ${line.speaker}`}>{lineLabel(line, diarized)}</span>
                <p>{line.text}</p>
              </div>
            ))}
          </div>
        </section>

        <p className="print-foot">
          {notes.title} · {dateLabel(notes.createdAt)} · {durationLabel(notes.durationSec)} · shared with Vinxa
        </p>
      </article>

      <div className="sharebar no-print">
        <input readOnly value={shareLink} onFocus={(event) => event.currentTarget.select()} aria-label="Share link" />
        <button className="btn-primary" onClick={copyLink}>
          {copied === 'link' ? 'Link copied' : 'Copy link'}
        </button>
        <button className="btn-ghost" onClick={exportMarkdown}>
          Export .md
        </button>
        <button className="btn-ghost" onClick={exportPdf}>
          Export PDF
        </button>
      </div>
    </div>
  );
}
