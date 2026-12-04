import type { TranscriptLine } from '../shared/types';

type Draft = {
  title: string;
  summary: string[];
  decisions: string[];
  actions: string[];
};

export type SummaryResult = Draft & { summarySource: 'llm' | 'heuristic' };

const STOP_WORDS = new Set(
  `a about after again all also am an and any are as at be because been before being but by can could did do does doing done down each even for from further get got had has have having he her here hers him his how i if in into is it its just me more most my no not now of off on once only or other our out over own said same say she should so some such than that the their them then there these they this those through to too under until up us very was we were what when where which while who why will with would you your one two three four five six seven eight nine ten eleven twelve twenty thirty forty fifty sixty seventy eighty ninety hundred thousand million first second third fourth fifth sixth seventh eighth ninth tenth half couple few lot bit`
    .split(/\s+/)
    .filter(Boolean),
);

const DECISION_RE =
  /\b(we(?:'| a)?(?:re| are)? (?:not )?(?:going with|shipping|using|doing)|we(?:'| a)?ll (?:go with|ship|use|do|stick with)|we decided|decided(?: to| on| that)?|decision (?:is|was)|we agreed|agreed (?:to|on)|consensus|final (?:answer|call)|let'?s (?:go with|ship|use|do)|the plan is|we'?re sticking|we (?:hold|delay|push|park|wait)|hold (?:the|off|it|on)|(?:push|move|shift) (?:it|the date|the launch))\b/i;

const FILLER_RE = /^(yes|yeah|no|nope|okay|ok|right|sure|good|great|perfect|thanks|thank you|understood|agreed|exactly|cool|well|so|then|and)\b/i;

const VAGUE_ACTION_RE = /\b(take care of (that|it)|handle (that|it)|do (that|it)|sounds good|will do|got it|that works)\b[.!]?$/i;

const ACTION_RE =
  /\b(i(?:'| a)?ll|i will|we(?:'| a)?ll (?:send|share|draft|book|set|follow|check|ping|prep)|can you|could you|you(?:'| a)?ll|need(?:s| to)|needs to|follow up|send (?:it|them|that|over|me|the)|take care of|schedule|book (?:a|the)|draft|prepare|set up|look into|circle back|double ?check|ping (?:me|them|him|her)|by (?:monday|tuesday|wednesday|thursday|friday|tomorrow|end of|next))\b/i;

function sentenceCase(text: string): string {
  const trimmed = text
    .trim()
    .replace(/^[,;:\-\s]+/, '')
    .replace(/^(and|but|so|then|also|plus|okay|ok|right|well)\s+/i, '');
  if (!trimmed) return '';
  return trimmed[0].toUpperCase() + trimmed.slice(1);
}

function stripTrailingPunctuation(text: string): string {
  return text.replace(/[.,;:\s]+$/, '');
}

function splitSentences(lines: TranscriptLine[]) {
  const out: { text: string; start: number }[] = [];
  for (const line of lines) {
    const parts = line.text.split(/(?<=[.!?])\s+/);
    for (const part of parts) {
      const text = part.replace(/\s+/g, ' ').trim();
      if (text.split(' ').length >= 3) out.push({ text, start: line.start });
    }
  }
  return out;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9'\s-]/g, ' ')
    .split(/\s+/)
    .map((word) => word.replace(/^['-]+|['-]+$/g, ''))
    // Contractions make terrible keywords and terrible titles.
    .filter((word) => word.length > 2 && !word.includes("'") && !STOP_WORDS.has(word));
}

function topKeywords(lines: TranscriptLine[], limit: number): string[] {
  const counts = new Map<string, number>();
  for (const line of lines) {
    for (const word of tokenize(line.text)) {
      const key = word.replace(/'s$/, '');
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .filter(([, count]) => count > 1)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([word]) => word);
}

function dedupe(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const key = stripTrailingPunctuation(item).toLowerCase().replace(/\s+/g, ' ');
    if (key.length < 8 || seen.has(key)) continue;
    seen.add(key);
    out.push(sentenceCase(item));
  }
  return out;
}

function heuristicNotes(lines: TranscriptLine[]): Draft {
  const sentences = splitSentences(lines);

  const decisions = dedupe(
    sentences.filter((s) => DECISION_RE.test(s.text)).map((s) => stripTrailingPunctuation(s.text)),
  ).slice(0, 5);

  const actions = dedupe(
    sentences
      .filter((s) => ACTION_RE.test(s.text) && !DECISION_RE.test(s.text) && !VAGUE_ACTION_RE.test(s.text))
      .map((s) => sentenceCase(stripTrailingPunctuation(s.text))),
  ).slice(0, 6);

  // Extractive summary: score sentences by the frequency of the words they use,
  // then keep the best few in the order they were said.
  const frequencies = new Map<string, number>();
  for (const line of lines) {
    for (const word of tokenize(line.text)) frequencies.set(word, (frequencies.get(word) ?? 0) + 1);
  }

  const scored = sentences.map((sentence, index) => {
    const words = tokenize(sentence.text);
    if (words.length === 0) return { index, score: 0, text: sentence.text };
    const weight = words.reduce((sum, word) => sum + (frequencies.get(word) ?? 0), 0) / Math.sqrt(words.length);
    const lengthPenalty = words.length > 28 ? 0.6 : 1;
    return { index, score: weight * lengthPenalty, text: sentence.text };
  });

  const picked = scored
    .filter((s) => {
      const words = s.text.split(' ').length;
      return !ACTION_RE.test(s.text) && words >= 6 && !FILLER_RE.test(s.text) && !s.text.endsWith('?');
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 4)
    .sort((a, b) => a.index - b.index)
    .map((s) => sentenceCase(s.text));

  const keywords = topKeywords(lines, 1);
  const title = keywords.length > 0 ? `${sentenceCase(keywords[0])} sync` : 'Team sync';

  return { title, summary: picked, decisions, actions };
}

function mmss(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(total / 60);
  return `${String(minutes).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function asStringArray(value: unknown, limit: number): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.replace(/\s+/g, ' ').trim())
    .filter((item) => item.length > 1)
    .slice(0, limit);
}

async function llmNotes(lines: TranscriptLine[]): Promise<Draft | null> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return null;

  const baseUrl = (process.env.OPENAI_BASE_URL ?? 'https://freebuff.com/api/v1/paid').replace(/\/$/, '');
  const model = process.env.OPENAI_MODEL ?? 'gpt-4o-mini';

  const speakerIds = new Set(lines.filter((line) => line.speaker === 'you' && typeof line.sid === 'number').map((line) => line.sid));
  const diarized = speakerIds.size > 1;

  const transcript = lines
    .slice(0, 1200)
    .map((line) => {
      const label =
        diarized && line.speaker === 'you' && typeof line.sid === 'number'
          ? `Speaker ${line.sid + 1}`
          : line.speaker === 'you'
            ? 'You'
            : 'Guest';
      return `[${mmss(line.start)}] ${label}: ${line.text}`;
    })
    .join('\n');

  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      temperature: 0.2,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content:
            'You turn meeting transcripts into notes. Reply with JSON only, shaped exactly like ' +
            '{"title": string, "summary": string[], "decisions": string[], "actions": string[]}. ' +
            'The title is at most six words. The summary is 3 to 5 sentences describing what was discussed and why. ' +
            'Decisions are only things the group explicitly settled. Actions are concrete follow-ups; include the owner when the transcript says who. ' +
            'Never invent details that are not in the transcript. Use empty arrays when nothing was decided or agreed.',
        },
        { role: 'user', content: `Transcript:\n${transcript}` },
      ],
    }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    throw new Error(`Summary request failed (${response.status})`);
  }

  const data = (await response.json()) as { choices?: { message?: { content?: string } }[] };
  const content = data.choices?.[0]?.message?.content;
  if (!content) return null;

  const parsed = JSON.parse(content) as Record<string, unknown>;
  const summary = asStringArray(parsed.summary, 5);
  if (summary.length === 0) return null;

  const title = typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim().slice(0, 80) : 'Meeting notes';

  return {
    title,
    summary,
    decisions: asStringArray(parsed.decisions, 6),
    actions: asStringArray(parsed.actions, 8),
  };
}

export async function buildNotes(lines: TranscriptLine[]): Promise<SummaryResult> {
  if (process.env.OPENAI_API_KEY) {
    try {
      const drafted = await llmNotes(lines);
      if (drafted) return { ...drafted, summarySource: 'llm' };
    } catch (error) {
      console.warn('[vinxa] LLM summary failed, using local summarizer:', error instanceof Error ? error.message : error);
    }
  }
  return { ...heuristicNotes(lines), summarySource: 'heuristic' };
}
