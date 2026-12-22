import { describe, expect, it } from 'vitest';
import type { WorkspaceThemeRow } from '../../../contracts/workspace-overview';
import { sortThemes } from './workspace-overview';

function theme(themeName: string, overrides: Partial<WorkspaceThemeRow> = {}): WorkspaceThemeRow {
  return {
    themeId: themeName,
    themeName,
    featureCount: 4,
    effortShare: null,
    spanShare: null,
    strategyShare: null,
    phase: null,
    spanStartDate: null,
    spanEndDate: null,
    coherenceState: 'clear',
    openFindingCount: 0,
    findingCounts: { orphan: 0, sequencing: 0, effort: 0 },
    statusCounts: { notStarted: 4, inProgress: 0, delivered: 0 },
    points: { done: 0, total: 0, unestimated: 0 },
    acceptanceCriteria: Object.freeze({ completed: 0, total: 0 }),
    features: [],
    ...overrides,
  };
}

const names = (rows: readonly WorkspaceThemeRow[]): string[] => rows.map((r) => r.themeName);

describe('sortThemes (overview column sort)', () => {
  const rows = [
    theme('Beta', { strategyShare: 20, spanStartDate: '2026-11-01', openFindingCount: 2 }),
    theme('alpha', { strategyShare: null, spanStartDate: '2026-10-01', openFindingCount: 0 }),
    theme('Gamma', { strategyShare: 35, spanStartDate: null, openFindingCount: 1 }),
  ];

  it('keeps the projection order with no sort', () => {
    expect(names(sortThemes(rows, null))).toEqual(['Beta', 'alpha', 'Gamma']);
  });

  it('sorts names case-insensitively in both directions', () => {
    expect(names(sortThemes(rows, { key: 'theme', direction: 'ascending' }))).toEqual(['alpha', 'Beta', 'Gamma']);
    expect(names(sortThemes(rows, { key: 'theme', direction: 'descending' }))).toEqual(['Gamma', 'Beta', 'alpha']);
  });

  it('puts missing values last whichever the direction', () => {
    expect(names(sortThemes(rows, { key: 'weight', direction: 'ascending' }))).toEqual(['Beta', 'Gamma', 'alpha']);
    expect(names(sortThemes(rows, { key: 'weight', direction: 'descending' }))).toEqual(['Gamma', 'Beta', 'alpha']);
    expect(names(sortThemes(rows, { key: 'window', direction: 'descending' }))).toEqual(['Beta', 'alpha', 'Gamma']);
  });

  it('sorts status by share delivered and points by share done', () => {
    const progress = [
      theme('Half', { featureCount: 2, statusCounts: { notStarted: 1, inProgress: 0, delivered: 1 }, points: { done: 5, total: 10, unestimated: 0 } }),
      theme('None', { featureCount: 0, statusCounts: { notStarted: 0, inProgress: 0, delivered: 0 } }),
      theme('All', { featureCount: 1, statusCounts: { notStarted: 0, inProgress: 0, delivered: 1 }, points: { done: 3, total: 3, unestimated: 0 } }),
    ];
    expect(names(sortThemes(progress, { key: 'status', direction: 'descending' }))).toEqual(['All', 'Half', 'None']);
    expect(names(sortThemes(progress, { key: 'points', direction: 'ascending' }))).toEqual(['Half', 'All', 'None']);
  });

  it('sorts risk by open finding count and never mutates its input', () => {
    const before = names(rows);
    expect(names(sortThemes(rows, { key: 'risk', direction: 'descending' }))).toEqual(['Beta', 'Gamma', 'alpha']);
    expect(names(rows)).toEqual(before);
  });
});
