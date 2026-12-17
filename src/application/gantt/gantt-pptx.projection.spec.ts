import { describe, it, expect } from 'vitest';
import {
  buildGanttPptxSlidePlan,
  buildGanttPptxSlidePlans,
  computeMaxRowsPerSlide,
  DEFAULT_GANTT_PPTX_GEOMETRY,
  MIN_HIERARCHY_COL_WIDTH_IN,
  MIN_ROW_HEIGHT_IN,
  normalizeGanttPptxGeometry,
  type GanttPptxGeometryConfig,
  type GanttPptxSlidePlanInput,
} from './gantt-pptx.projection';
import type { GanttVisibleScopeResult } from '../../contracts/gantt';
import { projectGantt } from './gantt.projection';
import { resolveGanttVisibleScope } from './gantt-scope';
import { createNode, type Node } from '../../domain/tree/node.entity';
import { createPhase, type Phase } from '../../domain/phase/phase.entity';
import type { UnlockEdge } from '../../domain/edge/unlock-edge.entity';

const P = '019ffe00-0000-7000-8000-000000000001';
const R = '019ffe00-0000-7000-8000-000000000010';
const F1 = '019ffe00-0000-7000-8000-000000000020';
const F2 = '019ffe00-0000-7000-8000-000000000021';
const PH1 = '019ffe00-0000-7000-8000-000000000030';

function n(overrides: Partial<Node>): Node {
  return createNode({ id: '019ffe00-0000-7000-8000-000000000090', projectId: P, position: 0n, ...overrides });
}

const root = createNode({ id: R, projectId: P, position: 0n, title: 'Theme', nodeType: 'Theme' });
const feat1 = createNode({
  id: F1, projectId: P, parentId: R, position: 0n, title: 'Feature One', nodeType: 'Feature',
  startDate: '2026-01-01', endDate: '2026-01-15', durationDays: 15, scheduleSourceMode: 'start_end',
});
const feat2 = createNode({
  id: F2, projectId: P, parentId: R, position: 1n, title: 'Feature Two', nodeType: 'Feature',
  startDate: '2026-01-10', endDate: '2026-01-31', durationDays: 22, scheduleSourceMode: 'start_end',
});
const phase = createPhase({ id: PH1, projectId: P, name: 'Phase A', position: 0n });
const nodes = [root, feat1, feat2];

function buildScope(collapsedNodeIds: readonly string[] = []) {
  const projection = projectGantt({ projectId: P, projectRevision: 3, nodes });
  return resolveGanttVisibleScope({
    projection,
    window: { dateWindowStart: '2026-01-01', dateWindowEnd: '2026-01-31', granularity: 'month' },
    collapsedNodeIds,
  });
}

describe('buildGanttPptxSlidePlan (Story 8.3 Task 3)', () => {
  it('builds hierarchy labels and bars for visible rows with authored/derived distinction', () => {
    const plan = buildGanttPptxSlidePlan({
      scope: buildScope(),
      phases: [phase],
      nodes,
      unlockEdges: [],
      projectName: 'Sample',
      generatedAt: '2026-08-16T12:00:00Z',
    });

    // root is derived, two features authored
    expect(plan.bars.length).toBe(3);
    const rootBar = plan.bars.find((b) => b.nodeId === R)!;
    expect(rootBar.kind).toBe('derived');
    const f1 = plan.bars.find((b) => b.nodeId === F1)!;
    expect(f1.kind).toBe('authored');
    // derived bars are visually distinct (kind field)
    expect(rootBar.kind).not.toBe(f1.kind);

    // hierarchy indentation by depth
    const rootLabel = plan.hierarchyLabels.find((l) => l.nodeId === R)!;
    const f1Label = plan.hierarchyLabels.find((l) => l.nodeId === F1)!;
    expect(f1Label.xIn).toBeGreaterThan(rootLabel.xIn);
  });

  it('clips bars at the window edges', () => {
    // Feature Two ends exactly at the window end -> not clipped right
    const plan = buildGanttPptxSlidePlan({
      scope: buildScope(),
      phases: [],
      nodes,
      unlockEdges: [],
      projectName: 'Sample',
      generatedAt: '2026-08-16T12:00:00Z',
    });
    const f2 = plan.bars.find((b) => b.nodeId === F2)!;
    expect(f2.isClippedRight).toBe(false);
    expect(f2.isClippedLeft).toBe(false);
  });

  it('carries each row\'s workstreamHueIndex onto its bar verbatim', () => {
    const scope = buildScope();
    const plan = buildGanttPptxSlidePlan({
      scope,
      phases: [],
      nodes,
      unlockEdges: [],
      projectName: 'Sample',
      generatedAt: '2026-08-16T12:00:00Z',
    });
    // root is a Theme -> workstream 1; its features inherit it.
    for (const bar of plan.bars) {
      const row = scope.visibleRows.find((r) => r.nodeId === bar.nodeId)!;
      expect(bar.workstreamHueIndex).toBe(row.workstreamHueIndex);
    }
    expect(plan.bars.every((b) => b.workstreamHueIndex === 1)).toBe(true);
  });

  it('emits a violating dependency line', () => {
    const edge: UnlockEdge = { id: 'e1', projectId: P, sourceNodeId: F1, targetNodeId: F2 };
    const plan = buildGanttPptxSlidePlan({
      scope: buildScope(),
      phases: [],
      nodes,
      unlockEdges: [edge],
      projectName: 'Sample',
      generatedAt: '2026-08-16T12:00:00Z',
    });
    expect(plan.dependencyLines.length).toBe(1);
    expect(plan.dependencyLines[0].edgeId).toBe('e1');
    // target starts (Jan 10) before source ends (Jan 15) -> violating
    expect(plan.dependencyLines[0].isViolating).toBe(true);
    expect(plan.dependencyLines[0].points.length).toBeGreaterThanOrEqual(2);
  });

  it('builds exclusionSummary and footerStamp from known counts/timestamp', () => {
    // Collapse the root -> features excluded (collapsedCount), root stays (derived)
    const plan = buildGanttPptxSlidePlan({
      scope: buildScope([R]),
      phases: [],
      nodes,
      unlockEdges: [],
      projectName: 'Sample Project',
      generatedAt: '2026-08-16T12:00:00Z',
    });
    expect(plan.footerStamp).toBe('Sample Project — Generated 16 Aug 2026');
    // collapsed count includes the two feature rows hidden under collapsed root
    expect(plan.exclusionSummary).toContain('collapsed');
    expect(plan.exclusionSummary).toContain('2 collapsed');
  });

  it('respects the geometry config', () => {
    const plan = buildGanttPptxSlidePlan({
      scope: buildScope(),
      phases: [],
      nodes,
      unlockEdges: [],
      projectName: 'Sample',
      generatedAt: '2026-08-16T12:00:00Z',
      geometry: { rowHeightIn: 0.5, headerHeightIn: 0.6 },
    });
    const firstLabel = plan.hierarchyLabels[0];
    // first row top = headerHeightIn
    expect(firstLabel.yIn).toBeCloseTo(0.6, 5);
  });

  it('never sorts rows — preserves scope.visibleRows order', () => {
    const plan = buildGanttPptxSlidePlan({
      scope: buildScope(),
      phases: [],
      nodes,
      unlockEdges: [],
      projectName: 'Sample',
      generatedAt: '2026-08-16T12:00:00Z',
    });
    // visible order is [root, feat1, feat2]
    expect(plan.bars.map((b) => b.nodeId)).toEqual([R, F1, F2]);
    expect(plan.hierarchyLabels.map((l) => l.nodeId)).toEqual([R, F1, F2]);
  });
});

// ---------------------------------------------------------------------------
// Multi-slide pagination (FP-516b6882)
// ---------------------------------------------------------------------------

const PAGE_PROJECT_ID = '019ffe00-0000-7000-8000-0000000000a0';

/**
 * Build a scope with exactly `rowCount` visible rows: flat, authored features in
 * document order, so visible-row order is deterministic and page sizes are exact.
 */
function buildLargeScope(rowCount: number): GanttVisibleScopeResult {
  const features: Node[] = [];
  for (let index = 0; index < rowCount; index += 1) {
    const suffix = (index + 1).toString(16).padStart(12, '0');
    features.push(
      createNode({
        id: `019ffe00-0000-7000-8000-${suffix}`,
        projectId: PAGE_PROJECT_ID,
        position: BigInt(index),
        title: `Row ${index}`,
        nodeType: 'Feature',
        startDate: '2026-01-01',
        endDate: '2026-01-15',
        durationDays: 15,
        scheduleSourceMode: 'start_end',
      }),
    );
  }
  const projection = projectGantt({
    projectId: PAGE_PROJECT_ID,
    projectRevision: 1,
    nodes: features,
  });
  const scope = resolveGanttVisibleScope({
    projection,
    window: {
      dateWindowStart: '2026-01-01',
      dateWindowEnd: '2026-01-31',
      granularity: 'month',
    },
    collapsedNodeIds: [],
  });
  // Guard the fixture itself: exactly `rowCount` rows, in order.
  expect(scope.visibleRows.map((r) => r.title)).toEqual(features.map((f) => f.title));
  return scope;
}

function paginationInput(
  rowCount: number,
  geometry?: Partial<GanttPptxGeometryConfig>,
): GanttPptxSlidePlanInput {
  return {
    scope: buildLargeScope(rowCount),
    phases: [],
    nodes: [],
    unlockEdges: [],
    projectName: 'Sample',
    generatedAt: '2026-08-16T12:00:00Z',
    ...(geometry === undefined ? {} : { geometry }),
  };
}

describe('normalizeGanttPptxGeometry / computeMaxRowsPerSlide', () => {
  it('returns the default capacity for the default geometry', () => {
    expect(computeMaxRowsPerSlide()).toBe(22);
    expect(computeMaxRowsPerSlide(DEFAULT_GANTT_PPTX_GEOMETRY)).toBe(22);
    expect(normalizeGanttPptxGeometry()).toEqual(DEFAULT_GANTT_PPTX_GEOMETRY);
  });

  it('scales capacity with custom rowHeightIn and slideHeightIn', () => {
    // available = 7.5 - 0.5 - 0.4 - 0.18 = 6.42
    expect(computeMaxRowsPerSlide({ rowHeightIn: 0.1 })).toBe(64);
    // custom taller slide: available = 10 - 0.5 - 0.4 - 0.18 = 8.92
    expect(computeMaxRowsPerSlide({ slideHeightIn: 10 })).toBe(31);
    // custom taller slide AND short rows
    expect(computeMaxRowsPerSlide({ slideHeightIn: 10, rowHeightIn: 0.2 })).toBe(44);
  });

  it('falls back to defaults for non-positive and non-finite geometry fields', () => {
    expect(normalizeGanttPptxGeometry({ slideWidthIn: 0 })).toEqual(DEFAULT_GANTT_PPTX_GEOMETRY);
    expect(normalizeGanttPptxGeometry({ slideHeightIn: -1 })).toEqual(DEFAULT_GANTT_PPTX_GEOMETRY);
    expect(normalizeGanttPptxGeometry({ headerHeightIn: Number.NaN })).toEqual(DEFAULT_GANTT_PPTX_GEOMETRY);
    expect(normalizeGanttPptxGeometry({ footerHeightIn: Number.POSITIVE_INFINITY })).toEqual(
      DEFAULT_GANTT_PPTX_GEOMETRY,
    );
    expect(normalizeGanttPptxGeometry({ hierarchyColWidthIn: 0 })).toEqual(DEFAULT_GANTT_PPTX_GEOMETRY);
    expect(computeMaxRowsPerSlide({ slideHeightIn: Number.NaN, headerHeightIn: Number.POSITIVE_INFINITY })).toBe(22);
  });

  it('clamps tiny row heights to MIN_ROW_HEIGHT_IN and tiny slides to one row', () => {
    const tinyRow = normalizeGanttPptxGeometry({ rowHeightIn: 0.001 });
    expect(tinyRow.rowHeightIn).toBe(MIN_ROW_HEIGHT_IN);
    // available height below one row -> at least one row per slide
    expect(computeMaxRowsPerSlide({ slideHeightIn: 1, headerHeightIn: 0.5, footerHeightIn: 0.4 })).toBe(1);
    expect(computeMaxRowsPerSlide({ rowHeightIn: 0 })).toBe(22);
  });

  it('clamps the hierarchy column width so the timeline keeps non-negative width', () => {
    const narrow = normalizeGanttPptxGeometry({ slideWidthIn: 2, hierarchyColWidthIn: 3.5 });
    expect(narrow.hierarchyColWidthIn).toBeCloseTo(0.7, 10);
    expect(narrow.slideWidthIn).toBe(2);
  });

  it('clamps tiny positive hierarchy column widths up to MIN_HIERARCHY_COL_WIDTH_IN', () => {
    expect(MIN_HIERARCHY_COL_WIDTH_IN).toBe(0.5);
    for (const hierarchyColWidthIn of [0.05, 0.09, 0.49]) {
      expect(normalizeGanttPptxGeometry({ hierarchyColWidthIn }).hierarchyColWidthIn).toBe(
        MIN_HIERARCHY_COL_WIDTH_IN,
      );
    }
    // The bound itself and values above it inside the slide width are preserved.
    expect(
      normalizeGanttPptxGeometry({ hierarchyColWidthIn: MIN_HIERARCHY_COL_WIDTH_IN }).hierarchyColWidthIn,
    ).toBe(MIN_HIERARCHY_COL_WIDTH_IN);
    expect(normalizeGanttPptxGeometry({ hierarchyColWidthIn: 0.6 }).hierarchyColWidthIn).toBeCloseTo(0.6, 10);
    // A narrow slide paired with a tiny hierarchy width keeps the floor and never inverts the bounds.
    expect(normalizeGanttPptxGeometry({ slideWidthIn: 1.5, hierarchyColWidthIn: 0.05 }).hierarchyColWidthIn).toBe(
      MIN_HIERARCHY_COL_WIDTH_IN,
    );
  });

  it('substitutes the default hierarchy width for invalid widths before the slide-dependent clamp', () => {
    for (const hierarchyColWidthIn of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      // Default 3.5 clamps down to slideWidthIn - 1.3 on a 2-inch slide...
      expect(normalizeGanttPptxGeometry({ slideWidthIn: 2, hierarchyColWidthIn }).hierarchyColWidthIn).toBeCloseTo(
        0.7,
        10,
      );
      // ...and to MIN_HIERARCHY_COL_WIDTH_IN once slideWidthIn - 1.3 drops below the floor.
      expect(normalizeGanttPptxGeometry({ slideWidthIn: 1.5, hierarchyColWidthIn }).hierarchyColWidthIn).toBe(
        MIN_HIERARCHY_COL_WIDTH_IN,
      );
      // On the default slide width the invalid input falls back to 3.5 verbatim.
      expect(normalizeGanttPptxGeometry({ hierarchyColWidthIn }).hierarchyColWidthIn).toBe(
        DEFAULT_GANTT_PPTX_GEOMETRY.hierarchyColWidthIn,
      );
    }
  });
});

describe('geometry consistency across capacity, labels, bars and dependency routing', () => {
  it('normalizes rowHeightIn 0 / NaN to 0.28 everywhere', () => {
    for (const rowHeightIn of [0, Number.NaN]) {
      const input = paginationInput(3, { rowHeightIn });
      const plan = buildGanttPptxSlidePlan(input);

      expect(computeMaxRowsPerSlide(input.geometry)).toBe(22);
      plan.hierarchyLabels.forEach((label, index) => {
        expect(label.hIn).toBe(0.28);
        expect(label.yIn).toBeCloseTo(0.5 + index * 0.28, 10);
      });
      for (const bar of plan.bars) {
        const label = plan.hierarchyLabels.find((l) => l.nodeId === bar.nodeId)!;
        expect(bar.yIn).toBeCloseTo(label.yIn + 0.03, 10);
        expect(bar.hIn).toBe(0.22);
      }
      for (const line of plan.dependencyLines) {
        for (const point of line.points) {
          expect(Number.isFinite(point.xIn)).toBe(true);
          expect(Number.isFinite(point.yIn)).toBe(true);
        }
      }
    }
  });

  it('keeps 0.1-inch rows, bars and dependency routes non-overlapping', () => {
    const geometry = { rowHeightIn: 0.1 };
    const scope = buildLargeScope(3);
    const plan = buildGanttPptxSlidePlan({
      scope,
      phases: [],
      nodes: [],
      unlockEdges: [
        { id: 'edge-1', projectId: PAGE_PROJECT_ID, sourceNodeId: scope.visibleRows[0].nodeId, targetNodeId: scope.visibleRows[1].nodeId },
      ],
      projectName: 'Sample',
      generatedAt: '2026-08-16T12:00:00Z',
      geometry,
    });

    expect(computeMaxRowsPerSlide(geometry)).toBe(64);

    plan.hierarchyLabels.forEach((label, index) => {
      expect(label.hIn).toBeCloseTo(0.1, 10);
      expect(label.yIn).toBeCloseTo(0.5 + index * 0.1, 10);
    });
    plan.bars.forEach((bar, index) => {
      const label = plan.hierarchyLabels.find((l) => l.nodeId === bar.nodeId)!;
      expect(label.yIn).toBeCloseTo(0.5 + index * 0.1, 10);
      expect(bar.yIn).toBeGreaterThanOrEqual(label.yIn);
      expect(bar.yIn + bar.hIn).toBeLessThanOrEqual(label.yIn + label.hIn);
      // Zero overlap with the next row band and with the phase rail.
      expect(bar.yIn + bar.hIn).toBeLessThanOrEqual(label.yIn + 0.1);
      expect(bar.yIn + bar.hIn).toBeLessThan(6.92);
    });
    expect(plan.dependencyLines.length).toBe(1);
    const layout = plan.layout!;
    const upper = layout.headerHeightIn;
    const lower = layout.slideHeightIn - layout.footerHeightIn - 0.18;
    for (const point of plan.dependencyLines[0].points) {
      expect(Number.isFinite(point.xIn)).toBe(true);
      expect(Number.isFinite(point.yIn)).toBe(true);
      // Routing offsets must scale with the 0.1-inch row pitch, not screen
      // pixels, so the whole connector stays inside the slide.
      expect(point.xIn).toBeGreaterThanOrEqual(0);
      expect(point.xIn).toBeLessThanOrEqual(layout.slideWidthIn);
      expect(point.yIn).toBeGreaterThanOrEqual(upper);
      expect(point.yIn).toBeLessThanOrEqual(lower);
    }
  });

  it('routes overlapping dependencies on-slide when a narrow hierarchy column was requested', () => {
    const scope = buildLargeScope(2);
    const input: GanttPptxSlidePlanInput = {
      scope,
      phases: [],
      nodes: [],
      unlockEdges: [
        {
          id: 'edge-narrow',
          projectId: PAGE_PROJECT_ID,
          sourceNodeId: scope.visibleRows[0].nodeId,
          targetNodeId: scope.visibleRows[1].nodeId,
        },
      ],
      projectName: 'Sample',
      generatedAt: '2026-08-16T12:00:00Z',
      geometry: { hierarchyColWidthIn: 0.05 },
    };

    const plans = buildGanttPptxSlidePlans(input);
    expect(plans).toHaveLength(1);

    for (const plan of [buildGanttPptxSlidePlan(input), ...plans]) {
      const layout = plan.layout!;
      expect(plan.dependencyLines).toHaveLength(1);
      const [line] = plan.dependencyLines;
      expect(line.isViolating).toBe(true);
      // Overlapping/backward branch: right -> down -> left -> down -> right.
      expect(line.points).toHaveLength(6);

      const targetBar = plan.bars.find((bar) => bar.nodeId === scope.visibleRows[1].nodeId)!;
      // The 0.05-inch request clamps up to the minimum hierarchy column width.
      expect(targetBar.xIn).toBe(MIN_HIERARCHY_COL_WIDTH_IN);

      const minXIn = Math.min(...line.points.map((point) => point.xIn));
      // The connector jogs the router's 0.10-inch buffer left of the target bar...
      expect(line.points.some((point) => point.xIn < targetBar.xIn)).toBe(true);
      // ...and the clamp keeps that jog inside the slide instead of going negative.
      expect(minXIn).toBeCloseTo(MIN_HIERARCHY_COL_WIDTH_IN - 0.1, 10);
      expect(minXIn).toBeGreaterThanOrEqual(0);

      const upper = layout.headerHeightIn;
      const lower = layout.slideHeightIn - layout.footerHeightIn - 0.18;
      line.points.forEach((point, index) => {
        expect(Number.isFinite(point.xIn)).toBe(true);
        expect(Number.isFinite(point.yIn)).toBe(true);
        expect(point.xIn).toBeGreaterThanOrEqual(0);
        expect(point.xIn).toBeLessThanOrEqual(layout.slideWidthIn);
        expect(point.yIn).toBeGreaterThanOrEqual(upper);
        expect(point.yIn).toBeLessThanOrEqual(lower);
        if (index > 0) {
          const previous = line.points[index - 1];
          // Orthogonal step routing: every segment is purely horizontal or vertical.
          expect(point.xIn === previous.xIn || point.yIn === previous.yIn).toBe(true);
        }
      });
    }
  });
});

describe('buildGanttPptxSlidePlan legacy full-scope behavior', () => {
  it('retains all 25 rows on one plan while the paginated API returns 2 slides', () => {
    const input = paginationInput(25);
    const single = buildGanttPptxSlidePlan(input);
    expect(single.hierarchyLabels).toHaveLength(25);
    expect(single.bars).toHaveLength(25);
    expect(single.hierarchyLabels.map((l) => l.nodeId)).toEqual(
      input.scope.visibleRows.map((r) => r.nodeId),
    );
    expect(single.bars.map((b) => b.nodeId)).toEqual(
      input.scope.visibleRows.map((r) => r.nodeId),
    );
    // Legacy plan carries no pagination chrome.
    expect(single.pageNumber).toBeUndefined();
    expect(single.totalPages).toBeUndefined();
    expect(single.columnHeader).toBeUndefined();
    expect(single.scaleWindow).toBeUndefined();

    const plans = buildGanttPptxSlidePlans(input);
    expect(plans).toHaveLength(2);
    expect(plans.map((p) => p.hierarchyLabels.length)).toEqual([22, 3]);
  });
});

describe('buildGanttPptxSlidePlans single-slide boundaries', () => {
  for (const rowCount of [0, 22]) {
    it(`emits a single unnumbered slide for ${rowCount} rows`, () => {
      const input = paginationInput(rowCount);
      const plans = buildGanttPptxSlidePlans(input);
      expect(plans).toHaveLength(1);
      const [plan] = plans;
      expect(plan.pageNumber).toBe(1);
      expect(plan.totalPages).toBe(1);
      expect(plan.columnHeader).toBeUndefined();
      expect(plan.scaleWindow).toBeUndefined();
      expect(plan.footerStamp).toBe('Sample — Generated 16 Aug 2026');
      expect(plan.footerStamp).not.toContain('Page');

      // Coordinates match the legacy singular builder exactly.
      const legacy = buildGanttPptxSlidePlan(input);
      expect(plan.hierarchyLabels).toEqual(legacy.hierarchyLabels);
      expect(plan.bars).toEqual(legacy.bars);
      expect(plan.headerColumns).toEqual(legacy.headerColumns);
      expect(plan.phaseBands).toEqual(legacy.phaseBands);
      expect(plan.dependencyLines).toEqual(legacy.dependencyLines);
      expect(plan.exclusionSummary).toBe(legacy.exclusionSummary);
      expect(plan.layout).toEqual(legacy.layout);
    });
  }
});

describe('buildGanttPptxSlidePlans multi-slide partitioning', () => {
  const input = paginationInput(50);
  const plans = buildGanttPptxSlidePlans(input);

  it('returns 3 ordered slides of 22/22/6 rows preserving visible-row order', () => {
    expect(plans.map((p) => p.hierarchyLabels.length)).toEqual([22, 22, 6]);
    expect(plans.map((p) => p.bars.length)).toEqual([22, 22, 6]);
    expect(plans.map((p) => p.pageNumber)).toEqual([1, 2, 3]);
    expect(plans.every((p) => p.totalPages === 3)).toBe(true);
    expect(plans.flatMap((p) => p.hierarchyLabels.map((l) => l.nodeId))).toEqual(
      input.scope.visibleRows.map((r) => r.nodeId),
    );
    expect(plans.flatMap((p) => p.bars.map((b) => b.nodeId))).toEqual(
      input.scope.visibleRows.map((r) => r.nodeId),
    );
  });

  it('keeps every page inside the header/phase-rail bounds', () => {
    for (const plan of plans) {
      expect(plan.layout).toBeDefined();
      const layout = plan.layout!;
      expect(plan.hierarchyLabels[0].yIn).toBeCloseTo(layout.headerHeightIn, 10);
      const bottomLimit = layout.slideHeightIn - layout.footerHeightIn - 0.18;
      for (const label of plan.hierarchyLabels) {
        expect(label.yIn).toBeGreaterThanOrEqual(layout.headerHeightIn);
        expect(label.yIn + label.hIn).toBeLessThanOrEqual(bottomLimit + 1e-9);
      }
      for (const bar of plan.bars) {
        expect(bar.yIn + bar.hIn).toBeLessThanOrEqual(bottomLimit + 1e-9);
      }
      for (const band of plan.phaseBands) {
        expect(band.yIn).toBeCloseTo(bottomLimit, 10);
      }
    }
  });

  it('repeats column header, ruler, scale window, phase bands and exclusions', () => {
    const [first] = plans;
    for (const [index, plan] of plans.entries()) {
      expect(plan.columnHeader).toEqual(first.columnHeader);
      expect(plan.scaleWindow).toEqual(first.scaleWindow);
      expect(plan.headerColumns).toEqual(first.headerColumns);
      expect(plan.exclusionSummary).toBe(first.exclusionSummary);
      expect(plan.footerStamp).toBe(`Sample — Generated 16 Aug 2026 — Page ${index + 1} of 3`);
    }

    expect(first.columnHeader).toBeDefined();
    expect(first.columnHeader!.label).toBe('Hierarchy');
    // Header chrome sits strictly above the first row.
    expect(first.columnHeader!.yIn + first.columnHeader!.hIn).toBeLessThanOrEqual(
      first.layout!.headerHeightIn,
    );
    expect(first.scaleWindow!.yIn + first.scaleWindow!.hIn).toBeLessThanOrEqual(
      first.layout!.headerHeightIn,
    );
    expect(first.scaleWindow).toMatchObject({
      dateWindowStart: '2026-01-01',
      dateWindowEnd: '2026-01-31',
      granularity: 'month',
      label: '1 Jan 2026 – 31 Jan 2026 (Month)',
    });
    for (const col of first.headerColumns) {
      expect(col.xIn).toBeGreaterThanOrEqual(first.layout!.headerHeightIn);
    }
  });

  it('freezes the returned array and every plan', () => {
    expect(Object.isFrozen(plans)).toBe(true);
    for (const plan of plans) {
      expect(Object.isFrozen(plan)).toBe(true);
      expect(Object.isFrozen(plan.hierarchyLabels)).toBe(true);
      expect(Object.isFrozen(plan.bars)).toBe(true);
    }
  });
});

describe('buildGanttPptxSlidePlans cross-page dependency routing', () => {
  it('routes same-page edges page-locally and omits cross-page edges', () => {
    const scope = buildLargeScope(25);
    const rows = scope.visibleRows;
    const samePageEdge: UnlockEdge = {
      id: 'edge-same-page',
      projectId: PAGE_PROJECT_ID,
      sourceNodeId: rows[22].nodeId,
      targetNodeId: rows[23].nodeId,
    };
    const crossPageEdge: UnlockEdge = {
      id: 'edge-cross-page',
      projectId: PAGE_PROJECT_ID,
      sourceNodeId: rows[21].nodeId,
      targetNodeId: rows[22].nodeId,
    };

    const plans = buildGanttPptxSlidePlans({
      scope,
      phases: [],
      nodes: [],
      unlockEdges: [samePageEdge, crossPageEdge],
      projectName: 'Sample',
      generatedAt: '2026-08-16T12:00:00Z',
    });

    expect(plans).toHaveLength(2);
    expect(plans[0].dependencyLines).toHaveLength(0);
    expect(plans[1].dependencyLines).toHaveLength(1);
    expect(plans[1].dependencyLines[0].edgeId).toBe('edge-same-page');

    const layout = plans[1].layout!;
    const upper = layout.headerHeightIn;
    const lower = layout.slideHeightIn - layout.footerHeightIn - 0.18;
    for (const point of plans[1].dependencyLines[0].points) {
      expect(point.yIn).toBeGreaterThanOrEqual(upper);
      expect(point.yIn).toBeLessThanOrEqual(lower);
    }
    // Page-local: the edge's source is the first row of page 2, so its route
    // starts at the page-2 header offset, not at the global row 22 offset.
    expect(plans[1].dependencyLines[0].points[0].yIn).toBeCloseTo(
      layout.headerHeightIn + 0.14,
      10,
    );
  });

  it('keeps upward page-2 and downward full-page-1 routes inside the slide bounds', () => {
    const scope = buildLargeScope(25);
    const rows = scope.visibleRows;
    // Last two rows of a full 22-row page -> downward route at the page bottom.
    const downwardEdge: UnlockEdge = {
      id: 'edge-downward-page-1',
      projectId: PAGE_PROJECT_ID,
      sourceNodeId: rows[20].nodeId,
      targetNodeId: rows[21].nodeId,
    };
    // Top two rows of page 2 (page-local row 1 -> row 0) -> upward route.
    const upwardEdge: UnlockEdge = {
      id: 'edge-upward-page-2',
      projectId: PAGE_PROJECT_ID,
      sourceNodeId: rows[23].nodeId,
      targetNodeId: rows[22].nodeId,
    };

    const plans = buildGanttPptxSlidePlans({
      scope,
      phases: [],
      nodes: [],
      unlockEdges: [downwardEdge, upwardEdge],
      projectName: 'Sample',
      generatedAt: '2026-08-16T12:00:00Z',
    });

    expect(plans).toHaveLength(2);
    expect(plans[0].dependencyLines.map((line) => line.edgeId)).toEqual(['edge-downward-page-1']);
    expect(plans[1].dependencyLines.map((line) => line.edgeId)).toEqual(['edge-upward-page-2']);

    const routed = [
      { plan: plans[0], direction: 'downward' as const },
      { plan: plans[1], direction: 'upward' as const },
    ];

    for (const { plan, direction } of routed) {
      const layout = plan.layout!;
      const upper = layout.headerHeightIn;
      const lower = layout.slideHeightIn - layout.footerHeightIn - 0.18;
      const line = plan.dependencyLines[0];
      // Guard the regression itself: the route must move in the tested direction.
      const movesDown = line.points.some((p, i) => i > 0 && p.yIn > line.points[i - 1].yIn);
      const movesUp = line.points.some((p, i) => i > 0 && p.yIn < line.points[i - 1].yIn);
      expect(direction === 'downward' ? movesDown : movesUp).toBe(true);

      for (const [index, point] of line.points.entries()) {
        expect(Number.isFinite(point.xIn)).toBe(true);
        expect(Number.isFinite(point.yIn)).toBe(true);
        // Every vertex stays on the slide and inside the drawable timeline band.
        expect(point.xIn).toBeGreaterThanOrEqual(0);
        expect(point.xIn).toBeLessThanOrEqual(layout.slideWidthIn);
        expect(point.yIn).toBeGreaterThanOrEqual(upper);
        expect(point.yIn).toBeLessThanOrEqual(lower);
        if (index === 0) continue;
        // Every consecutive vertex pair is axis-aligned (orthogonal route).
        const previous = line.points[index - 1];
        expect(previous.xIn === point.xIn || previous.yIn === point.yIn).toBe(true);
      }
    }
  });
});
