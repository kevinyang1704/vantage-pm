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
  buildGanttPptxSlidePlans,
  type GanttPptxGeometryConfig,
  type GanttPptxSlidePlan,
  type GanttPptxSlidePlanInput,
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
 * Read back the bounding boxes of every line shape on the given slide. Only
 * `plan.dependencyLines` emits `pptx.ShapeType.line`, so filtering on the
 * `line` preset geometry isolates dependency segments from bars and bands.
 */
async function extractLineShapeBoxes(
  pptxBytes: ArrayBuffer,
  slideNumber = 1,
): Promise<ReadonlyArray<ShapeBox>> {
  const zip = await JSZip.loadAsync(pptxBytes);
  const slideXml = await zip.file(`ppt/slides/slide${slideNumber}.xml`)?.async('string');
  if (slideXml === undefined) {
    throw new Error(`ppt/slides/slide${slideNumber}.xml was not found in the rendered PPTX`);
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

// ---------------------------------------------------------------------------
// Multi-slide pagination (FP-516b6882)
// ---------------------------------------------------------------------------

const PAGE_PROJECT_ID = '019ffe00-0000-7000-8000-0000000000b0';

/** Flat scope with exactly `rowCount` visible authored rows, in document order. */
function buildFlatScope(rowCount: number) {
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
  return {
    nodes: features,
    scope: resolveGanttVisibleScope({
      projection,
      window: {
        dateWindowStart: '2026-01-01',
        dateWindowEnd: '2026-01-31',
        granularity: 'month',
      },
      collapsedNodeIds: [],
    }),
  };
}

function paginatedInput(
  rowCount: number,
  geometry?: Partial<GanttPptxGeometryConfig>,
): GanttPptxSlidePlanInput {
  const { nodes, scope } = buildFlatScope(rowCount);
  return {
    scope,
    phases: [],
    nodes,
    unlockEdges: [],
    projectName: 'Sample',
    generatedAt: '2026-08-16T12:00:00Z',
    ...(geometry === undefined ? {} : { geometry }),
  };
}

async function readSlideXml(bytes: ArrayBuffer, slideNumber: number): Promise<string> {
  const zip = await JSZip.loadAsync(bytes);
  const xml = await zip.file(`ppt/slides/slide${slideNumber}.xml`)?.async('string');
  if (xml === undefined) {
    throw new Error(`ppt/slides/slide${slideNumber}.xml was not found in the rendered PPTX`);
  }
  return xml;
}

/** Slide part names present in the package, sorted for deterministic comparison. */
async function slidePartNames(bytes: ArrayBuffer): Promise<ReadonlyArray<string>> {
  const zip = await JSZip.loadAsync(bytes);
  return Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort();
}

/** Every `<p:sp>` bounding box plus its text, in document order. */
interface ShapeEntry {
  readonly x: number;
  readonly y: number;
  readonly cx: number;
  readonly cy: number;
  readonly text: string;
}

const TEXT_RUN = /<a:t>([^<]*)<\/a:t>/g;

function extractShapes(slideXml: string): ReadonlyArray<ShapeEntry> {
  const blocks = slideXml.match(SHAPE_BLOCK) ?? [];
  return blocks.map((block) => {
    const off = OFFSET.exec(block);
    const ext = EXTENT.exec(block);
    if (off === null || ext === null) {
      throw new Error(`shape is missing an xfrm off/ext pair: ${block}`);
    }
    const texts: string[] = [];
    let match: RegExpExecArray | null;
    TEXT_RUN.lastIndex = 0;
    while ((match = TEXT_RUN.exec(block)) !== null) texts.push(match[1]);
    return {
      x: Number(off[1]),
      y: Number(off[2]),
      cx: Number(ext[1]),
      cy: Number(ext[2]),
      text: texts.join(''),
    };
  });
}

function extractTexts(slideXml: string): ReadonlyArray<string> {
  const texts: string[] = [];
  let match: RegExpExecArray | null;
  TEXT_RUN.lastIndex = 0;
  while ((match = TEXT_RUN.exec(slideXml)) !== null) texts.push(match[1]);
  return texts;
}

describe('renderGanttPptx multi-slide pagination (FP-516b6882)', () => {
  it('renders a single-slide project identically through the paginated API', async () => {
    const input = paginatedInput(3);

    const singlePlanBytes = await renderGanttPptx(buildGanttPptxSlidePlan(input));
    const paginatedBytes = await renderGanttPptx(buildGanttPptxSlidePlans(input));

    expect(await slidePartNames(paginatedBytes)).toEqual(['ppt/slides/slide1.xml']);

    const singleXml = await readSlideXml(singlePlanBytes, 1);
    const paginatedXml = await readSlideXml(paginatedBytes, 1);

    // Same text and the same EMU bounding boxes for every shape.
    expect(extractTexts(paginatedXml)).toEqual(extractTexts(singleXml));
    expect(extractShapes(paginatedXml)).toEqual(extractShapes(singleXml));

    // No pagination chrome leaks into single-slide output.
    expect(extractTexts(paginatedXml)).not.toContain('Hierarchy');
    expect(extractTexts(paginatedXml).some((t) => t.includes('(Month)'))).toBe(false);
    expect(extractTexts(paginatedXml).some((t) => t.includes('Page 1 of 1'))).toBe(false);
  });

  it('renders one slide part per page with repeated headers and page-numbered footers', async () => {
    const input = paginatedInput(50);
    const plans = buildGanttPptxSlidePlans(input);
    expect(plans).toHaveLength(3);

    const bytes = await renderGanttPptx(plans);
    const validation = await validatePptx(bytes);
    expect(validation.valid).toBe(true);
    expect(await slidePartNames(bytes)).toEqual([
      'ppt/slides/slide1.xml',
      'ppt/slides/slide2.xml',
      'ppt/slides/slide3.xml',
    ]);

    const scaleWindowLabel = plans[0].scaleWindow!.label;

    for (let page = 1; page <= 3; page += 1) {
      const texts = extractTexts(await readSlideXml(bytes, page));
      const plan = plans[page - 1];

      // Repeated chrome on every slide.
      expect(texts).toContain('Hierarchy');
      expect(texts).toContain(scaleWindowLabel);
      expect(texts).toContain(plan.footerStamp);
      expect(plan.footerStamp).toContain(`Page ${page} of 3`);
      for (const col of plan.headerColumns) expect(texts).toContain(col.label);

      // This slide's own rows, and none from other pages.
      for (const label of plan.hierarchyLabels) expect(texts).toContain(label.text);
      for (const other of plans.filter((_, index) => index !== page - 1)) {
        for (const label of other.hierarchyLabels) expect(texts).not.toContain(label.text);
      }
    }

    // Row titles are 3-digit-free and unique across pages, so the loop above is
    // meaningful: slide 1 owns "Row 0".."Row 21", slide 2 owns "Row 22".."Row 43".
    const slide1Texts = extractTexts(await readSlideXml(bytes, 1));
    expect(slide1Texts).toContain('Row 21');
    expect(slide1Texts).not.toContain('Row 22');
    const slide2Texts = extractTexts(await readSlideXml(bytes, 2));
    expect(slide2Texts).toContain('Row 22');
    expect(slide2Texts).not.toContain('Row 21');
  });

  it('declares custom slide dimensions and keeps every shape inside them', async () => {
    const input = paginatedInput(30, { slideHeightIn: 10 });
    const plans = buildGanttPptxSlidePlans(input);
    expect(plans).toHaveLength(1);

    const bytes = await renderGanttPptx(plans);
    const zip = await JSZip.loadAsync(bytes);
    const presentationXml = await zip.file('ppt/presentation.xml')!.async('string');
    expect(presentationXml).toContain(`cy="${toEmu(10)}"`);

    const shapes = extractShapes(await readSlideXml(bytes, 1));
    for (const shape of shapes) {
      expect(Number.isFinite(shape.y + shape.cy)).toBe(true);
      expect(shape.y + shape.cy).toBeLessThanOrEqual(toEmu(10));
    }
    // Footer shapes sit below the phase rail (rail bottom = 10 - 0.4 - 0.18 = 9.42).
    const footerShapes = shapes.filter((shape) => shape.text.includes('Generated'));
    expect(footerShapes.length).toBe(1);
    for (const shape of footerShapes) expect(shape.y).toBeGreaterThanOrEqual(toEmu(9.6));
  });

  it('honours a reduced header height on every page', async () => {
    const plans = buildGanttPptxSlidePlans(paginatedInput(30, { headerHeightIn: 0.25 }));
    expect(plans.length).toBeGreaterThan(1);

    const bytes = await renderGanttPptx(plans);
    for (let page = 1; page <= plans.length; page += 1) {
      const shapes = extractShapes(await readSlideXml(bytes, page));
      const headerShapes = shapes.filter(
        (shape) => shape.text === 'Hierarchy' || shape.text.includes('(Month)'),
      );
      // Hierarchy caption + scale window, on both pages.
      expect(headerShapes.length).toBe(2);
      for (const shape of headerShapes) {
        expect(shape.y + shape.cy).toBeLessThanOrEqual(toEmu(0.25));
      }
      // Row 0 starts exactly at the reduced header height.
      const firstRow = shapes.find((shape) => shape.text === 'Row 0');
      if (firstRow !== undefined) expect(firstRow.y).toBe(toEmu(0.25));
    }
  });

  it('normalizes non-finite geometry to the default layout', async () => {
    const input = paginatedInput(25, {
      slideHeightIn: Number.NaN,
      headerHeightIn: Number.POSITIVE_INFINITY,
    });
    const plans = buildGanttPptxSlidePlans(input);
    expect(plans).toHaveLength(2);
    expect(plans[0].layout?.slideHeightIn).toBe(7.5);
    expect(plans[0].layout?.headerHeightIn).toBe(0.5);

    const bytes = await renderGanttPptx(plans);
    const zip = await JSZip.loadAsync(bytes);
    const presentationXml = await zip.file('ppt/presentation.xml')!.async('string');
    expect(presentationXml).toContain(`cy="${toEmu(7.5)}"`);
    expect(await slidePartNames(bytes)).toEqual([
      'ppt/slides/slide1.xml',
      'ppt/slides/slide2.xml',
    ]);

    for (let page = 1; page <= 2; page += 1) {
      const shapes = extractShapes(await readSlideXml(bytes, page));
      expect(shapes.length).toBeGreaterThan(0);
      for (const shape of shapes) {
        expect(Number.isFinite(shape.y)).toBe(true);
        expect(Number.isFinite(shape.y + shape.cy)).toBe(true);
        expect(shape.y).toBeGreaterThanOrEqual(0);
        expect(shape.y + shape.cy).toBeLessThanOrEqual(toEmu(7.5));
      }
    }
  });

  it('rejects an empty plan array', async () => {
    await expect(renderGanttPptx([])).rejects.toThrow(
      'renderGanttPptx requires at least one slide plan.',
    );
  });

  it('rejects slide plans with non-finite or non-positive dimensions', async () => {
    const input = paginatedInput(3);
    const legacy = buildGanttPptxSlidePlan(input);
    const layout = legacy.layout!;

    for (const [width, height] of [
      [Number.NaN, 7.5],
      [13.333, Number.POSITIVE_INFINITY],
      [0, 7.5],
      [13.333, -1],
    ] as ReadonlyArray<readonly [number, number]>) {
      await expect(
        renderGanttPptx({ ...legacy, layout: { ...layout, slideWidthIn: width, slideHeightIn: height } }),
        `expected (${width}, ${height}) to be rejected`,
      ).rejects.toThrow('renderGanttPptx requires positive finite slide dimensions.');
    }
  });

  it('rejects slide plans with mismatched slide dimensions', async () => {
    const plans = buildGanttPptxSlidePlans(paginatedInput(25));
    expect(plans).toHaveLength(2);
    const mismatched: GanttPptxSlidePlan[] = [
      plans[0],
      { ...plans[1], layout: { ...plans[1].layout!, slideHeightIn: 10 } },
    ];
    await expect(renderGanttPptx(mismatched)).rejects.toThrow(
      'renderGanttPptx requires all slide plans to share the same slide dimensions.',
    );
  });

  it('keeps page-local dependency routes inside the slide bounds on every page', async () => {
    const { nodes, scope } = buildFlatScope(25);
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
      nodes,
      unlockEdges: [downwardEdge, upwardEdge],
      projectName: 'Sample',
      generatedAt: '2026-08-16T12:00:00Z',
    });

    expect(plans).toHaveLength(2);
    expect(plans[0].dependencyLines.map((line) => line.edgeId)).toEqual(['edge-downward-page-1']);
    expect(plans[1].dependencyLines.map((line) => line.edgeId)).toEqual(['edge-upward-page-2']);

    const bytes = await renderGanttPptx(plans);
    expect((await validatePptx(bytes)).valid).toBe(true);

    for (let page = 1; page <= 2; page += 1) {
      const plan = plans[page - 1];
      const layout = plan.layout!;
      const lines = plan.dependencyLines;

      // Guard the regression itself: each page exercises the tested direction.
      const segments = lines.flatMap((line) =>
        line.points.slice(1).map((p, i) => ({ p1: line.points[i], p2: p })),
      );
      expect(segments.length).toBeGreaterThan(0);
      if (page === 1) {
        expect(segments.some((s) => s.p2.yIn > s.p1.yIn)).toBe(true);
      } else {
        expect(segments.some((s) => s.p2.yIn < s.p1.yIn)).toBe(true);
      }

      const boxes = await extractLineShapeBoxes(bytes, page);
      expect(boxes).toEqual(expectedBoxes(lines));

      for (const box of boxes) {
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.cx).toBeLessThanOrEqual(toEmu(layout.slideWidthIn));
        expect(box.y).toBeGreaterThanOrEqual(toEmu(layout.headerHeightIn));
        expect(box.y + box.cy).toBeLessThanOrEqual(
          toEmu(layout.slideHeightIn - layout.footerHeightIn - 0.18),
        );
      }
    }
  });
});
