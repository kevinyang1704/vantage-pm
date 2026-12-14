/**
 * Regression tests for PPTX Gantt dependency-segment geometry (AD-12).
 *
 * PptxGenJS draws a `line` preset from the shape's top-left `(x, y)` corner plus
 * a positive `(cx, cy)` extent, so every segment must be anchored at
 * `(Math.min(p1, p2), Math.min(p1, p2))` or upward/leftward segments (which
 * resolveGanttDependencies emits whenever bars overlap) are drawn away from
 * their second vertex. These tests read the emitted slide XML back out of the
 * package and compare exact EMU bounding boxes against the routed vertices.
 */

import { describe, it, expect } from 'vitest';
import JSZip from 'jszip';
import { renderGanttPptx } from './gantt-pptx.renderer';
import { validatePptx } from '../../../tests/support/oracles/office-package.oracle';
import {
  buildGanttPptxSlidePlan,
  type GanttPptxSlidePlan,
} from '../../application/gantt/gantt-pptx.projection';
import { projectGantt } from '../../application/gantt/gantt.projection';
import { resolveGanttVisibleScope } from '../../application/gantt/gantt-scope';
import { createNode, type Node } from '../../domain/tree/node.entity';
import type { UnlockEdge } from '../../domain/edge/unlock-edge.entity';

/** EMUs per inch (matches PptxGenJS' `EMU` constant). */
const EMU_PER_INCH = 914_400;

/** Convert inches to EMU exactly as PptxGenJS' `inch2Emu` does. */
function toEmu(inches: number): number {
  return Math.round(inches * EMU_PER_INCH);
}

interface ShapeBox {
  readonly x: number;
  readonly y: number;
  readonly cx: number;
  readonly cy: number;
}

const SHAPE_BLOCK = /<p:sp>[\s\S]*?<\/p:sp>/g;
const LINE_GEOMETRY = '<a:prstGeom prst="line"';
const OFFSET = /<a:off x="(-?\d+)" y="(-?\d+)"\/>/;
const EXTENT = /<a:ext cx="(-?\d+)" cy="(-?\d+)"\/>/;

/**
 * Read back the bounding boxes of every line shape on slide 1. Only
 * `plan.dependencyLines` emits `pptx.ShapeType.line`, so filtering on the
 * `line` preset geometry isolates dependency segments from bars and bands.
 */
async function extractLineShapeBoxes(
  pptxBytes: ArrayBuffer,
): Promise<ReadonlyArray<ShapeBox>> {
  const zip = await JSZip.loadAsync(pptxBytes);
  const slideXml = await zip.file('ppt/slides/slide1.xml')?.async('string');
  if (slideXml === undefined) {
    throw new Error('ppt/slides/slide1.xml was not found in the rendered PPTX');
  }

  const boxes: ShapeBox[] = [];
  const blocks = slideXml.match(SHAPE_BLOCK) ?? [];
  for (const block of blocks) {
    if (!block.includes(LINE_GEOMETRY)) continue;
    const off = OFFSET.exec(block);
    const ext = EXTENT.exec(block);
    if (off === null || ext === null) {
      throw new Error(`line shape is missing an xfrm off/ext pair: ${block}`);
    }
    boxes.push({
      x: Number(off[1]),
      y: Number(off[2]),
      cx: Number(ext[1]),
      cy: Number(ext[2]),
    });
  }
  return boxes;
}

interface Point {
  readonly xIn: number;
  readonly yIn: number;
}

interface DependencyLineInput {
  readonly points: ReadonlyArray<Point>;
  readonly isViolating?: boolean;
}

/** Minimal slide plan carrying only the dependency lines under test. */
function planWithDependencyLines(
  lines: ReadonlyArray<DependencyLineInput>,
): GanttPptxSlidePlan {
  return {
    hierarchyLabels: [],
    bars: [],
    phaseBands: [],
    dependencyLines: lines.map((line, index) => ({
      edgeId: `edge-${index}`,
      points: line.points,
      isViolating: line.isViolating ?? false,
    })),
    headerColumns: [],
    footerStamp: 'Sample — Generated 1 Jan 2026',
    exclusionSummary: 'No exclusions',
  };
}

/** Expected bounding box for the segment p1 -> p2 (origin normalized, extents positive). */
function expectedBox(p1: Point, p2: Point): ShapeBox {
  return {
    x: toEmu(Math.min(p1.xIn, p2.xIn)),
    y: toEmu(Math.min(p1.yIn, p2.yIn)),
    cx: toEmu(Math.abs(p2.xIn - p1.xIn)),
    cy: toEmu(Math.abs(p2.yIn - p1.yIn)),
  };
}

/** Every consecutive vertex pair across all dependency lines, in emission order. */
function expectedBoxes(
  lines: ReadonlyArray<DependencyLineInput>,
): ReadonlyArray<ShapeBox> {
  const boxes: ShapeBox[] = [];
  for (const line of lines) {
    for (let i = 1; i < line.points.length; i++) {
      boxes.push(expectedBox(line.points[i - 1], line.points[i]));
    }
  }
  return boxes;
}

const P = '019ffe00-0000-7000-8000-000000000001';
const R = '019ffe00-0000-7000-8000-000000000010';
const THEME = '019ffe00-0000-7000-8000-000000000020';
const F1 = '019ffe00-0000-7000-8000-000000000030';
const F2 = '019ffe00-0000-7000-8000-000000000031';
const EDGE = '019ffe00-0000-7000-8000-000000000050';

describe('renderGanttPptx dependency segments', () => {
  it('normalizes bounding-box origin for leftward and upward orthogonal segments', async () => {
    // Backward/upward jog: right, up, left, up, right.
    const points: ReadonlyArray<Point> = [
      { xIn: 6.0, yIn: 3.0 },
      { xIn: 6.5, yIn: 3.0 },
      { xIn: 6.5, yIn: 2.5 },
      { xIn: 4.0, yIn: 2.5 },
      { xIn: 4.0, yIn: 1.5 },
      { xIn: 4.5, yIn: 1.5 },
    ];
    const lines: ReadonlyArray<DependencyLineInput> = [{ points }];

    const boxes = await extractLineShapeBoxes(
      await renderGanttPptx(planWithDependencyLines(lines)),
    );

    expect(boxes).toHaveLength(points.length - 1);
    expect(boxes).toEqual(expectedBoxes(lines));
    // Guard the regression itself: an upward and a leftward segment must be present.
    expect(points.some((p, i) => i > 0 && p.yIn < points[i - 1].yIn)).toBe(true);
    expect(points.some((p, i) => i > 0 && p.xIn < points[i - 1].xIn)).toBe(true);
  });

  it('preserves rightward and downward orthogonal segments', async () => {
    const points: ReadonlyArray<Point> = [
      { xIn: 4.0, yIn: 1.0 },
      { xIn: 4.5, yIn: 1.0 },
      { xIn: 4.5, yIn: 2.5 },
      { xIn: 6.0, yIn: 2.5 },
    ];
    const lines: ReadonlyArray<DependencyLineInput> = [{ points }];

    const boxes = await extractLineShapeBoxes(
      await renderGanttPptx(planWithDependencyLines(lines)),
    );

    expect(boxes).toHaveLength(points.length - 1);
    expect(boxes).toEqual(expectedBoxes(lines));
    // For forward/downward segments the source vertex is already the origin,
    // so this also asserts the historical placement is unchanged.
    for (let i = 1; i < points.length; i++) {
      expect(boxes[i - 1].x).toBe(toEmu(points[i - 1].xIn));
      expect(boxes[i - 1].y).toBe(toEmu(points[i - 1].yIn));
    }
  });

  it('handles degenerate zero-length segments and polylines with fewer than two points', async () => {
    const single: DependencyLineInput = { points: [{ xIn: 2.0, yIn: 2.0 }] };
    const zeroLength: DependencyLineInput = {
      points: [
        { xIn: 3.0, yIn: 1.5 },
        { xIn: 3.0, yIn: 1.5 },
      ],
    };

    const boxes = await extractLineShapeBoxes(
      await renderGanttPptx(planWithDependencyLines([single, zeroLength])),
    );

    expect(boxes).toHaveLength(1);
    expect(boxes[0]).toEqual({
      x: toEmu(3.0),
      y: toEmu(1.5),
      cx: 0,
      cy: 0,
    });
  });

  it('renders upward and leftward dependency lines produced by buildGanttPptxSlidePlan', async () => {
    const root = createNode({
      id: R,
      projectId: P,
      position: 0n,
      title: 'Vision Root',
      nodeType: 'Vision',
    });
    const theme = createNode({
      id: THEME,
      projectId: P,
      parentId: R,
      position: 0n,
      title: 'Theme Alpha',
      nodeType: 'Theme',
    });
    const f1 = createNode({
      id: F1,
      projectId: P,
      parentId: THEME,
      position: 0n,
      title: 'Feature One',
      nodeType: 'Feature',
      startDate: '2026-01-01',
      endDate: '2026-01-15',
      durationDays: 15,
      scheduleSourceMode: 'start_end',
    });
    const f2 = createNode({
      id: F2,
      projectId: P,
      parentId: THEME,
      position: 1n,
      title: 'Feature Two',
      nodeType: 'Feature',
      startDate: '2026-01-10',
      endDate: '2026-01-31',
      durationDays: 22,
      scheduleSourceMode: 'start_end',
    });
    const nodes: Node[] = [root, theme, f1, f2];
    // Lower/later row unlocks the earlier/upper row: overlapping bars force the
    // backward routing branch with an upward jog.
    const unlockEdges: ReadonlyArray<UnlockEdge> = [
      { id: EDGE, projectId: P, sourceNodeId: F2, targetNodeId: F1 },
    ];

    const projection = projectGantt({ projectId: P, projectRevision: 1, nodes });
    const scope = resolveGanttVisibleScope({
      projection,
      window: {
        dateWindowStart: '2026-01-01',
        dateWindowEnd: '2026-01-31',
        granularity: 'month',
      },
      collapsedNodeIds: [],
    });
    const plan = buildGanttPptxSlidePlan({
      scope,
      phases: [],
      nodes,
      unlockEdges,
      projectName: 'Sample',
      generatedAt: '2026-08-16T12:00:00Z',
    });

    // The routed plan must genuinely exercise both regressed directions.
    const segments = plan.dependencyLines.flatMap((line) =>
      line.points.slice(1).map((p, i) => ({ p1: line.points[i], p2: p })),
    );
    expect(segments.length).toBeGreaterThan(0);
    expect(segments.some((s) => s.p2.xIn < s.p1.xIn)).toBe(true);
    expect(segments.some((s) => s.p2.yIn < s.p1.yIn)).toBe(true);

    const bytes = await renderGanttPptx(plan);
    expect((await validatePptx(bytes)).valid).toBe(true);

    const boxes = await extractLineShapeBoxes(bytes);
    expect(boxes).toHaveLength(segments.length);
    expect(boxes).toEqual(
      segments.map((s) =>
        expectedBox(
          { xIn: s.p1.xIn, yIn: s.p1.yIn },
          { xIn: s.p2.xIn, yIn: s.p2.yIn },
        ),
      ),
    );
  });
});
