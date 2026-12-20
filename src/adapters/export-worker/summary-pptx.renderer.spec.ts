/**
 * Summary deck renderer specs (FP-6752346b, Slice 3a).
 *
 * Covers the pure slide planner (pagination, wrapped-line-aware height
 * budgeting, layout bounds), the pptxgenjs renderer (structural validity,
 * text preservation, XML sanitization, slide-XML determinism) and the worker
 * message contract for `ExportSummaryPptx`.
 */

import { describe, it, expect } from 'vitest';
import JSZip from 'jszip';
import {
  DEFAULT_SUMMARY_PPTX_MAX_ROWS,
  CONTENT_BOTTOM_MAX_IN,
  FOOTER_Y_IN,
  TABLE_Y_IN,
  buildSummaryPptxSlidePlans,
  computeTableColumnWidths,
  estimateTableRowHeightIn,
  estimateWrappedLines,
  formatIsoDate,
  renderSummaryPptx,
  splitOversizedCalloutLine,
} from './summary-pptx.renderer';
import { createExportWorkerMessageHandler } from './export.worker';
import type { DocumentProjection, DocumentSummaryTable } from '../../contracts/document';
import type { ExportWorkerRequest, ExportWorkerResponse } from '../../contracts/export-protocol';
import { validatePptx } from '../../../tests/support/oracles/office-package.oracle';

const CONTENT_WIDTH_IN = 12.433;

function baseProjection(overrides: Partial<DocumentProjection> = {}): DocumentProjection {
  return {
    projectId: '019ffe00-0000-7000-8000-000000000001',
    projectRevision: 7,
    projectName: 'Sample Project',
    generatedAt: '2026-08-24T00:00:00Z',
    locale: 'en-US',
    sections: [],
    exclusions: {
      totalProjectNodes: 0,
      includedNodeCount: 0,
      undatedCount: 0,
      collapsedCount: 0,
      outOfWindowCount: 0,
    },
    style: {
      headingFontFamily: 'Calibri',
      bodyFontFamily: 'Calibri',
      baseFontSizePt: 11,
      headingLevelFontSizesPt: { 1: 20, 2: 16, 3: 14, 4: 12, 5: 11, 6: 11 },
    },
    ...overrides,
  };
}

const RANKED_COLUMNS = ['Rank', 'Item', 'Points', 'Start', 'Finish', 'Status'];

function rankedRows(count: number, longTitles = false): readonly (readonly string[])[] {
  const rows: string[][] = [];
  for (let i = 0; i < count; i += 1) {
    const title = longTitles
      ? `Checkout Flow Rewrite Phase ${i + 1} with extended multilingual settlement support`
      : `Feature ${i + 1}`;
    rows.push([String(i + 1), title, `${(i % 5) + 1} pt`, 'Sprint 10 (2026-09-07)', 'Sprint 11 (2026-09-20)', 'Scheduled']);
  }
  return rows.map((row) => Object.freeze(row));
}

function rankedTable(count: number, longTitles = false): DocumentSummaryTable {
  return Object.freeze({
    title: 'Ranked Schedule',
    columns: Object.freeze(RANKED_COLUMNS),
    rows: Object.freeze(rankedRows(count, longTitles)),
  });
}

const SHAPE_BLOCK = /<p:sp>[\s\S]*?<\/p:sp>/g;
const GRAPHIC_FRAME_BLOCK = /<p:graphicFrame>[\s\S]*?<\/p:graphicFrame>/g;
const OFFSET = /<a:off x="(-?\d+)" y="(-?\d+)"\/>/;
const EXTENT = /<a:ext cx="(\d+)" cy="(\d+)"\/>/;
const TEXT_RUN = /<a:t>([^<]*)<\/a:t>/g;
const ROW_HEIGHT = /<a:tr h="(\d+)">/g;
const EMU_PER_INCH = 914400;

async function readSlideXml(bytes: ArrayBuffer, slideNumber: number): Promise<string> {
  const zip = await JSZip.loadAsync(bytes);
  const xml = await zip.file(`ppt/slides/slide${slideNumber}.xml`)?.async('string');
  if (xml === undefined) throw new Error(`slide${slideNumber}.xml missing from the rendered PPTX`);
  return xml;
}

async function slideCount(bytes: ArrayBuffer): Promise<number> {
  const zip = await JSZip.loadAsync(bytes);
  return Object.keys(zip.files).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name)).length;
}

async function allSlideXml(bytes: ArrayBuffer): Promise<readonly string[]> {
  const count = await slideCount(bytes);
  const parts: string[] = [];
  for (let i = 1; i <= count; i += 1) parts.push(await readSlideXml(bytes, i));
  return parts;
}

function decodeEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractTexts(slideXml: string): readonly string[] {
  const texts: string[] = [];
  let match: RegExpExecArray | null;
  TEXT_RUN.lastIndex = 0;
  while ((match = TEXT_RUN.exec(slideXml)) !== null) texts.push(decodeEntities(match[1]));
  return texts;
}

interface ShapeBox {
  readonly yIn: number;
  readonly bottomIn: number;
}

/** Top/bottom (inches) of every shape and table frame, honoring `<a:tr h="...">` row heights. */
function shapeBoxesIn(slideXml: string): readonly ShapeBox[] {
  const boxes: ShapeBox[] = [];
  for (const block of [...(slideXml.match(SHAPE_BLOCK) ?? []), ...(slideXml.match(GRAPHIC_FRAME_BLOCK) ?? [])]) {
    const off = OFFSET.exec(block);
    const ext = EXTENT.exec(block);
    if (off === null || ext === null) continue;
    const rowsH = [...block.matchAll(ROW_HEIGHT)].reduce((sum, match) => sum + Number(match[1]), 0);
    const y = Number(off[2]);
    boxes.push({ yIn: y / EMU_PER_INCH, bottomIn: (y + Math.max(Number(ext[2]), rowsH)) / EMU_PER_INCH });
  }
  return boxes;
}

/** Vertical bottom (in inches) of every shape and table frame on a slide. */
function verticalBottomsIn(slideXml: string): readonly number[] {
  return shapeBoxesIn(slideXml).map((box) => box.bottomIn);
}

/** Every body bottom (inches), excluding the footer stamp that starts at `FOOTER_Y_IN`. */
function bodyVerticalBottomsIn(slideXml: string): readonly number[] {
  return shapeBoxesIn(slideXml).filter((box) => box.yIn < FOOTER_Y_IN - 0.01).map((box) => box.bottomIn);
}

describe('summary pptx planner helpers', () => {
  it('formats ISO dates and falls back to sanitized raw text', () => {
    expect(formatIsoDate('2026-09-07')).toBe('Sep 7, 2026');
    expect(formatIsoDate('2026-01-31T10:00:00Z')).toBe('Jan 31, 2026');
    expect(formatIsoDate('not-a-date\u0000')).toBe('not-a-date');
  });

  it('counts wrapped lines including embedded newlines', () => {
    expect(estimateWrappedLines('short', 6, 10)).toBe(1);
    expect(estimateWrappedLines('a\nb\nc', 6, 10)).toBe(3);
    expect(estimateWrappedLines('x'.repeat(200), 6, 10)).toBeGreaterThan(1);
  });

  it('splits an oversized callout line without losing characters', () => {
    const line = `${'word '.repeat(120)}end`;
    const chunks = splitOversizedCalloutLine(line, 3, 6, 10);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('')).toBe(line);
  });

  it('uses fixed widths for 1 and 2 columns and content-weighted widths for many', () => {
    expect(computeTableColumnWidths(['Only'], [['x']])).toEqual([CONTENT_WIDTH_IN]);
    expect(computeTableColumnWidths(['A', 'B'], [['a', 'b']])).toEqual([3.4, CONTENT_WIDTH_IN - 3.4]);

    const widths = computeTableColumnWidths(RANKED_COLUMNS, rankedRows(3, true));
    expect(widths).toHaveLength(6);
    const total = widths.reduce((sum, width) => sum + width, 0);
    expect(total).toBeCloseTo(CONTENT_WIDTH_IN, 2);
    // The long descriptive column gets the widest slot.
    expect(widths[1]).toBe(Math.max(...widths));
    // Every column gets at least the floor width so short cells stay readable.
    for (const width of widths) expect(width).toBeGreaterThanOrEqual(0.85);
    // Deterministic across calls.
    expect(computeTableColumnWidths(RANKED_COLUMNS, rankedRows(3, true))).toEqual(widths);
  });

  it('sizes table rows from wrapped content and enforces minimums', () => {
    const short = estimateTableRowHeightIn(['a', 'b'], [3.4, 9.033], 9.5, false);
    const tall = estimateTableRowHeightIn(['a', 'b '.repeat(200)], [3.4, 9.033], 9.5, false);
    expect(short).toBe(0.3);
    expect(tall).toBeGreaterThan(short);
    expect(estimateTableRowHeightIn(['h'], [12.433], 9.5, true)).toBe(0.34);
  });
});

describe('buildSummaryPptxSlidePlans', () => {
  it('packs short callouts onto a single slide', () => {
    const projection = baseProjection({
      callouts: [
        { tone: 'warning', title: 'Active Blockers', lines: ['One blocker — blocked (no delay assumed)'] },
        { tone: 'info', title: 'Scope Notes', lines: ['2 unestimated features excluded.'] },
      ],
    });

    const plans = buildSummaryPptxSlidePlans(projection);
    expect(plans).toHaveLength(1);
    const [plan] = plans;
    expect(plan.pageNumber).toBe(1);
    expect(plan.totalPages).toBe(1);
    expect(plan.footerStamp).not.toContain('Page 1 of 1');
    expect(plan.body.kind).toBe('callouts');
    if (plan.body.kind !== 'callouts') throw new Error('expected callouts body');
    expect(plan.body.boxes).toHaveLength(2);
    expect(plan.body.boxes[0].yIn).toBe(1.0);
    for (const box of plan.body.boxes) {
      expect(box.yIn + box.hIn).toBeLessThanOrEqual(CONTENT_BOTTOM_MAX_IN);
    }
    expect(plan.contentBottomIn).toBeLessThanOrEqual(CONTENT_BOTTOM_MAX_IN);
  });

  it('splits long multiline callouts across continuation slides without losing text', () => {
    const blockerLines = [
      'Blocked items are scheduled with no assumed delay, so completion dates may slip.',
      ...Array.from({ length: 40 }, (_, i) => `Blocked feature ${i + 1} — blocked (no delay assumed)`),
      `${'Long blocker narrative '.repeat(30)}tail-marker`,
    ];
    const projection = baseProjection({
      callouts: [
        { tone: 'warning', title: 'Conditional Forecast — Active Blockers', lines: blockerLines },
      ],
    });

    const plans = buildSummaryPptxSlidePlans(projection);
    expect(plans.length).toBeGreaterThan(1);

    const collected: string[] = [];
    let continuationTitles = 0;
    for (const plan of plans) {
      expect(plan.contentBottomIn).toBeLessThanOrEqual(CONTENT_BOTTOM_MAX_IN);
      if (plan.body.kind !== 'callouts') throw new Error('expected callouts body');
      for (const box of plan.body.boxes) {
        expect(box.yIn + box.hIn).toBeLessThanOrEqual(CONTENT_BOTTOM_MAX_IN + 1e-9);
        if (box.callout.title.endsWith('(cont.)')) continuationTitles += 1;
        collected.push(...box.callout.lines);
      }
    }
    expect(continuationTitles).toBeGreaterThan(0);
    // Every original character survives the split.
    expect(collected.join('')).toBe(blockerLines.join(''));
    expect(collected.join('')).toContain('tail-marker');
  });

  it('preserves a zero-line callout as a title-only box', () => {
    const plans = buildSummaryPptxSlidePlans(
      baseProjection({ callouts: [{ tone: 'info', title: 'Notes', lines: [] }] }),
    );
    expect(plans).toHaveLength(1);
    if (plans[0].body.kind !== 'callouts') throw new Error('expected callouts body');
    expect(plans[0].body.boxes[0].callout.lines).toEqual([]);
    expect(plans[0].body.boxes[0].callout.title).toBe('Notes');
  });

  it('paginates a 30-row 6-column Ranked Schedule with repeated headers', () => {
    const table = rankedTable(30);
    const plans = buildSummaryPptxSlidePlans(baseProjection({ summaryTables: [table] }));

    expect(plans.length).toBeGreaterThan(2);
    let renderedRows = 0;
    plans.forEach((plan, index) => {
      expect(plan.pageNumber).toBe(index + 1);
      expect(plan.totalPages).toBe(plans.length);
      expect(plan.footerStamp).toContain(`Page ${index + 1} of ${plans.length}`);
      expect(plan.contentBottomIn).toBeLessThanOrEqual(CONTENT_BOTTOM_MAX_IN);
      expect(plan.contentBottomIn).toBeLessThan(FOOTER_Y_IN);
      if (plan.body.kind !== 'table') throw new Error('expected table body');
      expect(plan.body.table.columns).toEqual(RANKED_COLUMNS);
      expect(plan.body.isContinuation).toBe(index > 0);
      expect(plan.body.totalTablePages).toBe(plans.length);
      expect(plan.body.table.rows.length).toBeLessThanOrEqual(DEFAULT_SUMMARY_PPTX_MAX_ROWS);
      expect(plan.body.rowHeightsIn).toHaveLength(plan.body.table.rows.length);
      expect(TABLE_Y_IN + plan.body.headerHeightIn + plan.body.rowHeightsIn.reduce((a, b) => a + b, 0))
        .toBeLessThanOrEqual(CONTENT_BOTTOM_MAX_IN + 1e-9);
      renderedRows += plan.body.table.rows.length;
      // Column widths stay identical across continuation pages.
      expect(plan.body.colWidthsIn).toEqual(plans[0].body.kind === 'table' ? plans[0].body.colWidthsIn : []);
    });
    expect(renderedRows).toBe(30);

    const continuationSubtitles = plans.slice(1).map((plan) => plan.subtitle);
    expect(continuationSubtitles.every((subtitle) => subtitle === 'Ranked Schedule (cont.)')).toBe(true);
  });

  it('steps the font down and clamps a single oversized table row inside the band', () => {
    const table: DocumentSummaryTable = {
      title: 'Delivery Milestones',
      columns: ['Sprint', 'Date Range', 'Deliverables', 'Items', 'Blocked'],
      rows: [
        [
          'Sprint 10',
          '2026-09-07 → 2026-09-20',
          `${'Combined deliverables narrative '.repeat(120)}`,
          '12',
          '3',
        ],
        ['Sprint 11', '2026-09-21 → 2026-10-04', 'Short label', '4', '0'],
      ],
    };

    const plans = buildSummaryPptxSlidePlans(baseProjection({ summaryTables: [table] }));
    expect(plans.length).toBeGreaterThanOrEqual(1);
    for (const plan of plans) {
      expect(plan.contentBottomIn).toBeLessThanOrEqual(CONTENT_BOTTOM_MAX_IN);
      if (plan.body.kind !== 'table') throw new Error('expected table body');
      const tableBottom =
        TABLE_Y_IN + plan.body.headerHeightIn + plan.body.rowHeightsIn.reduce((a, b) => a + b, 0);
      expect(tableBottom).toBeLessThanOrEqual(CONTENT_BOTTOM_MAX_IN + 1e-9);
      expect(plan.body.tableFontSizePt).toBeLessThanOrEqual(9.5);
      expect(plan.body.tableFontSizePt).toBeGreaterThanOrEqual(7);
    }
    // No cell text is truncated.
    const texts = plans.flatMap((plan) =>
      plan.body.kind === 'table' ? plan.body.table.rows.flatMap((row) => [...row]) : [],
    );
    expect(texts.some((cell) => cell.includes('Combined deliverables narrative'))).toBe(true);
  });

  it('emits one slide for 0-row tables and a muted slide for 0-column tables', () => {
    const headerOnly = buildSummaryPptxSlidePlans(
      baseProjection({ summaryTables: [{ title: 'Empty Table', columns: ['A', 'B'], rows: [] }] }),
    );
    expect(headerOnly).toHaveLength(1);
    if (headerOnly[0].body.kind !== 'table') throw new Error('expected table body');
    expect(headerOnly[0].body.table.rows).toEqual([]);
    expect(headerOnly[0].body.table.columns).toEqual(['A', 'B']);

    const noColumns = buildSummaryPptxSlidePlans(
      baseProjection({ summaryTables: [{ title: 'No Columns', columns: [], rows: [] }] }),
    );
    expect(noColumns).toHaveLength(1);
    if (noColumns[0].body.kind !== 'table') throw new Error('expected table body');
    expect(noColumns[0].body.colWidthsIn).toEqual([]);
  });

  it('emits a fallback empty slide when callouts and tables are both absent', () => {
    const plans = buildSummaryPptxSlidePlans(baseProjection());
    expect(plans).toHaveLength(1);
    expect(plans[0].body).toEqual({ kind: 'empty', message: 'No summary data available.' });
    expect(plans[0].footerStamp).not.toContain('Page 1 of 1');
    expect(plans[0].contentBottomIn).toBeLessThanOrEqual(CONTENT_BOTTOM_MAX_IN);
  });

  it('freezes the returned plans', () => {
    const plans = buildSummaryPptxSlidePlans(baseProjection({ callouts: [] , summaryTables: [rankedTable(2)] }));
    expect(Object.isFrozen(plans)).toBe(true);
    expect(Object.isFrozen(plans[0])).toBe(true);
  });
});

describe('renderSummaryPptx', () => {
  const forecastProjection = baseProjection({
    subtitle: 'Forecast Summary',
    callouts: [
      {
        tone: 'warning',
        title: 'Conditional Forecast — Active Blockers',
        lines: [
          'Blocked items are scheduled with no assumed delay, so completion dates may slip.',
          'Checkout — blocked (no delay assumed)\nSecond line inside the same blocker',
          'Refunds — blocked (no delay assumed)',
        ],
      },
      {
        tone: 'info',
        title: 'Scope Notes & Exclusions',
        lines: ['1 unestimated feature excluded from ready timelines.', 'Coverage below policy threshold.'],
      },
    ],
    summaryTables: [
      {
        title: 'Forecast Completion & Assumptions',
        columns: ['Metric', 'Value'],
        rows: [
          ['State', 'Conditional'],
          ['Completion', 'Sprint 11 (2026-09-20) · as of 2026-09-01'],
          ['Policy & cadence', 'shared-capacity-v1 · fixed-contiguous · sequential-only · ceil-once'],
        ],
      },
      {
        title: 'Delivery Milestones',
        columns: ['Sprint', 'Date Range', 'Deliverables', 'Items', 'Blocked'],
        rows: [
          [
            'Sprint 11',
            '2026-09-21 → 2026-10-04',
            'Checkout, Refunds, and the combined settlement reconciliation milestone',
            '3',
            '1',
          ],
        ],
      },
      rankedTable(14, true),
    ],
  });

  it('renders a structurally valid Forecast deck preserving every projected value', async () => {
    const bytes = await renderSummaryPptx(forecastProjection);
    const validation = await validatePptx(bytes);
    expect(validation.valid).toBe(true);

    const slides = await allSlideXml(bytes);
    expect(slides.length).toBeGreaterThan(2);
    const allText = slides.map((xml) => extractTexts(xml).join('|')).join('|');

    // Callout text
    expect(allText).toContain('Conditional Forecast — Active Blockers');
    expect(allText).toContain('Checkout — blocked (no delay assumed)');
    expect(allText).toContain('Scope Notes & Exclusions');
    // Table content
    expect(allText).toContain('Forecast Completion & Assumptions');
    expect(allText).toContain('Sprint 11 (2026-09-20) · as of 2026-09-01');
    expect(allText).toContain('shared-capacity-v1 · fixed-contiguous · sequential-only · ceil-once');
    expect(allText).toContain('Delivery Milestones');
    expect(allText).toContain('Checkout, Refunds, and the combined settlement reconciliation milestone');
    // Ranked schedule headers repeated on continuation slides
    const statusHeaderSlides = slides.filter((xml) => extractTexts(xml).includes('Status'));
    expect(statusHeaderSlides.length).toBeGreaterThan(1);
    // Every text-bearing value from the ranked rows survives
    expect(allText).toContain('Sprint 10 (2026-09-07)');
    expect(allText).toContain('Sprint 11 (2026-09-20)');
  });

  it('keeps every shape and table above the footer band', async () => {
    const bytes = await renderSummaryPptx(forecastProjection);
    const slides = await allSlideXml(bytes);
    for (const xml of slides) {
      const bottoms = verticalBottomsIn(xml);
      expect(bottoms.length).toBeGreaterThan(0);
      for (const bottom of bottoms) {
        // The footer stamp itself starts at FOOTER_Y_IN and is 0.25 in tall.
        expect(bottom).toBeLessThanOrEqual(FOOTER_Y_IN + 0.26);
      }
    }
  });

  it('renders a generic multi-table rollup projection', async () => {
    const projection = baseProjection({
      subtitle: 'Overview',
      summaryTables: [
        { title: 'Delivery Status', columns: ['Status', 'Count'], rows: [['Delivered', '4'], ['In progress', '7']] },
        { title: 'Phase Rollup', columns: ['Phase', 'Items', 'Points'], rows: [['Discovery', '3', '11 pt']] },
      ],
    });
    const bytes = await renderSummaryPptx(projection);
    expect((await validatePptx(bytes)).valid).toBe(true);
    const allText = (await allSlideXml(bytes)).map((xml) => extractTexts(xml).join('|')).join('|');
    expect(allText).toContain('Delivery Status');
    expect(allText).toContain('Phase Rollup');
    expect(allText).toContain('Discovery');
  });

  it('renders an empty summary projection with the fallback message', async () => {
    const bytes = await renderSummaryPptx(baseProjection());
    expect((await validatePptx(bytes)).valid).toBe(true);
    const slides = await allSlideXml(bytes);
    expect(slides).toHaveLength(1);
    expect(extractTexts(slides[0])).toContain('No summary data available.');
  });

  it('strips XML 1.0 forbidden control characters from every cell and callout', async () => {
    const projection = baseProjection({
      projectName: 'Bad\u0000Name\u0007',
      callouts: [{ tone: 'warning', title: 'Blocked\u0001', lines: ['line\u0002one'] }],
      summaryTables: [
        {
          title: 'Table\u0003',
          columns: ['Col\u0004'],
          rows: [['Cell\u0005']],
        },
      ],
    });
    const bytes = await renderSummaryPptx(projection);
    const slides = await allSlideXml(bytes);
    for (const xml of slides) {
      // eslint-disable-next-line no-control-regex
      expect(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(xml)).toBe(false);
    }
    const allText = slides.map((xml) => extractTexts(xml).join('|')).join('|');
    expect(allText).toContain('BadName');
    expect(allText).toContain('Blocked');
    expect(allText).toContain('Cell');
  });

  it('produces byte-identical slide XML across repeated runs', async () => {
    const first = await renderSummaryPptx(forecastProjection);
    const second = await renderSummaryPptx(forecastProjection);
    expect(await allSlideXml(second)).toEqual(await allSlideXml(first));
  });

  it('paginates a 40-line callout title inside the body band, with and without body lines', async () => {
    const title = Array.from({ length: 40 }, (_, i) => `Title line ${i + 1}`).join('\n');
    for (const lines of [[], ['First body line', 'Second body line']]) {
      const projection = baseProjection({ callouts: [{ tone: 'warning', title, lines }] });
      const plans = buildSummaryPptxSlidePlans(projection);
      expect(plans.length).toBeGreaterThan(1);
      for (const plan of plans) expect(plan.contentBottomIn).toBeLessThanOrEqual(CONTENT_BOTTOM_MAX_IN);

      const bytes = await renderSummaryPptx(projection);
      expect((await validatePptx(bytes)).valid).toBe(true);
      let allText = '';
      for (const xml of await allSlideXml(bytes)) {
        for (const bottom of bodyVerticalBottomsIn(xml)) {
          expect(bottom).toBeLessThanOrEqual(CONTENT_BOTTOM_MAX_IN + 1e-3);
        }
        allText += `${extractTexts(xml).join('|')}|`;
      }
      for (let i = 1; i <= 40; i += 1) expect(allText).toContain(`Title line ${i}`);
      for (const line of lines) expect(allText).toContain(line);
    }
  });

  it('splits multiline header-only tables across slides inside the body band', async () => {
    for (const headerLineCount of [40, 60]) {
      const header = Array.from({ length: headerLineCount }, (_, i) => `Header line ${i + 1}`).join('\n');
      const projection = baseProjection({
        summaryTables: [{ title: 'Oversized Header', columns: [header, 'Value'], rows: [] }],
      });
      const plans = buildSummaryPptxSlidePlans(projection);
      // 40 lines still fit one page at a stepped-down font; 60 lines must split.
      if (headerLineCount > 40) expect(plans.length).toBeGreaterThan(1);
      for (const plan of plans) {
        expect(plan.contentBottomIn).toBeLessThanOrEqual(CONTENT_BOTTOM_MAX_IN);
        if (plan.body.kind !== 'table') throw new Error('expected table body');
        expect(plan.body.table.rows).toEqual([]);
        const tableBottom =
          TABLE_Y_IN + plan.body.headerHeightIn + plan.body.rowHeightsIn.reduce((sum, height) => sum + height, 0);
        expect(tableBottom).toBeLessThanOrEqual(CONTENT_BOTTOM_MAX_IN + 1e-9);
      }

      const bytes = await renderSummaryPptx(projection);
      expect((await validatePptx(bytes)).valid).toBe(true);
      let allText = '';
      for (const xml of await allSlideXml(bytes)) {
        const bottoms = bodyVerticalBottomsIn(xml);
        expect(bottoms.length).toBeGreaterThan(0);
        for (const bottom of bottoms) expect(bottom).toBeLessThanOrEqual(CONTENT_BOTTOM_MAX_IN + 1e-3);
        allText += `${extractTexts(xml).join('|')}|`;
      }
      for (let i = 1; i <= headerLineCount; i += 1) expect(allText).toContain(`Header line ${i}`);
    }
  });

  it('keeps an unbroken emoji sequence intact across slides', async () => {
    const projection = baseProjection({ callouts: [{ tone: 'info', title: 'Emoji Run', lines: ['🚀'.repeat(1200)] }] });
    const plans = buildSummaryPptxSlidePlans(projection);
    expect(plans.length).toBeGreaterThan(1);
    for (const plan of plans) expect(plan.contentBottomIn).toBeLessThanOrEqual(CONTENT_BOTTOM_MAX_IN);

    const bytes = await renderSummaryPptx(projection);
    expect((await validatePptx(bytes)).valid).toBe(true);
    const slides = await allSlideXml(bytes);
    expect(slides.length).toBeGreaterThan(1);
    let joined = '';
    for (const xml of slides) joined += extractTexts(xml).join('');
    // No replacement characters and no lone surrogates: cuts land on grapheme boundaries.
    expect(/[\uFFFD]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(joined)).toBe(false);
    expect(joined.match(/🚀/gu) ?? []).toHaveLength(1200);
  });
});

describe('buildSummaryPptxSlidePlans (long callouts)', () => {
  it('keeps every callout line beyond the former 10,000-iteration cutoff', () => {
    const lines = Array.from({ length: 10_001 }, (_, i) => (i === 10_000 ? 'FINAL-MARKER-10001' : `line ${i + 1}`));
    const plans = buildSummaryPptxSlidePlans(
      baseProjection({ callouts: [{ tone: 'info', title: 'Many Lines', lines }] }),
      { maxCalloutLinesPerSlide: 2 },
    );
    expect(plans.length).toBeGreaterThanOrEqual(10_001);
    const lastPlan = plans[plans.length - 1];
    if (lastPlan.body.kind !== 'callouts') throw new Error('expected callouts body');
    const finalLines = lastPlan.body.boxes.flatMap((box) => [...box.callout.lines]);
    expect(finalLines).toContain('FINAL-MARKER-10001');

    // Every original line survives somewhere in the deck.
    const emitted = plans.flatMap((plan) =>
      plan.body.kind === 'callouts' ? plan.body.boxes.flatMap((box) => [...box.callout.lines]) : [],
    );
    expect(emitted).toHaveLength(10_001);
  });
});

describe('createExportWorkerMessageHandler (ExportSummaryPptx)', () => {
  function summaryRequest(): ExportWorkerRequest {
    return {
      type: 'ExportSummaryPptx',
      requestId: 'req-summary-1',
      format: 'pptx',
      projection: baseProjection({
        summaryTables: [{ title: 'Delivery Status', columns: ['Status', 'Count'], rows: [['Delivered', '2']] }],
      }),
      projectId: 'p1',
      projectRevision: 4,
      filename: 'sample-summary.pptx',
      mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    };
  }

  it('posts an ExportSummaryPptxResult with valid pptx bytes', async () => {
    const posted: ExportWorkerResponse[] = [];
    const handler = createExportWorkerMessageHandler((resp) => posted.push(resp));

    await handler({ data: summaryRequest() } as MessageEvent<ExportWorkerRequest>);

    expect(posted).toHaveLength(1);
    const response = posted[0];
    if (response.type !== 'ExportSummaryPptxResult') {
      throw new Error(`expected ExportSummaryPptxResult, received ${response.type}`);
    }
    expect(response.requestId).toBe('req-summary-1');
    expect(response.format).toBe('pptx');
    expect(response.projectId).toBe('p1');
    expect(response.projectRevision).toBe(4);
    expect((await validatePptx(response.bytes)).valid).toBe(true);
  });

  it('posts ExportWorkerFailed with format pptx when postMessage throws', async () => {
    const posted: ExportWorkerResponse[] = [];
    const handler = createExportWorkerMessageHandler((resp) => {
      posted.push(resp);
      if (resp.type === 'ExportSummaryPptxResult') throw new Error('clone failed');
    });

    await handler({ data: summaryRequest() } as MessageEvent<ExportWorkerRequest>);

    expect(posted).toHaveLength(2);
    const failure = posted[1];
    expect(failure.type).toBe('ExportWorkerFailed');
    if (failure.type !== 'ExportWorkerFailed') return;
    expect(failure.format).toBe('pptx');
    expect(failure.requestId).toBe('req-summary-1');
    expect(failure.reason).toContain('clone failed');
  });
});

describe('summary table row-width contract (BF-1f20e694)', () => {
  function tableRowsByTitle(
    plans: ReturnType<typeof buildSummaryPptxSlidePlans>,
    title: string,
  ): readonly (readonly string[])[] {
    return plans
      .filter((plan) => plan.body.kind === 'table' && plan.body.table.title === title)
      .flatMap((plan) => (plan.body.kind === 'table' ? plan.body.table.rows : []));
  }

  it('throws RangeError when a row is wider than its declared columns', () => {
    const wide: DocumentSummaryTable = { title: 'Wide', columns: ['A'], rows: [['first', 'second']] };
    expect(() => buildSummaryPptxSlidePlans(baseProjection({ summaryTables: [wide] }))).toThrowError(RangeError);
    expect(() => buildSummaryPptxSlidePlans(baseProjection({ summaryTables: [wide] }))).toThrowError(
      'Summary table "Wide" row 0 has 2 cells, exceeding the 1 declared column.',
    );
  });

  it('throws RangeError for a non-empty row on a 0-column table', () => {
    const orphaned: DocumentSummaryTable = { title: 'No Columns', columns: [], rows: [['orphan']] };
    expect(() => buildSummaryPptxSlidePlans(baseProjection({ summaryTables: [orphaned] }))).toThrowError(RangeError);
    expect(() => buildSummaryPptxSlidePlans(baseProjection({ summaryTables: [orphaned] }))).toThrowError(
      'Summary table "No Columns" row 0 has 1 cell, exceeding the 0 declared columns.',
    );
  });

  it('right-pads short rows and materializes sparse rows to the declared width', () => {
    const sparseRow = new Array<string>(2);
    sparseRow[1] = 'second';
    const plans = buildSummaryPptxSlidePlans(
      baseProjection({
        summaryTables: [
          { title: 'Short', columns: ['A', 'B'], rows: [['only-first']] },
          { title: 'Sparse', columns: ['A', 'B'], rows: [sparseRow] },
        ],
      }),
    );

    expect(tableRowsByTitle(plans, 'Short')).toEqual([['only-first', '']]);
    expect(tableRowsByTitle(plans, 'Sparse')).toEqual([['', 'second']]);
    // The caller's sparse array is left untouched.
    expect(0 in sparseRow).toBe(false);
    expect(sparseRow).toHaveLength(2);
  });

  it('keeps the 0-column muted slide for a table with no columns and no rows', () => {
    const plans = buildSummaryPptxSlidePlans(
      baseProjection({ summaryTables: [{ title: 'No Columns', columns: [], rows: [] }] }),
    );
    expect(plans).toHaveLength(1);
    if (plans[0].body.kind !== 'table') throw new Error('expected table body');
    expect(plans[0].body.colWidthsIn).toEqual([]);
    expect(plans[0].body.table.rows).toEqual([]);
  });

  it('rejects with RangeError instead of emitting a truncated deck', async () => {
    const projection = baseProjection({
      summaryTables: [{ title: 'Wide', columns: ['A'], rows: [['first', 'second']] }],
    });
    await expect(renderSummaryPptx(projection)).rejects.toThrowError(RangeError);
    await expect(renderSummaryPptx(projection)).rejects.toThrowError(
      'Summary table "Wide" row 0 has 2 cells, exceeding the 1 declared column.',
    );
  });

  it('posts ExportWorkerFailed with format pptx when a summary row is wider than its columns', async () => {
    const posted: ExportWorkerResponse[] = [];
    const handler = createExportWorkerMessageHandler((resp) => posted.push(resp));
    const request: ExportWorkerRequest = {
      type: 'ExportSummaryPptx',
      requestId: 'req-wide-1',
      format: 'pptx',
      projection: baseProjection({
        summaryTables: [{ title: 'Wide', columns: ['A'], rows: [['first', 'second']] }],
      }),
      projectId: 'p1',
      projectRevision: 4,
      filename: 'sample-summary.pptx',
      mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    };

    await handler({ data: request } as MessageEvent<ExportWorkerRequest>);

    expect(posted).toHaveLength(1);
    const failure = posted[0];
    expect(failure.type).toBe('ExportWorkerFailed');
    if (failure.type !== 'ExportWorkerFailed') return;
    expect(failure.format).toBe('pptx');
    expect(failure.requestId).toBe('req-wide-1');
    expect(failure.reason).toContain('Summary table "Wide" row 0 has 2 cells, exceeding the 1 declared column.');
  });
});
