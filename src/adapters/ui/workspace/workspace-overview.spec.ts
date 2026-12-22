/**
 * Workspace overview acceptance-criteria readiness (FP-ca922b82).
 *
 * Vitest runs in Node without a DOM, so the overview is rendered with
 * `renderToString` and its markup contract is asserted: every project card and
 * theme row states how many acceptance criteria are complete, the visible
 * abbreviation is paired with a spoken phrase (`pm-workspace-sr-only`) so a
 * screen reader announces it once, and a project with no criteria says so
 * honestly instead of faking a figure.
 */

import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { WorkspaceOverview } from './workspace-overview';
import type {
  WorkspaceOverviewProjection,
  WorkspaceProjectRow,
  WorkspaceThemeRow,
} from '../../../contracts/workspace-overview';
import { createNode } from '../../../domain/tree/node.entity';
import { projectWorkspaceProjectRow } from '../../../application/workspace/workspace-overview.projection';

const P1 = '019ffe00-0000-7000-8000-000000000001';
const V1 = '019ffe00-0000-7000-8000-000000000010';
const T1 = '019ffe00-0000-7000-8000-000000000020';
const F1 = '019ffe00-0000-7000-8000-000000000030';
const F2 = '019ffe00-0000-7000-8000-000000000031';
const AC1 = '019ffe00-0000-7000-8000-000000000040';
const AC2 = '019ffe00-0000-7000-8000-000000000041';
const AC3 = '019ffe00-0000-7000-8000-000000000042';
const AC4 = '019ffe00-0000-7000-8000-000000000043';
const TODAY = '2026-09-26';

const noop = (): void => undefined;

function theme(themeId: string, overrides: Partial<WorkspaceThemeRow> = {}): WorkspaceThemeRow {
  return Object.freeze({
    themeId,
    themeName: `Theme ${themeId}`,
    featureCount: 1,
    effortShare: null,
    spanShare: null,
    strategyShare: null,
    phase: null,
    spanStartDate: null,
    spanEndDate: null,
    coherenceState: 'clear' as const,
    openFindingCount: 0,
    findingCounts: Object.freeze({ orphan: 0, sequencing: 0, effort: 0 }),
    statusCounts: Object.freeze({ notStarted: 1, inProgress: 0, delivered: 0 }),
    points: Object.freeze({ done: 0, total: 0, unestimated: 1 }),
    acceptanceCriteria: Object.freeze({ completed: 0, total: 0 }),
    features: Object.freeze([]),
    ...overrides,
  });
}

function project(overrides: Partial<WorkspaceProjectRow> = {}): WorkspaceProjectRow {
  return Object.freeze({
    projectId: P1,
    projectName: 'Alpha',
    projectRevision: 1,
    nodeCount: 3,
    phaseCount: 0,
    featureCount: 1,
    statusCounts: Object.freeze({ notStarted: 1, inProgress: 0, delivered: 0 }),
    points: Object.freeze({ done: 0, total: 0, unestimated: 1 }),
    acceptanceCriteria: Object.freeze({ completed: 0, total: 0 }),
    unattributedFeatureCount: 0,
    openFindingCount: 0,
    coverage: Object.freeze({
      weightCoveragePercentage: 0,
      effortCoveragePercentage: 0,
      scheduleCoveragePercentage: 0,
    }),
    themes: Object.freeze([]),
    ...overrides,
  });
}

function render(rows: readonly WorkspaceProjectRow[]): string {
  const overview: WorkspaceOverviewProjection = Object.freeze({
    revisionVector: Object.freeze(
      rows.map((row) => Object.freeze({ projectId: row.projectId, projectRevision: row.projectRevision })),
    ),
    projects: Object.freeze(rows),
    limitWarning: null,
  });
  return renderToString(
    createElement(WorkspaceOverview, {
      overview,
      onCreateProject: noop,
      onRenameProject: noop,
      onDeleteProject: noop,
      onOpenTheme: noop,
      onOpenGantt: noop,
      onOpenFeature: noop,
      todayIso: TODAY,
    }),
  );
}

/** The project card summary element, so badge assertions never see theme rows. */
function summaryOf(html: string): string {
  const match = html.match(/<p class="pm-project-card-summary">[\s\S]*?<\/p>/);
  expect(match, 'expected a project card summary').not.toBeNull();
  return match![0];
}

function rowOf(html: string, themeId: string): string {
  const match = html.match(
    new RegExp(`<tr class="pm-theme-row" data-theme-id="${themeId}">[\\s\\S]*?</tr>`),
  );
  expect(match, `expected a theme row for ${themeId}`).not.toBeNull();
  return match![0];
}

describe('workspace overview acceptance-criteria rendering (FP-ca922b82)', () => {
  it('shows a partial summary on the project card with a spoken label and tooltip', () => {
    const html = render([
      project({ acceptanceCriteria: Object.freeze({ completed: 2, total: 4 }) }),
    ]);
    const summary = summaryOf(html);

    expect(summary).toContain('2/4 AC');
    expect(summary).toContain('2 of 4 acceptance criteria complete');
    expect(summary).toContain('pm-workspace-ac--partial');
    expect(summary).toContain('title="2 of 4 acceptance criteria complete"');
    // A project with no themes still shows its criteria readiness.
    expect(html).not.toContain('pm-theme-grid');
  });

  it('marks a fully complete project summary and uses the singular wording for one criterion', () => {
    const complete = summaryOf(
      render([project({ acceptanceCriteria: Object.freeze({ completed: 3, total: 3 }) })]),
    );
    expect(complete).toContain('3/3 AC');
    expect(complete).toContain('3 of 3 acceptance criteria complete');
    expect(complete).toContain('pm-workspace-ac--complete');

    const singular = summaryOf(
      render([project({ acceptanceCriteria: Object.freeze({ completed: 1, total: 1 }) })]),
    );
    expect(singular).toContain('1/1 AC');
    expect(singular).toContain('1 of 1 acceptance criterion complete');
    expect(singular).toContain('pm-workspace-ac--complete');
  });

  it('shows the honest empty label when a project has no acceptance criteria', () => {
    const summary = summaryOf(
      render([project({ acceptanceCriteria: Object.freeze({ completed: 0, total: 0 }) })]),
    );
    expect(summary).toContain('No AC');
    expect(summary).toContain('No acceptance criteria defined');
    expect(summary).toContain('pm-workspace-ac--none');
    expect(summary).not.toContain('0/0 AC');
  });

  it('renders a Criteria column header and a badge per theme row', () => {
    const html = render([
      project({
        themes: Object.freeze([
          theme('t-partial', { acceptanceCriteria: Object.freeze({ completed: 2, total: 4 }) }),
          theme('t-complete', { acceptanceCriteria: Object.freeze({ completed: 3, total: 3 }) }),
          theme('t-empty', {
            featureCount: 0,
            statusCounts: Object.freeze({ notStarted: 0, inProgress: 0, delivered: 0 }),
            acceptanceCriteria: Object.freeze({ completed: 0, total: 0 }),
          }),
        ]),
      }),
    ]);

    // The header is a plain, non-sortable header cell with the same label style.
    expect(html).toContain('class="pm-theme-col pm-theme-col--criteria"');
    expect(html).toContain('<span class="pm-theme-col__label">Criteria</span>');

    const partial = rowOf(html, 't-partial');
    expect(partial).toContain('2/4 AC');
    expect(partial).toContain('2 of 4 acceptance criteria complete');
    expect(partial).toContain('pm-workspace-ac--partial');

    const complete = rowOf(html, 't-complete');
    expect(complete).toContain('3/3 AC');
    expect(complete).toContain('3 of 3 acceptance criteria complete');
    expect(complete).toContain('pm-workspace-ac--complete');

    const empty = rowOf(html, 't-empty');
    expect(empty).toContain('No AC');
    expect(empty).toContain('No acceptance criteria defined');
    expect(empty).toContain('pm-workspace-ac--none');
  });

  it('keeps a large multi-digit count inside the criteria cell, before the timeline cell', () => {
    const html = render([
      project({
        themes: Object.freeze([
          theme('t-large', {
            featureCount: 42,
            acceptanceCriteria: Object.freeze({ completed: 1234, total: 1500 }),
          }),
        ]),
      }),
    ]);

    const row = rowOf(html, 't-large');
    const criteriaIndex = row.indexOf('pm-theme-col--criteria');
    const timelineIndex = row.indexOf('pm-theme-col--timeline');
    expect(criteriaIndex).toBeGreaterThan(-1);
    expect(timelineIndex).toBeGreaterThan(criteriaIndex);
    expect(row).toContain('1234/1500 AC');
    expect(row).toContain('1234 of 1500 acceptance criteria complete');

    // The badge sits inside the criteria cell, which is the immediately
    // preceding cell to the timeline column.
    const cell = row.slice(criteriaIndex, timelineIndex);
    expect(cell).toContain('1234/1500 AC');
    expect(cell).toContain('1234 of 1500 acceptance criteria complete');

    // The expandable details row is a sibling row spanning all seven columns.
    expect(html).toContain('<td colSpan="7">');
  });

  it('pairs the visible abbreviation with a spoken phrase and never aria-labels a bare span', () => {
    const summary = summaryOf(
      render([project({ acceptanceCriteria: Object.freeze({ completed: 2, total: 4 }) })]),
    );
    const badge = summary.match(/<span class="pm-workspace-ac[^"]*"[\s\S]*?<\/span><\/span>/);
    expect(badge, 'expected an acceptance-criteria badge').not.toBeNull();
    const markup = badge![0];

    expect(markup).toContain('title="2 of 4 acceptance criteria complete"');
    expect(markup).toContain('aria-hidden="true"');
    expect(markup).toContain('class="pm-workspace-sr-only"');
    expect(markup).not.toContain('aria-label');
  });

  it('rolls unattributed Features into the project card while the theme row sums its own Features', () => {
    const node = (params: {
      id: string;
      parentId?: string | null;
      nodeType: 'Vision' | 'Theme' | 'Feature' | 'AcceptanceCriterion';
      title?: string;
      completed?: boolean;
    }) =>
      createNode({
        id: params.id,
        projectId: P1,
        parentId: params.parentId ?? null,
        nodeType: params.nodeType,
        title: params.title ?? '',
        position: 1n,
        strategicWeight: null,
        effortPoints: null,
        startDate: null,
        endDate: null,
        durationDays: null,
        phaseId: null,
        deliveryStatus: 'not_started',
        completed: params.completed ?? false,
      });

    const rows = projectWorkspaceProjectRow({
      projectId: P1,
      projectName: 'Alpha',
      projectRevision: 1,
      nodes: [
        node({ id: V1, nodeType: 'Vision', title: 'Vision' }),
        node({ id: T1, parentId: V1, nodeType: 'Theme', title: 'Theme A' }),
        node({ id: F1, parentId: T1, nodeType: 'Feature', title: 'Attributed' }),
        node({ id: AC1, parentId: F1, nodeType: 'AcceptanceCriterion', completed: true }),
        node({ id: AC2, parentId: F1, nodeType: 'AcceptanceCriterion' }),
        // No Theme ancestor: counted on the project card only.
        node({ id: F2, parentId: V1, nodeType: 'Feature', title: 'Unattributed' }),
        node({ id: AC3, parentId: F2, nodeType: 'AcceptanceCriterion', completed: true }),
        node({ id: AC4, parentId: F2, nodeType: 'AcceptanceCriterion', completed: true }),
      ],
      phases: [],
      unlockEdges: [],
      dismissals: [],
    });

    const html = render([rows]);
    const summary = summaryOf(html);
    expect(summary).toContain('3/4 AC');
    expect(summary).toContain('3 of 4 acceptance criteria complete');

    const themeRow = rowOf(html, T1);
    expect(themeRow).toContain('1/2 AC');
    expect(themeRow).toContain('1 of 2 acceptance criteria complete');
  });
});
