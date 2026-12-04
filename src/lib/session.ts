import type { MeetingNotes, MeetingSources, SttEngine, TranscriptLine } from '../../shared/types';

export type SaveState = 'saved' | 'saving' | 'unsaved';

export type SessionMeta = {
  durationSec: number;
  sources: MeetingSources;
  engine: SttEngine;
};

type QueuedLine = TranscriptLine & { ord: number };

/** Lines per request: small enough to land during a sentence, big enough to be cheap. */
const BATCH = 40;
/** Wait this long after the last line before sending, so a fast talker is batched. */
const DEBOUNCE_MS = 700;
const MAX_BACKOFF_MS = 8000;

/**
 * Writes finalized transcript lines to the server while the call is running.
 *
 * The server keys lines by their client id, so a retried batch is ignored rather
 * than duplicated; `ord` travels with each line, so a batch that arrives late is
 * still read back in the order it was spoken. Nothing is dropped on failure: the
 * unsaved lines stay queued, retry with backoff, and are reported to the caller
 * so the UI can say the transcript is not safe yet.
 */
export class TranscriptSession {
  private pending: QueuedLine[] = [];
  private ord = 0;
  private timer: number | null = null;
  /** Serializes writes so two flushes can never send the same batch twice. */
  private queue: Promise<boolean> = Promise.resolve(true);
  private backoff = 600;
  private closed = false;
  private readonly startedAt = Date.now();

  constructor(
    readonly id: string,
    private readonly meta: () => SessionMeta,
    private readonly onState: (state: SaveState, pending: number) => void,
  ) {
    window.addEventListener('pagehide', this.onPageHide);
  }

  /** Register the session up front; appends create it server-side as well. */
  async create(): Promise<void> {
    try {
      await fetch('/api/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: this.id, startedAt: this.startedAt, ...this.meta() }),
      });
    } catch {
      // Not fatal: the first append creates the session on the server.
    }
  }

  add(line: TranscriptLine): void {
    if (this.closed) return;
    this.pending.push({ ...line, ord: this.ord++ });
    if (this.pending.length >= BATCH) {
      void this.flush();
      return;
    }
    this.schedule();
  }

  private schedule(delay = DEBOUNCE_MS): void {
    if (this.closed || this.timer !== null) return;
    this.timer = window.setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, delay);
  }

  private scheduleRetry(): void {
    if (this.closed || this.timer !== null) return;
    const wait = this.backoff;
    this.backoff = Math.min(MAX_BACKOFF_MS, Math.round(this.backoff * 1.8));
    this.timer = window.setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, wait);
  }

  flush(): Promise<boolean> {
    this.queue = this.queue.then(() => this.drain()).catch(() => false);
    return this.queue;
  }

  private async drain(): Promise<boolean> {
    if (this.pending.length === 0) {
      this.onState('saved', 0);
      return true;
    }

    const batch = this.pending.slice(0, BATCH);
    this.onState('saving', this.pending.length);

    try {
      const response = await fetch(`/api/sessions/${this.id}/lines`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ lines: batch, startedAt: this.startedAt, ...this.meta() }),
      });
      if (!response.ok) throw new Error(`append failed (${response.status})`);

      const sent = new Set(batch.map((line) => line.id));
      this.pending = this.pending.filter((line) => !sent.has(line.id));
      this.backoff = 600;
      this.onState(this.pending.length === 0 ? 'saved' : 'unsaved', this.pending.length);
      if (this.pending.length > 0 && !this.closed) this.schedule(120);
      return this.pending.length === 0;
    } catch {
      this.onState('unsaved', this.pending.length);
      this.scheduleRetry();
      return false;
    }
  }

  /** Used by Stop: push everything queued, retrying a few times before giving up. */
  async settle(attempts = 6): Promise<boolean> {
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
    for (let attempt = 0; attempt < attempts; attempt++) {
      await this.flush();
      if (this.pending.length === 0) return true;
      await new Promise((resolve) => setTimeout(resolve, 350 * (attempt + 1)));
    }
    return this.pending.length === 0;
  }

  /** Notes are built from what the server stored, never from this tab's copy. */
  async finalize(durationSec: number, sources: MeetingSources, engine: SttEngine): Promise<MeetingNotes> {
    const response = await fetch(`/api/sessions/${this.id}/finalize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ durationSec, sources, engine }),
    });
    if (!response.ok) {
      const detail = (await response.json().catch(() => null)) as { error?: string } | null;
      throw new Error(detail?.error ?? 'Could not write the notes.');
    }
    return (await response.json()) as MeetingNotes;
  }

  /** A deliberate discard: the user pressed Discard, so the saved lines go too. */
  async discard(): Promise<void> {
    this.close();
    try {
      await fetch(`/api/sessions/${this.id}`, { method: 'DELETE' });
    } catch {
      /* nothing left to discard */
    }
  }

  close(): void {
    this.closed = true;
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
    window.removeEventListener('pagehide', this.onPageHide);
  }

  /** Last chance before the tab goes away: hand the queue straight to the server. */
  private onPageHide = (): void => {
    if (this.pending.length === 0) return;
    const body = JSON.stringify({ lines: this.pending, startedAt: this.startedAt, ...this.meta() });
    try {
      navigator.sendBeacon(`/api/sessions/${this.id}/lines`, new Blob([body], { type: 'application/json' }));
    } catch {
      /* the previous batches are already saved */
    }
  };
}
