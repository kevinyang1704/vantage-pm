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
import { createForecastPlan, type ForecastNodeLevel, type ForecastPlan } from '../../domain/forecast/forecast-plan.entity';
import type { ForecastResult } from '../../domain/forecast/forecast-result';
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
import type { ForecastSummaryScope, OverviewScope, ViewScope } from '../../contracts/view-scope';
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

export interface ResolveForecastSummaryScopeInput {
  readonly projectId: string;
  readonly projectRevision: number;
  readonly nodes: readonly Node[];
  readonly plan: ForecastPlan;
  readonly result: ForecastResult;
  /** Milestone group label per scope item; defaults to the settled `nodes` ancestor walk. */
  readonly groupTitle?: (id: string) => string | null;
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
  const arithmetic = result.arithmetic;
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

  const completionValue =
    arithmetic && arithmetic.completionSprint !== null && arithmetic.completionDate !== null
      ? `Sprint ${arithmetic.completionSprint} (${arithmetic.completionDate})${
          arithmetic.asOfDate ? ` · as of ${arithmetic.asOfDate}` : ''
        }`
      : 'Withheld';
  const completionRows: (readonly string[])[] = [
    ['State', FORECAST_STATE_LABEL[result.state]],
    ['Completion', completionValue],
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

const pluralize = (count: number, singular: string): string => `${count} ${singular}${count === 1 ? '' : 's'}`;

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
