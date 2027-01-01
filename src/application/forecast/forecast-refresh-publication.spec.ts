/**
 * Guarded forecast refresh publication (BF-cebd89e2).
 *
 * A forecast refresh is fire-and-forget after a commit, so its snapshot can
 * resolve after the world moved on: the user switched project, or a newer move
 * advanced the project's sequence version. Both must leave the current plan
 * alone. And when a batch refresh receives a snapshot whose plan is corrupt or
 * absent, the committed optimistic order must survive while the error is still
 * reported.
 */

import { describe, expect, it, vi } from 'vitest';
import { createForecastRefreshChain } from '../forecast-refresh-chain';
import {
  publishForecastSnapshot,
  resolveForecastPlanForSnapshot,
  runGuardedForecastRefresh,
  type ForecastPublicationPorts,
  type GuardedForecastRefreshPorts,
} from './forecast-refresh-publication';
import {
  applyForecastSequence,
  applyWhatIfPatch,
  createForecastProjectVersionTracker,
  type ForecastProjectVersionTracker,
} from './apply-what-if';
import { createForecastPlan } from '../../domain/forecast/forecast-plan.entity';
import type { AnalysisSnapshotRequest, ForecastRequest } from '../../contracts/analysis-protocol';

const projectId = '0198a000-0000-7000-8000-000000000011';
const otherProjectId = '0198a000-0000-7000-8000-000000000012';

function plan(
  project: string,
  ids: readonly string[],
  assignments?: Readonly<Record<string, readonly string[]>>,
) {
  return createForecastPlan({
    projectId: project,
    selectedFeatureIds: ids,
    parallelGroups: [],
    blockedFeatureIds: [],
    ...(assignments ? { assignments } : {}),
    configuration: {
      pointsPerSprint: 20,
      sprintLengthDays: 10,
      cadence: 'fixed-contiguous' as const,
      startSprintOrdinal: 1,
      startDate: '2026-01-01',
    },
    policyVersion: 'shared-capacity-v1',
    planningLevel: 'Feature',
    roster: [],
  });
}

function snapshot(overrides?: Partial<AnalysisSnapshotRequest>): AnalysisSnapshotRequest {
  return {
    type: 'AnalysisSnapshot',
    projectId,
    projectRevision: 7,
    nodes: [],
    phases: [],
    unlockEdges: [],
    dismissals: [],
    forecastPlan: plan(projectId, ['a', 'b']),
    forecastScenarios: [],
    ...overrides,
  } as AnalysisSnapshotRequest;
}

type PublicationHarness = {
  readonly ports: ForecastPublicationPorts;
  readonly state: {
    plan: ReturnType<typeof plan> | null;
    scenarios: readonly unknown[];
    pending: boolean;
    error: string | null;
    requests: { projectId: string; revision: number; policyVersion?: string; token: string }[];
    sent: ForecastRequest[];
    clearedRequests: number;
    clearedTimeouts: number;
    armedTimeouts: string[];
  };
};

function publicationPorts(initialPlan: ReturnType<typeof plan> | null): PublicationHarness {
  const state: PublicationHarness['state'] = {
    plan: initialPlan,
    scenarios: [],
    pending: false,
    error: null,
    requests: [],
    sent: [],
    clearedRequests: 0,
    clearedTimeouts: 0,
    armedTimeouts: [],
  };
  const ports: ForecastPublicationPorts = {
    setForecastPlan: (updater) => {
      state.plan = updater(state.plan);
    },
    setForecastScenarios: (scenarios) => {
      state.scenarios = scenarios.map((entry) => entry);
    },
    getCurrentPlan: () => state.plan,
    setForecastPending: (pending) => {
      state.pending = pending;
    },
    setForecastError: (message) => {
      state.error = message;
    },
    clearForecastRequest: () => {
      state.clearedRequests += 1;
    },
    clearForecastTimeout: () => {
      state.clearedTimeouts += 1;
    },
    armForecastTimeout: (token) => {
      state.armedTimeouts.push(token);
    },
    setForecastRequest: (request) => {
      state.requests.push(request);
    },
    requestForecast: (request) => {
      state.sent.push(request);
    },
    today: () => '2026-01-02',
  };
  return { ports, state };
}

type RefreshHarness = {
  readonly ports: GuardedForecastRefreshPorts;
  readonly sent: AnalysisSnapshotRequest[];
  readonly published: { snap: AnalysisSnapshotRequest; options: unknown }[];
  readonly queryErrors: { projectId: string; error: unknown }[];
  readonly unexpected: { context: string; error: unknown }[];
  readonly mergeStates: { projectId: string; snap: AnalysisSnapshotRequest }[];
};

function refreshPorts(options: {
  selectedProjectId: string | null | (() => string | null);
  versionTracker: ForecastProjectVersionTracker;
  chain?: ReturnType<typeof createForecastRefreshChain>;
  queryAnalysisSnapshot: (projectId: string) => Promise<AnalysisSnapshotRequest>;
  publishSnapshot?: GuardedForecastRefreshPorts['publishSnapshot'];
}): RefreshHarness {
  const sent: AnalysisSnapshotRequest[] = [];
  const published: { snap: AnalysisSnapshotRequest; options: unknown }[] = [];
  const queryErrors: { projectId: string; error: unknown }[] = [];
  const unexpected: { context: string; error: unknown }[] = [];
  const mergeStates: { projectId: string; snap: AnalysisSnapshotRequest }[] = [];
  return {
    sent,
    published,
    queryErrors,
    unexpected,
    mergeStates,
    ports: {
      chain: options.chain ?? createForecastRefreshChain(),
      getSelectedProjectId: () =>
        typeof options.selectedProjectId === 'function' ? options.selectedProjectId() : options.selectedProjectId,
      versionTracker: options.versionTracker,
      queryAnalysisSnapshot: options.queryAnalysisSnapshot,
      sendSnapshot: (snap) => {
        sent.push(snap);
      },
      publishSnapshot: (snap, publishOptions) => {
        if (options.publishSnapshot) {
          options.publishSnapshot(snap, publishOptions);
          return;
        }
        published.push({ snap, options: publishOptions });
      },
      onQueryError: (pid, error) => {
        queryErrors.push({ projectId: pid, error });
      },
      onSnapshotLoaded: (pid, snap) => {
        mergeStates.push({ projectId: pid, snap });
      },
      onUnexpectedError: (context, error) => {
        unexpected.push({ context, error });
      },
    },
  };
}

describe('resolveForecastPlanForSnapshot', () => {
  it('returns the snapshot plan when it is present and readable', () => {
    const snap = snapshot();
    expect(resolveForecastPlanForSnapshot(null, snap, false)).toBe(snap.forecastPlan);
  });

  it('keeps a matching optimistic plan for corrupt or absent plans only when asked', () => {
    const optimistic = plan(projectId, ['a', 'b']);
    const corrupt = snapshot({ forecastPlan: undefined, forecastPlanError: 'FORECAST_PLAN_CORRUPT' });
    const absent = snapshot({ forecastPlan: undefined });

    expect(resolveForecastPlanForSnapshot(optimistic, corrupt, true)).toBe(optimistic);
    expect(resolveForecastPlanForSnapshot(optimistic, absent, true)).toBe(optimistic);
    expect(resolveForecastPlanForSnapshot(optimistic, corrupt, false)).toBeNull();
    expect(resolveForecastPlanForSnapshot(optimistic, absent, false)).toBeNull();

    // A plan for another project is never retained.
    const otherPlan = plan(otherProjectId, ['x']);
    expect(resolveForecastPlanForSnapshot(otherPlan, corrupt, true)).toBeNull();
  });
});

describe('publishForecastSnapshot', () => {
  it('publishes the plan, scenes and forecast request for a healthy snapshot', () => {
    const h = publicationPorts(null);
    const snap = snapshot({ forecastScenarios: [{ scenarioId: 's1' }] as never });
    publishForecastSnapshot(snap, h.ports);

    expect(h.state.plan).toBe(snap.forecastPlan);
    expect(h.state.scenarios).toHaveLength(1);
    expect(h.state.pending).toBe(true);
    expect(h.state.error).toBeNull();
    expect(h.state.sent).toHaveLength(1);
    expect(h.state.sent[0]).toMatchObject({
      type: 'ForecastRequest',
      projectId,
      projectRevision: 7,
      today: '2026-01-02',
    });
    expect(h.state.armedTimeouts).toEqual([h.state.requests[0].token]);
  });

  it('reports a corrupt plan and sends no forecast request', () => {
    const h = publicationPorts(null);
    publishForecastSnapshot(
      snapshot({ forecastPlan: undefined, forecastPlanError: 'FORECAST_PLAN_CORRUPT' }),
      h.ports,
    );

    expect(h.state.plan).toBeNull();
    expect(h.state.pending).toBe(false);
    expect(h.state.error).toBe(
      'Stored forecast inputs could not be read. Reopen the project or restore from a backup.',
    );
    expect(h.state.sent).toEqual([]);
    expect(h.state.clearedRequests).toBe(1);
    expect(h.state.clearedTimeouts).toBe(1);
  });

  it('clears the plan for a planless non-batch snapshot, preserving existing behaviour', () => {
    const optimistic = plan(projectId, ['a', 'b']);
    const h = publicationPorts(optimistic);
    publishForecastSnapshot(snapshot({ forecastPlan: undefined }), h.ports);

    expect(h.state.plan).toBeNull();
    expect(h.state.sent).toHaveLength(1);
  });

  it('preserves the matching optimistic plan for a planless batch snapshot and skips the request', () => {
    const optimistic = plan(projectId, ['a', 'b']);
    const h = publicationPorts(optimistic);
    publishForecastSnapshot(snapshot({ forecastPlan: undefined }), h.ports, {
      preserveMatchingOptimisticPlan: true,
    });

    expect(h.state.plan).toBe(optimistic);
    expect(h.state.pending).toBe(false);
    expect(h.state.error).toBe('The forecast could not be prepared.');
    expect(h.state.sent).toEqual([]);
    expect(h.state.clearedRequests).toBe(1);
  });

  it('preserves the matching optimistic plan for a corrupt batch snapshot and keeps the error copy', () => {
    const optimistic = plan(projectId, ['a', 'b']);
    const h = publicationPorts(optimistic);
    publishForecastSnapshot(
      snapshot({ forecastPlan: undefined, forecastPlanError: 'FORECAST_PLAN_CORRUPT' }),
      h.ports,
      { preserveMatchingOptimisticPlan: true },
    );

    expect(h.state.plan).toBe(optimistic);
    expect(h.state.pending).toBe(false);
    expect(h.state.error).toBe(
      'Stored forecast inputs could not be read. Reopen the project or restore from a backup.',
    );
    expect(h.state.sent).toEqual([]);
  });

  it('leaves the plan untouched when the publish guard reports the refresh superseded', () => {
    const optimistic = plan(otherProjectId, ['x', 'y']);
    const h = publicationPorts(optimistic);
    const snap = snapshot({ forecastPlan: undefined });
    publishForecastSnapshot(snap, h.ports, {
      preserveMatchingOptimisticPlan: true,
      isStillActive: () => false,
    });

    // The guarded setter kept the newer project's plan: a stale snapshot never
    // reaches the updater in the first place, and the resolution is project-scoped.
    expect(resolveForecastPlanForSnapshot(optimistic, snap, true)).toBeNull();
    // A superseded publish skips every state, error and request update.
    expect(h.state.plan).toBe(optimistic);
    expect(h.state.scenarios).toEqual([]);
    expect(h.state.pending).toBe(false);
    expect(h.state.error).toBeNull();
    expect(h.state.sent).toEqual([]);
    expect(h.state.clearedRequests).toBe(0);
  });
});

describe('runGuardedForecastRefresh', () => {
  it('skips publication and error reporting after the user switches projects', async () => {
    const tracker = createForecastProjectVersionTracker();
    const failure = new Error('read failed');
    let selected: string | null = projectId;
    const h = refreshPorts({
      selectedProjectId: () => selected,
      versionTracker: tracker,
      queryAnalysisSnapshot: async () => {
        selected = otherProjectId;
        throw failure;
      },
    });

    await runGuardedForecastRefresh(projectId, h.ports, { preserveMatchingOptimisticPlan: true });

    expect(h.queryErrors).toEqual([]);
    expect(h.sent).toEqual([]);
    expect(h.published).toEqual([]);
    expect(h.mergeStates).toHaveLength(0);
  });

  it('skips publishing a stale snapshot for a resolved read after a project switch', async () => {
    const tracker = createForecastProjectVersionTracker();
    let selected: string | null = projectId;
    const otherPlan = plan(otherProjectId, ['x']);
    const h = refreshPorts({
      selectedProjectId: () => selected,
      versionTracker: tracker,
      queryAnalysisSnapshot: async () => {
        selected = otherProjectId;
        return snapshot();
      },
    });

    await runGuardedForecastRefresh(projectId, h.ports, { preserveMatchingOptimisticPlan: true });

    expect(h.sent).toEqual([]);
    expect(h.published).toEqual([]);
    expect(otherPlan.selectedFeatureIds).toEqual(['x']);
  });

  it('skips publishing when a newer move advanced the project version', async () => {
    const tracker = createForecastProjectVersionTracker();
    const h = refreshPorts({
      selectedProjectId: projectId,
      versionTracker: tracker,
      queryAnalysisSnapshot: async () => {
        // A newer move for the same project lands while the read is in flight.
        tracker.advance(projectId);
        return snapshot({ forecastPlan: plan(projectId, ['b', 'a']) });
      },
    });

    await runGuardedForecastRefresh(projectId, h.ports, { preserveMatchingOptimisticPlan: true });

    expect(h.sent).toEqual([]);
    expect(h.published).toEqual([]);
  });

  it('publishes when the project and version are still current', async () => {
    const tracker = createForecastProjectVersionTracker();
    tracker.advance(projectId);
    const h = refreshPorts({
      selectedProjectId: projectId,
      versionTracker: tracker,
      queryAnalysisSnapshot: async () => snapshot(),
    });

    await runGuardedForecastRefresh(projectId, h.ports, { preserveMatchingOptimisticPlan: true });

    expect(h.sent).toHaveLength(1);
    expect(h.published).toHaveLength(1);
    expect(h.published[0].options).toMatchObject({ preserveMatchingOptimisticPlan: true });
    expect(h.mergeStates).toHaveLength(1);
  });

  it('reports a read failure for the still-current project', async () => {
    const tracker = createForecastProjectVersionTracker();
    const failure = new Error('FORECAST_PLAN_CORRUPT: bad cell');
    const h = refreshPorts({
      selectedProjectId: projectId,
      versionTracker: tracker,
      queryAnalysisSnapshot: async () => {
        throw failure;
      },
    });

    await runGuardedForecastRefresh(projectId, h.ports);

    expect(h.queryErrors).toEqual([{ projectId, error: failure }]);
    expect(h.sent).toEqual([]);
  });

  it('reports an unexpected post-query throw without poisoning the chain', async () => {
    const tracker = createForecastProjectVersionTracker();
    const chain = createForecastRefreshChain();
    const boom = new Error('sendSnapshot exploded');
    const h = refreshPorts({
      selectedProjectId: projectId,
      versionTracker: tracker,
      chain,
      queryAnalysisSnapshot: async () => snapshot(),
      publishSnapshot: () => {
        throw boom;
      },
    });

    await runGuardedForecastRefresh(projectId, h.ports);

    expect(h.unexpected).toHaveLength(1);
    expect(h.unexpected[0].error).toBe(boom);

    // The chain still runs the next refresh for this project.
    let ran = false;
    await chain.schedule(projectId, async () => {
      ran = true;
    });
    expect(ran).toBe(true);
  });
});

describe('guarded refresh integrated with applyForecastSequence', () => {
  it('preserves a committed move across the reconciliation callback and the refresh publication path', async () => {
    const tracker = createForecastProjectVersionTracker();
    let optimistic: ReturnType<typeof plan> | null = plan(projectId, ['a', 'b', 'c']);
    const errors: unknown[] = [];
    let readStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      readStarted = resolve;
    });
    let releaseRead!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });

    // The move batch commits, but its post-commit refresh failed, so the
    // authoritative plan is unavailable.
    const sequence = applyForecastSequence(
      { projectId, featureIds: ['c', 'b', 'a'], parallelGroups: [] },
      {
        getCurrentPlan: () => optimistic,
        updateOptimisticPlan: (updater) => {
          optimistic = updater(optimistic);
        },
        versionTracker: tracker,
        readAuthoritativePlan: async () => {
          readStarted();
          await gate;
          return null;
        },
        onDispatchError: (error) => errors.push(error),
        dispatchMoves: async () => Object.freeze({ kind: 'applied' as const, refreshFailed: true }),
      },
    );

    await started;
    releaseRead();
    expect(await sequence).toBe(true);
    // The committed order is kept; it is never rolled back to the prior order.
    expect(optimistic!.selectedFeatureIds).toEqual(['c', 'b', 'a']);

    // The batch-triggered refresh resolves against a snapshot with no plan:
    // the committed optimistic order survives publication.
    const publication = publicationPorts(optimistic);
    const chain = createForecastRefreshChain();
    const fresh = refreshPorts({
      selectedProjectId: projectId,
      versionTracker: tracker,
      chain,
      queryAnalysisSnapshot: async () => snapshot({ forecastPlan: undefined }),
      publishSnapshot: (snap, publishOptions) =>
        publishForecastSnapshot(snap, publication.ports, publishOptions),
    });
    await runGuardedForecastRefresh(projectId, fresh.ports, { preserveMatchingOptimisticPlan: true });
    expect(publication.state.plan?.selectedFeatureIds).toEqual(['c', 'b', 'a']);
    expect(publication.state.sent).toEqual([]);
    expect(publication.state.error).toBe('The forecast could not be prepared.');

    // A refresh whose read resolves after a newer move advanced the version is
    // dropped entirely: the newer order survives.
    const stale = refreshPorts({
      selectedProjectId: projectId,
      versionTracker: tracker,
      chain,
      queryAnalysisSnapshot: async () => snapshot({ forecastPlan: plan(projectId, ['a', 'b', 'c']) }),
    });
    const pending = runGuardedForecastRefresh(projectId, stale.ports, { preserveMatchingOptimisticPlan: true });
    tracker.advance(projectId);
    await pending;
    expect(stale.sent).toEqual([]);
    expect(stale.published).toEqual([]);
    expect(optimistic!.selectedFeatureIds).toEqual(['c', 'b', 'a']);
    expect(errors).toEqual([]);
  });
  it('publishes a held-open assignment refresh after a zero-intent sequence completes', async () => {
    const tracker = createForecastProjectVersionTracker();
    const chain = createForecastRefreshChain();
    let optimistic: ReturnType<typeof plan> | null = plan(projectId, ['a', 'b']);
    const dispatchMoves = vi.fn(async () => true);
    let releaseSnapshot!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseSnapshot = resolve;
    });
    let snapshotRequested!: () => void;
    const requested = new Promise<void>((resolve) => {
      snapshotRequested = resolve;
    });

    // The assignment command's refresh reads the updated authoritative plan but
    // stays in flight while `applyWhatIfPatch` finishes its zero-intent sequence.
    const authoritativePlan = plan(projectId, ['a', 'b'], { a: ['person-1'] });
    const updated = snapshot({ projectRevision: 8, forecastPlan: authoritativePlan });
    const publication = publicationPorts(plan(projectId, ['a', 'b']));
    const refresh = refreshPorts({
      selectedProjectId: projectId,
      versionTracker: tracker,
      chain,
      queryAnalysisSnapshot: () => {
        snapshotRequested();
        return gate.then(() => updated);
      },
      publishSnapshot: (snap, publishOptions) =>
        publishForecastSnapshot(snap, publication.ports, publishOptions),
    });

    let pendingRefresh: Promise<void> | undefined;
    const applied = await applyWhatIfPatch(
      {
        patch: { orderedScope: ['a', 'b'], assignmentOverrides: { a: ['person-1'] } },
        baselineScope: ['a', 'b'],
      },
      {
        getCurrentPlan: () => optimistic,
        createNode: async () => {},
        setNodeType: async () => {},
        setNodeEffort: async () => {},
        setForecastMembership: async () => true,
        setForecastAssignments: async () => {
          pendingRefresh = runGuardedForecastRefresh(projectId, refresh.ports, {
            preserveMatchingOptimisticPlan: true,
          });
          return true;
        },
        setForecastSequence: (featureIds, parallelGroups, override) =>
          applyForecastSequence(
            { projectId, featureIds, parallelGroups, ...(override ? { override } : {}) },
            {
              getCurrentPlan: () => optimistic,
              updateOptimisticPlan: (updater) => {
                optimistic = updater(optimistic);
              },
              dispatchMoves,
              versionTracker: tracker,
            },
          ),
      },
    );

    await requested;
    expect(applied).toBe(true);
    expect(dispatchMoves).not.toHaveBeenCalled();
    // The optimistic override landed while the assignment refresh was in flight.
    expect(optimistic!.assignments).toEqual({ a: ['person-1'] });
    expect(optimistic!.selectedFeatureIds).toEqual(['a', 'b']);
    expect(tracker.current(projectId)).toBe(0);

    releaseSnapshot();
    await pendingRefresh;

    expect(refresh.sent).toEqual([updated]);
    expect(refresh.queryErrors).toEqual([]);
    expect(publication.state.plan).toEqual(updated.forecastPlan);
    expect(publication.state.sent).toHaveLength(1);
    expect(publication.state.sent[0]).toMatchObject({
      type: 'ForecastRequest',
      projectId,
      projectRevision: 8,
    });
    expect(publication.state.pending).toBe(true);
    expect(publication.state.error).toBeNull();
  });
});
