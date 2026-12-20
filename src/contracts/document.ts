/**
 * DocumentProjection contract (Story 8.2, AD-12, AD-2, AD-11, AD-16).
 *
 * Pure derived projection of the scoped project into a flat, pre-resolved,
 * narrative document structure — never persisted, never in a ChangeSet, no
 * SQLite table. It fixes every structural decision Story 8.2 exists to make:
 * containment + persisted sibling order, verbatim body-text inclusion, untyped
 * node presentation, date/phase presentation, and default professional styles.
 *
 * Every computed figure (dates, phase, acceptance ratios) is carried through
 * from an existing domain function upstream (deriveNodeSchedule,
 * deriveAncestorSpan, resolveEffectiveField, calculateAcceptanceRatio,
 * formatNodeTypeTag) — this contract never recomputes any of them.
 */

import type { NodeType } from '../domain/tree/node.entity';

export interface DocumentAcceptanceCriterionRow {
  readonly nodeId: string;
  readonly title: string;
  readonly bodyText: string | null; // FR-8, included verbatim when authored
  readonly completed: boolean;
}

/**
 * An in-scope `AcceptanceCriterion` whose direct parent cannot receive a folded
 * row (parent out of scope, `null`, another criterion, or absent from the
 * snapshot). Rendered as a top-level checklist row instead of a section heading,
 * so an excluded parent is never pulled into the document — a Gantt window can
 * include a criterion while excluding its parent Feature.
 */
export interface DocumentStandaloneCriterionRow extends DocumentAcceptanceCriterionRow {
  readonly parentId: string | null; // canonical parent id only — never the excluded parent's title
  readonly startDate: string | null; // canonical ISO via deriveNodeSchedule; null renders no date range
  readonly endDate: string | null;
  readonly durationDays: number | null;
}

export interface DocumentOpenQuestionRow {
  readonly questionId: string;
  readonly questionText: string;
  readonly status: 'OPEN' | 'DECIDED';
  readonly decisionText: string | null;
  readonly resolvedAtISO: string | null;
}

export interface DocumentSectionNode {
  readonly nodeId: string;
  readonly parentId: string | null; // null only for a forest root (node.entity.ts's own "vision-tree forest")
  readonly depth: number; // 0-based, containment depth
  readonly headingLevel: number; // min(depth + 1, 6); beyond 6, adapters render a styled paragraph, not an invalid heading
  readonly title: string;
  readonly typeTag: string; // formatNodeTypeTag() output verbatim — 'VISION' | 'THEME' | 'FEATURE' | 'AC' | 'NO TYPE'; AcceptanceCriterion nodes never appear here (see acceptanceCriteria below)
  readonly nodeType: NodeType | null;
  readonly bodyText: string | null; // FR-8, included verbatim, never summarized or truncated
  readonly startDate: string | null; // ISO YYYY-MM-DD via deriveNodeSchedule; null renders no date line
  readonly endDate: string | null;
  readonly durationDays: number | null;
  readonly effectivePhaseName: string | null; // via resolveEffectiveField, same as OutlineNodeReadModel
  readonly effectivePhaseSource: 'explicit' | 'inherited' | 'none';
  readonly completed: boolean;
  readonly acceptanceCriteria: readonly DocumentAcceptanceCriterionRow[]; // this node's direct AcceptanceCriterion children, in sibling order; empty when none
  readonly acceptanceRatioText: string | null; // calculateAcceptanceRatio().ratioText verbatim; null when acceptanceCriteria is empty
  readonly openQuestions: readonly DocumentOpenQuestionRow[]; // Story 16.1/16.4 (E16-AR2): ordered by position ascending
  readonly openQuestionsCount: number; // Story 16.4 (E16-AR2): total, including DECIDED
  readonly siblingIndex: number;
  readonly siblingSetSize: number;
}

export interface DocumentExclusionSummary {
  readonly totalProjectNodes: number;
  readonly includedNodeCount: number; // sections.length + criteria folded into them + standalone criteria
  readonly undatedCount: number; // carried through verbatim from the resolved ViewScope — never recomputed here (AC2, AC3)
  readonly collapsedCount: number; // carried through from the resolved ViewScope
  readonly outOfWindowCount: number; // carried through; 0 unless the originating view was Gantt
}

export interface DocumentStyleTokens {
  readonly headingFontFamily: string;
  readonly bodyFontFamily: string;
  readonly baseFontSizePt: number;
  readonly headingLevelFontSizesPt: Readonly<Record<number, number>>; // keys 1..6
}

export const DEFAULT_DOCUMENT_STYLE: DocumentStyleTokens = Object.freeze({
  headingFontFamily: 'Calibri',
  bodyFontFamily: 'Calibri',
  baseFontSizePt: 11,
  headingLevelFontSizesPt: Object.freeze({ 1: 20, 2: 16, 3: 14, 4: 12, 5: 11, 6: 11 }),
});

/**
 * A compact summary table rendered verbatim (never recomputed) by the summary
 * renderers (DOCX and PPTX).
 *
 * Row-width invariant: every row must satisfy `row.length <= columns.length`.
 * - Shorter rows are right-padded with `''` (never dropped, never reordered).
 * - Unassigned/sparse cells are materialized as `''` into a dense row, so a row
 *   with holes renders a blank cell at each unassigned position.
 * - Wider rows (`row.length > columns.length`) are a projector bug and are
 *   rejected by `normalizeSummaryTableRows` — trailing cells are never silently
 *   discarded from a stakeholder export.
 */
export interface DocumentSummaryTable {
  readonly title: string;
  readonly columns: readonly string[];
  readonly rows: readonly (readonly string[])[];
}

/**
 * Enforce the `DocumentSummaryTable` row-width invariant and materialize every
 * row into a dense, frozen `readonly string[]` of exactly `columns.length`
 * cells (shorter rows right-padded, sparse cells filled with `''`).
 *
 * @throws {RangeError} when a row holds more cells than the table declares
 * columns. The message carries only the XML-sanitized table title, the 0-based
 * row index and the two counts — never cell text, which may be user-authored.
 */
export function normalizeSummaryTableRows(table: DocumentSummaryTable): readonly (readonly string[])[] {
  const count = table.columns.length;
  const normalized = table.rows.map((row, rowIndex) => {
    if (row.length > count) {
      throw new RangeError(
        `Summary table "${sanitizeDocxXmlText(table.title)}" row ${rowIndex} has ${row.length} ${
          row.length === 1 ? 'cell' : 'cells'
        }, exceeding the ${count} declared ${count === 1 ? 'column' : 'columns'}.`,
      );
    }
    // Unconditional dense materialization: a same-length row could still be
    // sparse (holes would make `row.map` skip cells, `undefined` would leak
    // into sanitizers), so every index 0..count-1 is written explicitly.
    return Object.freeze(Array.from({ length: count }, (_, i) => row[i] ?? ''));
  });
  return Object.freeze(normalized);
}

/** A shaded callout block (warning/info) rendered above the summary tables. */
export interface DocumentCallout {
  readonly tone: 'warning' | 'info';
  readonly title: string;
  readonly lines: readonly string[];
}

export interface DocumentProjection {
  readonly projectId: string;
  readonly projectRevision: number;
  readonly projectName: string;
  readonly generatedAt: string; // ISO 8601, from injected ClockPort (FR-55)
  readonly locale: string; // BCP-47 tag, injected; carried through for adapter-side display formatting only — this projection's own date fields stay canonical ISO (AD-8)
  readonly sections: readonly DocumentSectionNode[]; // pre-order, containment + persisted sibling order (AD-11)
  /**
   * In-scope `AcceptanceCriterion` rows whose direct parent cannot receive a
   * folded row (excluded parent, `null` parent, criterion parent, or a parent
   * absent from the snapshot). Omitted entirely when there are none.
   */
  readonly standaloneCriteria?: readonly DocumentStandaloneCriterionRow[];
  readonly exclusions: DocumentExclusionSummary;
  readonly style: DocumentStyleTokens;
  /** Optional banner subtitle; defaults to 'Project Outline & Specification'. */
  readonly subtitle?: string;
  /** Summary tables for non-outline export scopes (Forecast, Overview). */
  readonly summaryTables?: readonly DocumentSummaryTable[];
  /** Callout blocks rendered above the summary tables (warnings, scope notes). */
  readonly callouts?: readonly DocumentCallout[];
}

/** Per-export Word inclusion toggles (export preview dialog). */
export interface DocxExportOptions {
  readonly includeBriefs: boolean;
  readonly includeOpenQuestions: boolean;
}

export const DEFAULT_DOCX_EXPORT_OPTIONS: DocxExportOptions = Object.freeze({
  includeBriefs: true,
  includeOpenQuestions: true,
});

export function resolveDocxExportOptions(options?: Partial<DocxExportOptions>): DocxExportOptions {
  return Object.freeze({
    includeBriefs: options?.includeBriefs ?? DEFAULT_DOCX_EXPORT_OPTIONS.includeBriefs,
    includeOpenQuestions: options?.includeOpenQuestions ?? DEFAULT_DOCX_EXPORT_OPTIONS.includeOpenQuestions,
  });
}

/**
 * Strips characters forbidden by XML 1.0 (C0 controls other than tab/LF/CR,
 * U+FFFE, U+FFFF and unpaired UTF-16 surrogates); valid surrogate pairs survive.
 */
export function sanitizeDocxXmlText(text: string): string {
  return text.replace(
    /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    '',
  );
}

/** Export-ready brief: XML-safe text, or null when nothing readable remains. */
export function normalizeDocxBrief(bodyText: string | null | undefined): string | null {
  if (typeof bodyText !== 'string') return null;
  const sanitized = sanitizeDocxXmlText(bodyText);
  return sanitized.trim().length > 0 ? sanitized : null;
}

/** A brief counts (and renders) only when it has non-whitespace, XML-safe content. */
export function hasAuthoredBrief(bodyText: string | null | undefined): boolean {
  return normalizeDocxBrief(bodyText) !== null;
}

/** Counts derived from a DocumentProjection — the single source of preview truth. */
export interface DocxProjectionCounts {
  readonly sectionCount: number;
  readonly sectionBriefCount: number;
  readonly criterionBriefCount: number;
  readonly briefItemCount: number;
  readonly itemsWithCriteriaCount: number;
  readonly acceptanceCriteriaCount: number;
  /** Rows in `DocumentProjection.standaloneCriteria`; omitted when zero. */
  readonly standaloneCriteriaCount?: number;
  readonly openQuestionItemCount: number;
  readonly openQuestionCount: number;
}

/** Authored counts plus what the chosen options will actually include. */
export interface DocxExportPreviewSummary {
  readonly authoredSectionBriefCount: number;
  readonly authoredCriterionBriefCount: number;
  readonly authoredBriefItemCount: number;
  readonly includedBriefItemCount: number;
  readonly itemsWithCriteriaCount: number;
  readonly acceptanceCriteriaCount: number;
  /** Carried through from the authored counts; omitted when zero. */
  readonly standaloneCriteriaCount?: number;
  readonly authoredOpenQuestionCount: number;
  readonly includedOpenQuestionItemCount: number;
  readonly includedOpenQuestionCount: number;
}
