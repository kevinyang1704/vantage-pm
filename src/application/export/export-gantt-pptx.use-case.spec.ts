/**
 * Export Gantt to PowerPoint use case — worker ownership regression tests.
 *
 * `ExportWorkerClient` eagerly spawns a dedicated Web Worker in its constructor
 * and must be terminated once the export it served is finished. A client created
 * internally by the use case is owned by the use case; a caller-supplied client
 * is owned (and therefore terminated) by the caller.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import JSZip from 'jszip';
import type { GanttVisibleScopeResult } from '../../contracts/gantt';
import type { ExportDocxResult, ExportGanttPptxResult } from '../../contracts/export-protocol';
import { validatePptx } from '../../../tests/support/oracles/office-package.oracle';
import { projectGantt } from '../gantt/gantt.projection';
import { resolveGanttVisibleScope } from '../gantt/gantt-scope';
import { createNode, type Node } from '../../domain/tree/node.entity';
import { computeMaxRowsPerSlide } from '../gantt/gantt-pptx.projection';
import { ExportWorkerClient } from '../../adapters/export-worker/export-worker.client';
import { PPTX_MIME } from '../../adapters/export-worker/gantt-pptx.renderer';
import {
  buildGanttPptxFilename,
  exportGanttPptx,
  type ExportGanttPptxUseCaseInput,
} from './export-gantt-pptx.use-case';

const PROJECT_ID = '019ffe00-0000-7000-8000-000000000001';
const REQUEST_ID = '019ffe00-0000-7000-8000-000000000002';
const PROJECT_NAME = 'Sample Project';
const PROJECT_REVISION = 3;

function buildScope(): GanttVisibleScopeResult {
  return Object.freeze({
    visibleRows: Object.freeze([]),
    totalProjectNodes: 0,
    datedNodeCount: 0,
    undatedCount: 0,
    outOfWindowCount: 0,
    collapsedCount: 0,
    window: Object.freeze({
      dateWindowStart: '2026-01-01',
      dateWindowEnd: '2026-01-31',
      granularity: 'month',
    }),
    headerColumns: Object.freeze([]),
  });
}

function buildInput(
  overrides: Partial<ExportGanttPptxUseCaseInput> = {},
): ExportGanttPptxUseCaseInput {
  return {
    scope: buildScope(),
    phases: [],
    nodes: [],
    unlockEdges: [],
    projectName: PROJECT_NAME,
    projectId: PROJECT_ID,
    projectRevision: PROJECT_REVISION,
    generatedAt: '2026-08-24T00:00:00Z',
    ...overrides,
  };
}

function ganttPptxResult(bytes: ArrayBuffer): ExportGanttPptxResult {
  return Object.freeze({
    type: 'ExportGanttPptxResult',
    requestId: REQUEST_ID,
    format: 'pptx',
    projectId: PROJECT_ID,
    projectRevision: PROJECT_REVISION,
    bytes,
  });
}

function docxResult(bytes: ArrayBuffer): ExportDocxResult {
  return Object.freeze({
    type: 'ExportDocxResult',
    requestId: REQUEST_ID,
    format: 'docx',
    projectId: PROJECT_ID,
    projectRevision: PROJECT_REVISION,
    bytes,
  });
}

function spyOnRequest() {
  return vi.spyOn(ExportWorkerClient.prototype, 'request');
}

function spyOnTerminate() {
  return vi.spyOn(ExportWorkerClient.prototype, 'terminate');
}

describe('exportGanttPptx worker ownership (BF-fef976c1)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('terminates internally created ExportWorkerClient after successful export', async () => {
    const bytes = new ArrayBuffer(16);
    const requestSpy = spyOnRequest().mockResolvedValue(ganttPptxResult(bytes));
    const terminateSpy = spyOnTerminate();

    const result = await exportGanttPptx(buildInput());

    expect(requestSpy).toHaveBeenCalledTimes(1);
    if (!result.ok) throw new Error(`expected success, received: ${result.error}`);
    expect(result.value.bytes).toBe(bytes);
    expect(result.value.filename).toBe(buildGanttPptxFilename(PROJECT_NAME));
    expect(result.value.mimeType).toBe(PPTX_MIME);
    expect(terminateSpy).toHaveBeenCalledTimes(1);
  });

  it('terminates internally created ExportWorkerClient on unexpected worker response', async () => {
    const requestSpy = spyOnRequest().mockResolvedValue(docxResult(new ArrayBuffer(4)));
    const terminateSpy = spyOnTerminate();

    const result = await exportGanttPptx(buildInput());

    expect(requestSpy).toHaveBeenCalledTimes(1);
    if (result.ok) throw new Error('expected a failure result for an unexpected worker response');
    expect(result.error).toBe('Unexpected worker response type.');
    expect(terminateSpy).toHaveBeenCalledTimes(1);
  });

  it('terminates internally created ExportWorkerClient when worker request rejects', async () => {
    const requestSpy = spyOnRequest().mockRejectedValue(new Error('worker exploded'));
    const terminateSpy = spyOnTerminate();

    const result = await exportGanttPptx(buildInput());

    expect(requestSpy).toHaveBeenCalledTimes(1);
    if (result.ok) throw new Error('expected a failure result when the worker request rejects');
    expect(result.error).toBe('worker exploded');
    expect(terminateSpy).toHaveBeenCalledTimes(1);
  });

  it('does not terminate caller-supplied client on success or failure', async () => {
    const client = new ExportWorkerClient();
    const prototypeTerminateSpy = spyOnTerminate();
    const clientTerminateSpy = vi.spyOn(client, 'terminate');
    const clientRequestSpy = vi.spyOn(client, 'request');
    const prototypeRequestSpy = spyOnRequest();

    clientRequestSpy.mockResolvedValue(ganttPptxResult(new ArrayBuffer(8)));
    const success = await exportGanttPptx(buildInput({ client }));
    if (!success.ok) throw new Error(`expected success, received: ${success.error}`);

    clientRequestSpy.mockRejectedValue(new Error('worker exploded'));
    const failure = await exportGanttPptx(buildInput({ client }));
    if (failure.ok) throw new Error('expected a failure result when the client request rejects');
    expect(failure.error).toBe('worker exploded');

    // The export must have gone through the caller-supplied instance, not a
    // freshly constructed one.
    expect(clientRequestSpy).toHaveBeenCalledTimes(2);
    expect(prototypeRequestSpy).not.toHaveBeenCalled();
    expect(clientTerminateSpy).not.toHaveBeenCalled();
    expect(prototypeTerminateSpy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Multi-slide pagination through the synchronous fallback (FP-516b6882)
// ---------------------------------------------------------------------------

const EMU_PER_INCH = 914_400;

function toEmu(inches: number): number {
  return Math.round(inches * EMU_PER_INCH);
}

/** Flat scope with exactly `rowCount` visible authored rows, in document order. */
function buildFlatScope(rowCount: number): GanttVisibleScopeResult {
  const features: Node[] = [];
  for (let index = 0; index < rowCount; index += 1) {
    const suffix = (index + 1).toString(16).padStart(12, '0');
    features.push(
      createNode({
        id: `019ffe00-0000-7000-8000-${suffix}`,
        projectId: PROJECT_ID,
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
    projectId: PROJECT_ID,
    projectRevision: PROJECT_REVISION,
    nodes: features,
  });
  return resolveGanttVisibleScope({
    projection,
    window: {
      dateWindowStart: '2026-01-01',
      dateWindowEnd: '2026-01-31',
      granularity: 'month',
    },
    collapsedNodeIds: [],
  });
}

describe('exportGanttPptx multi-slide pagination (FP-516b6882)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders a multi-slide PPTX through the synchronous fallback and forwards geometry', async () => {
    // No worker spy: this exercises the real client fallback path end to end.
    const scope = buildFlatScope(25);
    const nodes: Node[] = [];
    const geometry = { slideHeightIn: 5, rowHeightIn: 0.2 };
    // 5in slide with 0.2in rows: (5 - 0.5 - 0.4 - 0.18) / 0.2 = 19 rows per slide.
    const perSlide = computeMaxRowsPerSlide(geometry);
    expect(perSlide).toBe(19);
    expect(25).toBeGreaterThan(perSlide);

    const result = await exportGanttPptx(buildInput({ scope, nodes, geometry }));

    if (!result.ok) throw new Error(`expected success, received: ${result.error}`);
    expect(result.value.mimeType).toBe(PPTX_MIME);
    expect(result.value.filename).toBe(buildGanttPptxFilename(PROJECT_NAME));

    const bytes = result.value.bytes;
    expect(bytes.byteLength).toBeGreaterThan(0);
    const validation = await validatePptx(bytes);
    expect(validation.valid).toBe(true);

    const zip = await JSZip.loadAsync(bytes);
    const slideParts = Object.keys(zip.files)
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
      .sort();
    expect(slideParts).toEqual(['ppt/slides/slide1.xml', 'ppt/slides/slide2.xml']);

    // Custom geometry reached the renderer (5in tall slide).
    const presentationXml = await zip.file('ppt/presentation.xml')!.async('string');
    expect(presentationXml).toContain(`cy="${toEmu(5)}"`);

    const readSlide = async (n: number): Promise<string> => {
      const xml = await zip.file(`ppt/slides/slide${n}.xml`)!.async('string');
      return xml;
    };
    const extractTexts = (xml: string): ReadonlyArray<string> => {
      const texts: string[] = [];
      const re = /<a:t>([^<]*)<\/a:t>/g;
      let match: RegExpExecArray | null;
      while ((match = re.exec(xml)) !== null) texts.push(match[1]);
      return texts;
    };

    for (const page of [1, 2]) {
      const texts = extractTexts(await readSlide(page));
      // Repeated header chrome + scale window on both slides.
      expect(texts).toContain('Hierarchy');
      expect(texts.some((t) => t.includes('1 Jan 2026 – 31 Jan 2026 (Month)'))).toBe(true);
      // Page-numbered footer.
      expect(texts.some((t) => t.includes(`${PROJECT_NAME} — Generated 24 Aug 2026 — Page ${page} of 2`))).toBe(
        true,
      );
      // Its own rows only.
      const firstOwn = (page - 1) * perSlide;
      const lastOwn = Math.min(25, page * perSlide) - 1;
      for (const title of [`Row ${firstOwn}`, `Row ${lastOwn}`]) expect(texts).toContain(title);
    }

    const page1Texts = extractTexts(await readSlide(1));
    expect(page1Texts).not.toContain(`Row ${perSlide}`);
    const page2Texts = extractTexts(await readSlide(2));
    expect(page2Texts).not.toContain(`Row ${perSlide - 1}`);
  });
});
