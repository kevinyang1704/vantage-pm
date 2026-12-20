/**
 * Export preview-sentence formatter (Story 8.1 Task 5, AC3).
 *
 * Builds exactly one plain-language sentence from fields already present on a
 * resolved `ViewScope` — never re-derived independently. Segments joined by
 * " · ", present only when the scope variant carries that data, matching the
 * UX spec's worked example: "12 themes · 84 features · 1 Jan – 31 Dec 2026 ·
 * 6 undated excluded".
 *
 * Date-window segment is Gantt-only (Outline/Visual carry no date field per
 * their contract shapes). Undated-excluded segment is omitted when zero.
 */

import type { ForecastSummaryScope, OverviewScope, ViewScope } from '../../contracts/view-scope';
import type { ForecastNodeLevel } from '../../domain/forecast/forecast-plan.entity';
import type { NodeType } from '../../domain/tree/node.entity';
import type { DocxExportPreviewSummary } from '../../contracts/document';

/** Minimal node shape the formatter needs: only id + nodeType for counting. */
export interface ScopeNodeRef {
  readonly id: string;
  readonly nodeType: NodeType | null;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Format an ISO YYYY-MM-DD date as "D Mon YYYY" (deterministic, matches the worked example). */
function formatDate(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  return `${d} ${MONTHS[m - 1]} ${y}`;
}

function pluralize(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? '' : 's'}`;
}

/**
 * Criteria preview segment. Standalone criteria belong to no section, so an
 * export that only carries standalone rows names them directly instead of
 * claiming "0 items with acceptance criteria (n)".
 */
function formatCriteriaPreviewSegment(summary: DocxExportPreviewSummary): string {
  const standalone = summary.standaloneCriteriaCount ?? 0;
  if (standalone > 0 && summary.itemsWithCriteriaCount === 0) {
    return `${standalone} standalone acceptance ${standalone === 1 ? 'criterion' : 'criteria'}`;
  }
  if (standalone > 0) {
    return `${pluralize(summary.itemsWithCriteriaCount, 'item')} with acceptance criteria (${summary.acceptanceCriteriaCount}, ${standalone} standalone)`;
  }
  return `${pluralize(summary.itemsWithCriteriaCount, 'item')} with acceptance criteria (${summary.acceptanceCriteriaCount})`;
}

/** Word-only preview segments: included briefs, items with criteria, included open questions. */
export function formatDocxPreviewSegments(summary: DocxExportPreviewSummary): readonly string[] {
  return [
    pluralize(summary.includedBriefItemCount, 'brief'),
    formatCriteriaPreviewSegment(summary),
    pluralize(summary.includedOpenQuestionCount, 'open question'),
  ];
}

export function appendDocxPreviewToSentence(baseSentence: string, summary: DocxExportPreviewSummary): string {
  return [baseSentence, ...formatDocxPreviewSegments(summary)].join(' · ');
}

/** Overview sentence: included themes/features plus non-zero, calculation-qualified exclusions. */
function formatOverviewScopeSegments(scope: OverviewScope): readonly string[] {
  const project = scope.project;
  const segments: string[] = [
    `Overview: ${project.projectName}`,
    pluralize(project.themes.length, 'theme'),
    pluralize(project.featureCount, 'feature'),
  ];
  if (scope.undatedThemeCount > 0) {
    segments.push(`${scope.undatedThemeCount} undated excluded from timeline`);
  }
  if (scope.invalidScheduleThemeCount > 0) {
    segments.push(`${scope.invalidScheduleThemeCount} invalid schedule excluded from timeline`);
  }
  if (scope.unestimatedFeatureCount > 0) {
    segments.push(`${scope.unestimatedFeatureCount} unestimated excluded from points`);
  }
  if (project.unattributedFeatureCount > 0) {
    segments.push(`${project.unattributedFeatureCount} without a theme excluded from theme rows`);
  }
  return segments;
}

/** Singular noun per forecast planning level (scope-size segment). */
export const PLANNING_LEVEL_NOUN: Readonly<Record<ForecastNodeLevel, string>> = Object.freeze({
  Theme: 'theme',
  Component: 'component',
  Feature: 'feature',
});

/**
 * Forecast summary segments: included scope items at the plan's planning
 * level, delivery milestones, conditional blockers (> 0), unestimated
 * exclusions (> 0). Every count is read from the resolved scope verbatim.
 */
export function formatForecastSummaryScopeSegments(scope: ForecastSummaryScope): readonly string[] {
  const segments: string[] = [
    pluralize(scope.orderedNodeIds.length, PLANNING_LEVEL_NOUN[scope.planningLevel]),
    pluralize(scope.milestones.length, 'delivery milestone'),
  ];
  if (scope.blockedItemIds.length > 0) {
    segments.push(pluralize(scope.blockedItemIds.length, 'conditional blocker'));
  }
  if (scope.unestimatedCount > 0) {
    segments.push(`${scope.unestimatedCount} unestimated excluded`);
  }
  return segments;
}

export function formatExportScopeSentence(
  scope: ViewScope,
  nodes: readonly ScopeNodeRef[],
  docxSummary?: DocxExportPreviewSummary,
): string {
  // Overview carries its own rollups, so no node-type counting or node-id lookup.
  if (scope.kind === 'Overview') {
    const overviewBase = formatOverviewScopeSegments(scope).join(' · ');
    return docxSummary ? appendDocxPreviewToSentence(overviewBase, docxSummary) : overviewBase;
  }
  if (scope.kind === 'ForecastSummary') {
    const forecastBase = formatForecastSummaryScopeSegments(scope).join(' · ');
    return docxSummary ? appendDocxPreviewToSentence(forecastBase, docxSummary) : forecastBase;
  }

  const nodeTypeById = new Map(nodes.map((n) => [n.id, n.nodeType]));

  let themeCount = 0;
  let featureCount = 0;
  for (const id of scope.orderedNodeIds) {
    const type = nodeTypeById.get(id);
    if (type === 'Theme') themeCount++;
    else if (type === 'Feature') featureCount++;
  }

  const segments: string[] = [pluralize(themeCount, 'theme'), pluralize(featureCount, 'feature')];

  if (scope.kind === 'GanttVisible') {
    segments.push(`${formatDate(scope.window.dateWindowStart)} – ${formatDate(scope.window.dateWindowEnd)}`);
    if (scope.undatedCount > 0) {
      segments.push(`${scope.undatedCount} undated excluded`);
    }
  } else if (scope.kind === 'OutlineVisible') {
    if (scope.excluded.length > 0) {
      segments.push(`${scope.excluded.length} excluded`);
    }
  }
  // VisualFocus carries no exclusion segment at all.

  const base = segments.join(' · ');
  return docxSummary ? appendDocxPreviewToSentence(base, docxSummary) : base;
}
