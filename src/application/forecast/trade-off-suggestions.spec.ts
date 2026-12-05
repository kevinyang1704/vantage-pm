import { describe, expect, it } from 'vitest';
import { createForecastConfiguration, createForecastPlan } from '../../domain/forecast/forecast-plan.entity';
import type { ForecastResult } from '../../domain/forecast/forecast-result';
import { suggestTradeOffs } from './trade-off-suggestions';

const PROJECT_ID = '019ffe00-0000-7000-8000-000000000001';
const A = '019ffe00-0000-7000-8000-000000000002';
const B = '019ffe00-0000-7000-8000-000000000003';
const C = '019ffe00-0000-7000-8000-000000000004';

const rows = [
  { id: A, title: 'Social login' },
  { id: B, title: 'Email and password' },
  { id: C, title: 'Saved cards' },
];

const plan = createForecastPlan({
  projectId: PROJECT_ID,
  selectedFeatureIds: [A, B, C],
  configuration: createForecastConfiguration({
    pointsPerSprint: 18,
    sprintLengthDays: 14,
    startSprintOrdinal: 26,
    startDate: '2026-10-26',
  }),
});

const result: ForecastResult = {
  state: 'ready',
  projectId: PROJECT_ID,
  projectRevision: 1,
  policyVersion: 'shared-capacity-v1',
  materialFingerprint: 'fp',
  coverage: {
    selectedCount: 3,
    estimatedCount: 3,
    ratio: { numerator: 1, denominator: 1 },
  },
  totalKnownPoints: 30,
  arithmetic: {
    totalPoints: 30,
    pointsPerSprint: 18,
    requiredSprints: { numerator: 5, denominator: 3 },
    occupiedSprints: 2,
    completionSprint: 27,
    completionDate: '2026-11-08',
    sprintLengthDays: 14,
    startSprintOrdinal: 26,
    startDate: '2026-10-26',
  },
  assumptions: {
    policyVersion: 'shared-capacity-v1',
    cadence: 'fixed-contiguous',
    groupingPremise: 'sequential-only',
    rounding: 'ceil-once',
  },
  issues: [],
  allocation: { timelines: [], events: [] },
};

describe('suggestTradeOffs', () => {
  it('suggests a capacity step in shared mode', () => {
    const suggestions = suggestTradeOffs({ plan, result, rows });
    const capacity = suggestions.find((suggestion) => suggestion.key === 'capacity');
    expect(capacity?.patch).toEqual({ pointsPerSprint: 24 });
    expect(capacity?.apply).toBe('capacity');
  });

  it('suggests cutting the last two features', () => {
    const suggestions = suggestTradeOffs({ plan, result, rows });
    const scope = suggestions.find((suggestion) => suggestion.key === 'scope');
    expect(scope?.patch).toEqual({ orderedScope: [A] });
    expect(scope?.detail).toContain('Email and password');
    expect(scope?.apply).toBe('none');
  });

  it('suggests the first adjacent pair for parallel work', () => {
    const suggestions = suggestTradeOffs({ plan, result, rows });
    const parallel = suggestions.find((suggestion) => suggestion.key === 'parallel');
    expect(parallel?.patch).toEqual({ parallelGroups: [{ featureIds: [A, B] }] });
    expect(parallel?.apply).toBe('groups');
  });

  it('does not suggest capacity in staffed mode', () => {
    const staffed = createForecastPlan({
      ...plan,
      policyVersion: 'staffed-capacity-v1',
    });
    const suggestions = suggestTradeOffs({ plan: staffed, result, rows });
    expect(suggestions.some((suggestion) => suggestion.key === 'capacity')).toBe(false);
  });

  it('does not suggest a pair that would touch an existing group', () => {
    const grouped = createForecastPlan({
      ...plan,
      parallelGroups: [{ featureIds: [A, B] }],
    });
    const suggestions = suggestTradeOffs({ plan: grouped, result, rows });
    expect(suggestions.some((suggestion) => suggestion.key === 'parallel')).toBe(false);
  });

  it('returns no suggestions without a settled result', () => {
    expect(suggestTradeOffs({ plan, result: { ...result, state: 'incomplete' }, rows })).toEqual([]);
    expect(suggestTradeOffs({ plan: null, result, rows })).toEqual([]);
  });
});
