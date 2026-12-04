export type Channel = 'you' | 'guest';

export type TranscriptLine = {
  id: string;
  /** Which audio source the line came from. Not the same thing as its speaker. */
  speaker: Channel;
  /**
   * Provider diarization index within its own stream. Present when the engine
   * separated voices; a number alone is never turned into a person's name.
   */
  sid?: number;
  /** Stable meeting-wide identity, e.g. "mic-0", "tab-2". */
  speakerId?: string;
  text: string;
  /** Seconds from the start of the recording. */
  start: number;
  /**
   * Set when a second engine re-transcribed this line's audio. The speaker id,
   * source and timestamp still come from the diarizing engine.
   */
  textSource?: 'gnani';
};

export type MeetingSources = { mic: boolean; tab: boolean };

export type SpeakerSource = 'mic' | 'tab' | 'unknown';

/**
 * A person (or at least a consistent voice) in the meeting. `diarized` says the
 * engine actually separated this voice from others in the same stream; a source
 * label like "Guest" is not evidence of a distinct speaker.
 */
export type Speaker = {
  id: string;
  name: string;
  source: SpeakerSource;
  diarized: boolean;
  /** Someone typed this name, so re-derivation must never overwrite it. */
  isNamed: boolean;
};

/** Remembered so a merge can be undone without guessing. */
export type SpeakerMerge = {
  id: string;
  from: Speaker;
  intoId: string;
  lineIds: string[];
  at: number;
};

export type TaskStatus = 'pending' | 'progress' | 'done';

/**
 * An action item turned into something that can be tracked after the meeting:
 * who owns it, when it is due, and where it stands.
 */
export type ActionTask = {
  id: string;
  text: string;
  /** Named person, or null when the transcript never said who. */
  owner: string | null;
  /** The due date as it was said ("Friday", "October 14"), or null. */
  due: string | null;
  status: TaskStatus;
};

export type SttEngine = 'deepgram' | 'assemblyai' | 'local' | 'browser' | 'demo';

export type MeetingNotes = {
  id: string;
  title: string;
  createdAt: number;
  durationSec: number;
  sources: MeetingSources;
  engine: SttEngine;
  summary: string[];
  decisions: string[];
  tasks: ActionTask[];
  speakers: Speaker[];
  merges?: SpeakerMerge[];
  lines: TranscriptLine[];
  summarySource: 'llm' | 'heuristic';
};

/**
 * A recording in progress, saved line by line so a crash cannot take the whole
 * transcript with it. Only the transcript is stored — never audio.
 */
export type RecordingSession = {
  id: string;
  startedAt: number;
  updatedAt: number;
  /** Lines saved so far. */
  lineCount: number;
  /** First saved line, so the recovery prompt can identify the meeting. */
  preview: string;
  durationSec: number;
  sources: MeetingSources;
  engine: SttEngine;
  /** Set once the notes exist, so a retried finalize returns the same note. */
  noteId: string | null;
};

/** One row in the archive / search results. */
export type NoteSummary = {
  id: string;
  title: string;
  createdAt: number;
  durationSec: number;
  engine: SttEngine;
  sources: MeetingSources;
  lineCount: number;
  decisionCount: number;
  actionCount: number;
  speakerCount: number;
  doneCount: number;
  preview: string;
  /** Text around the first keyword hit, or null when not searching. */
  snippet: string | null;
  matches: number;
};

/**
 * Gnani Prisma v3.0 is used for Hinglish text only. Streaming has no speaker
 * labels, so it never replaces the diarizing engine — it only rewrites text on
 * a line whose speaker Deepgram already established.
 */
export type HinglishConfig = {
  available: boolean;
  model: string;
  format: 'codemix' | 'transliterate';
  languages: string;
  sources: ('mic' | 'tab')[];
};

export type AppConfig = {
  /**
   * The engine the app will use first. A cloud key is only reported here after
   * the server has checked it; otherwise the on-device model wins.
   */
  stt: 'deepgram' | 'assemblyai' | 'local' | 'none';
  /** whisper.cpp is installed with a model, so tab audio can be transcribed keylessly. */
  local: boolean;
  llm: boolean;
  /** Present when the server knows how to relay Gnani Prisma v3.0. */
  hinglish: HinglishConfig;
};
