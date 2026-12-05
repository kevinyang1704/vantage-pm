import { describe, expect, it } from 'vitest';
import { createForecastConfiguration, createForecastPlan } from '../../domain/forecast/forecast-plan.entity';
import { buildSprintBoard } from './sprint-board-projection';
import {
  addEngineersScenario,
  buildPriorityTree,
  pointsPerEngineer,
  PRIORITY_TOP,
  repackSprintPlan,
  reprioritizeScenario,
  type PriorityAncestor,
} from './sprint-scenarios';

const P = '019ffe00-0000-7000-8000-0000000000f1';
const A = '019ffe00-0000-7000-8000-0000000000a1';
const B = '019ffe00-0000-7000-8000-0000000000b1';
const C = '019ffe00-0000-7000-8000-0000000000c1';
const D = '019ffe00-0000-7000-8000-0000000000d1';
const E = '019ffe00-0000-7000-8000-0000000000e1';

const rows = [
  { id: A, title: 'Alpha', effortPoints: 8, included: true },
  { id: B, title: 'Beta', effortPoints: 8, included: true },
  { id: C, title: 'Gamma', effortPoints: 8, included: true },
  { id: D, title: 'Delta', effortPoints: 8, included: true },
  { id: E, title: 'Epsilon', effortPoints: 5, included: true },
];

function board(placements: readonly { itemId: string; sprint: number }[], edges: { sourceNodeId: string; targetNodeId: string }[] = []) {
  const plan = createForecastPlan({
    projectId: P,
    selectedFeatureIds: [A, B, C, D, E],
    configuration: createForecastConfiguration({ pointsPerSprint: 10, sprintLengthDays: 14, startSprintOrdinal: 1, startDate: '2026-11-02' }),
    sprintPlan: { placements, capacities: {} },
  });
  return buildSprintBoard({ plan, rows, unlockEdges: edges, asOfDate: '2026-11-05' })!;
}

const sprintOf = (plan: { placements: readonly { itemId: string; sprint: number }[] }, id: string) =>
  plan.placements.find((p) => p.itemId === id)?.sprint;

/** The sprint each item finishes in under a scenario's plan (what the dates follow). */
function finishes(result: { sprintPlan: { placements: readonly { itemId: string; sprint: number }[] } }, edges: { sourceNodeId: string; targetNodeId: string }[] = []) {
  const after = board(result.sprintPlan.placements, edges);
  return (id: string) => after.cards.get(id)?.finishSprint ?? null;
}

describe('addEngineersScenario', () => {
  // One 8-point item per sprint at 10 points: four sprints of work.
  const today = board([
    { itemId: A, sprint: 1 },
    { itemId: B, sprint: 2 },
    { itemId: C, sprint: 3 },
    { itemId: D, sprint: 4 },
  ]);

  it('raises the team capacity from a sprint on and packs later work into the room', () => {
    const result = addEngineersScenario(today, { engineers: 1, pointsPerEngineer: 6, fromSprint: 2 })!;
    expect(result.teamCapacity).toBe(16);
    // Sprint 1 keeps today's 10 points; sprints 2+ have 16, so two 8s fit in one.
    expect(result.sprintPlan.capacities).toEqual({ '1': 10 });
    expect(sprintOf(result.sprintPlan, A)).toBe(1);
    expect(sprintOf(result.sprintPlan, B)).toBe(2);
    expect(sprintOf(result.sprintPlan, C)).toBe(2);
    expect(sprintOf(result.sprintPlan, D)).toBe(3);
    expect(result.moved).toEqual([C, D]);
    // Backlog work stays in the Backlog.
    expect(sprintOf(result.sprintPlan, E)).toBeUndefined();
  });

  it('never moves work before the sprint the new people start in, and keeps dependencies in order', () => {
    const chained = board(
      [
        { itemId: A, sprint: 1 },
        { itemId: B, sprint: 2 },
        { itemId: C, sprint: 3 },
        { itemId: D, sprint: 4 },
      ],
      [{ sourceNodeId: C, targetNodeId: D }],
    );
    const result = addEngineersScenario(chained, { engineers: 2, pointsPerEngineer: 6, fromSprint: 3 })!;
    expect(sprintOf(result.sprintPlan, A)).toBe(1);
    expect(sprintOf(result.sprintPlan, B)).toBe(2);
    expect(sprintOf(result.sprintPlan, C)).toBe(3);
    // D waits for C, which finishes in Sprint 3: it cannot share Sprint 3.
    expect(sprintOf(result.sprintPlan, D)).toBe(4);
    expect(result.sprintPlan.capacities).toEqual({ '1': 10, '2': 10 });
  });

  it('adds nothing for zero engineers', () => {
    const result = addEngineersScenario(today, { engineers: 0, pointsPerEngineer: 6, fromSprint: 1 })!;
    expect(result.teamCapacity).toBe(10);
    expect(result.moved).toEqual([]);
  });
});

describe('repackSprintPlan', () => {
  it('follows a given order for the work that moves', () => {
    const today = board([
      { itemId: A, sprint: 1 },
      { itemId: B, sprint: 2 },
      { itemId: C, sprint: 3 },
    ]);
    // Put C first.
    const first = (id: string) => (id === C ? 0 : 1);
    const result = repackSprintPlan(today.input, {
      teamCapacity: 10,
      capacities: {},
      keep: () => false,
      order: (a, b) => first(a) - first(b),
    })!;
    const finish = finishes(result);
    expect([C, A, B].map(finish)).toEqual([1, 2, 3]);
  });
});

describe('pointsPerEngineer', () => {
  it('divides the team capacity by the roster, counting part-time people by weight', () => {
    expect(pointsPerEngineer(24, [100, 100, 100, 50])).toBe(7);
    expect(pointsPerEngineer(24, [])).toBeNull();
  });
});

describe('reprioritizeScenario', () => {
  const V: PriorityAncestor = { id: 'v', title: 'Vision', nodeType: 'Vision' };
  const T1: PriorityAncestor = { id: 't1', title: 'Onboarding', nodeType: 'Theme' };
  const T2: PriorityAncestor = { id: 't2', title: 'Trading', nodeType: 'Theme' };
  const ancestorsOf = (id: string): readonly PriorityAncestor[] => (id === A || id === B ? [V, T1] : [V, T2]);
  const planned = [
    { itemId: A, sprint: 1 },
    { itemId: B, sprint: 2 },
    { itemId: C, sprint: 3 },
    { itemId: D, sprint: 4 },
  ];

  it('lists the groups holding planned work in today\'s order', () => {
    const tree = buildPriorityTree(board(planned), ancestorsOf);
    expect(tree.roots).toEqual(['v']);
    expect(tree.nodes.get('v')).toMatchObject({ children: ['t1', 't2'], itemCount: 4 });
    expect(tree.nodes.get('t2')).toMatchObject({ title: 'Trading', itemCount: 2, children: [] });
  });

  it('packs the group put first ahead of the rest', () => {
    const result = reprioritizeScenario(board(planned), ancestorsOf, new Map([['v', ['t2', 't1']]]))!;
    expect([C, D, A, B].map(finishes(result))).toEqual([1, 2, 3, 4]);
    // Today's order is a no-op.
    const same = reprioritizeScenario(board(planned), ancestorsOf, new Map([[PRIORITY_TOP, ['v']]]))!;
    expect(same.moved).toEqual([]);
  });

  it('keeps today\'s interleaved order when a level is put back the way it was', () => {
    const interleaved = board([
      { itemId: A, sprint: 1 },
      { itemId: C, sprint: 2 },
      { itemId: B, sprint: 3 },
      { itemId: D, sprint: 4 },
    ]);
    const result = reprioritizeScenario(interleaved, ancestorsOf, new Map([['v', ['t1', 't2']]]))!;
    expect(result.moved).toEqual([]);
  });

  it('moves a dependency up just enough', () => {
    const withDependency = board(planned, [{ sourceNodeId: B, targetNodeId: D }]);
    const result = reprioritizeScenario(withDependency, ancestorsOf, new Map([['v', ['t2', 't1']]]))!;
    // C first; D needs B, so B comes before D even though Onboarding is now last.
    expect([C, B, D, A].map(finishes(result, [{ sourceNodeId: B, targetNodeId: D }]))).toEqual([1, 2, 3, 4]);
  });

  it('leaves started work where it is', () => {
    const plan = createForecastPlan({
      projectId: P,
      selectedFeatureIds: [A, B, C, D, E],
      configuration: createForecastConfiguration({ pointsPerSprint: 10, sprintLengthDays: 14, startSprintOrdinal: 1, startDate: '2026-11-02' }),
      sprintPlan: { placements: planned, capacities: {} },
    });
    const started = rows.map((row) => (row.id === B ? { ...row, deliveryStatus: 'in_progress' as const } : row));
    const withStarted = buildSprintBoard({ plan, rows: started, unlockEdges: [], asOfDate: '2026-11-05' })!;
    const result = reprioritizeScenario(withStarted, ancestorsOf, new Map([['v', ['t2', 't1']]]))!;
    // B was started: it keeps its sprint exactly.
    expect(sprintOf(result.sprintPlan, B)).toBe(2);
    const after = buildSprintBoard({ plan: createForecastPlan({ ...plan, sprintPlan: result.sprintPlan }), rows: started, unlockEdges: [], asOfDate: '2026-11-05' })!;
    expect([C, B, D, A].map((id) => after.cards.get(id)?.finishSprint)).toEqual([1, 2, 3, 4]);
  });
});
