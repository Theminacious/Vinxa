import type { ActionTask, TaskStatus } from '../shared/types';

export const TASK_STATUSES: readonly TaskStatus[] = ['pending', 'progress', 'done'];

export function isTaskStatus(value: unknown): value is TaskStatus {
  return value === 'pending' || value === 'progress' || value === 'done';
}

/** Words that start a sentence but are not a person's name. */
const NOT_A_NAME = new Set([
  'the',
  'we',
  'they',
  'it',
  'this',
  'that',
  'these',
  'those',
  'everyone',
  'someone',
  'anyone',
  'next',
  'then',
  'also',
  'and',
  'all',
  'both',
  'you',
  'i',
  'he',
  'she',
  'team',
  'folks',
  'guys',
  'billing',
  'engineering',
  'design',
  'product',
  'marketing',
  'sales',
  'support',
  'legal',
  'finance',
  'ops',
  'everybody',
  'somebody',
  'nobody',
  'please',
  'send',
  'book',
  'draft',
  'prepare',
  'schedule',
  'follow',
  'circle',
  'double',
  'look',
  'set',
  'take',
  'check',
  'ping',
]);

const MONTH =
  '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';

const WHEN = [
  `(?:next\\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)`,
  'tomorrow',
  'today',
  'tonight',
  'this\\s+(?:week|month)',
  'next\\s+(?:week|month)',
  'the\\s+end\\s+of\\s+the\\s+(?:day|week|month)',
  'end\\s+of\\s+(?:day|week|month)',
  'eod',
  'eow',
  `${MONTH}\\s+\\d{1,2}(?:st|nd|rd|th)?`,
  `\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH}`,
  '\\d{4}-\\d{2}-\\d{2}',
  '\\d{1,2}/\\d{1,2}',
].join('|');

const DUE_RE = new RegExp(`\\b(?:by|before|due|on)\\s+(${WHEN})\\b`, 'i');
/** "next week" / "tomorrow" said without a preposition. */
const BARE_WHEN_RE = new RegExp(`\\b(${WHEN})\\b`, 'i');

/** "Rahul will…", "Priya needs to…", "Sam to…" — a name doing the action. */
const NAME_RE = /^(?:and\s+|also\s+|then\s+)?([A-Z][a-z'\u2019-]{1,22}(?:\s[A-Z][a-z'\u2019-]{1,22})?)\s+(?:will|is going to|to|needs to|should)\b/;
/** "Rahul: evaluate the migration cost" — an explicitly labelled owner. */
const LABEL_RE = /^([A-Z][a-z'\u2019-]{1,22})\s*[\u2014\u2013:-]\s+/;

function titleCase(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Owners come from how the sentence is phrased, not from a name list: first
 * person and "can you" are the person recording, and a capitalised name in
 * front of a verb is whoever was named.
 */
export function ownerOf(text: string): string | null {
  if (/^(?:i(?:'| a)?ll|i will|i'm going to|i am going to)\b/i.test(text)) return 'You';
  if (/^(?:can|could|would|will) you\b/i.test(text)) return 'You';

  const named = text.match(NAME_RE);
  if (named && !NOT_A_NAME.has(named[1].toLowerCase())) return named[1];

  const labelled = text.match(LABEL_RE);
  if (labelled && !NOT_A_NAME.has(labelled[1].toLowerCase())) return labelled[1];

  return null;
}

/** The phrase people actually said: "Friday", "October 14", "next week". */
export function dueOf(text: string): string | null {
  const explicit = text.match(DUE_RE);
  if (explicit) return titleCase(explicit[1].replace(/\s+/g, ' '));

  const bare = text.match(BARE_WHEN_RE);
  if (bare) return titleCase(bare[1].replace(/\s+/g, ' '));

  return null;
}

/** A summarized action, optionally already attributed to a named speaker. */
export type ActionCandidate = string | { text: string; owner?: string | null };

export function tasksFromActions(actions: ActionCandidate[]): ActionTask[] {
  const tasks: ActionTask[] = [];
  const seen = new Set<string>();

  for (const action of actions.slice(0, 12)) {
    const rawText = typeof action === 'string' ? action : action.text;
    if (typeof rawText !== 'string') continue;
    const text = rawText.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const explicit = typeof action === 'string' ? null : action.owner ?? null;

    tasks.push({
      id: crypto.randomUUID(),
      text,
      owner: explicit ?? ownerOf(text),
      due: dueOf(text),
      status: 'pending',
    });
  }

  return tasks;
}

/**
 * Stored payloads are user data: repair whatever is in the row instead of
 * trusting it, and upgrade notes written before tasks existed.
 */
export function normalizeTasks(stored: unknown, legacyActions: unknown): ActionTask[] {
  if (Array.isArray(stored)) {
    const tasks: ActionTask[] = [];
    for (const raw of stored.slice(0, 40)) {
      if (!raw || typeof raw !== 'object') continue;
      const task = raw as Record<string, unknown>;
      const text = typeof task.text === 'string' ? task.text.replace(/\s+/g, ' ').trim() : '';
      if (!text) continue;

      const owner = typeof task.owner === 'string' ? task.owner.replace(/\s+/g, ' ').trim() : '';
      const due = typeof task.due === 'string' ? task.due.replace(/\s+/g, ' ').trim() : '';

      tasks.push({
        id: typeof task.id === 'string' && task.id ? task.id : crypto.randomUUID(),
        text: text.slice(0, 2000),
        owner: owner ? owner.slice(0, 60) : null,
        due: due ? due.slice(0, 60) : null,
        status: isTaskStatus(task.status) ? task.status : 'pending',
      });
    }
    return tasks;
  }

  if (Array.isArray(legacyActions)) {
    return tasksFromActions(legacyActions.filter((action): action is string => typeof action === 'string'));
  }

  return [];
}
