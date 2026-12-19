/**
 * Gantt visible scope and header column resolution (Story 7.2, Story 7.3, AD-12, FR-44, FR-49).
 *
 * Resolves window filtering, bar clipping bounds, header columns, and exclusion counts.
 * Pure functional arithmetic using Temporal.PlainDate.
 */

import { Temporal } from 'temporal-polyfill';
import type {
  GanttProjection,
  GanttWindowScope,
  GanttVisibleScopeResult,
  GanttHeaderColumn,
  GanttGranularity,
  GanttRow,
  GanttExcludedItem,
  GanttExcludedThemeGroup,
} from '../../contracts/gantt';
import type { Node } from '../../domain/tree/node.entity';
import { deriveNodeSchedule } from '../../domain/tree/schedule.policy';

export interface ResolveGanttScopeInput {
  readonly projection: GanttProjection;
  readonly window: GanttWindowScope;
  readonly collapsedNodeIds?: readonly string[] | ReadonlySet<string>;
  readonly pixelsPerDay?: number;
}

export function getPixelsPerDayForGranularity(granularity: GanttGranularity): number {
  switch (granularity) {
    case 'week':
      return 18; // ~126px per week
    case 'month':
      return 6;  // ~180px per month
    case 'quarter':
      return 2.5; // ~225px per quarter
  }
}

export interface GanttFitZoom {
  readonly pixelsPerDay: number;
  /** The scale that labels the header and snaps drags at this zoom. */
  readonly granularity: GanttGranularity;
}

/**
 * The zoom that shows the whole window in `viewportPx` without horizontal
 * scrolling (the Fit control). Unlike the three fixed scales, this zoom is
 * continuous: a multi-year project zooms out past Quarter, a short one zooms
 * in past Week. The header uses the finest scale whose fixed zoom is no
 * denser than the fit, so its labels are never more crowded than that
 * scale's own.
 */
export function fitGanttZoom(
  windowStart: string,
  windowEnd: string,
  viewportPx: number,
  granularity?: GanttGranularity,
): GanttFitZoom {
  const start = Temporal.PlainDate.from(windowStart);
  const end = Temporal.PlainDate.from(windowEnd);
  const totalDays = Math.max(1, start.until(end, { largestUnit: 'day' }).days + 1);
  const pixelsPerDay = Math.max(0.01, Math.max(1, viewportPx) / totalDays);
  const resolvedGranularity: GanttGranularity =
    granularity ??
    (pixelsPerDay >= getPixelsPerDayForGranularity('week')
      ? 'week'
      : pixelsPerDay >= getPixelsPerDayForGranularity('month')
        ? 'month'
        : 'quarter');
  return Object.freeze({ pixelsPerDay, granularity: resolvedGranularity });
}

/** Calendar-aligned, fixed ruler. Panning never participates in this calculation. */
export function horizonGanttZoom(
  rangeStart: string,
  rangeEnd: string,
  viewportPx: number,
  granularity: GanttGranularity,
): GanttFitZoom & Readonly<{ dateWindowStart: string; dateWindowEnd: string; horizonDays: number }> {
  const date = Temporal.PlainDate.from(rangeStart);
  const start = granularity === 'week'
    ? date.subtract({ days: date.dayOfWeek - 1 })
    : date.with({ day: 1, ...(granularity === 'quarter' ? { month: Math.floor((date.month - 1) / 3) * 3 + 1 } : {}) });
  const exclusiveEnd = granularity === 'week' ? start.add({ days: 84 })
    : start.add({ months: granularity === 'month' ? 6 : 12 });
  const horizonDays = start.until(exclusiveEnd, { largestUnit: 'day' }).days;
  const horizonEnd = exclusiveEnd.subtract({ days: 1 }).toString();
  const width = Number.isFinite(viewportPx) ? Math.max(1, viewportPx) : 1;
  return Object.freeze({
    dateWindowStart: start.toString(),
    dateWindowEnd: rangeEnd > horizonEnd ? rangeEnd : horizonEnd,
    horizonDays,
    pixelsPerDay: width / horizonDays,
    granularity,
  });
}

export function generateHeaderColumns(
  windowStart: string,
  windowEnd: string,
  granularity: GanttGranularity,
  pixelsPerDay: number,
): readonly GanttHeaderColumn[] {
  const start = Temporal.PlainDate.from(windowStart);
  const end = Temporal.PlainDate.from(windowEnd);
  const columns: GanttHeaderColumn[] = [];

  if (granularity === 'month') {
    let current = start.with({ day: 1 });
    while (Temporal.PlainDate.compare(current, end) <= 0) {
      const nextMonth = current.add({ months: 1 });
      const monthEnd = nextMonth.subtract({ days: 1 });

      const visibleStart = Temporal.PlainDate.compare(current, start) < 0 ? start : current;
      const visibleEnd = Temporal.PlainDate.compare(monthEnd, end) > 0 ? end : monthEnd;
      const days = visibleStart.until(visibleEnd, { largestUnit: 'day' }).days + 1;

      const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      const label = `${monthNames[current.month - 1]} ${current.year}`;

      columns.push({
        id: `month-${current.year}-${current.month}`,
        label,
        startDate: visibleStart.toString(),
        endDate: visibleEnd.toString(),
        pixelWidth: days * pixelsPerDay,
        level: 'major',
      });

      // Minor week-start guides within the month (E14-FR2, E14-AR3): faint
      // sub-interval boundaries that help scanning without forming walls.
      let weekStart = visibleStart;
      while (Temporal.PlainDate.compare(weekStart.add({ days: 7 }), visibleEnd) < 0) {
        const nextWeek = weekStart.add({ days: 7 });
        columns.push({
          id: `month-${current.year}-${current.month}-week-${nextWeek.toString()}`,
          label: '',
          startDate: nextWeek.toString(),
          endDate: nextWeek.toString(),
          pixelWidth: 0,
          level: 'minor',
        });
        weekStart = nextWeek;
      }

      current = nextMonth;
    }
  } else if (granularity === 'quarter') {
    // Quarter starts at month 1, 4, 7, 10
    const startQuarterMonth = Math.floor((start.month - 1) / 3) * 3 + 1;
    let current = start.with({ month: startQuarterMonth, day: 1 });

    while (Temporal.PlainDate.compare(current, end) <= 0) {
      const nextQuarter = current.add({ months: 3 });
      const quarterEnd = nextQuarter.subtract({ days: 1 });

      const visibleStart = Temporal.PlainDate.compare(current, start) < 0 ? start : current;
      const visibleEnd = Temporal.PlainDate.compare(quarterEnd, end) > 0 ? end : quarterEnd;
      const days = visibleStart.until(visibleEnd, { largestUnit: 'day' }).days + 1;

      const qNum = Math.floor((current.month - 1) / 3) + 1;
      const label = `Q${qNum} ${current.year}`;

      columns.push({
        id: `quarter-${current.year}-Q${qNum}`,
        label,
        startDate: visibleStart.toString(),
        endDate: visibleEnd.toString(),
        pixelWidth: days * pixelsPerDay,
        level: 'major',
      });

      // Minor month-start guides within the quarter.
      let monthStart = visibleStart.with({ day: 1 });
      while (Temporal.PlainDate.compare(monthStart.add({ months: 1 }), visibleEnd) < 0) {
        const nextMonth = monthStart.add({ months: 1 });
        columns.push({
          id: `quarter-${current.year}-Q${qNum}-month-${nextMonth.toString()}`,
          label: '',
          startDate: nextMonth.toString(),
          endDate: nextMonth.toString(),
          pixelWidth: 0,
          level: 'minor',
        });
        monthStart = nextMonth;
      }

      current = nextQuarter;
    }
  } else {
    // Week granularity (7-day intervals) — the finest tier; no minor guides.
    let current = start;
    let weekIndex = 1;
    while (Temporal.PlainDate.compare(current, end) <= 0) {
      const nextWeek = current.add({ days: 7 });
      const weekEnd = nextWeek.subtract({ days: 1 });

      const visibleEnd = Temporal.PlainDate.compare(weekEnd, end) > 0 ? end : weekEnd;
      const days = current.until(visibleEnd, { largestUnit: 'day' }).days + 1;

      const label = `W${weekIndex} (${current.month}/${current.day})`;

      columns.push({
        id: `week-${current.toString()}`,
        label,
        startDate: current.toString(),
        endDate: visibleEnd.toString(),
        pixelWidth: days * pixelsPerDay,
        level: 'major',
      });

      current = nextWeek;
      weekIndex++;
    }
  }

  return Object.freeze(columns);
}

export function resolveGanttVisibleScope(input: ResolveGanttScopeInput): GanttVisibleScopeResult {
  const { projection, window, collapsedNodeIds } = input;
  const collapsedSet = new Set(collapsedNodeIds ?? []);
  const pixelsPerDay = input.pixelsPerDay ?? getPixelsPerDayForGranularity(window.granularity);

  // 1. Compute collapse exclusion set
  // When a parent is collapsed, its descendants are excluded from visible rows
  const hiddenNodeIds = new Set<string>();
  const parentIdMap = new Map<string, string | null>();

  for (const row of projection.rows) {
    parentIdMap.set(row.nodeId, row.parentId);
  }

  for (const row of projection.rows) {
    let curr = row.parentId;
    while (curr !== null) {
      if (collapsedSet.has(curr)) {
        hiddenNodeIds.add(row.nodeId);
        break;
      }
      curr = parentIdMap.get(curr) ?? null;
    }
  }

  let collapsedCount = 0;
  let outOfWindowCount = 0;
  const outOfWindowRows: GanttRow[] = [];

  const visibleRows = projection.rows.filter((row) => {
    // Check collapse exclusion
    if (hiddenNodeIds.has(row.nodeId)) {
      collapsedCount++;
      return false;
    }

    // Check window intersection: row interval [startDate, endDate] overlaps [dateWindowStart, dateWindowEnd]
    const intersects = row.startDate <= window.dateWindowEnd && row.endDate >= window.dateWindowStart;
    if (!intersects) {
      outOfWindowCount++;
      outOfWindowRows.push(row);
      return false;
    }

    return true;
  });

  const headerColumns = generateHeaderColumns(
    window.dateWindowStart,
    window.dateWindowEnd,
    window.granularity,
    pixelsPerDay,
  );

  return Object.freeze({
    visibleRows: Object.freeze(visibleRows),
    totalProjectNodes: projection.totalProjectNodes,
    datedNodeCount: projection.datedNodeCount,
    undatedCount: projection.undatedCount,
    outOfWindowCount,
    collapsedCount,
    window,
    headerColumns,
    outOfWindowRows: Object.freeze(outOfWindowRows),
  });
}

/* ── Exclusion disclosure selectors (pure) ─────────────────────────────── */

type Buckets = Map<string | null, { themeId: string | null; themeTitle: string; items: GanttExcludedItem[] }>;

const byPosition = (a: Node, b: Node): number =>
  a.position < b.position ? -1 : a.position > b.position ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

function addToBucket(buckets: Buckets, item: GanttExcludedItem): void {
  const existing = buckets.get(item.themeId);
  if (existing) existing.items.push(item);
  else buckets.set(item.themeId, { themeId: item.themeId, themeTitle: item.themeTitle, items: [item] });
}

/** First-seen document order, with the unthemed bucket pinned last. */
function freezeGroups(buckets: Buckets): readonly GanttExcludedThemeGroup[] {
  const ordered = [...buckets.values()].filter((b) => b.themeId !== null).concat(buckets.get(null) ?? []);
  return Object.freeze(ordered.map((b) => Object.freeze({ ...b, items: Object.freeze([...b.items]) })));
}

/** Every undated node grouped under its nearest Theme; totals equal `undatedCount`. */
export function resolveGanttUndatedGroups(nodes: readonly Node[]): readonly GanttExcludedThemeGroup[] {
  const childrenMap = new Map<string | null, Node[]>();
  for (const node of nodes) {
    const siblings = childrenMap.get(node.parentId ?? null);
    if (siblings) siblings.push(node);
    else childrenMap.set(node.parentId ?? null, [node]);
  }
  for (const siblings of childrenMap.values()) siblings.sort(byPosition);
  // Bottom-up datedness matching `projectGantt`, memoized and cycle-guarded.
  const memo = new Map<string, boolean>();
  const isDated = (node: Node): boolean => {
    const cached = memo.get(node.id);
    if (cached !== undefined) return cached;
    memo.set(node.id, false);
    const s = deriveNodeSchedule({ startDate: node.startDate, endDate: node.endDate, durationDays: node.durationDays, sourceMode: node.scheduleSourceMode });
    const dated = (s.isValid && s.startDate !== null && s.endDate !== null) || (childrenMap.get(node.id) ?? []).some(isDated);
    memo.set(node.id, dated);
    return dated;
  };
  const buckets: Buckets = new Map();
  const visited = new Set<string>();
  const add = (node: Node, themeId: string | null, themeTitle: string): void =>
    addToBucket(buckets, Object.freeze({ nodeId: node.id, title: node.title, nodeType: node.nodeType, themeId, themeTitle, startDate: null, endDate: null, canClear: false }));
  const visit = (node: Node, nearest: { id: string; title: string } | null): void => {
    if (visited.has(node.id)) return;
    visited.add(node.id);
    const theme = node.nodeType === 'Theme' ? { id: node.id, title: node.title || 'Untitled Theme' } : nearest;
    if (!isDated(node)) add(node, theme?.id ?? null, theme?.title ?? 'Ungrouped');
    for (const child of childrenMap.get(node.id) ?? []) visit(child, theme);
  };
  for (const root of childrenMap.get(null) ?? []) visit(root, null);
  // Unreachable nodes (missing parent or parent cycle) are undated in `projectGantt` too.
  for (const node of nodes) if (!visited.has(node.id)) { visited.add(node.id); add(node, null, 'Ungrouped'); }
  return freezeGroups(buckets);
}

/** The dated rows the window filtered out, grouped by workstream Theme. */
export function resolveGanttOutOfWindowGroups(outOfWindowRows: readonly GanttRow[], nodes: readonly Node[]): readonly GanttExcludedThemeGroup[] {
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const buckets: Buckets = new Map();
  for (const row of outOfWindowRows) {
    const themeId = row.workstreamId;
    const node = nodeById.get(row.nodeId);
    addToBucket(buckets, Object.freeze({
      nodeId: row.nodeId, title: row.title, nodeType: row.nodeType, themeId,
      themeTitle: themeId === null ? 'Ungrouped' : nodeById.get(themeId)?.title || 'Untitled Theme',
      startDate: row.startDate, endDate: row.endDate, canClear: Boolean(node?.startDate || node?.endDate || node?.durationDays),
    }));
  }
  return freezeGroups(buckets);
}
