/**
 * Story 26.7 follow-up — applying a Jump-the-Line what-if patch (BF-00bd053e).
 *
 * The panel computes a shortened `orderedScope` for a `hold-the-date` patch,
 * but the application layer used to forward that scope straight into the
 * sequence diff, which never emits a membership exclusion. Deferred items
 * therefore stayed in the persisted plan and reappeared on refresh. These
 * tests pin the fixed behaviour against the real in-memory SQLite repository:
 *
 * - `applyOptimisticForecastSequence` preserves `sprintPlan`/`assignments`
 *   (and accepts tracked post-membership overrides).
 * - `applyWhatIfPatch` excludes evaluated deferrals, keeps items added to the
 *   live forecast after baseline capture, and threads post-mutation state
 *   through the sequential mutations instead of reading a stale snapshot.
 * - `applyForecastSequence` reconciles the optimistic plan when the move batch
 *   is rejected or fails (including `STORAGE_NOT_READY`).
 */

import { describe, expect, it, vi } from 'vitest';
import { initWorkerDatabase, getDatabase } from '../../adapters/persistence/repository.worker';
import { readForecastPlan } from '../../adapters/persistence/forecast-operations';
import {
  createAddForecastPersonWireCommand,
  createCreateNodeWireCommand,
  createMoveForecastFeatureWireCommand,
  createSetForecastAssignmentWireCommand,
  createSetForecastBlockerWireCommand,
  createSetForecastMembershipWireCommand,
  createSetForecastPolicyWireCommand,
  createSetForecastSprintPlanWireCommand,
  createSetNodeEffortWireCommand,
  createSetNodeTypeWireCommand,
  type ProductCommand,
} from '../../contracts/repository-commands';
import {
  createAddForecastPersonCommand,
  createMoveForecastFeatureCommand,
  createSetForecastAssignmentCommand,
  createSetForecastBlockerCommand,
  createSetForecastMembershipCommand,
  createSetForecastPolicyCommand,
  createSetForecastSprintPlanCommand,
} from '../../domain/forecast';
import { createCreateNodeCommand } from '../../domain/tree/create-node.command';
import { createSetNodeEffortCommand } from '../../domain/tree/set-node-effort.command';
import { createSetNodeTypeCommand } from '../../domain/tree/set-node-type.command';
import type {
  ForecastNodeLevel,
  ForecastParallelGroup,
  ForecastPlan,
  ForecastSprintPlan,
} from '../../domain/forecast/forecast-plan.entity';
import {
  applyForecastSequence,
  applyOptimisticForecastSequence,
  applyWhatIfPatch,
  createForecastProjectVersionTracker,
  type ApplyWhatIfPorts,
  type ForecastMoveDispatchOutcome,
  type ForecastSequenceOverride,
} from './apply-what-if';
import {
  dispatchBatchAndTrack,
  type BatchTrackOutcome,
  type BatchTrackProjectSummary,
  type DispatchBatchAndTrackPorts,
} from '../command-queue/dispatch-batch-and-track';
import type { CommandDispatched } from '../command-queue/command-queue-orchestrator';

const PROTOCOL = '1.0.0' as const;
const GAP = 4_294_967_296;
let seq = 0;
const vid = (): string => `019ffb00-0000-7000-8000-${(++seq).toString(16).padStart(12, '0')}`;

type Handler = Awaited<ReturnType<typeof initWorkerDatabase>>;

/** The project's current revision (every command advances it by one). */
function revisionOf(projectId: string): number {
  const row = getDatabase()!.exec({
    sql: 'SELECT revision FROM projects WHERE id = ?',
    bind: [projectId],
    rowMode: 'object',
    returnValue: 'resultRows',
  }) as unknown as { revision: number }[];
  return Number(row[0].revision);
}

function applyCommand(handler: Handler, command: ProductCommand): void {
  const result = handler.apply(command);
  if (result.type !== 'ProductCommandApplied') {
    throw new Error(`seed command rejected: ${JSON.stringify(result)}`);
  }
}

function createProject(handler: Handler): string {
  const projectId = vid();
  applyCommand(handler, {
    type: 'CreateProject',
    protocolVersion: PROTOCOL,
    commandId: vid(),
    projectId,
    baseRevision: 0,
    expectedRevision: 1,
    name: 'What-if',
  } as unknown as ProductCommand);
  return projectId;
}

function addFeatureNode(handler: Handler, projectId: string, title: string, effortPoints: number): string {
  const nodeId = vid();
  applyCommand(handler, createCreateNodeWireCommand(createCreateNodeCommand({
    commandId: vid(),
    projectId,
    baseRevision: revisionOf(projectId),
    nodeId,
    parentId: null,
    position: BigInt(revisionOf(projectId) + 1) * BigInt(GAP),
    title,
  })));
  applyCommand(handler, createSetNodeTypeWireCommand(createSetNodeTypeCommand({
    commandId: vid(),
    projectId,
    baseRevision: revisionOf(projectId),
    nodeId,
    nodeType: 'Feature',
  })));
  applyCommand(handler, createSetNodeEffortWireCommand(createSetNodeEffortCommand({
    commandId: vid(),
    projectId,
    baseRevision: revisionOf(projectId),
    nodeId,
    effortPoints,
  })));
  return nodeId;
}

function includeFeature(handler: Handler, projectId: string, featureId: string): void {
  applyCommand(handler, createSetForecastMembershipWireCommand(createSetForecastMembershipCommand({
    commandId: vid(),
    projectId,
    baseRevision: revisionOf(projectId),
    featureId,
    included: true,
  })));
}

function addPerson(handler: Handler, projectId: string, name: string): string {
  const personId = vid();
  applyCommand(handler, createAddForecastPersonWireCommand(createAddForecastPersonCommand({
    commandId: vid(),
    projectId,
    baseRevision: revisionOf(projectId),
    personId,
    name,
    weightUnits: 100,
  })));
  return personId;
}

function setPolicy(handler: Handler, projectId: string): void {
  applyCommand(handler, createSetForecastPolicyWireCommand(createSetForecastPolicyCommand({
    commandId: vid(),
    projectId,
    baseRevision: revisionOf(projectId),
    policyVersion: 'staffed-capacity-v1',
  })));
}

function setSprintPlan(handler: Handler, projectId: string, sprintPlan: ForecastSprintPlan): void {
  applyCommand(handler, createSetForecastSprintPlanWireCommand(createSetForecastSprintPlanCommand({
    commandId: vid(),
    projectId,
    baseRevision: revisionOf(projectId),
    sprintPlan,
  })));
}

function assign(handler: Handler, projectId: string, featureId: string, personId: string): void {
  applyCommand(handler, createSetForecastAssignmentWireCommand(createSetForecastAssignmentCommand({
    commandId: vid(),
    projectId,
    baseRevision: revisionOf(projectId),
    featureId,
    personId,
    assigned: true,
  })));
}

function block(handler: Handler, projectId: string, featureId: string): void {
  applyCommand(handler, createSetForecastBlockerWireCommand(createSetForecastBlockerCommand({
    commandId: vid(),
    projectId,
    baseRevision: revisionOf(projectId),
    featureId,
    blocked: true,
  })));
}

type Seeded = Readonly<{
  handler: Handler;
  projectId: string;
  ids: readonly string[];
  plan: ForecastPlan;
}>;

/**
 * Seed a project with `count` included 10-point Features in order and an
 * optional extra step run against the live revision.
 */
async function seedProject(
  count: number,
  extra?: (ctx: { handler: Handler; projectId: string; ids: readonly string[] }) => void,
): Promise<Seeded> {
  const handler = await initWorkerDatabase();
  const projectId = createProject(handler);
  const ids = Array.from({ length: count }, (_, i) => addFeatureNode(handler, projectId, `Item ${i}`, 10));
  ids.forEach((id) => includeFeature(handler, projectId, id));
  extra?.({ handler, projectId, ids });
  return { handler, projectId, ids, plan: readForecastPlan(getDatabase()!, projectId)! };
}

type Recorded = {
  readonly commands: ProductCommand[];
  readonly memberships: { featureId: string; included: boolean }[];
};

/** Dispatch a command through the real repository, recording what was sent. */
function dispatch(handler: Handler, recorded: Recorded, command: ProductCommand): boolean {
  recorded.commands.push(command);
  const result = handler.apply(command);
  return result.type === 'ProductCommandApplied';
}

/**
 * The ports `applyWhatIfPatch` needs, backed by the real repository. The plan
 * snapshot is captured ONCE (mirroring the pre-mutation render closure the app
 * used to read) and is deliberately never refreshed between steps.
 */
function makePorts(
  handler: Handler,
  projectId: string,
  recorded: Recorded,
  options?: {
    readonly frozenPlan?: ForecastPlan | null;
    readonly failMoves?: boolean;
    readonly rejectMovesError?: Error;
    readonly onDispatchError?: (error: unknown) => void;
  },
): ApplyWhatIfPorts {
  const frozenPlan = options?.frozenPlan ?? readForecastPlan(getDatabase()!, projectId);
  const ports = {
    getCurrentPlan: () => frozenPlan,
    createNode: async (params: { nodeId: string; parentId: null; position: bigint; title: string }) => {
      dispatch(handler, recorded, createCreateNodeWireCommand(createCreateNodeCommand({
        commandId: vid(),
        projectId,
        baseRevision: revisionOf(projectId),
        nodeId: params.nodeId,
        parentId: params.parentId,
        position: params.position,
        title: params.title,
      })));
    },
    setNodeType: async (params: { nodeId: string; nodeType: ForecastNodeLevel }) => {
      dispatch(handler, recorded, createSetNodeTypeWireCommand(createSetNodeTypeCommand({
        commandId: vid(),
        projectId,
        baseRevision: revisionOf(projectId),
        nodeId: params.nodeId,
        nodeType: params.nodeType,
      })));
    },
    setNodeEffort: async (params: { nodeId: string; effortPoints: number | null }) => {
      dispatch(handler, recorded, createSetNodeEffortWireCommand(createSetNodeEffortCommand({
        commandId: vid(),
        projectId,
        baseRevision: revisionOf(projectId),
        nodeId: params.nodeId,
        effortPoints: params.effortPoints,
      })));
    },
    setForecastMembership: async (
      featureId: string,
      included: boolean,
      currentSprintPlan?: ForecastSprintPlan,
    ): Promise<boolean> => {
      recorded.memberships.push({ featureId, included });
      const plan = readForecastPlan(getDatabase()!, projectId);
      const hasPlacement = !!plan?.sprintPlan?.placements.some((p) => p.itemId === featureId);
      if (!included && hasPlacement && currentSprintPlan) {
        const cleared = createSetForecastSprintPlanWireCommand(createSetForecastSprintPlanCommand({
          commandId: vid(),
          projectId,
          baseRevision: revisionOf(projectId),
          sprintPlan: {
            placements: currentSprintPlan.placements.filter((p) => p.itemId !== featureId),
            capacities: currentSprintPlan.capacities,
          },
        }));
        recorded.commands.push(cleared);
        const clearedResult = handler.apply(cleared);
        if (clearedResult.type !== 'ProductCommandApplied') return false;
      }
      const membership = createSetForecastMembershipWireCommand(createSetForecastMembershipCommand({
        commandId: vid(),
        projectId,
        baseRevision: revisionOf(projectId),
        featureId,
        included,
      }));
      recorded.commands.push(membership);
      const outcome = handler.apply(membership);
      return outcome.type === 'ProductCommandApplied';
    },
    setForecastAssignments: async (
      featureId: string,
      personIds: readonly string[],
      priorPersonIds?: readonly string[],
    ): Promise<boolean | string> => {
      const prior = priorPersonIds ?? [];
      const priorSet = new Set(prior);
      const nextSet = new Set(personIds);
      const changes = [
        ...personIds.filter((id) => !priorSet.has(id)).map((personId) => ({ personId, assigned: true })),
        ...prior.filter((id) => !nextSet.has(id)).map((personId) => ({ personId, assigned: false })),
      ];
      if (changes.length === 0) return true;
      let base = revisionOf(projectId);
      for (const change of changes) {
        const cmd = createSetForecastAssignmentWireCommand(createSetForecastAssignmentCommand({
          commandId: vid(),
          projectId,
          baseRevision: base,
          featureId,
          personId: change.personId,
          assigned: change.assigned,
        }));
        recorded.commands.push(cmd);
        const outcome = handler.apply(cmd);
        if (outcome.type !== 'ProductCommandApplied') return false;
        base += 1;
      }
      return true;
    },
    setForecastSequence: async (
      featureIds: readonly string[],
      parallelGroups: readonly ForecastParallelGroup[],
      override?: ForecastSequenceOverride,
    ): Promise<boolean> => {
      // Mirrors `handleSetForecastSequence`: the optimistic plan is updated
      // solely inside `applyForecastSequence` (never here, or a missing
      // optimistic update there would go unnoticed), and `getCurrentPlan`
      // returns the stale snapshot: the override is what carries the state
      // the sequential mutations actually produced.
      return applyForecastSequence(
        {
          projectId,
          featureIds,
          parallelGroups,
          ...(override ? { override } : {}),
        },
        {
          getCurrentPlan: () => frozenPlan,
          updateOptimisticPlan: (updater) => setOptimistic(updater),
          ...(options?.onDispatchError ? { onDispatchError: options.onDispatchError } : {}),
          dispatchMoves: async (intents) => {
            if (options?.failMoves) return false;
            if (options?.rejectMovesError) throw options.rejectMovesError;
            if (intents.length === 0) return true;
            const moves = intents.map((intent, index) => createMoveForecastFeatureWireCommand(
              createMoveForecastFeatureCommand({
                commandId: vid(),
                projectId,
                baseRevision: revisionOf(projectId) + index,
                featureId: intent.featureId,
                afterId: intent.afterId,
                beforeId: intent.beforeId,
                intendedIndex: intent.intendedIndex,
                groupChange: intent.groupChange,
              }),
            ));
            recorded.commands.push(...moves);
            let base = revisionOf(projectId);
            for (const move of moves) {
              const outcome = handler.apply(Object.freeze({ ...move, baseRevision: base, expectedRevision: base + 1 }) as ProductCommand);
              if (outcome.type !== 'ProductCommandApplied') return false;
              base += 1;
            }
            return true;
          },
        },
      );
    },
  } satisfies ApplyWhatIfPorts;

  // The optimistic plan: a React-like state cell. `frozenPlan` keeps the
  // pre-mutation snapshot readable as `getCurrentPlan()`, but updates flow
  // through the state cell exactly as `setForecastPlan` does.
  let optimistic: ForecastPlan | null = frozenPlan;
  const setOptimistic = (updater: (prev: ForecastPlan | null) => ForecastPlan | null): void => {
    optimistic = updater(optimistic);
  };
  return {
    ...ports,
    __optimistic: () => optimistic,
  } as ApplyWhatIfPorts & { __optimistic: () => ForecastPlan | null };
}

function optimisticPlan(ports: ApplyWhatIfPorts): ForecastPlan | null {
  return (ports as ApplyWhatIfPorts & { __optimistic: () => ForecastPlan | null }).__optimistic();
}

function persistedPlan(projectId: string): ForecastPlan {
  return readForecastPlan(getDatabase()!, projectId)!;
}

describe('applyOptimisticForecastSequence', () => {
  it('preserves sprintPlan and assignments by default and applies tracked overrides when supplied', async () => {
    const { ids, plan } = await seedProject(2);
    const sprintPlan: ForecastSprintPlan = Object.freeze({
      placements: Object.freeze([Object.freeze({ itemId: ids[0], sprint: 1 })]),
      capacities: Object.freeze({ '1': 15 }),
    });
    const base = Object.freeze({
      ...plan,
      sprintPlan,
      assignments: Object.freeze({ [ids[0]]: Object.freeze(['019ffb00-0000-7000-8000-00000000beef']) }),
      blockedFeatureIds: Object.freeze([ids[0], ids[1]]),
    }) as ForecastPlan;

    // An ordinary reorder keeps placements, capacities, assignments and
    // blockers, and canonicalizes the blocked set against the new scope.
    const reordered = applyOptimisticForecastSequence(base, [ids[1], ids[0]], []);
    expect(reordered.selectedFeatureIds).toEqual([ids[1], ids[0]]);
    expect(reordered.sprintPlan).toEqual(sprintPlan);
    expect(reordered.assignments).toEqual(base.assignments);
    expect(reordered.blockedFeatureIds).toEqual([ids[1], ids[0]]);
    expect(reordered.projectId).toBe(base.projectId);
    expect(reordered.policyVersion).toBe(base.policyVersion);
    expect(reordered.planningLevel).toBe(base.planningLevel);
    expect(reordered.configuration).toEqual(base.configuration);
    expect(reordered.roster).toEqual(base.roster);

    // Tracked overrides replace assignments/sprintPlan and drop out-of-scope
    // blockers.
    const tracked: ForecastSprintPlan = Object.freeze({
      placements: Object.freeze([]),
      capacities: Object.freeze({ '1': 15 }),
    });
    const overridden = applyOptimisticForecastSequence(base, [ids[0]], [], {
      assignments: Object.freeze({}),
      sprintPlan: tracked,
    });
    expect(overridden.assignments).toEqual({});
    expect(overridden.sprintPlan).toEqual(tracked);
    expect(overridden.blockedFeatureIds).toEqual([ids[0]]);
  });
});

describe('applyWhatIfPatch (hold-the-date)', () => {
  it('excludes deferred items and preserves sprintPlan on both plans', async () => {
    const { handler, projectId, ids } = await seedProject(3, ({ handler: h, projectId: p, ids: seeded }) => {
      setSprintPlan(h, p, {
        placements: [{ itemId: seeded[0], sprint: 1 }],
        capacities: { '1': 15 },
      });
    });
    const [a, b, c] = ids;
    const recorded: Recorded = { commands: [], memberships: [] };
    const ports = makePorts(handler, projectId, recorded);

    const applied = await applyWhatIfPatch(
      { patch: { orderedScope: [b, a] }, baselineScope: [a, b, c] },
      ports,
    );
    expect(applied).toBe(true);

    expect(recorded.memberships).toContainEqual({ featureId: c, included: false });
    const optimistic = optimisticPlan(ports)!;
    const persisted = persistedPlan(projectId);
    expect(optimistic.selectedFeatureIds).toEqual([b, a]);
    expect(persisted.selectedFeatureIds).toEqual([b, a]);
    expect(optimistic.sprintPlan).toEqual({
      placements: [{ itemId: a, sprint: 1 }],
      capacities: { '1': 15 },
    });
    expect(persisted.sprintPlan).toEqual({
      placements: [{ itemId: a, sprint: 1 }],
      capacities: { '1': 15 },
    });
  });

  it('excludes multiple deferred items, dissolves stale groups and cleans only deferred placements', async () => {
    const people: { ada: string } = { ada: '' };
    const { handler, projectId, ids } = await seedProject(3, ({ handler: h, projectId: p, ids: seeded }) => {
      setPolicy(h, p);
      people.ada = addPerson(h, p, 'Ada');
      // Group [B, C]; a placement on each item; Ada staffed on A.
      applyCommand(h, createMoveForecastFeatureWireCommand(createMoveForecastFeatureCommand({
        commandId: vid(),
        projectId: p,
        baseRevision: revisionOf(p),
        featureId: seeded[2],
        afterId: seeded[1],
        beforeId: null,
        intendedIndex: 2,
        groupChange: { kind: 'join', partnerId: seeded[1] },
      })));
      setSprintPlan(h, p, {
        placements: [
          { itemId: seeded[0], sprint: 1 },
          { itemId: seeded[1], sprint: 1 },
          { itemId: seeded[2], sprint: 2 },
        ],
        capacities: { '1': 15 },
      });
      assign(h, p, seeded[0], people.ada);
    });
    const [a, b, c] = ids;
    const urgent = vid();
    const recorded: Recorded = { commands: [], memberships: [] };
    const ports = makePorts(handler, projectId, recorded);

    const applied = await applyWhatIfPatch(
      {
        patch: {
          orderedScope: [urgent, a],
          assignmentOverrides: { [urgent]: [people.ada] },
        },
        addedFact: {
          id: urgent,
          fact: { effortPoints: 16 },
          title: 'Urgent',
        },
        baselineScope: [a, b, c],
      },
      ports,
    );
    expect(applied).toBe(true);

    expect(recorded.memberships).toContainEqual({ featureId: urgent, included: true });
    expect(recorded.memberships).toContainEqual({ featureId: b, included: false });
    expect(recorded.memberships).toContainEqual({ featureId: c, included: false });

    const optimistic = optimisticPlan(ports)!;
    const persisted = persistedPlan(projectId);
    expect(optimistic.selectedFeatureIds).toEqual([urgent, a]);
    expect(persisted.selectedFeatureIds).toEqual([urgent, a]);
    expect(optimistic.parallelGroups).toEqual([]);
    expect(persisted.parallelGroups).toEqual([]);
    expect(persisted.assignments[urgent]).toEqual([people.ada]);
    expect(optimistic.assignments[urgent]).toEqual([people.ada]);
    expect(persisted.sprintPlan).toEqual({
      placements: [{ itemId: a, sprint: 1 }],
      capacities: { '1': 15 },
    });
    expect(optimistic.sprintPlan).toEqual({
      placements: [{ itemId: a, sprint: 1 }],
      capacities: { '1': 15 },
    });
  });

  it('clears a deferred placement, assignment and blocker from a stale optimistic prev with no moves', async () => {
    const ctx: { ada: string } = { ada: '' };
    const { handler, projectId, ids } = await seedProject(3, ({ handler: h, projectId: p, ids: seeded }) => {
      setPolicy(h, p);
      ctx.ada = addPerson(h, p, 'Ada');
      setSprintPlan(h, p, {
        placements: [
          { itemId: seeded[0], sprint: 1 },
          { itemId: seeded[2], sprint: 2 },
        ],
        capacities: { '1': 15 },
      });
      assign(h, p, seeded[2], ctx.ada);
      block(h, p, seeded[2]);
    });
    const [a, b, c] = ids;
    const recorded: Recorded = { commands: [], memberships: [] };
    const staleSnapshot = persistedPlan(projectId);
    // React's `prev` is held frozen at the pre-mutation snapshot throughout.
    const ports = makePorts(handler, projectId, recorded, { frozenPlan: staleSnapshot });

    const applied = await applyWhatIfPatch(
      { patch: { orderedScope: [a, b] }, baselineScope: [a, b, c] },
      ports,
    );
    expect(applied).toBe(true);

    expect(recorded.memberships).toContainEqual({ featureId: c, included: false });
    expect(recorded.commands.filter((cmd) => cmd.type === 'MoveForecastFeature')).toEqual([]);

    const optimistic = optimisticPlan(ports)!;
    const persisted = persistedPlan(projectId);
    for (const plan of [optimistic, persisted]) {
      expect(plan.selectedFeatureIds).toEqual([a, b]);
      expect(plan.assignments[c]).toBeUndefined();
      expect(plan.blockedFeatureIds).not.toContain(c);
      expect(plan.sprintPlan).toEqual({
        placements: [{ itemId: a, sprint: 1 }],
        capacities: { '1': 15 },
      });
    }
  });
});

describe('applyWhatIfPatch (post-baseline additions)', () => {
  it('keeps items added to the live forecast after baseline capture', async () => {
    const ctx: { ada: string } = { ada: '' };
    const { handler, projectId, ids } = await seedProject(3, ({ handler: h, projectId: p, ids: seeded }) => {
      setPolicy(h, p);
      ctx.ada = addPerson(h, p, 'Ada');
      setSprintPlan(h, p, {
        placements: [
          { itemId: seeded[1], sprint: 1 },
          { itemId: seeded[2], sprint: 2 },
        ],
        capacities: { '1': 15 },
      });
      assign(h, p, seeded[1], ctx.ada);
      assign(h, p, seeded[2], ctx.ada);
      block(h, p, seeded[2]);
    });
    const [a, b, c] = ids;
    const recorded: Recorded = { commands: [], memberships: [] };
    const ports = makePorts(handler, projectId, recorded);

    // Baseline captured when the scope was [A, B]; C arrives afterwards.
    const applied = await applyWhatIfPatch(
      { patch: { orderedScope: [a] }, baselineScope: [a, b] },
      ports,
    );
    expect(applied).toBe(true);

    expect(recorded.memberships).toContainEqual({ featureId: b, included: false });
    expect(recorded.memberships).not.toContainEqual({ featureId: c, included: false });

    const optimistic = optimisticPlan(ports)!;
    const persisted = persistedPlan(projectId);
    expect(optimistic.selectedFeatureIds).toEqual([a, c]);
    expect(persisted.selectedFeatureIds).toEqual([a, c]);
    expect(persisted.assignments[c]).toEqual([ctx.ada]);
    expect(persisted.blockedFeatureIds).toContain(c);
    expect(persisted.sprintPlan).toEqual({
      placements: [{ itemId: c, sprint: 2 }],
      capacities: { '1': 15 },
    });
    expect(optimistic.assignments[c]).toEqual([ctx.ada]);
    expect(optimistic.sprintPlan).toEqual({
      placements: [{ itemId: c, sprint: 2 }],
      capacities: { '1': 15 },
    });
  });

  it('appends post-baseline additions after a non-deferring scope', async () => {
    const ctx: { ada: string } = { ada: '' };
    const { handler, projectId, ids } = await seedProject(3, ({ handler: h, projectId: p, ids: seeded }) => {
      setPolicy(h, p);
      ctx.ada = addPerson(h, p, 'Ada');
      setSprintPlan(h, p, {
        placements: [{ itemId: seeded[2], sprint: 2 }],
        capacities: { '1': 15 },
      });
      assign(h, p, seeded[2], ctx.ada);
      block(h, p, seeded[2]);
    });
    const [a, b, c] = ids;
    const urgent = vid();
    const recorded: Recorded = { commands: [], memberships: [] };
    const ports = makePorts(handler, projectId, recorded);

    const applied = await applyWhatIfPatch(
      {
        patch: { orderedScope: [urgent, a, b] },
        addedFact: { id: urgent, fact: { effortPoints: 16 }, title: 'Urgent' },
        baselineScope: [a, b],
      },
      ports,
    );
    expect(applied).toBe(true);

    expect(recorded.memberships.filter((m) => !m.included)).toEqual([]);
    const optimistic = optimisticPlan(ports)!;
    const persisted = persistedPlan(projectId);
    expect(optimistic.selectedFeatureIds).toEqual([urgent, a, b, c]);
    expect(persisted.selectedFeatureIds).toEqual([urgent, a, b, c]);
    expect(persisted.assignments[c]).toEqual([ctx.ada]);
    expect(persisted.blockedFeatureIds).toContain(c);
    expect(persisted.sprintPlan).toEqual({
      placements: [{ itemId: c, sprint: 2 }],
      capacities: { '1': 15 },
    });
  });
});

describe('applyForecastSequence', () => {
  it('reconciles the optimistic plan to the post-exclusion order when the move batch fails', async () => {
    const ctx: { ada: string; other: string } = { ada: '', other: '' };
    const { handler, projectId, ids } = await seedProject(3, ({ handler: h, projectId: p, ids: seeded }) => {
      setPolicy(h, p);
      ctx.ada = addPerson(h, p, 'Ada');
      setSprintPlan(h, p, {
        placements: [{ itemId: seeded[2], sprint: 2 }],
        capacities: { '1': 15 },
      });
      assign(h, p, seeded[2], ctx.ada);
      ctx.other = createProject(h);
    });
    const [a, b, c] = ids;
    const recorded: Recorded = { commands: [], memberships: [] };
    const staleSnapshot = persistedPlan(projectId);
    const ports = makePorts(handler, projectId, recorded, {
      frozenPlan: staleSnapshot,
      failMoves: true,
    });

    const applied = await applyWhatIfPatch(
      { patch: { orderedScope: [b, a] }, baselineScope: [a, b, c] },
      ports,
    );
    // The exclusion committed; the reorder was refused (e.g. STORAGE_NOT_READY
    // with no refresh to reconcile the state).
    expect(applied).toBe(false);

    const optimistic = optimisticPlan(ports)!;
    const persisted = persistedPlan(projectId);
    expect(optimistic.selectedFeatureIds).toEqual([a, b]);
    expect(persisted.selectedFeatureIds).toEqual([a, b]);
    expect(persisted.assignments[c]).toBeUndefined();
    expect(persisted.sprintPlan).toEqual({ placements: [], capacities: { '1': 15 } });
    expect(optimistic.sprintPlan).toEqual({ placements: [], capacities: { '1': 15 } });
  });

  it('reconciles the optimistic plan and returns false when dispatchMoves rejects after a successful exclusion', async () => {
    const ctx: { ada: string } = { ada: '' };
    const { handler, projectId, ids } = await seedProject(3, ({ handler: h, projectId: p, ids: seeded }) => {
      setPolicy(h, p);
      ctx.ada = addPerson(h, p, 'Ada');
      setSprintPlan(h, p, {
        placements: [{ itemId: seeded[2], sprint: 2 }],
        capacities: { '1': 15 },
      });
      assign(h, p, seeded[2], ctx.ada);
    });
    const [a, b, c] = ids;
    const recorded: Recorded = { commands: [], memberships: [] };
    const staleSnapshot = persistedPlan(projectId);
    const rejection = new Error('worker query failed');
    const errors: unknown[] = [];
    const ports = makePorts(handler, projectId, recorded, {
      frozenPlan: staleSnapshot,
      rejectMovesError: rejection,
      onDispatchError: (error) => errors.push(error),
    });

    const applied = await applyWhatIfPatch(
      { patch: { orderedScope: [b, a] }, baselineScope: [a, b, c] },
      ports,
    );
    // The exclusion committed and the reorder was rejected: the call resolves
    // to false (never rejecting) after reconciling the optimistic order.
    expect(applied).toBe(false);
    expect(errors).toEqual([rejection]);

    expect(recorded.memberships).toContainEqual({ featureId: c, included: false });
    const optimistic = optimisticPlan(ports)!;
    const persisted = persistedPlan(projectId);
    expect(optimistic.selectedFeatureIds).toEqual([a, b]);
    expect(persisted.selectedFeatureIds).toEqual([a, b]);
    expect(persisted.assignments[c]).toBeUndefined();
    expect(optimistic.assignments[c]).toBeUndefined();
    expect(persisted.sprintPlan).toEqual({ placements: [], capacities: { '1': 15 } });
    expect(optimistic.sprintPlan).toEqual({ placements: [], capacities: { '1': 15 } });
  });

  it('logs a rejected move batch via console.error and spares another project’s plan', async () => {
    const { handler, projectId, ids } = await seedProject(2);
    const [a, b] = ids;
    const otherProjectId = createProject(handler);
    const otherId = addFeatureNode(handler, otherProjectId, 'Other item', 10);
    includeFeature(handler, otherProjectId, otherId);
    const otherPlan = persistedPlan(otherProjectId);
    const rejection = new Error('worker query failed');
    const logged: unknown[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      logged.push(...args);
    });
    let applied = true;
    try {
      applied = await applyForecastSequence(
        { projectId, featureIds: [b, a], parallelGroups: [] },
        {
          getCurrentPlan: () => persistedPlan(projectId),
          updateOptimisticPlan: (updater) => {
            // The active project switched before the rejection lands: only the
            // affected project may be reconciled.
            const next = updater(otherPlan);
            expect(next).toBe(otherPlan);
          },
          dispatchMoves: async () => {
            throw rejection;
          },
        },
      );
    } finally {
      spy.mockRestore();
    }
    expect(applied).toBe(false);
    expect(logged).toContain(rejection);
    expect(persistedPlan(projectId).selectedFeatureIds).toEqual([a, b]);
  });


  it('leaves another project’s plan untouched when the move batch is rejected', async () => {
    const { handler, projectId, ids } = await seedProject(2);
    const [a, b] = ids;
    const otherProjectId = createProject(handler);
    const otherId = addFeatureNode(handler, otherProjectId, 'Other item', 10);
    includeFeature(handler, otherProjectId, otherId);
    const otherPlan = persistedPlan(otherProjectId);

    const recorded: Recorded = { commands: [], memberships: [] };
    const ports = makePorts(handler, projectId, recorded, { failMoves: true });
    const applied = await applyForecastSequence(
      { projectId, featureIds: [b, a], parallelGroups: [] },
      {
        getCurrentPlan: () => persistedPlan(projectId),
        updateOptimisticPlan: (updater) => {
          // The active project switched to the other project before the
          // rejection lands: only the affected project may be reconciled.
          const next = updater(otherPlan);
          expect(next).toBe(otherPlan);
        },
        dispatchMoves: async () => false,
      },
    );
    expect(applied).toBe(false);
    expect(persistedPlan(projectId).selectedFeatureIds).toEqual([a, b]);
  });

  it('returns true without dispatching when the diff is empty', async () => {
    const { projectId, ids } = await seedProject(2);
    const dispatched: unknown[] = [];
    const applied = await applyForecastSequence(
      { projectId, featureIds: [ids[0], ids[1]], parallelGroups: [] },
      {
        getCurrentPlan: () => persistedPlan(projectId),
        updateOptimisticPlan: () => {},
        dispatchMoves: async (intents) => {
          dispatched.push(intents);
          return true;
        },
      },
    );
    expect(applied).toBe(true);
    expect(dispatched).toEqual([]);
  });
});

describe('applyWhatIfPatch (chosen-people strategy)', () => {
  it('applies added fact, parallel groups and assignment overrides against the repository', async () => {
    const ctx: { ada: string } = { ada: '' };
    const { handler, projectId, ids } = await seedProject(2, ({ handler: h, projectId: p }) => {
      setPolicy(h, p);
      ctx.ada = addPerson(h, p, 'Ada');
    });
    const [a, b] = ids;
    const urgent = vid();
    const recorded: Recorded = { commands: [], memberships: [] };
    const ports = makePorts(handler, projectId, recorded);

    const applied = await applyWhatIfPatch(
      {
        patch: {
          orderedScope: [urgent, a, b],
          parallelGroups: [{ featureIds: [urgent, a, b] }],
          assignmentOverrides: { [urgent]: [ctx.ada] },
        },
        addedFact: { id: urgent, fact: { effortPoints: 16 }, title: 'Urgent' },
        baselineScope: [a, b],
      },
      ports,
    );
    expect(applied).toBe(true);

    const persisted = persistedPlan(projectId);
    const optimistic = optimisticPlan(ports)!;
    expect(persisted.selectedFeatureIds).toEqual([urgent, a, b]);
    expect(optimistic.selectedFeatureIds).toEqual([urgent, a, b]);
    expect(persisted.parallelGroups).toEqual([{ featureIds: [urgent, a, b] }]);
    expect(optimistic.parallelGroups).toEqual([{ featureIds: [urgent, a, b] }]);
    expect(persisted.assignments[urgent]).toEqual([ctx.ada]);
    expect(optimistic.assignments[urgent]).toEqual([ctx.ada]);
  });
});

describe('applyWhatIfPatch (abort on refused membership)', () => {
  /** Ports whose membership call refuses the first `included`/`excluded` match. */
  function refusingPorts(
    handler: Handler,
    projectId: string,
    recorded: Recorded,
    refuse: { featureId?: string; included?: boolean },
  ): ApplyWhatIfPorts {
    const base = makePorts(handler, projectId, recorded);
    return {
      ...base,
      setForecastMembership: async (featureId, included, sprintPlan) => {
        if (
          (refuse.featureId === undefined || refuse.featureId === featureId) &&
          (refuse.included === undefined || refuse.included === included)
        ) {
          recorded.memberships.push({ featureId, included });
          return false;
        }
        return base.setForecastMembership(featureId, included, sprintPlan);
      },
    };
  }

  it('stops when including the added fact is refused', async () => {
    const { handler, projectId, ids } = await seedProject(2);
    const [a, b] = ids;
    const urgent = vid();
    const recorded: Recorded = { commands: [], memberships: [] };
    const ports = refusingPorts(handler, projectId, recorded, { featureId: urgent, included: true });

    const applied = await applyWhatIfPatch(
      {
        patch: { orderedScope: [urgent, a], assignmentOverrides: { [urgent]: [vid()] } },
        addedFact: { id: urgent, fact: { effortPoints: 16 }, title: 'Urgent' },
        baselineScope: [a, b],
      },
      ports,
    );
    expect(applied).toBe(false);
    expect(recorded.memberships).toEqual([{ featureId: urgent, included: true }]);
    expect(recorded.commands.filter((cmd) => cmd.type === 'SetForecastMembership')).toEqual([]);
    expect(recorded.commands.filter((cmd) => cmd.type === 'SetForecastAssignment')).toEqual([]);
    expect(recorded.commands.filter((cmd) => cmd.type === 'MoveForecastFeature')).toEqual([]);
    expect(persistedPlan(projectId).selectedFeatureIds).toEqual([a, b]);
  });

  it('stops when excluding a deferred item is refused', async () => {
    const ctx: { ada: string } = { ada: '' };
    const { handler, projectId, ids } = await seedProject(3, ({ handler: h, projectId: p, ids: seeded }) => {
      setPolicy(h, p);
      ctx.ada = addPerson(h, p, 'Ada');
      assign(h, p, seeded[0], ctx.ada);
    });
    const [a, b, c] = ids;
    const recorded: Recorded = { commands: [], memberships: [] };
    const ports = refusingPorts(handler, projectId, recorded, { featureId: b, included: false });

    const applied = await applyWhatIfPatch(
      {
        patch: { orderedScope: [a], assignmentOverrides: { [a]: [] } },
        baselineScope: [a, b, c],
      },
      ports,
    );
    expect(applied).toBe(false);
    // B's exclusion was refused, so C's exclusion, assignments and moves never ran.
    expect(recorded.memberships).toEqual([{ featureId: b, included: false }]);
    expect(recorded.commands.filter((cmd) => cmd.type === 'SetForecastAssignment')).toEqual([]);
    expect(recorded.commands.filter((cmd) => cmd.type === 'MoveForecastFeature')).toEqual([]);
    expect(persistedPlan(projectId).selectedFeatureIds).toEqual([a, b, c]);
    expect(persistedPlan(projectId).assignments[a]).toEqual([ctx.ada]);
  });
});

describe('applyForecastSequence (post-commit refresh failure, BF-cebd89e2)', () => {
  /** Move `featureIds` into the given order through the real repository. */
  function commitMoves(
    handler: Handler,
    projectId: string,
    intents: readonly import('./forecast-sequence-diff').ForecastMoveIntent[],
  ): number {
    let base = revisionOf(projectId);
    for (const intent of intents) {
      const move = createMoveForecastFeatureWireCommand(createMoveForecastFeatureCommand({
        commandId: vid(),
        projectId,
        baseRevision: base,
        featureId: intent.featureId,
        afterId: intent.afterId,
        beforeId: intent.beforeId,
        intendedIndex: intent.intendedIndex,
        groupChange: intent.groupChange,
      }));
      const outcome = handler.apply(Object.freeze({ ...move, baseRevision: base, expectedRevision: base + 1 }) as ProductCommand);
      if (outcome.type !== 'ProductCommandApplied') throw new Error('seed move rejected');
      base += 1;
    }
    return base;
  }

  /** A React-like optimistic plan cell. */
  function planCell(initial: ForecastPlan | null) {
    let optimistic = initial;
    return {
      get: (): ForecastPlan | null => optimistic,
      set: (updater: (prev: ForecastPlan | null) => ForecastPlan | null): void => {
        optimistic = updater(optimistic);
      },
    };
  }

  /**
   * The ports a batch-triggered forecast refresh needs, over a harness that
   * can make any post-commit query reject.
   */
  function batchTrackingPorts(
    handler: Handler,
    projectId: string,
    options: { readonly failNodes?: boolean } = {},
  ): DispatchBatchAndTrackPorts<{ nodes: readonly unknown[] }, never, BatchTrackProjectSummary> {
    let revision = revisionOf(projectId);
    return {
      dispatchBatch: async (commands): Promise<readonly CommandDispatched[]> => {
        const results = commands.map((command) => {
          const applied = handler.apply(
            Object.freeze({ ...command, baseRevision: revision, expectedRevision: revision + 1 }) as ProductCommand,
          );
          if (applied.type !== 'ProductCommandApplied') throw new Error('batch component rejected');
          revision += 1;
          return Object.freeze({
            type: 'CommandDispatched' as const,
            commandId: command.commandId,
            projectId,
            result: applied,
          });
        });
        return Object.freeze(results);
      },
      reconcileAtomicBatchRevision: () => {},
      formatRejection: () => ({ cause: 'cause', resultingState: 'state' }),
      setStatusMessage: () => {},
      queryProjectNodes: async () => {
        if (options.failNodes) throw new Error('outline read failed');
        return { nodes: [] };
      },
      applyOutlineModel: () => {},
      queryAffectedReasons: async () => [],
      setAffectedReasons: () => {},
      refreshWorkspaceOverview: async () => {},
      queryProjects: async () => [{ id: projectId, name: 'What-if', revision }],
      setProjects: () => {},
      refreshForecast: () => Promise.resolve(),
    };
  }

  it('keeps a committed order and reconciles to the repository when the post-commit refresh rejects', async () => {
    const { handler, projectId, ids } = await seedProject(3);
    const [a, b, c] = ids;
    const cell = planCell(persistedPlan(projectId));
    const errors: unknown[] = [];

    const applied = await applyForecastSequence(
      { projectId, featureIds: [c, b, a], parallelGroups: [] },
      {
        getCurrentPlan: cell.get,
        updateOptimisticPlan: cell.set,
        onDispatchError: (error) => errors.push(error),
        readAuthoritativePlan: async () => persistedPlan(projectId),
        dispatchMoves: async (intents): Promise<ForecastMoveDispatchOutcome> => {
          const base = revisionOf(projectId);
          const commands = intents.map((intent, index) => createMoveForecastFeatureWireCommand(
            createMoveForecastFeatureCommand({
              commandId: vid(),
              projectId,
              baseRevision: base + index,
              featureId: intent.featureId,
              afterId: intent.afterId,
              beforeId: intent.beforeId,
              intendedIndex: intent.intendedIndex,
              groupChange: intent.groupChange,
            }),
          ));
          // The batch commits, but the outline read that follows it rejects.
          const outcome: BatchTrackOutcome | undefined = await dispatchBatchAndTrack(
            commands,
            batchTrackingPorts(handler, projectId, { failNodes: true }),
          );
          if (outcome?.kind === 'applied') {
            return Object.freeze({ kind: 'applied' as const, refreshFailed: outcome.refreshFailed });
          }
          return outcome?.kind === 'failed'
            ? Object.freeze({ kind: 'uncertain' as const })
            : Object.freeze({ kind: 'rejected' as const });
        },
      },
    );

    expect(errors).toEqual([]);
    expect(applied).toBe(true);
    // The committed order is persisted AND shown: the failed refresh did not
    // roll the move back.
    expect(persistedPlan(projectId).selectedFeatureIds).toEqual([c, b, a]);
    expect(cell.get()!.selectedFeatureIds).toEqual([c, b, a]);
  });

  it('keeps the optimistic committed order when the authoritative read fails or reports nothing', async () => {
    for (const mode of ['throws', 'null'] as const) {
      const { projectId, ids } = await seedProject(3);
      const [a, b, c] = ids;
      const cell = planCell(persistedPlan(projectId));
      const errors: unknown[] = [];
      const readError = new Error('snapshot read failed');

      const applied = await applyForecastSequence(
        { projectId, featureIds: [c, b, a], parallelGroups: [] },
        {
          getCurrentPlan: cell.get,
          updateOptimisticPlan: cell.set,
          onDispatchError: (error) => errors.push(error),
          readAuthoritativePlan: async () => {
            if (mode === 'throws') throw readError;
            return null;
          },
          dispatchMoves: async () => Object.freeze({ kind: 'applied' as const, refreshFailed: true }),
        },
      );

      expect(applied).toBe(true);
      expect(cell.get()!.selectedFeatureIds).toEqual([c, b, a]);
      if (mode === 'throws') expect(errors).toEqual([readError]);
      else expect(errors).toEqual([]);
    }
  });

  it('adopts the authoritative committed plan for an uncertain dispatch instead of rolling back', async () => {
    for (const dispatch of ['uncertain', 'throws'] as const) {
      const { handler, projectId, ids } = await seedProject(3);
      const [a, b, c] = ids;
      const cell = planCell(persistedPlan(projectId));
      const errors: unknown[] = [];

      const applied = await applyForecastSequence(
        { projectId, featureIds: [c, b, a], parallelGroups: [] },
        {
          getCurrentPlan: cell.get,
          updateOptimisticPlan: cell.set,
          onDispatchError: (error) => errors.push(error),
          readAuthoritativePlan: async () => persistedPlan(projectId),
          dispatchMoves: async (intents): Promise<ForecastMoveDispatchOutcome> => {
            // The repository committed the move, but the reply was lost.
            commitMoves(handler, projectId, intents);
            if (dispatch === 'throws') throw new Error('IPC lost after commit');
            return Object.freeze({ kind: 'uncertain' as const });
          },
        },
      );

      expect(applied).toBe(false);
      expect(cell.get()!.selectedFeatureIds).toEqual([c, b, a]);
      expect(persistedPlan(projectId).selectedFeatureIds).toEqual([c, b, a]);
      if (dispatch === 'throws') expect(errors).toHaveLength(1);
    }
  });

  it('adopts the persisted plan for an uncertain dispatch that did not commit', async () => {
    const { projectId, ids } = await seedProject(3);
    const [a, b, c] = ids;
    const cell = planCell(persistedPlan(projectId));

    const applied = await applyForecastSequence(
      { projectId, featureIds: [c, b, a], parallelGroups: [] },
      {
        getCurrentPlan: cell.get,
        updateOptimisticPlan: cell.set,
        readAuthoritativePlan: async () => persistedPlan(projectId),
        dispatchMoves: async () => Object.freeze({ kind: 'uncertain' as const }),
      },
    );

    expect(applied).toBe(false);
    // The optimistic reorder was never committed: the persisted order wins.
    expect(cell.get()!.selectedFeatureIds).toEqual([a, b, c]);
    expect(persistedPlan(projectId).selectedFeatureIds).toEqual([a, b, c]);
  });

  it('rolls back to the tracked prior order when an uncertain dispatch cannot read the repository', async () => {
    const ctx: { ada: string } = { ada: '' };
    const { handler, projectId, ids } = await seedProject(3, ({ handler: h, projectId: p, ids: seeded }) => {
      setPolicy(h, p);
      ctx.ada = addPerson(h, p, 'Ada');
      setSprintPlan(h, p, { placements: [{ itemId: seeded[2], sprint: 2 }], capacities: { '1': 15 } });
      assign(h, p, seeded[2], ctx.ada);
    });
    const [a, b, c] = ids;
    const cell = planCell(persistedPlan(projectId));
    const errors: unknown[] = [];
    const readError = new Error('snapshot read failed');

    const applied = await applyForecastSequence(
      { projectId, featureIds: [b, a], parallelGroups: [] },
      {
        getCurrentPlan: cell.get,
        updateOptimisticPlan: cell.set,
        onDispatchError: (error) => errors.push(error),
        readAuthoritativePlan: async () => {
          throw readError;
        },
        dispatchMoves: async () => Object.freeze({ kind: 'uncertain' as const }),
      },
    );

    expect(applied).toBe(false);
    expect(errors).toEqual([readError]);
    expect(cell.get()!.selectedFeatureIds).toEqual([a, b, c]);
  });

  it('spares a newer move for the same project when a delayed authoritative read settles late', async () => {
    for (const delayed of ['older-plan', 'null'] as const) {
      const { projectId, ids } = await seedProject(3);
      const [a, b, c] = ids;
      const tracker = createForecastProjectVersionTracker();
      const cell = planCell(persistedPlan(projectId));

      let releaseFirstRead!: () => void;
      const firstReadGate = new Promise<void>((resolve) => {
        releaseFirstRead = resolve;
      });
      let firstReadReached!: () => void;
      const firstReadStarted = new Promise<void>((resolve) => {
        firstReadReached = resolve;
      });

      // Move #1: its authoritative read is held open while Move #2 completes.
      const first = applyForecastSequence(
        { projectId, featureIds: [c, b, a], parallelGroups: [] },
        {
          getCurrentPlan: cell.get,
          updateOptimisticPlan: cell.set,
          versionTracker: tracker,
          readAuthoritativePlan: async () => {
            firstReadReached();
            await firstReadGate;
            // The read answers with the order from before Move #2 (or nothing).
            return delayed === 'null' ? null : persistedPlan(projectId);
          },
          dispatchMoves: async () => Object.freeze({ kind: 'uncertain' as const }),
        },
      );

      await firstReadStarted;
      // Move #2 lands for the same project and takes ownership of the plan.
      const second = await applyForecastSequence(
        { projectId, featureIds: [b, a, c], parallelGroups: [] },
        {
          getCurrentPlan: cell.get,
          updateOptimisticPlan: cell.set,
          versionTracker: tracker,
          dispatchMoves: async () => Object.freeze({ kind: 'applied' as const, refreshFailed: false }),
        },
      );
      expect(second).toBe(true);
      expect(cell.get()!.selectedFeatureIds).toEqual([b, a, c]);

      releaseFirstRead();
      expect(await first).toBe(false);
      // Move #2's newer order survives Move #1's late read and rollback.
      expect(cell.get()!.selectedFeatureIds).toEqual([b, a, c]);
    }
  });

  it('leaves another project untouched when the active project switches before the read settles', async () => {
    for (const outcome of ['applied-refresh-failed', 'uncertain'] as const) {
      const { handler, projectId, ids } = await seedProject(2);
      const [a, b] = ids;
      const otherProjectId = createProject(handler);
      const otherId = addFeatureNode(handler, otherProjectId, 'Other item', 10);
      includeFeature(handler, otherProjectId, otherId);
      const otherPlan = persistedPlan(otherProjectId);
      const tracker = createForecastProjectVersionTracker();
      const cell = planCell(persistedPlan(projectId));

      let releaseRead!: () => void;
      const readGate = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      let readReached!: () => void;
      const readStarted = new Promise<void>((resolve) => {
        readReached = resolve;
      });

      const running = applyForecastSequence(
        { projectId, featureIds: [b, a], parallelGroups: [] },
        {
          getCurrentPlan: cell.get,
          updateOptimisticPlan: cell.set,
          versionTracker: tracker,
          readAuthoritativePlan: async () => {
            readReached();
            await readGate;
            // A plan that belongs to a foreign project is never adopted.
            return otherPlan;
          },
          dispatchMoves: async () => outcome === 'uncertain'
            ? Object.freeze({ kind: 'uncertain' as const })
            : Object.freeze({ kind: 'applied' as const, refreshFailed: true }),
        },
      );

      await readStarted;
      // The active project switched: the optimistic cell now holds the other
      // project's plan.
      cell.set(() => otherPlan);
      releaseRead();
      await running;

      expect(cell.get()).toBe(otherPlan);
      expect(cell.get()!.projectId).toBe(otherProjectId);
    }
  });
});
