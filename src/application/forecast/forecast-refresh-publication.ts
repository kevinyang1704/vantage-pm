// Publishing a forecast refresh snapshot to the UI (BF-cebd89e2): guarded
// against a project switch or a newer move, keeping optimistic plans.

import { createUuidV7 } from '../../../spikes/phase-0-durability/src/command-receipt';
import type { AnalysisSnapshotRequest, ForecastRequest } from '../../contracts/analysis-protocol';
import type { PersistedForecastScenario } from '../../domain/forecast/scenario';
import type { ForecastPlan } from '../../domain/forecast/forecast-plan.entity';
import type { ForecastProjectVersionTracker } from './apply-what-if';
import type { ForecastRefreshChain } from '../forecast-refresh-chain';

/** The forecast plan a snapshot contributes, keeping a matching optimistic one. */
export function resolveForecastPlanForSnapshot(
  prev: ForecastPlan | null,
  snap: Pick<AnalysisSnapshotRequest, 'projectId' | 'forecastPlan' | 'forecastPlanError'>,
  preserveMatchingOptimisticPlan: boolean,
): ForecastPlan | null {
  if (snap.forecastPlanError || !snap.forecastPlan) {
    return preserveMatchingOptimisticPlan && prev && prev.projectId === snap.projectId ? prev : null;
  }
  return snap.forecastPlan;
}

export type ForecastPublicationPorts = Readonly<{
  setForecastPlan: (updater: (prev: ForecastPlan | null) => ForecastPlan | null) => void;
  setForecastScenarios: (scenarios: readonly PersistedForecastScenario[]) => void;
  getCurrentPlan: () => ForecastPlan | null;
  setForecastPending: (pending: boolean) => void;
  setForecastError: (message: string | null) => void;
  /** The in-flight forecast request, cleared whenever a snapshot supersedes it. */
  clearForecastRequest: () => void;
  /** Cancels the 10 s settle timeout (`null` when none is armed). */
  clearForecastTimeout: () => void;
  /** Arms the 10 s settle timeout with the request token it belongs to. */
  armForecastTimeout: (token: string) => void;
  setForecastRequest: (request: { projectId: string; revision: number; policyVersion?: string; token: string }) => void;
  requestForecast: (request: ForecastRequest) => void;
  today: () => string;
}>;

export type PublishForecastSnapshotOptions = Readonly<{
  /** Keep a matching optimistic plan when the snapshot has none (batch refresh). */
  preserveMatchingOptimisticPlan?: boolean;
  /** False once the project switched or the refresh was superseded. */
  isStillActive?: () => boolean;
}>;

/** Publish one snapshot's forecast state and request the forecast it describes. */
export function publishForecastSnapshot(
  snap: AnalysisSnapshotRequest,
  ports: ForecastPublicationPorts,
  options?: PublishForecastSnapshotOptions,
): void {
  const preserveMatchingOptimisticPlan = options?.preserveMatchingOptimisticPlan === true;
  const isStillActive = options?.isStillActive ?? (() => true);
  if (!isStillActive()) return;

  const failWithoutRequest = (message: string): void => {
    ports.clearForecastRequest();
    ports.clearForecastTimeout();
    ports.setForecastPending(false);
    ports.setForecastError(message);
  };

  // The updater re-checks the guard: a queued React update can settle late.
  ports.setForecastPlan((prev) =>
    isStillActive() ? resolveForecastPlanForSnapshot(prev, snap, preserveMatchingOptimisticPlan) : prev,
  );
  ports.setForecastScenarios(snap.forecastScenarios ?? []);

  if (snap.forecastPlanError) {
    failWithoutRequest('Stored forecast inputs could not be read. Reopen the project or restore from a backup.');
    return;
  }
  if (!snap.forecastPlan && preserveMatchingOptimisticPlan && ports.getCurrentPlan()?.projectId === snap.projectId) {
    failWithoutRequest('The forecast could not be prepared.');
    return;
  }

  const token = createUuidV7();
  const policyVersion = snap.forecastPlan?.policyVersion ?? 'shared-capacity-v1';
  ports.setForecastRequest({
    projectId: snap.projectId,
    revision: snap.projectRevision,
    policyVersion,
    token,
  });
  ports.setForecastPending(true);
  ports.setForecastError(null);
  ports.armForecastTimeout(token);
  ports.requestForecast({
    type: 'ForecastRequest',
    projectId: snap.projectId,
    projectRevision: snap.projectRevision,
    policyVersion,
    requestToken: token,
    today: ports.today(),
  });
}

export type GuardedForecastRefreshPorts = Readonly<{
  chain: ForecastRefreshChain;
  getSelectedProjectId: () => string | null;
  versionTracker: ForecastProjectVersionTracker;
  queryAnalysisSnapshot: (projectId: string) => Promise<AnalysisSnapshotRequest>;
  sendSnapshot: (snapshot: AnalysisSnapshotRequest) => void;
  publishSnapshot: (
    snapshot: AnalysisSnapshotRequest,
    options?: PublishForecastSnapshotOptions,
  ) => void;
  /** Surfaces a read failure for the still-current project. */
  onQueryError: (projectId: string, error: unknown) => void;
  /** Collaborator hook: project-keyed state derived from the loaded snapshot. */
  onSnapshotLoaded?: (projectId: string, snapshot: AnalysisSnapshotRequest) => void;
  onUnexpectedError?: (context: string, error: unknown) => void;
}>;

export type GuardedForecastRefreshOptions = Readonly<{
  /** Keep a matching optimistic plan when the snapshot cannot describe one. */
  preserveMatchingOptimisticPlan?: boolean;
}>;

/** Read a snapshot and publish it unless the project switched or a newer move superseded it. */
export function runGuardedForecastRefresh(
  projectId: string,
  ports: GuardedForecastRefreshPorts,
  options?: GuardedForecastRefreshOptions,
): Promise<void> {
  const capturedVersion = ports.versionTracker.current(projectId);
  const isStillActive = (): boolean =>
    ports.getSelectedProjectId() === projectId && ports.versionTracker.isCurrent(projectId, capturedVersion);
  const preserveMatchingOptimisticPlan = options?.preserveMatchingOptimisticPlan === true;
  const reportUnexpected = (context: string, error: unknown): void => {
    if (ports.onUnexpectedError) ports.onUnexpectedError(context, error);
    else console.error(context, error);
  };

  return ports.chain
    .schedule(projectId, async () => {
      let snap: AnalysisSnapshotRequest;
      try {
        snap = await ports.queryAnalysisSnapshot(projectId);
      } catch (err) {
        // e.g. ForecastPlanCorruptError — recoverable, never for a stale refresh.
        if (isStillActive()) ports.onQueryError(projectId, err);
        return;
      }
      // H08: keep the shared project's rebase merge state current.
      ports.onSnapshotLoaded?.(projectId, snap);
      if (!isStillActive()) return;
      ports.sendSnapshot(snap);
      ports.publishSnapshot(snap, { preserveMatchingOptimisticPlan, isStillActive });
    })
    .catch((err) => {
      // A throw after the snapshot read is surfaced with context (Story 21.13 D1 AC 2).
      reportUnexpected(`[forecast] refresh failed for project ${projectId}`, err);
    });
}
