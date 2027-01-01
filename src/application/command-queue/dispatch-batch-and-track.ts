// Grouped-edit dispatch/tracking (Story 27.2): the dispatch decides the outcome.

import type { ProductCommand, ProductCommandApplied, ProductCommandRejected } from '../../contracts/repository-commands';
import type { AffectedReason, AnalysisDeltaRequest } from '../../contracts/analysis-protocol';
import type { ChangeSet } from '../../contracts/change-set';
import type { RejectionFeedback } from '../../adapters/ui/command-feedback';
import type { OutlineReadModel } from '../outline/outline-read-model';
import type { CommandDispatched } from './command-queue-orchestrator';

/** The confirmed outcome of a grouped edit, plus whether tracking failed. */
export type BatchTrackOutcome =
  | Readonly<{ kind: 'applied'; refreshFailed: boolean }>
  | Readonly<{ kind: 'rejected'; rejected: ProductCommandRejected; refreshFailed: boolean }>
  | Readonly<{ kind: 'failed'; refreshFailed: boolean }>;

export type BatchTrackProjectSummary = Readonly<{ id: string; name: string; revision: number }>;

const RELOADED_STATUS =
  'The grouped edit could not be confirmed. The project was reloaded; check the result before continuing.';
const RELOAD_FAILED_STATUS =
  'The grouped edit could not be confirmed, and the project could not be reloaded. Reload to verify the result.';

export type DispatchBatchAndTrackPorts<
  TModel = OutlineReadModel,
  TReason = AffectedReason,
  TProject extends BatchTrackProjectSummary = BatchTrackProjectSummary,
> = Readonly<{
  dispatchBatch: (commands: readonly ProductCommand[]) => Promise<readonly CommandDispatched[]>;
  reconcileAtomicBatchRevision: (projectId: string, revision: number) => void;
  formatRejection: (rejected: ProductCommandRejected) => RejectionFeedback;
  setStatusMessage: (message: string) => void;
  beginUndoGroup?: (projectId: string) => void;
  recordAppliedCommand?: (command: ProductCommand, changeSet: ChangeSet) => void;
  endUndoGroup?: () => void;
  applySearchChangeSet?: (changeSet: ChangeSet) => void;
  sendAnalysisDelta?: (delta: AnalysisDeltaRequest) => void;
  queryProjectNodes: (projectId: string) => Promise<TModel>;
  applyOutlineModel: (model: TModel) => void;
  queryAffectedReasons: (projectId: string) => Promise<readonly TReason[]>;
  setAffectedReasons: (reasons: readonly TReason[]) => void;
  refreshWorkspaceOverview: () => Promise<void>;
  queryProjects: () => Promise<readonly TProject[]>;
  setProjects: (projects: readonly TProject[]) => void;
  refreshForecast: (projectId: string) => unknown;
  onError?: (context: string, error: unknown) => void;
}>;

/** Dispatch a grouped edit and refresh its read models; never rejects. */
export async function dispatchBatchAndTrack<
  TModel = OutlineReadModel,
  TReason = AffectedReason,
  TProject extends BatchTrackProjectSummary = BatchTrackProjectSummary,
>(
  commands: readonly ProductCommand[],
  ports: DispatchBatchAndTrackPorts<TModel, TReason, TProject>,
): Promise<BatchTrackOutcome | undefined> {
  const targetProjectId = commands[0]?.projectId;
  if (!targetProjectId) return undefined;

  const reportError = (context: string, error: unknown): void => {
    if (ports.onError) ports.onError(context, error);
    else console.error(context, error);
  };

  let outcomes: readonly CommandDispatched[] = Object.freeze([]);
  let outcomeKind: 'applied' | 'rejected' | 'failed' = 'applied';
  let refusal: ProductCommandRejected | null = null;
  let refreshFailed = false;
  let revisionReconciled = false;

  // A missing target or refused reconciliation leaves the uncertain-batch gate closed.
  const tryReconcileRevision = (projects: readonly TProject[]): boolean => {
    const project = projects.find((candidate) => candidate.id === targetProjectId);
    if (!project) {
      reportError('[command] grouped edit reconciliation target project missing',
        new Error(`No project ${targetProjectId} in the reloaded project list`));
      return false;
    }
    try {
      ports.reconcileAtomicBatchRevision(targetProjectId, project.revision);
      return true;
    } catch (reconcileError) {
      reportError('[command] grouped edit reconciliation refused', reconcileError);
      return false;
    }
  };

  const runStep = async (context: string, fn: () => Promise<void> | void): Promise<void> => {
    try {
      await fn();
    } catch (error) {
      reportError(context, error);
      refreshFailed = true;
    }
  };

  // 1. Dispatch: the only step that decides the outcome kind.
  try {
    outcomes = await ports.dispatchBatch(commands);
    refusal = outcomes.length === 1 && outcomes[0].result.type === 'ProductCommandRejected'
      ? (outcomes[0].result as ProductCommandRejected)
      : null;
    if (refusal) {
      outcomeKind = 'rejected';
      const feedback = ports.formatRejection(refusal);
      ports.setStatusMessage(`${feedback.cause} ${feedback.resultingState}`);
      if (refusal.code === 'STORAGE_NOT_READY') {
        return Object.freeze({ kind: 'rejected' as const, rejected: refusal, refreshFailed: false });
      }
    }
  } catch (error) {
    // IPC can fail after COMMIT: re-read the repository revision below.
    reportError('[command] grouped edit did not complete', error);
    outcomeKind = 'failed';
    try {
      revisionReconciled = tryReconcileRevision(await ports.queryProjects());
    } catch (queryError) {
      reportError('[command] grouped edit revision query failed', queryError);
      revisionReconciled = false;
    }
  }

  // 2. Tracking hooks: never change a committed batch's outcome.
  if (outcomeKind === 'applied') {
    await runStep('[command] grouped edit tracking failed', () => {
      ports.beginUndoGroup?.(targetProjectId);
      try {
        for (const [index, outcome] of outcomes.entries()) {
          const applied = outcome.result as ProductCommandApplied;
          const command = commands[index];
          if (!applied.changeSet || !command) continue;
          const recorded = Object.freeze({ ...command, baseRevision: applied.baseRevision,
            expectedRevision: applied.targetRevision }) as ProductCommand;
          ports.recordAppliedCommand?.(recorded, applied.changeSet);
          ports.applySearchChangeSet?.(applied.changeSet);
          ports.sendAnalysisDelta?.({
            type: 'AnalysisDelta', projectId: targetProjectId, baseRevision: applied.baseRevision,
            targetRevision: applied.targetRevision, changeSet: applied.changeSet,
          });
        }
      } finally {
        ports.endUndoGroup?.();
      }
    });
  }

  // 3. Post-dispatch refresh: one isolated step per read model.
  await runStep('[command] grouped edit outline refresh failed', async () => {
    ports.applyOutlineModel(await ports.queryProjectNodes(targetProjectId));
  });
  await runStep('[command] grouped edit affected-reason refresh failed', async () => {
    ports.setAffectedReasons(await ports.queryAffectedReasons(targetProjectId));
  });
  await runStep('[command] grouped edit workspace refresh failed', () => ports.refreshWorkspaceOverview());
  await runStep('[command] grouped edit project list refresh failed', async () => {
    const projects = await ports.queryProjects();
    ports.setProjects(projects);
    // Retry reconciliation from this last authoritative read when still open.
    if (outcomeKind === 'failed' && !revisionReconciled) revisionReconciled = tryReconcileRevision(projects);
  });

  // 4. Forecast refresh: fire-and-forget, with its own guards.
  try {
    const pending = ports.refreshForecast(targetProjectId);
    if (pending && typeof (pending as Promise<unknown>).catch === 'function') {
      void (pending as Promise<unknown>).catch((err: unknown) => {
        reportError('[command] forecast refresh failed', err);
      });
    }
  } catch (error) {
    reportError('[command] forecast refresh failed', error);
    refreshFailed = true;
  }

  // 5. An unreconciled uncertain batch means recovery is incomplete.
  if (outcomeKind === 'failed') {
    if (!revisionReconciled) refreshFailed = true;
    ports.setStatusMessage(refreshFailed ? RELOAD_FAILED_STATUS : RELOADED_STATUS);
  }
  if (outcomeKind === 'rejected' && refusal) {
    return Object.freeze({ kind: 'rejected' as const, rejected: refusal, refreshFailed });
  }
  return outcomeKind === 'failed'
    ? Object.freeze({ kind: 'failed' as const, refreshFailed })
    : Object.freeze({ kind: 'applied' as const, refreshFailed });
}
