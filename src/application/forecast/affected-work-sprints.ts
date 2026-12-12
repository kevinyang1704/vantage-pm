/**
 * Affected work → sprints (affected sprints when a Gantt date moves).
 *
 * When a date change flags downstream work, the Downstream consequences panel
 * lists the affected nodes. This module says where each of them sits in the
 * sprint plan: the planned item that carries it (the node itself, or the
 * nearest ancestor in the plan when the plan works at a higher level), the
 * sprint(s) that item occupies, and whether the node would now run past the
 * end of its last sprint (`projectAffectedWork`, per upstream move). Flagged
 * work is never rescheduled, so its saved end date has not moved: the
 * projected end is that date shifted by the move's days. Nothing here moves
 * anything either.
 *
 * Pure: no I/O, never mutates its input.
 */

import type { ForecastPlan } from '../../domain/forecast/forecast-plan.entity';
import { addDays } from '../../domain/forecast/forecast-allocation';
import { sprintStartDate, type SprintBoardProjection } from './sprint-board-projection';
import type { SprintSpan } from './sprint-schedule-shift';

export type AffectedWorkNode = Readonly<{
  id: string;
  parentId: string | null;
  endDate: string | null;
}>;

export type AffectedWorkSprint = Readonly<{
  /** The planned item carrying the node: the node itself or an ancestor. */
  itemId: string;
  itemTitle: string;
  viaAncestor: boolean;
  /** The sprints the item occupies, or null when it is not in a sprint. */
  span: SprintSpan | null;
  /** Why the item is held out of the sprints, when it is. */
  heldReason: string | null;
  /** The last day of the item's last sprint. */
  sprintEndDate: string | null;
  /** The node's saved end date. */
  nodeEndDate: string | null;
}>;

export type AffectedWorkOverrun = Readonly<{
  /** The saved end date shifted by one upstream move: where the work would now end. */
  projectedEndDate: string | null;
  /** That projected end falls after the item's last sprint ends. */
  runsPast: boolean;
}>;

/**
 * Where the work would end if one upstream move's shift carried through, and
 * whether that runs past its last sprint. Worked out per flag: two moves of
 * +2 and +8 days on the same item are two different answers.
 */
export function projectAffectedWork(entry: AffectedWorkSprint, deltaDays: number): AffectedWorkOverrun {
  const projectedEndDate = entry.nodeEndDate !== null ? addDays(entry.nodeEndDate, deltaDays) : null;
  return Object.freeze({
    projectedEndDate,
    // ISO dates compare as strings.
    runsPast: entry.sprintEndDate !== null && projectedEndDate !== null && projectedEndDate > entry.sprintEndDate,
  });
}

/** Where each node sits in the sprint plan; nodes outside the plan are left out. */
export function sprintsForAffectedWork(
  params: Readonly<{
    plan: ForecastPlan;
    board: SprintBoardProjection;
    nodes: readonly AffectedWorkNode[];
    nodeIds: readonly string[];
  }>,
): ReadonlyMap<string, AffectedWorkSprint> {
  const { plan, board, nodes, nodeIds } = params;
  const byId = new Map(nodes.map((node) => [node.id, node] as const));
  const sprintLength = plan.configuration.sprintLengthDays;
  const result = new Map<string, AffectedWorkSprint>();

  for (const nodeId of new Set(nodeIds)) {
    const node = byId.get(nodeId);
    if (!node) continue;
    // The node itself, else the nearest ancestor in the plan.
    let carrierId: string | null = node.id;
    const seen = new Set<string>();
    while (carrierId !== null && !board.cards.has(carrierId) && !seen.has(carrierId)) {
      seen.add(carrierId);
      carrierId = byId.get(carrierId)?.parentId ?? null;
    }
    const card = carrierId !== null ? board.cards.get(carrierId) : undefined;
    if (!card) continue;

    const span: SprintSpan | null =
      card.startSprint !== null && card.finishSprint !== null
        ? { startSprint: card.startSprint, finishSprint: card.finishSprint }
        : null;
    let sprintEndDate: string | null = null;
    if (span && sprintLength !== null) {
      const start = sprintStartDate(plan, span.finishSprint);
      sprintEndDate = start ? addDays(start, Math.max(sprintLength - 1, 0)) : null;
    }
    result.set(
      nodeId,
      Object.freeze({
        itemId: card.id,
        itemTitle: card.title,
        viaAncestor: card.id !== nodeId,
        span,
        heldReason: span === null ? card.held : null,
        sprintEndDate,
        nodeEndDate: node.endDate,
      }),
    );
  }
  return result;
}

/** The distinct sprints the affected work occupies, in order. */
export function affectedWorkSprintNumbers(sprints: Iterable<AffectedWorkSprint>): readonly number[] {
  const set = new Set<number>();
  for (const entry of sprints) {
    if (!entry.span) continue;
    for (let sprint = entry.span.startSprint; sprint <= entry.span.finishSprint; sprint += 1) set.add(sprint);
  }
  return [...set].sort((a, b) => a - b);
}

/**
 * The shift a flag measured, in days, read from the dates it recorded
 * ("Shifted by +3 days (2026-11-02 → 2026-11-05)"), or null when it recorded
 * none. Flags saved before the real shift was recorded carry a placeholder
 * `deltaDays` (always +5), so only the recorded dates are trusted.
 */
export function measuredShiftDays(causalDateSummary: string): number | null {
  const match = /\((\d{4}-\d{2}-\d{2}) → (\d{4}-\d{2}-\d{2})\)/.exec(causalDateSummary);
  if (!match) return null;
  const from = Date.parse(`${match[1]}T00:00:00Z`);
  const to = Date.parse(`${match[2]}T00:00:00Z`);
  if (Number.isNaN(from) || Number.isNaN(to)) return null;
  return Math.round((to - from) / 86_400_000);
}
