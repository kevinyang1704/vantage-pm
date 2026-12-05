import { describe, expect, it } from 'vitest';
import { createForecastConfiguration, createForecastPlan } from '../../domain/forecast/forecast-plan.entity';
import { buildSprintBoard } from './sprint-board-projection';
import { buildForecastMilestones, type MilestoneGroup } from './forecast-milestones';

const P = '019ffe00-0000-7000-8000-0000000000f1';
const A = '019ffe00-0000-7000-8000-0000000000a1';
const B = '019ffe00-0000-7000-8000-0000000000b1';
const C = '019ffe00-0000-7000-8000-0000000000c1';
const D = '019ffe00-0000-7000-8000-0000000000d1';
const E = '019ffe00-0000-7000-8000-0000000000e1';

const rows = [
  { id: A, title: 'Alpha', effortPoints: 8, included: true },
  { id: B, title: 'Beta', effortPoints: 6, included: true },
  { id: C, title: 'Gamma', effortPoints: 5, included: true },
  { id: D, title: 'Delta', effortPoints: 3, included: true, deliveryStatus: 'delivered' as const },
  { id: E, title: 'Epsilon', effortPoints: 4, included: true },
];

const BETA: MilestoneGroup = { key: 'phase:Beta', name: 'Private beta', order: 1 };
const LAUNCH: MilestoneGroup = { key: 'phase:Launch', name: 'Public launch', order: 2 };
const groupOf = (id: string): MilestoneGroup | null =>
  id === A || id === B || id === D ? BETA : id === C ? LAUNCH : null;

function boardWith(placements: readonly { itemId: string; sprint: number }[]) {
  const plan = createForecastPlan({
    projectId: P,
    selectedFeatureIds: [A, B, C, D, E],
    configuration: createForecastConfiguration({ pointsPerSprint: 10, sprintLengthDays: 14, startSprintOrdinal: 1, startDate: '2026-11-02' }),
    sprintPlan: { placements, capacities: {} },
  });
  return buildSprintBoard({ plan, rows, unlockEdges: [], asOfDate: '2026-11-05' })!;
}

describe('buildForecastMilestones', () => {
  it('dates each milestone by the end of the sprint its last scheduled item finishes in', () => {
    const milestones = buildForecastMilestones(
      boardWith([
        { itemId: A, sprint: 1 },
        { itemId: B, sprint: 2 },
        { itemId: C, sprint: 3 },
      ]),
      groupOf,
    );
    expect(milestones.map((m) => m.name)).toEqual(['Private beta', 'Public launch', 'No phase']);
    const [beta, launch] = milestones;
    expect(beta).toMatchObject({
      shipSprint: 2,
      shipDate: '2026-11-29',
      shipDateLabel: 'Nov 29',
      sprints: [1, 2],
      delivered: 1,
      scheduled: 2,
      unscheduled: 0,
      state: 'scheduled',
    });
    expect(beta.items.map((card) => card.id)).toEqual([A, B, D]);
    expect(launch).toMatchObject({ shipSprint: 3, shipDate: '2026-12-13', state: 'scheduled' });
  });

  it('says when part of a milestone is not in a sprint, and when none of it is', () => {
    const milestones = buildForecastMilestones(boardWith([{ itemId: A, sprint: 1 }]), groupOf);
    const beta = milestones.find((m) => m.key === BETA.key)!;
    expect(beta).toMatchObject({ shipSprint: 1, scheduled: 1, unscheduled: 1, state: 'partly-scheduled' });
    const launch = milestones.find((m) => m.key === LAUNCH.key)!;
    expect(launch).toMatchObject({ shipSprint: null, shipDate: null, shipDateLabel: null, state: 'unscheduled' });
    // Items without a group land in "No phase", last.
    expect(milestones[milestones.length - 1]).toMatchObject({ name: 'No phase', state: 'unscheduled' });
  });

  it('orders groups with the same order by their best-ranked item', () => {
    const theme = (name: string): MilestoneGroup => ({ key: `group:${name}`, name, order: 0 });
    const byTheme = (id: string): MilestoneGroup => (id === A || id === C ? theme('Zulu') : theme('Alpha theme'));
    const milestones = buildForecastMilestones(boardWith([]), byTheme);
    // A (rank 1) is in Zulu, so Zulu comes first despite its name.
    expect(milestones.map((m) => m.name)).toEqual(['Zulu', 'Alpha theme']);
  });
});
