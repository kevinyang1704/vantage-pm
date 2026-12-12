/**
 * Sprint schedule shift (affected sprints when a schedule moves).
 *
 * Pure: compares two sprint board projections of the same plan, the one the
 * user was looking at and the one after a change, and says which sprints the
 * change touched. A sprint is affected when work came into it or left it, its
 * scheduled points changed, its capacity changed, or its dates moved. Items that moved between sprints, or dropped out of the plan's
 * sprints, are listed with where they were and where they are now, and the
 * launch sprint's move is reported on its own.
 *
 * Nothing here is persisted or fingerprinted: it is a view of two projections.
 * The function never mutates its input and performs no I/O.
 */

import type { SprintBoardCard, SprintBoardProjection } from './sprint-board-projection';

export type SprintWindow = Readonly<{ startDate: string; endDate: string }>;

export type AffectedSprint = Readonly<{
  sprint: number;
  /** Items with points in this sprint after the change that had none before. */
  entered: readonly string[];
  /** Items with points in this sprint before the change that have none now. */
  left: readonly string[];
  pointsBefore: number;
  pointsAfter: number;
  capacityBefore: number | null;
  capacityAfter: number | null;
  /** The sprint's dates before the change, or null if it was not on the board. */
  windowBefore: SprintWindow | null;
  /** The sprint's dates after the change, or null if it is no longer on the board. */
  windowAfter: SprintWindow | null;
  datesMoved: boolean;
}>;

export type SprintSpan = Readonly<{ startSprint: number; finishSprint: number }>;

export type MovedItem = Readonly<{
  id: string;
  title: string;
  /** Null when the item was not in a sprint before (newly scheduled). */
  before: SprintSpan | null;
  /** Null when the item is no longer in a sprint (unscheduled or held). */
  after: SprintSpan | null;
  /** Why it is held now, when it fell out of the sprints because of a hold. */
  heldReason: string | null;
}>;

export type SprintScheduleShift = Readonly<{
  /** Affected sprints in sprint order. */
  sprints: readonly AffectedSprint[];
  /** Items whose sprint span changed, in rank order. */
  moved: readonly MovedItem[];
  launchBefore: Readonly<{ sprint: number | null; date: string | null }>;
  launchAfter: Readonly<{ sprint: number | null; date: string | null }>;
  launchMoved: boolean;
  /** Titles of every item named above, as they read after the change, else before it. */
  titles: ReadonlyMap<string, string>;
}>;

type SprintFacts = {
  points: number;
  capacity: number | null;
  window: SprintWindow | null;
  items: Set<string>;
};

function factsBySprint(board: SprintBoardProjection): Map<number, SprintFacts> {
  const facts = new Map<number, SprintFacts>();
  for (const column of board.columns) {
    facts.set(column.sprint, {
      points: column.placedPoints + column.forecastPoints,
      capacity: column.capacity,
      window: { startDate: column.startDate, endDate: column.endDate },
      items: new Set(),
    });
  }
  for (const card of board.cards.values()) {
    for (const slice of card.slices) {
      let entry = facts.get(slice.sprint);
      if (!entry) {
        entry = { points: 0, capacity: null, window: null, items: new Set() };
        facts.set(slice.sprint, entry);
      }
      entry.items.add(card.id);
    }
  }
  return facts;
}

function spanOf(card: SprintBoardCard | undefined): SprintSpan | null {
  if (!card || card.startSprint === null || card.finishSprint === null) return null;
  return { startSprint: card.startSprint, finishSprint: card.finishSprint };
}

function sameSpan(a: SprintSpan | null, b: SprintSpan | null): boolean {
  if (a === null || b === null) return a === b;
  return a.startSprint === b.startSprint && a.finishSprint === b.finishSprint;
}

function sameWindow(a: SprintWindow | null, b: SprintWindow | null): boolean {
  if (a === null || b === null) return true; // a sprint that scrolled on or off the board did not move
  return a.startDate === b.startDate && a.endDate === b.endDate;
}

function pointsIn(card: SprintBoardCard | undefined, sprint: number): number {
  return card?.slices.find((slice) => slice.sprint === sprint)?.points ?? 0;
}

/**
 * The sprints a change touched, or null when the schedule did not move.
 * `before` and `after` must be projections of the same plan.
 */
export function diffSprintSchedules(
  before: SprintBoardProjection,
  after: SprintBoardProjection,
): SprintScheduleShift | null {
  const was = factsBySprint(before);
  const now = factsBySprint(after);
  const rankOf = (id: string): number => after.cards.get(id)?.rank ?? before.cards.get(id)?.rank ?? Number.MAX_SAFE_INTEGER;
  const byRank = (ids: Iterable<string>): readonly string[] => Object.freeze([...ids].sort((a, b) => rankOf(a) - rankOf(b)));

  const ordinals = [...new Set([...was.keys(), ...now.keys()])].sort((a, b) => a - b);
  const sprints: AffectedSprint[] = [];
  for (const sprint of ordinals) {
    const b = was.get(sprint);
    const a = now.get(sprint);
    const itemsBefore = b?.items ?? new Set<string>();
    const itemsAfter = a?.items ?? new Set<string>();
    const entered = [...itemsAfter].filter((id) => !itemsBefore.has(id));
    const left = [...itemsBefore].filter((id) => !itemsAfter.has(id));
    const pointsBefore = b?.points ?? 0;
    const pointsAfter = a?.points ?? 0;
    const windowBefore = b?.window ?? null;
    const windowAfter = a?.window ?? null;
    // Every sprint on both boards counts, empty or not: its dates are what
    // the user plans against.
    const datesMoved = !sameWindow(windowBefore, windowAfter);
    // A sprint that only scrolled on or off the board has no capacity on one
    // side; that is not a capacity change.
    const capacityBefore = b?.capacity ?? null;
    const capacityAfter = a?.capacity ?? null;
    const capacityChanged = capacityBefore !== null && capacityAfter !== null && capacityBefore !== capacityAfter;
    const slicesChanged = [...itemsAfter].some(
      (id) => itemsBefore.has(id) && pointsIn(before.cards.get(id), sprint) !== pointsIn(after.cards.get(id), sprint),
    );
    if (entered.length === 0 && left.length === 0 && pointsBefore === pointsAfter && !datesMoved && !capacityChanged && !slicesChanged) {
      continue;
    }
    sprints.push(
      Object.freeze({
        sprint,
        entered: byRank(entered),
        left: byRank(left),
        pointsBefore,
        pointsAfter,
        capacityBefore,
        capacityAfter,
        windowBefore,
        windowAfter,
        datesMoved,
      }),
    );
  }

  const ids = new Set([...before.cards.keys(), ...after.cards.keys()]);
  const moved: MovedItem[] = [];
  for (const id of ids) {
    const was = before.cards.get(id);
    const is = after.cards.get(id);
    const spanBefore = spanOf(was);
    const spanAfter = spanOf(is);
    if (sameSpan(spanBefore, spanAfter)) continue;
    moved.push(
      Object.freeze({
        id,
        title: is?.title ?? was?.title ?? 'Untitled work',
        before: spanBefore,
        after: spanAfter,
        heldReason: spanAfter === null ? (is?.held ?? null) : null,
      }),
    );
  }
  moved.sort((a, b) => rankOf(a.id) - rankOf(b.id));

  const launchBefore = Object.freeze({ sprint: before.launchSprint, date: before.launchDate });
  const launchAfter = Object.freeze({ sprint: after.launchSprint, date: after.launchDate });
  const launchMoved = launchBefore.sprint !== launchAfter.sprint || launchBefore.date !== launchAfter.date;

  if (sprints.length === 0 && moved.length === 0 && !launchMoved) return null;
  const titles = new Map<string, string>();
  for (const id of ids) {
    const title = after.cards.get(id)?.title ?? before.cards.get(id)?.title;
    if (title !== undefined) titles.set(id, title);
  }
  return Object.freeze({
    titles,
    sprints: Object.freeze(sprints),
    moved: Object.freeze(moved),
    launchBefore,
    launchAfter,
    launchMoved,
  });
}

/** "Sprint 4", "Sprints 4–6" or "Sprints 2, 4, 7": the affected sprints in a short label. */
export function describeSprintList(sprints: readonly number[]): string {
  if (sprints.length === 0) return 'No sprints';
  if (sprints.length === 1) return `Sprint ${sprints[0]}`;
  const contiguous = sprints.every((sprint, i) => i === 0 || sprint === sprints[i - 1] + 1);
  return contiguous
    ? `Sprints ${sprints[0]}–${sprints[sprints.length - 1]}`
    : `Sprints ${sprints.join(', ')}`;
}

/** "Sprint 3", "Sprints 3–4", or "not in a sprint". */
export function describeSpan(span: SprintSpan | null): string {
  if (span === null) return 'not in a sprint';
  return span.startSprint === span.finishSprint
    ? `Sprint ${span.startSprint}`
    : `Sprints ${span.startSprint}–${span.finishSprint}`;
}

/** The one-line headline for a shift: what moved and where launch landed. */
export function describeScheduleShift(shift: SprintScheduleShift): string {
  const parts: string[] = [];
  parts.push(`${describeSprintList(shift.sprints.map((s) => s.sprint))} affected`);
  if (shift.launchMoved) {
    const label = (launch: SprintScheduleShift['launchBefore']): string =>
      launch.sprint === null ? 'none' : `Sprint ${launch.sprint}`;
    if (shift.launchBefore.sprint === shift.launchAfter.sprint) {
      parts.push(`Launch ${label(shift.launchAfter)} dates moved`);
    } else {
      parts.push(`Launch ${label(shift.launchBefore)} → ${label(shift.launchAfter)}`);
    }
  }
  return parts.join(' · ');
}

/**
 * True when the change between `before` and `after` is nothing but one item
 * dragged into the sprints from the Backlog, or back out: that item's own
 * hand placement was added or removed, no other placement or capacity
 * changed, every other item sits exactly where it did, the sprint dates held
 * and launch did not move. The board already shows that move where the user
 * made it, so it is not worth a separate "schedule moved" notice. Anything
 * else (an unblock, a re-estimate, a placement made alongside another
 * change) is a schedule move.
 */
export function isOnlyDirectPlacement(
  before: SprintBoardProjection,
  after: SprintBoardProjection,
  shift: SprintScheduleShift,
): boolean {
  if (shift.launchMoved || shift.moved.length !== 1) return false;
  const [item] = shift.moved;
  if (item.heldReason !== null || (item.before === null) === (item.after === null)) return false;

  // Its own placement is the only placement that changed.
  const placedBefore = before.input.placements.filter((p) => p.itemId === item.id);
  const placedAfter = after.input.placements.filter((p) => p.itemId === item.id);
  const added = item.before === null && placedBefore.length === 0 && placedAfter.length === 1;
  const removed = item.after === null && placedBefore.length === 1 && placedAfter.length === 0;
  if (!added && !removed) return false;
  // The dragged item itself changed nothing but its placement. Taken out of
  // the sprints, it must still be in the plan, waiting in the Backlog: an
  // item that left the plan altogether is a schedule move.
  const was = before.cards.get(item.id);
  const is = after.cards.get(item.id);
  if (removed && !is) return false;
  if (
    was &&
    is &&
    (was.effortPoints !== is.effortPoints ||
      was.remainingPoints !== is.remainingPoints ||
      was.blocked !== is.blocked ||
      was.deliveryStatus !== is.deliveryStatus ||
      was.rank !== is.rank)
  ) {
    return false;
  }
  const others = (board: SprintBoardProjection): string =>
    JSON.stringify(board.input.placements.filter((p) => p.itemId !== item.id).map((p) => [p.itemId, p.sprint]));
  if (others(before) !== others(after)) return false;

  // Nothing else about the plan's sprints changed.
  const capacities = (board: SprintBoardProjection): string =>
    JSON.stringify(Object.entries(board.input.capacities).sort(([a], [b]) => Number(a) - Number(b)));
  if (before.teamCapacity !== after.teamCapacity || before.firstSprint !== after.firstSprint) return false;
  if (capacities(before) !== capacities(after)) return false;
  if (shift.sprints.some((sprint) => sprint.datesMoved)) return false;

  // Every other item sits exactly where it did.
  const ids = new Set([...before.cards.keys(), ...after.cards.keys()]);
  for (const id of ids) {
    if (id === item.id) continue;
    const a = before.cards.get(id)?.slices ?? [];
    const b = after.cards.get(id)?.slices ?? [];
    if (a.length !== b.length || a.some((slice, i) => slice.sprint !== b[i].sprint || slice.points !== b[i].points)) {
      return false;
    }
  }
  return true;
}

/**
 * What the Delivery Board remembers between renders to raise "schedule
 * moved": the board the user was looking at (the baseline) and the notice on
 * screen, each with the context key (project, plan level, day) it belongs to.
 */
export type ScheduleShiftTracker = Readonly<{
  baseline: Readonly<{ board: SprintBoardProjection; key: string }> | null;
  notice: Readonly<{ shift: SprintScheduleShift; key: string }> | null;
}>;

export const EMPTY_SHIFT_TRACKER: ScheduleShiftTracker = Object.freeze({ baseline: null, notice: null });

/**
 * Advance the tracker to the board now on screen.
 *
 * - No board, or a plan that belongs to another project than the one shown
 *   (its forecast has not arrived yet after a switch): drop the baseline and
 *   the notice, so nothing stale comes back.
 * - A new context key (project, level, day): the board is new, not moved;
 *   it becomes the baseline and any notice from another context goes.
 * - Same context: diff against the baseline. A real move replaces the notice
 *   and is returned as `raised` (to announce); a plain drag in or out, or no
 *   change, leaves the notice as it is.
 */
export function trackScheduleShift(
  tracker: ScheduleShiftTracker,
  next: Readonly<{
    board: SprintBoardProjection | null;
    key: string;
    projectId: string;
    planProjectId: string | null;
  }>,
): Readonly<{ tracker: ScheduleShiftTracker; raised: SprintScheduleShift | null }> {
  if (!next.board || next.planProjectId !== next.projectId) {
    return { tracker: EMPTY_SHIFT_TRACKER, raised: null };
  }
  const baseline = Object.freeze({ board: next.board, key: next.key });
  const previous = tracker.baseline;
  if (!previous || previous.key !== next.key) {
    const notice = tracker.notice && tracker.notice.key === next.key ? tracker.notice : null;
    return { tracker: Object.freeze({ baseline, notice }), raised: null };
  }
  if (previous.board === next.board) return { tracker, raised: null };
  const shift = diffSprintSchedules(previous.board, next.board);
  if (!shift || isOnlyDirectPlacement(previous.board, next.board, shift)) {
    return { tracker: Object.freeze({ baseline, notice: tracker.notice }), raised: null };
  }
  return { tracker: Object.freeze({ baseline, notice: Object.freeze({ shift, key: next.key }) }), raised: shift };
}
