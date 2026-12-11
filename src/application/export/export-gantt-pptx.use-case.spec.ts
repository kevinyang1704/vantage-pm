/**
 * Export Gantt to PowerPoint use case — worker ownership regression tests.
 *
 * `ExportWorkerClient` eagerly spawns a dedicated Web Worker in its constructor
 * and must be terminated once the export it served is finished. A client created
 * internally by the use case is owned by the use case; a caller-supplied client
 * is owned (and therefore terminated) by the caller.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import type { GanttVisibleScopeResult } from '../../contracts/gantt';
import type { ExportDocxResult, ExportGanttPptxResult } from '../../contracts/export-protocol';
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
