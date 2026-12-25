/**
 * Idea Pad save lane.
 *
 * Edits are saved shortly after they happen, one write at a time, each over
 * the revision this window last saw. If another window saved first, nothing is
 * overwritten: the pad reports a conflict and waits for a choice.
 */

import type { IdeaPadRecord, IdeaPadSaveResult } from '../../contracts/idea-pad';
import { parseIdeaPad, serializeIdeaPad, type IdeaPadDocument } from '../../domain/idea-pad';

export interface IdeaPadPort {
  readonly query: (projectId: string) => Promise<IdeaPadRecord>;
  readonly save: (projectId: string, baseRevision: number, documentJson: string) => Promise<IdeaPadSaveResult>;
}

export type IdeaPadStatus = 'saved' | 'saving' | 'failed' | 'conflict';

interface Session {
  revision: number;
  /** The newest edit not yet stored. */
  pending: IdeaPadDocument | null;
  conflict: IdeaPadRecord | null;
  status: IdeaPadStatus;
  timer: ReturnType<typeof setTimeout> | null;
  running: Promise<void> | null;
}

export const IDEA_PAD_SAVE_DELAY_MS = 300;

export class IdeaPadStore {
  readonly #port: IdeaPadPort;
  readonly #delayMs: number;
  readonly #sessions = new Map<string, Session>();
  readonly #listeners = new Set<() => void>();

  constructor(port: IdeaPadPort, delayMs: number = IDEA_PAD_SAVE_DELAY_MS) {
    this.#port = port;
    this.#delayMs = delayMs;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  status(projectId: string): IdeaPadStatus {
    return this.#sessions.get(projectId)?.status ?? 'saved';
  }

  hasPending(): boolean {
    return [...this.#sessions.values()].some((s) => s.pending !== null || s.running !== null);
  }

  /** Reads the pad, finishing this window's own unsaved edits first. */
  async open(projectId: string): Promise<IdeaPadDocument> {
    await this.flush(projectId);
    const unsaved = this.#sessions.get(projectId)?.pending;
    if (unsaved) return unsaved;
    const record = await this.#port.query(projectId);
    const pad = parseIdeaPad(record.documentJson);
    // An edit made while the read was under way stays the newest version.
    const during = this.#sessions.get(projectId);
    if (during?.pending) return during.pending;
    this.#sessions.set(projectId, { revision: record.revision, pending: null, conflict: null, status: 'saved', timer: null, running: null });
    this.#notify();
    return pad;
  }

  /** Queues the document to be saved. Only an opened pad can be saved. */
  save(projectId: string, pad: IdeaPadDocument): void {
    const session = this.#sessions.get(projectId);
    if (!session) throw new Error('IDEA_PAD_NOT_OPEN');
    session.pending = pad;
    if (session.conflict) return;
    this.#setStatus(session, 'saving');
    if (session.timer !== null) clearTimeout(session.timer);
    session.timer = setTimeout(() => void this.flush(projectId), this.#delayMs);
  }

  /** Writes everything queued now. Never rejects: a failure is a status. */
  async flush(projectId: string): Promise<void> {
    const session = this.#sessions.get(projectId);
    if (!session) return;
    if (session.timer !== null) clearTimeout(session.timer);
    session.timer = null;
    session.running ??= this.#drain(projectId, session).finally(() => {
      session.running = null;
    });
    await session.running;
  }

  async #drain(projectId: string, session: Session): Promise<void> {
    while (session.pending && !session.conflict) {
      const pad = session.pending;
      this.#setStatus(session, 'saving');
      let result: IdeaPadSaveResult;
      try {
        result = await this.#port.save(projectId, session.revision, serializeIdeaPad(pad));
      } catch (error) {
        console.error('[idea-pad] save failed', error);
        this.#setStatus(session, 'failed');
        return;
      }
      if (result.kind === 'Stale') {
        session.conflict = result.current;
        this.#setStatus(session, 'conflict');
        return;
      }
      session.revision = result.revision;
      if (session.pending === pad) session.pending = null;
    }
    if (!session.conflict) this.#setStatus(session, 'saved');
  }

  /** Conflict choice: replace the other window's version with this one. */
  async keepMine(projectId: string): Promise<void> {
    const session = this.#sessions.get(projectId);
    if (!session?.conflict) return;
    session.revision = session.conflict.revision;
    session.conflict = null;
    await this.flush(projectId);
  }

  /** Conflict choice: drop this window's unsaved edits and take the other version. */
  async takeTheirs(projectId: string): Promise<IdeaPadDocument> {
    this.discard(projectId);
    return this.open(projectId);
  }

  /** Forgets unsaved edits, for when the stored project was replaced underneath them. */
  discard(projectId: string): void {
    const session = this.#sessions.get(projectId);
    if (!session) return;
    if (session.timer !== null) clearTimeout(session.timer);
    session.pending = null;
    this.#sessions.delete(projectId);
  }

  discardAll(): void {
    for (const projectId of [...this.#sessions.keys()]) this.discard(projectId);
  }

  #setStatus(session: Session, status: IdeaPadStatus): void {
    if (session.status === status) return;
    session.status = status;
    this.#notify();
  }

  #notify(): void {
    for (const listener of this.#listeners) listener();
  }
}
