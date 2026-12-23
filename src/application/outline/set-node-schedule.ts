/**
 * Set-node-schedule orchestration (BF-f4b17919).
 *
 * Extracted from `handleSetNodeSchedule` so the schedule-and-affected-reasons
 * command sequence is unit-testable without booting the app shell.
 *
 * The `SetNodeSchedule` outcome is guarded immediately: when the command was
 * rejected (`REVISION_CONFLICT`, `VIEWER_CANNOT_WRITE`, `STORAGE_NOT_READY`, …),
 * blocked by a dependency, or never dispatched, the follow-up
 * `RecordAffectedReasons` / `ClearNodeAffectedReasons` commands are *not*
 * emitted — they would otherwise be recorded against state that never changed.
 *
 * Story 4.8 downstream affected-work calculation is preserved verbatim: when a
 * non-null prior start date shifted, reachable downstream nodes are flagged by
 * the day delta before the causal node's own open reasons are cleared.
 */

import {
  createClearNodeAffectedReasonsWireCommand,
  createRecordAffectedReasonsWireCommand,
  createSetNodeScheduleWireCommand,
  type ProductCommand,
} from '../../contracts/repository-commands';
import type { CommandQueueOutcome } from '../command-queue/command-queue-orchestrator';
import { calculateDownstreamAffectedWork } from '../../domain/analysis/affected-reachability.policy';
import type { ScheduleSourceMode } from '../../domain/tree/node.entity';
import { createUuidV7 } from '../../../spikes/phase-0-durability/src/command-receipt';
import { outlineToDomainNodes, type OutlineReadModel } from './outline-read-model';

export interface SetNodeScheduleParams {
  readonly nodeId: string;
  readonly startDate: string | null;
  readonly endDate: string | null;
  readonly durationDays: number | null;
  readonly sourceMode: ScheduleSourceMode;
}

export interface SetNodeScheduleDeps {
  readonly projectId: string;
  readonly outlineModel: OutlineReadModel;
  readonly getProjectRevision: (projectId: string) => number;
  readonly dispatch: (cmd: ProductCommand) => Promise<CommandQueueOutcome | undefined>;
  /** Injectable id mint — defaults to `createUuidV7`. */
  readonly createId?: () => string;
  /** Injectable clock for affected-reason timestamps. */
  readonly nowIso?: () => string;
}

/**
 * Dispatch `SetNodeSchedule` and, only when it applied, the associated
 * affected-reason commands.
 *
 * Returns whether the schedule command itself applied, so callers can stop
 * waiting. Follow-up dispatches are awaited; a rejection or throw from either
 * the schedule dispatch or an awaited follow-up propagates unchanged.
 */
export async function setNodeSchedule(
  params: SetNodeScheduleParams,
  deps: SetNodeScheduleDeps,
): Promise<boolean> {
  const mintId = deps.createId ?? createUuidV7;
  const nowIso = deps.nowIso ?? (() => new Date().toISOString());

  const priorStartDate =
    deps.outlineModel.nodes.find((n) => n.id === params.nodeId)?.startDate ?? null;

  const cmd = createSetNodeScheduleWireCommand({
    type: 'SetNodeSchedule',
    commandId: mintId(),
    projectId: deps.projectId,
    baseRevision: deps.getProjectRevision(deps.projectId),
    nodeId: params.nodeId,
    startDate: params.startDate,
    endDate: params.endDate,
    durationDays: params.durationDays,
    sourceMode: params.sourceMode,
  });
  const outcome = await deps.dispatch(cmd);

  // BF-f4b17919: never emit affected-reason commands for a schedule that did
  // not apply — the downstream state the reasons describe never changed.
  if (outcome?.type !== 'CommandDispatched' || outcome.result.type !== 'ProductCommandApplied') {
    return false;
  }

  // Story 4.8: If start date shifted, calculate and record downstream affected work
  if (params.startDate && priorStartDate && params.startDate !== priorStartDate) {
    // The real shift, in days (the downstream work is flagged by it, never moved).
    const deltaDays = Math.round(
      (Date.parse(`${params.startDate}T00:00:00Z`) - Date.parse(`${priorStartDate}T00:00:00Z`)) / 86_400_000,
    );
    const nodes = outlineToDomainNodes(deps.outlineModel);
    const edges = deps.outlineModel.unlockEdges ?? [];
    const reasons = calculateDownstreamAffectedWork({
      nodes,
      edges,
      causalNodeId: params.nodeId,
      priorStartDate,
      newStartDate: params.startDate,
      deltaDays,
      createdAt: nowIso(),
    });

    if (reasons.length > 0) {
      const affCmd = createRecordAffectedReasonsWireCommand({
        commandId: mintId(),
        projectId: deps.projectId,
        baseRevision: deps.getProjectRevision(deps.projectId),
        reasons,
      });
      await deps.dispatch(affCmd);
    }
  }

  // Clear open affected reasons for this node since its schedule was just directly authored
  const clearCmd = createClearNodeAffectedReasonsWireCommand({
    commandId: mintId(),
    projectId: deps.projectId,
    baseRevision: deps.getProjectRevision(deps.projectId),
    nodeId: params.nodeId,
  });
  await deps.dispatch(clearCmd);
  return true;
}
