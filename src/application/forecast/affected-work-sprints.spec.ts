import { describe, expect, it } from 'vitest';
import { createForecastConfiguration, createForecastPlan } from '../../domain/forecast/forecast-plan.entity';
import { buildSprintBoard } from './sprint-board-projection';
import { affectedWorkSprintNumbers, measuredShiftDays, projectAffectedWork, sprintsForAffectedWork } from './affected-work-sprints';

const P = '019ffe00-0000-7000-8000-0000000000f1';
const A = '019ffe00-0000-7000-8000-0000000000a1';
const B = '019ffe00-0000-7000-8000-0000000000b1';
const C = '019ffe00-0000-7000-8000-0000000000c1';
const A_CHILD = '019ffe00-0000-7000-8000-0000000000a2';
const LOOSE = '019ffe00-0000-7000-8000-0000000000e1';

const plan = createForecastPlan({
  projectId: P,
  selectedFeatureIds: [A, B, C],
  configuration: createForecastConfiguration({ pointsPerSprint: 10, sprintLengthDays: 14, startSprintOrdinal: 1, startDate: '2026-11-02' }),
  sprintPlan: { placements: [{ itemId: A, sprint: 1 }, { itemId: B, sprint: 2 }], capacities: {} },
});
const board = buildSprintBoard({
  plan,
  rows: [
    { id: A, title: 'Alpha', effortPoints: 8, included: true },
    { id: B, title: 'Beta', effortPoints: 14, included: true },
    { id: C, title: 'Gamma', effortPoints: 3, included: true },
  ],
  unlockEdges: [],
  asOfDate: '2026-11-05',
})!;

describe('sprintsForAffectedWork', () => {
  it('finds the sprint for a node and its child, and projects each upstream shift on its own', () => {
    const map = sprintsForAffectedWork({
      plan,
      board,
      nodes: [
        { id: A, parentId: null, endDate: '2026-11-12' },
        { id: A_CHILD, parentId: A, endDate: '2026-11-10' },
        { id: B, parentId: null, endDate: '2026-12-10' },
        { id: C, parentId: null, endDate: null },
        { id: LOOSE, parentId: null, endDate: '2026-12-01' },
      ],
      nodeIds: [A, A, A_CHILD, B, C, LOOSE],
    });
    expect(map.get(A)).toMatchObject({
      itemId: A,
      viaAncestor: false,
      span: { startSprint: 1, finishSprint: 1 },
      sprintEndDate: '2026-11-15',
      nodeEndDate: '2026-11-12',
    });
    // Two upstream moves flag Alpha (Nov 12, Sprint 1 ends Nov 15): +2 fits, +8 runs past.
    expect(projectAffectedWork(map.get(A)!, 2)).toEqual({ projectedEndDate: '2026-11-14', runsPast: false });
    expect(projectAffectedWork(map.get(A)!, 8)).toEqual({ projectedEndDate: '2026-11-20', runsPast: true });
    expect(map.get(A_CHILD)).toMatchObject({ itemId: A, itemTitle: 'Alpha', viaAncestor: true, sprintEndDate: '2026-11-15' });
    // Beta carries from Sprint 2 into Sprint 3 (ends Dec 13).
    expect(map.get(B)).toMatchObject({ span: { startSprint: 2, finishSprint: 3 }, sprintEndDate: '2026-12-13' });
    expect(projectAffectedWork(map.get(B)!, 3).runsPast).toBe(false);
    // Gamma is in the plan but not in a sprint: nothing to run past.
    expect(map.get(C)).toMatchObject({ span: null, heldReason: null, sprintEndDate: null });
    expect(projectAffectedWork(map.get(C)!, 30)).toEqual({ projectedEndDate: null, runsPast: false });
    expect(map.has(LOOSE)).toBe(false);
    expect(affectedWorkSprintNumbers(map.values())).toEqual([1, 2, 3]);
  });
});

describe('measuredShiftDays', () => {
  it('reads the shift from the dates a flag recorded, not its delta', () => {
    expect(measuredShiftDays('Shifted by +5 days (2026-11-02 → 2026-11-03)')).toBe(1);
    expect(measuredShiftDays('Shifted by -3 days (2026-11-10 → 2026-11-07)')).toBe(-3);
    expect(measuredShiftDays('Shifted by +40 days (2026-12-20 → 2027-01-29)')).toBe(40);
    expect(measuredShiftDays('Schedule updated (+5 days)')).toBeNull();
  });
});
