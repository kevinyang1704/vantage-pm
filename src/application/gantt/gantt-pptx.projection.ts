/**
 * Gantt -> PPTX slide-plan mapper (Story 8.3 Task 3, AD-12, AD-11).
 *
 * Pure functional core with NO pptxgenjs import. Maps the resolved Story 8.1
 * scope plus phase/dependency inputs into a fully-positioned, framework-agnostic
 * plan. This is the single place AC1's "no recomputed graph facts" and AC2's
 * "matches the preview by construction" are enforced structurally: everything
 * downstream is pure placement of already-computed inch coordinates.
 *
 * It calls resolveGanttPhases / resolveGanttDependencies exactly as
 * GanttTimelineCanvas does, passing a `createDateToUnit` instance scaled to
 * inches — never a second phase-span or dependency-routing algorithm.
 *
 * Multi-slide pagination (FP-516b6882): `buildGanttPptxSlidePlans` partitions the
 * visible rows into contiguous pages that each fit between the header band and
 * the phase rail, repeating the column header, timeline ruler and scale window on
 * every continuation slide. `buildGanttPptxSlidePlan` keeps its historical
 * full-scope single-plan contract for legacy callers.
 */

import type {
  GanttGranularity,
  GanttRow,
  GanttVisibleScopeResult,
  GanttWindowScope,
} from '../../contracts/gantt';
import type { Phase } from '../../domain/phase/phase.entity';
import type { Node } from '../../domain/tree/node.entity';
import type { UnlockEdge } from '../../domain/edge/unlock-edge.entity';
import { createDateToUnit } from './gantt-geometry';
import { resolveGanttPhases } from './gantt-phases';
import { resolveGanttDependencies } from './gantt-dependencies';

export interface GanttPptxGeometryConfig {
  readonly slideWidthIn: number;
  readonly slideHeightIn: number;
  readonly hierarchyColWidthIn: number;
  readonly rowHeightIn: number;
  readonly headerHeightIn: number;
  readonly footerHeightIn: number;
}

export const DEFAULT_GANTT_PPTX_GEOMETRY: GanttPptxGeometryConfig = Object.freeze({
  slideWidthIn: 13.333, // 16:9 widescreen
  slideHeightIn: 7.5,
  hierarchyColWidthIn: 3.5,
  rowHeightIn: 0.28,
  headerHeightIn: 0.5,
  footerHeightIn: 0.4,
});

/** Smallest row pitch the projection will honour (keeps bars/labels legible). */
export const MIN_ROW_HEIGHT_IN = 0.05;

/**
 * Smallest hierarchy column width the projection will honour. Keeps hierarchy
 * labels legible and leaves room for the dependency router's 0.10-inch
 * leftward buffer (`10 / DEPENDENCY_ROUTING_UNITS_PER_INCH`) so connectors
 * targeting the first day of the window never cross `xIn = 0`.
 */
export const MIN_HIERARCHY_COL_WIDTH_IN = 0.5;

/** Height reserved at the bottom of the row stack for the phase rail band. */
const PHASE_BAND_HEIGHT_IN = 0.18;

/** Bar inset/height used whenever a row is tall enough to fit the default bar. */
const BAR_DEFAULT_INSET_IN = 0.03;
const BAR_DEFAULT_HEIGHT_IN = 0.22;

/** Label repeated in the hierarchy column header on continuation slides. */
const HIERARCHY_COLUMN_HEADER_LABEL = 'Hierarchy';

/**
 * Units the shared dependency router works in, per inch of slide geometry.
 * `resolveGanttDependencies` uses pixel-scale offsets (`buffer = 10` and a `2`
 * unit vertical jog, written for `GANTT_ROW_HEIGHT_PX = 28`), so feeding it
 * inches would jog connectors by 10 x 2 inches and push them off-slide. Routing
 * in this unit space keeps those proven offsets and maps them to 0.10 in
 * horizontally and 0.02 in vertically on the slide.
 */
const DEPENDENCY_ROUTING_UNITS_PER_INCH = 100;

export interface GanttPptxSlidePlanInput {
  readonly scope: GanttVisibleScopeResult; // Story 7.3's resolver output (AD-12's GanttVisible)
  readonly phases: readonly Phase[];
  readonly nodes: readonly Node[];
  readonly unlockEdges: readonly UnlockEdge[];
  readonly projectName: string;
  readonly generatedAt: string; // injected clock, ISO instant
  readonly geometry?: Partial<GanttPptxGeometryConfig>;
}

export interface GanttPptxHierarchyLabel {
  readonly nodeId: string;
  readonly text: string;
  readonly xIn: number;
  readonly yIn: number;
  readonly wIn: number;
  readonly hIn: number;
  readonly bold: boolean;
}

export interface GanttPptxBar {
  readonly nodeId: string;
  readonly xIn: number;
  readonly yIn: number;
  readonly wIn: number;
  readonly hIn: number;
  readonly kind: 'authored' | 'derived';
  readonly label: string;
  readonly isClippedLeft: boolean;
  readonly isClippedRight: boolean;
  readonly workstreamHueIndex: number | null; // 1..6, carried verbatim from the row — no recomputation
}

export interface GanttPptxPhaseBand {
  readonly phaseId: string;
  readonly label: string;
  readonly xIn: number;
  readonly yIn: number;
  readonly wIn: number;
  readonly hIn: number;
}

export interface GanttPptxDependencyLine {
  readonly edgeId: string;
  readonly points: readonly { readonly xIn: number; readonly yIn: number }[];
  readonly isViolating: boolean;
}

export interface GanttPptxHeaderColumn {
  readonly label: string;
  readonly xIn: number;
  readonly wIn: number;
}

/** Repeated hierarchy-column caption drawn on continuation slides. */
export interface GanttPptxColumnHeader {
  readonly label: string;
  readonly xIn: number;
  readonly yIn: number;
  readonly wIn: number;
  readonly hIn: number;
}

/** Repeated timeline scale caption drawn on continuation slides. */
export interface GanttPptxScaleWindow {
  readonly dateWindowStart: string;
  readonly dateWindowEnd: string;
  readonly granularity: GanttGranularity;
  readonly label: string;
  readonly xIn: number;
  readonly yIn: number;
  readonly wIn: number;
  readonly hIn: number;
}

/** Slide-space bounds derived once from the geometry, mirrored by the renderer. */
export interface GanttPptxSlideLayout {
  readonly slideWidthIn: number;
  readonly slideHeightIn: number;
  readonly headerHeightIn: number;
  readonly footerHeightIn: number;
  readonly headerTopIn: number;
  readonly headerBandHeightIn: number;
  readonly footerStampYIn: number;
  readonly footerStampHIn: number;
  readonly exclusionSummaryYIn: number;
  readonly exclusionSummaryHIn: number;
  readonly footerWidthIn: number;
}

export interface GanttPptxSlidePlan {
  readonly hierarchyLabels: readonly GanttPptxHierarchyLabel[];
  readonly bars: readonly GanttPptxBar[];
  readonly phaseBands: readonly GanttPptxPhaseBand[];
  readonly dependencyLines: readonly GanttPptxDependencyLine[];
  readonly headerColumns: readonly GanttPptxHeaderColumn[];
  readonly footerStamp: string;
  readonly exclusionSummary: string;
  readonly pageNumber?: number;
  readonly totalPages?: number;
  readonly columnHeader?: GanttPptxColumnHeader;
  readonly scaleWindow?: GanttPptxScaleWindow;
  readonly layout?: GanttPptxSlideLayout;
}

/** Paginated slide-plan alias (multi-slide export API). */
export type GanttSlidePlan = GanttPptxSlidePlan;

/** Format an ISO YYYY-MM-DD date as "D Mon YYYY" (deterministic, no system clock). */
function formatIsoDate(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${d} ${months[m - 1]} ${y}`;
}

/** Human-readable granularity label used by the repeated scale-window caption. */
function granularityLabel(granularity: GanttGranularity): string {
  switch (granularity) {
    case 'week':
      return 'Week';
    case 'month':
      return 'Month';
    case 'quarter':
      return 'Quarter';
  }
}

/** `value` when it is a usable positive finite number, else `fallback`. */
function positiveFiniteOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Normalize a (possibly partial/invalid) geometry override exactly once so that
 * capacity, labels, bars, phase bands, dependency routing and slide layout all
 * agree on the same numbers.
 */
export function normalizeGanttPptxGeometry(
  geometry?: Partial<GanttPptxGeometryConfig>,
): GanttPptxGeometryConfig {
  const slideWidthIn = positiveFiniteOr(geometry?.slideWidthIn, DEFAULT_GANTT_PPTX_GEOMETRY.slideWidthIn);
  const slideHeightIn = positiveFiniteOr(geometry?.slideHeightIn, DEFAULT_GANTT_PPTX_GEOMETRY.slideHeightIn);
  const headerHeightIn = positiveFiniteOr(geometry?.headerHeightIn, DEFAULT_GANTT_PPTX_GEOMETRY.headerHeightIn);
  const footerHeightIn = positiveFiniteOr(geometry?.footerHeightIn, DEFAULT_GANTT_PPTX_GEOMETRY.footerHeightIn);
  // Fall back to the default width for omitted/non-positive/non-finite input, then
  // clamp into [MIN_HIERARCHY_COL_WIDTH_IN, slideWidth - 1.3] so the upper bound is
  // never smaller than the lower bound and dependency routing keeps an on-slide jog.
  const maxHierarchyColWidthIn = Math.max(MIN_HIERARCHY_COL_WIDTH_IN, slideWidthIn - 1.3);
  const hierarchyColWidthIn = Math.min(
    Math.max(
      MIN_HIERARCHY_COL_WIDTH_IN,
      positiveFiniteOr(geometry?.hierarchyColWidthIn, DEFAULT_GANTT_PPTX_GEOMETRY.hierarchyColWidthIn),
    ),
    maxHierarchyColWidthIn,
  );
  const rowHeightIn = Math.max(
    MIN_ROW_HEIGHT_IN,
    positiveFiniteOr(geometry?.rowHeightIn, DEFAULT_GANTT_PPTX_GEOMETRY.rowHeightIn),
  );

  return Object.freeze({
    slideWidthIn,
    slideHeightIn,
    hierarchyColWidthIn,
    rowHeightIn,
    headerHeightIn,
    footerHeightIn,
  });
}

/**
 * Derive the slide-space header/footer bounds from a normalized geometry.
 * Default geometry reproduces the historical inch coordinates exactly.
 */
export function computeSlideLayout(geometry: GanttPptxGeometryConfig): GanttPptxSlideLayout {
  // Header band: keep the historical 0.1 / 0.34 band for the default 0.5 header,
  // otherwise inset a smaller band symmetrically inside the header height so the
  // band never reaches the first row.
  const usesDefaultHeaderBand = geometry.headerHeightIn >= 0.44;
  const headerTopIn = usesDefaultHeaderBand ? 0.1 : geometry.headerHeightIn * 0.1;
  const headerBandHeightIn = usesDefaultHeaderBand
    ? 0.34
    : geometry.headerHeightIn - 2 * headerTopIn;

  const footerWidthIn =
    geometry.slideWidthIn === DEFAULT_GANTT_PPTX_GEOMETRY.slideWidthIn
      ? 12.9
      : Math.max(1, geometry.slideWidthIn - 0.4);

  const usesDefaultFooter =
    geometry.slideHeightIn === DEFAULT_GANTT_PPTX_GEOMETRY.slideHeightIn &&
    geometry.footerHeightIn === DEFAULT_GANTT_PPTX_GEOMETRY.footerHeightIn;

  let footerStampYIn: number;
  let footerStampHIn: number;
  let exclusionSummaryYIn: number;
  let exclusionSummaryHIn: number;

  if (usesDefaultFooter) {
    footerStampYIn = 7.05;
    footerStampHIn = 0.25;
    exclusionSummaryYIn = 7.25;
    exclusionSummaryHIn = 0.2;
  } else {
    const footerTopIn = Math.max(0, geometry.slideHeightIn - geometry.footerHeightIn);
    const effectiveFooterH = Math.max(0, geometry.slideHeightIn - footerTopIn);
    footerStampYIn = footerTopIn;
    footerStampHIn = Math.min(0.25, effectiveFooterH * 0.5);
    exclusionSummaryYIn = footerTopIn + footerStampHIn;
    exclusionSummaryHIn = Math.min(0.2, Math.max(0, geometry.slideHeightIn - exclusionSummaryYIn));
  }

  return Object.freeze({
    slideWidthIn: geometry.slideWidthIn,
    slideHeightIn: geometry.slideHeightIn,
    headerHeightIn: geometry.headerHeightIn,
    footerHeightIn: geometry.footerHeightIn,
    headerTopIn,
    headerBandHeightIn,
    footerStampYIn,
    footerStampHIn,
    exclusionSummaryYIn,
    exclusionSummaryHIn,
    footerWidthIn,
  });
}

/**
 * Maximum number of rows that fit on one slide between the header band and the
 * phase rail. Always a finite integer >= 1.
 */
export function computeMaxRowsPerSlide(geometry?: Partial<GanttPptxGeometryConfig>): number {
  const g = normalizeGanttPptxGeometry(geometry);
  const availableHeight =
    g.slideHeightIn - g.headerHeightIn - g.footerHeightIn - PHASE_BAND_HEIGHT_IN;
  // The 1e-9 epsilon keeps exact multiples from flooring one row short through
  // IEEE-754 drift.
  return Math.max(1, Math.floor((availableHeight + 1e-9) / g.rowHeightIn));
}

/** Repeated timeline scale caption, e.g. "1 Jan 2026 – 31 Jan 2026 (Month)". */
function formatScaleWindowLabel(window: GanttWindowScope): string {
  return `${formatIsoDate(window.dateWindowStart)} – ${formatIsoDate(window.dateWindowEnd)} (${granularityLabel(window.granularity)})`;
}

/**
 * Everything a page shares with every other page of the same export: geometry,
 * slide layout, timeline scale, phase bands, ruler columns and footer text. All
 * geometry normalization happens here — exactly once per export.
 */
interface SharedSlideContext {
  readonly geometry: GanttPptxGeometryConfig;
  readonly layout: GanttPptxSlideLayout;
  readonly ganttLeftIn: number;
  readonly timelineTopIn: number;
  readonly unitsPerDay: number;
  readonly dateToUnit: (date: string, isEnd?: boolean) => number;
  readonly phaseBands: readonly GanttPptxPhaseBand[];
  readonly headerColumns: readonly GanttPptxHeaderColumn[];
  readonly unlockEdges: readonly UnlockEdge[];
  readonly baseFooterStamp: string;
  readonly exclusionSummary: string;
  readonly barInsetIn: number;
  readonly barHeightIn: number;
  readonly scope: GanttVisibleScopeResult;
}

function prepareSharedSlideContext(input: GanttPptxSlidePlanInput): SharedSlideContext {
  const geometry = normalizeGanttPptxGeometry(input.geometry);
  const layout = computeSlideLayout(geometry);
  const { scope } = input;
  const { window } = scope;

  // Gantt area: from hierarchy column right edge to slide width.
  const ganttLeftIn = geometry.hierarchyColWidthIn;
  const ganttWidthIn = Math.max(1, geometry.slideWidthIn - ganttLeftIn - 0.3);
  const timelineTopIn = geometry.headerHeightIn;

  const totalDays = Math.max(
    1,
    (() => {
      const start = new Date(window.dateWindowStart).getTime();
      const end = new Date(window.dateWindowEnd).getTime();
      return Math.round((end - start) / 86_400_000) + 1;
    })(),
  );
  const unitsPerDay = ganttWidthIn / totalDays;

  const dateToUnit = createDateToUnit({
    windowStart: window.dateWindowStart,
    windowEnd: window.dateWindowEnd,
    unitsPerDay,
    totalUnits: ganttWidthIn,
  });

  // Phase bands (reuse resolveGanttPhases verbatim).
  const phaseBands = resolveGanttPhases({
    phases: input.phases,
    nodes: input.nodes,
    dateToX: (d, isEnd) => ganttLeftIn + dateToUnit(d, isEnd),
    windowStart: window.dateWindowStart,
    windowEnd: window.dateWindowEnd,
  }).map((band) =>
    Object.freeze({
      phaseId: band.phaseId,
      label: band.phaseName,
      xIn: band.startX,
      yIn: geometry.slideHeightIn - geometry.footerHeightIn - PHASE_BAND_HEIGHT_IN,
      wIn: Math.max(0.2, band.endX - band.startX),
      hIn: PHASE_BAND_HEIGHT_IN,
    }),
  );

  // Header columns from scope.headerColumns (already pixel-width'd; re-derive inch widths).
  //    Only major interval columns are exported — minor sub-interval guides are
  //    a screen-only presentation aid (E14-NFR1 parity).
  const headerColumns: GanttPptxHeaderColumn[] = scope.headerColumns
    .filter((col) => col.level === 'major')
    .map((col) => {
      const colStart = dateToUnit(col.startDate, false);
      const colEnd = dateToUnit(col.endDate, true);
      return Object.freeze({
        label: col.label,
        xIn: ganttLeftIn + colStart,
        wIn: Math.max(0.05, colEnd - colStart),
      });
    });

  // Footer stamp + exclusion summary.
  const stampTime = formatIsoDate(input.generatedAt.slice(0, 10));
  const baseFooterStamp = `${input.projectName} — Generated ${stampTime}`;

  const exclusions: string[] = [];
  if (scope.undatedCount > 0) exclusions.push(`${scope.undatedCount} undated`);
  if (scope.outOfWindowCount > 0) exclusions.push(`${scope.outOfWindowCount} out of window`);
  if (scope.collapsedCount > 0) exclusions.push(`${scope.collapsedCount} collapsed`);
  const exclusionSummary = exclusions.length > 0 ? `Excluded: ${exclusions.join(', ')}` : 'No exclusions';

  // Bar vertical geometry. Tall rows keep the historical 0.03 inset / 0.22 height;
  // shorter rows scale the bar so it stays strictly inside its own row band.
  const usesDefaultBar =
    geometry.rowHeightIn >= BAR_DEFAULT_HEIGHT_IN + 2 * BAR_DEFAULT_INSET_IN;
  const barInsetIn = usesDefaultBar ? BAR_DEFAULT_INSET_IN : geometry.rowHeightIn * 0.1;
  const barHeightIn = usesDefaultBar
    ? BAR_DEFAULT_HEIGHT_IN
    : geometry.rowHeightIn - 2 * barInsetIn;

  return {
    geometry,
    layout,
    ganttLeftIn,
    timelineTopIn,
    unitsPerDay,
    dateToUnit,
    phaseBands: Object.freeze(phaseBands),
    headerColumns: Object.freeze(headerColumns),
    unlockEdges: input.unlockEdges,
    baseFooterStamp,
    exclusionSummary,
    barInsetIn,
    barHeightIn,
    scope,
  };
}

interface ProjectSlideOptions {
  readonly footerStamp: string;
  readonly columnHeader?: GanttPptxColumnHeader;
  readonly scaleWindow?: GanttPptxScaleWindow;
  readonly pageNumber?: number;
  readonly totalPages?: number;
}

/**
 * Place a slice of already-resolved rows onto one slide. This is the single
 * row-placement helper shared by the legacy full-scope plan builder and the
 * paginated multi-slide builder, so the two can never drift apart.
 */
function projectSlideForRows(
  ctx: SharedSlideContext,
  rows: readonly GanttRow[],
  options: ProjectSlideOptions,
): GanttPptxSlidePlan {
  const { geometry, scope } = ctx;
  const { window } = scope;

  // 1. Hierarchy labels (left column), row placement mirrors GanttHierarchyColumn's indentation.
  const hierarchyLabels: GanttPptxHierarchyLabel[] = [];
  const bars: GanttPptxBar[] = [];

  rows.forEach((row, index) => {
    const topIn = ctx.timelineTopIn + index * geometry.rowHeightIn;
    const indentIn = row.depth * 0.22 + 0.05;
    const isCollapsedParent = row.barKind === 'derived' && row.hasChildren;

    hierarchyLabels.push(
      Object.freeze({
        nodeId: row.nodeId,
        text: row.title,
        xIn: indentIn,
        yIn: topIn,
        wIn: Math.max(0.1, geometry.hierarchyColWidthIn - indentIn - 0.05),
        hIn: geometry.rowHeightIn,
        bold: row.barKind === 'derived' && isCollapsedParent,
      }),
    );

    const startUnit = ctx.dateToUnit(row.startDate, false);
    const endUnit = ctx.dateToUnit(row.endDate, true);
    const isClippedLeft = row.startDate < window.dateWindowStart;
    const isClippedRight = row.endDate > window.dateWindowEnd;
    const barLeft = ctx.ganttLeftIn + startUnit;
    const barWidth = Math.max(ctx.unitsPerDay, endUnit - startUnit);

    bars.push(
      Object.freeze({
        nodeId: row.nodeId,
        xIn: barLeft,
        yIn: topIn + ctx.barInsetIn,
        wIn: barWidth,
        hIn: ctx.barHeightIn,
        kind: row.barKind,
        label: row.title,
        isClippedLeft,
        isClippedRight,
        workstreamHueIndex: row.workstreamHueIndex,
      }),
    );
  });

  // 2. Dependency lines (reuse resolveGanttDependencies verbatim).
  //    The router's offsets are pixel-scale, so page geometry is handed to it in
  //    `DEPENDENCY_ROUTING_UNITS_PER_INCH` units and the resulting vertices are
  //    mapped straight back to inches: 10 units -> 0.10 in, 2 units -> 0.02 in.
  //    Only edges whose endpoints both land on this page are routed, so a
  //    cross-page edge is omitted rather than drawn off-slide.
  const dependencyLines = resolveGanttDependencies({
    visibleRows: rows,
    unlockEdges: ctx.unlockEdges,
    dateToX: (d, isEnd) => (ctx.ganttLeftIn + ctx.dateToUnit(d, isEnd)) * DEPENDENCY_ROUTING_UNITS_PER_INCH,
    rowHeight: geometry.rowHeightIn * DEPENDENCY_ROUTING_UNITS_PER_INCH,
    headerOffset: ctx.timelineTopIn * DEPENDENCY_ROUTING_UNITS_PER_INCH,
  }).map((route) =>
    Object.freeze({
      edgeId: route.edgeId,
      points: Object.freeze(
        route.vertices.map((v) =>
          Object.freeze({
            xIn: v.x / DEPENDENCY_ROUTING_UNITS_PER_INCH,
            yIn: v.y / DEPENDENCY_ROUTING_UNITS_PER_INCH,
          }),
        ),
      ),
      isViolating: route.isViolating,
    }),
  );

  return Object.freeze({
    hierarchyLabels: Object.freeze(hierarchyLabels),
    bars: Object.freeze(bars),
    phaseBands: ctx.phaseBands,
    dependencyLines: Object.freeze(dependencyLines),
    headerColumns: ctx.headerColumns,
    footerStamp: options.footerStamp,
    exclusionSummary: ctx.exclusionSummary,
    ...(options.pageNumber === undefined ? {} : { pageNumber: options.pageNumber }),
    ...(options.totalPages === undefined ? {} : { totalPages: options.totalPages }),
    ...(options.columnHeader === undefined ? {} : { columnHeader: options.columnHeader }),
    ...(options.scaleWindow === undefined ? {} : { scaleWindow: options.scaleWindow }),
    layout: ctx.layout,
  });
}

/**
 * Legacy full-scope single-slide plan: projects EVERY visible row onto one plan,
 * regardless of how many rows that is. Existing callers (including the 2,000-node
 * perf benchmark) rely on this never truncating.
 */
export function buildGanttPptxSlidePlan(input: GanttPptxSlidePlanInput): GanttPptxSlidePlan {
  const ctx = prepareSharedSlideContext(input);
  return projectSlideForRows(ctx, input.scope.visibleRows, {
    footerStamp: ctx.baseFooterStamp,
  });
}

/**
 * Paginated plan: splits `scope.visibleRows` into contiguous, ordered pages of at
 * most `computeMaxRowsPerSlide(geometry)` rows. Continuation slides repeat the
 * hierarchy column header, timeline ruler, scale window, phase rail, exclusion
 * summary and a page-numbered footer stamp.
 */
export function buildGanttPptxSlidePlans(
  input: GanttPptxSlidePlanInput,
): readonly GanttPptxSlidePlan[] {
  const ctx = prepareSharedSlideContext(input);
  const maxRowsPerSlide = computeMaxRowsPerSlide(ctx.geometry);
  const rows = input.scope.visibleRows;

  const rowPages: (typeof rows)[] = [];
  for (let start = 0; start < rows.length; start += maxRowsPerSlide) {
    rowPages.push(rows.slice(start, start + maxRowsPerSlide));
  }
  // Always emit at least one slide, even for an empty scope.
  if (rowPages.length === 0) rowPages.push(rows.slice(0, 0));

  const totalPages = rowPages.length;

  const columnHeader: GanttPptxColumnHeader | undefined =
    totalPages > 1
      ? Object.freeze({
          label: HIERARCHY_COLUMN_HEADER_LABEL,
          xIn: 0.05,
          yIn: ctx.layout.headerTopIn,
          wIn: Math.max(0.5, ctx.geometry.hierarchyColWidthIn - 0.1),
          hIn: ctx.layout.headerBandHeightIn / 2,
        })
      : undefined;

  const scaleWindow: GanttPptxScaleWindow | undefined =
    totalPages > 1
      ? Object.freeze({
          dateWindowStart: ctx.scope.window.dateWindowStart,
          dateWindowEnd: ctx.scope.window.dateWindowEnd,
          granularity: ctx.scope.window.granularity,
          label: formatScaleWindowLabel(ctx.scope.window),
          xIn: 0.05,
          yIn: ctx.layout.headerTopIn + ctx.layout.headerBandHeightIn / 2,
          wIn: Math.max(0.5, ctx.geometry.hierarchyColWidthIn - 0.1),
          hIn: ctx.layout.headerBandHeightIn / 2,
        })
      : undefined;

  const plans = rowPages.map((pageRows, pageIndex) => {
    const pageNumber = pageIndex + 1;
    const footerStamp =
      totalPages > 1 ? `${ctx.baseFooterStamp} — Page ${pageNumber} of ${totalPages}` : ctx.baseFooterStamp;
    return projectSlideForRows(ctx, pageRows, {
      footerStamp,
      pageNumber,
      totalPages,
      ...(columnHeader === undefined ? {} : { columnHeader }),
      ...(scaleWindow === undefined ? {} : { scaleWindow }),
    });
  });

  return Object.freeze(plans);
}
