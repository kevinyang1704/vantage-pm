/**
 * Applying a Jump-the-Line what-if patch (Story 26.7, FC-FR7/8, BF-00bd053e).
 *
 * The what-if panel evaluates a variant and hands back a *patch*: the exact
 * final ordered scope (a `hold-the-date` patch shortens it by deferring the
 * lowest-ranked items), optional point/assignment overrides, and optional
 * parallel groups. Applying that patch is a sequence of separate repository
 * commands — node creation, membership, assignments, then the sequence moves —
 * so this module owns the two things the gesture needs:
 *
 * 1. `applyWhatIfPatch` threads the post-mutation state (`selectedFeatureIds`,
 *    `parallelGroups`, `assignments`, `sprintPlan`) through those steps itself
 *    instead of re-reading the render closure, and it excludes deferred items
 *    with an explicit `SetForecastMembership(included: false)`: the sequence
 *    diff only ever emits `MoveForecastFeature` intents, so an omitted item
 *    would otherwise stay in the persisted plan and reappear on refresh.
 * 2. `applyForecastSequence` applies the optimistic sequence, dispatches the
 *    minimal move batch, and — because membership and moves remain separate
 *    dispatches — reconciles the optimistic plan back to the post-membership
 *    order when the batch is rejected or fails.
 *
 * Items added to the live forecast *after* the what-if baseline was captured
 * are never deferrals: the panel evaluated only the baseline scope, so
 * excluding such an item would delete work nobody chose to defer.
 */

import { createForecastPlan } from '../../domain/forecast/forecast-plan.entity';
import type {
  ForecastNodeLevel,
  ForecastParallelGroup,
  ForecastPlan,
  ForecastSprintPlan,
} from '../../domain/forecast/forecast-plan.entity';
import type { ForecastScenarioPatch } from '../../domain/forecast/scenario';
import { diffForecastSequence, type ForecastMoveIntent } from './forecast-sequence-diff';

/** A draft item the what-if created; created on apply, then included. */
export type WhatIfAddedFact = Readonly<{ id: string; fact: unknown; title?: string }>;

export type ApplyWhatIfParams = Readonly<{
  patch: ForecastScenarioPatch;
  addedFact?: WhatIfAddedFact;
  /**
   * The ordered scope the what-if baseline was captured from. When present,
   * only items in it can be evaluated deferrals; items added to the live
   * forecast afterwards are preserved. When omitted, any live item absent from
   * the target scope is treated as deferred.
   */
  baselineScope?: readonly string[];
}>;

export type OptimisticSequenceOverrides = Readonly<{
  assignments?: Readonly<Record<string, readonly string[]>>;
  sprintPlan?: ForecastSprintPlan;
}>;

export type ForecastSequenceOverride = Readonly<{
  selectedFeatureIds: readonly string[];
  parallelGroups: readonly ForecastParallelGroup[];
  assignments?: Readonly<Record<string, readonly string[]>>;
  sprintPlan?: ForecastSprintPlan;
}>;

export type ApplyForecastSequenceParams = Readonly<{
  projectId: string;
  featureIds: readonly string[];
  parallelGroups: readonly ForecastParallelGroup[];
  override?: ForecastSequenceOverride;
}>;

/** Per-project sequence operation version: a delayed read/rollback can detect supersession. */
export type ForecastProjectVersionTracker = Readonly<{
  advance: (projectId: string) => number;
  current: (projectId: string) => number;
  isCurrent: (projectId: string, version: number) => boolean;
}>;

export function createForecastProjectVersionTracker(): ForecastProjectVersionTracker {
  const versions = new Map<string, number>();
  return Object.freeze({
    advance(projectId: string): number {
      const next = (versions.get(projectId) ?? 0) + 1;
      versions.set(projectId, next);
      return next;
    },
    current(projectId: string): number {
      return versions.get(projectId) ?? 0;
    },
    isCurrent(projectId: string, version: number): boolean {
      return (versions.get(projectId) ?? 0) === version;
    },
  });
}

/** What the move dispatch proved: a committed batch stays `'applied'` even if its refresh failed. */
export type ForecastMoveDispatchOutcome =
  | Readonly<{ kind: 'applied'; refreshFailed?: boolean }>
  | Readonly<{ kind: 'rejected' }>
  | Readonly<{ kind: 'uncertain' }>;

export type ApplyForecastSequencePorts = Readonly<{
  getCurrentPlan: () => ForecastPlan | null;
  updateOptimisticPlan: (updater: (prev: ForecastPlan | null) => ForecastPlan | null) => void;
  dispatchMoves: (intents: readonly ForecastMoveIntent[]) => Promise<boolean | ForecastMoveDispatchOutcome>;
  /** Reads the repository's persisted plan, when the caller can reach it. */
  readAuthoritativePlan?: () => Promise<ForecastPlan | null>;
  /** Orders this project's sequence operations against refreshes/rollbacks. */
  versionTracker?: ForecastProjectVersionTracker;
  /** Reports an error thrown/rejected by `dispatchMoves` (defaults to console). */
  onDispatchError?: (error: unknown) => void;
}>;

export type ApplyWhatIfPorts = Readonly<{
  getCurrentPlan: () => ForecastPlan | null;
  createNode: (params: { nodeId: string; parentId: null; position: bigint; title: string }) => Promise<void>;
  setNodeType: (params: { nodeId: string; nodeType: ForecastNodeLevel }) => Promise<void>;
  setNodeEffort: (params: { nodeId: string; effortPoints: number | null }) => Promise<void>;
  setForecastMembership: (
    featureId: string,
    included: boolean,
    currentSprintPlan?: ForecastSprintPlan,
  ) => Promise<boolean>;
  setForecastAssignments: (
    featureId: string,
    personIds: readonly string[],
    priorPersonIds?: readonly string[],
  ) => Promise<boolean | string>;
  setForecastSequence: (
    featureIds: readonly string[],
    parallelGroups: readonly ForecastParallelGroup[],
    override?: ForecastSequenceOverride,
  ) => Promise<boolean>;
  nowMs?: () => number;
}>;

/**
 * The optimistic plan after a sequence edit: the new order and groups, every
 * other field carried over from `prev`.
 *
 * `assignments` and `sprintPlan` default to `prev`'s values — an ordinary
 * reorder keeps them (they used to be dropped, losing hand-placed sprints) —
 * and can be overridden with the state a preceding membership or assignment
 * mutation actually produced, because React's `prev` may not have refreshed
 * yet. `createForecastPlan` canonicalizes `blockedFeatureIds` against the new
 * scope, so a dropped member leaves the blocked set on its own.
 */
export function applyOptimisticForecastSequence(
  prev: ForecastPlan,
  selectedFeatureIds: readonly string[],
  parallelGroups: readonly ForecastParallelGroup[],
  overrides?: OptimisticSequenceOverrides,
): ForecastPlan {
  return createForecastPlan({
    projectId: prev.projectId,
    selectedFeatureIds,
    parallelGroups,
    blockedFeatureIds: prev.blockedFeatureIds,
    configuration: prev.configuration,
    policyVersion: prev.policyVersion,
    planningLevel: prev.planningLevel,
    roster: prev.roster,
    assignments: overrides?.assignments ?? prev.assignments,
    sprintPlan: overrides?.sprintPlan ?? prev.sprintPlan,
  });
}

function optimisticOverridesFrom(
  override: ForecastSequenceOverride | undefined,
): OptimisticSequenceOverrides | undefined {
  if (!override) return undefined;
  const overrides: { assignments?: Readonly<Record<string, readonly string[]>>; sprintPlan?: ForecastSprintPlan } = {};
  if (override.assignments !== undefined) overrides.assignments = override.assignments;
  if (override.sprintPlan !== undefined) overrides.sprintPlan = override.sprintPlan;
  return Object.keys(overrides).length > 0 ? Object.freeze(overrides) : undefined;
}

/** Normalize a legacy boolean dispatch reply into an explicit outcome. */
function normalizeMoveDispatchOutcome(
  raw: boolean | ForecastMoveDispatchOutcome,
): ForecastMoveDispatchOutcome {
  if (raw === true) return Object.freeze({ kind: 'applied' as const, refreshFailed: false });
  if (raw === false) return Object.freeze({ kind: 'rejected' as const });
  return raw;
}

/** Read the persisted plan for recovery, ignoring another project's answer. */
async function tryReadAuthoritativePlan(
  projectId: string,
  ports: ApplyForecastSequencePorts,
): Promise<ForecastPlan | null> {
  if (!ports.readAuthoritativePlan) return null;
  try {
    const plan = await ports.readAuthoritativePlan();
    return plan !== null && plan.projectId === projectId ? plan : null;
  } catch (error) {
    if (ports.onDispatchError) ports.onDispatchError(error);
    else console.error('[forecast] authoritative plan read failed', error);
    return null;
  }
}

/**
 * Persist a sequence edit: update the optimistic plan, dispatch the minimal
 * single-move batch, and — when the batch is rejected or fails — put the
 * affected project's optimistic plan straight back to the order and groups
 * that are actually persisted, keeping the tracked overrides (successful
 * membership exclusions, cleaned sprint plan, applied assignments).
 *
 * The reconciliation is scoped to `projectId` so a project switch mid-flight
 * cannot overwrite the newly selected project's plan, and it is synchronous so
 * a failed batch (including `STORAGE_NOT_READY`, which skips the refresh)
 * never leaves a rejected order visible. A rejected dispatch promise is
 * reconciled exactly like a `false` outcome.
 */
export async function applyForecastSequence(
  params: ApplyForecastSequenceParams,
  ports: ApplyForecastSequencePorts,
): Promise<boolean> {
  const livePlan = ports.getCurrentPlan();
  // The override carries the post-membership scope, which is what the prior
  // ids must be compared against: the diff is against the persisted scope the
  // membership commands just produced, not a stale render closure.
  const priorIds = params.override?.selectedFeatureIds ?? livePlan?.selectedFeatureIds ?? [];
  const priorGroups = params.override?.parallelGroups ?? livePlan?.parallelGroups ?? [];
  const optimisticOverrides = optimisticOverridesFrom(params.override);
  const intents = diffForecastSequence(priorIds, priorGroups, params.featureIds, params.parallelGroups);
  const applyOptimistic = (
    ids: readonly string[],
    groups: readonly ForecastParallelGroup[],
    guard?: () => boolean,
  ): void => {
    ports.updateOptimisticPlan((prev) =>
      prev && prev.projectId === params.projectId && (!guard || guard())
        ? applyOptimisticForecastSequence(prev, ids, groups, optimisticOverrides)
        : prev,
    );
  };

  // An empty diff means the caller changed scope/assignments via preceding
  // commands, whose optimistic state this still applies. Leave the version
  // alone: that command's refresh is the only one coming, so advancing it
  // would drop the snapshot with no replacement refresh scheduled.
  if (intents.length === 0) {
    applyOptimistic(params.featureIds, params.parallelGroups);
    return true;
  }

  // Advance the version first: this edit supersedes earlier in-flight work.
  const operationVersion = ports.versionTracker?.advance(params.projectId);
  const isCurrentOperation = (): boolean =>
    operationVersion === undefined || (ports.versionTracker?.isCurrent(params.projectId, operationVersion) ?? true);
  const adoptIfCurrent = (plan: ForecastPlan): void => {
    ports.updateOptimisticPlan((prev) =>
      prev && prev.projectId === params.projectId && isCurrentOperation() ? plan : prev,
    );
  };

  applyOptimistic(params.featureIds, params.parallelGroups, isCurrentOperation);

  let outcome: ForecastMoveDispatchOutcome;
  try {
    outcome = normalizeMoveDispatchOutcome(await ports.dispatchMoves(intents));
  } catch (error) {
    // A rejected batch leaves the commit unproven: reconcile below, never rethrow.
    if (ports.onDispatchError) ports.onDispatchError(error);
    else console.error('[forecast] sequence move dispatch failed', error);
    outcome = Object.freeze({ kind: 'uncertain' as const });
  }

  if (outcome.kind === 'applied') {
    // Committed: never roll back. Adopt the repository's plan while current.
    if (outcome.refreshFailed) {
      const authoritative = await tryReadAuthoritativePlan(params.projectId, ports);
      if (authoritative && isCurrentOperation()) adoptIfCurrent(authoritative);
    }
    return true;
  }

  if (outcome.kind === 'uncertain') {
    // The persisted plan decides; a newer operation owns the plan now.
    const authoritative = await tryReadAuthoritativePlan(params.projectId, ports);
    if (!isCurrentOperation()) return false;
    if (authoritative) {
      adoptIfCurrent(authoritative);
      return false;
    }
  }

  if (!isCurrentOperation()) return false;
  applyOptimistic(priorIds, priorGroups, isCurrentOperation);
  return false;
}

/**
 * The surviving groups after `scopeIds` loses members: members outside the
 * scope go, and a resulting singleton dissolves (AR-19, matching the
 * repository's own cleanup in `#applySetForecastMembership`).
 */
function pruneGroupsForScope(
  groups: readonly ForecastParallelGroup[],
  scopeIds: ReadonlySet<string>,
): readonly ForecastParallelGroup[] {
  return Object.freeze(
    groups
      .map((group) =>
        Object.freeze({
          featureIds: Object.freeze(group.featureIds.filter((id) => scopeIds.has(id))),
        }),
      )
      .filter((group) => group.featureIds.length >= 2),
  );
}

function withoutPlacement(plan: ForecastSprintPlan, itemId: string): ForecastSprintPlan {
  return Object.freeze({
    placements: Object.freeze(plan.placements.filter((placement) => placement.itemId !== itemId)),
    capacities: plan.capacities,
  });
}

/**
 * Apply a what-if patch through the repository: create the urgent item when
 * one was drafted, include it, apply point overrides, exclude the items the
 * strategy deferred, apply assignment overrides, then apply the sequence with
 * the tracked post-membership state.
 *
 * Returns `false` as soon as a membership command is refused — subsequent
 * exclusions, assignments and moves must not run against a scope that is not
 * the one the plan assumed.
 */
export async function applyWhatIfPatch(
  params: ApplyWhatIfParams,
  ports: ApplyWhatIfPorts,
): Promise<boolean> {
  if (!params.addedFact && !params.patch.orderedScope) return true;

  const initialPlan = ports.getCurrentPlan();
  let currentIds: string[] = [...(initialPlan?.selectedFeatureIds ?? [])];
  let currentGroups: readonly ForecastParallelGroup[] = initialPlan?.parallelGroups ?? [];
  const currentAssignments: Record<string, readonly string[]> = { ...(initialPlan?.assignments ?? {}) };
  let currentSprintPlan: ForecastSprintPlan | undefined = initialPlan?.sprintPlan;
  const level: ForecastNodeLevel = initialPlan?.planningLevel ?? 'Feature';

  if (params.addedFact) {
    const addedFact = params.addedFact;
    await ports.createNode({
      nodeId: addedFact.id,
      parentId: null,
      position: BigInt((ports.nowMs ?? Date.now)()) * 1024n,
      title: addedFact.title ?? 'Urgent item',
    });
    await ports.setNodeType({ nodeId: addedFact.id, nodeType: level });
    await ports.setNodeEffort({
      nodeId: addedFact.id,
      effortPoints: (addedFact.fact as { effortPoints: number }).effortPoints,
    });
    const included = await ports.setForecastMembership(addedFact.id, true, currentSprintPlan);
    if (!included) return false;
    if (!currentIds.includes(addedFact.id)) currentIds = [...currentIds, addedFact.id];
  }

  for (const [nodeId, points] of Object.entries(params.patch.pointOverrides ?? {})) {
    await ports.setNodeEffort({ nodeId, effortPoints: points });
  }

  // The exact evaluated scope — a `hold-the-date` patch shortens `orderedScope`
  // by deferring items. Absent an explicit scope, the added item runs first and
  // the live scope follows.
  const targetScope: readonly string[] =
    params.patch.orderedScope ??
    [params.addedFact!.id, ...(initialPlan?.selectedFeatureIds ?? []).filter((id) => id !== params.addedFact!.id)];
  const targetSet = new Set(targetScope);
  const baselineSet = params.baselineScope ? new Set(params.baselineScope) : null;
  // Only items the strategy actually evaluated can be deferrals. A feature
  // added to the live forecast after the baseline was captured was never part
  // of the evaluated scope, so it survives.
  const deferredIds = currentIds.filter(
    (id) => !targetSet.has(id) && (baselineSet === null || baselineSet.has(id)),
  );

  for (const deferredId of deferredIds) {
    const excluded = await ports.setForecastMembership(deferredId, false, currentSprintPlan);
    if (!excluded) return false;
    currentIds = currentIds.filter((id) => id !== deferredId);
    currentGroups = pruneGroupsForScope(currentGroups, new Set(currentIds));
    delete currentAssignments[deferredId];
    // Hand the next deferral the already-cleaned sprint plan: reading the stale
    // one would re-write the first deferred item's removed placement.
    if (currentSprintPlan?.placements.some((placement) => placement.itemId === deferredId)) {
      currentSprintPlan = withoutPlacement(currentSprintPlan, deferredId);
    }
  }

  const currentIdSet = new Set(currentIds);
  // Post-baseline live additions are not in `targetScope` but are still in
  // scope; keep them at the tail in their live relative order. Filtering
  // `targetScope` by the live scope avoids naming an item that was removed
  // concurrently (which the move handler rejects as FORECAST_SCOPE_INVALID).
  const preservedPostBaselineIds = currentIds.filter((id) => !targetSet.has(id));
  const effectiveScope = [...new Set([
    ...targetScope.filter((id) => currentIdSet.has(id)),
    ...preservedPostBaselineIds,
  ])];

  for (const [nodeId, personIds] of Object.entries(params.patch.assignmentOverrides ?? {})) {
    if (!currentIdSet.has(nodeId)) continue;
    const assigned = await ports.setForecastAssignments(
      nodeId,
      personIds,
      currentAssignments[nodeId] ?? [],
    );
    if (assigned === true) currentAssignments[nodeId] = personIds;
  }

  let nextGroups: readonly ForecastParallelGroup[] = currentGroups;
  if (params.patch.parallelGroups !== undefined) {
    // The patch's groups are the complete grouping the strategy evaluated, but
    // it never saw a feature that arrived after the baseline: a group made up
    // only of those additions survives.
    const patchGroups = pruneGroupsForScope(params.patch.parallelGroups, currentIdSet);
    const preservedSet = new Set(preservedPostBaselineIds);
    const preservedGroups = currentGroups.filter(
      (group) =>
        group.featureIds.length > 0 &&
        group.featureIds.every((id) => preservedSet.has(id)) &&
        !patchGroups.some((kept) => kept.featureIds.some((id) => group.featureIds.includes(id))),
    );
    nextGroups = Object.freeze([...patchGroups, ...preservedGroups]);
  }

  return ports.setForecastSequence(
    effectiveScope,
    nextGroups,
    Object.freeze({
      selectedFeatureIds: Object.freeze([...currentIds]),
      parallelGroups: currentGroups,
      assignments: Object.freeze({ ...currentAssignments }),
      ...(currentSprintPlan !== undefined ? { sprintPlan: currentSprintPlan } : {}),
    }),
  );
}
