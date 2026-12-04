import { useEffect, useState } from 'react';
import { hasDiarization, lineSpeakerId } from '../../shared/speakers';
import type { ActionTask, MeetingNotes, TaskStatus } from '../../shared/types';
import { dateLabel, durationLabel, mmss, slugify } from '../lib/format';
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
  const [speakerError, setSpeakerError] = useState<string | null>(null);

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
  const speakers = notes.speakers ?? [];
  const merges = notes.merges ?? [];
  const diarized = hasDiarization(speakers);
  const enhanced = notes.lines.filter((line) => line.textSource === 'gnani').length;
  const segmentCount = (speakerId: string) =>
    notes.lines.filter((line) => lineSpeakerId(line) === speakerId).length;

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

  /** Speaker edits come back as the whole note, so names and counts stay in sync. */
  const saveSpeakers = async (path: string, init: RequestInit, message: string) => {
    setSpeakerError(null);
    try {
      const response = await fetch(path, init);
      if (!response.ok) {
        const detail = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(detail?.error ?? message);
      }
      setNotes((await response.json()) as MeetingNotes);
    } catch (saveError) {
      setSpeakerError(saveError instanceof Error ? saveError.message : message);
    }
  };

  const renameSpeaker = (speakerId: string, name: string) =>
    saveSpeakers(
      `/api/notes/${notes.id}/speakers/${speakerId}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      },
      'That name could not be saved.',
    );

  const mergeSpeaker = (speakerId: string, intoId: string) =>
    saveSpeakers(
      `/api/notes/${notes.id}/speakers/${speakerId}/merge`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ into: intoId }),
      },
      'Those speakers could not be merged.',
    );

  const undoMerge = (mergeId: string) =>
    saveSpeakers(`/api/notes/${notes.id}/merges/${mergeId}/undo`, { method: 'POST' }, 'That merge could not be undone.');

  const reassignSpeaker = (lineId: string, speakerId: string) =>
    saveSpeakers(
      `/api/notes/${notes.id}/lines/${lineId}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ speakerId }),
      },
      'That speaker change could not be saved.',
    );

  const doneCount = notes.tasks.filter((task) => task.status === 'done').length;
  const lastMerge = merges[merges.length - 1];
  const lastMergeTarget = lastMerge ? speakers.find((speaker) => speaker.id === lastMerge.intoId) : undefined;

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
      {speakerError && <p className="field-error notice-error">{speakerError}</p>}

      <article className="doc">
        <div className="doc-head">
          <p className="eyebrow">
            Shared notes · transcript text read only{notes.engine === 'demo' ? ' · sample transcript' : ''}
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
                  : notes.engine === 'deepgram'
                    ? `Deepgram streaming${notes.sources.tab ? ' · mic + shared tab' : ' · microphone'}`
                    : notes.engine === 'assemblyai'
                      ? `AssemblyAI streaming${notes.sources.tab ? ' · mic + shared tab' : ' · microphone'} · no voice separation`
                      : notes.sources.tab
                        ? 'Mic + shared tab'
                        : 'Microphone only'}
            <span className="dot-sep" />
            {notes.lines.length} lines
            {speakers.length > 0 && (
              <>
                <span className="dot-sep" />
                {speakers.length} {speakers.length === 1 ? 'speaker' : 'speakers'}
              </>
            )}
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
                          key={`owner-${task.id}-${task.owner ?? ''}`}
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
          <h2>
            Speakers
            {speakers.length > 0 && <span className="task-count"> {speakers.length} in this meeting</span>}
          </h2>

          {!diarized && notes.sources.tab && (
            <p className="speaker-note">
              Voice separation was not available for this recording, so the shared tab has one Guest label instead of
              individual speakers. A rename here still applies to every line from that source. Real multi-speaker labels
              come from an engine with streaming diarization (Deepgram).
            </p>
          )}

          {notes.sources.mic && notes.sources.tab && speakers.length > 1 && (
            <p className="speaker-note">
              If your own voice also comes through the shared tab — for example the meeting plays participants through
              the speakers — that voice has its own id. Merge it into You, or merge two ids that sound like the same
              person, so one person keeps one identity.
            </p>
          )}

          {speakers.length === 0 ? (
            <p className="empty">No speakers were captured.</p>
          ) : (
            <ul className="speakers">
              {speakers.map((speaker) => {
                const count = segmentCount(speaker.id);
                return (
                  <li className="speaker" key={speaker.id}>
                    <div className="speaker-main">
                      <input
                        className="speaker-name"
                        defaultValue={speaker.name}
                        maxLength={40}
                        spellCheck={false}
                        aria-label={`Name for ${speaker.name}`}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') event.currentTarget.blur();
                          if (event.key === 'Escape') {
                            event.currentTarget.value = speaker.name;
                            event.currentTarget.blur();
                          }
                        }}
                        onBlur={(event) => {
                          const next = event.currentTarget.value.trim();
                          if (!next || next === speaker.name) {
                            event.currentTarget.value = speaker.name;
                            return;
                          }
                          void renameSpeaker(speaker.id, next);
                        }}
                      />
                      <span className="speaker-meta">
                        {count} {count === 1 ? 'segment' : 'segments'} ·{' '}
                        {speaker.source === 'mic' ? 'microphone' : speaker.source === 'tab' ? 'shared tab' : 'unknown source'} ·{' '}
                        {speaker.diarized ? 'voice-separated' : 'source label only'}
                      </span>
                    </div>

                    {speakers.length > 1 && (
                      <select
                        className="speaker-merge"
                        value=""
                        aria-label={`Merge ${speaker.name} into another speaker`}
                        onChange={(event) => {
                          const into = event.currentTarget.value;
                          event.currentTarget.value = '';
                          if (into) void mergeSpeaker(speaker.id, into);
                        }}
                      >
                        <option value="">Merge into…</option>
                        {speakers
                          .filter((other) => other.id !== speaker.id)
                          .map((other) => (
                            <option key={other.id} value={other.id}>
                              {other.name}
                            </option>
                          ))}
                      </select>
                    )}
                  </li>
                );
              })}
            </ul>
          )}

          {lastMerge && (
            <button className="btn-ghost speaker-undo" onClick={() => void undoMerge(lastMerge.id)}>
              Undo last merge{lastMergeTarget ? ` (${lastMerge.from.name} back out of ${lastMergeTarget.name})` : ''}
            </button>
          )}
        </section>

        <section className="block">
          <h2>Transcript</h2>
          {enhanced > 0 && (
            <p className="speaker-note">
              {enhanced} of {notes.lines.length} lines were re-transcribed by Gnani Prisma v3.0 for Hindi-English
              code-mixing. Speaker labels, sources and timestamps stay Deepgram's; a segment that could not be aligned to
              one speaker keeps Deepgram's words.
            </p>
          )}
          <div className="transcript transcript-static">
            {notes.lines.map((line) => (
              <div className="line" key={line.id}>
                <time>{mmss(line.start)}</time>
                <select
                  className={`chip chip-select ${line.speaker}`}
                  value={lineSpeakerId(line)}
                  title={line.speaker === 'guest' ? 'From the shared tab' : 'From the microphone'}
                  aria-label={`Speaker for the line at ${mmss(line.start)}`}
                  onChange={(event) => void reassignSpeaker(line.id, event.currentTarget.value)}
                >
                  {speakers.map((speaker) => (
                    <option key={speaker.id} value={speaker.id}>
                      {speaker.name}
                    </option>
                  ))}
                </select>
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
