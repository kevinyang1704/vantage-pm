/**
 * Feature 1-Pager projection (Story 16.4, E16-FR6, E16-AR3, AC-EXPORT-ONE-PAGER).
 *
 * Pure projection: one Feature node + its subtree context -> a standalone
 * DocumentProjection shaped for a single-page Word brief:
 *   - Executive header: Feature Title (Heading 1) + 2-column metadata table
 *     (Theme, Phase, Span, Effort, Status).
 *   - Amber Open Questions callout (suppressed cleanly when 0 questions exist).
 *   - Formatted Markdown narrative body.
 *   - Acceptance Criteria checklist with completion glyphs and rollup ratio.
 *   - Graph dependencies: inbound and outbound unlock titles.
 *
 * No I/O, no clock read, no prose generation — every figure is carried through
 * from the read model verbatim (E16-AR3).
 */

import type { DeliveryStatus, Node } from '../../domain/tree/node.entity';
import {
  createForecastPlan,
  DEFAULT_FORECAST_NODE_LEVEL,
  STAFFED_FORECAST_POLICY_VERSION,
  type ForecastNodeLevel,
  type ForecastPlan,
  type ForecastPolicyVersion,
} from '../../domain/forecast/forecast-plan.entity';
import type { ForecastResult } from '../../domain/forecast/forecast-result';
import type { PersistedForecastScenario } from '../../domain/forecast/scenario';
import type { ScenarioEvaluation } from '../../domain/forecast/scenario-evaluate';
import type { ForecastChangeCause, ForecastComparison } from '../../domain/forecast/compare.policy';
import { formatStaffingWeightUnits } from '../../domain/forecast/forecast-validators';
import { scenarioContentKey } from '../forecast/scenario-evaluation-cache';
import {
  buildDeliveryBoard,
  type DeliverySourceRow,
} from '../forecast/delivery-board-projection';
import type { NodeOpenQuestion } from '../../domain/tree/node-question.entity';
import type { UnlockEdge } from '../../domain/edge/unlock-edge.entity';
import type { Phase } from '../../domain/phase/phase.entity';
import type {
  DocumentCallout,
  DocumentProjection,
  DocumentSectionNode,
  DocumentSummaryTable,
  DocxExportOptions,
  DocxExportPreviewSummary,
  DocxProjectionCounts,
} from '../../contracts/document';
import {
  DEFAULT_DOCUMENT_STYLE,
  DEFAULT_DOCX_EXPORT_OPTIONS,
  hasAuthoredBrief,
  normalizeDocxBrief,
  resolveDocxExportOptions,
  sanitizeDocxXmlText,
} from '../../contracts/document';
import type {
  ForecastSavedScenarioSummary,
  ForecastSummaryScope,
  OverviewScope,
  ViewScope,
} from '../../contracts/view-scope';
import type { WorkspaceStatusCounts, WorkspaceThemeRow } from '../../contracts/workspace-overview';
import {
  projectWorkspaceProjectRow,
  type ProjectAnalysisInput,
} from '../workspace/workspace-overview.projection';
import { classifyTimelineSpan } from '../workspace/workspace-overview-timeline';
import { projectDocument, type ProjectDocumentInput } from '../document/document.projection';
import { deriveNodeSchedule } from '../../domain/tree/schedule.policy';
import { resolveEffectiveField } from '../../domain/tree/field-inheritance.policy';
import { formatNodeTypeTag } from '../../domain/tree/node-type.policy';
import { calculateAcceptanceRatio } from '../../domain/tree/acceptance-criteria.policy';

export { DEFAULT_DOCX_EXPORT_OPTIONS, hasAuthoredBrief, normalizeDocxBrief, resolveDocxExportOptions, sanitizeDocxXmlText };
export type { DocxExportOptions, DocxExportPreviewSummary, DocxProjectionCounts };

const DELIVERY_STATUS_LABELS: Record<DeliveryStatus, string> = {
  not_started: 'Not started',
  in_progress: 'In progress',
  delivered: 'Delivered',
};

export interface FeatureOnePagerInput {
  readonly projectId: string;
  readonly projectRevision: number;
  readonly projectName: string;
  readonly featureNodeId: string;
  readonly nodes: readonly Node[];
  readonly phases: readonly Phase[];
  readonly unlockEdges: readonly UnlockEdge[];
  readonly openQuestionsByNode?: ReadonlyMap<string, readonly NodeOpenQuestion[]>;
  readonly generatedAt: string;
  readonly locale: string;
  readonly options?: Partial<DocxExportOptions>;
}

export interface FeatureOnePagerResult {
  readonly projection: DocumentProjection;
  readonly featureTitle: string;
  readonly metadata: Readonly<{
    readonly theme: string | null;
    readonly phase: string | null;
    readonly span: string | null;
    readonly effort: string | null;
    readonly status: string;
  }>;
  readonly dependencyLines: readonly string[];
}

/**
 * Build a standalone Feature 1-Pager DocumentProjection.
 * Returns a typed rejection when the feature node is missing or not a Feature.
 */
export function projectFeatureOnePager(input: FeatureOnePagerInput): FeatureOnePagerResult | { ok: false; error: string } {
  const feature = input.nodes.find((n) => n.id === input.featureNodeId);
  if (!feature) {
    return { ok: false, error: `Feature node ${input.featureNodeId} not found.` };
  }
  if (feature.nodeType !== 'Feature') {
    return { ok: false, error: `Node ${input.featureNodeId} is not a Feature.` };
  }

  const { includeBriefs, includeOpenQuestions } = resolveDocxExportOptions(input.options);
  const nodeById = new Map(input.nodes.map((n) => [n.id, n]));
  const childrenByParent = new Map<string | null, Node[]>();
  for (const n of input.nodes) {
    const list = childrenByParent.get(n.parentId) ?? [];
    list.push(n);
    childrenByParent.set(n.parentId, list);
  }
  for (const list of childrenByParent.values()) {
    list.sort((a, b) =>
      a.position < b.position ? -1 : a.position > b.position ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    );
  }

  const phaseNameById = new Map(input.phases.map((p) => [p.id, p.name]));
  const minimalNodes = new Map(input.nodes.map((n) => [n.id, { id: n.id, parentId: n.parentId, title: n.title }]));

  const schedule = deriveNodeSchedule({
    startDate: feature.startDate,
    endDate: feature.endDate,
    durationDays: feature.durationDays,
    sourceMode: feature.scheduleSourceMode,
  });

  const effectivePhase = resolveEffectiveField(minimalNodes, feature.id, (nId) => {
    const n = nodeById.get(nId);
    if (!n || !n.phaseId) return { kind: 'inherit' };
    const name = phaseNameById.get(n.phaseId) ?? n.phaseId;
    return { kind: 'explicit', value: name };
  });

  const directChildren = childrenByParent.get(feature.id) ?? [];
  const criteria = directChildren
    .filter((c) => c.nodeType === 'AcceptanceCriterion')
    .map((c) =>
      Object.freeze({
        nodeId: c.id,
        title: sanitizeDocxXmlText(c.title),
        bodyText: includeBriefs ? normalizeDocxBrief(c.bodyText) : null,
        completed: c.completed,
      }),
    );
  const ratio = criteria.length > 0 ? calculateAcceptanceRatio(directChildren) : null;

  const rawQuestions = includeOpenQuestions ? (input.openQuestionsByNode?.get(feature.id) ?? []) : [];
  const openQuestions = rawQuestions.map((q) =>
    Object.freeze({
      questionId: q.id,
      questionText: sanitizeDocxXmlText(q.questionText),
      status: q.status,
      decisionText: q.decisionText === null ? null : sanitizeDocxXmlText(q.decisionText),
      resolvedAtISO: q.resolvedAtISO,
    }),
  );

  // Graph dependencies: inbound (unlocked by) and outbound (unlocks).
  const inbound = input.unlockEdges.filter((e) => e.targetNodeId === feature.id);
  const outbound = input.unlockEdges.filter((e) => e.sourceNodeId === feature.id);
  const dependencyLines: string[] = [];
  for (const e of inbound) {
    const source = nodeById.get(e.sourceNodeId);
    dependencyLines.push(sanitizeDocxXmlText(`Unlocked by: ${source?.title ?? 'Untitled'}`));
  }
  for (const e of outbound) {
    const target = nodeById.get(e.targetNodeId);
    dependencyLines.push(sanitizeDocxXmlText(`Unlocks: ${target?.title ?? 'Untitled'}`));
  }

  // Executive metadata table rendered as a 2-column block in the docx renderer.
  // Walk to the nearest Theme ancestor — a Feature's direct parent may now be
  // a Component, which is structural, not the strategic Theme.
  const theme = (() => {
    let cursor: Node | undefined = feature.parentId ? nodeById.get(feature.parentId) : undefined;
    while (cursor) {
      if (cursor.nodeType === 'Theme') return sanitizeDocxXmlText(cursor.title);
      cursor = cursor.parentId ? nodeById.get(cursor.parentId) : undefined;
    }
    return null;
  })();
  const phaseName = effectivePhase.effectiveValue ? sanitizeDocxXmlText(effectivePhase.effectiveValue) : null;
  const metadata = Object.freeze({
    theme,
    phase: phaseName,
    span: schedule.startDate && schedule.endDate ? `${schedule.startDate} → ${schedule.endDate}` : null,
    effort: feature.effortPoints !== null ? `${feature.effortPoints} pt` : null,
    status: DELIVERY_STATUS_LABELS[feature.deliveryStatus],
  });

  const section: DocumentSectionNode = Object.freeze({
    nodeId: feature.id,
    parentId: feature.parentId,
    depth: 0,
    headingLevel: 1,
    title: sanitizeDocxXmlText(feature.title),
    typeTag: formatNodeTypeTag(feature.nodeType),
    nodeType: feature.nodeType,
    bodyText: includeBriefs ? normalizeDocxBrief(feature.bodyText) : null,
    startDate: schedule.startDate,
    endDate: schedule.endDate,
    durationDays: schedule.durationDays,
    effectivePhaseName: phaseName,
    effectivePhaseSource: effectivePhase.source,
    completed: feature.completed,
    acceptanceCriteria: Object.freeze(criteria),
    acceptanceRatioText: ratio && ratio.hasCriteria ? ratio.ratioText : null,
    openQuestions: Object.freeze(openQuestions),
    openQuestionsCount: openQuestions.length,
    siblingIndex: 0,
    siblingSetSize: 1,
  });

  const projection: DocumentProjection = Object.freeze({
    projectId: input.projectId,
    projectRevision: input.projectRevision,
    projectName: sanitizeDocxXmlText(input.projectName),
    generatedAt: input.generatedAt,
    locale: input.locale,
    sections: Object.freeze([section]),
    exclusions: Object.freeze({
      totalProjectNodes: input.nodes.length,
      includedNodeCount: 1 + criteria.length,
      undatedCount: 0,
      collapsedCount: 0,
      outOfWindowCount: 0,
    }),
    style: DEFAULT_DOCUMENT_STYLE,
  });

  return Object.freeze({
    projection,
    featureTitle: feature.title,
    metadata,
    dependencyLines: Object.freeze(dependencyLines),
  });
}

/** Count briefs, criteria and open questions exactly as the projection will render them. */
export function summarizeDocumentProjection(projection: DocumentProjection): DocxProjectionCounts {
  let sectionBriefCount = 0;
  let criterionBriefCount = 0;
  let itemsWithCriteriaCount = 0;
  let acceptanceCriteriaCount = 0;
  let openQuestionItemCount = 0;
  let openQuestionCount = 0;
  // Standalone criteria (in-scope criteria whose parent cannot receive a folded
  // row) never form a section, so they contribute criterion/brief/criteria
  // counts only — never sectionCount or itemsWithCriteriaCount.
  const standaloneCriteria = projection.standaloneCriteria ?? [];
  for (const criterion of standaloneCriteria) {
    if (hasAuthoredBrief(criterion.bodyText)) criterionBriefCount++;
  }
  acceptanceCriteriaCount += standaloneCriteria.length;
  for (const section of projection.sections) {
    if (hasAuthoredBrief(section.bodyText)) sectionBriefCount++;
    for (const criterion of section.acceptanceCriteria) {
      if (hasAuthoredBrief(criterion.bodyText)) criterionBriefCount++;
    }
    if (section.acceptanceCriteria.length > 0) itemsWithCriteriaCount++;
    acceptanceCriteriaCount += section.acceptanceCriteria.length;
    if (section.openQuestions.length > 0) openQuestionItemCount++;
    openQuestionCount += section.openQuestions.length;
  }
  return Object.freeze({
    sectionCount: projection.sections.length,
    sectionBriefCount,
    criterionBriefCount,
    briefItemCount: sectionBriefCount + criterionBriefCount,
    itemsWithCriteriaCount,
    acceptanceCriteriaCount,
    ...(standaloneCriteria.length > 0 ? { standaloneCriteriaCount: standaloneCriteria.length } : {}),
    openQuestionItemCount,
    openQuestionCount,
  });
}

/** Apply inclusion toggles to authored counts (toggled-off content counts as zero). */
export function applyDocxOptionsToPreview(
  authored: DocxProjectionCounts,
  options?: Partial<DocxExportOptions>,
): DocxExportPreviewSummary {
  const { includeBriefs, includeOpenQuestions } = resolveDocxExportOptions(options);
  const standaloneCriteriaCount = authored.standaloneCriteriaCount ?? 0;
  return Object.freeze({
    authoredSectionBriefCount: authored.sectionBriefCount,
    authoredCriterionBriefCount: authored.criterionBriefCount,
    authoredBriefItemCount: authored.briefItemCount,
    includedBriefItemCount: includeBriefs ? authored.briefItemCount : 0,
    itemsWithCriteriaCount: authored.itemsWithCriteriaCount,
    acceptanceCriteriaCount: authored.acceptanceCriteriaCount,
    ...(standaloneCriteriaCount > 0 ? { standaloneCriteriaCount } : {}),
    authoredOpenQuestionCount: authored.openQuestionCount,
    includedOpenQuestionItemCount: includeOpenQuestions ? authored.openQuestionItemCount : 0,
    includedOpenQuestionCount: includeOpenQuestions ? authored.openQuestionCount : 0,
  });
}

export interface SummarizeDocxExportPreviewInput {
  readonly scope: ViewScope;
  readonly nodes: readonly Node[];
  readonly phases?: readonly Phase[];
  readonly openQuestionsByNode?: ReadonlyMap<string, readonly NodeOpenQuestion[]>;
  readonly options?: Partial<DocxExportOptions>;
}

/** Authored Word counts for a scope, derived from `projectDocument` itself (no worker). */
export function summarizeDocxExportCounts(
  input: Omit<SummarizeDocxExportPreviewInput, 'options'>,
): DocxProjectionCounts {
  const projection = projectExportDocument({
    projectId: '',
    projectRevision: input.scope.projectRevision,
    projectName: '',
    nodes: input.nodes,
    phases: input.phases ?? [],
    scope: input.scope,
    generatedAt: '',
    locale: '',
    openQuestionsByNode: input.openQuestionsByNode,
    options: DEFAULT_DOCX_EXPORT_OPTIONS,
  });
  return summarizeDocumentProjection(projection);
}

export function summarizeDocxExportPreview(input: SummarizeDocxExportPreviewInput): DocxExportPreviewSummary {
  return applyDocxOptionsToPreview(summarizeDocxExportCounts(input), input.options);
}

/* ── Forecast view export scope + Word summary projection (G4 parity) ────────
   The Forecast view exports its own projection: live completion dates,
   assumptions, conditional blockers, delivery milestones and the ranked
   schedule. Every figure is carried through verbatim from the settled
   `ForecastResult` / `ForecastPlan`; this module only arranges them. */

/** `Saved Scenarios` comparison table columns, in render order. */
const SAVED_SCENARIOS_COLUMNS: readonly string[] = Object.freeze([
  'Scenario',
  'Baseline',
  'Baseline Completion',
  'Variant Completion',
  'Comparison',
  'Status',
]);

/** Singular planning-level noun for scope notes. */
const FORECAST_LEVEL_NOUN: Record<ForecastNodeLevel, string> = {
  Theme: 'theme',
  Component: 'component',
  Feature: 'feature',
};

/** Display label per ForecastResult.state (carried through, never recomputed). */
const FORECAST_STATE_LABEL: Record<ForecastResult['state'], string> = {
  ready: 'Ready',
  conditional: 'Conditional (blocked items)',
  incomplete: 'Incomplete',
  empty: 'Empty',
  'zero-work': 'Zero work',
  invalid: 'Invalid',
  overflow: 'Overflow',
};

/** `n thing` / `n things` — shared by the Forecast and Overview summaries. */
function pluralize(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? '' : 's'}`;
}

/* ── Saved forecast scenarios (FP-f3f484c5) ──────────────────────────────────
   Saved scenarios are historical workflow assertions: their evaluation is
   settled in the analysis worker from captured facts, and this module merely
   arranges the already-computed `ScenarioEvaluation` strings for export. No
   forecast arithmetic runs here, and item IDs are never resolved against the
   live `nodes` titles — a saved scenario must read the same after a rename. */

/**
 * A worker-settled evaluation bound to the exact scenario content that
 * produced it. The binding makes stale projections impossible: a same-ID
 * replacement, relabel, or prior-project evaluation cannot be mistaken for the
 * current scenario's answer (including `ok: false` failures, which carry no
 * project id of their own).
 */
export interface SettledScenarioEvaluation {
  readonly contentKey: string;
  readonly evaluation: ScenarioEvaluation;
}

/** Bind a settled evaluation to the content key of the scenario it answers. */
export function bindSettledScenarioEvaluation(
  scenario: PersistedForecastScenario,
  evaluation: ScenarioEvaluation,
): SettledScenarioEvaluation {
  return Object.freeze({
    contentKey: scenarioContentKey(scenario),
    evaluation,
  });
}

/** Whole-set completion text for one settled result, verbatim as the live view reads it. */
function formatForecastCompletion(result: ForecastResult): string {
  const arithmetic = result.arithmetic;
  return arithmetic && arithmetic.completionSprint !== null && arithmetic.completionDate !== null
    ? `Sprint ${arithmetic.completionSprint} (${arithmetic.completionDate})${
        arithmetic.asOfDate ? ` · as of ${arithmetic.asOfDate}` : ''
      }`
    : 'Withheld';
}

/** Policy display label, matching the Forecast workspace vocabulary. */
function formatPolicyLabel(policyVersion: ForecastPolicyVersion): string {
  return policyVersion === STAFFED_FORECAST_POLICY_VERSION ? 'Staffed' : 'Shared';
}

/**
 * Short item reference for historical summaries: `…<last six chars>`. Saved
 * scenarios capture no titles (Story 23.8 AC 23.8-6), so live `nodes` titles
 * are deliberately never consulted here.
 */
function shortScenarioItemId(id: string): string {
  return `…${id.slice(-6)}`;
}

/** One comparison cause as a table-ready phrase (exhaustive over cause kinds). */
function summarizeForecastCause(cause: ForecastChangeCause): string {
  switch (cause.kind) {
    case 'ScopeAdded':
      return `Scope added (${cause.featureIds.length})`;
    case 'ScopeRemoved':
      return `Scope removed (${cause.featureIds.length})`;
    case 'EstimateIncreased':
    case 'EstimateDecreased':
      return `Estimate (${shortScenarioItemId(cause.featureId)}): ${cause.before} → ${cause.after} pts`;
    case 'EstimateSet':
      return `Estimate set (${shortScenarioItemId(cause.featureId)}): ${cause.after} pts`;
    case 'EstimateCleared':
      return `Estimate cleared (${shortScenarioItemId(cause.featureId)})`;
    case 'OrderChanged':
      return 'Priority order changed';
    case 'ParallelChanged':
      return 'Parallel grouping changed';
    case 'CapacityChanged':
      return `Capacity: ${cause.before ?? '—'} → ${cause.after ?? '—'} pts/sprint`;
    case 'StartChanged':
      return `Start: Sprint ${cause.before.ordinal ?? '—'} (${cause.before.date ?? '—'}) → Sprint ${
        cause.after.ordinal ?? '—'
      } (${cause.after.date ?? '—'})`;
    case 'CadenceChanged':
      return `Sprint length: ${cause.before ?? '—'} → ${cause.after ?? '—'} days`;
    case 'BlockerChanged':
      return `Blockers (+${cause.added.length} / -${cause.removed.length})`;
    case 'PolicyChanged':
      return `Mode: ${formatPolicyLabel(cause.before)} → ${formatPolicyLabel(cause.after)}`;
    case 'AssignmentChanged':
      return `Assignment (${shortScenarioItemId(cause.featureId)}): ${
        cause.before.length > 0 ? cause.before.join(', ') : 'unassigned'
      } → ${cause.after.length > 0 ? cause.after.join(', ') : 'unassigned'}`;
    case 'RosterChanged':
      return `Roster (+${cause.added.length} / -${cause.removed.length})`;
    case 'PersonWeightChanged':
      return `Weight (${cause.personName}): ${formatStaffingWeightUnits(cause.before)} → ${formatStaffingWeightUnits(
        cause.after,
      )}`;
    default: {
      const _exhaustive: never = cause;
      return _exhaustive;
    }
  }
}

/**
 * Comparison cell text. When the whole-set completion is unchanged the text
 * always leads with "Same completion · feature timing changed" (UX-DR14 /
 * AC 20.2-3) and never claims "No change".
 */
function summarizeForecastComparison(comparison: ForecastComparison | null): string {
  if (!comparison) return 'Comparison unavailable';
  const causes = comparison.causes.map(summarizeForecastCause);
  if (comparison.sameCompletion) {
    return causes.length > 0
      ? `Same completion · feature timing changed; ${causes.join('; ')}`
      : 'Same completion · feature timing changed';
  }
  if (causes.length === 0) return 'No material change';
  return causes.join('; ');
}

/**
 * Upper bound for one comparison table cell. Keeps every row within the
 * renderers' table height budget at the default font size, so no wrapped row
 * is clamped (and its text clipped) by the PPTX paginator.
 */
const MAX_SAVED_SCENARIO_COMPARISON_CHARS = 360;
/**
 * Upper bound for one scenario label cell. Column 0 is the narrowest column of
 * the Saved Scenarios table, so labels must be bounded as tightly as
 * comparisons: an arbitrarily long (or multiline) persisted label would force
 * the PPTX paginator to clamp — and clip — the row.
 */
const MAX_SAVED_SCENARIO_LABEL_CHARS = 160;
/** Bounded identifying prefix kept once an oversized label has ended. */
const MAX_SAVED_SCENARIO_CONT_LABEL_CHARS = 80;
const SAVED_SCENARIO_CONT_SUFFIX = ' (cont.)';
const COMPARISON_GRAPHEME_SEGMENTER = new Intl.Segmenter('en', { granularity: 'grapheme' });

/**
 * Split a single grapheme cluster that exceeds one whole cell by Unicode code
 * point, so surrogate pairs are never cut in half. Every piece is `<= limit`
 * UTF-16 code units and the pieces rejoin to `grapheme` verbatim.
 */
function splitOversizedGrapheme(grapheme: string, limit: number): readonly string[] {
  const pieces: string[] = [];
  let current = '';
  for (const codePoint of grapheme) {
    if (current.length > 0 && current.length + codePoint.length > limit) {
      pieces.push(current);
      current = codePoint;
    } else {
      current += codePoint;
    }
  }
  if (current.length > 0) pieces.push(current);
  return Object.freeze(pieces);
}

/**
 * Split one over-long segment into chunks of `<= maxChars`, preferring a
 * trailing `", "` or space boundary and falling back to a grapheme boundary, so
 * surrogate pairs are never split and every character survives. A single
 * grapheme larger than a whole cell is cut by code point instead.
 */
function splitOversizedTextSegment(segment: string, maxChars: number): readonly string[] {
  const limit = Math.max(1, maxChars);
  if (segment.length <= limit) return Object.freeze([segment]);
  const chunks: string[] = [];
  let start = 0;
  let lastSpaceEnd = -1;
  let lastCommaSpaceEnd = -1;
  let prevEnd = start;
  for (const { index, segment: grapheme } of COMPARISON_GRAPHEME_SEGMENTER.segment(segment)) {
    const end = index + grapheme.length;
    if (grapheme.length > limit) {
      if (prevEnd > start) chunks.push(segment.slice(start, prevEnd));
      chunks.push(...splitOversizedGrapheme(grapheme, limit));
      start = end;
      prevEnd = end;
      lastSpaceEnd = -1;
      lastCommaSpaceEnd = -1;
      continue;
    }
    while (end - start > limit) {
      const cut =
        lastCommaSpaceEnd > start ? lastCommaSpaceEnd : lastSpaceEnd > start ? lastSpaceEnd : prevEnd;
      chunks.push(segment.slice(start, cut));
      start = cut;
      lastSpaceEnd = -1;
      lastCommaSpaceEnd = -1;
    }
    prevEnd = end;
    if (grapheme === ' ') {
      if (segment[end - 2] === ',') lastCommaSpaceEnd = end;
      lastSpaceEnd = end;
    }
  }
  const tail = segment.slice(start);
  if (tail.length > 0 || segment.length === 0) chunks.push(tail);
  return Object.freeze(chunks);
}

/**
 * Split a comparison summary into bounded table cells (`<= maxChars`, no
 * embedded newlines). Typical comparisons stay in one cell; explicit line
 * breaks and over-long causes become continuation rows rather than one tall row
 * the PPTX paginator would clamp.
 */
function splitComparisonSummaryForTable(
  comparisonSummary: string,
  maxChars = MAX_SAVED_SCENARIO_COMPARISON_CHARS,
): readonly string[] {
  const sanitized = sanitizeDocxXmlText(comparisonSummary);
  if (sanitized.length <= maxChars && !/[\r\n]/.test(sanitized)) {
    return Object.freeze([sanitized]);
  }
  const chunks: string[] = [];
  // `\r\n`, a standalone `\r` and `\n` are all explicit row boundaries: none may
  // survive inside a cell, and each one starts a fresh row.
  for (const rawLine of sanitized.split(/\r\n|\r|\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    // Logical cause phrases are `; `-separated and packed while they fit.
    let current = '';
    for (const rawClause of line.split('; ')) {
      const clause = rawClause.trim();
      if (clause.length === 0) continue;
      if (clause.length > maxChars) {
        // Fragments of one oversized cause are emitted directly, so they are
        // never rejoined with a synthetic `"; "`.
        if (current.length > 0) chunks.push(current);
        current = '';
        chunks.push(...splitOversizedTextSegment(clause, maxChars));
      } else if (current.length === 0) {
        current = clause;
      } else if (current.length + 2 + clause.length <= maxChars) {
        current = `${current}; ${clause}`;
      } else {
        chunks.push(current);
        current = clause;
      }
    }
    if (current.length > 0) chunks.push(current);
  }
  return Object.freeze(chunks.length > 0 ? chunks : ['']);
}

/** Continuation label cell for a follow-up row of the same scenario. */
function continuationLabelCell(text: string): string {
  const trimmed = text.trimEnd();
  return trimmed.length > 0 ? `${trimmed}${SAVED_SCENARIO_CONT_SUFFIX}` : '(cont.)';
}

/**
 * Split a scenario label into bounded table cells (`<= 160` chars including the
 * ` (cont.)` marker, no embedded newlines). Persisted labels are validated only
 * as non-empty, so they may be arbitrarily long or multiline; every label
 * character survives in order while each cell stays inside the height budget.
 */
function splitScenarioLabelForTable(
  label: string,
): Readonly<{ chunks: readonly string[]; continuationLabel: string }> {
  const sanitized = sanitizeDocxXmlText(label);
  const normalized = /[\r\n]/.test(sanitized) ? sanitized.replace(/[\r\n]+/g, ' ').trim() : sanitized;
  const chunkLimit = MAX_SAVED_SCENARIO_LABEL_CHARS - SAVED_SCENARIO_CONT_SUFFIX.length;
  const chunks =
    normalized.length <= chunkLimit ? Object.freeze([normalized]) : splitOversizedTextSegment(normalized, chunkLimit);
  const continuationLabel =
    chunks.length === 1
      ? continuationLabelCell(chunks[0])
      : `${splitOversizedTextSegment(chunks[0], MAX_SAVED_SCENARIO_CONT_LABEL_CHARS)[0].trimEnd()}…${SAVED_SCENARIO_CONT_SUFFIX}`;
  return Object.freeze({ chunks, continuationLabel });
}

/**
 * Project the settled saved scenarios of this project into frozen summary
 * rows, in persisted order. A scenario is included only when an evaluation
 * bound to its exact content key is present, so unsettled, duplicated, foreign
 * and stale (replaced-same-ID or prior-project) entries are all omitted.
 */
function summarizeSavedForecastScenarios(
  projectId: string,
  scenarios?: readonly PersistedForecastScenario[],
  evaluations?: ReadonlyMap<string, SettledScenarioEvaluation>,
): readonly ForecastSavedScenarioSummary[] {
  const summaries: ForecastSavedScenarioSummary[] = [];
  const seenIds = new Set<string>();
  for (const scenario of scenarios ?? []) {
    // A duplicated id (corrupt read) contributes once; first occurrence wins.
    if (seenIds.has(scenario.scenarioId)) continue;
    seenIds.add(scenario.scenarioId);
    if (scenario.projectId !== projectId) continue;

    const settled = evaluations?.get(scenario.scenarioId);
    if (settled === undefined) continue;
    if (settled.contentKey !== scenarioContentKey(scenario)) continue;

    const { evaluation } = settled;
    if (
      evaluation.ok &&
      (evaluation.baselineResult.projectId !== projectId || evaluation.variantResult.projectId !== projectId)
    ) {
      continue;
    }

    const planningLevel: ForecastNodeLevel = scenario.baseline.planningLevel ?? DEFAULT_FORECAST_NODE_LEVEL;

    if (!evaluation.ok) {
      const codes = [...new Set(evaluation.issues.map((issue) => issue.code))];
      summaries.push(
        Object.freeze({
          scenarioId: scenario.scenarioId,
          label: scenario.label,
          baselineRevision: scenario.baselineRevision,
          planningLevel,
          policyVersion: scenario.policyVersion,
          evaluationOk: false,
          baselineCompletion: 'Unavailable',
          variantCompletion: 'Unavailable',
          comparisonSummary: codes.length > 0 ? `Cannot evaluate: ${codes.join(', ')}` : 'Cannot evaluate',
          statusSummary: 'Invalid scenario',
        }),
      );
      continue;
    }

    const { baselineResult, variantResult, comparison, groupCleanups, assignmentCleanups } = evaluation;
    const statusParts: string[] = [
      FORECAST_STATE_LABEL[variantResult.state],
      `${variantResult.coverage.estimatedCount} / ${variantResult.coverage.selectedCount} estimated (${variantResult.totalKnownPoints} pts)`,
    ];
    if (groupCleanups.length > 0) statusParts.push(pluralize(groupCleanups.length, 'group cleanup'));
    if (assignmentCleanups.length > 0) statusParts.push(pluralize(assignmentCleanups.length, 'assignment cleanup'));

    summaries.push(
      Object.freeze({
        scenarioId: scenario.scenarioId,
        label: scenario.label,
        baselineRevision: scenario.baselineRevision,
        planningLevel,
        policyVersion: scenario.policyVersion,
        evaluationOk: true,
        baselineCompletion: formatForecastCompletion(baselineResult),
        variantCompletion: formatForecastCompletion(variantResult),
        comparisonSummary: summarizeForecastComparison(comparison),
        statusSummary: statusParts.join(' · '),
      }),
    );
  }
  return Object.freeze(summaries);
}

export interface ResolveForecastSummaryScopeInput {
  readonly projectId: string;
  readonly projectRevision: number;
  readonly nodes: readonly Node[];
  readonly plan: ForecastPlan;
  readonly result: ForecastResult;
  /** Milestone group label per scope item; defaults to the settled `nodes` ancestor walk. */
  readonly groupTitle?: (id: string) => string | null;
  /** Persisted saved scenarios of this project, in persisted order. */
  readonly scenarios?: readonly PersistedForecastScenario[];
  /** Worker-settled evaluations, each bound to its scenario's content key. */
  readonly scenarioEvaluations?: ReadonlyMap<string, SettledScenarioEvaluation>;
}

/**
 * Derive the Forecast export scope from one settled snapshot.
 *
 * Milestones come from `buildDeliveryBoard` (shipping sprints only); the
 * blocker lists keep only selected items that exist in `nodes`, match the
 * plan's planning level and are not delivered — exactly the membership rule
 * `normalizeForecastInputs` applies with `today`, so the scope stays aligned
 * with `ForecastResult.state`. Removed/retyped references stay in
 * `orderedNodeIds` so the Ranked Schedule still shows them as invalid.
 */
export function resolveForecastSummaryScope(input: ResolveForecastSummaryScopeInput): ForecastSummaryScope {
  const { plan, result } = input;
  const level = plan.planningLevel;
  const nodeById = new Map(input.nodes.map((n) => [n.id, n] as const));

  const rows: DeliverySourceRow[] = plan.selectedFeatureIds.map((id) => {
    const node = nodeById.get(id);
    if (node && node.nodeType === level) {
      return {
        id: node.id,
        title: node.title,
        effortPoints: node.effortPoints,
        effortPointsDone: node.effortPointsDone,
        deliveryStatus: node.deliveryStatus,
      };
    }
    return {
      id,
      title: node?.title ?? `(removed ${level})`,
      effortPoints: null,
      invalid: true,
    };
  });

  const groupTitle =
    input.groupTitle ??
    ((id: string): string | null => {
      const seen = new Set<string>();
      let parentId = nodeById.get(id)?.parentId ?? null;
      while (parentId !== null && !seen.has(parentId)) {
        seen.add(parentId);
        const parent = nodeById.get(parentId);
        if (!parent) return null;
        if (parent.nodeType === 'Theme' || parent.nodeType === 'Component') return parent.title;
        parentId = parent.parentId;
      }
      return null;
    });

  const board = buildDeliveryBoard({ result, plan, rows, groupTitle });
  const milestones = Object.freeze(board.milestones.filter((milestone) => milestone.ships));

  const blockedFeatureIds = new Set(plan.blockedFeatureIds);
  const seenBlocked = new Set<string>();
  const blockedItemIds: string[] = [];
  const blockedItemTitles: string[] = [];
  for (const id of plan.selectedFeatureIds) {
    if (seenBlocked.has(id) || !blockedFeatureIds.has(id)) continue;
    seenBlocked.add(id);
    const node = nodeById.get(id);
    if (!node || node.nodeType !== level || node.deliveryStatus === 'delivered') continue;
    blockedItemIds.push(id);
    blockedItemTitles.push(node.title);
  }

  const unestimatedCount = Math.max(
    0,
    result.coverage.selectedCount - result.coverage.estimatedCount,
  );
  const savedScenarios = summarizeSavedForecastScenarios(
    input.projectId,
    input.scenarios,
    input.scenarioEvaluations,
  );

  return Object.freeze({
    kind: 'ForecastSummary' as const,
    projectId: input.projectId,
    projectRevision: input.projectRevision,
    planningLevel: level,
    orderedNodeIds: Object.freeze([...plan.selectedFeatureIds]),
    plan,
    result,
    milestones,
    blockedItemIds: Object.freeze(blockedItemIds),
    blockedItemTitles: Object.freeze(blockedItemTitles),
    unestimatedCount,
    ...(savedScenarios.length > 0 ? { savedScenarios } : {}),
  });
}

export type ForecastExportScopeResolution =
  | Readonly<{ ok: true; scope: ForecastSummaryScope }>
  | Readonly<{ ok: false; cause: string }>;

export interface ResolveForecastViewExportInput {
  readonly projectId: string;
  readonly projectRevision: number;
  readonly nodes: readonly Node[];
  readonly plan: ForecastPlan | null;
  readonly result: ForecastResult | null;
  readonly pending: boolean;
  readonly error: string | null;
  readonly groupTitle?: (id: string) => string | null;
  /** Persisted saved scenarios of this project, projected into the summary. */
  readonly scenarios?: readonly PersistedForecastScenario[];
  /** Worker-settled evaluations, each bound to its scenario's content key. */
  readonly scenarioEvaluations?: ReadonlyMap<string, SettledScenarioEvaluation>;
}

/**
 * Resolve the Forecast export scope from the live forecast state, refusing to
 * export anything that is still updating, errored, missing, or settled at
 * another project revision (G4 parity: never stale projections).
 */
export function resolveForecastViewExport(
  input: ResolveForecastViewExportInput,
): ForecastExportScopeResolution {
  if (input.pending) {
    return Object.freeze({ ok: false as const, cause: 'The forecast is still updating. Try again in a moment.' });
  }
  if (input.error) {
    return Object.freeze({ ok: false as const, cause: input.error });
  }
  if (
    !input.result ||
    input.result.projectId !== input.projectId ||
    input.result.projectRevision !== input.projectRevision
  ) {
    return Object.freeze({
      ok: false as const,
      cause: 'The forecast has not settled for the current revision. Try again in a moment.',
    });
  }
  if (input.plan !== null && input.plan.projectId !== input.projectId) {
    return Object.freeze({ ok: false as const, cause: 'The forecast plan does not match the active project.' });
  }
  const effectivePlan = input.plan ?? createForecastPlan({ projectId: input.projectId });
  return Object.freeze({
    ok: true as const,
    scope: resolveForecastSummaryScope({
      projectId: input.projectId,
      projectRevision: input.projectRevision,
      nodes: input.nodes,
      plan: effectivePlan,
      result: input.result,
      groupTitle: input.groupTitle,
      scenarios: input.scenarios,
      scenarioEvaluations: input.scenarioEvaluations,
    }),
  });
}

/**
 * Project the Forecast export scope into a DocumentProjection. Pure: zero
 * forecast arithmetic and no clock read — every figure is carried through
 * from the settled `ForecastResult`, `ForecastPlan` and `buildDeliveryBoard`.
 */
export function projectForecastSummaryDocument(
  input: Omit<ProjectDocumentInput, 'scope'> & { readonly scope: ForecastSummaryScope },
): DocumentProjection {
  const scope = input.scope;
  const plan = scope.plan;
  const result = scope.result;
  const configuration = plan.configuration;
  const level = plan.planningLevel;
  const levelNoun = FORECAST_LEVEL_NOUN[level];
  const nodeById = new Map(input.nodes.map((n) => [n.id, n] as const));
  const timelineById = new Map(
    (result.allocation?.timelines ?? []).map((timeline) => [timeline.featureId, timeline] as const),
  );

  const callouts: DocumentCallout[] = [];
  if (scope.blockedItemIds.length > 0) {
    const lines: string[] = ['Blocked items are scheduled with no assumed delay, so completion dates may slip.'];
    for (let i = 0; i < scope.blockedItemIds.length; i++) {
      const title = sanitizeDocxXmlText(scope.blockedItemTitles[i] ?? scope.blockedItemIds[i]);
      lines.push(`${title} — blocked (no delay assumed)`);
    }
    callouts.push(
      Object.freeze({
        tone: 'warning' as const,
        title: sanitizeDocxXmlText('Conditional Forecast — Active Blockers'),
        lines: Object.freeze(lines),
      }),
    );
  }

  const noteLines: string[] = [];
  if (scope.unestimatedCount > 0) {
    noteLines.push(`${scope.unestimatedCount} unestimated ${levelNoun} excluded from ready timelines.`);
  }
  for (const issue of result.issues) {
    if (issue.code === 'CONDITIONAL_BLOCKER') continue;
    noteLines.push(sanitizeDocxXmlText(issue.message));
  }
  if (noteLines.length > 0) {
    callouts.push(
      Object.freeze({
        tone: 'info' as const,
        title: 'Scope Notes & Exclusions',
        lines: Object.freeze(noteLines),
      }),
    );
  }

  const completionRows: (readonly string[])[] = [
    ['State', FORECAST_STATE_LABEL[result.state]],
    ['Completion', formatForecastCompletion(result)],
    ['Planning level', level],
    [
      'Scope coverage',
      `${result.coverage.estimatedCount} / ${result.coverage.selectedCount} estimated (${result.totalKnownPoints} pts)`,
    ],
    [
      'Policy & cadence',
      `${result.assumptions.policyVersion} · ${result.assumptions.cadence} · ${result.assumptions.groupingPremise} · ${result.assumptions.rounding}`,
    ],
    [
      'Team capacity',
      configuration.pointsPerSprint !== null ? `${configuration.pointsPerSprint} pts/sprint` : 'Unconfigured',
    ],
    [
      'Sprint cadence',
      configuration.sprintLengthDays !== null
        ? `${configuration.sprintLengthDays} days · starts Sprint ${configuration.startSprintOrdinal ?? '—'} (${configuration.startDate ?? '—'})`
        : 'Unconfigured',
    ],
  ].map((row) => Object.freeze(row.map((cell) => sanitizeDocxXmlText(cell))));

  const milestoneRows: (readonly string[])[] =
    scope.milestones.length > 0
      ? scope.milestones.map((milestone) =>
          Object.freeze([
            sanitizeDocxXmlText(`Sprint ${milestone.sprint}`),
            sanitizeDocxXmlText(milestone.dateRange),
            sanitizeDocxXmlText(milestone.label),
            String(milestone.featureCount),
            String(milestone.blockedCount),
          ]),
        )
      : [Object.freeze(['—', '—', 'No shipping milestones available', '0', '0'])];

  const blockedSet = new Set(scope.blockedItemIds);
  const rankedRows: (readonly string[])[] = scope.orderedNodeIds.map((id, index) => {
    const rank = String(index + 1);
    const node = nodeById.get(id);
    if (!node || node.nodeType !== level) {
      return Object.freeze([
        rank,
        sanitizeDocxXmlText(`(removed ${level})`),
        '—',
        'Withheld',
        'Withheld',
        'Invalid reference',
      ]);
    }
    const title = sanitizeDocxXmlText(node.title);
    if (node.deliveryStatus === 'delivered') {
      return Object.freeze([
        rank,
        title,
        node.effortPoints !== null ? `${node.effortPoints} pt` : '—',
        'Delivered',
        'Delivered',
        'Delivered',
      ]);
    }
    const timeline = timelineById.get(id);
    const points = node.effortPoints !== null ? `${node.effortPoints} pt` : 'Unestimated';
    const start =
      timeline && timeline.startSprintOrdinal !== null && timeline.startDate !== null
        ? `Sprint ${timeline.startSprintOrdinal} (${timeline.startDate})`
        : 'Withheld';
    const finish =
      timeline && timeline.completionSprintOrdinal !== null && timeline.completionDate !== null
        ? `Sprint ${timeline.completionSprintOrdinal} (${timeline.completionDate})`
        : 'Withheld';
    let status: string;
    if (blockedSet.has(id)) {
      status = finish === 'Withheld' ? 'Blocked (withheld)' : 'Blocked (conditional)';
    } else if (node.effortPoints === null) {
      status = 'Unestimated';
    } else if (timeline && timeline.completionSprintOrdinal !== null) {
      status = 'Scheduled';
    } else {
      status = 'Withheld';
    }
    return Object.freeze([rank, title, points, start, finish, status]);
  });

  const summaryTables: DocumentSummaryTable[] = [
    Object.freeze({
      title: 'Forecast Completion & Assumptions',
      columns: Object.freeze(['Metric', 'Value']),
      rows: Object.freeze(completionRows),
    }),
    Object.freeze({
      title: 'Delivery Milestones',
      columns: Object.freeze(['Sprint', 'Date Range', 'Deliverables', 'Items', 'Blocked']),
      rows: Object.freeze(milestoneRows),
    }),
    Object.freeze({
      title: 'Ranked Schedule',
      columns: Object.freeze(['Rank', 'Item', 'Points', 'Start', 'Finish', 'Status']),
      rows: Object.freeze(rankedRows),
    }),
  ];

  const savedScenarios = scope.savedScenarios ?? [];
  if (savedScenarios.length > 0) {
    const scenarioRows: (readonly string[])[] = [];
    for (const scenario of savedScenarios) {
      const baselineCell = `Rev ${scenario.baselineRevision} · ${scenario.planningLevel} · ${formatPolicyLabel(
        scenario.policyVersion,
      )}`;
      // Both the label and the comparison are bounded cells, so a long (or
      // multiline) label and an over-long comparison become paired
      // continuation rows the PPTX paginator never has to clamp.
      const { chunks: labelChunks, continuationLabel } = splitScenarioLabelForTable(scenario.label);
      const comparisonChunks = splitComparisonSummaryForTable(scenario.comparisonSummary);
      scenarioRows.push(
        Object.freeze([
          labelChunks[0],
          baselineCell,
          scenario.baselineCompletion,
          scenario.variantCompletion,
          comparisonChunks[0],
          scenario.statusSummary,
        ]),
      );
      const rowCount = Math.max(labelChunks.length, comparisonChunks.length);
      for (let i = 1; i < rowCount; i += 1) {
        scenarioRows.push(
          Object.freeze([
            i < labelChunks.length ? continuationLabelCell(labelChunks[i]) : continuationLabel,
            '—',
            '—',
            '—',
            i < comparisonChunks.length ? comparisonChunks[i] : '—',
            '—',
          ]),
        );
      }
    }
    summaryTables.push(frozenTable('Saved Scenarios', SAVED_SCENARIOS_COLUMNS, scenarioRows));
  }

  return Object.freeze({
    projectId: input.projectId,
    projectRevision: input.projectRevision,
    projectName: sanitizeDocxXmlText(input.projectName),
    generatedAt: input.generatedAt,
    locale: input.locale,
    sections: Object.freeze([]),
    exclusions: Object.freeze({
      totalProjectNodes: input.nodes.length,
      includedNodeCount: scope.orderedNodeIds.length,
      undatedCount: 0,
      collapsedCount: 0,
      outOfWindowCount: 0,
    }),
    style: DEFAULT_DOCUMENT_STYLE,
    subtitle: 'Forecast Summary',
    summaryTables: Object.freeze(summaryTables),
    callouts: Object.freeze(callouts),
  });
}

/* Portfolio Overview export (ViewScope 'Overview'). */

/** Theme rollup columns, in the same order and wording `WorkspaceOverview` renders. */
const THEME_ROLLUP_COLUMNS: readonly string[] = Object.freeze([
  'Theme',
  'Weight',
  'Feature status',
  'Points',
  'Planned window',
  'Risk',
]);
const PROJECT_ROLLUP_COLUMNS: readonly string[] = Object.freeze(['Metric', 'Value']);

/**
 * Resolve the Portfolio Overview scope from the settled snapshot through
 * `projectWorkspaceProjectRow` — the on-screen rollup authority — so an export
 * can never drift from `WorkspaceOverview`. No mutable state, no heuristics.
 */
export function resolveOverviewExportScope(input: ProjectAnalysisInput): OverviewScope {
  const project = projectWorkspaceProjectRow(input);
  const orderedNodeIds = project.themes.flatMap((theme) => [theme.themeId, ...theme.features.map((f) => f.featureId)]);

  // Same two counts `WorkspaceOverview` shows: `not_scheduled`/`incomplete` are
  // "not fully scheduled"; a reversed or malformed pair is invalid.
  let undatedThemeCount = 0;
  let invalidScheduleThemeCount = 0;
  for (const theme of project.themes) {
    const { kind } = classifyTimelineSpan({ spanStartDate: theme.spanStartDate, spanEndDate: theme.spanEndDate });
    if (kind === 'invalid') invalidScheduleThemeCount += 1;
    else if (kind !== 'scheduled') undatedThemeCount += 1;
  }

  return Object.freeze({
    kind: 'Overview' as const,
    projectId: project.projectId,
    projectRevision: project.projectRevision,
    orderedNodeIds: Object.freeze(orderedNodeIds),
    project,
    undatedThemeCount,
    invalidScheduleThemeCount,
    unestimatedFeatureCount: project.points.unestimated,
  });
}

/** Non-zero delivery-status buckets in canonical order, e.g. `2 Not started · 1 Delivered`. */
function overviewStatusPhrase(counts: WorkspaceStatusCounts, emptyText: string): string {
  const buckets = [[counts.notStarted, 'Not started'], [counts.inProgress, 'In progress'], [counts.delivered, 'Delivered']] as const;
  const parts = buckets.filter(([count]) => count > 0).map(([count, label]) => `${count} ${label}`);
  return parts.length > 0 ? parts.join(' · ') : emptyText;
}

/** Planned-window cell, classified exactly as `WorkspaceOverview` classifies it. */
function overviewPlannedWindow(theme: WorkspaceThemeRow): string {
  const state = classifyTimelineSpan({ spanStartDate: theme.spanStartDate, spanEndDate: theme.spanEndDate });
  if (state.kind === 'scheduled') return `${state.startDate} → ${state.endDate}`;
  if (state.kind === 'not_scheduled') return 'Not scheduled';
  return state.kind === 'incomplete' ? 'Dates incomplete' : 'Invalid schedule';
}

/** Risk cell: `Clear`, or the open count with its non-zero finding kinds. */
function overviewRiskLabel(theme: WorkspaceThemeRow): string {
  if (theme.openFindingCount === 0) return 'Clear';
  const kinds = (['orphan', 'sequencing', 'effort'] as const).filter((kind) => theme.findingCounts[kind] > 0);
  return `${theme.openFindingCount} (${kinds.join(', ')})`;
}

function frozenTable(title: string, columns: readonly string[], rows: readonly (readonly string[])[]): DocumentSummaryTable {
  const safe = (cell: string): string => sanitizeDocxXmlText(cell);
  return Object.freeze({
    title: safe(title),
    columns: Object.freeze(columns.map(safe)),
    rows: Object.freeze(rows.map((row) => Object.freeze(row.map(safe)))),
  });
}

/** Calculation-qualified notes: only non-zero counts, each naming what excludes them. */
function overviewCallouts(scope: OverviewScope): readonly DocumentCallout[] {
  const unattributed = scope.project.unattributedFeatureCount;
  const notes: readonly (readonly [number, string])[] = [
    [scope.undatedThemeCount, `${pluralize(scope.undatedThemeCount, 'theme')} not fully scheduled (excluded from planned timeline spans; still listed in Theme Rollup)`],
    [scope.invalidScheduleThemeCount, `${pluralize(scope.invalidScheduleThemeCount, 'theme')} with an invalid schedule (excluded from planned timeline spans; still listed in Theme Rollup)`],
    [scope.unestimatedFeatureCount, `${pluralize(scope.unestimatedFeatureCount, 'feature')} unestimated (excluded from story-point totals; still included in feature and status counts)`],
    [unattributed, `${pluralize(unattributed, 'feature')} without a theme (excluded from Theme Rollup rows; still included in Project Rollup totals)`],
  ];
  const lines = notes.filter(([count]) => count > 0).map(([, line]) => sanitizeDocxXmlText(line));
  if (lines.length === 0) return Object.freeze([]);
  return Object.freeze([
    Object.freeze({ tone: 'info' as const, title: sanitizeDocxXmlText('Scope Exclusions & Notes'), lines: Object.freeze(lines) }),
  ]);
}

export type ProjectOverviewDocumentInput = Omit<ProjectDocumentInput, 'scope'> & { readonly scope: OverviewScope };

/** Pure Portfolio Overview projection: the two on-screen rollup tables plus scope notes. */
export function projectOverviewDocument(input: ProjectOverviewDocumentInput): DocumentProjection {
  const { scope } = input;
  const project = scope.project;
  const coverage = project.coverage;
  const pointsPhrase = (points: Readonly<{ done: number; total: number }>): string =>
    points.total === 0 ? 'No estimates' : `${points.done} of ${points.total}`;

  const projectRollup = frozenTable('Project Rollup', PROJECT_ROLLUP_COLUMNS, [
    ['Features total', String(project.featureCount)],
    ['Delivery status', overviewStatusPhrase(project.statusCounts, 'No features yet')],
    ['Story points', pointsPhrase(project.points)],
    ['Unestimated features', String(scope.unestimatedFeatureCount)],
    ['Open risks', String(project.openFindingCount)],
    [
      'Coverage',
      `Weight ${coverage.weightCoveragePercentage}% · Effort ${coverage.effortCoveragePercentage}% · Schedule ${coverage.scheduleCoveragePercentage}%`,
    ],
  ]);

  const themeRollup = frozenTable(
    'Theme Rollup',
    THEME_ROLLUP_COLUMNS,
    project.themes.map((theme) => [
      `${theme.themeName} (${theme.featureCount === 0 ? 'No features yet' : pluralize(theme.featureCount, 'feature')})`,
      theme.strategyShare === null ? 'Not set' : `${theme.strategyShare}%`,
      overviewStatusPhrase(theme.statusCounts, 'No features yet'),
      pointsPhrase(theme.points),
      overviewPlannedWindow(theme),
      overviewRiskLabel(theme),
    ]),
  );

  return Object.freeze({
    projectId: input.projectId,
    projectRevision: input.projectRevision,
    projectName: sanitizeDocxXmlText(input.projectName),
    generatedAt: input.generatedAt,
    locale: input.locale,
    subtitle: 'Portfolio Overview Summary',
    sections: Object.freeze([]),
    summaryTables: Object.freeze([projectRollup, themeRollup]),
    callouts: overviewCallouts(scope),
    exclusions: Object.freeze({
      totalProjectNodes: project.nodeCount,
      includedNodeCount: scope.orderedNodeIds.length,
      undatedCount: scope.undatedThemeCount,
      collapsedCount: 0,
      outOfWindowCount: 0,
    }),
    style: DEFAULT_DOCUMENT_STYLE,
  });
}

/** Dispatch a scope to its projection builder (Forecast summary vs. outline document). */
export function projectExportDocument(input: ProjectDocumentInput): DocumentProjection {
  if (input.scope.kind === 'ForecastSummary') {
    return projectForecastSummaryDocument({ ...input, scope: input.scope });
  }
  if (input.scope.kind === 'Overview') {
    return projectOverviewDocument({ ...input, scope: input.scope });
  }
  return projectDocument(input);
}
