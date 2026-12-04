import type { MeetingNotes } from '../../shared/types';
import { dateLabel, durationLabel, lineLabel, mmss } from './format';

export function notesToMarkdown(notes: MeetingNotes): string {
  const rows: string[] = [];

  rows.push(`# ${notes.title}`, '');
  rows.push(`${dateLabel(notes.createdAt)} · ${durationLabel(notes.durationSec)}`);
  if (notes.speakers.length > 0) {
    rows.push(`Speakers: ${notes.speakers.map((speaker) => speaker.name).join(', ')}`);
  }
  rows.push('');

  if (notes.summary.length > 0) {
    rows.push('## Summary', '');
    for (const item of notes.summary) rows.push(`- ${item}`);
    rows.push('');
  }

  rows.push('## Decisions', '');
  if (notes.decisions.length === 0) rows.push('_No explicit decisions were captured._');
  else for (const item of notes.decisions) rows.push(`- ${item}`);
  rows.push('');

  rows.push('## Action items', '');
  if (notes.tasks.length === 0) rows.push('_No action items were captured._');
  else {
    for (const task of notes.tasks) {
      const meta = [
        task.owner,
        task.due ? `due ${task.due}` : null,
        task.status === 'progress' ? 'In progress' : null,
      ]
        .filter(Boolean)
        .join(' · ');
      rows.push(`- [${task.status === 'done' ? 'x' : ' '}] ${task.text}${meta ? ` — ${meta}` : ''}`);
    }
  }
  rows.push('');

  rows.push('## Transcript', '');
  for (const line of notes.lines) {
    // Renames are resolved at export time, so the file always carries the
    // latest names rather than the labels the engine produced.
    rows.push(`**${lineLabel(line, notes.speakers)} (${mmss(line.start)}):** ${line.text}`);
    rows.push('');
  }

  return rows.join('\n').trim() + '\n';
}
