import { useEffect, useState } from 'react';
import type { ActionTask, MeetingNotes, TaskStatus } from '../../shared/types';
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
  const [taskError, setTaskError] = useState<string | null>(null);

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

  // Optimistic: the row changes at once, and reverts if the write fails.
  const patchTask = async (
    task: ActionTask,
    patch: { status?: TaskStatus; owner?: string | null; due?: string | null },
  ) => {
    const before = notes;
    setTaskError(null);
    setNotes({ ...notes, tasks: notes.tasks.map((item) => (item.id === task.id ? { ...item, ...patch } : item)) });

    try {
      const response = await fetch(`/api/notes/${notes.id}/tasks/${task.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (!response.ok) throw new Error('save');
      setNotes((await response.json()) as MeetingNotes);
    } catch {
      setNotes(before);
      setTaskError('That change could not be saved. Check that the server is running, then try again.');
    }
  };

  const doneCount = notes.tasks.filter((task) => task.status === 'done').length;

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
      {taskError && <p className="field-error notice-error">{taskError}</p>}

      <article className="doc">
        <div className="doc-head">
          <p className="eyebrow">
            Shared notes · transcript read only{notes.engine === 'demo' ? ' · sample transcript' : ''}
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
          <h2>
            Action items
            {notes.tasks.length > 0 && (
              <span className="task-count">
                {' '}
                {doneCount} of {notes.tasks.length} done
              </span>
            )}
          </h2>
          {notes.tasks.length > 0 ? (
            <ul className="tasks">
              {notes.tasks.map((task) => (
                <li className={`task ${task.status}`} key={task.id}>
                  <span className="task-box" aria-hidden="true">
                    {task.status === 'done' ? '✓' : task.status === 'progress' ? '–' : ''}
                  </span>
                  <div className="task-body">
                    <p>{task.text}</p>
                    <div className="task-meta">
                      <label className="task-field">
                        <span>Owner</span>
                        <input
                          defaultValue={task.owner ?? ''}
                          placeholder="Unassigned"
                          maxLength={60}
                          spellCheck={false}
                          aria-label={`Owner for: ${task.text}`}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') event.currentTarget.blur();
                            if (event.key === 'Escape') {
                              event.currentTarget.value = task.owner ?? '';
                              event.currentTarget.blur();
                            }
                          }}
                          onBlur={(event) => {
                            const next = event.currentTarget.value.trim();
                            if (next === (task.owner ?? '')) return;
                            void patchTask(task, { owner: next || null });
                          }}
                        />
                      </label>
                      <label className="task-field">
                        <span>Due</span>
                        <input
                          defaultValue={task.due ?? ''}
                          placeholder="No date"
                          maxLength={60}
                          spellCheck={false}
                          aria-label={`Due date for: ${task.text}`}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') event.currentTarget.blur();
                            if (event.key === 'Escape') {
                              event.currentTarget.value = task.due ?? '';
                              event.currentTarget.blur();
                            }
                          }}
                          onBlur={(event) => {
                            const next = event.currentTarget.value.trim();
                            if (next === (task.due ?? '')) return;
                            void patchTask(task, { due: next || null });
                          }}
                        />
                      </label>
                      <select
                        className={`task-status ${task.status}`}
                        value={task.status}
                        aria-label={`Status for: ${task.text}`}
                        onChange={(event) =>
                          void patchTask(task, { status: event.currentTarget.value as TaskStatus })
                        }
                      >
                        <option value="pending">Pending</option>
                        <option value="progress">In progress</option>
                        <option value="done">Done</option>
                      </select>
                    </div>
                  </div>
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
