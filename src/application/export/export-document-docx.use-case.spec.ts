/**
 * Export-to-DOCX use cases — worker ownership regression tests.
 *
 * `ExportWorkerClient` eagerly spawns a dedicated Web Worker in its constructor,
 * so a client created internally by `exportDocumentDocx` / `exportFeatureOnePagerDocx`
 * must be terminated once the export it served is finished. A caller-supplied
 * `input.client` stays owned (and terminated) by the caller.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import type { OutlineVisibleScope } from '../../contracts/view-scope';
import type { ExportDocxResult, ExportGanttPptxResult } from '../../contracts/export-protocol';
import { createNode, type Node } from '../../domain/tree/node.entity';
import type { UnlockEdge } from '../../domain/edge/unlock-edge.entity';
import { ExportWorkerClient } from '../../adapters/export-worker/export-worker.client';
import { DOCX_MIME } from '../../adapters/export-worker/document-docx.renderer';
import { buildFeatureOnePagerFilename } from './export-filename';
import {
  buildDocumentDocxFilename,
  exportDocumentDocx,
  exportFeatureOnePagerDocx,
  type ExportDocumentDocxUseCaseInput,
  type ExportFeatureOnePagerUseCaseInput,
} from './export-document-docx.use-case';

const PROJECT_ID = '019ffe00-0000-7000-8000-000000000001';
const THEME_ID = '019ffe00-0000-7000-8000-000000000010';
const FEATURE_ID = '019ffe00-0000-7000-8000-000000000011';
const MISSING_FEATURE_ID = '019ffe00-0000-7000-8000-000000000012';
const REQUEST_ID = '019ffe00-0000-7000-8000-000000000002';
const PROJECT_NAME = 'Sample Project';
const PROJECT_REVISION = 3;

const theme = createNode({
  id: THEME_ID,
  projectId: PROJECT_ID,
  position: 0n,
  title: 'Theme One',
  nodeType: 'Theme',
});

const feature = createNode({
  id: FEATURE_ID,
  projectId: PROJECT_ID,
  parentId: THEME_ID,
  position: 0n,
  title: 'Feature One',
  nodeType: 'Feature',
});

const nodes: readonly Node[] = [theme, feature];

function buildScope(): OutlineVisibleScope {
  return Object.freeze({
    kind: 'OutlineVisible',
    projectId: PROJECT_ID,
    projectRevision: PROJECT_REVISION,
    zoomRootId: null,
    orderedNodeIds: Object.freeze([THEME_ID, FEATURE_ID]),
    excluded: Object.freeze([]),
  });
}

function buildDocumentInput(
  overrides: Partial<ExportDocumentDocxUseCaseInput> = {},
): ExportDocumentDocxUseCaseInput {
  return {
    scope: buildScope(),
    phases: [],
    nodes,
    projectName: PROJECT_NAME,
    projectId: PROJECT_ID,
    projectRevision: PROJECT_REVISION,
    generatedAt: '2026-08-24T00:00:00Z',
    locale: 'en-US',
    ...overrides,
  };
}

function buildOnePagerInput(
  overrides: Partial<ExportFeatureOnePagerUseCaseInput> = {},
): ExportFeatureOnePagerUseCaseInput {
  const unlockEdges: readonly UnlockEdge[] = [];
  return {
    featureNodeId: FEATURE_ID,
    phases: [],
    nodes,
    unlockEdges,
    projectName: PROJECT_NAME,
    projectId: PROJECT_ID,
    projectRevision: PROJECT_REVISION,
    generatedAt: '2026-08-24T00:00:00Z',
    locale: 'en-US',
    ...overrides,
  };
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

function spyOnRequest() {
  return vi.spyOn(ExportWorkerClient.prototype, 'request');
}

function spyOnTerminate() {
  return vi.spyOn(ExportWorkerClient.prototype, 'terminate');
}

/**
 * Stub the browser globals that let `ExportWorkerClient#ensureWorker()` spawn a
 * real worker, and count how many `Worker` instances would have been created.
 * This distinguishes "no client constructed" from "client constructed but never
 * asked to render", which request/terminate spies alone cannot tell apart.
 */
function stubCountingWorker(): () => number {
  let constructed = 0;
  class CountingWorker {
    onmessage: ((e: MessageEvent) => void) | null = null;
    onerror: ((e: ErrorEvent) => void) | null = null;
    onmessageerror: (() => void) | null = null;
    constructor() {
      constructed += 1;
    }
    postMessage(): void {
      // no-op test double
    }
    terminate(): void {
      // no-op test double
    }
  }
  vi.stubGlobal('Worker', CountingWorker);
  vi.stubGlobal('window', {});
  return () => constructed;
}

describe('exportDocumentDocx worker ownership (BF-fef976c1)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('terminates internally created ExportWorkerClient after successful export', async () => {
    const bytes = new ArrayBuffer(16);
    const requestSpy = spyOnRequest().mockResolvedValue(docxResult(bytes));
    const terminateSpy = spyOnTerminate();

    const result = await exportDocumentDocx(buildDocumentInput());

    expect(requestSpy).toHaveBeenCalledTimes(1);
    if (!result.ok) throw new Error(`expected success, received: ${result.error}`);
    expect(result.value.bytes).toBe(bytes);
    expect(result.value.filename).toBe(buildDocumentDocxFilename(PROJECT_NAME));
    expect(result.value.mimeType).toBe(DOCX_MIME);
    expect(terminateSpy).toHaveBeenCalledTimes(1);
  });

  it('terminates internally created ExportWorkerClient on unexpected worker response', async () => {
    const requestSpy = spyOnRequest().mockResolvedValue(ganttPptxResult(new ArrayBuffer(4)));
    const terminateSpy = spyOnTerminate();

    const result = await exportDocumentDocx(buildDocumentInput());

    expect(requestSpy).toHaveBeenCalledTimes(1);
    if (result.ok) throw new Error('expected a failure result for an unexpected worker response');
    expect(result.error).toBe('Unexpected worker response type.');
    expect(terminateSpy).toHaveBeenCalledTimes(1);
  });

  it('terminates internally created ExportWorkerClient when worker request rejects', async () => {
    const requestSpy = spyOnRequest().mockRejectedValue(new Error('worker exploded'));
    const terminateSpy = spyOnTerminate();

    const result = await exportDocumentDocx(buildDocumentInput());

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

    clientRequestSpy.mockResolvedValue(docxResult(new ArrayBuffer(8)));
    const success = await exportDocumentDocx(buildDocumentInput({ client }));
    if (!success.ok) throw new Error(`expected success, received: ${success.error}`);

    clientRequestSpy.mockRejectedValue(new Error('worker exploded'));
    const failure = await exportDocumentDocx(buildDocumentInput({ client }));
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

describe('exportFeatureOnePagerDocx worker ownership (BF-fef976c1)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('terminates internally created ExportWorkerClient after successful export', async () => {
    const bytes = new ArrayBuffer(16);
    const requestSpy = spyOnRequest().mockResolvedValue(docxResult(bytes));
    const terminateSpy = spyOnTerminate();

    const result = await exportFeatureOnePagerDocx(buildOnePagerInput());

    expect(requestSpy).toHaveBeenCalledTimes(1);
    if (!result.ok) throw new Error(`expected success, received: ${result.error}`);
    expect(result.value.bytes).toBe(bytes);
    expect(result.value.filename).toBe(buildFeatureOnePagerFilename(feature.title));
    expect(result.value.mimeType).toBe(DOCX_MIME);
    expect(terminateSpy).toHaveBeenCalledTimes(1);
  });

  it('terminates internally created ExportWorkerClient on unexpected worker response', async () => {
    const requestSpy = spyOnRequest().mockResolvedValue(ganttPptxResult(new ArrayBuffer(4)));
    const terminateSpy = spyOnTerminate();

    const result = await exportFeatureOnePagerDocx(buildOnePagerInput());

    expect(requestSpy).toHaveBeenCalledTimes(1);
    if (result.ok) throw new Error('expected a failure result for an unexpected worker response');
    expect(result.error).toBe('Unexpected worker response type.');
    expect(terminateSpy).toHaveBeenCalledTimes(1);
  });

  it('terminates internally created ExportWorkerClient when worker request rejects', async () => {
    const requestSpy = spyOnRequest().mockRejectedValue(new Error('worker exploded'));
    const terminateSpy = spyOnTerminate();

    const result = await exportFeatureOnePagerDocx(buildOnePagerInput());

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

    clientRequestSpy.mockResolvedValue(docxResult(new ArrayBuffer(8)));
    const success = await exportFeatureOnePagerDocx(buildOnePagerInput({ client }));
    if (!success.ok) throw new Error(`expected success, received: ${success.error}`);

    clientRequestSpy.mockRejectedValue(new Error('worker exploded'));
    const failure = await exportFeatureOnePagerDocx(buildOnePagerInput({ client }));
    if (failure.ok) throw new Error('expected a failure result when the client request rejects');
    expect(failure.error).toBe('worker exploded');

    // The export must have gone through the caller-supplied instance, not a
    // freshly constructed one.
    expect(clientRequestSpy).toHaveBeenCalledTimes(2);
    expect(prototypeRequestSpy).not.toHaveBeenCalled();
    expect(clientTerminateSpy).not.toHaveBeenCalled();
    expect(prototypeTerminateSpy).not.toHaveBeenCalled();
  });

  it('does not spawn or terminate a client when feature node is missing', async () => {
    const workersSpawned = stubCountingWorker();
    const requestSpy = spyOnRequest();
    const terminateSpy = spyOnTerminate();

    const result = await exportFeatureOnePagerDocx(
      buildOnePagerInput({ featureNodeId: MISSING_FEATURE_ID }),
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected a failure result for a missing feature node');
    expect(result.error).toBe(`Feature node ${MISSING_FEATURE_ID} not found.`);
    // The projection guard must short-circuit before any client is constructed,
    // so no worker may be spawned and no render/terminate call may happen.
    expect(workersSpawned()).toBe(0);
    expect(requestSpy).not.toHaveBeenCalled();
    expect(terminateSpy).not.toHaveBeenCalled();
  });
});

describe('Word export options forwarding (FP-99046823)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const QUESTION_ID = '019ffe00-0000-7000-8000-000000000020';
  const question = Object.freeze({
    id: QUESTION_ID,
    projectId: PROJECT_ID,
    nodeId: FEATURE_ID,
    questionText: 'Which board ships first?',
    status: 'OPEN' as const,
    decisionText: null,
    position: 0n,
    resolvedAtISO: null,
    createdAtISO: '2026-08-24T00:00:00Z',
  });
  const briefedNodes: readonly Node[] = [
    theme,
    createNode({ id: FEATURE_ID, projectId: PROJECT_ID, parentId: THEME_ID, position: 0n, title: 'Feature One', nodeType: 'Feature', bodyText: 'Feature brief' }),
  ];

  function sentProjection(requestSpy: ReturnType<typeof spyOnRequest>) {
    const request = requestSpy.mock.calls[0]?.[0];
    if (!request || request.type !== 'ExportDocx') throw new Error('expected an ExportDocx request');
    return request.projection;
  }

  it('exportDocumentDocx forwards openQuestionsByNode into the projection', async () => {
    const requestSpy = spyOnRequest().mockResolvedValue(docxResult(new ArrayBuffer(4)));
    spyOnTerminate();
    await exportDocumentDocx(
      buildDocumentInput({ nodes: briefedNodes, openQuestionsByNode: new Map([[FEATURE_ID, [question]]]) }),
    );
    const feature = sentProjection(requestSpy).sections.find((s) => s.nodeId === FEATURE_ID);
    expect(feature?.openQuestions.map((q) => q.questionId)).toEqual([QUESTION_ID]);
    expect(feature?.bodyText).toBe('Feature brief');
  });

  it('exportDocumentDocx forwards options that drop briefs and open questions', async () => {
    const requestSpy = spyOnRequest().mockResolvedValue(docxResult(new ArrayBuffer(4)));
    spyOnTerminate();
    await exportDocumentDocx(
      buildDocumentInput({
        nodes: briefedNodes,
        openQuestionsByNode: new Map([[FEATURE_ID, [question]]]),
        options: { includeBriefs: false, includeOpenQuestions: false },
      }),
    );
    const feature = sentProjection(requestSpy).sections.find((s) => s.nodeId === FEATURE_ID);
    expect(feature?.openQuestions).toEqual([]);
    expect(feature?.bodyText).toBeNull();
  });

  it('exportFeatureOnePagerDocx forwards options into the one-pager projection', async () => {
    const requestSpy = spyOnRequest().mockResolvedValue(docxResult(new ArrayBuffer(4)));
    spyOnTerminate();
    await exportFeatureOnePagerDocx(
      buildOnePagerInput({
        nodes: briefedNodes,
        openQuestionsByNode: new Map([[FEATURE_ID, [question]]]),
        options: { includeBriefs: false, includeOpenQuestions: false },
      }),
    );
    const [section] = sentProjection(requestSpy).sections;
    expect(section.bodyText).toBeNull();
    expect(section.openQuestions).toEqual([]);
  });
});
