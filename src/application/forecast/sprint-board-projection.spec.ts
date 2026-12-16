import { describe, expect, it } from 'vitest';
import { createForecastConfiguration, createForecastPlan } from '../../domain/forecast/forecast-plan.entity';
import {
  buildSprintBoard,
  countAcceptanceCriteriaByNode,
  currentSprintOrdinal,
  EMPTY_ACCEPTANCE_CRITERIA,
  evaluateSprintCapacity,
  evaluateSprintDrop,
  formatAcceptanceCriteriaReadiness,
  normalizeAcceptanceCriteria,
  remainingOf,
} from './sprint-board-projection';

const P = '019ffe00-0000-7000-8000-0000000000f1';
const A = '019ffe00-0000-7000-8000-0000000000a1';
const B = '019ffe00-0000-7000-8000-0000000000b1';
const C = '019ffe00-0000-7000-8000-0000000000c1';
const X = '019ffe00-0000-7000-8000-0000000000d1';
const Y = '019ffe00-0000-7000-8000-0000000000e1';

const plan = createForecastPlan({
  projectId: P,
  selectedFeatureIds: [A, B, C],
  configuration: createForecastConfiguration({ pointsPerSprint: 10, sprintLengthDays: 14, startSprintOrdinal: 1, startDate: '2026-11-02' }),
});
const rows = [
  { id: A, title: 'Alpha', effortPoints: 8, included: true },
  { id: B, title: 'Beta', effortPoints: 6, included: true },
  { id: C, title: 'Gamma', effortPoints: null, included: true },
  { id: X, title: 'Outside', effortPoints: 3, included: false },
];

describe('buildSprintBoard', () => {
  it('starts at the sprint holding today and dates every column', () => {
    expect(currentSprintOrdinal(plan, '2026-11-20')).toBe(2);
    expect(currentSprintOrdinal(plan, '2026-10-01')).toBe(1);
    const board = buildSprintBoard({ plan, rows, unlockEdges: [], asOfDate: '2026-11-05' })!;
    expect(board.firstSprint).toBe(1);
    expect(board.columns[0]).toMatchObject({ sprint: 1, startDate: '2026-11-02', endDate: '2026-11-15', capacity: 10 });
    // Nothing goes into a sprint on its own.
    expect(board.cards.get(A)).toMatchObject({ source: null, startSprint: null });
    expect(board.unscheduled.map((card) => card.id)).toEqual([A, B]);
    expect(board.cards.get(C)?.held).toBe('Needs an estimate before it can go in a sprint.');
    expect(board.launchSprint).toBeNull();

    const placed = createForecastPlan({ ...plan, sprintPlan: { placements: [{ itemId: B, sprint: 1 }, { itemId: A, sprint: 2 }], capacities: {} } });
    const filled = buildSprintBoard({ plan: placed, rows, unlockEdges: [], asOfDate: '2026-11-05' })!;
    expect(filled.cards.get(B)).toMatchObject({ source: 'placed', startSprint: 1, finishSprint: 1 });
    expect(filled.cards.get(A)?.slices).toEqual([{ sprint: 2, points: 8 }]);
    expect(filled.cards.get(A)).toMatchObject({ startSprint: 2, finishSprint: 2 });
    expect(filled.unscheduled).toEqual([]);
    expect(filled.launchSprint).toBe(2);
  });

  it('holds work that depends on an item outside the plan, and lets a Backlog item be dropped in', () => {
    const board = buildSprintBoard({
      plan,
      rows,
      unlockEdges: [{ sourceNodeId: X, targetNodeId: B }],
      asOfDate: '2026-11-05',
    })!;
    expect(board.cards.get(B)?.held).toBe('Depends on Outside, which is not in the plan.');
    const drop = evaluateSprintDrop(board, { id: X, points: 3, delivered: false, blocked: false }, 2);
    expect(drop.ok).toBe(true);
  });

  it('checks a sprint capacity change against hand-placed work', () => {
    const placed = createForecastPlan({ ...plan, sprintPlan: { placements: [{ itemId: A, sprint: 1 }], capacities: {} } });
    const board = buildSprintBoard({ plan: placed, rows, unlockEdges: [], asOfDate: '2026-11-05' })!;
    expect(evaluateSprintCapacity(board, 1, 5).ok).toBe(false);
    expect(evaluateSprintCapacity(board, 1, 12).ok).toBe(true);
    expect(evaluateSprintCapacity(board, 2, 0).ok).toBe(true);
  });

  it('refuses dropping an unplanned item before or in the same sprint as its planned prerequisite, and allows dropping it after', () => {
    const placed = createForecastPlan({ ...plan, sprintPlan: { placements: [{ itemId: A, sprint: 3 }], capacities: {} } });
    const board = buildSprintBoard({
      plan: placed,
      rows,
      unlockEdges: [{ sourceNodeId: A, targetNodeId: X }],
      asOfDate: '2026-11-05',
    })!;
    const unplannedX = { id: X, points: 3, delivered: false, blocked: false };

    expect(evaluateSprintDrop(board, unplannedX, 1)).toEqual({
      ok: false,
      itemId: X,
      reason: { kind: 'waiting', on: [A] },
      displaced: [],
    });
    expect(evaluateSprintDrop(board, unplannedX, 3)).toEqual({
      ok: false,
      itemId: X,
      reason: { kind: 'waiting', on: [A] },
      displaced: [],
    });
    expect(evaluateSprintDrop(board, unplannedX, 4)).toMatchObject({ ok: true });
    // Projecting the board must not pull the unplanned item into a column.
    expect(board.cards.has(X)).toBe(false);
    expect(board.cards.get(A)?.dependsOn).toEqual([]);
  });

  it('refuses dropping an unplanned item whose prerequisite is blocked, unscheduled, or outside the plan, unless delivered', () => {
    const asOfDate = '2026-11-05';
    const unplannedX = { id: X, points: 3, delivered: false, blocked: false };
    const dropAt2 = (board: Parameters<typeof evaluateSprintDrop>[0]) =>
      evaluateSprintDrop(board, unplannedX, 2);

    const blocked = createForecastPlan({ ...plan, blockedFeatureIds: [A] });
    const blockedBoard = buildSprintBoard({
      plan: blocked,
      rows,
      unlockEdges: [{ sourceNodeId: A, targetNodeId: X }],
      asOfDate,
    })!;
    expect(dropAt2(blockedBoard)).toEqual({
      ok: false,
      itemId: X,
      reason: { kind: 'waiting', on: [A] },
      displaced: [],
    });

    const unscheduledBoard = buildSprintBoard({
      plan,
      rows,
      unlockEdges: [{ sourceNodeId: A, targetNodeId: X }],
      asOfDate,
    })!;
    expect(dropAt2(unscheduledBoard)).toEqual({
      ok: false,
      itemId: X,
      reason: { kind: 'waiting', on: [A] },
      displaced: [],
    });

    const rowsWithUnplannedY = [...rows, { id: Y, title: 'Delta', effortPoints: 5, included: false }];
    const outsideBoard = buildSprintBoard({
      plan,
      rows: rowsWithUnplannedY,
      unlockEdges: [{ sourceNodeId: Y, targetNodeId: X }],
      asOfDate,
    })!;
    expect(dropAt2(outsideBoard)).toEqual({
      ok: false,
      itemId: X,
      reason: { kind: 'outside', on: [Y] },
      displaced: [],
    });

    const rowsWithDeliveredY = [
      ...rows,
      { id: Y, title: 'Delta', effortPoints: 5, included: false, deliveryStatus: 'delivered' as const },
    ];
    const deliveredBoard = buildSprintBoard({
      plan,
      rows: rowsWithDeliveredY,
      unlockEdges: [{ sourceNodeId: Y, targetNodeId: X }],
      asOfDate,
    })!;
    expect(evaluateSprintDrop(deliveredBoard, unplannedX, 1)).toMatchObject({ ok: true });
  });
});

describe('remainingOf', () => {
  it('counts only the points left on an in-progress item, and never guesses', () => {
    expect(remainingOf({ effortPoints: 8, effortPointsDone: 5, deliveryStatus: 'in_progress' })).toBe(3);
    expect(remainingOf({ effortPoints: 8, effortPointsDone: 8, deliveryStatus: 'in_progress' })).toBe(0);
    // Over-reporting progress is clamped rather than going negative.
    expect(remainingOf({ effortPoints: 8, effortPointsDone: 10, deliveryStatus: 'in_progress' })).toBe(0);
    // Done points only count while the item is actually in progress.
    expect(remainingOf({ effortPoints: 8, effortPointsDone: null, deliveryStatus: 'in_progress' })).toBe(8);
    expect(remainingOf({ effortPoints: 8, effortPointsDone: 5, deliveryStatus: 'not_started' })).toBe(8);
    expect(remainingOf({ effortPoints: 8, effortPointsDone: 5, deliveryStatus: 'delivered' })).toBe(8);
    expect(remainingOf({ effortPoints: null, effortPointsDone: 5, deliveryStatus: 'in_progress' })).toBeNull();
    expect(remainingOf({ effortPoints: 8, effortPointsDone: 5, deliveryStatus: 'in_progress', invalid: true })).toBeNull();
    expect(remainingOf(undefined)).toBeNull();
  });
});

const AC_A_1 = '019ffe00-0000-7000-8000-00000000ac01';
const AC_A_2 = '019ffe00-0000-7000-8000-00000000ac02';
const AC_A_3 = '019ffe00-0000-7000-8000-00000000ac03';
const AC_A_4 = '019ffe00-0000-7000-8000-00000000ac04';
const SUB_A = '019ffe00-0000-7000-8000-00000000ac05';
const GHOST = '019ffe00-0000-7000-8000-00000000acff';

const treeNodes = [
  { id: A, parentId: P, nodeType: 'Feature', completed: false },
  { id: B, parentId: P, nodeType: 'Feature', completed: false },
  { id: C, parentId: P, nodeType: 'Feature', completed: false },
  { id: P, parentId: null, nodeType: 'Theme', completed: false },
  // Four direct criteria on Alpha: two complete (order deliberately shuffled).
  { id: AC_A_4, parentId: A, nodeType: 'AcceptanceCriterion', completed: true },
  { id: AC_A_2, parentId: A, nodeType: 'AcceptanceCriterion', completed: false },
  { id: AC_A_1, parentId: A, nodeType: 'AcceptanceCriterion', completed: true },
  { id: AC_A_3, parentId: A, nodeType: 'AcceptanceCriterion', completed: false },
  // A non-criterion child, and a criterion nested under it, are not Alpha's.
  { id: SUB_A, parentId: A, nodeType: 'Story', completed: false },
  { id: GHOST, parentId: SUB_A, nodeType: 'AcceptanceCriterion', completed: true },
];

describe('countAcceptanceCriteriaByNode', () => {
  it('counts direct acceptance criteria per node regardless of input order', () => {
    const counts = countAcceptanceCriteriaByNode(treeNodes);
    expect(counts.get(A)).toEqual({ completed: 2, total: 4 });
    expect(counts.get(A)?.total).toBe(4);
    expect(counts.get(A)?.completed).toBe(2);
    expect(Object.isFrozen(counts.get(A))).toBe(true);
    // Reversing the input must produce the same counts.
    const reversed = countAcceptanceCriteriaByNode([...treeNodes].reverse());
    expect(reversed.get(A)).toEqual({ completed: 2, total: 4 });
  });

  it('ignores non-criteria children and criteria nested under a sub-node', () => {
    const counts = countAcceptanceCriteriaByNode(treeNodes);
    // The Story child has one criterion of its own; Alpha's parent keeps none.
    expect(counts.get(SUB_A)).toEqual({ completed: 1, total: 1 });
    expect(counts.get(GHOST)).toEqual(EMPTY_ACCEPTANCE_CRITERIA);
    expect(counts.get(P)).toEqual(EMPTY_ACCEPTANCE_CRITERIA);
  });

  it('reports zero counts for canonical nodes without direct criteria and omits deleted ids', () => {
    const counts = countAcceptanceCriteriaByNode(treeNodes);
    expect(counts.get(B)).toEqual({ completed: 0, total: 0 });
    expect(counts.get(C)).toEqual({ completed: 0, total: 0 });
    expect(counts.has('019ffe00-0000-7000-8000-0000000000ff')).toBe(false);
  });

  it('handles orphan and cyclic parent references without looping', () => {
    const cycle = [
      { id: A, parentId: B, nodeType: 'Feature', completed: false },
      { id: B, parentId: A, nodeType: 'Feature', completed: false },
      { id: AC_A_1, parentId: A, nodeType: 'AcceptanceCriterion', completed: true },
      { id: AC_A_2, parentId: '019ffe00-0000-7000-8000-00000000dead', nodeType: 'AcceptanceCriterion', completed: true },
    ];
    const counts = countAcceptanceCriteriaByNode(cycle);
    expect(counts.get(A)).toEqual({ completed: 1, total: 1 });
    expect(counts.get(B)).toEqual({ completed: 0, total: 0 });
    // An orphan criterion never invents a row for its missing parent.
    expect(counts.has('019ffe00-0000-7000-8000-00000000dead')).toBe(false);
  });
});

describe('normalizeAcceptanceCriteria', () => {
  it('freezes safe counts and falls back to empty for nonsense', () => {
    const safe = normalizeAcceptanceCriteria({ completed: 2, total: 4 });
    expect(safe).toEqual({ completed: 2, total: 4 });
    expect(Object.isFrozen(safe)).toBe(true);
    expect(normalizeAcceptanceCriteria({ completed: 9, total: 4 })).toEqual({ completed: 4, total: 4 });
    expect(normalizeAcceptanceCriteria({ completed: -1, total: 4 })).toEqual({ completed: 0, total: 4 });
    expect(normalizeAcceptanceCriteria({ completed: 1, total: 0 })).toBe(EMPTY_ACCEPTANCE_CRITERIA);
    expect(normalizeAcceptanceCriteria({ completed: 1, total: Number.NaN })).toBe(EMPTY_ACCEPTANCE_CRITERIA);
    expect(normalizeAcceptanceCriteria(null)).toBe(EMPTY_ACCEPTANCE_CRITERIA);
    expect(normalizeAcceptanceCriteria(undefined)).toBe(EMPTY_ACCEPTANCE_CRITERIA);
  });
});

describe('formatAcceptanceCriteriaReadiness', () => {
  it('formats partial, complete and missing readiness in words', () => {
    expect(formatAcceptanceCriteriaReadiness({ completed: 2, total: 4 })).toEqual({
      label: '2/4 AC',
      ariaLabel: '2 of 4 acceptance criteria complete',
      state: 'partial',
    });
    expect(formatAcceptanceCriteriaReadiness({ completed: 4, total: 4 })).toEqual({
      label: '4/4 AC',
      ariaLabel: '4 of 4 acceptance criteria complete',
      state: 'complete',
    });
    expect(formatAcceptanceCriteriaReadiness({ completed: 0, total: 1 })).toEqual({
      label: '0/1 AC',
      ariaLabel: '0 of 1 acceptance criterion complete',
      state: 'partial',
    });
    for (const empty of [{ completed: 0, total: 0 }, null, undefined]) {
      expect(formatAcceptanceCriteriaReadiness(empty)).toEqual({
        label: 'No AC',
        ariaLabel: 'No acceptance criteria defined',
        state: 'none',
      });
    }
  });

  it('clamps invalid, negative and over-range counts', () => {
    expect(formatAcceptanceCriteriaReadiness({ completed: 9, total: 4 }).label).toBe('4/4 AC');
    expect(formatAcceptanceCriteriaReadiness({ completed: -2, total: 4 }).label).toBe('0/4 AC');
    expect(formatAcceptanceCriteriaReadiness({ completed: 1, total: 0 }).label).toBe('No AC');
    expect(formatAcceptanceCriteriaReadiness({ completed: 1, total: -3 }).label).toBe('No AC');
    expect(formatAcceptanceCriteriaReadiness({ completed: Number.NaN, total: 2 }).label).toBe('0/2 AC');
    expect(formatAcceptanceCriteriaReadiness({ completed: 1, total: 2.5 }).label).toBe('No AC');
    expect(formatAcceptanceCriteriaReadiness(null)).toEqual({
      label: 'No AC',
      ariaLabel: 'No acceptance criteria defined',
      state: 'none',
    });
  });
});

describe('buildSprintBoard acceptance criteria', () => {
  const acRows = [
    { id: A, title: 'Alpha', effortPoints: 8, included: true, acceptanceCriteria: { completed: 2, total: 4 } },
    { id: B, title: 'Beta', effortPoints: 6, included: true },
    { id: C, title: 'Gamma', effortPoints: null, included: true, acceptanceCriteria: { completed: 0, total: 0 } },
    { id: X, title: 'Outside', effortPoints: 3, included: false, acceptanceCriteria: { completed: 1, total: 3 } },
  ];

  it('projects frozen acceptance criteria counts onto placed, unscheduled, held and delivered cards', () => {
    const planned = createForecastPlan({
      ...plan,
      sprintPlan: { placements: [{ itemId: A, sprint: 1 }], capacities: {} },
    });
    const board = buildSprintBoard({
      plan: planned,
      rows: [
        ...acRows,
        { id: Y, title: 'Delta', effortPoints: 4, included: false, deliveryStatus: 'delivered' as const },
      ],
      unlockEdges: [],
      asOfDate: '2026-11-05',
    })!;
    const placed = board.cards.get(A)!;
    expect(placed.acceptanceCriteria).toEqual({ completed: 2, total: 4 });
    expect(Object.isFrozen(placed.acceptanceCriteria)).toBe(true);
    // Omitted counts default to "No AC".
    expect(board.cards.get(B)!.acceptanceCriteria).toEqual(EMPTY_ACCEPTANCE_CRITERIA);
    expect(board.unscheduled.map((card) => card.id)).toEqual([B]);
    // Unestimated work is held back for its own reason; the badge is just empty.
    expect(board.held.map((card) => card.id)).toEqual([C]);
    expect(board.cards.get(C)!.acceptanceCriteria).toEqual(EMPTY_ACCEPTANCE_CRITERIA);

    const deliveredPlan = createForecastPlan({ ...plan, selectedFeatureIds: [A, B, C, Y] });
    const deliveredBoard = buildSprintBoard({
      plan: deliveredPlan,
      rows: [...acRows, { id: Y, title: 'Delta', effortPoints: 4, included: true, deliveryStatus: 'delivered' as const, acceptanceCriteria: { completed: 3, total: 3 } }],
      unlockEdges: [],
      asOfDate: '2026-11-05',
    })!;
    expect(deliveredBoard.delivered.map((card) => card.id)).toEqual([Y]);
    expect(deliveredBoard.cards.get(Y)!.acceptanceCriteria).toEqual({ completed: 3, total: 3 });
  });

  it('falls back to empty counts for invalid or missing selected rows', () => {
    const board = buildSprintBoard({
      plan,
      rows: [
        ...acRows,
        { id: Y, title: 'Stale', effortPoints: 5, included: true, invalid: true, acceptanceCriteria: { completed: 2, total: 2 } },
      ],
      unlockEdges: [],
      asOfDate: '2026-11-05',
    })!;
    // C is selected and present; Y is selected but absent from rows.
    expect(board.cards.get(C)!.acceptanceCriteria).toEqual(EMPTY_ACCEPTANCE_CRITERIA);

    const invalidPlan = createForecastPlan({ ...plan, selectedFeatureIds: [A, B, C, Y] });
    const invalidBoard = buildSprintBoard({
      plan: invalidPlan,
      rows: [
        ...acRows,
        { id: Y, title: 'Stale', effortPoints: 5, included: true, invalid: true, acceptanceCriteria: { completed: 2, total: 2 } },
      ],
      unlockEdges: [],
      asOfDate: '2026-11-05',
    })!;
    // A stale count on an invalid row never reaches the board.
    expect(invalidBoard.cards.get(Y)!.acceptanceCriteria).toEqual(EMPTY_ACCEPTANCE_CRITERIA);
    expect(invalidBoard.cards.get(A)!.acceptanceCriteria).toEqual({ completed: 2, total: 4 });
  });

  it('leaves scheduling eligibility untouched for items with no acceptance criteria', () => {
    const board = buildSprintBoard({ plan, rows: acRows, unlockEdges: [], asOfDate: '2026-11-05' })!;
    // An eligible item with no criteria is still droppable.
    expect(board.cards.get(B)!.acceptanceCriteria).toEqual({ completed: 0, total: 0 });
    expect(evaluateSprintDrop(board, { id: B, points: 6, delivered: false, blocked: false }, 1)).toMatchObject({ ok: true });

    // Independently restricted items keep their existing non-AC reasons.
    const restricted = createForecastPlan({ ...plan, blockedFeatureIds: [B] });
    const restrictedBoard = buildSprintBoard({ plan: restricted, rows: acRows, unlockEdges: [], asOfDate: '2026-11-05' })!;
    expect(restrictedBoard.held.map((card) => card.id)).toContain(B);
    expect(restrictedBoard.cards.get(B)!.held).toBe('Blocked. Clear the blocker before putting it in a sprint.');
    expect(restrictedBoard.cards.get(C)!.held).toBe('Needs an estimate before it can go in a sprint.');
    expect(evaluateSprintDrop(restrictedBoard, { id: C, points: null, delivered: false, blocked: false }, 1)).toMatchObject({
      ok: false,
      reason: { kind: 'unestimated' },
    });
    // A blocked item is still refused on its blocker, not on its empty badge.
    expect(evaluateSprintDrop(restrictedBoard, { id: B, points: 6, delivered: false, blocked: false }, 1)).toMatchObject({
      ok: false,
      reason: { kind: 'blocked' },
    });
  });

  it('keeps points, capacity and launch sprint maths identical once criteria are attached', () => {
    const planned = createForecastPlan({
      ...plan,
      sprintPlan: { placements: [{ itemId: A, sprint: 1 }, { itemId: B, sprint: 2 }], capacities: {} },
    });
    const withoutAc = buildSprintBoard({
      plan: planned,
      rows: [
        { id: A, title: 'Alpha', effortPoints: 8, included: true },
        { id: B, title: 'Beta', effortPoints: 6, included: true },
        { id: C, title: 'Gamma', effortPoints: null, included: true },
        { id: X, title: 'Outside', effortPoints: 3, included: false },
      ],
      unlockEdges: [],
      asOfDate: '2026-11-05',
    })!;
    const withAc = buildSprintBoard({ plan: planned, rows: acRows, unlockEdges: [], asOfDate: '2026-11-05' })!;
    expect(withAc.scheduledPoints).toBe(withoutAc.scheduledPoints);
    expect(withAc.launchSprint).toBe(withoutAc.launchSprint);
    expect(withAc.launchDate).toBe(withoutAc.launchDate);
    expect(withAc.columns.map((column) => ({
      sprint: column.sprint,
      capacity: column.capacity,
      placedPoints: column.placedPoints,
      forecastPoints: column.forecastPoints,
      full: column.full,
    }))).toEqual(withoutAc.columns.map((column) => ({
      sprint: column.sprint,
      capacity: column.capacity,
      placedPoints: column.placedPoints,
      forecastPoints: column.forecastPoints,
      full: column.full,
    })));
  });
});
