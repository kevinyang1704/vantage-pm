/**
 * PPTX slide renderer (Story 8.3 Task 5, AD-12, FP-516b6882).
 *
 * Imperative shell: consumes fully-positioned GanttPptxSlidePlan pages and draws
 * them with pptxgenjs at the already-computed inch coordinates. Contains ZERO
 * date arithmetic, ZERO membership logic, and ZERO graph-fact computation —
 * every number here was already produced by buildGanttPptxSlidePlans.
 *
 * One plan becomes one slide in order. Slide dimensions and header/footer
 * bounds come from `plan.layout` when present (custom geometry), otherwise the
 * historical 13.333 x 7.5 LAYOUT_WIDE defaults are used verbatim.
 */

import PptxGenJS from 'pptxgenjs';
import {
  DEFAULT_GANTT_PPTX_GEOMETRY,
  type GanttPptxSlidePlan,
} from '../../application/gantt/gantt-pptx.projection';

const PPTX_MIME =
  'application/vnd.openxmlformats-officedocument.presentationml.presentation';

export { PPTX_MIME };

/** Name of the dynamically registered layout for non-default slide sizes. */
const CUSTOM_LAYOUT_NAME = 'GANTT_CUSTOM';

// Static hex tokens (CSS variables don't resolve inside pptxgenjs) —
// consistent with the --pm-* values used in GanttTimelineCanvas.
const COLOR_BG = '0A0C10';
const COLOR_HIERARCHY_BG = '12151C';
const COLOR_BORDER = '232936';
const COLOR_TEXT = 'E6EAF2';
const COLOR_MUTED = '79839A';
const COLOR_ACCENT = '2F6BFF';
const COLOR_DERIVED = '4C5E81';
const COLOR_VIOLATING = 'E5566D';

// Workstream ramp — dark-mode hexes, matching the --pm-workstream-N tokens the
// on-screen Gantt uses (see meridian.tokens.ts). Index 0 = hue 1.
const WORKSTREAM_HEX = ['4179FF', '2CA8E0', '4FC06A', 'A98BFF', 'F2739E', 'F0863F'];

function workstreamHex(hueIndex: number | null): string | null {
  if (hueIndex === null) return null;
  return WORKSTREAM_HEX[(hueIndex - 1) % WORKSTREAM_HEX.length] ?? null;
}

function isSlidePlanArray(
  value: GanttPptxSlidePlan | readonly GanttPptxSlidePlan[],
): value is readonly GanttPptxSlidePlan[] {
  return Array.isArray(value);
}

interface SlideSize {
  readonly width: number;
  readonly height: number;
}

/** Effective slide size for a plan, falling back to the default wide geometry. */
function slideSizeOf(plan: GanttPptxSlidePlan): SlideSize {
  return {
    width: plan.layout?.slideWidthIn ?? DEFAULT_GANTT_PPTX_GEOMETRY.slideWidthIn,
    height: plan.layout?.slideHeightIn ?? DEFAULT_GANTT_PPTX_GEOMETRY.slideHeightIn,
  };
}

/** Draw one already-positioned plan onto its own slide. */
function renderSlide(pptx: PptxGenJS, plan: GanttPptxSlidePlan): void {
  const headerTopIn = plan.layout?.headerTopIn ?? 0.1;
  const headerBandHeightIn = plan.layout?.headerBandHeightIn ?? 0.34;
  const footerWidthIn = plan.layout?.footerWidthIn ?? 12.9;
  const footerStampYIn = plan.layout?.footerStampYIn ?? 7.05;
  const footerStampHIn = plan.layout?.footerStampHIn ?? 0.25;
  const exclusionSummaryYIn = plan.layout?.exclusionSummaryYIn ?? 7.25;
  const exclusionSummaryHIn = plan.layout?.exclusionSummaryHIn ?? 0.2;

  const slide = pptx.addSlide();
  slide.background = { color: COLOR_BG };

  // Repeated hierarchy-column caption (continuation slides only).
  if (plan.columnHeader !== undefined) {
    slide.addText(plan.columnHeader.label, {
      x: plan.columnHeader.xIn,
      y: plan.columnHeader.yIn,
      w: plan.columnHeader.wIn,
      h: plan.columnHeader.hIn,
      fontSize: 9,
      color: COLOR_MUTED,
      bold: true,
      align: 'left',
      valign: 'middle',
    });
  }

  // Repeated timeline scale caption (continuation slides only).
  if (plan.scaleWindow !== undefined) {
    slide.addText(plan.scaleWindow.label, {
      x: plan.scaleWindow.xIn,
      y: plan.scaleWindow.yIn,
      w: plan.scaleWindow.wIn,
      h: plan.scaleWindow.hIn,
      fontSize: 8,
      color: COLOR_MUTED,
      align: 'left',
      valign: 'middle',
      italic: true,
    });
  }

  // Header columns
  for (const col of plan.headerColumns) {
    slide.addText(col.label, {
      x: col.xIn,
      y: headerTopIn,
      w: col.wIn,
      h: headerBandHeightIn,
      fontSize: 10,
      color: COLOR_MUTED,
      bold: true,
      align: 'left',
      valign: 'middle',
      fill: { color: COLOR_HIERARCHY_BG },
    });
  }

  // Hierarchy labels (left column)
  for (const label of plan.hierarchyLabels) {
    slide.addText(label.text, {
      x: label.xIn,
      y: label.yIn,
      w: label.wIn,
      h: label.hIn,
      fontSize: 10,
      color: label.bold ? COLOR_TEXT : COLOR_MUTED,
      bold: label.bold,
      align: 'left',
      valign: 'middle',
      breakLine: false,
    });
  }

  // Bars — authored bars fill with their workstream hue (screen parity); derived
  // rollup spans take the same hue as their outline, else the neutral derived tone.
  for (const bar of plan.bars) {
    const wsHex = workstreamHex(bar.workstreamHueIndex);
    if (bar.kind === 'authored') {
      slide.addShape(pptx.ShapeType.rect, {
        x: bar.xIn,
        y: bar.yIn,
        w: Math.max(0.05, bar.wIn),
        h: bar.hIn,
        fill: { color: wsHex ?? COLOR_ACCENT },
        line: { color: COLOR_BG, width: 0.5 },
      });
    } else {
      // Derived span: bracket treatment — an outline-only shape. The inset is
      // capped so short bars (small row heights) never collapse or invert.
      const derivedInset = Math.min(0.02, bar.hIn * 0.25);
      slide.addShape(pptx.ShapeType.rect, {
        x: bar.xIn,
        y: bar.yIn + derivedInset,
        w: Math.max(0.05, bar.wIn),
        h: Math.max(0.01, bar.hIn - 2 * derivedInset),
        fill: { color: COLOR_BG, transparency: 100 },
        line: { color: wsHex ?? COLOR_DERIVED, width: 1.5 },
      });
    }
  }

  // Dependency lines (per consecutive pair of vertices)
  for (const dep of plan.dependencyLines) {
    const color = dep.isViolating ? COLOR_VIOLATING : COLOR_DERIVED;
    for (let i = 1; i < dep.points.length; i++) {
      const p1 = dep.points[i - 1];
      const p2 = dep.points[i];
      slide.addShape(pptx.ShapeType.line, {
        // PptxGenJS draws a line preset from the shape's top-left corner with a
        // positive extent, so the origin must be the bounding-box minimum —
        // upward/leftward segments would otherwise be drawn away from p2.
        x: Math.min(p1.xIn, p2.xIn),
        y: Math.min(p1.yIn, p2.yIn),
        w: Math.abs(p2.xIn - p1.xIn),
        h: Math.abs(p2.yIn - p1.yIn),
        line: { color, width: dep.isViolating ? 1.5 : 1 },
        lineHead: 'none',
        lineTail: 'none',
      });
    }
  }

  // Phase bands (footer rail)
  for (const band of plan.phaseBands) {
    slide.addShape(pptx.ShapeType.rect, {
      x: band.xIn,
      y: band.yIn,
      w: Math.max(0.2, band.wIn),
      h: band.hIn,
      fill: { color: COLOR_ACCENT, transparency: 80 },
      line: { color: COLOR_ACCENT, width: 0.5 },
    });
    slide.addText(band.label, {
      x: band.xIn + 0.02,
      y: band.yIn,
      w: Math.max(0.2, band.wIn) - 0.04,
      h: band.hIn,
      fontSize: 8,
      color: COLOR_ACCENT,
      bold: true,
      valign: 'middle',
    });
  }

  // Footer stamp + exclusion summary
  slide.addText(plan.footerStamp, {
    x: 0.2,
    y: footerStampYIn,
    w: footerWidthIn,
    h: footerStampHIn,
    fontSize: 9,
    color: COLOR_MUTED,
    align: 'left',
  });
  slide.addText(plan.exclusionSummary, {
    x: 0.2,
    y: exclusionSummaryYIn,
    w: footerWidthIn,
    h: exclusionSummaryHIn,
    fontSize: 8,
    color: COLOR_MUTED,
    align: 'left',
    italic: true,
  });
}

/**
 * Render one slide plan (legacy single-slide signature) or an ordered list of
 * paginated plans to PPTX bytes (ArrayBuffer).
 */
export async function renderGanttPptx(
  planOrPlans: GanttPptxSlidePlan | readonly GanttPptxSlidePlan[],
): Promise<ArrayBuffer> {
  const plans = isSlidePlanArray(planOrPlans) ? planOrPlans : [planOrPlans];
  if (plans.length === 0) {
    throw new Error('renderGanttPptx requires at least one slide plan.');
  }

  const firstSize = slideSizeOf(plans[0]);
  for (const plan of plans) {
    const size = slideSizeOf(plan);
    if (
      !Number.isFinite(size.width) ||
      !Number.isFinite(size.height) ||
      size.width <= 0 ||
      size.height <= 0
    ) {
      throw new Error('renderGanttPptx requires positive finite slide dimensions.');
    }
    if (size.width !== firstSize.width || size.height !== firstSize.height) {
      throw new Error('renderGanttPptx requires all slide plans to share the same slide dimensions.');
    }
  }

  const pptx = new PptxGenJS();
  const usesDefaultSize =
    firstSize.width === DEFAULT_GANTT_PPTX_GEOMETRY.slideWidthIn &&
    firstSize.height === DEFAULT_GANTT_PPTX_GEOMETRY.slideHeightIn;
  if (usesDefaultSize) {
    pptx.layout = 'LAYOUT_WIDE'; // 13.333 x 7.5
  } else {
    pptx.defineLayout({ name: CUSTOM_LAYOUT_NAME, width: firstSize.width, height: firstSize.height });
    pptx.layout = CUSTOM_LAYOUT_NAME;
  }

  for (const plan of plans) {
    renderSlide(pptx, plan);
  }

  const out = await pptx.write({ outputType: 'arraybuffer' });
  if (typeof out === 'string') {
    // Should not happen with outputType arraybuffer, but guard anyway.
    throw new Error('Unexpected string output from pptxgenjs write()');
  }
  return out as ArrayBuffer;
}
