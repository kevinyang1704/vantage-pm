import { describe, expect, it } from 'vitest';
import { createForecastConfiguration, createForecastPlan, type ForecastPlan } from '../../domain/forecast/forecast-plan.entity';
import { buildSprintBoard, type SprintBoardRow } from './sprint-board-projection';
import {
  describeScheduleShift,
  describeSpan,
  describeSprintList,
  diffSprintSchedules,
  EMPTY_SHIFT_TRACKER,
  isOnlyDirectPlacement,
  trackScheduleShift,
} from './sprint-schedule-shift';

const P = '019ffe00-0000-7000-8000-0000000000f1';
const A = '019ffe00-0000-7000-8000-0000000000a1';
const B = '019ffe00-0000-7000-8000-0000000000b1';
const C = '019ffe00-0000-7000-8000-0000000000c1';

const base = createForecastPlan({
  projectId: P,
  selectedFeatureIds: [A, B, C],
  configuration: createForecastConfiguration({ pointsPerSprint: 10, sprintLengthDays: 14, startSprintOrdinal: 1, startDate: '2026-11-02' }),
  sprintPlan: {
    placements: [
      { itemId: A, sprint: 1 },
      { itemId: B, sprint: 2 },
      { itemId: C, sprint: 3 },
    ],
    capacities: {},
  },
});
const rows: SprintBoardRow[] = [
  { id: A, title: 'Alpha', effortPoints: 8, included: true },
  { id: B, title: 'Beta', effortPoints: 6, included: true },
  { id: C, title: 'Gamma', effortPoints: 4, included: true },
];

function board(plan: ForecastPlan, boardRows: readonly SprintBoardRow[] = rows, teamCapacity?: number) {
  const built = buildSprintBoard({ plan, rows: boardRows, unlockEdges: [], asOfDate: '2026-11-05', teamCapacity });
  if (!built) throw new Error('board did not build');
  return built;
}

describe('diffSprintSchedules', () => {
  it('reports nothing when the schedule did not move', () => {
    expect(diffSprintSchedules(board(base), board(base))).toBeNull();
    // A title change is not a schedule move.
    const renamed = rows.map((row) => (row.id === A ? { ...row, title: 'Alpha 2' } : row));
    expect(diffSprintSchedules(board(base), board(base, renamed))).toBeNull();
  });

  it('names the sprints an item left and entered, and the launch move', () => {
    const moved = createForecastPlan({
      ...base,
      sprintPlan: { placements: [{ itemId: A, sprint: 1 }, { itemId: B, sprint: 2 }, { itemId: C, sprint: 4 }], capacities: {} },
    });
    const shift = diffSprintSchedules(board(base), board(moved))!;
    expect(shift.sprints.map((s) => s.sprint)).toEqual([3, 4]);
    expect(shift.sprints[0]).toMatchObject({ sprint: 3, left: [C], entered: [], pointsBefore: 4, pointsAfter: 0 });
    expect(shift.sprints[1]).toMatchObject({ sprint: 4, left: [], entered: [C], pointsBefore: 0, pointsAfter: 4 });
    expect(shift.moved).toEqual([
      { id: C, title: 'Gamma', before: { startSprint: 3, finishSprint: 3 }, after: { startSprint: 4, finishSprint: 4 }, heldReason: null },
    ]);
    expect(shift.launchMoved).toBe(true);
    expect(shift.launchBefore.sprint).toBe(3);
    expect(shift.launchAfter.sprint).toBe(4);
    expect(shift.titles.get(C)).toBe('Gamma');
    expect(describeScheduleShift(shift)).toBe('Sprints 3–4 affected · Launch Sprint 3 → Sprint 4');
  });

  it('catches an estimate increase that spills work into the next sprint', () => {
    const bigger = rows.map((row) => (row.id === B ? { ...row, effortPoints: 14 } : row));
    const shift = diffSprintSchedules(board(base), board(base, bigger))!;
    // Beta now fills Sprint 2 and carries 4 into Sprint 3, next to Gamma.
    expect(shift.sprints.map((s) => s.sprint)).toEqual([2, 3]);
    expect(shift.sprints[0]).toMatchObject({ pointsBefore: 6, pointsAfter: 10, entered: [], left: [] });
    expect(shift.sprints[1]).toMatchObject({ entered: [B], pointsBefore: 4, pointsAfter: 8 });
    expect(shift.moved.map((m) => [m.id, describeSpan(m.before), describeSpan(m.after)])).toEqual([[B, 'Sprint 2', 'Sprints 2–3']]);
    expect(shift.launchMoved).toBe(false);
  });

  it('marks every sprint holding work when the start date moves its dates', () => {
    const later = createForecastPlan({
      ...base,
      configuration: createForecastConfiguration({ ...base.configuration, startDate: '2026-11-09' }),
    });
    const shift = diffSprintSchedules(board(base), board(later))!;
    // Every column on both boards moved, the empty ones after the work too.
    expect(shift.sprints.map((s) => s.sprint)).toEqual(board(base).columns.map((c) => c.sprint));
    expect(shift.sprints.every((s) => s.datesMoved)).toBe(true);
    expect(shift.sprints[0].windowBefore).toEqual({ startDate: '2026-11-02', endDate: '2026-11-15' });
    expect(shift.sprints[0].windowAfter).toEqual({ startDate: '2026-11-09', endDate: '2026-11-22' });
    expect(shift.moved).toEqual([]);
    expect(shift.launchMoved).toBe(true);
    expect(describeScheduleShift(shift)).toBe('Sprints 1–8 affected · Launch Sprint 3 dates moved');
  });

  it('reports an empty sprint between two occupied ones when its dates move', () => {
    const gap = createForecastPlan({
      ...base,
      sprintPlan: { placements: [{ itemId: A, sprint: 1 }, { itemId: C, sprint: 3 }], capacities: {} },
    });
    const later = createForecastPlan({
      ...gap,
      configuration: createForecastConfiguration({ ...gap.configuration, startDate: '2026-11-09' }),
    });
    const shift = diffSprintSchedules(board(gap), board(later))!;
    const s2 = shift.sprints.find((s) => s.sprint === 2)!;
    expect(s2).toMatchObject({ entered: [], left: [], pointsBefore: 0, pointsAfter: 0, datesMoved: true });
    expect(s2.windowAfter).toEqual({ startDate: '2026-11-23', endDate: '2026-12-06' });
  });

  it('reports a sprint capacity cut that spills work into the next sprint', () => {
    const cut = createForecastPlan({ ...base, sprintPlan: { ...base.sprintPlan!, capacities: { '3': 2 } } });
    const shift = diffSprintSchedules(board(base), board(cut))!;
    expect(shift.sprints.map((s) => s.sprint)).toEqual([3, 4]);
    expect(shift.sprints[0]).toMatchObject({ capacityBefore: 10, capacityAfter: 2, pointsBefore: 4, pointsAfter: 2 });
    expect(shift.sprints[1]).toMatchObject({ entered: [C], pointsAfter: 2 });
    expect(shift.moved.map((m) => [m.id, describeSpan(m.before), describeSpan(m.after)])).toEqual([[C, 'Sprint 3', 'Sprints 3–4']]);
    expect(shift.launchAfter.sprint).toBe(4);
  });

  it('says why an item fell out of the sprints', () => {
    const blocked = createForecastPlan({ ...base, blockedFeatureIds: [C] });
    const shift = diffSprintSchedules(board(base), board(blocked))!;
    expect(shift.sprints.map((s) => s.sprint)).toEqual([3]);
    expect(shift.sprints[0]).toMatchObject({ left: [C], pointsAfter: 0 });
    expect(shift.moved).toEqual([
      {
        id: C,
        title: 'Gamma',
        before: { startSprint: 3, finishSprint: 3 },
        after: null,
        heldReason: 'Blocked. Clear the blocker before putting it in a sprint.',
      },
    ]);
    expect(shift.launchAfter.sprint).toBe(2);
  });

  it('lists a sprint whose capacity changed even with no item moving', () => {
    const roomier = createForecastPlan({ ...base, sprintPlan: { ...base.sprintPlan!, capacities: { '2': 20 } } });
    const shift = diffSprintSchedules(board(base), board(roomier))!;
    expect(shift.sprints).toHaveLength(1);
    expect(shift.sprints[0]).toMatchObject({ sprint: 2, capacityBefore: 10, capacityAfter: 20, entered: [], left: [] });
    expect(shift.launchMoved).toBe(false);
  });
});

describe('isOnlyDirectPlacement', () => {
  const fewer = createForecastPlan({
    ...base,
    sprintPlan: { placements: [{ itemId: A, sprint: 1 }, { itemId: C, sprint: 3 }], capacities: {} },
  });
  const direct = (before: ReturnType<typeof board>, after: ReturnType<typeof board>): boolean =>
    isOnlyDirectPlacement(before, after, diffSprintSchedules(before, after)!);

  it('skips a single drag from the Backlog, or back out, that leaves launch alone', () => {
    const dragIn = diffSprintSchedules(board(fewer), board(base))!;
    expect(dragIn.moved.map((m) => m.id)).toEqual([B]);
    expect(direct(board(fewer), board(base))).toBe(true);
    expect(direct(board(base), board(fewer))).toBe(true);
  });

  it('shows a move that changes launch or moves an item between sprints', () => {
    const noGamma = createForecastPlan({
      ...base,
      sprintPlan: { placements: [{ itemId: A, sprint: 1 }, { itemId: B, sprint: 2 }], capacities: {} },
    });
    expect(direct(board(base), board(noGamma))).toBe(false);
    const moved = createForecastPlan({
      ...base,
      sprintPlan: { placements: [{ itemId: A, sprint: 1 }, { itemId: B, sprint: 3 }, { itemId: C, sprint: 3 }], capacities: {} },
    });
    expect(direct(board(base), board(moved))).toBe(false);
  });

  it('shows an unblock that puts an already placed card back in its sprint', () => {
    const blocked = createForecastPlan({ ...base, blockedFeatureIds: [B] });
    // Beta's placement in Sprint 2 never went away: unblocking returns it.
    const shift = diffSprintSchedules(board(blocked), board(base))!;
    expect(shift.moved.map((m) => [m.id, m.before, m.after])).toEqual([[B, null, { startSprint: 2, finishSprint: 2 }]]);
    expect(shift.launchMoved).toBe(false);
    expect(isOnlyDirectPlacement(board(blocked), board(base), shift)).toBe(false);
  });

  it('shows a scheduled item taken out of the plan, even when launch holds', () => {
    // Beta leaves the plan (and its Sprint 2 placement with it); Gamma still sets launch.
    const withoutBeta = createForecastPlan({
      ...base,
      selectedFeatureIds: [A, C],
      sprintPlan: { placements: [{ itemId: A, sprint: 1 }, { itemId: C, sprint: 3 }], capacities: {} },
    });
    const shift = diffSprintSchedules(board(base), board(withoutBeta))!;
    expect(shift.sprints.find((s) => s.sprint === 2)).toMatchObject({ left: [B], pointsAfter: 0 });
    expect(shift.launchMoved).toBe(false);
    expect(shift.titles.get(B)).toBe('Beta');
    expect(isOnlyDirectPlacement(board(base), board(withoutBeta), shift)).toBe(false);
    const raised = trackScheduleShift(
      trackScheduleShift(EMPTY_SHIFT_TRACKER, { board: board(base), key: 'k', projectId: P, planProjectId: P }).tracker,
      { board: board(withoutBeta), key: 'k', projectId: P, planProjectId: P },
    );
    expect(raised.raised?.sprints.map((s) => s.sprint)).toEqual([2]);
  });

  it('shows a drag made together with a change to the dragged card itself', () => {
    // Beta is dragged into Sprint 2 while its estimate goes from 6 to 8: it
    // still fits and launch holds, but the estimate change is a schedule move.
    const bigger = rows.map((row) => (row.id === B ? { ...row, effortPoints: 8 } : row));
    const shift = diffSprintSchedules(board(fewer), board(base, bigger))!;
    expect(shift.moved.map((m) => m.id)).toEqual([B]);
    expect(shift.launchMoved).toBe(false);
    expect(isOnlyDirectPlacement(board(fewer), board(base, bigger), shift)).toBe(false);
  });

  it('shows a placement made together with another card changing in the same sprint', () => {
    // Beta dragged into Sprint 2 while Gamma (in Sprint 3) grows from 4 to 6
    // points: launch holds, but Gamma's change is a schedule move.
    const grown = rows.map((row) => (row.id === C ? { ...row, effortPoints: 6 } : row));
    const shift = diffSprintSchedules(board(fewer), board(base, grown))!;
    expect(shift.moved.map((m) => m.id)).toEqual([B]);
    expect(shift.launchMoved).toBe(false);
    expect(isOnlyDirectPlacement(board(fewer), board(base, grown), shift)).toBe(false);
  });
});

describe('labels', () => {
  it('reads a sprint list the short way', () => {
    expect(describeSprintList([])).toBe('No sprints');
    expect(describeSprintList([4])).toBe('Sprint 4');
    expect(describeSprintList([4, 5, 6])).toBe('Sprints 4–6');
    expect(describeSprintList([2, 4, 7])).toBe('Sprints 2, 4, 7');
    expect(describeSpan(null)).toBe('not in a sprint');
  });
});

describe('trackScheduleShift', () => {
  const OTHER = '019ffe00-0000-7000-8000-0000000000f2';
  const KEY = `${P}|Feature|2026-11-05`;
  const OTHER_KEY = `${OTHER}|Feature|2026-11-05`;
  const later = createForecastPlan({
    ...base,
    sprintPlan: { placements: [{ itemId: A, sprint: 1 }, { itemId: B, sprint: 2 }, { itemId: C, sprint: 4 }], capacities: {} },
  });
  const step = (
    tracker: Parameters<typeof trackScheduleShift>[0],
    boardNow: ReturnType<typeof board> | null,
    projectId: string,
    planProjectId: string | null,
    key: string,
  ) => trackScheduleShift(tracker, { board: boardNow, key, projectId, planProjectId });

  it('raises a notice for a real move, and keeps it through a plain drag', () => {
    let t = step(EMPTY_SHIFT_TRACKER, board(base), P, P, KEY);
    expect(t.raised).toBeNull();
    t = step(t.tracker, board(later), P, P, KEY);
    expect(t.raised?.launchAfter.sprint).toBe(4);
    expect(t.tracker.notice?.key).toBe(KEY);
    const dragOut = createForecastPlan({
      ...later,
      sprintPlan: { placements: [{ itemId: A, sprint: 1 }, { itemId: C, sprint: 4 }], capacities: {} },
    });
    t = step(t.tracker, board(dragOut), P, P, KEY);
    expect(t.raised).toBeNull();
    expect(t.tracker.notice?.shift.launchAfter.sprint).toBe(4);
  });

  it('raises nothing across a project switch whose forecast arrives late, and drops the old notice', () => {
    let t = step(EMPTY_SHIFT_TRACKER, board(base), P, P, KEY);
    t = step(t.tracker, board(later), P, P, KEY);
    expect(t.tracker.notice).not.toBeNull();
    // The switch: the shown project is OTHER, the old plan is still loaded and
    // builds a board against the new project's rows.
    const otherRows = rows.map((row) => ({ ...row, effortPoints: 1 }));
    t = step(t.tracker, board(later, otherRows), OTHER, P, OTHER_KEY);
    expect(t.raised).toBeNull();
    expect(t.tracker).toEqual(EMPTY_SHIFT_TRACKER);
    // The new project's plan arrives: a new baseline, not a move.
    const otherPlan = createForecastPlan({ ...base, projectId: OTHER });
    t = step(t.tracker, board(otherPlan, otherRows), OTHER, OTHER, OTHER_KEY);
    expect(t.raised).toBeNull();
    expect(t.tracker.notice).toBeNull();
    expect(t.tracker.baseline?.key).toBe(OTHER_KEY);
  });

  it('drops the baseline and the notice while there is no board, so nothing stale comes back', () => {
    let t = step(EMPTY_SHIFT_TRACKER, board(base), P, P, KEY);
    t = step(t.tracker, board(later), P, P, KEY);
    t = step(t.tracker, null, P, P, KEY);
    expect(t.tracker).toEqual(EMPTY_SHIFT_TRACKER);
    t = step(t.tracker, board(base), P, P, KEY);
    expect(t.raised).toBeNull();
    expect(t.tracker.notice).toBeNull();
  });

  it('treats a new day or plan level as a new board', () => {
    let t = step(EMPTY_SHIFT_TRACKER, board(base), P, P, KEY);
    t = step(t.tracker, board(later), P, P, `${P}|Feature|2026-11-06`);
    expect(t.raised).toBeNull();
    expect(t.tracker.notice).toBeNull();
  });
});
