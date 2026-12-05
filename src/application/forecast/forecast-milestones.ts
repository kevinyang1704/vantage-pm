/**
 * Forecast milestones ("what ships when") for the phone Forecast.
 *
 * Pure view model over the sprint board: every item in the plan is grouped
 * into a milestone (its phase, or its nearest theme when the project has no
 * phases), and each milestone says the sprint its last scheduled item
 * finishes in, the end date of that sprint, and what is still outside a
 * sprint. A milestone with items not in a sprint yet has no honest date for
 * all of its work, so it says so instead of reporting the scheduled part as
 * the whole.
 */

import type { SprintBoardCard, SprintBoardProjection } from './sprint-board-projection';
import { readableForecastDate } from './forecast-timeline';

export type MilestoneGroup = Readonly<{ key: string; name: string; order: number }>;

export type ForecastMilestone = Readonly<{
  key: string;
  name: string;
  /** Items in the milestone, in plan rank order. */
  items: readonly SprintBoardCard[];
  delivered: number;
  scheduled: number;
  /** In the plan but not in a sprint (free to schedule, or held back). */
  unscheduled: number;
  /** Blocked or held back by a dependency, estimate or full sprint. */
  attention: number;
  /** The sprint the last scheduled item finishes in, or null when none is scheduled. */
  shipSprint: number | null;
  /** End date of the ship sprint (YYYY-MM-DD), or null. */
  shipDate: string | null;
  /** The ship date in words ("Feb 21, 2027"), or null. */
  shipDateLabel: string | null;
  /** Every sprint holding some of the milestone's work. */
  sprints: readonly number[];
  state: 'delivered' | 'scheduled' | 'partly-scheduled' | 'unscheduled';
}>;

const UNGROUPED: MilestoneGroup = Object.freeze({ key: '\u0000none', name: 'No phase', order: Number.MAX_SAFE_INTEGER });

export function buildForecastMilestones(
  board: SprintBoardProjection,
  groupOf: (id: string) => MilestoneGroup | null,
): readonly ForecastMilestone[] {
  const cards = [...board.cards.values()].sort((a, b) => a.rank - b.rank);
  const groups = new Map<string, { group: MilestoneGroup; items: SprintBoardCard[] }>();
  for (const card of cards) {
    const group = groupOf(card.id) ?? UNGROUPED;
    const entry = groups.get(group.key) ?? { group, items: [] };
    entry.items.push(card);
    groups.set(group.key, entry);
  }

  const endOf = new Map(board.columns.map((column) => [column.sprint, column.endDate] as const));

  const milestones = [...groups.values()].map(({ group, items }): ForecastMilestone => {
    let delivered = 0;
    let scheduled = 0;
    let unscheduled = 0;
    let attention = 0;
    let shipSprint: number | null = null;
    const sprints = new Set<number>();
    for (const card of items) {
      if (card.deliveryStatus === 'delivered') {
        delivered += 1;
        continue;
      }
      if (card.blocked || card.held) attention += 1;
      if (card.finishSprint === null) {
        unscheduled += 1;
        continue;
      }
      scheduled += 1;
      shipSprint = shipSprint === null ? card.finishSprint : Math.max(shipSprint, card.finishSprint);
      for (const slice of card.slices) sprints.add(slice.sprint);
    }
    const shipDate = shipSprint === null ? null : (endOf.get(shipSprint) ?? null);
    const state: ForecastMilestone['state'] =
      delivered === items.length
        ? 'delivered'
        : scheduled === 0
          ? 'unscheduled'
          : unscheduled > 0
            ? 'partly-scheduled'
            : 'scheduled';
    return Object.freeze({
      key: group.key,
      name: group.name,
      items: Object.freeze([...items]),
      delivered,
      scheduled,
      unscheduled,
      attention,
      shipSprint,
      shipDate,
      shipDateLabel: shipDate ? readableForecastDate(shipDate) : null,
      sprints: Object.freeze([...sprints].sort((a, b) => a - b)),
      state,
    });
  });

  // Phase order first; groups with the same order (themes) by their best-ranked item.
  const orderOf = new Map([...groups.values()].map(({ group }) => [group.key, group.order] as const));
  const firstRank = (milestone: ForecastMilestone): number => milestone.items[0]?.rank ?? Number.MAX_SAFE_INTEGER;
  return Object.freeze(
    milestones.sort(
      (a, b) =>
        (orderOf.get(a.key) ?? 0) - (orderOf.get(b.key) ?? 0) || firstRank(a) - firstRank(b) || a.name.localeCompare(b.name),
    ),
  );
}
