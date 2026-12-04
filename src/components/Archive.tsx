import { useEffect, useState } from 'react';
import type { NoteSummary } from '../../shared/types';
import { dateLabel, durationLabel } from '../lib/format';
import { DeleteButton } from './DeleteButton';

type Props = {
  onOpen: (id: string) => void;
};

/**
 * Archive + instant keyword search over every saved transcript, summary,
 * decision and action item.
 */
export function Archive({ onOpen }: Props) {
  const [query, setQuery] = useState('');
  const [notes, setNotes] = useState<NoteSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const term = query.trim();
    const wait = term ? 140 : 0;
    setLoading(true);

    const timer = window.setTimeout(() => {
      fetch(`/api/notes?q=${encodeURIComponent(term)}`, { signal: controller.signal })
        .then(async (response) => {
          if (!response.ok) throw new Error('archive');
          return (await response.json()) as { notes: NoteSummary[] };
        })
        .then((data) => {
          setNotes(Array.isArray(data.notes) ? data.notes : []);
          setError(null);
        })
        .catch((fetchError: Error) => {
          if (fetchError.name === 'AbortError') return;
          setError('Could not load the archive.');
        })
        .finally(() => setLoading(false));
    }, wait);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [query]);

  const remove = async (id: string) => {
    const response = await fetch(`/api/notes/${id}`, { method: 'DELETE' });
    if (!response.ok) {
      setError('That recording could not be deleted.');
      return;
    }
    setNotes((previous) => previous.filter((note) => note.id !== id));
  };

  const searching = query.trim().length > 0;

  return (
    <section className="archive" aria-label="Saved recordings">
      <div className="archive-head">
        <h2>Archive</h2>
        <span className="archive-count">
          {loading && notes.length === 0
            ? 'Loading…'
            : searching
              ? `${notes.length} ${notes.length === 1 ? 'match' : 'matches'}`
              : `${notes.length} ${notes.length === 1 ? 'recording' : 'recordings'}`}
        </span>
      </div>

      <div className="search">
        <span className="search-icon" aria-hidden="true">
          ⌕
        </span>
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search every transcript, summary and action item…"
          aria-label="Search saved recordings"
          spellCheck={false}
        />
        {searching && (
          <button className="search-clear" onClick={() => setQuery('')} aria-label="Clear search">
            Clear
          </button>
        )}
      </div>

      {error && <p className="field-error">{error}</p>}

      {!error && notes.length === 0 && !loading && (
        <p className="archive-empty">
          {searching ? `Nothing matches “${query.trim()}”.` : 'No recordings yet. Your first set of notes will land here.'}
        </p>
      )}

      {notes.length > 0 && (
        <ul className="note-list">
          {notes.map((note) => (
            <li className="note-row" key={note.id}>
              <button className="note-open" onClick={() => onOpen(note.id)}>
                <span className="note-top">
                  <span className="note-title">{note.title}</span>
                  <span className="note-meta">
                    {dateLabel(note.createdAt)} <span className="dot-sep" /> {durationLabel(note.durationSec)}{' '}
                    <span className="dot-sep" /> {note.lineCount} lines
                    {note.actionCount > 0
                      ? note.doneCount > 0
                        ? ` · ${note.doneCount}/${note.actionCount} done`
                        : ` · ${note.actionCount} ${note.actionCount === 1 ? 'action' : 'actions'}`
                      : ''}
                    {note.speakerCount > 1 ? ` · ${note.speakerCount} speakers` : ''}
                    {note.engine === 'demo' ? ' · sample' : ''}
                  </span>
                </span>
                <span className="note-preview">
                  <Highlight text={note.snippet ?? note.preview} term={searching ? query.trim() : ''} />
                </span>
                {searching && note.matches > 0 && <span className="note-hits">{note.matches} hits</span>}
              </button>

              <DeleteButton
                className="note-delete"
                label="Delete"
                confirmLabel="Delete forever?"
                onConfirm={() => remove(note.id)}
              />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Highlight({ text, term }: { text: string; term: string }) {
  if (!text) return null;
  if (!term) return <>{text}</>;
  const index = text.toLowerCase().indexOf(term.toLowerCase());
  if (index === -1) return <>{text}</>;
  return (
    <>
      {text.slice(0, index)}
      <mark>{text.slice(index, index + term.length)}</mark>
      {text.slice(index + term.length)}
    </>
  );
}
