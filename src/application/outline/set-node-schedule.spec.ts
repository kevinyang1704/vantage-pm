/**
 * Set-node-schedule guard suite (BF-f4b17919).
 *
 * `handleSetNodeSchedule` used to dispatch `RecordAffectedReasons` and
 * `ClearNodeAffectedReasons` unconditionally after awaiting the
 * `SetNodeSchedule` outcome and only checked `ProductCommandApplied` on the
 * final `return`. A rejected (REVISION_CONFLICT, VIEWER_CANNOT_WRITE),
 * dependency-blocked or non-dispatched schedule therefore still emitted
 * follow-up affected-reason commands against state that never changed.
 *
 * These tests drive the extracted orchestration directly and pin: the early
 * return on any non-applied outcome, error propagation, and the exact
 * follow-up command sequence when the schedule did apply.
 */
import { describe, expect, it } from 'vitest';
import {
  PROTOCOL_VERSION,
  type ProductCommand,
  type ProductCommandApplied,
  type ProductCommandRejected,
} from '../../contracts/repository-commands';
import type { CommandQueueOutcome } from '../command-queue/command-queue-orchestrator';
import { createUnlockEdge } from '../../domain/edge/unlock-edge.entity';
import { createUuidV7 } from '../../../spikes/phase-0-durability/src/command-receipt';
import { createOutlineReadModel } from './outline-read-model';
import { setNodeSchedule, type SetNodeScheduleParams } from './set-node-schedule';

const PROJECT_ID = createUuidV7();
const CAUSAL_NODE_ID = createUuidV7();
const DOWNSTREAM_NODE_ID = createUuidV7();
const EDGE_ID = createUuidV7();

const PRIOR_START = '2026-06-01';
const SHIFTED_START = '2026-06-05';

/** Causal node with a prior start date unlocking a single downstream node. */
function createShiftingModel() {
  return createOutlineReadModel(
    PROJECT_ID,
    1,
    [
      { id: CAUSAL_NODE_ID, parentId: null, title: 'Causal node', position: 1000n, startDate: PRIOR_START, endDate: '2026-06-03', durationDays: 3, scheduleSourceMode: 'start_end' },
      { id: DOWNSTREAM_NODE_ID, parentId: null, title: 'Downstream node', position: 2000n, startDate: '2026-06-03', endDate: '2026-06-04', durationDays: 2, scheduleSourceMode: 'start_end' },
    ],
    [],
    [createUnlockEdge({ id: EDGE_ID, projectId: PROJECT_ID, sourceNodeId: CAUSAL_NODE_ID, targetNodeId: DOWNSTREAM_NODE_ID })],
  );
}

function shiftingParams(startDate: string | null = SHIFTED_START): SetNodeScheduleParams {
  return {
    nodeId: CAUSAL_NODE_ID,
    startDate,
    endDate: startDate ? '2026-06-07' : null,
    durationDays: startDate ? 3 : null,
    sourceMode: startDate ? 'start_end' : 'none',
  };
}

function appliedOutcome(command: ProductCommand, baseRevision = 1): CommandQueueOutcome {
  const result: ProductCommandApplied = Object.freeze({
    type: 'ProductCommandApplied',
    protocolVersion: PROTOCOL_VERSION,
    commandId: command.commandId,
    projectId: command.projectId,
    baseRevision,
    targetRevision: baseRevision + 1,
    outcome: 'VfsCommitAccepted',
    disposition: 'NewCommit',
  });
  return Object.freeze({
    type: 'CommandDispatched',
    commandId: command.commandId,
    projectId: command.projectId,
    result,
  });
}

function rejectedOutcome(
  command: ProductCommand,
  code: ProductCommandRejected['code'],
): CommandQueueOutcome {
  const result: ProductCommandRejected = Object.freeze({
    type: 'ProductCommandRejected',
    protocolVersion: PROTOCOL_VERSION,
    commandId: command.commandId,
    projectId: command.projectId,
    code,
  });
  return Object.freeze({
    type: 'CommandDispatched',
    commandId: command.commandId,
    projectId: command.projectId,
    result,
  });
}

function dependencyRejectedOutcome(command: ProductCommand, blockedByCommandId: string): CommandQueueOutcome {
  return Object.freeze({
    type: 'DependencyRejected',
    commandId: command.commandId,
    blockedByCommandId,
    cause: 'blocked',
  });
}

function createHarness(
  respond: (command: ProductCommand, callIndex: number) => Promise<CommandQueueOutcome | undefined>,
) {
  const dispatched: ProductCommand[] = [];
  const revisionsReadAtDispatch: { commandType: string; baseRevision: number }[] = [];
  let revision = 1;

  const dispatch = (command: ProductCommand): Promise<CommandQueueOutcome | undefined> => {
    dispatched.push(command);
    revisionsReadAtDispatch.push({ commandType: command.type, baseRevision: command.baseRevision });
    return respond(command, dispatched.length - 1);
  };

  const getProjectRevision = (projectId: string): number => {
    expect(projectId).toBe(PROJECT_ID);
    const current = revision;
    // Every applied dispatch advances the project revision, so each follow-up
    // command must read the fresh revision at dispatch time.
    revision += 1;
    return current;
  };

  return {
    dispatched,
    revisionsReadAtDispatch,
    deps: {
      projectId: PROJECT_ID,
      outlineModel: createShiftingModel(),
      getProjectRevision,
      dispatch,
      createId: createUuidV7,
      nowIso: () => '2026-06-05T00:00:00.000Z',
    },
  };
}

const appliedForAll = async (command: ProductCommand): Promise<CommandQueueOutcome> => appliedOutcome(command);

describe('setNodeSchedule (BF-f4b17919)', () => {
  it('stops after a REVISION_CONFLICT rejection without dispatching affected reasons', async () => {
    const harness = createHarness(async (command) => rejectedOutcome(command, 'REVISION_CONFLICT'));

    await expect(setNodeSchedule(shiftingParams(), harness.deps)).resolves.toBe(false);

    expect(harness.dispatched).toHaveLength(1);
    expect(harness.dispatched[0]!.type).toBe('SetNodeSchedule');
    expect(harness.dispatched.map((c) => c.type)).not.toContain('RecordAffectedReasons');
    expect(harness.dispatched.map((c) => c.type)).not.toContain('ClearNodeAffectedReasons');
  });

  it('stops after a VIEWER_CANNOT_WRITE rejection without dispatching affected reasons', async () => {
    const harness = createHarness(async (command) => rejectedOutcome(command, 'VIEWER_CANNOT_WRITE'));

    await expect(setNodeSchedule(shiftingParams(), harness.deps)).resolves.toBe(false);

    expect(harness.dispatched).toHaveLength(1);
    expect(harness.dispatched[0]!.type).toBe('SetNodeSchedule');
  });

  it('stops after a DependencyRejected outcome without dispatching affected reasons', async () => {
    const blockedBy = createUuidV7();
    const harness = createHarness(async (command) => dependencyRejectedOutcome(command, blockedBy));

    await expect(setNodeSchedule(shiftingParams(), harness.deps)).resolves.toBe(false);

    expect(harness.dispatched).toHaveLength(1);
    expect(harness.dispatched[0]!.type).toBe('SetNodeSchedule');
  });

  it('stops when the queue returns no outcome at all', async () => {
    const harness = createHarness(async () => undefined);

    await expect(setNodeSchedule(shiftingParams(), harness.deps)).resolves.toBe(false);

    expect(harness.dispatched).toHaveLength(1);
    expect(harness.dispatched[0]!.type).toBe('SetNodeSchedule');
  });

  it('propagates the original error when the schedule dispatch rejects, dispatching nothing else', async () => {
    const failure = new Error('queue failed');
    const harness = createHarness(async () => {
      throw failure;
    });

    await expect(setNodeSchedule(shiftingParams(), harness.deps)).rejects.toBe(failure);

    expect(harness.dispatched).toHaveLength(1);
    expect(harness.dispatched[0]!.type).toBe('SetNodeSchedule');
  });

  it('records downstream affected reasons then clears them when the schedule applied', async () => {
    const harness = createHarness(appliedForAll);

    await expect(setNodeSchedule(shiftingParams(), harness.deps)).resolves.toBe(true);

    expect(harness.dispatched.map((c) => c.type)).toEqual([
      'SetNodeSchedule',
      'RecordAffectedReasons',
      'ClearNodeAffectedReasons',
    ]);

    const record = harness.dispatched[1]!;
    if (record.type !== 'RecordAffectedReasons') throw new Error('expected RecordAffectedReasons');
    expect(record.reasons).toHaveLength(1);
    expect(record.reasons[0]!.affectedNodeId).toBe(DOWNSTREAM_NODE_ID);
    expect(record.reasons[0]!.causalNodeId).toBe(CAUSAL_NODE_ID);
    expect(record.reasons[0]!.deltaDays).toBe(4);

    const clear = harness.dispatched[2]!;
    if (clear.type !== 'ClearNodeAffectedReasons') throw new Error('expected ClearNodeAffectedReasons');
    expect(clear.nodeId).toBe(CAUSAL_NODE_ID);

    // Each command reads the revision current at its own dispatch time.
    for (const entry of harness.revisionsReadAtDispatch) {
      expect(entry.baseRevision).toBeGreaterThan(0);
    }
    expect(harness.revisionsReadAtDispatch.map((e) => e.baseRevision)).toEqual([1, 2, 3]);
    expect(harness.dispatched.map((c) => c.baseRevision)).toEqual([1, 2, 3]);
  });

  it('skips RecordAffectedReasons when the start date did not shift', async () => {
    const harness = createHarness(appliedForAll);

    await expect(setNodeSchedule(shiftingParams(PRIOR_START), harness.deps)).resolves.toBe(true);

    expect(harness.dispatched.map((c) => c.type)).toEqual([
      'SetNodeSchedule',
      'ClearNodeAffectedReasons',
    ]);
  });

  it('skips RecordAffectedReasons when the schedule is cleared to null', async () => {
    const harness = createHarness(appliedForAll);

    await expect(setNodeSchedule(shiftingParams(null), harness.deps)).resolves.toBe(true);

    expect(harness.dispatched.map((c) => c.type)).toEqual([
      'SetNodeSchedule',
      'ClearNodeAffectedReasons',
    ]);
  });

  it('still resolves true when a follow-up affected-reason command is rejected', async () => {
    const harness = createHarness(async (command) =>
      command.type === 'SetNodeSchedule' ? appliedOutcome(command) : rejectedOutcome(command, 'REVISION_CONFLICT'),
    );

    await expect(setNodeSchedule(shiftingParams(), harness.deps)).resolves.toBe(true);

    expect(harness.dispatched.map((c) => c.type)).toEqual([
      'SetNodeSchedule',
      'RecordAffectedReasons',
      'ClearNodeAffectedReasons',
    ]);
  });

  it('still resolves true when only the clear command is rejected', async () => {
    const harness = createHarness(async (command) =>
      command.type === 'ClearNodeAffectedReasons'
        ? rejectedOutcome(command, 'REVISION_CONFLICT')
        : appliedOutcome(command),
    );

    await expect(setNodeSchedule(shiftingParams(), harness.deps)).resolves.toBe(true);

    expect(harness.dispatched.map((c) => c.type)).toEqual([
      'SetNodeSchedule',
      'RecordAffectedReasons',
      'ClearNodeAffectedReasons',
    ]);
  });

  it('propagates a RecordAffectedReasons failure without dispatching the clear command', async () => {
    const failure = new Error('record failed');
    const harness = createHarness(async (command) => {
      if (command.type === 'SetNodeSchedule') return appliedOutcome(command);
      throw failure;
    });

    await expect(setNodeSchedule(shiftingParams(), harness.deps)).rejects.toBe(failure);

    expect(harness.dispatched.map((c) => c.type)).toEqual([
      'SetNodeSchedule',
      'RecordAffectedReasons',
    ]);
  });

  it('propagates a ClearNodeAffectedReasons failure', async () => {
    const failure = new Error('clear failed');
    const harness = createHarness(async (command) => {
      if (command.type === 'SetNodeSchedule') return appliedOutcome(command);
      if (command.type === 'RecordAffectedReasons') return appliedOutcome(command);
      throw failure;
    });

    await expect(setNodeSchedule(shiftingParams(), harness.deps)).rejects.toBe(failure);

    expect(harness.dispatched.map((c) => c.type)).toEqual([
      'SetNodeSchedule',
      'RecordAffectedReasons',
      'ClearNodeAffectedReasons',
    ]);
  });
});
