/**
 * Summary deck PPTX renderer (FP-6752346b) for non-outline DocumentProjections carrying `callouts`
 * and `summaryTables`. `buildSummaryPptxSlidePlans` is pure, so a projection + `generatedAt` always
 * yields byte-identical slide XML; `renderSummaryPptx` draws those plans. Every body ends at or
 * above `CONTENT_BOTTOM_MAX_IN`, leaving the footer band at `FOOTER_Y_IN` untouched.
 */
import PptxGenJS from 'pptxgenjs';
import { sanitizeDocxXmlText, type DocumentCallout, type DocumentProjection, type DocumentSummaryTable } from '../../contracts/document';

export { PPTX_MIME } from './gantt-pptx.renderer';

export const DEFAULT_SUMMARY_PPTX_MAX_ROWS = 12; // rows per slide before a table paginates
export const DEFAULT_SUMMARY_PPTX_MAX_CALLOUT_LINES = 14; // wrapped callout lines per slide
export const CONTENT_TOP_IN = 1.0; // top of the slide body band
export const CONTENT_BOTTOM_MAX_IN = 6.85; // hard floor for any slide body
export const FOOTER_Y_IN = 7.05; // footer stamp y (shared with the Gantt deck)
export const TABLE_Y_IN = 1.44; // table top inside the body band
export const TABLE_MAX_H_IN = 5.4; // header + body rows per slide

const CONTENT_LEFT_IN = 0.45, CONTENT_WIDTH_IN = 12.433;
const CALLOUT_PADDING_IN = 0.15, CALLOUT_GAP_IN = 0.16, CALLOUT_TITLE_FONT_PT = 11;
const CALLOUT_TEXT_WIDTH_IN = CONTENT_WIDTH_IN - 2 * CALLOUT_PADDING_IN;
const CALLOUT_FONT_STEPS: readonly number[] = [10, 9, 8], CALLOUT_MIN_FONT_PT = 8;
const TABLE_FONT_STEPS: readonly number[] = [9.5, 8.5, 7.5, 7];
const TABLE_DEFAULT_FONT_PT = 9.5, TABLE_MIN_FONT_PT = 7;
const CELL_PADDING_IN = 0.16, HEADER_MIN_H_IN = 0.34, ROW_MIN_H_IN = 0.3, LINE_SPACING_MULTIPLE = 1.25;
// Meridian dark palette, matching gantt-pptx.renderer.ts.
const COLOR_BG = '0A0C10', COLOR_BORDER = '232936', COLOR_TEXT = 'E6EAF2', COLOR_MUTED = '79839A';
const COLOR_WARNING = 'F0863F', COLOR_WARNING_BG = '241A10';
const COLOR_INFO = '2F6BFF', COLOR_INFO_BG = '101827', COLOR_HEADER_BG = '12151C';
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export interface SummaryPptxLayoutOptions {
  readonly maxRowsPerSlide?: number; readonly maxCalloutLinesPerSlide?: number;
}
export interface SummaryPptxCalloutBox {
  readonly callout: DocumentCallout; readonly yIn: number; readonly hIn: number; readonly fontSizePt: number;
}
export type SummaryPptxSlideBody =
  | { readonly kind: 'callouts'; readonly callouts: readonly DocumentCallout[]; readonly boxes: readonly SummaryPptxCalloutBox[] }
  | { readonly kind: 'table'; readonly table: DocumentSummaryTable; readonly isContinuation: boolean; readonly tablePageIndex: number;
      readonly totalTablePages: number; readonly colWidthsIn: readonly number[]; readonly headerHeightIn: number;
      readonly rowHeightsIn: readonly number[]; readonly tableFontSizePt: number }
  | { readonly kind: 'empty'; readonly message: string };
export interface SummaryPptxSlidePlan {
  readonly pageNumber: number; readonly totalPages: number; readonly projectName: string; readonly subtitle: string;
  readonly headerMeta: string; readonly footerStamp: string; readonly contentBottomIn: number; readonly body: SummaryPptxSlideBody;
}

type TablePage = Omit<Extract<SummaryPptxSlideBody, { kind: 'table' }>, 'isContinuation' | 'tablePageIndex' | 'totalTablePages'>;
interface CalloutPack {
  readonly lineCount: number; readonly fontSizePt: number; readonly titleLines: number; readonly heightIn: number; readonly yIn: number;
}

/** `YYYY-MM-DD…` -> `"Mon D, YYYY"`; anything else is XML-sanitized verbatim. */
export function formatIsoDate(iso: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.slice(0, 10));
  const monthName = match === null ? undefined : MONTH_NAMES[Number(match[2]) - 1];
  const day = match === null ? 0 : Number(match[3]);
  if (match === null || monthName === undefined || day < 1 || day > 31) return sanitizeDocxXmlText(iso);
  return `${monthName} ${day}, ${Number(match[1])}`;
}

/** Conservative characters-per-line estimate for a font size and usable width. */
function charsPerLineFor(usableWidthIn: number, fontSizePt: number): number {
  return Math.max(8, Math.floor((usableWidthIn * 72) / (fontSizePt * 0.6)));
}

/** Wrapped visual line count; embedded newlines always start a new line. */
export function estimateWrappedLines(text: string, usableWidthIn: number, fontSizePt: number): number {
  const perLine = charsPerLineFor(usableWidthIn, fontSizePt);
  return text.split(/\r?\n/).reduce((total, segment) => total + Math.max(1, Math.ceil(segment.length / perLine)), 0);
}

/** Height of one wrapped line at `fontSizePt`, in inches (matches rendered line spacing). */
function lineHeightIn(fontSizePt: number): number {
  return (fontSizePt * LINE_SPACING_MULTIPLE) / 72;
}

/** Height of a callout box carrying `titleLines` + `bodyLines` wrapped lines. */
function calloutBoxHeightIn(titleLines: number, bodyLines: number, fontSizePt: number): number {
  return 0.14 + titleLines * lineHeightIn(CALLOUT_TITLE_FONT_PT) + bodyLines * lineHeightIn(fontSizePt);
}

const GRAPHEME_SEGMENTER = new Intl.Segmenter('en', { granularity: 'grapheme' });

/**
 * Split one over-long line into chunks of <= `maxLines` wrapped lines, keeping every character.
 * Cuts land on grapheme boundaries (never inside a UTF-16 surrogate pair), prefer a trailing space,
 * and always advance so even an oversized single grapheme makes progress.
 */
export function splitOversizedCalloutLine(line: string, maxLines: number, usableWidthIn: number, fontSizePt: number): readonly string[] {
  const maxChars = Math.max(1, Math.floor(maxLines) * charsPerLineFor(usableWidthIn, fontSizePt));
  const chunks: string[] = [];
  for (const segment of line.split(/\r?\n/)) {
    let start = 0, lastSpaceEnd = 0, prevEnd = 0;
    for (const { index, segment: grapheme } of GRAPHEME_SEGMENTER.segment(segment)) {
      const end = index + grapheme.length;
      // Cut before this grapheme while the pending run would overflow `maxChars`.
      while (end - start > maxChars) {
        const cut = lastSpaceEnd > start ? lastSpaceEnd : prevEnd > start ? prevEnd : end;
        chunks.push(segment.slice(start, cut));
        start = cut; lastSpaceEnd = 0;
      }
      prevEnd = end;
      if (grapheme === ' ') lastSpaceEnd = end;
    }
    const tail = segment.slice(start);
    if (tail.length > 0 || segment.length === 0) chunks.push(tail);
  }
  return Object.freeze(chunks);
}

/** Pack over-long text into whole-slide chunks of <= `maxLines` wrapped lines (>= 1 piece each). */
function splitTextIntoLineBoundedChunks(text: string, maxLines: number, usableWidthIn: number, fontSizePt: number): readonly string[] {
  const chunks: string[] = [];
  let current = '';
  let started = false;
  for (const piece of splitOversizedCalloutLine(text, maxLines, usableWidthIn, fontSizePt)) {
    const candidate: string = started ? `${current}\n${piece}` : piece;
    if (started && estimateWrappedLines(candidate, usableWidthIn, fontSizePt) > maxLines) {
      chunks.push(current); current = piece;
    } else {
      current = candidate; started = true;
    }
  }
  if (started) chunks.push(current);
  return Object.freeze(chunks);
}

const clamp = (value: number, min: number, max: number): number => (value < min ? min : value > max ? max : value);

/** Deterministic content-weighted column widths summing to the content width. */
export function computeTableColumnWidths(columns: readonly string[], rows: readonly (readonly string[])[]): readonly number[] {
  const k = columns.length;
  if (k < 3) return Object.freeze(k === 0 ? [] : k === 1 ? [CONTENT_WIDTH_IN] : [3.4, CONTENT_WIDTH_IN - 3.4]);
  const weights = columns.map((column, i) =>
    clamp(rows.reduce((longest, row) => Math.max(longest, (row[i] ?? '').length), column.length), 6, 48));
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0) || 1;
  const floor = Math.min(0.85, CONTENT_WIDTH_IN / k);
  const widths = weights.map((weight) => (weight / totalWeight) * CONTENT_WIDTH_IN);
  // Lift sub-floor columns, then take the difference proportionally from the rest.
  let deficit = 0;
  widths.forEach((width, i) => { if (width < floor) { deficit += floor - width; widths[i] = floor; } });
  const donatable = widths.reduce((sum, width) => sum + (width > floor ? width - floor : 0), 0);
  if (deficit > 0 && donatable > 0) widths.forEach((width, i) => { if (width > floor) widths[i] -= deficit * ((width - floor) / donatable); });
  return Object.freeze(widths.map((width) => Number(width.toFixed(4))));
}

/** Wrapped-line-aware row height for one table row (header or body). */
export function estimateTableRowHeightIn(cells: readonly string[], colWidthsIn: readonly number[], fontSizePt: number, isHeader: boolean): number {
  let maxLines = 1;
  colWidthsIn.forEach((width, i) => {
    maxLines = Math.max(maxLines, estimateWrappedLines(cells[i] ?? '', Math.max(0.2, width - CELL_PADDING_IN), fontSizePt));
  });
  return Math.max(isHeader ? HEADER_MIN_H_IN : ROW_MIN_H_IN, maxLines * lineHeightIn(fontSizePt) + 0.12);
}

function sanitizeCallout(callout: DocumentCallout): DocumentCallout {
  return Object.freeze({ tone: callout.tone, title: sanitizeDocxXmlText(callout.title),
    lines: Object.freeze(callout.lines.map((line) => sanitizeDocxXmlText(line))) });
}

function sanitizeTable(table: DocumentSummaryTable): DocumentSummaryTable {
  return Object.freeze({ title: sanitizeDocxXmlText(table.title),
    columns: Object.freeze(table.columns.map((column) => sanitizeDocxXmlText(column))),
    rows: Object.freeze(table.rows.map((row) => Object.freeze(row.map((cell) => sanitizeDocxXmlText(cell))))) });
}

/** Normalize sanitized rows to exactly `columns.length` cells each. */
function normalizeRows(table: DocumentSummaryTable): readonly (readonly string[])[] {
  const count = table.columns.length;
  return Object.freeze(table.rows.map((row) =>
    row.length === count ? row : Object.freeze(Array.from({ length: count }, (_, i) => row[i] ?? ''))));
}

/** Pack as many of `lines` (from `startIndex`) as fit from `yIn` (fonts 10 -> 9 -> 8), else null. */
function packCalloutBox(title: string, lines: readonly string[], startIndex: number, yIn: number, lineBudget: number): CalloutPack | null {
  const titleLines = estimateWrappedLines(title, CALLOUT_TEXT_WIDTH_IN, CALLOUT_TITLE_FONT_PT);
  for (const fontSizePt of CALLOUT_FONT_STEPS) {
    let taken = 0, bodyLines = 0;
    for (let i = startIndex; i < lines.length; i += 1) {
      const wrapped = estimateWrappedLines(lines[i], CALLOUT_TEXT_WIDTH_IN, fontSizePt);
      if (titleLines + bodyLines + wrapped > lineBudget) break;
      if (yIn + calloutBoxHeightIn(titleLines, bodyLines + wrapped, fontSizePt) > CONTENT_BOTTOM_MAX_IN) break;
      taken += 1;
      bodyLines += wrapped;
    }
    if (taken > 0) return { lineCount: taken, fontSizePt, titleLines, heightIn: calloutBoxHeightIn(titleLines, bodyLines, fontSizePt), yIn };
  }
  return null;
}

/** Wrapped-line-aware callout pagination inside the y = 1.00 .. 6.85 band. */
function planCalloutBodies(callouts: readonly DocumentCallout[], maxWrappedLinesPerSlide: number): readonly SummaryPptxSlideBody[] {
  const bodies: SummaryPptxSlideBody[] = [];
  let boxes: SummaryPptxCalloutBox[] = [], cursorY = CONTENT_TOP_IN, usedLines = 0;
  const flush = (): void => {
    if (boxes.length === 0) return;
    bodies.push(Object.freeze({ kind: 'callouts' as const, callouts: Object.freeze(boxes.map((box) => box.callout)), boxes: Object.freeze([...boxes]) }));
    boxes = []; cursorY = CONTENT_TOP_IN; usedLines = 0;
  };
  const push = (tone: DocumentCallout['tone'], title: string, lines: readonly string[], yIn: number, hIn: number, fontSizePt: number): void => {
    boxes.push(Object.freeze({ callout: Object.freeze({ tone, title, lines: Object.freeze([...lines]) }), yIn, hIn, fontSizePt }));
    cursorY = yIn + hIn;
  };
  const nextY = (): number => (boxes.length === 0 ? CONTENT_TOP_IN : cursorY + CALLOUT_GAP_IN);
  // Wrapped body lines a fresh slide holds under a one-line `(cont.)` title.
  const freshCapacity = Math.max(1, maxWrappedLinesPerSlide - estimateWrappedLines('(cont.) Title', CALLOUT_TEXT_WIDTH_IN, CALLOUT_TITLE_FONT_PT));
  // Title fragments never exceed this many wrapped lines, keeping room for a `(cont.)` wrap line and one body line.
  const maxTitleLines = Math.max(1,
    Math.floor((CONTENT_BOTTOM_MAX_IN - CONTENT_TOP_IN - 0.14 - lineHeightIn(CALLOUT_MIN_FONT_PT)) / lineHeightIn(CALLOUT_TITLE_FONT_PT)) - 1);
  const placeTitleOnlyBox = (tone: DocumentCallout['tone'], title: string): void => {
    const titleLines = estimateWrappedLines(title, CALLOUT_TEXT_WIDTH_IN, CALLOUT_TITLE_FONT_PT);
    const hIn = calloutBoxHeightIn(titleLines, 0, CALLOUT_FONT_STEPS[0]);
    if (boxes.length > 0 && nextY() + hIn > CONTENT_BOTTOM_MAX_IN) flush();
    const yIn = nextY();
    push(tone, title, [], yIn, Math.max(0.2, Math.min(hIn, CONTENT_BOTTOM_MAX_IN - yIn)), CALLOUT_FONT_STEPS[0]);
    usedLines += titleLines;
  };

  for (const callout of callouts) {
    const tone = callout.tone;
    // Oversized titles paginate into band-sized fragments so title text can never escape the body band.
    const titleChunks = estimateWrappedLines(callout.title, CALLOUT_TEXT_WIDTH_IN, CALLOUT_TITLE_FONT_PT) > maxTitleLines
      ? splitTextIntoLineBoundedChunks(callout.title, maxTitleLines, CALLOUT_TEXT_WIDTH_IN, CALLOUT_TITLE_FONT_PT)
      : [callout.title];
    for (const prefixTitle of titleChunks.slice(0, -1)) { placeTitleOnlyBox(tone, prefixTitle); flush(); }
    const activeTitle = titleChunks[titleChunks.length - 1];

    // Zero-line callouts are preserved as title-only boxes.
    if (callout.lines.length === 0) { placeTitleOnlyBox(tone, activeTitle); continue; }

    // Body capacity comes from the room left under the real title, including any `(cont.)` wrap.
    const contTitle = `${activeTitle} (cont.)`;
    const effectiveTitleLines = Math.max(
      estimateWrappedLines(activeTitle, CALLOUT_TEXT_WIDTH_IN, CALLOUT_TITLE_FONT_PT),
      estimateWrappedLines(contTitle, CALLOUT_TEXT_WIDTH_IN, CALLOUT_TITLE_FONT_PT));
    const availableBodyH = Math.max(lineHeightIn(CALLOUT_MIN_FONT_PT),
      CONTENT_BOTTOM_MAX_IN - CONTENT_TOP_IN - calloutBoxHeightIn(effectiveTitleLines, 0, CALLOUT_MIN_FONT_PT));
    const calloutLineCap = Math.min(freshCapacity, Math.max(1, Math.floor(availableBodyH / lineHeightIn(CALLOUT_FONT_STEPS[0]))));
    // Expand any single line that could never fit a slide on its own.
    const expanded = callout.lines.flatMap((line) =>
      estimateWrappedLines(line, CALLOUT_TEXT_WIDTH_IN, CALLOUT_FONT_STEPS[0]) > calloutLineCap
        ? splitOversizedCalloutLine(line, calloutLineCap, CALLOUT_TEXT_WIDTH_IN, CALLOUT_FONT_STEPS[0])
        : [line]);

    // Pack line chunks across slides from a monotonically advancing index; each step consumes >= 1 line.
    let lineIndex = 0, isContinuation = false;
    while (lineIndex < expanded.length) {
      const title = isContinuation ? contTitle : activeTitle;
      let pack = packCalloutBox(title, expanded, lineIndex, nextY(), Math.max(1, maxWrappedLinesPerSlide - usedLines));
      if (pack === null && boxes.length > 0) { flush(); continue; } // retry the chunk on a fresh slide
      if (pack === null) {
        // Fresh slide with nothing fitting (pathological title or budget): place one clamped line.
        const titleLines = estimateWrappedLines(title, CALLOUT_TEXT_WIDTH_IN, CALLOUT_TITLE_FONT_PT);
        const bodyLines = estimateWrappedLines(expanded[lineIndex], CALLOUT_TEXT_WIDTH_IN, CALLOUT_MIN_FONT_PT);
        const rawHeightIn = calloutBoxHeightIn(titleLines, bodyLines, CALLOUT_MIN_FONT_PT);
        pack = { lineCount: 1, fontSizePt: CALLOUT_MIN_FONT_PT, titleLines, yIn: CONTENT_TOP_IN,
          heightIn: Math.max(0.2, Math.min(rawHeightIn, CONTENT_BOTTOM_MAX_IN - CONTENT_TOP_IN)) };
      }
      const chunk = expanded.slice(lineIndex, lineIndex + pack.lineCount), boxH = Math.max(0.2, pack.heightIn);
      push(tone, title, chunk, pack.yIn, boxH, pack.fontSizePt);
      usedLines += pack.titleLines;
      for (const line of chunk) usedLines += estimateWrappedLines(line, CALLOUT_TEXT_WIDTH_IN, pack.fontSizePt);
      lineIndex += pack.lineCount;
      isContinuation = true;
      // The slide is full by construction, so a continuation box starts on a fresh slide.
      if (lineIndex < expanded.length) flush();
    }
  }

  flush();
  return Object.freeze(bodies);
}

/** Wrapped-line-aware table pagination within TABLE_MAX_H_IN, column headers repeated per page. */
function planTableBodies(table: DocumentSummaryTable, maxRowsPerSlide: number): readonly SummaryPptxSlideBody[] {
  const columns = table.columns, rows = normalizeRows(table);
  const colWidthsIn = computeTableColumnWidths(columns, rows);
  const headerHeightAt = (size: number): number => estimateTableRowHeightIn(columns, colWidthsIn, size, true);
  const rowHeightAt = (cells: readonly string[], size: number): number => estimateTableRowHeightIn(cells, colWidthsIn, size, false);
  const pages: TablePage[] = [];
  const makePage = (pageColumns: readonly string[], pageRows: readonly (readonly string[])[], headerHeightIn: number,
    rowHeightsIn: readonly number[], tableFontSizePt: number): TablePage => Object.freeze({
    kind: 'table' as const, table: Object.freeze({ title: table.title, columns: pageColumns, rows: pageRows }),
    colWidthsIn, headerHeightIn, rowHeightsIn: Object.freeze(rowHeightsIn.map((height) => Number(height.toFixed(4)))), tableFontSizePt,
  });
  // Single height budget: TABLE_Y_IN + headerHeightIn + sum(rowHeightsIn) <= CONTENT_BOTTOM_MAX_IN.
  const budget = CONTENT_BOTTOM_MAX_IN - TABLE_Y_IN;
  const clampPageHeights = (headerH: number, rowHs: readonly number[]): { headerH: number; rowHs: number[] } => {
    const total = headerH + rowHs.reduce((sum, height) => sum + height, 0);
    if (total <= budget) return { headerH, rowHs: [...rowHs] };
    const scale = budget / total;
    // Flooring to 4 decimals keeps rounding from nudging the table past the body band.
    const scale4 = (value: number): number => Math.floor(value * 1e4) / 1e4;
    return { headerH: scale4(headerH * scale), rowHs: rowHs.map((height) => scale4(height * scale)) };
  };

  if (columns.length === 0) {
    // 0-column tables render a muted message instead of a table (addTable([]) throws).
    pages.push(makePage(columns, Object.freeze([]), 0, [], TABLE_DEFAULT_FONT_PT));
  } else if (rows.length === 0) {
    // 0-row tables emit header-only slides: step the font down, else split an oversized header.
    const fitted = TABLE_FONT_STEPS.find((size) => headerHeightAt(size) <= TABLE_MAX_H_IN);
    if (fitted !== undefined) {
      const clamped = clampPageHeights(headerHeightAt(fitted), []);
      pages.push(makePage(columns, Object.freeze([]), clamped.headerH, [], fitted));
    } else {
      const maxHeaderLines = Math.max(1, Math.floor((TABLE_MAX_H_IN - 0.12) / lineHeightIn(TABLE_MIN_FONT_PT)));
      const colChunks = columns.map((column, i) =>
        splitTextIntoLineBoundedChunks(column, maxHeaderLines, Math.max(0.2, colWidthsIn[i] - CELL_PADDING_IN), TABLE_MIN_FONT_PT));
      const pageCount = Math.max(...colChunks.map((chunks) => chunks.length));
      for (let page = 0; page < pageCount; page += 1) {
        const pageColumns = Object.freeze(colChunks.map((chunks) => chunks[page] ?? ''));
        const clamped = clampPageHeights(estimateTableRowHeightIn(pageColumns, colWidthsIn, TABLE_MIN_FONT_PT, true), []);
        pages.push(makePage(pageColumns, Object.freeze([]), clamped.headerH, [], TABLE_MIN_FONT_PT));
      }
    }
  } else {
    let rowIndex = 0;
    while (rowIndex < rows.length) {
      const pageRows: (readonly string[])[] = [], rowHeightsIn: number[] = [];
      let fontSizePt = TABLE_DEFAULT_FONT_PT, headerHeightIn = headerHeightAt(fontSizePt), usedHeightIn = headerHeightIn;
      while (rowIndex < rows.length && pageRows.length < maxRowsPerSlide) {
        const candidate = rows[rowIndex], candidateHeight = rowHeightAt(candidate, fontSizePt);
        if (usedHeightIn + candidateHeight <= TABLE_MAX_H_IN) {
          pageRows.push(candidate); rowHeightsIn.push(candidateHeight);
          usedHeightIn += candidateHeight; rowIndex += 1;
          continue;
        }
        if (pageRows.length > 0) break; // start a new page
        // A single tall row on a fresh page: step the font down, else rely on the clamp below.
        const fitted = TABLE_FONT_STEPS.slice(1).find((size) => headerHeightAt(size) + rowHeightAt(candidate, size) <= TABLE_MAX_H_IN);
        fontSizePt = fitted ?? TABLE_MIN_FONT_PT;
        headerHeightIn = headerHeightAt(fontSizePt);
        const tallHeight = rowHeightAt(candidate, fontSizePt);
        usedHeightIn = headerHeightIn + tallHeight;
        rowHeightsIn.push(tallHeight);
        pageRows.push(candidate); rowIndex += 1;
      }
      const clamped = clampPageHeights(headerHeightIn, rowHeightsIn);
      pages.push(makePage(columns, Object.freeze(pageRows), clamped.headerH, clamped.rowHs, fontSizePt));
    }
  }

  const totalTablePages = pages.length;
  return Object.freeze(pages.map((page, index): SummaryPptxSlideBody =>
    Object.freeze({ ...page, isContinuation: index > 0, tablePageIndex: index, totalTablePages })));

}

/** Bottom of a slide body, in inches (always <= CONTENT_BOTTOM_MAX_IN). */
function bodyBottomIn(body: SummaryPptxSlideBody): number {
  if (body.kind === 'callouts') {
    const last = body.boxes[body.boxes.length - 1];
    return last === undefined ? CONTENT_TOP_IN : last.yIn + last.hIn;
  }
  if (body.kind === 'table') {
    // A 0-column table draws the muted "No data available." message.
    return body.colWidthsIn.length === 0 ? TABLE_Y_IN + 0.4
      : TABLE_Y_IN + body.headerHeightIn + body.rowHeightsIn.reduce((sum, height) => sum + height, 0);
  }
  return CONTENT_TOP_IN + 0.5;
}

function positiveInt(value: number | undefined, fallback: number): number {
  const rounded = value === undefined || !Number.isFinite(value) ? 0 : Math.floor(value);
  return rounded > 0 ? rounded : fallback;
}

/** Pure, deterministic slide planner: callouts first, then each summary table paginated. */
export function buildSummaryPptxSlidePlans(projection: DocumentProjection, options?: SummaryPptxLayoutOptions): readonly SummaryPptxSlidePlan[] {
  const maxRowsPerSlide = positiveInt(options?.maxRowsPerSlide, DEFAULT_SUMMARY_PPTX_MAX_ROWS);
  const maxCalloutLinesPerSlide = positiveInt(options?.maxCalloutLinesPerSlide, DEFAULT_SUMMARY_PPTX_MAX_CALLOUT_LINES);
  const projectName = sanitizeDocxXmlText(projection.projectName);
  const baseSubtitle = sanitizeDocxXmlText(projection.subtitle ?? 'Summary');
  const headerMeta = `${baseSubtitle}  ·  Revision ${projection.projectRevision}`;
  const callouts = (projection.callouts ?? []).map(sanitizeCallout);
  const tables = (projection.summaryTables ?? []).map(sanitizeTable);
  const bodies: SummaryPptxSlideBody[] = [
    ...(callouts.length > 0 ? planCalloutBodies(callouts, maxCalloutLinesPerSlide) : []),
    ...tables.flatMap((table) => planTableBodies(table, maxRowsPerSlide))];
  if (bodies.length === 0) bodies.push(Object.freeze({ kind: 'empty' as const, message: 'No summary data available.' }));

  const totalPages = bodies.length;
  const baseFooter = `Generated ${formatIsoDate(projection.generatedAt)} from ${projectName}`;
  return Object.freeze(bodies.map((body, index): SummaryPptxSlidePlan => {
    const pageNumber = index + 1;
    const subtitle = body.kind === 'table' ? `${body.table.title}${body.isContinuation ? ' (cont.)' : ''}` : baseSubtitle;
    const footerStamp = totalPages > 1 ? `${baseFooter}  ·  Page ${pageNumber} of ${totalPages}` : baseFooter;
    return Object.freeze({ pageNumber, totalPages, projectName, subtitle, headerMeta, footerStamp,
      contentBottomIn: Number(bodyBottomIn(body).toFixed(4)), body });
  }));
}

/** Draw one already-positioned summary slide plan. */
function renderSlide(pptx: PptxGenJS, plan: SummaryPptxSlidePlan): void {
  const slide = pptx.addSlide();
  slide.background = { color: COLOR_BG };
  // Header band (y = 0.22 .. 0.86) and the footer stamp at FOOTER_Y_IN.
  slide.addText(plan.projectName, { x: CONTENT_LEFT_IN, y: 0.22, w: 9.5, h: 0.36, fontSize: 20, bold: true, color: COLOR_TEXT, align: 'left', valign: 'middle' });
  slide.addText(plan.headerMeta, { x: 9.95, y: 0.24, w: 2.933, h: 0.32, fontSize: 9, color: COLOR_MUTED, align: 'right', valign: 'middle' });
  slide.addText(plan.subtitle, { x: CONTENT_LEFT_IN, y: 0.58, w: CONTENT_WIDTH_IN, h: 0.28, fontSize: 11, color: COLOR_MUTED, align: 'left', valign: 'middle' });
  slide.addShape(pptx.ShapeType.rect, { x: CONTENT_LEFT_IN, y: 0.88, w: CONTENT_WIDTH_IN, h: 0.012, fill: { color: COLOR_BORDER }, line: { color: COLOR_BORDER, width: 0.25 } });
  slide.addText(plan.footerStamp, { x: CONTENT_LEFT_IN, y: FOOTER_Y_IN, w: CONTENT_WIDTH_IN, h: 0.25, fontSize: 9, color: COLOR_MUTED, align: 'left', valign: 'middle' });

  if (plan.body.kind === 'callouts') {
    for (const box of plan.body.boxes) {
      const isWarning = box.callout.tone === 'warning';
      const hasBody = box.callout.lines.length > 0;
      // Wrapped titles take several lines, so the body starts below the title — but never past the box.
      const rawTitleH = estimateWrappedLines(box.callout.title, CALLOUT_TEXT_WIDTH_IN, CALLOUT_TITLE_FONT_PT) * lineHeightIn(CALLOUT_TITLE_FONT_PT);
      const titleH = Math.min(rawTitleH, Math.max(0.12, box.hIn - (hasBody ? 0.24 : 0.1)));
      const accent = isWarning ? COLOR_WARNING : COLOR_INFO;
      slide.addShape(pptx.ShapeType.rect, { x: CONTENT_LEFT_IN, y: box.yIn, w: CONTENT_WIDTH_IN, h: box.hIn,
        fill: { color: isWarning ? COLOR_WARNING_BG : COLOR_INFO_BG }, line: { color: accent, width: 1 } });
      slide.addText(box.callout.title, { x: CONTENT_LEFT_IN + CALLOUT_PADDING_IN, y: box.yIn + 0.06, w: CALLOUT_TEXT_WIDTH_IN,
        h: titleH, fontSize: CALLOUT_TITLE_FONT_PT, bold: true, color: accent, align: 'left', valign: 'middle' });
      if (hasBody) {
        const bodyOpts = { fontSize: box.fontSizePt, color: COLOR_TEXT };
        const bodyY = box.yIn + 0.1 + titleH;
        slide.addText(
          box.callout.lines.map((line) => ({ text: line,
            options: { breakLine: true, ...bodyOpts, lineSpacingMultiple: LINE_SPACING_MULTIPLE } })),
          { x: CONTENT_LEFT_IN + CALLOUT_PADDING_IN, y: bodyY, w: CALLOUT_TEXT_WIDTH_IN,
            h: Math.max(0.12, box.yIn + box.hIn - 0.04 - bodyY), ...bodyOpts, align: 'left', valign: 'top' });
      }
    }
    return;
  }

  if (plan.body.kind === 'table') {
    const { body } = plan; // the table title (with a `(cont.)` marker) is carried by `plan.subtitle`
    if (body.colWidthsIn.length === 0) {
      slide.addText('No data available.', { x: CONTENT_LEFT_IN, y: TABLE_Y_IN, w: CONTENT_WIDTH_IN, h: 0.4, fontSize: 12, color: COLOR_MUTED, align: 'left', valign: 'middle' });
      return;
    }
    // `lineSpacingMultiple` is set per cell: pptxgenjs only inherits a fixed list of table options.
    const cellSpacing = { lineSpacingMultiple: LINE_SPACING_MULTIPLE }, tableRows = [
      body.table.columns.map((column) => ({ text: column, options: { bold: true, color: COLOR_TEXT, fill: { color: COLOR_HEADER_BG }, ...cellSpacing } })),
      ...body.table.rows.map((row) => row.map((cell) => ({ text: cell, options: { color: COLOR_TEXT, ...cellSpacing } }))),
    ];
    // The frame height mirrors the clamped row heights so the OOXML table frame matches `<a:tr h="...">`.
    const frameHeightIn = Number((body.headerHeightIn + body.rowHeightsIn.reduce((sum, height) => sum + height, 0)).toFixed(4));
    slide.addTable(tableRows, { x: CONTENT_LEFT_IN, y: TABLE_Y_IN, w: CONTENT_WIDTH_IN, h: frameHeightIn, colW: [...body.colWidthsIn],
      rowH: [body.headerHeightIn, ...body.rowHeightsIn], fontSize: body.tableFontSizePt, color: COLOR_TEXT, fontFace: 'Calibri',
      valign: 'top', border: { type: 'solid', color: COLOR_BORDER, pt: 0.5 }, margin: [0.04, 0.08, 0.04, 0.08], autoPage: false });
    return;
  }
  slide.addText(plan.body.message, { x: CONTENT_LEFT_IN, y: CONTENT_TOP_IN + 0.2, w: CONTENT_WIDTH_IN, h: 0.5, fontSize: 14, color: COLOR_MUTED, align: 'left', valign: 'middle' });
}

/** Render a summary DocumentProjection to PPTX bytes (deterministic slide XML for a given `generatedAt`). */
export async function renderSummaryPptx(projection: DocumentProjection, options?: SummaryPptxLayoutOptions): Promise<ArrayBuffer> {
  const plans = buildSummaryPptxSlidePlans(projection, options);
  const pptx = new PptxGenJS();
  pptx.layout = 'LAYOUT_WIDE'; // 13.333 x 7.5 in
  pptx.author = 'Meridian'; pptx.company = 'Meridian';
  pptx.title = sanitizeDocxXmlText(projection.projectName);
  for (const plan of plans) renderSlide(pptx, plan);
  const out = await pptx.write({ outputType: 'arraybuffer' });
  if (typeof out === 'string') throw new Error('Unexpected string output from pptxgenjs write()');
  return out as ArrayBuffer;
}
