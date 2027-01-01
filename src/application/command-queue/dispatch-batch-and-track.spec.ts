/**
 * Tracking a committed grouped edit (BF-cebd89e2, Story 27.2).
 *
 * A grouped edit commits as ONE repository transaction, but the read-model
 * refreshes that follow it run after the commit. These tests pin the two
 * behaviours the caller depends on:
 *
 * - A failed tracking hook, refresh query, or synchronous `refreshForecast`
 *   never turns a committed batch into a rejected or failed outcome, and never
 *   skips the remaining refresh steps.
 * - An *unconfirmed* batch (the dispatch threw) reconciles the orchestrator's
 *   uncertain-batch gate from an authoritative project read — retrying from
 *   the final refresh when the first read fails — and reports incomplete
 *   recovery when the gate stays closed.
 */

import { describe, expect, it, vi } from 'vitest';
import { CommandQueueOrchestrator, type CommandDispatched } from './command-queue-orchestrator';
import { dispatchBatchAndTrack, type DispatchBatchAndTrackPorts } from './dispatch-batch-and-track';
import type { ProductCommand, ProductCommandApplied, ProductCommandRejected } from '../../contracts/repository-commands';
import { createChangeSet } from '../../contracts/change-set';
import type { AffectedReason } from '../../contracts/analysis-protocol';
import type { OutlineReadModel } from '../outline/outline-read-model';
import { createUuidV7, PROTOCOL_VERSION } from '../../../spikes/phase-0-durability/src/command-receipt';

const projectId = '0198a000-0000-7000-8000-000000000002';
const otherProjectId = '0198a000-0000-7000-8000-000000000003';

function command(baseRevision = 4, id = createUuidV7()): ProductCommand {
  return Object.freeze({
    type: 'SetNodeTitle',
    protocolVersion: PROTOCOL_VERSION,
    commandId: id,
    projectId,
    baseRevision,
    expectedRevision: baseRevision + 1,
    nodeId: '0198a000-0000-7000-8000-000000000004',
    title: 'Synthetic title',
  });
}

function applied(cmd: ProductCommand, withChangeSet = true): ProductCommandApplied {
  return Object.freeze({
    type: 'ProductCommandApplied',
    protocolVersion: PROTOCOL_VERSION,
    commandId: cmd.commandId,
    projectId: cmd.projectId,
    baseRevision: cmd.baseRevision,
    targetRevision: cmd.expectedRevision,
    outcome: 'VfsCommitAccepted',
    disposition: 'NewCommit',
    ...(withChangeSet
      ? {
          changeSet: createChangeSet({
            projectId: cmd.projectId,
            baseRevision: cmd.baseRevision,
            targetRevision: cmd.expectedRevision,
            changes: [],
          }),
        }
      : {}),
  });
}

function dispatched(cmd: ProductCommand, withChangeSet = true): CommandDispatched {
  return Object.freeze({
    type: 'CommandDispatched' as const,
    commandId: cmd.commandId,
    projectId: cmd.projectId,
    result: applied(cmd, withChangeSet),
  });
}

function rejectedDispatched(cmd: ProductCommand, code: ProductCommandRejected['code']): CommandDispatched {
  const rejection: ProductCommandRejected = Object.freeze({
    type: 'ProductCommandRejected',
    protocolVersion: PROTOCOL_VERSION,
    commandId: cmd.commandId,
    projectId: cmd.projectId,
    code,
  });
  return Object.freeze({
    type: 'CommandDispatched' as const,
    commandId: cmd.commandId,
    projectId: cmd.projectId,
    result: rejection,
  });
}

type Harness = {
  readonly ports: DispatchBatchAndTrackPorts;
  readonly calls: string[];
  readonly statuses: string[];
  readonly errors: { context: string; error: unknown }[];
  readonly recorded: { command: ProductCommand; changeSet: unknown }[];
  readonly deltas: unknown[];
  readonly models: unknown[];
  readonly reasons: unknown[];
  readonly projectLists: unknown[][];
  readonly reconciliations: { projectId: string; revision: number }[];
  readonly forecastCalls: string[];
  setReconcile: (fn: (projectId: string, revision: number) => void) => void;
  setQueryProjects: (fn: () => Promise<readonly { id: string; name: string; revision: number }[]>) => void;
  setQueryProjectNodes: (fn: (projectId: string) => Promise<OutlineReadModel>) => void;
  setQueryAffectedReasons: (fn: (projectId: string) => Promise<readonly AffectedReason[]>) => void;
  setRefreshOverview: (fn: () => Promise<void>) => void;
  setRefreshForecast: (fn: (projectId: string) => unknown) => void;
  setDispatchBatch: (fn: (commands: readonly ProductCommand[]) => Promise<readonly CommandDispatched[]>) => void;
  useOrchestrator: (orchestrator: CommandQueueOrchestrator) => void;
};

function harness(overrides?: Partial<{ dispatchBatch: (commands: readonly ProductCommand[]) => Promise<readonly CommandDispatched[]> }>): Harness {
  const calls: string[] = [];
  const statuses: string[] = [];
  const errors: { context: string; error: unknown }[] = [];
  const recorded: { command: ProductCommand; changeSet: unknown }[] = [];
  const deltas: unknown[] = [];
  const models: unknown[] = [];
  const reasons: unknown[] = [];
  const projectLists: unknown[][] = [];
  const reconciliations: { projectId: string; revision: number }[] = [];
  const forecastCalls: string[] = [];

  let dispatchBatchImpl =
    overrides?.dispatchBatch ??
    (async (commands: readonly ProductCommand[]) => Object.freeze(commands.map((cmd) => dispatched(cmd))));
  let queryProjectsImpl = async () => [
    { id: projectId, name: 'Project', revision: 6 },
    { id: otherProjectId, name: 'Other', revision: 2 },
  ];
  let queryProjectNodesImpl = async (pid: string): Promise<OutlineReadModel> => ({
    projectId: pid,
    projectRevision: 6,
    nodes: [],
  });
  let queryAffectedReasonsImpl = async (_pid: string) => Object.freeze([]) as readonly AffectedReason[];
  let refreshOverviewImpl = async () => {};
  let reconcileImpl = (pid: string, revision: number) => {
    reconciliations.push({ projectId: pid, revision });
  };
  let refreshForecastImpl: (pid: string) => unknown = (pid: string) => {
    forecastCalls.push(pid);
    return Promise.resolve();
  };

  let dispatchBatchOverride: DispatchBatchAndTrackPorts['dispatchBatch'] | null = null;
  let reconcileOverride: DispatchBatchAndTrackPorts['reconcileAtomicBatchRevision'] | null = null;

  const ports: DispatchBatchAndTrackPorts = {
    dispatchBatch: (commands) => {
      calls.push('dispatchBatch');
      return dispatchBatchOverride ? dispatchBatchOverride(commands) : dispatchBatchImpl(commands);
    },
    reconcileAtomicBatchRevision: (pid, revision) => {
      calls.push('reconcile');
      if (reconcileOverride) {
        reconcileOverride(pid, revision);
        return;
      }
      reconcileImpl(pid, revision);
    },
    formatRejection: (rejected) => ({
      cause: `cause:${rejected.code}`,
      resultingState: 'resulting state',
    }),
    setStatusMessage: (message) => {
      calls.push('setStatusMessage');
      statuses.push(message);
    },
    beginUndoGroup: (pid) => {
      calls.push(`beginUndoGroup:${pid}`);
    },
    recordAppliedCommand: (cmd, changeSet) => {
      calls.push('recordAppliedCommand');
      recorded.push({ command: cmd, changeSet });
    },
    endUndoGroup: () => {
      calls.push('endUndoGroup');
    },
    applySearchChangeSet: () => {
      calls.push('applySearchChangeSet');
    },
    sendAnalysisDelta: (delta) => {
      calls.push('sendAnalysisDelta');
      deltas.push(delta);
    },
    queryProjectNodes: (pid) => {
      calls.push('queryProjectNodes');
      return queryProjectNodesImpl(pid);
    },
    applyOutlineModel: (model) => {
      calls.push('applyOutlineModel');
      models.push(model);
    },
    queryAffectedReasons: (pid) => {
      calls.push('queryAffectedReasons');
      return queryAffectedReasonsImpl(pid);
    },
    setAffectedReasons: (next) => {
      calls.push('setAffectedReasons');
      reasons.push(next);
    },
    refreshWorkspaceOverview: () => {
      calls.push('refreshWorkspaceOverview');
      return refreshOverviewImpl().then(() => {
        calls.push('refreshWorkspaceOverview:done');
      });
    },
    queryProjects: () => {
      calls.push('queryProjects');
      return queryProjectsImpl().then((projects) => {
        projectLists.push([...projects]);
        return projects;
      });
    },
    setProjects: (projects) => {
      calls.push('setProjects');
      projectLists.push([...projects]);
    },
    refreshForecast: (pid) => {
      calls.push('refreshForecast');
      return refreshForecastImpl(pid);
    },
    onError: (context, error) => {
      errors.push({ context, error });
    },
  };

  return {
    ports,
    calls,
    statuses,
    errors,
    recorded,
    deltas,
    models,
    reasons,
    projectLists: projectLists as unknown[][],
    reconciliations,
    forecastCalls,
    setReconcile: (fn) => {
      reconcileImpl = fn;
    },
    setQueryProjects: (fn) => {
      queryProjectsImpl = fn as typeof queryProjectsImpl;
    },
    setQueryProjectNodes: (fn) => {
      queryProjectNodesImpl = fn;
    },
    setQueryAffectedReasons: (fn) => {
      queryAffectedReasonsImpl = fn;
    },
    setRefreshOverview: (fn) => {
      refreshOverviewImpl = fn;
    },
    setRefreshForecast: (fn) => {
      refreshForecastImpl = fn;
    },
    setDispatchBatch: (fn) => {
      dispatchBatchImpl = fn;
    },
    useOrchestrator: (orchestrator) => {
      dispatchBatchOverride = (commands) => orchestrator.dispatchBatch(commands);
      reconcileOverride = (pid, revision) => orchestrator.reconcileAtomicBatchRevision(pid, revision);
    },
  };
}

describe('dispatchBatchAndTrack', () => {
  it('returns applied, records one undo group, and refreshes every read model when all steps succeed', async () => {
    const h = harness();
    const cmds = [command(), command()];
    const outcome = await dispatchBatchAndTrack(cmds, h.ports);

    expect(outcome).toEqual({ kind: 'applied', refreshFailed: false });
    expect(Object.isFrozen(outcome)).toBe(true);
    expect(h.calls.filter((c) => c === 'beginUndoGroup:project')).toHaveLength(0);
    expect(h.calls.filter((c) => c.startsWith('beginUndoGroup'))).toHaveLength(1);
    expect(h.calls.filter((c) => c === 'endUndoGroup')).toHaveLength(1);
    expect(h.recorded).toHaveLength(2);
    // The recorded command carries the revisions the repository applied.
    expect(h.recorded[0].command).toMatchObject({ baseRevision: 4, expectedRevision: 5 });
    expect(h.calls.filter((c) => c === 'applySearchChangeSet')).toHaveLength(2);
    expect(h.deltas).toHaveLength(2);
    expect(h.deltas[0]).toMatchObject({ type: 'AnalysisDelta', projectId, baseRevision: 4, targetRevision: 5 });
    expect(h.models).toHaveLength(1);
    expect(h.reasons).toHaveLength(1);
    expect(h.forecastCalls).toEqual([projectId]);
    expect(h.errors).toEqual([]);
    expect(h.statuses).toEqual([]);
    // No reconciliation is needed for a confirmed batch.
    expect(h.reconciliations).toEqual([]);
  });

  it('preserves an applied outcome when a post-commit refresh query rejects', async () => {
    const h = harness();
    const failure = new Error('worker query failed');
    h.setQueryProjectNodes(() => Promise.reject(failure));

    const outcome = await dispatchBatchAndTrack([command()], h.ports);

    expect(outcome).toEqual({ kind: 'applied', refreshFailed: true });
    // Tracking hooks still ran: the batch committed.
    expect(h.calls).toContain('recordAppliedCommand');
    expect(h.calls).toContain('applySearchChangeSet');
    expect(h.calls).toContain('sendAnalysisDelta');
    // The failed step's setter is skipped, the remaining steps still run.
    expect(h.calls).not.toContain('applyOutlineModel');
    expect(h.calls).toContain('setAffectedReasons');
    expect(h.calls).toContain('refreshWorkspaceOverview');
    expect(h.calls).toContain('setProjects');
    expect(h.forecastCalls).toEqual([projectId]);
    expect(h.errors.map((e) => e.error)).toEqual([failure]);
  });

  it('preserves an applied outcome when each remaining refresh step rejects', async () => {
    for (const failing of ['queryAffectedReasons', 'refreshWorkspaceOverview', 'queryProjects'] as const) {
      const h = harness();
      const failure = new Error(`${failing} failed`);
      if (failing === 'queryAffectedReasons') h.setQueryAffectedReasons(() => Promise.reject(failure));
      if (failing === 'refreshWorkspaceOverview') h.setRefreshOverview(() => Promise.reject(failure));
      if (failing === 'queryProjects') h.setQueryProjects(() => Promise.reject(failure));

      const outcome = await dispatchBatchAndTrack([command()], h.ports);

      expect(outcome).toEqual({ kind: 'applied', refreshFailed: true });
      expect(h.calls).toContain('recordAppliedCommand');
      expect(h.forecastCalls).toEqual([projectId]);
      expect(h.errors).toHaveLength(1);
      expect(h.errors[0].error).toBe(failure);
      if (failing === 'queryAffectedReasons') expect(h.calls).not.toContain('setAffectedReasons');
      if (failing === 'refreshWorkspaceOverview') expect(h.calls).not.toContain('refreshWorkspaceOverview:done');
      if (failing === 'queryProjects') expect(h.calls).not.toContain('setProjects');
    }
  });

  it('preserves an applied outcome when the forecast refresh throws synchronously', async () => {
    const h = harness();
    const failure = new Error('forecast refresh exploded');
    h.setRefreshForecast(() => {
      throw failure;
    });

    const outcome = await dispatchBatchAndTrack([command()], h.ports);

    expect(outcome).toEqual({ kind: 'applied', refreshFailed: true });
    expect(h.calls).toContain('setProjects');
    expect(h.errors.map((e) => e.error)).toEqual([failure]);
  });

  it('reports a rejecting forecast refresh promise without rejecting the batch', async () => {
    const h = harness();
    const failure = new Error('forecast refresh rejected');
    h.setRefreshForecast(() => Promise.reject(failure));

    const outcome = await dispatchBatchAndTrack([command()], h.ports);

    expect(outcome).toEqual({ kind: 'applied', refreshFailed: false });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.errors.map((e) => e.error)).toEqual([failure]);
  });

  it('returns rejected and skips every refresh when the refusal is STORAGE_NOT_READY', async () => {
    const h = harness();
    h.setDispatchBatch(async (commands) => Object.freeze([rejectedDispatched(commands[0], 'STORAGE_NOT_READY')]));

    const outcome = await dispatchBatchAndTrack([command()], h.ports);

    expect(outcome?.kind).toBe('rejected');
    if (outcome?.kind !== 'rejected') throw new Error('expected rejected');
    expect(outcome.rejected.code).toBe('STORAGE_NOT_READY');
    expect(outcome.refreshFailed).toBe(false);
    expect(h.statuses).toEqual(['cause:STORAGE_NOT_READY resulting state']);
    expect(h.calls).not.toContain('queryProjectNodes');
    expect(h.calls).not.toContain('queryProjects');
    expect(h.calls).not.toContain('refreshForecast');
    expect(h.calls).not.toContain('recordAppliedCommand');
    expect(h.forecastCalls).toEqual([]);
  });

  it('returns rejected for a real refusal and still refreshes the read models', async () => {
    const h = harness();
    h.setDispatchBatch(async (commands) => Object.freeze([rejectedDispatched(commands[0], 'NODE_NOT_FOUND')]));

    const outcome = await dispatchBatchAndTrack([command()], h.ports);

    expect(outcome?.kind).toBe('rejected');
    if (outcome?.kind !== 'rejected') throw new Error('expected rejected');
    expect(outcome.rejected.code).toBe('NODE_NOT_FOUND');
    expect(outcome.refreshFailed).toBe(false);
    expect(h.calls).not.toContain('recordAppliedCommand');
    expect(h.calls).not.toContain('applySearchChangeSet');
    expect(h.calls).not.toContain('sendAnalysisDelta');
    expect(h.calls).not.toContain('beginUndoGroup');
    expect(h.calls).toContain('setProjects');
    expect(h.forecastCalls).toEqual([projectId]);
  });

  it('marks a refused batch refreshFailed when a refresh query rejects', async () => {
    const h = harness();
    h.setDispatchBatch(async (commands) => Object.freeze([rejectedDispatched(commands[0], 'NODE_NOT_FOUND')]));
    h.setQueryProjects(() => Promise.reject(new Error('list failed')));

    const outcome = await dispatchBatchAndTrack([command()], h.ports);

    expect(outcome?.kind).toBe('rejected');
    if (outcome?.kind !== 'rejected') throw new Error('expected rejected');
    expect(outcome.refreshFailed).toBe(true);
  });

  it('reconciles the revision and reports a reloaded project when the dispatch throws', async () => {
    const h = harness();
    const failure = new Error('IPC lost after commit');
    h.setDispatchBatch(() => Promise.reject(failure));

    const outcome = await dispatchBatchAndTrack([command()], h.ports);

    expect(outcome).toEqual({ kind: 'failed', refreshFailed: false });
    expect(h.reconciliations).toEqual([{ projectId, revision: 6 }]);
    expect(h.statuses).toEqual([
      'The grouped edit could not be confirmed. The project was reloaded; check the result before continuing.',
    ]);
    expect(h.errors.map((e) => e.error)).toEqual([failure]);
    // The read-model refreshes still run.
    expect(h.calls).toContain('applyOutlineModel');
    expect(h.calls).toContain('setAffectedReasons');
    expect(h.calls).toContain('setProjects');
    expect(h.forecastCalls).toEqual([projectId]);
    expect(h.calls).not.toContain('recordAppliedCommand');
  });

  it('retries the revision reconciliation from the final project list when the early read fails', async () => {
    // A real orchestrator proves the uncertain-batch gate actually reopens.
    const dispatch = vi.fn(async (cmd: ProductCommand) => applied(cmd));
    const orchestrator = new CommandQueueOrchestrator(dispatch, async () => {
      throw new Error('IPC lost after commit');
    });
    const h = harness();
    h.useOrchestrator(orchestrator);

    let reads = 0;
    const earlyFailure = new Error('early project list read failed');
    h.setQueryProjects(async () => {
      reads += 1;
      if (reads === 1) throw earlyFailure;
      return [{ id: projectId, name: 'Project', revision: 2 }];
    });

    const outcome = await dispatchBatchAndTrack([command(0)], h.ports);

    expect(outcome).toEqual({ kind: 'failed', refreshFailed: false });
    expect(reads).toBe(2);
    // The gate was reopened by the final authoritative read.
    expect(orchestrator.isQueueSettled(projectId)).toBe(true);
    expect(h.statuses).toEqual([
      'The grouped edit could not be confirmed. The project was reloaded; check the result before continuing.',
    ]);
    expect(h.errors.map((e) => e.error)).toContain(earlyFailure);
    expect(h.errors).toHaveLength(2);
    expect(h.forecastCalls).toEqual([projectId]);
  });

  it('treats a missing target project as incomplete recovery', async () => {
    const h = harness();
    h.setDispatchBatch(() => Promise.reject(new Error('IPC lost after commit')));
    h.setQueryProjects(async () => [{ id: otherProjectId, name: 'Other', revision: 2 }]);

    const outcome = await dispatchBatchAndTrack([command()], h.ports);

    expect(outcome).toEqual({ kind: 'failed', refreshFailed: true });
    expect(h.reconciliations).toEqual([]);
    expect(h.statuses).toEqual([
      'The grouped edit could not be confirmed, and the project could not be reloaded. Reload to verify the result.',
    ]);
    expect(h.errors).toHaveLength(3);
    expect(h.errors.map((e) => e.context)).toContain(
      '[command] grouped edit reconciliation target project missing',
    );
  });

  it('treats a refused reconciliation as incomplete recovery', async () => {
    const h = harness();
    h.setDispatchBatch(() => Promise.reject(new Error('IPC lost after commit')));
    const refusal = new Error('ATOMIC_BATCH_RECONCILIATION_INVALID');
    h.setReconcile(() => {
      throw refusal;
    });

    const outcome = await dispatchBatchAndTrack([command()], h.ports);

    expect(outcome).toEqual({ kind: 'failed', refreshFailed: true });
    expect(h.statuses).toEqual([
      'The grouped edit could not be confirmed, and the project could not be reloaded. Reload to verify the result.',
    ]);
    expect(h.errors.map((e) => e.error)).toContain(refusal);
  });

  it('does not reject when both project list reads fail after an uncertain dispatch', async () => {
    const h = harness();
    h.setDispatchBatch(() => Promise.reject(new Error('IPC lost after commit')));
    h.setQueryProjects(() => Promise.reject(new Error('list read failed')));

    const outcome = await dispatchBatchAndTrack([command()], h.ports);

    expect(outcome).toEqual({ kind: 'failed', refreshFailed: true });
    expect(h.calls).toContain('applyOutlineModel');
    expect(h.calls).toContain('setAffectedReasons');
    expect(h.forecastCalls).toEqual([projectId]);
    expect(h.statuses).toEqual([
      'The grouped edit could not be confirmed, and the project could not be reloaded. Reload to verify the result.',
    ]);
  });

  it('returns undefined for an empty command list', async () => {
    const h = harness();
    const outcome = await dispatchBatchAndTrack([], h.ports);
    expect(outcome).toBeUndefined();
    expect(h.calls).toEqual([]);
  });
});
