import type { MeetingNotes } from '../../shared/types';
import { dateLabel, diarizedMic, durationLabel, lineLabel, mmss } from './format';

export function notesToMarkdown(notes: MeetingNotes): string {
  const rows: string[] = [];

  rows.push(`# ${notes.title}`, '');
  rows.push(`${dateLabel(notes.createdAt)} · ${durationLabel(notes.durationSec)}`);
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
  if (notes.actions.length === 0) rows.push('_No action items were captured._');
  else for (const item of notes.actions) rows.push(`- [ ] ${item}`);
  rows.push('');

  rows.push('## Transcript', '');
  const diarized = diarizedMic(notes.lines);
  for (const line of notes.lines) {
    rows.push(`**${mmss(line.start)} · ${lineLabel(line, diarized)}** ${line.text}`);
    rows.push('');
  }

  return rows.join('\n').trim() + '\n';
}
