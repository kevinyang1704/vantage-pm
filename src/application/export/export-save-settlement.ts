/**
 * Settle in-flight brief saves and queued commands before an export captures
 * its snapshot (BF-a6189eaf).
 *
 * A brief save lives outside the command queue until its command is dispatched
 * and the refreshed read model is applied, so "queue settled" alone does not
 * mean the latest brief is in the model. This helper waits for both, then
 * calls `capture` synchronously in the same continuation as the final check:
 * no await sits between "nothing is pending" and the snapshot read, so a save
 * can't slip in between them.
 *
 * A save that starts after the capture belongs to a later export: the export
 * reflects the project as it stood when it was captured.
 *
 * Pure orchestration: no I/O of its own, no clock read. The caller supplies
 * the pending-save registry, the queue probe and the poll wait.
 */

export interface PendingSaveRegistry {
  readonly size: number;
  values(): Iterable<{ readonly completion: Promise<unknown> }>;
}

/**
 * A live view of one project's entries in a pending-save map keyed
 * `${projectId}:${nodeId}`. It is re-read on every check, so a save that
 * starts during settlement is seen, and another project's save (even a stuck
 * one) never holds up this project's export.
 */
export function projectPendingSaves<S extends { readonly completion: Promise<unknown> }>(
  registry: ReadonlyMap<string, S>,
  projectId: string,
): PendingSaveRegistry {
  const prefix = `${projectId}:`;
  const entries = (): S[] => [...registry].filter(([key]) => key.startsWith(prefix)).map(([, save]) => save);
  return Object.freeze({
    get size(): number {
      return entries().length;
    },
    values: (): Iterable<S> => entries(),
  });
}

export interface SettleBeforeCaptureInput<T> {
  readonly pendingSaves: PendingSaveRegistry;
  readonly isQueueSettled: () => boolean;
  /** Waits one poll interval while saves or the command queue drain. */
  readonly waitPoll: () => Promise<void>;
  /**
   * Most poll intervals to spend before giving up. Saves and the queue share
   * the budget, so a save that never settles blocks the export instead of
   * leaving it waiting forever.
   */
  readonly maxPolls: number;
  /** Reads the snapshot; runs synchronously right after the final check. */
  readonly capture: () => T;
}

export type SettleBeforeCaptureResult<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; reason: 'SaveNotSettled' | 'QueueNotSettled' }>;

export async function settleBeforeCapture<T>(
  input: SettleBeforeCaptureInput<T>,
): Promise<SettleBeforeCaptureResult<T>> {
  let polls = 0;
  for (;;) {
    if (input.pendingSaves.size > 0) {
      if (polls >= input.maxPolls) {
        return Object.freeze({ ok: false as const, reason: 'SaveNotSettled' as const });
      }
      polls += 1;
      // allSettled: a failed save is already reported by its own handler and
      // leaves the model unchanged, so it must not abort the export. The race
      // bounds each wait; the registry is re-read on the next pass.
      await Promise.race([
        Promise.allSettled([...input.pendingSaves.values()].map((save) => save.completion)),
        input.waitPoll(),
      ]);
      continue;
    }
    if (input.isQueueSettled()) {
      return Object.freeze({ ok: true as const, value: input.capture() });
    }
    if (polls >= input.maxPolls) {
      return Object.freeze({ ok: false as const, reason: 'QueueNotSettled' as const });
    }
    polls += 1;
    await input.waitPoll();
  }
}
