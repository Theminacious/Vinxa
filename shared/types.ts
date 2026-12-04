export type Speaker = 'you' | 'guest';

export type TranscriptLine = {
  id: string;
  speaker: Speaker;
  /**
   * Diarization index for microphone audio. Present only when Deepgram heard
   * more than one voice on the mic; the UI turns it into "Speaker 1", "Speaker 2".
   */
  sid?: number;
  text: string;
  /** Seconds from the start of the recording. */
  start: number;
};

export type MeetingSources = { mic: boolean; tab: boolean };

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
  actions: string[];
  lines: TranscriptLine[];
  summarySource: 'llm' | 'heuristic';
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
  preview: string;
  /** Text around the first keyword hit, or null when not searching. */
  snippet: string | null;
  matches: number;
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
};
