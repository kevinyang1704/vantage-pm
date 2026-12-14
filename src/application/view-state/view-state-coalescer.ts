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
  private readonly suspendedTimers = new Set<string>(); // Timers disarmed by `suspend()`, re-armed by `resume()`.
  private readonly fieldGens = new Map<string, Map<string, number>>(); // Newest submit generation per key+field.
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
    const p = this.flushInner(projectId, viewId); this.inFlightPromises.add(p);
    void p.finally(() => { this.inFlightPromises.delete(p); });
    return p;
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

  private async flushInner(projectId: string, viewId: ViewId): Promise<PutViewStateResult | null> {
    const k = this.key(projectId, viewId);
    const timer = this.timers.get(k);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(k);
    }

    const patch = this.pendingPatches.get(k);
    if (!patch) return null;
    this.pendingPatches.delete(k);
    const flushGen = this.nextGen; // Any later submit outranks every field this flush sends.

    const currentSnapshot = this.snapshots.get(k);
    const baseRevision = currentSnapshot?.viewStateRevision ?? 0;

    this.inFlightCounts.set(k, (this.inFlightCounts.get(k) ?? 0) + 1);
    this.inFlight.add(k);
    let res: PutViewStateResult;
    try {
      res = await this.port.putViewState(projectId, viewId, baseRevision, patch);

      if (res.kind === 'StaleBase' && !this.suspended) {
        // Reapply the pending patch once onto the latest snapshot.
        this.adoptSnapshot(k, res.snapshot);
        res = await this.port.putViewState(
          projectId,
          viewId,
          res.snapshot.viewStateRevision,
          patch,
        );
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
    // newer-schema refusal (`UNSUPPORTED_NEWER_SCHEMA`) is NOT retained — that
    // path is already surfaced by the caller and retrying would be futile.
    if (res.kind === 'Applied') {
      this.adoptSnapshot(k, res.snapshot);
      this.retryCounts.delete(k);
      return res;
    }

    const retryable = res.kind === 'StaleBase' || (res.kind === 'Failed' && res.code !== 'UNSUPPORTED_NEWER_SCHEMA');
    if (retryable) {
      // Adopt the newest snapshot a second StaleBase returned, so the retry
      // starts from the current revision rather than the first rebased one.
      if (res.kind === 'StaleBase') this.adoptSnapshot(k, res.snapshot);
      // Retain only fields no newer submit superseded, so overlapping older flushes cannot replay over a commit.
      const retain = this.unsuperseded(k, patch, flushGen);
      if (Object.keys(retain).length === 0) return res;
      const newer = this.pendingPatches.get(k) ?? {};
      this.pendingPatches.set(k, Object.freeze({ ...retain, ...newer }));
      // While suspended, retain the edit; `resume()` re-arms it, `discardState()` drops it.
      if (this.suspended) {
        if ((this.retryCounts.get(k) ?? 0) < this.maxRetries) this.suspendedTimers.add(k);
        return res;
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
    }

    return res;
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
