/**
 * Export-to-DOCX use cases — worker ownership regression tests.
 *
 * `ExportWorkerClient` eagerly spawns a dedicated Web Worker in its constructor,
 * so a client created internally by `exportDocumentDocx` / `exportFeatureOnePagerDocx`
 * must be terminated once the export it served is finished. A caller-supplied
 * `input.client` stays owned (and terminated) by the caller.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import JSZip from 'jszip';
import type { ForecastSummaryScope, OutlineVisibleScope } from '../../contracts/view-scope';
import { createForecastPlan } from '../../domain/forecast/forecast-plan.entity';
import type { ForecastInputs, ForecastResult } from '../../domain/forecast/forecast-result';
import type { PersistedForecastScenario } from '../../domain/forecast/scenario';
import type { ScenarioEvaluation } from '../../domain/forecast/scenario-evaluate';
import {
  bindSettledScenarioEvaluation,
  resolveForecastSummaryScope,
  type SettledScenarioEvaluation,
} from './project-document';
import type { ExportDocxResult, ExportGanttPptxResult } from '../../contracts/export-protocol';
import { createNode, type Node } from '../../domain/tree/node.entity';
import type { UnlockEdge } from '../../domain/edge/unlock-edge.entity';
import { ExportWorkerClient } from '../../adapters/export-worker/export-worker.client';
import { DOCX_MIME } from '../../adapters/export-worker/document-docx.renderer';
import { validateDocx } from '../../../tests/support/oracles/office-package.oracle';
import { createPhase, type Phase } from '../../domain/phase/phase.entity';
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

describe('Feature 1-Pager DOCX content (BF-29d1d7ab)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const UPSTREAM_ID = '019ffe00-0000-7000-8000-000000000030';
  const DOWNSTREAM_ID = '019ffe00-0000-7000-8000-000000000031';
  const PHASE_ID = '019ffe00-0000-7000-8000-000000000032';
  const ONE_PAGER_QUESTION_ID = '019ffe00-0000-7000-8000-000000000033';
  const INBOUND_EDGE_ID = '019ffe00-0000-7000-8000-000000000034';
  const OUTBOUND_EDGE_ID = '019ffe00-0000-7000-8000-000000000035';

  const onePagerTheme = createNode({
    id: THEME_ID,
    projectId: PROJECT_ID,
    position: 0n,
    title: 'Core Engine',
    nodeType: 'Theme',
  });

  const onePagerFeature = createNode({
    id: FEATURE_ID,
    projectId: PROJECT_ID,
    parentId: THEME_ID,
    position: 0n,
    title: 'SQLite-OPFS Persistence',
    nodeType: 'Feature',
    startDate: '2026-01-01',
    endDate: '2026-06-30',
    durationDays: 180,
    effortPoints: 5,
    deliveryStatus: 'in_progress',
    phaseId: PHASE_ID,
  });

  const upstream = createNode({
    id: UPSTREAM_ID,
    projectId: PROJECT_ID,
    parentId: THEME_ID,
    position: 1n,
    title: 'Storage Spike',
    nodeType: 'Feature',
  });

  const downstream = createNode({
    id: DOWNSTREAM_ID,
    projectId: PROJECT_ID,
    parentId: THEME_ID,
    position: 2n,
    title: 'Sync Engine',
    nodeType: 'Feature',
  });

  const onePagerNodes: readonly Node[] = [
    onePagerTheme,
    onePagerFeature,
    upstream,
    downstream,
  ];

  const onePagerPhases: readonly Phase[] = [
    createPhase({ id: PHASE_ID, projectId: PROJECT_ID, name: 'Phase One', position: 0n }),
  ];

  const onePagerEdges: readonly UnlockEdge[] = [
    Object.freeze({ id: INBOUND_EDGE_ID, projectId: PROJECT_ID, sourceNodeId: UPSTREAM_ID, targetNodeId: FEATURE_ID }),
    Object.freeze({ id: OUTBOUND_EDGE_ID, projectId: PROJECT_ID, sourceNodeId: FEATURE_ID, targetNodeId: DOWNSTREAM_ID }),
  ];

  const onePagerInput = (): ExportFeatureOnePagerUseCaseInput =>
    buildOnePagerInput({
      nodes: onePagerNodes,
      phases: onePagerPhases,
      unlockEdges: onePagerEdges,
      openQuestionsByNode: new Map([
        [
          FEATURE_ID,
          [
            Object.freeze({
              id: ONE_PAGER_QUESTION_ID,
              projectId: PROJECT_ID,
              nodeId: FEATURE_ID,
              questionText: 'Should we ship v1 without sync?',
              status: 'OPEN' as const,
              decisionText: null,
              position: 0n,
              resolvedAtISO: null,
              createdAtISO: '2026-08-24T00:00:00Z',
            }),
          ],
        ],
      ]),
    });

  it('renders metadata table fields and dependency lines into the DOCX package', async () => {
    const result = await exportFeatureOnePagerDocx(onePagerInput());
    if (!result.ok) throw new Error(`expected success, received: ${result.error}`);

    const validation = await validateDocx(result.value.bytes);
    expect(validation.valid).toBe(true);
    expect(validation.isZip).toBe(true);

    const text = validation.extractedText.join('\n');
    expect(text).toContain('Theme');
    expect(text).toContain('Core Engine');
    expect(text).toContain('Phase');
    expect(text).toContain('Phase One');
    expect(text).toContain('Span');
    expect(text).toContain('2026-01-01 → 2026-06-30');
    expect(text).toContain('Effort');
    expect(text).toContain('5 pt');
    expect(text).toContain('Status');
    expect(text).toContain('In progress');
    expect(text).toContain('Dependencies:');
    expect(text).toContain('Unlocked by: Storage Spike');
    expect(text).toContain('Unlocks: Sync Engine');

    // The metadata table must be separated from the Open Questions callout
    // table by a paragraph, otherwise Word merges the two adjacent tables.
    const zip = await JSZip.loadAsync(result.value.bytes);
    const xml = await zip.file('word/document.xml')!.async('string');
    expect(xml).toContain('<w:tbl>');
    expect(xml).not.toContain('</w:tbl><w:tbl');
    expect(xml).toMatch(/<\/w:tbl><w:p[ >]/);
  });

  it('sends metadataRows and dependencyLines on the ExportDocx request', async () => {
    const requestSpy = spyOnRequest().mockResolvedValue(docxResult(new ArrayBuffer(4)));
    spyOnTerminate();

    const result = await exportFeatureOnePagerDocx(onePagerInput());
    if (!result.ok) throw new Error(`expected success, received: ${result.error}`);

    const request = requestSpy.mock.calls[0]?.[0];
    if (!request || request.type !== 'ExportDocx') throw new Error('expected an ExportDocx request');
    expect(request.metadataRows).toEqual([
      { label: 'Theme', value: 'Core Engine' },
      { label: 'Phase', value: 'Phase One' },
      { label: 'Span', value: '2026-01-01 → 2026-06-30' },
      { label: 'Effort', value: '5 pt' },
      { label: 'Status', value: 'In progress' },
    ]);
    expect(request.metadataRows).toHaveLength(5);
    expect(Object.isFrozen(request.metadataRows)).toBe(true);
    expect(request.dependencyLines).toEqual([
      'Unlocked by: Storage Spike',
      'Unlocks: Sync Engine',
    ]);
  });

  it('leaves metadataRows and dependencyLines undefined for full project DOCX exports', async () => {
    const requestSpy = spyOnRequest().mockResolvedValue(docxResult(new ArrayBuffer(4)));
    spyOnTerminate();

    const result = await exportDocumentDocx(buildDocumentInput());
    if (!result.ok) throw new Error(`expected success, received: ${result.error}`);

    const request = requestSpy.mock.calls[0]?.[0];
    if (!request || request.type !== 'ExportDocx') throw new Error('expected an ExportDocx request');
    expect(request.metadataRows).toBeUndefined();
    expect(request.dependencyLines).toBeUndefined();
  });
});


/* ── Forecast summary DOCX export (FP-68a77f18) ───────────────────────────── */

describe('ForecastSummary DOCX export', () => {
  const FP = '019ffe40-0000-7000-8000-000000000001';
  const THEME_F = '019ffe40-0000-7000-8000-000000000010';
  const F1 = '019ffe40-0000-7000-8000-000000000011';
  const F2 = '019ffe40-0000-7000-8000-000000000012';
  const MISSING = '019ffe40-0000-7000-8000-000000000013';

  const forecastNodes: readonly Node[] = [
    createNode({ id: THEME_F, projectId: FP, position: 0n, title: 'Payments Theme', nodeType: 'Theme' }),
    createNode({ id: F1, projectId: FP, parentId: THEME_F, position: 0n, title: 'Checkout', nodeType: 'Feature', effortPoints: 10 }),
    createNode({ id: F2, projectId: FP, parentId: THEME_F, position: 1n, title: 'Refunds', nodeType: 'Feature', effortPoints: 10 }),
  ];

  const forecastPlan = createForecastPlan({
    projectId: FP,
    selectedFeatureIds: [F1, F2, MISSING],
    blockedFeatureIds: [F1],
    planningLevel: 'Feature',
    configuration: {
      pointsPerSprint: 10,
      sprintLengthDays: 14,
      cadence: 'fixed-contiguous',
      startSprintOrdinal: 10,
      startDate: '2026-09-07',
    },
    policyVersion: 'shared-capacity-v1',
    parallelGroups: [],
  });

  const conditionalResult: ForecastResult = {
    state: 'conditional',
    projectId: FP,
    projectRevision: PROJECT_REVISION,
    policyVersion: 'shared-capacity-v1',
    materialFingerprint: 'fp',
    coverage: { selectedCount: 3, estimatedCount: 2, ratio: { numerator: 2, denominator: 3 } },
    totalKnownPoints: 20,
    arithmetic: {
      totalPoints: 20,
      pointsPerSprint: 10,
      requiredSprints: { numerator: 2, denominator: 1 },
      occupiedSprints: 2,
      completionSprint: 11,
      completionDate: '2026-09-20',
      sprintLengthDays: 14,
      startSprintOrdinal: 10,
      startDate: '2026-09-07',
    },
    assumptions: {
      policyVersion: 'shared-capacity-v1',
      cadence: 'fixed-contiguous',
      groupingPremise: 'sequential-only',
      rounding: 'ceil-once',
    },
    issues: [{ code: 'CONDITIONAL_BLOCKER', field: 'blockedFeatureIds', message: 'Blocked items present' }],
    allocation: {
      timelines: [
        {
          featureId: F1,
          estimate: 10,
          isMilestone: false,
          startOffset: { numerator: 0, denominator: 1 },
          finishOffset: { numerator: 1, denominator: 1 },
          startSprintOrdinal: 10,
          completionSprintOrdinal: 10,
          startDate: '2026-09-07',
          completionDate: '2026-09-20',
          parallelGroupIndex: null,
        },
        {
          featureId: F2,
          estimate: 10,
          isMilestone: false,
          startOffset: { numerator: 1, denominator: 1 },
          finishOffset: { numerator: 2, denominator: 1 },
          startSprintOrdinal: 11,
          completionSprintOrdinal: 11,
          startDate: '2026-09-21',
          completionDate: '2026-10-04',
          parallelGroupIndex: null,
        },
      ],
      events: [],
    },
  };

  const withheldResult: ForecastResult = {
    ...conditionalResult,
    state: 'incomplete',
    arithmetic: null,
    coverage: { selectedCount: 3, estimatedCount: 0, ratio: { numerator: 0, denominator: 1 } },
    totalKnownPoints: 0,
    issues: [{ code: 'MISSING_ESTIMATE', field: 'estimates', message: 'One or more items have no estimate.' }],
    allocation: null,
  };

  function forecastScope(result: ForecastResult): ForecastSummaryScope {
    return resolveForecastSummaryScope({
      projectId: FP,
      projectRevision: PROJECT_REVISION,
      nodes: forecastNodes,
      plan: forecastPlan,
      result,
    });
  }

  function input(result: ForecastResult): ExportDocumentDocxUseCaseInput {
    return {
      scope: forecastScope(result),
      phases: [],
      nodes: forecastNodes,
      projectName: 'Forecast Project',
      projectId: FP,
      projectRevision: PROJECT_REVISION,
      generatedAt: '2026-08-24T00:00:00Z',
      locale: 'en-US',
    };
  }

  function xmlFromBytes(bytes: ArrayBuffer): Promise<string> {
    return JSZip.loadAsync(bytes).then((zip) => zip.file('word/document.xml')!.async('string'));
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('names Forecast exports <slug>-forecast.docx and leaves other kinds as <slug>-project.docx', () => {
    expect(buildDocumentDocxFilename('Forecast Project', 'ForecastSummary')).toBe('forecast-project-forecast.docx');
    expect(buildDocumentDocxFilename('Forecast Project')).toBe('forecast-project-project.docx');
    expect(buildDocumentDocxFilename('Forecast Project', 'OutlineVisible')).toBe('forecast-project-project.docx');
    expect(buildDocumentDocxFilename('Forecast Project', 'GanttVisible')).toBe('forecast-project-project.docx');
  });

  it('produces a valid DOCX for a conditional Forecast scope with callouts, milestones and ranked rows', async () => {
    const result = await exportDocumentDocx(input(conditionalResult));
    if (!result.ok) throw new Error(`expected success, received: ${result.error}`);
    expect(result.value.filename).toBe('forecast-project-forecast.docx');

    const validation = await validateDocx(result.value.bytes);
    expect(validation.valid).toBe(true);
    expect(validation.isZip).toBe(true);

    const text = validation.extractedText.join('\n');
    expect(text).toContain('Forecast Summary');
    // The oracle extracts raw <w:t> text, so `&` stays XML-escaped.
    expect(text).toContain('Forecast Completion &amp; Assumptions');
    expect(text).toContain('Conditional (blocked items)');
    expect(text).toContain('Sprint 11 (2026-09-20)');
    expect(text).toContain('shared-capacity-v1 · fixed-contiguous · sequential-only · ceil-once');
    expect(text).toContain('Policy &amp; cadence');
    expect(text).toContain('Conditional Forecast — Active Blockers');
    expect(text).toContain('Checkout — blocked (no delay assumed)');
    expect(text).toContain('Delivery Milestones');
    expect(text).toContain('Sprint 10');
    expect(text).toContain('Ranked Schedule');
    expect(text).toContain('Blocked (conditional)');
    expect(text).toContain('(removed Feature)');
    // A summary document never reports a meaningless outline section count.
    expect(text).not.toContain('0 Sections');

    // Callouts and tables must each be separated by a paragraph, otherwise Word
    // merges adjacent <w:tbl> elements.
    const xml = await xmlFromBytes(result.value.bytes);
    expect(xml).toContain('<w:tbl>');
    expect(xml).not.toContain('</w:tbl><w:tbl');
    expect(xml).toMatch(/<\/w:tbl><w:p[ >]/);
  });

  it('produces a valid DOCX for an incomplete/withheld Forecast scope', async () => {
    const result = await exportDocumentDocx(input(withheldResult));
    if (!result.ok) throw new Error(`expected success, received: ${result.error}`);

    const validation = await validateDocx(result.value.bytes);
    expect(validation.valid).toBe(true);

    const text = validation.extractedText.join('\n');
    expect(text).toContain('Incomplete');
    expect(text).toContain('Withheld');
    expect(text).toContain('Scope Notes &amp; Exclusions');
    // The note uses the singular planning-level noun, per the projection contract.
    expect(text).toContain('3 unestimated feature excluded from ready timelines.');
    expect(text).toContain('One or more items have no estimate.');
    expect(text).toContain('No shipping milestones available');

    const xml = await xmlFromBytes(result.value.bytes);
    expect(xml).not.toContain('</w:tbl><w:tbl');
    // The `&` in the callout title is XML-escaped inside the document part.
    expect(xml).toContain('Scope Notes &amp; Exclusions');
  });

  it('renders byte-identical word/document.xml across repeated runs with the same generatedAt', async () => {
    const first = await exportDocumentDocx(input(conditionalResult));
    const second = await exportDocumentDocx(input(conditionalResult));
    if (!first.ok || !second.ok) throw new Error('expected both Forecast exports to succeed');

    const xml1 = await xmlFromBytes(first.value.bytes);
    const xml2 = await xmlFromBytes(second.value.bytes);
    expect(xml1).toBe(xml2);
  });

  /* ── Saved Scenarios table in the Forecast Summary DOCX (FP-f3f484c5) ──── */

  function savedScenario(id: string, label: string, patch: Record<string, unknown>) {
    return {
      scenarioId: id,
      projectId: FP,
      label,
      baselineRevision: PROJECT_REVISION,
      baselineFingerprint: 'baseline-fp',
      policyVersion: 'shared-capacity-v1',
      createdAtISO: '2026-09-01T00:00:00Z',
      baseline: {
        planningLevel: 'Feature',
        orderedScope: [F1, F2],
        configuration: {
          pointsPerSprint: 10,
          sprintLengthDays: 14,
          cadence: 'fixed-contiguous',
          startSprintOrdinal: 10,
          startDate: '2026-09-07',
        },
        parallelGroups: [],
        blockedFeatureIds: [],
        factMap: {
          [F1]: { effortPoints: 10, nodeType: 'Feature', projectId: FP, ancestorIds: [THEME_F] },
          [F2]: { effortPoints: 10, nodeType: 'Feature', projectId: FP, ancestorIds: [THEME_F] },
        },
      },
      patch,
    } as unknown as PersistedForecastScenario;
  }

  function savedInputs(): ForecastInputs {
    return {
      projectId: FP,
      projectRevision: PROJECT_REVISION,
      policyVersion: 'shared-capacity-v1',
      selectedFeatureIds: [F1, F2],
      estimates: { [F1]: 10, [F2]: 10 },
      pointsPerSprint: 10,
      sprintLengthDays: 14,
      startSprintOrdinal: 10,
      startDate: '2026-09-07',
      parallelGroups: [],
      blockedFeatureIds: [],
    };
  }

  const MANY_CAUSES = Array.from({ length: 30 }, (_, i) => ({
    kind: 'EstimateIncreased' as const,
    field: 'estimate' as const,
    featureId: `019ffe40-0000-7000-8000-0000000001${String(i).padStart(2, '0')}`,
    before: 10,
    after: 20,
  }));

  function savedScope(): ForecastSummaryScope {
    const longScenario = savedScenario('019ffe40-0000-7000-8000-000000009001', 'Long\u0001 comparison', {
      pointsPerSprint: 20,
    });
    const sameCompletionScenario = savedScenario(
      '019ffe40-0000-7000-8000-000000009002',
      'Order change',
      { orderedScope: [F2, F1] },
    );

    const longEvaluation = {
      ok: true,
      baselineInputs: savedInputs(),
      variantInputs: savedInputs(),
      baselineResult: conditionalResult,
      variantResult: conditionalResult,
      comparison: {
        causes: MANY_CAUSES,
        changedDimensions: { date: false, sequence: false, coverage: true, validity: false },
        sameCompletion: false,
      },
      groupCleanups: [],
      assignmentCleanups: [],
    } as unknown as ScenarioEvaluation;

    const sameCompletionEvaluation = {
      ...longEvaluation,
      comparison: {
        causes: [
          {
            kind: 'OrderChanged' as const,
            field: 'order' as const,
            before: [F1, F2],
            after: [F2, F1],
          },
        ],
        changedDimensions: { date: false, sequence: true, coverage: false, validity: false },
        sameCompletion: true,
      },
    } as unknown as ScenarioEvaluation;

    const evaluations = new Map<string, SettledScenarioEvaluation>([
      [
        longScenario.scenarioId,
        bindSettledScenarioEvaluation(longScenario, longEvaluation),
      ],
      [
        sameCompletionScenario.scenarioId,
        bindSettledScenarioEvaluation(sameCompletionScenario, sameCompletionEvaluation),
      ],
    ]);

    return resolveForecastSummaryScope({
      projectId: FP,
      projectRevision: PROJECT_REVISION,
      nodes: forecastNodes,
      plan: forecastPlan,
      result: conditionalResult,
      scenarios: [longScenario, sameCompletionScenario],
      scenarioEvaluations: evaluations,
    });
  }

  it('renders a Saved Scenarios table with continuation rows for a long comparison', async () => {
    const scope = savedScope();
    expect(scope.savedScenarios).toHaveLength(2);
    expect(scope.savedScenarios![0].comparisonSummary.length).toBeGreaterThan(360);

    const result = await exportDocumentDocx({ ...input(conditionalResult), scope });
    if (!result.ok) throw new Error(`expected success, received: ${result.error}`);

    const validation = await validateDocx(result.value.bytes);
    expect(validation.valid).toBe(true);

    const text = validation.extractedText.join('\n');
    expect(text).toContain('Saved Scenarios');
    expect(text).toContain('Scenario');
    expect(text).toContain('Baseline Completion');
    expect(text).toContain('Variant Completion');
    expect(text).toContain('Sprint 11 (2026-09-20)');
    expect(text).toContain('Same completion · feature timing changed');
    expect(text).toContain('Long comparison (cont.)');
    // The control character in the label never reaches word/document.xml.
    expect(text).toContain('Long comparison');
    expect(text).not.toContain('\u0001');
    // Every settled cause survives the split into continuation rows.
    for (const cause of MANY_CAUSES) {
      expect(text).toContain(`Estimate (…${cause.featureId.slice(-6)}): 10 → 20 pts`);
    }

    const xml = await xmlFromBytes(result.value.bytes);
    expect(xml).not.toContain('</w:tbl><w:tbl');
    expect(xml).not.toContain('\u0001');
  });

  it('omits the Saved Scenarios table when no scenarios are settled', async () => {
    const result = await exportDocumentDocx(input(conditionalResult));
    if (!result.ok) throw new Error(`expected success, received: ${result.error}`);
    const text = (await validateDocx(result.value.bytes)).extractedText.join('\n');
    expect(text).not.toContain('Saved Scenarios');
  });
});
