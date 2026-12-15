import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { backlogItemPoints, useSprintPlanActions, type SprintPlanActions } from './use-sprint-plan-actions';
import type { BacklogItem } from './backlog-pane';
import {
  buildSprintBoard,
  remainingOf,
  type SprintBoardProjection,
} from '../../../application/forecast/sprint-board-projection';
import { createForecastConfiguration, createForecastPlan } from '../../../domain/forecast/forecast-plan.entity';
import type { SprintPlanVerdict } from '../../../domain/forecast/sprint-placement.policy';

const PROJECT = '019ffe00-0000-7000-8000-000000000001';
/** Placed by hand in Sprint 1: a 7-point item not yet started. */
const PLACED = '019ffe00-0000-7000-8000-000000000002';
/** Not in the plan: the Backlog row being dragged in. */
const UNPLANNED = '019ffe00-0000-7000-8000-000000000003';

/**
 * Sprint 1 has 10 points of capacity with the 7-point `PLACED` item already
 * placed (3 free); Sprint 2
 * has a capacity override of 0, so anything that does not fit in Sprint 1
 * spills into a full sprint and is refused.
 */
function boardWithFreeCapacity(): SprintBoardProjection {
  const plan = createForecastPlan({
    projectId: PROJECT,
    selectedFeatureIds: [PLACED],
    sprintPlan: { placements: [{ itemId: PLACED, sprint: 1 }], capacities: { '2': 0 } },
    configuration: createForecastConfiguration({
      pointsPerSprint: 10,
      sprintLengthDays: 14,
      startSprintOrdinal: 1,
      startDate: '2026-11-02',
    }),
  });
  const board = buildSprintBoard({
    plan,
    rows: [{ id: PLACED, title: 'Alpha', effortPoints: 7, deliveryStatus: 'not_started', included: true }],
    unlockEdges: [],
    asOfDate: '2026-11-05',
  });
  if (!board) throw new Error('expected a sprint board');
  return board;
}

type Captured = Readonly<{
  actions: SprintPlanActions;
  onAnnounce: ReturnType<typeof vi.fn>;
  onError: ReturnType<typeof vi.fn>;
}>;

/**
 * Render one harness component so the hook runs server-side; `placeInto` then
 * works synchronously because `commit` replaces the async save.
 */
function actionsFor(
  options: Readonly<{
    board: SprintBoardProjection;
    backlogItems: readonly BacklogItem[];
    commit?: (sprintPlan: { placements: readonly Readonly<{ itemId: string; sprint: number }>[]; capacities: Readonly<Record<string, number>> }, success: string, addFeatureId?: string) => void;
  }>,
): Captured {
  const onAnnounce = vi.fn();
  const onError = vi.fn();
  const captured: { actions: SprintPlanActions | null } = { actions: null };
  function Harness(): React.ReactElement {
    captured.actions = useSprintPlanActions({
      board: options.board,
      backlogItems: options.backlogItems,
      deliveredIds: new Set<string>(),
      onAnnounce,
      onError,
      commit: options.commit,
    });
    return React.createElement('div');
  }
  renderToString(React.createElement(Harness));
  if (captured.actions === null) throw new Error('useSprintPlanActions did not run');
  return { actions: captured.actions, onAnnounce, onError };
}

/** The refusal reason of a failed verdict, for readable assertions. */
function refusalReason(verdict: SprintPlanVerdict): unknown {
  return verdict.ok ? 'accepted' : verdict.reason;
}

function unplannedItem(overrides: Partial<BacklogItem>): BacklogItem {
  return { id: UNPLANNED, title: 'Unplanned work', points: null, inPlan: false, ...overrides };
}

describe('backlogItemPoints', () => {
  it('prefers remaining points, keeps zero, and falls back to the total estimate', () => {
    expect(backlogItemPoints({ points: 8, remainingPoints: 3 })).toBe(3);
    expect(backlogItemPoints({ points: 8, remainingPoints: 0 })).toBe(0);
    expect(backlogItemPoints({ points: 8 })).toBe(8);
    expect(backlogItemPoints({ points: null, remainingPoints: null })).toBeNull();
    expect(backlogItemPoints(null)).toBeNull();
    expect(backlogItemPoints(undefined)).toBeNull();
  });
});

describe('useSprintPlanActions drop points for unplanned Backlog items', () => {
  it('places an unplanned in-progress item by its remaining points', () => {
    const board = boardWithFreeCapacity();
    const sprint1 = board.columns.find((column) => column.sprint === 1);
    expect(sprint1).toMatchObject({ capacity: 10, placedPoints: 7 });
    expect(sprint1!.capacity - sprint1!.placedPoints).toBe(3);
    const remainingPoints = remainingOf({ effortPoints: 8, effortPointsDone: 5, deliveryStatus: 'in_progress' });
    expect(remainingPoints).toBe(3);
    const commit = vi.fn();
    const { actions, onAnnounce, onError } = actionsFor({
      board,
      backlogItems: [unplannedItem({ title: 'Half done', points: 8, remainingPoints })],
      commit,
    });

    expect(actions.dropItem(UNPLANNED)).toEqual({ id: UNPLANNED, points: 3, delivered: false, blocked: false });
    expect(actions.verdictFor(UNPLANNED, 1).ok).toBe(true);
    expect(actions.placeInto(UNPLANNED, 1)).toBe(true);
    expect(onError).toHaveBeenCalledWith(null);
    expect(commit).toHaveBeenCalledTimes(1);
    const [sprintPlan, success, addFeatureId] = commit.mock.calls[0] as [
      { placements: readonly { itemId: string; sprint: number }[] },
      string,
      string | undefined,
    ];
    expect(addFeatureId).toBe(UNPLANNED);
    expect(sprintPlan.placements).toContainEqual({ itemId: UNPLANNED, sprint: 1 });
    // The saved note names the sprint the item went into.
    expect(success).toContain('Sprint 1');
    // A committed change is announced by the caller, not read out here.
    expect(onAnnounce).not.toHaveBeenCalled();
  });

  it('still refuses an unplanned item whose total estimate overflows the sprint', () => {
    const board = boardWithFreeCapacity();
    const commit = vi.fn();
    const { actions, onError } = actionsFor({
      board,
      backlogItems: [unplannedItem({ title: 'Not started', points: 8, remainingPoints: 8 })],
      commit,
    });

    expect(actions.dropItem(UNPLANNED)).toEqual({ id: UNPLANNED, points: 8, delivered: false, blocked: false });
    const verdict = actions.verdictFor(UNPLANNED, 1);
    expect(refusalReason(verdict)).toEqual({ kind: 'overflow', sprint: 2 });
    expect(actions.placeInto(UNPLANNED, 1)).toBe(false);
    expect(commit).not.toHaveBeenCalled();
    // One refusal message: the drop is explained, not retried.
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('keeps zero remaining points instead of falling back to the total estimate', () => {
    const board = boardWithFreeCapacity();
    const remainingPoints = remainingOf({ effortPoints: 8, effortPointsDone: 8, deliveryStatus: 'in_progress' });
    expect(remainingPoints).toBe(0);
    const commit = vi.fn();
    const { actions } = actionsFor({
      board,
      backlogItems: [unplannedItem({ title: 'All done', points: 8, remainingPoints })],
      commit,
    });

    expect(actions.dropItem(UNPLANNED)).toEqual({ id: UNPLANNED, points: 0, delivered: false, blocked: false });
    expect(actions.verdictFor(UNPLANNED, 1).ok).toBe(true);
    expect(actions.placeInto(UNPLANNED, 1)).toBe(true);
  });

  it('falls back to the total estimate when remaining points are omitted', () => {
    const board = boardWithFreeCapacity();
    const { actions } = actionsFor({
      board,
      backlogItems: [{ id: UNPLANNED, title: 'No status', points: 5, inPlan: false }],
    });

    expect(actions.dropItem(UNPLANNED).points).toBe(5);
  });

  it('reports an unestimated unplanned item', () => {
    const board = boardWithFreeCapacity();
    const { actions } = actionsFor({
      board,
      backlogItems: [unplannedItem({ title: 'No estimate', points: null, remainingPoints: null })],
    });

    expect(actions.dropItem(UNPLANNED)).toEqual({ id: UNPLANNED, points: null, delivered: false, blocked: false });
    expect(refusalReason(actions.verdictFor(UNPLANNED, 1))).toEqual({ kind: 'unestimated' });
  });

  it('leaves planned cards on their projected remaining points', () => {
    const board = boardWithFreeCapacity();
    const { actions } = actionsFor({
      board,
      // A Backlog row for an item already in the plan must not override the card.
      backlogItems: [unplannedItem({ id: PLACED, title: 'Alpha', points: 7, remainingPoints: 1, inPlan: true })],
    });

    expect(board.cards.get(PLACED)?.remainingPoints).toBe(7);
    expect(actions.dropItem(PLACED)).toEqual({ id: PLACED, points: 7, delivered: false, blocked: false });
  });
});
