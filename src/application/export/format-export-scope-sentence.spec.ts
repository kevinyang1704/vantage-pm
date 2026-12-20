import { describe, expect, it } from 'vitest';
import { createNode, type Node } from '../../domain/tree/node.entity';
import type { ForecastSummaryScope, OverviewScope, ViewScope } from '../../contracts/view-scope';
import type { WorkspaceProjectRow } from '../../contracts/workspace-overview';
import type { ForecastNodeLevel } from '../../domain/forecast/forecast-plan.entity';
import {
  appendDocxPreviewToSentence,
  formatDocxPreviewSegments,
  formatExportScopeSentence,
  formatForecastSummaryScopeSegments,
} from './format-export-scope-sentence';
import { applyDocxOptionsToPreview, type DocxExportPreviewSummary, type DocxProjectionCounts } from './project-document';

const P = '019ffe00-0000-7000-8000-000000000001';

function node(id: string, nodeType: Node['nodeType']): Node {
  return createNode({ id, projectId: P, parentId: null, title: id, position: 1n, nodeType });
}

const nodes: readonly Node[] = [
  node('019ffe00-0000-7000-8000-000000000010', 'Theme'),
  node('019ffe00-0000-7000-8000-000000000011', 'Theme'),
  node('019ffe00-0000-7000-8000-000000000020', 'Feature'),
  node('019ffe00-0000-7000-8000-000000000021', 'Feature'),
  node('019ffe00-0000-7000-8000-000000000022', 'Feature'),
];

const themeIds = ['019ffe00-0000-7000-8000-000000000010', '019ffe00-0000-7000-8000-000000000011'];
const featureIds = ['019ffe00-0000-7000-8000-000000000020', '019ffe00-0000-7000-8000-000000000021', '019ffe00-0000-7000-8000-000000000022'];

describe('formatExportScopeSentence (Story 8.1 Task 5)', () => {
  it('formats a Gantt scope with date window and undated exclusion (worked example pattern)', () => {
    const scope: ViewScope = {
      kind: 'GanttVisible',
      projectId: P,
      projectRevision: 1,
      window: { dateWindowStart: '2026-01-01', dateWindowEnd: '2026-12-31', granularity: 'month' },
      orderedNodeIds: [...themeIds, ...featureIds],
      undatedCount: 6,
      outOfWindowCount: 0,
      collapsedCount: 0,
    };
    expect(formatExportScopeSentence(scope, nodes)).toBe('2 themes · 3 features · 1 Jan 2026 – 31 Dec 2026 · 6 undated excluded');
  });

  it('omits the undated-excluded segment when undatedCount is zero', () => {
    const scope: ViewScope = {
      kind: 'GanttVisible',
      projectId: P,
      projectRevision: 1,
      window: { dateWindowStart: '2026-01-01', dateWindowEnd: '2026-12-31', granularity: 'month' },
      orderedNodeIds: [...themeIds, ...featureIds],
      undatedCount: 0,
      outOfWindowCount: 0,
      collapsedCount: 0,
    };
    expect(formatExportScopeSentence(scope, nodes)).toBe('2 themes · 3 features · 1 Jan 2026 – 31 Dec 2026');
  });

  it('omits the date-window segment for an Outline scope and surfaces exclusions', () => {
    const scope: ViewScope = {
      kind: 'OutlineVisible',
      projectId: P,
      projectRevision: 1,
      zoomRootId: null,
      orderedNodeIds: [...themeIds, ...featureIds],
      excluded: [
        { nodeId: '019ffe00-0000-7000-8000-000000000030', title: 'hidden', reason: 'collapsed' },
        { nodeId: '019ffe00-0000-7000-8000-000000000031', title: 'outside', reason: 'zoom-out-of-scope' },
      ],
    };
    expect(formatExportScopeSentence(scope, nodes)).toBe('2 themes · 3 features · 2 excluded');
  });

  it('omits the exclusion segment for an Outline scope with no exclusions', () => {
    const scope: ViewScope = {
      kind: 'OutlineVisible',
      projectId: P,
      projectRevision: 1,
      zoomRootId: null,
      orderedNodeIds: [...themeIds, ...featureIds],
      excluded: [],
    };
    expect(formatExportScopeSentence(scope, nodes)).toBe('2 themes · 3 features');
  });

  it('renders a Visual scope with no exclusion or date segment at all', () => {
    const scope: ViewScope = {
      kind: 'VisualFocus',
      projectId: P,
      projectRevision: 1,
      themeId: themeIds[0],
      orderedNodeIds: [themeIds[0], ...featureIds],
      nodeCount: 4,
      degraded: false,
    };
    expect(formatExportScopeSentence(scope, nodes)).toBe('1 theme · 3 features');
  });

  it('uses singular forms for a single theme and single feature', () => {
    const scope: ViewScope = {
      kind: 'VisualFocus',
      projectId: P,
      projectRevision: 1,
      themeId: themeIds[0],
      orderedNodeIds: [themeIds[0], featureIds[0]],
      nodeCount: 2,
      degraded: false,
    };
    expect(formatExportScopeSentence(scope, nodes)).toBe('1 theme · 1 feature');
  });
});

describe('Word preview segments (FP-99046823)', () => {
  function counts(briefs: number, items: number, criteria: number, questions: number): DocxProjectionCounts {
    return {
      sectionCount: 5,
      sectionBriefCount: briefs,
      criterionBriefCount: 0,
      briefItemCount: briefs,
      itemsWithCriteriaCount: items,
      acceptanceCriteriaCount: criteria,
      openQuestionItemCount: questions > 0 ? 1 : 0,
      openQuestionCount: questions,
    };
  }
  const outline: ViewScope = {
    kind: 'OutlineVisible', projectId: P, projectRevision: 1, zoomRootId: null,
    orderedNodeIds: [...themeIds, ...featureIds], excluded: [],
  };
  const gantt: ViewScope = {
    kind: 'GanttVisible', projectId: P, projectRevision: 1,
    window: { dateWindowStart: '2026-01-01', dateWindowEnd: '2026-12-31', granularity: 'month' },
    orderedNodeIds: [...themeIds, ...featureIds], undatedCount: 0, outOfWindowCount: 0, collapsedCount: 0,
  };
  const visual: ViewScope = {
    kind: 'VisualFocus', projectId: P, projectRevision: 1, themeId: themeIds[0],
    orderedNodeIds: [themeIds[0], ...featureIds], nodeCount: 4, degraded: false,
  };

  it('formats zero counts', () => {
    expect(formatDocxPreviewSegments(applyDocxOptionsToPreview(counts(0, 0, 0, 0)))).toEqual([
      '0 briefs', '0 items with acceptance criteria (0)', '0 open questions',
    ]);
  });

  it('formats singular counts on an Outline scope', () => {
    expect(formatExportScopeSentence(outline, nodes, applyDocxOptionsToPreview(counts(1, 1, 1, 1)))).toBe(
      '2 themes · 3 features · 1 brief · 1 item with acceptance criteria (1) · 1 open question',
    );
  });

  it('formats plural counts on a Gantt scope', () => {
    expect(formatExportScopeSentence(gantt, nodes, applyDocxOptionsToPreview(counts(4, 2, 5, 3)))).toBe(
      '2 themes · 3 features · 1 Jan 2026 – 31 Dec 2026 · 4 briefs · 2 items with acceptance criteria (5) · 3 open questions',
    );
  });

  it('reports toggled-off briefs and questions as zero on a Visual scope', () => {
    const summary = applyDocxOptionsToPreview(counts(4, 2, 5, 3), { includeBriefs: false, includeOpenQuestions: false });
    expect(formatExportScopeSentence(visual, nodes, summary)).toBe(
      '1 theme · 3 features · 0 briefs · 2 items with acceptance criteria (5) · 0 open questions',
    );
  });

  it('formats standalone-only, mixed and zero standalone criteria segments', () => {
    const withStandalone = (items: number, criteria: number, standalone: number): DocxExportPreviewSummary =>
      applyDocxOptionsToPreview({ ...counts(2, items, criteria, 0), standaloneCriteriaCount: standalone });

    expect(formatDocxPreviewSegments(withStandalone(0, 1, 1))[1]).toBe('1 standalone acceptance criterion');
    expect(formatDocxPreviewSegments(withStandalone(0, 2, 2))[1]).toBe('2 standalone acceptance criteria');
    expect(formatDocxPreviewSegments(withStandalone(1, 3, 2))[1]).toBe('1 item with acceptance criteria (3, 2 standalone)');
    expect(formatDocxPreviewSegments(withStandalone(2, 5, 3))[1]).toBe('2 items with acceptance criteria (5, 3 standalone)');
    // Zero standalone keeps the existing wording verbatim.
    expect(formatDocxPreviewSegments(withStandalone(0, 1, 0))[1]).toBe('0 items with acceptance criteria (1)');
    expect(formatDocxPreviewSegments(withStandalone(2, 5, 0))[1]).toBe('2 items with acceptance criteria (5)');
  });

  it('appends standalone criteria to a full scope sentence', () => {
    const summary = applyDocxOptionsToPreview({ ...counts(1, 0, 2, 0), standaloneCriteriaCount: 2 });
    expect(formatExportScopeSentence(gantt, nodes, summary)).toBe(
      '2 themes · 3 features · 1 Jan 2026 – 31 Dec 2026 · 1 brief · 2 standalone acceptance criteria · 0 open questions',
    );
  });

  it('appendDocxPreviewToSentence appends to any base sentence; no summary leaves it unchanged', () => {
    expect(appendDocxPreviewToSentence('base', applyDocxOptionsToPreview(counts(2, 0, 0, 1)))).toBe(
      'base · 2 briefs · 0 items with acceptance criteria (0) · 1 open question',
    );
    expect(formatExportScopeSentence(outline, nodes)).toBe('2 themes · 3 features');
  });
});


describe('ForecastSummary scope sentence (FP-68a77f18)', () => {
  function forecastScope(overrides: Partial<ForecastSummaryScope> = {}): ForecastSummaryScope {
    const planningLevel: ForecastNodeLevel = overrides.planningLevel ?? 'Feature';
    return {
      kind: 'ForecastSummary',
      projectId: P,
      projectRevision: 1,
      planningLevel,
      orderedNodeIds: overrides.orderedNodeIds ?? featureIds.slice(0, 1),
      plan: { planningLevel } as ForecastSummaryScope['plan'],
      result: {} as ForecastSummaryScope['result'],
      milestones: overrides.milestones ?? [],
      blockedItemIds: overrides.blockedItemIds ?? [],
      blockedItemTitles: overrides.blockedItemTitles ?? [],
      unestimatedCount: overrides.unestimatedCount ?? 0,
      ...overrides,
    };
  }

  const milestone = { sprint: 1 } as ForecastSummaryScope['milestones'][number];

  it('formats a Feature scope with one item and one milestone', () => {
    const scope = forecastScope({ milestones: [milestone] });
    expect(formatExportScopeSentence(scope, nodes)).toBe('1 feature · 1 delivery milestone');
  });

  it('formats Component and Theme planning levels with plural counts', () => {
    const component = forecastScope({
      planningLevel: 'Component',
      orderedNodeIds: [...featureIds],
      milestones: [milestone, milestone],
    });
    expect(formatExportScopeSentence(component, nodes)).toBe('3 components · 2 delivery milestones');

    const theme = forecastScope({
      planningLevel: 'Theme',
      orderedNodeIds: [...themeIds],
      milestones: [milestone, milestone, milestone],
    });
    expect(formatExportScopeSentence(theme, nodes)).toBe('2 themes · 3 delivery milestones');
  });

  it('appends conditional blockers only when present', () => {
    const none = forecastScope({ milestones: [milestone] });
    expect(formatForecastSummaryScopeSegments(none)).toEqual(['1 feature', '1 delivery milestone']);

    const one = forecastScope({
      milestones: [milestone],
      blockedItemIds: [featureIds[0]],
      blockedItemTitles: ['Feature one'],
    });
    expect(formatExportScopeSentence(one, nodes)).toBe(
      '1 feature · 1 delivery milestone · 1 conditional blocker',
    );

    const many = forecastScope({
      milestones: [milestone],
      blockedItemIds: [featureIds[0], featureIds[1]],
      blockedItemTitles: ['Feature one', 'Feature two'],
    });
    expect(formatExportScopeSentence(many, nodes)).toBe(
      '1 feature · 1 delivery milestone · 2 conditional blockers',
    );
  });

  it('appends unestimated exclusions only when greater than zero', () => {
    const withExclusions = forecastScope({ milestones: [milestone], unestimatedCount: 4 });
    expect(formatExportScopeSentence(withExclusions, nodes)).toBe(
      '1 feature · 1 delivery milestone · 4 unestimated excluded',
    );

    const zero = forecastScope({ milestones: [milestone], unestimatedCount: 0 });
    expect(formatExportScopeSentence(zero, nodes)).toBe('1 feature · 1 delivery milestone');
  });
});

/** Minimal frozen Overview project row: only the fields the sentence reads. */
function overviewScope(overrides: Partial<{ undated: number; invalid: number; unestimated: number; unattributed: number }> = {}): OverviewScope {
  const project = Object.freeze({
    projectId: P,
    projectName: 'Alpha Programme',
    projectRevision: 3,
    nodeCount: 4,
    phaseCount: 0,
    featureCount: 2,
    statusCounts: Object.freeze({ notStarted: 2, inProgress: 0, delivered: 0 }),
    points: Object.freeze({ done: 0, total: 0, unestimated: 2 }),
    unattributedFeatureCount: overrides.unattributed ?? 0,
    openFindingCount: 0,
    coverage: Object.freeze({
      weightCoveragePercentage: 0,
      effortCoveragePercentage: 0,
      scheduleCoveragePercentage: 0,
    }),
    themes: Object.freeze([
      Object.freeze({ themeId: themeIds[0] }),
      Object.freeze({ themeId: themeIds[1] }),
    ]),
  }) as unknown as WorkspaceProjectRow;
  return Object.freeze({
    kind: 'Overview',
    projectId: P,
    projectRevision: 3,
    orderedNodeIds: Object.freeze([]),
    project,
    undatedThemeCount: overrides.undated ?? 0,
    invalidScheduleThemeCount: overrides.invalid ?? 0,
    unestimatedFeatureCount: overrides.unestimated ?? 0,
  });
}

describe('formatExportScopeSentence — Overview scope', () => {
  it('names the project, included rows and every non-zero calculation-qualified exclusion', () => {
    const scope = overviewScope({ undated: 2, invalid: 1, unestimated: 2, unattributed: 1 });
    expect(formatExportScopeSentence(scope, nodes)).toBe(
      'Overview: Alpha Programme · 2 themes · 2 features · 2 undated excluded from timeline'
        + ' · 1 invalid schedule excluded from timeline · 2 unestimated excluded from points'
        + ' · 1 without a theme excluded from theme rows',
    );
  });

  it('omits every exclusion segment when the counts are zero', () => {
    expect(formatExportScopeSentence(overviewScope(), nodes)).toBe('Overview: Alpha Programme · 2 themes · 2 features');
  });

  it('uses singular nouns for one theme and one feature', () => {
    const scope = overviewScope();
    const single = Object.freeze({
      ...scope,
      project: Object.freeze({ ...scope.project, featureCount: 1, themes: Object.freeze([scope.project.themes[0]]) }),
    }) as OverviewScope;
    expect(formatExportScopeSentence(single, nodes)).toBe('Overview: Alpha Programme · 1 theme · 1 feature');
  });

  it('appends the Word summary only when one is explicitly passed', () => {
    const summary = applyDocxOptionsToPreview({
      sectionCount: 0,
      sectionBriefCount: 0,
      criterionBriefCount: 0,
      briefItemCount: 0,
      itemsWithCriteriaCount: 0,
      acceptanceCriteriaCount: 0,
      openQuestionItemCount: 0,
      openQuestionCount: 0,
    });
    expect(formatExportScopeSentence(overviewScope(), nodes, summary)).toBe(
      'Overview: Alpha Programme · 2 themes · 2 features · 0 briefs · 0 items with acceptance criteria (0) · 0 open questions',
    );
  });

  it('states each exclusion by calculation without implying the rows were dropped', () => {
    // Only undated/unestimated/unattributed: the rollup tables still list every
    // theme and total, so the sentence must qualify, not remove.
    const sentence = formatExportScopeSentence(overviewScope({ undated: 2, unestimated: 2, unattributed: 1 }), nodes);
    expect(sentence).toContain('2 themes · 2 features');
    expect(sentence).toContain('2 undated excluded from timeline');
    expect(sentence).toContain('2 unestimated excluded from points');
    expect(sentence).toContain('1 without a theme excluded from theme rows');
    expect(sentence).not.toContain('invalid schedule');
    // Nothing suggests the rows left the rollups: every note is qualified by
    // its calculation, never by a bare "excluded" segment.
    expect(sentence).not.toMatch(/ \d+ excluded(?! from)/);
  });
});
