/**
 * Summary PowerPoint export use case specs (FP-6752346b, Slice 3a).
 *
 * Mirrors the DOCX use-case suite: worker ownership/termination rules plus
 * end-to-end ForecastSummary PPTX parity and slide-XML determinism.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import JSZip from 'jszip';
import type { ForecastSummaryScope } from '../../contracts/view-scope';
import { createForecastPlan } from '../../domain/forecast/forecast-plan.entity';
import type { ForecastResult } from '../../domain/forecast/forecast-result';
import { resolveForecastSummaryScope } from './project-document';
import { createNode, type Node } from '../../domain/tree/node.entity';
import { ExportWorkerClient } from '../../adapters/export-worker/export-worker.client';
import { PPTX_MIME } from '../../adapters/export-worker/summary-pptx.renderer';
import type {
  ExportSummaryPptxResult,
  ExportWorkerResponse,
} from '../../contracts/export-protocol';
import { validatePptx } from '../../../tests/support/oracles/office-package.oracle';
import {
  buildSummaryPptxFilename,
  exportSummaryPptx,
  type ExportSummaryPptxUseCaseInput,
} from './export-summary-pptx.use-case';

const PROJECT_REVISION = 3;
const GENERATED_AT = '2026-08-24T00:00:00Z';

const FP = '019ffe40-0000-7000-8000-000000000001';
const THEME_F = '019ffe40-0000-7000-8000-000000000010';
const F1 = '019ffe40-0000-7000-8000-000000000011';
const F2 = '019ffe40-0000-7000-8000-000000000012';
const MISSING = '019ffe40-0000-7000-8000-000000000013';

const LONG_F1_TITLE = 'Checkout Flow Rewrite with extended multilingual settlement reconciliation support';
const LONG_F2_TITLE = 'Refunds and chargeback handling for cross-border payment methods';

const forecastNodes: readonly Node[] = [
  createNode({ id: THEME_F, projectId: FP, position: 0n, title: 'Payments Theme', nodeType: 'Theme' }),
  createNode({
    id: F1,
    projectId: FP,
    parentId: THEME_F,
    position: 0n,
    title: LONG_F1_TITLE,
    nodeType: 'Feature',
    effortPoints: 10,
  }),
  createNode({
    id: F2,
    projectId: FP,
    parentId: THEME_F,
    position: 1n,
    title: LONG_F2_TITLE,
    nodeType: 'Feature',
    effortPoints: 10,
  }),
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

function input(result: ForecastResult, overrides: Partial<ExportSummaryPptxUseCaseInput> = {}) {
  return {
    scope: forecastScope(result),
    phases: [],
    nodes: forecastNodes,
    projectName: 'Forecast Project',
    projectId: FP,
    projectRevision: PROJECT_REVISION,
    generatedAt: GENERATED_AT,
    locale: 'en-US',
    ...overrides,
  } satisfies ExportSummaryPptxUseCaseInput;
}

function summaryPptxResult(bytes: ArrayBuffer, requestId = 'req-1'): ExportSummaryPptxResult {
  return {
    type: 'ExportSummaryPptxResult',
    requestId,
    format: 'pptx',
    projectId: FP,
    projectRevision: PROJECT_REVISION,
    bytes,
  };
}

function unexpectedResult(): ExportWorkerResponse {
  return {
    type: 'ExportDocxResult',
    requestId: 'req-1',
    format: 'docx',
    projectId: FP,
    projectRevision: PROJECT_REVISION,
    bytes: new ArrayBuffer(4),
  };
}

async function allSlideXml(bytes: ArrayBuffer): Promise<readonly string[]> {
  const zip = await JSZip.loadAsync(bytes);
  const parts = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort((a, b) => Number(a.replace(/\D/g, '')) - Number(b.replace(/\D/g, '')));
  const xmls: string[] = [];
  for (const part of parts) xmls.push(await zip.file(part)!.async('string'));
  return xmls;
}

describe('buildSummaryPptxFilename', () => {
  it('uses -forecast for ForecastSummary and -summary otherwise', () => {
    expect(buildSummaryPptxFilename('Forecast Project', 'ForecastSummary')).toBe('forecast-project-forecast.pptx');
    expect(buildSummaryPptxFilename('Forecast Project')).toBe('forecast-project-summary.pptx');
    expect(buildSummaryPptxFilename('Forecast Project', 'OutlineVisible')).toBe('forecast-project-summary.pptx');
    expect(buildSummaryPptxFilename('   ')).toBe('project-summary.pptx');
  });
});

describe('exportSummaryPptx worker ownership', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('terminates an internally created client after a successful export', async () => {
    const bytes = new ArrayBuffer(16);
    const requestSpy = vi.spyOn(ExportWorkerClient.prototype, 'request').mockResolvedValue(summaryPptxResult(bytes));
    const terminateSpy = vi.spyOn(ExportWorkerClient.prototype, 'terminate');

    const result = await exportSummaryPptx(input(conditionalResult));

    expect(requestSpy).toHaveBeenCalledTimes(1);
    const request = requestSpy.mock.calls[0]?.[0];
    expect(request?.type).toBe('ExportSummaryPptx');
    if (!result.ok) throw new Error(`expected success, received: ${result.error}`);
    expect(result.value.bytes).toBe(bytes);
    expect(result.value.filename).toBe('forecast-project-forecast.pptx');
    expect(result.value.mimeType).toBe(PPTX_MIME);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.value)).toBe(true);
    expect(terminateSpy).toHaveBeenCalledTimes(1);
  });

  it('terminates an internally created client on an unexpected worker response', async () => {
    const requestSpy = vi.spyOn(ExportWorkerClient.prototype, 'request').mockResolvedValue(unexpectedResult());
    const terminateSpy = vi.spyOn(ExportWorkerClient.prototype, 'terminate');

    const result = await exportSummaryPptx(input(conditionalResult));

    expect(requestSpy).toHaveBeenCalledTimes(1);
    if (result.ok) throw new Error('expected a failure result for an unexpected worker response');
    expect(result.error).toBe('Unexpected worker response type.');
    expect(Object.isFrozen(result)).toBe(true);
    expect(terminateSpy).toHaveBeenCalledTimes(1);
  });

  it('terminates an internally created client when the worker request rejects', async () => {
    const requestSpy = vi
      .spyOn(ExportWorkerClient.prototype, 'request')
      .mockRejectedValue(new Error('worker exploded'));
    const terminateSpy = vi.spyOn(ExportWorkerClient.prototype, 'terminate');

    const result = await exportSummaryPptx(input(conditionalResult));

    expect(requestSpy).toHaveBeenCalledTimes(1);
    if (result.ok) throw new Error('expected a failure result when the worker request rejects');
    expect(result.error).toBe('worker exploded');
    expect(Object.isFrozen(result)).toBe(true);
    expect(terminateSpy).toHaveBeenCalledTimes(1);
  });

  it('never terminates a caller-supplied client', async () => {
    const client = new ExportWorkerClient();
    const prototypeTerminateSpy = vi.spyOn(ExportWorkerClient.prototype, 'terminate');
    const clientTerminateSpy = vi.spyOn(client, 'terminate');
    const clientRequestSpy = vi.spyOn(client, 'request');
    const prototypeRequestSpy = vi.spyOn(ExportWorkerClient.prototype, 'request');

    clientRequestSpy.mockResolvedValue(summaryPptxResult(new ArrayBuffer(8)));
    const success = await exportSummaryPptx(input(conditionalResult, { client }));
    if (!success.ok) throw new Error(`expected success, received: ${success.error}`);
    expect(prototypeRequestSpy).not.toHaveBeenCalled();
    expect(clientRequestSpy).toHaveBeenCalledTimes(1);

    clientRequestSpy.mockRejectedValue(new Error('worker exploded'));
    const failure = await exportSummaryPptx(input(conditionalResult, { client }));
    if (failure.ok) throw new Error('expected a failure result when the worker request rejects');

    expect(clientTerminateSpy).not.toHaveBeenCalled();
    expect(prototypeTerminateSpy).not.toHaveBeenCalled();

    client.terminate();
  });
});

describe('exportSummaryPptx ForecastSummary parity', () => {
  function decode(text: string): string {
    return text
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&');
  }

  function slideText(xml: string): string {
    const runs: string[] = [];
    const pattern = /<a:t>([^<]*)<\/a:t>/g;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(xml)) !== null) runs.push(decode(match[1]));
    return runs.join('\n');
  }

  it('exports a conditional Forecast scope to a valid pptx preserving every figure', async () => {
    const result = await exportSummaryPptx(input(conditionalResult));
    if (!result.ok) throw new Error(`expected success, received: ${result.error}`);
    expect(result.value.filename).toBe('forecast-project-forecast.pptx');
    expect(result.value.mimeType).toBe(PPTX_MIME);

    const validation = await validatePptx(result.value.bytes);
    expect(validation.valid).toBe(true);

    const slides = await allSlideXml(result.value.bytes);
    const text = slides.map(slideText).join('\n');

    expect(text).toContain('Forecast Summary');
    expect(text).toContain('Forecast Completion & Assumptions');
    expect(text).toContain('Conditional (blocked items)');
    expect(text).toContain('Sprint 11 (2026-09-20)');
    expect(text).toContain('shared-capacity-v1 · fixed-contiguous · sequential-only · ceil-once');
    expect(text).toContain('Conditional Forecast — Active Blockers');
    expect(text).toContain(`${LONG_F1_TITLE} — blocked (no delay assumed)`);
    expect(text).toContain('Delivery Milestones');
    expect(text).toContain('Ranked Schedule');
    expect(text).toContain(LONG_F1_TITLE);
    expect(text).toContain('Blocked (conditional)');
    expect(text).toContain('(removed Feature)');
    // Ranked schedule headers repeat on continuation pages when paginated.
    const headerSlides = slides.filter((xml) => slideText(xml).includes('Finish'));
    expect(headerSlides.length).toBeGreaterThanOrEqual(1);
  });

  it('exports an incomplete/withheld Forecast scope', async () => {
    const result = await exportSummaryPptx(input(withheldResult));
    if (!result.ok) throw new Error(`expected success, received: ${result.error}`);

    expect((await validatePptx(result.value.bytes)).valid).toBe(true);
    const text = (await allSlideXml(result.value.bytes)).map(slideText).join('\n');

    expect(text).toContain('Incomplete');
    expect(text).toContain('Withheld');
    expect(text).toContain('Scope Notes & Exclusions');
    // The note uses the singular planning-level noun, per the projection contract.
    expect(text).toContain('3 unestimated feature excluded from ready timelines.');
    expect(text).toContain('One or more items have no estimate.');
    expect(text).toContain('No shipping milestones available');
  });

  it('produces byte-identical slide XML across repeated runs with the same generatedAt', async () => {
    const first = await exportSummaryPptx(input(conditionalResult));
    const second = await exportSummaryPptx(input(conditionalResult));
    if (!first.ok || !second.ok) throw new Error('expected both Forecast exports to succeed');

    expect(await allSlideXml(second.value.bytes)).toEqual(await allSlideXml(first.value.bytes));
  });
});
