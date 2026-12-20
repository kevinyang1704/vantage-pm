/**
 * ViewStateCoalescer (Story 2.5 Task 2, AD-5).
 *
 * Coalesces high-frequency view-state patches after 250ms idle, merges
 * disjoint fields, applies last-write-wins per field, and retries on stale base.
 */

import {
  applyViewStatePatch,
  type ViewId,
  type ViewStatePatch,
  type ViewStateSnapshot,
} from '../../contracts/view-state';
import type {
  InteractionStatePort,
  PutViewStateResult,
} from './interaction-state.port';

/**
 * Outcome of `ViewStateCoalescer.flushAndSettle`: `ok` only once the key has no
 * pending edit and no write still awaiting the port.
 */
export type FlushSettleResult =
  | Readonly<{ ok: true }>
  | Readonly<{ ok: false; cause: string }>;

/**
 * Internal outcome of one flush: the port result (`null` when nothing was
 * pending) plus whether the flush left unsuperseded edits queued. `flushAndSettle`
 * only treats a non-`Applied` flush as blocking when it actually retained work.
 */
type FlushOutcome = Readonly<{ result: PutViewStateResult | null; retained: boolean }>;

/** Human-readable cause for a write that did not persist. */
function settleCause(res: PutViewStateResult): string {
  return res.kind === 'Failed' ? res.cause : 'View state write conflicted with a newer revision.';
}

/** A newer-schema refusal is terminal: never retried, tracked in `terminalFailures`. */
function isTerminalRefusal(res: PutViewStateResult): boolean {
  return res.kind === 'Failed' && res.code === 'UNSUPPORTED_NEWER_SCHEMA';
}

export class ViewStateCoalescer {
  private readonly pendingPatches = new Map<string, ViewStatePatch>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly snapshots = new Map<string, ViewStateSnapshot>();
  /** Consecutive transient-failure retries per key (bounded; Story 25.3 AC 25.3-1). */
  private readonly retryCounts = new Map<string, number>();
  /** Keys with a flush currently awaiting the port, so a concurrent submit does not reset the budget. */
  private readonly inFlight = new Set<string>();
  /** Outstanding flushes per key plus the promises, so a restore can drain overlapping writes. */
  private readonly inFlightCounts = new Map<string, number>();
  private readonly inFlightPromises = new Set<Promise<unknown>>();
  /** Per-key flush promises, so a caller can join a write `flush()` already started. */
  private readonly inFlightByKey = new Map<string, Set<Promise<FlushOutcome>>>();
  private readonly suspendedTimers = new Set<string>(); // Timers disarmed by `suspend()`, re-armed by `resume()`.
  private readonly fieldGens = new Map<string, Map<string, number>>(); // Newest submit generation per key+field.
  /** Newest `flushGen` whose write actually landed (`Applied`) per key+field. */
  private readonly appliedFieldGens = new Map<string, Map<string, number>>();
  /**
   * Unsuperseded terminal `UNSUPPORTED_NEWER_SCHEMA` refusals per key: the fields
   * whose write never persisted. Such a refusal is never retried, so it is kept
   * here until a superseding `Applied` write covers those fields (or the store
   * is discarded); otherwise a background flush could fail unnoticed and a
   * later settle would report success over stale persisted bounds.
   */
  private readonly terminalFailures = new Map<string, { cause: string; fieldGens: Map<string, number> }>();
  private nextGen = 0; private suspended = false;

  constructor(
    private readonly port: InteractionStatePort,
    private readonly idleDelayMs: number = 250,
    private readonly maxRetries: number = 3,
  ) {}

  private key(projectId: string, viewId: ViewId): string {
    return `${projectId}:${viewId}`;
  }

  setSnapshot(snapshot: ViewStateSnapshot): void {
    this.snapshots.set(this.key(snapshot.projectId, snapshot.viewId), snapshot);
  }

  getSnapshot(projectId: string, viewId: ViewId): ViewStateSnapshot | undefined {
    const k = this.key(projectId, viewId);
    const snap = this.snapshots.get(k);
    if (!snap) return undefined;
    const pending = this.pendingPatches.get(k);
    if (!pending) return snap;
    return Object.freeze({
      ...snap,
      fields: applyViewStatePatch(snap.fields, pending),
    });
  }

  submitPatch(
    projectId: string,
    viewId: ViewId,
    patch: ViewStatePatch,
  ): void {
    if (this.suspended) return;
    const k = this.key(projectId, viewId);
    const gens = this.fieldGens.get(k) ?? new Map<string, number>();
    this.fieldGens.set(k, gens);
    for (const [field, value] of Object.entries(patch)) if (value !== undefined) gens.set(field, ++this.nextGen);
    const existing = this.pendingPatches.get(k) ?? {};
    const merged: ViewStatePatch = Object.freeze({
      ...existing,
      ...patch,
    });
    this.pendingPatches.set(k, merged);
    // A fresh user-initiated edit re-arms the retry budget, so a past burst of
    // failures cannot permanently reduce a later distinct edit to one attempt.
    // Only when no flush is in flight for the key: a submit during a flush is
    // the same in-progress edit and must not defeat the retry bound.
    if (!this.inFlight.has(k)) this.retryCounts.delete(k);

    const existingTimer = this.timers.get(k);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }

    const timer = setTimeout(() => {
      void this.flush(projectId, viewId);
    }, this.idleDelayMs);

    this.timers.set(k, timer);
  }

  flush(projectId: string, viewId: ViewId): Promise<PutViewStateResult | null> {
    if (this.suspended) return Promise.resolve(null);
    return this.startFlush(projectId, viewId).then((outcome) => outcome.result);
  }

  /** Starts one flush and registers it so a restore or a settle can drain it. */
  private startFlush(projectId: string, viewId: ViewId): Promise<FlushOutcome> {
    const k = this.key(projectId, viewId);
    const p = this.flushInner(projectId, viewId); this.inFlightPromises.add(p);
    const byKey = this.inFlightByKey.get(k) ?? new Set<Promise<FlushOutcome>>();
    this.inFlightByKey.set(k, byKey);
    byKey.add(p);
    void p.finally(() => {
      this.inFlightPromises.delete(p);
      const current = this.inFlightByKey.get(k);
      if (!current) return;
      current.delete(p);
      if (current.size === 0) this.inFlightByKey.delete(k);
    });
    return p;
  }

  /**
   * Flush this key's pending edits and join any write already awaiting the port,
   * reporting a persistence failure instead of resolving as if it succeeded.
   *
   * An export reads its scope back from the repository, so it may only trust
   * that read once this resolves `ok`. `flush()` keeps its existing semantics:
   * it stays fire-and-forget and resolves `null` when no patch was pending.
   */
  async flushAndSettle(projectId: string, viewId: ViewId): Promise<FlushSettleResult> {
    const suspended = (): FlushSettleResult => Object.freeze({
      ok: false as const,
      cause: 'View state persistence is temporarily suspended.',
    });
    const k = this.key(projectId, viewId);
    if (this.suspended) return suspended();

    // Promises this call has already joined: a flush removes itself from the
    // per-key set in its own `finally`, so re-awaiting a settled one must never
    // spin the loop.
    const awaited = new Set<Promise<FlushOutcome>>();
    while (this.pendingPatches.has(k) || (this.inFlightByKey.get(k)?.size ?? 0) > 0) {
      if (this.suspended) return suspended();
      if (this.pendingPatches.has(k)) {
        const p = this.startFlush(projectId, viewId);
        awaited.add(p);
        const { result: res, retained } = await p;
        // `suspend()` may have begun while this write was awaited.
        if (this.suspended) return suspended();
        // Only a flush that retained unsuperseded edits can block: a superseded
        // flush (`retained === false`) leaves whatever is still pending to a
        // newer submit, and `terminalFailures` decides after the loop.
        if (retained && res && res.kind !== 'Applied' && this.pendingPatches.has(k)) {
          return Object.freeze({ ok: false as const, cause: settleCause(res) });
        }
        continue;
      }

      const inFlight = [...(this.inFlightByKey.get(k) ?? [])].filter((p) => !awaited.has(p));
      if (inFlight.length === 0) break;
      for (const p of inFlight) awaited.add(p);
      const outcomes = await Promise.all(inFlight);
      // `suspend()` may have begun while these writes were awaited.
      if (this.suspended) return suspended();
      let cause: string | null = null;
      for (const { result: res, retained } of outcomes) {
        // Only a retryable failure that retained edits can block; a terminal
        // refusal is reported from `terminalFailures` after the loop.
        if (!retained || !res || res.kind === 'Applied') continue;
        cause = settleCause(res);
      }
      // A failure only blocks once its retained edits are still queued: an
      // older overlapping write that a newer `Applied` write superseded left
      // nothing to persist.
      if (cause !== null && this.pendingPatches.has(k)) {
        return Object.freeze({ ok: false as const, cause });
      }
    }
    if (this.suspended) return suspended();
    // A background flush may have already failed terminally (and cleaned up its
    // promise) before this settle started: nothing is pending, but the persisted
    // fields are stale, so success would be a lie.
    const terminal = this.terminalFailures.get(k);
    if (terminal) return Object.freeze({ ok: false as const, cause: terminal.cause });
    return Object.freeze({ ok: true as const });
  }

  /** Records the fields an `Applied` write landed, clearing superseded refusals. */
  private recordAppliedFields(k: string, patch: ViewStatePatch, flushGen: number): void {
    const gens = this.appliedFieldGens.get(k) ?? new Map<string, number>();
    this.appliedFieldGens.set(k, gens);
    const terminal = this.terminalFailures.get(k);
    for (const [field, value] of Object.entries(patch)) {
      if (value === undefined) continue;
      gens.set(field, Math.max(gens.get(field) ?? 0, flushGen));
      if (terminal && (terminal.fieldGens.get(field) ?? flushGen + 1) <= flushGen) {
        terminal.fieldGens.delete(field);
      }
    }
    if (terminal && terminal.fieldGens.size === 0) this.terminalFailures.delete(k);
  }

  /** Retains a terminal newer-schema refusal for the fields it never persisted. */
  private recordTerminalFailure(
    k: string,
    patch: ViewStatePatch,
    flushGen: number,
    cause: string,
  ): void {
    const terminal = this.terminalFailures.get(k) ?? { cause, fieldGens: new Map<string, number>() };
    for (const [field, value] of Object.entries(patch)) {
      if (value === undefined) continue;
      // Recovered by an `Applied` write that already outran this attempt.
      if ((this.appliedFieldGens.get(k)?.get(field) ?? 0) >= flushGen) continue;
      terminal.fieldGens.set(field, Math.max(terminal.fieldGens.get(field) ?? 0, flushGen));
    }
    if (terminal.fieldGens.size === 0) {
      this.terminalFailures.delete(k);
      return;
    }
    terminal.cause = cause;
    this.terminalFailures.set(k, terminal);
  }

  private unsuperseded(k: string, patch: ViewStatePatch, flushGen: number): ViewStatePatch {
    const keep: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(patch)) if (value !== undefined && (this.fieldGens.get(k)?.get(field) ?? 0) <= flushGen) keep[field] = value;
    return Object.freeze(keep as ViewStatePatch);
  }

  /** Adopts a returned snapshot unless the cached one is already at a newer revision. */
  private adoptSnapshot(k: string, snap: ViewStateSnapshot): void {
    const cur = this.snapshots.get(k);
    if (!cur || snap.viewStateRevision >= cur.viewStateRevision) this.snapshots.set(k, snap);
  }

  private async flushInner(projectId: string, viewId: ViewId): Promise<FlushOutcome> {
    const k = this.key(projectId, viewId);
    const timer = this.timers.get(k);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(k);
    }

    const patch = this.pendingPatches.get(k);
    if (!patch) return { result: null, retained: false };
    this.pendingPatches.delete(k);
    const flushGen = this.nextGen; // Any later submit outranks every field this flush sends.
    /** The fields this flush's last write actually sent, for post-call bookkeeping. */
    let sentPatch = patch;

    const currentSnapshot = this.snapshots.get(k);
    const baseRevision = currentSnapshot?.viewStateRevision ?? 0;

    this.inFlightCounts.set(k, (this.inFlightCounts.get(k) ?? 0) + 1);
    this.inFlight.add(k);
    let res: PutViewStateResult;
    try {
      res = await this.port.putViewState(projectId, viewId, baseRevision, patch);

      if (res.kind === 'StaleBase' && !this.suspended) {
        // Reapply only the fields no newer submit superseded, once, onto the
        // latest snapshot: replaying a superseded field would overwrite the
        // newer value that superseded it.
        this.adoptSnapshot(k, res.snapshot);
        const rebasePatch = this.unsuperseded(k, patch, flushGen);
        sentPatch = rebasePatch;
        if (Object.keys(rebasePatch).length > 0) {
          const rebaseRevision =
            this.snapshots.get(k)?.viewStateRevision ?? res.snapshot.viewStateRevision;
          res = await this.port.putViewState(projectId, viewId, rebaseRevision, rebasePatch);
        }
      }
    } catch (err) {
      // A rejecting port (the contract permits it) must not silently discard
      // the edit: model it as a transient failure so the retention/retry path
      // below runs (AC 25.3-1).
      res = Object.freeze({
        kind: 'Failed' as const,
        code: 'FAILED',
        cause: err instanceof Error ? err.message : 'View state write failed.',
        snapshot: null,
      });
    } finally {
      const remaining = (this.inFlightCounts.get(k) ?? 1) - 1;
      if (remaining > 0) this.inFlightCounts.set(k, remaining);
      else { this.inFlightCounts.delete(k); this.inFlight.delete(k); }
    }

    // Story 25.3 AC 25.3-1/-3: a failure or a second stale base must not silently
    // discard the user's latest edit. Re-merge the patch back into the pending
    // set so a later submit/flush retries it; last-write-wins preserves any
    // newer fields written while the flush was in flight. A terminal
    // newer-schema refusal (`UNSUPPORTED_NEWER_SCHEMA`) is never retried (that
    // would be futile), so it is recorded per field instead: `flushAndSettle`
    // must not report success while the persisted bounds never landed.
    if (res.kind === 'Applied') {
      this.adoptSnapshot(k, res.snapshot);
      this.recordAppliedFields(k, sentPatch, flushGen);
      this.retryCounts.delete(k);
      return { result: res, retained: false };
    }

    // A terminal newer-schema refusal is never retried, but it must not vanish:
    // `flushAndSettle` reports it over the persisted bounds that never landed.
    if (res.kind === 'Failed' && isTerminalRefusal(res)) {
      this.recordTerminalFailure(k, sentPatch, flushGen, res.cause);
      return { result: res, retained: false };
    }

    // Every other outcome (a transient failure or a second stale base) is retryable.
    if (res.kind === 'StaleBase' || res.kind === 'Failed') {
      // Adopt the newest snapshot a second StaleBase returned, so the retry
      // starts from the current revision rather than the first rebased one.
      if (res.kind === 'StaleBase') this.adoptSnapshot(k, res.snapshot);
      // Retain only fields no newer submit superseded, so overlapping older flushes cannot replay over a commit.
      const retain = this.unsuperseded(k, sentPatch, flushGen);
      if (Object.keys(retain).length === 0) return { result: res, retained: false };
      const newer = this.pendingPatches.get(k) ?? {};
      this.pendingPatches.set(k, Object.freeze({ ...retain, ...newer }));
      // While suspended, retain the edit; `resume()` re-arms it, `discardState()` drops it.
      if (this.suspended) {
        if ((this.retryCounts.get(k) ?? 0) < this.maxRetries) this.suspendedTimers.add(k);
        return { result: res, retained: true };
      }
      // Retry automatically, but bound the attempts so a persistent failure
      // does not spin forever. Once the budget is spent the patch stays
      // pending (still reflected by getSnapshot) and the next user edit
      // re-arms the budget (submitPatch clears retryCounts).
      const retries = (this.retryCounts.get(k) ?? 0) + 1;
      if (retries <= this.maxRetries) {
        this.retryCounts.set(k, retries);
        // Replace any timer a concurrent submit armed, so only one retry is
        // scheduled for this key.
        const existingTimer = this.timers.get(k);
        if (existingTimer) clearTimeout(existingTimer);
        const retryTimer = setTimeout(() => {
          void this.flush(projectId, viewId);
        }, this.idleDelayMs);
        this.timers.set(k, retryTimer);
      }
      return { result: res, retained: true };
    }

    return { result: res, retained: false };
  }

  /** Restore quiesce: disarm timers and drain in-flight writes without dropping state, so a refused restore resumes. */
  async suspend(): Promise<void> {
    this.suspended = true;
    for (const [k, timer] of this.timers) { clearTimeout(timer); this.suspendedTimers.add(k); }
    this.timers.clear();
    while (this.inFlightPromises.size > 0) await Promise.allSettled([...this.inFlightPromises]);
  }

  /** Drops every queued and cached edit; only after the swap replaced the store. */
  discardState(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear(); this.suspendedTimers.clear(); this.pendingPatches.clear();
    this.retryCounts.clear(); this.snapshots.clear(); this.fieldGens.clear();
    this.appliedFieldGens.clear(); this.terminalFailures.clear();
  }

  /** Un-suspends after a refused restore, re-arming any edit that was held. */
  resume(): void {
    this.suspended = false;
    for (const k of this.suspendedTimers) {
      const separator = k.lastIndexOf(':');
      if (!this.pendingPatches.has(k) || this.timers.has(k) || separator <= 0) continue;
      const projectId = k.slice(0, separator);
      this.timers.set(k, setTimeout(() => { void this.flush(projectId, k.slice(separator + 1) as ViewId); }, this.idleDelayMs));
    }
    this.suspendedTimers.clear();
  }
}
