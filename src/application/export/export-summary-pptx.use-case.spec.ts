/**
 * Summary PowerPoint export use case specs (FP-6752346b, Slice 3a).
 *
 * Mirrors the DOCX use-case suite: worker ownership/termination rules plus
 * end-to-end ForecastSummary PPTX parity and slide-XML determinism.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import JSZip from 'jszip';
import type { ForecastSummaryScope, OverviewScope } from '../../contracts/view-scope';
import { createForecastPlan } from '../../domain/forecast/forecast-plan.entity';
import type { ForecastInputs, ForecastResult } from '../../domain/forecast/forecast-result';
import type { PersistedForecastScenario } from '../../domain/forecast/scenario';
import type { ScenarioEvaluation } from '../../domain/forecast/scenario-evaluate';
import {
  bindSettledScenarioEvaluation,
  projectForecastSummaryDocument,
  resolveForecastSummaryScope,
  resolveOverviewExportScope,
  type SettledScenarioEvaluation,
} from './project-document';
import {
  buildSummaryPptxSlidePlans,
  CONTENT_BOTTOM_MAX_IN,
  estimateTableRowHeightIn,
  TABLE_MAX_H_IN,
} from '../../adapters/export-worker/summary-pptx.renderer';
import { projectWorkspaceProjectRow } from '../workspace/workspace-overview.projection';
import type { ProjectAnalysisInput } from '../workspace/workspace-overview.projection';
import { classifyTimelineSpan } from '../workspace/workspace-overview-timeline';
import type { WorkspaceStatusCounts, WorkspaceThemeRow } from '../../contracts/workspace-overview';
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
  it('uses -forecast for ForecastSummary, -overview for Overview and -summary otherwise', () => {
    expect(buildSummaryPptxFilename('Forecast Project', 'ForecastSummary')).toBe('forecast-project-forecast.pptx');
    expect(buildSummaryPptxFilename('Overview Programme', 'Overview')).toBe('overview-programme-overview.pptx');
    expect(buildSummaryPptxFilename('Forecast Project')).toBe('forecast-project-summary.pptx');
    expect(buildSummaryPptxFilename('Forecast Project', 'OutlineVisible')).toBe('forecast-project-summary.pptx');
    expect(buildSummaryPptxFilename('   ')).toBe('project-summary.pptx');
    expect(buildSummaryPptxFilename('   ', 'Overview')).toBe('project-overview.pptx');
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

  /* ── Saved Scenarios table in the Forecast PPTX (FP-f3f484c5) ──────────── */

  function fScenario(scenarioId: string, label: string, patch: Record<string, unknown>) {
    return {
      scenarioId,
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

  function fInputs(): ForecastInputs {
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

  function fEvaluation(
    causes: readonly unknown[],
    overrides: Partial<Extract<ScenarioEvaluation, { ok: true }>> = {},
  ): ScenarioEvaluation {
    return {
      ok: true,
      baselineInputs: fInputs(),
      variantInputs: fInputs(),
      baselineResult: conditionalResult,
      variantResult: conditionalResult,
      comparison: {
        causes,
        changedDimensions: { date: false, sequence: false, coverage: true, validity: false },
        sameCompletion: false,
      },
      groupCleanups: [],
      assignmentCleanups: [],
      ...overrides,
    } as unknown as ScenarioEvaluation;
  }

  function fScope(
    entries: readonly (readonly [PersistedForecastScenario, ScenarioEvaluation])[],
  ): ForecastSummaryScope {
    const scenarios = entries.map(([scenario]) => scenario);
    const evaluations = new Map<string, SettledScenarioEvaluation>(
      entries.map(([scenario, evaluation]) => [
        scenario.scenarioId,
        bindSettledScenarioEvaluation(scenario, evaluation),
      ]),
    );
    return resolveForecastSummaryScope({
      projectId: FP,
      projectRevision: PROJECT_REVISION,
      nodes: forecastNodes,
      plan: forecastPlan,
      result: conditionalResult,
      scenarios,
      scenarioEvaluations: evaluations,
    });
  }

  const MANY_ESTIMATE_CAUSES = Array.from({ length: 20 }, (_, i) => ({
    kind: 'EstimateIncreased' as const,
    field: 'estimate' as const,
    featureId: `019ffe40-0000-7000-8000-0000000002${String(i).padStart(2, '0')}`,
    before: 10,
    after: 20,
  }));

  const OVERSIZED_ASSIGNMENT_CAUSE = {
    kind: 'AssignmentChanged' as const,
    field: 'assignment' as const,
    featureId: '019ffe40-0000-7000-8000-000000000299',
    before: [],
    after: Array.from(
      { length: 32 },
      (_, i) => `Staff Member With A Long Name ${String(i).padStart(2, '0')}`,
    ),
  };

  it('renders the Saved Scenarios table with pre-settled rows and sanitized XML', async () => {
    const capacityScenario = fScenario(
      '019ffe40-0000-7000-8000-000000008001',
      'Faster\u0001 team',
      { pointsPerSprint: 20 },
    );
    const orderScenario = fScenario(
      '019ffe40-0000-7000-8000-000000008002',
      'Order change',
      { orderedScope: [F2, F1] },
    );
    const scope = fScope([
      [
        capacityScenario,
        fEvaluation([
          { kind: 'CapacityChanged', field: 'capacity', before: 10, after: 20 },
        ]),
      ],
      [
        orderScenario,
        fEvaluation(
          [{ kind: 'OrderChanged', field: 'order', before: [F1, F2], after: [F2, F1] }],
          {
            comparison: {
              causes: [{ kind: 'OrderChanged', field: 'order', before: [F1, F2], after: [F2, F1] }],
              changedDimensions: { date: false, sequence: true, coverage: false, validity: false },
              sameCompletion: true,
            } as never,
          },
        ),
      ],
    ]);

    const first = await exportSummaryPptx(input(conditionalResult, { scope }));
    const second = await exportSummaryPptx(input(conditionalResult, { scope }));
    if (!first.ok || !second.ok) throw new Error('expected both Forecast exports to succeed');

    expect((await validatePptx(first.value.bytes)).valid).toBe(true);
    const slides = await allSlideXml(first.value.bytes);
    const text = slides.map(slideText).join('\n');

    expect(text).toContain('Saved Scenarios');
    expect(text).toContain('Scenario');
    expect(text).toContain('Baseline Completion');
    expect(text).toContain('Variant Completion');
    expect(text).toContain('Faster team');
    expect(text).toContain('Rev 3 · Feature · Shared');
    expect(text).toContain('Capacity: 10 → 20 pts/sprint');
    expect(text).toContain('Same completion · feature timing changed; Priority order changed');
    expect(text).not.toContain('\u0001');

    // Byte-identical slide XML across repeated runs with the same generatedAt.
    expect(await allSlideXml(second.value.bytes)).toEqual(slides);
  });

  it('paginates more than 12 saved scenarios across Saved Scenarios (cont.) slides', async () => {
    const entries: (readonly [PersistedForecastScenario, ScenarioEvaluation])[] = [];
    for (let i = 0; i < 14; i += 1) {
      const scenario = fScenario(
        `019ffe40-0000-7000-8000-0000000079${String(i).padStart(2, '0')}`,
        `Scenario ${String(i).padStart(2, '0')}`,
        { pointsPerSprint: 10 + i },
      );
      entries.push([
        scenario,
        fEvaluation([{ kind: 'CapacityChanged', field: 'capacity', before: 10, after: 10 + i }]),
      ]);
    }
    const scope = fScope(entries);
    expect(scope.savedScenarios).toHaveLength(14);

    const result = await exportSummaryPptx(input(conditionalResult, { scope }));
    if (!result.ok) throw new Error(`expected success, received: ${result.error}`);
    expect((await validatePptx(result.value.bytes)).valid).toBe(true);

    const slides = await allSlideXml(result.value.bytes);
    const texts = slides.map(slideText);
    const savedSlides = texts.filter((text) => text.includes('Saved Scenarios'));
    expect(savedSlides.length).toBeGreaterThan(1);
    expect(texts.some((text) => text.includes('Saved Scenarios (cont.)'))).toBe(true);
    // Column headers repeat on every continuation page.
    for (const text of savedSlides) {
      expect(text).toContain('Scenario');
      expect(text).toContain('Comparison');
    }
    const all = texts.join('\n');
    for (const scenario of scope.savedScenarios ?? []) {
      expect(all).toContain(scenario.label);
    }
  });

  it('keeps a single scenario with an oversized comparison inside TABLE_MAX_H_IN without clamping', async () => {
    const scenario = fScenario(
      '019ffe40-0000-7000-8000-000000006001',
      'Oversized comparison',
      { pointsPerSprint: 20 },
    );
    const causes = [...MANY_ESTIMATE_CAUSES, OVERSIZED_ASSIGNMENT_CAUSE];
    const scope = fScope([[scenario, fEvaluation(causes)]]);
    const summary = scope.savedScenarios![0].comparisonSummary;
    expect(summary.length).toBeGreaterThan(1500);

    const projection = projectForecastSummaryDocument({
      projectId: FP,
      projectRevision: PROJECT_REVISION,
      projectName: 'Forecast Project',
      nodes: forecastNodes,
      phases: [],
      generatedAt: GENERATED_AT,
      locale: 'en-US',
      scope,
    });

    const plans = buildSummaryPptxSlidePlans(projection);
    const savedPlans = plans.filter((plan) => plan.subtitle.startsWith('Saved Scenarios'));
    expect(savedPlans.length).toBeGreaterThan(1);
    expect(savedPlans.some((plan) => plan.subtitle === 'Saved Scenarios (cont.)')).toBe(true);

    for (const plan of savedPlans) {
      expect(plan.contentBottomIn).toBeLessThanOrEqual(CONTENT_BOTTOM_MAX_IN);
      const body = plan.body;
      if (body.kind !== 'table') throw new Error('expected a table slide plan');
      const { columns, rows } = body.table;
      // Assert the unclamped height against the widths the renderer actually
      // selected for this table, not a per-page recomputation.
      const colWidthsIn = body.colWidthsIn;
      expect(colWidthsIn).toHaveLength(columns.length);
      const headerH = estimateTableRowHeightIn(columns, colWidthsIn, body.tableFontSizePt, true);
      const bodyH = rows.reduce(
        (sum, row) => sum + estimateTableRowHeightIn(row, colWidthsIn, body.tableFontSizePt, false),
        0,
      );
      expect(headerH + bodyH).toBeLessThanOrEqual(TABLE_MAX_H_IN);
      // Repeated column headers and continuation row association.
      expect(columns).toEqual([
        'Scenario',
        'Baseline',
        'Baseline Completion',
        'Variant Completion',
        'Comparison',
        'Status',
      ]);
    }

    const result = await exportSummaryPptx(input(conditionalResult, { scope }));
    if (!result.ok) throw new Error(`expected success, received: ${result.error}`);
    expect((await validatePptx(result.value.bytes)).valid).toBe(true);
    const text = (await allSlideXml(result.value.bytes)).map(slideText).join('\n');
    expect(text).toContain('Saved Scenarios');
    expect(text).toContain('Oversized comparison (cont.)');
    for (const cause of MANY_ESTIMATE_CAUSES) {
      expect(text).toContain(`Estimate (…${cause.featureId.slice(-6)}): 10 → 20 pts`);
    }
    expect(text).toContain(`Assignment (…${OVERSIZED_ASSIGNMENT_CAUSE.featureId.slice(-6)}):`);
    expect(text).toContain('Staff Member With A Long Name 31');
  });

  it('keeps multiline and oversized scenario labels inside TABLE_MAX_H_IN without clamping', async () => {
    const longLabel = Array.from(
      { length: 100 },
      (_, i) => `LabelWord${String(i).padStart(2, '0')}`,
    ).join('\n');
    const spacelessLabel = `OversizedLabel${'z'.repeat(2500 - 'OversizedLabel'.length)}`;
    const entries: (readonly [PersistedForecastScenario, ScenarioEvaluation])[] = [
      [
        fScenario('019ffe40-0000-7000-8000-000000006101', longLabel, { pointsPerSprint: 20 }),
        fEvaluation([{ kind: 'CapacityChanged', field: 'capacity', before: 10, after: 20 }]),
      ],
      [
        fScenario('019ffe40-0000-7000-8000-000000006102', spacelessLabel, { pointsPerSprint: 30 }),
        // The oversized comparison makes column 0 the narrowest column, the
        // worst case for the bounded label cells.
        fEvaluation([...MANY_ESTIMATE_CAUSES, OVERSIZED_ASSIGNMENT_CAUSE]),
      ],
    ];
    const scope = fScope(entries);
    expect(scope.savedScenarios).toHaveLength(2);

    const projection = projectForecastSummaryDocument({
      projectId: FP,
      projectRevision: PROJECT_REVISION,
      projectName: 'Forecast Project',
      nodes: forecastNodes,
      phases: [],
      generatedAt: GENERATED_AT,
      locale: 'en-US',
      scope,
    });

    const plans = buildSummaryPptxSlidePlans(projection);
    const savedPlans = plans.filter((plan) => plan.subtitle.startsWith('Saved Scenarios'));
    expect(savedPlans.length).toBeGreaterThan(1);

    for (const plan of savedPlans) {
      expect(plan.contentBottomIn).toBeLessThanOrEqual(CONTENT_BOTTOM_MAX_IN);
      const body = plan.body;
      if (body.kind !== 'table') throw new Error('expected a table slide plan');
      const { columns, rows } = body.table;
      for (const row of rows) {
        for (const cell of row) expect(cell).not.toMatch(/[\r\n]/);
        expect(row[0].length).toBeLessThanOrEqual(160);
        expect(row[4].length).toBeLessThanOrEqual(360);
      }
      // The renderer's own column widths decide the row heights, so the
      // unclamped estimate must fit the page budget.
      const colWidthsIn = body.colWidthsIn;
      expect(colWidthsIn).toHaveLength(columns.length);
      const headerH = estimateTableRowHeightIn(columns, colWidthsIn, body.tableFontSizePt, true);
      const bodyH = rows.reduce(
        (sum, row) => sum + estimateTableRowHeightIn(row, colWidthsIn, body.tableFontSizePt, false),
        0,
      );
      expect(headerH + bodyH).toBeLessThanOrEqual(TABLE_MAX_H_IN);
    }

    const result = await exportSummaryPptx(input(conditionalResult, { scope }));
    if (!result.ok) throw new Error(`expected success, received: ${result.error}`);
    expect((await validatePptx(result.value.bytes)).valid).toBe(true);
    const text = (await allSlideXml(result.value.bytes)).map(slideText).join('\n');
    expect(text).toContain('Saved Scenarios');
    // Every label word and character survives the bounded projection.
    for (let i = 0; i < 100; i += 1) {
      expect(text).toContain(`LabelWord${String(i).padStart(2, '0')}`);
    }
    expect(text).toContain('OversizedLabelzzz');
    expect(text).toContain('Capacity: 10 → 20 pts/sprint');
    for (const cause of MANY_ESTIMATE_CAUSES) {
      expect(text).toContain(`Estimate (…${cause.featureId.slice(-6)}): 10 → 20 pts`);
    }
    expect(text).toContain(`Assignment (…${OVERSIZED_ASSIGNMENT_CAUSE.featureId.slice(-6)}):`);
    expect(text).toContain('Staff Member With A Long Name 31');
  });

  it('omits the Saved Scenarios table when no scenarios are settled', async () => {
    const result = await exportSummaryPptx(input(conditionalResult));
    if (!result.ok) throw new Error(`expected success, received: ${result.error}`);
    const text = (await allSlideXml(result.value.bytes)).map(slideText).join('\n');
    expect(text).not.toContain('Saved Scenarios');
  });
});

/* -------------------------------------------------------------------------- */
/* Portfolio Overview PPTX parity (FP-f56aecbb, Slice 3b)                      */
/* -------------------------------------------------------------------------- */

const OV_PROJECT = '019ffe40-0000-7000-8000-000000000201';
const ovId = (n: number): string => `019ffe40-0000-7000-8000-${String(n).padStart(12, '0')}`;

type OvThemeExtra = Partial<Pick<Node, 'strategicWeight'>>;

function ovTheme(
  n: number,
  title: string,
  start: string | null,
  end: string | null,
  extra: OvThemeExtra = {},
): Node {
  return createNode({
    id: ovId(n),
    projectId: OV_PROJECT,
    position: BigInt(n),
    title,
    nodeType: 'Theme',
    ...(start !== null ? { startDate: start } : {}),
    ...(end !== null ? { endDate: end } : {}),
    ...(end !== null ? { durationDays: null } : {}),
    ...extra,
  });
}

function ovFeature(n: number, parentId: string | null, title: string, extra: Record<string, unknown> = {}): Node {
  return createNode({
    id: ovId(n),
    projectId: OV_PROJECT,
    parentId,
    position: BigInt(n),
    title,
    nodeType: 'Feature',
    ...extra,
  });
}

/**
 * Mixed-span Overview fixture mirroring the on-screen WorkspaceOverview: one
 * scheduled theme, one unscheduled, one incomplete (start only), one with a
 * reversed pair (invalid) — plus delivered / in-progress / not-started
 * features, an unestimated feature and an unattributed (theme-less) feature.
 *
 * Theme weights are distinct (20 / 60 / 20) with one unset weight, so weight
 * coverage is 75% and each weighted theme's weight share diverges from its
 * effort share by more than 20pp, raising an `effort` strategic-imbalance
 * finding on the two themes that carry both a weight and frontier effort and
 * leaving the other two themes provably clear.
 */
function ovMixedNodes(): readonly Node[] {
  return [
    ovTheme(110, 'Scheduled Theme', '2026-01-01', '2026-06-30', { strategicWeight: 20 }),
    ovFeature(111, ovId(110), 'Delivered Feature', { effortPoints: 5, deliveryStatus: 'delivered' }),
    ovFeature(112, ovId(110), 'In Progress Feature', { effortPoints: 3, effortPointsDone: 1, deliveryStatus: 'in_progress' }),
    ovFeature(113, ovId(110), 'Unestimated Feature', { deliveryStatus: 'not_started' }),
    ovTheme(120, 'Unscheduled Theme', null, null, { strategicWeight: 60 }),
    ovFeature(121, ovId(120), 'Unscheduled Child', { effortPoints: 2, deliveryStatus: 'not_started' }),
    ovTheme(130, 'Incomplete Theme', '2026-03-01', null, { strategicWeight: 20 }),
    ovTheme(140, 'Invalid Theme', '2026-09-30', '2026-01-01'),
    ovFeature(150, null, 'Loose Feature', { effortPoints: 3, deliveryStatus: 'not_started' }),
  ];
}

function ovAnalysisInput(
  overrides: Partial<ProjectAnalysisInput> = {},
): ProjectAnalysisInput {
  return Object.freeze({
    projectId: OV_PROJECT,
    projectName: 'Overview Programme',
    projectRevision: 6,
    nodes: ovMixedNodes(),
    phases: [],
    unlockEdges: [],
    dismissals: [],
    ...overrides,
  });
}

function ovInput(analysis: ProjectAnalysisInput, overrides: Partial<ExportSummaryPptxUseCaseInput> = {}) {
  return {
    scope: resolveOverviewExportScope(analysis),
    phases: analysis.phases,
    nodes: analysis.nodes,
    projectName: analysis.projectName,
    projectId: analysis.projectId,
    projectRevision: analysis.projectRevision,
    generatedAt: GENERATED_AT,
    locale: 'en-US',
    ...overrides,
  } satisfies ExportSummaryPptxUseCaseInput;
}

function slideTextOf(xml: string): string {
  const runs: string[] = [];
  const pattern = /<a:t>([^<]*)<\/a:t>/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(xml)) !== null) {
    runs.push(
      match[1]
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&'),
    );
  }
  return runs.join('\n');
}

/** Decode the five XML entities pptxgenjs emits inside `<a:t>` runs. */
function decodeXmlText(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** Slide text split per `<a:t>` run, so a wrapped cell never bleeds into a neighbour. */
function slideLinesOf(xml: string): readonly string[] {
  return slideTextOf(xml).split('\n');
}

/**
 * Extract every drawn table as an exact 2D row/cell matrix, preserving the
 * `<a:tr>` row and `<a:tc>` cell boundaries pptxgenjs emits. Paragraphs inside
 * one cell are joined with `'\n'`, matching how the renderer wraps cell text.
 */
function extractTableRows(slideXml: string): readonly (readonly string[])[] {
  const rows: (readonly string[])[] = [];
  const rowPattern = /<a:tr\b[^>]*>([\s\S]*?)<\/a:tr>/g;
  const cellPattern = /<a:tc\b[^>]*>([\s\S]*?)<\/a:tc>/g;
  const paragraphPattern = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g;
  const runPattern = /<a:t>([^<]*)<\/a:t>/g;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowPattern.exec(slideXml)) !== null) {
    const cells: string[] = [];
    cellPattern.lastIndex = 0;
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = cellPattern.exec(rowMatch[1])) !== null) {
      const paragraphs: string[] = [];
      paragraphPattern.lastIndex = 0;
      let paragraphMatch: RegExpExecArray | null;
      while ((paragraphMatch = paragraphPattern.exec(cellMatch[1])) !== null) {
        const runs: string[] = [];
        runPattern.lastIndex = 0;
        let runMatch: RegExpExecArray | null;
        while ((runMatch = runPattern.exec(paragraphMatch[1])) !== null) {
          runs.push(decodeXmlText(runMatch[1]));
        }
        paragraphs.push(runs.join(''));
      }
      cells.push(paragraphs.join('\n'));
    }
    rows.push(Object.freeze(cells));
  }
  return Object.freeze(rows);
}

/* On-screen Overview rollup contract, restated from `WorkspaceProjectRow` /
 * `WorkspaceThemeRow` so the deck is checked cell-for-cell rather than by
 * flattened substring search. */

function ovStatusPhrase(counts: WorkspaceStatusCounts): string {
  const buckets = [
    [counts.notStarted, 'Not started'],
    [counts.inProgress, 'In progress'],
    [counts.delivered, 'Delivered'],
  ] as const;
  const parts = buckets.filter(([count]) => count > 0).map(([count, label]) => `${count} ${label}`);
  return parts.length > 0 ? parts.join(' · ') : 'No features yet';
}

function ovPointsPhrase(points: Readonly<{ done: number; total: number }>): string {
  return points.total === 0 ? 'No estimates' : `${points.done} of ${points.total}`;
}

function ovPlannedWindow(theme: WorkspaceThemeRow): string {
  const state = classifyTimelineSpan({ spanStartDate: theme.spanStartDate, spanEndDate: theme.spanEndDate });
  if (state.kind === 'scheduled') return `${state.startDate} → ${state.endDate}`;
  if (state.kind === 'not_scheduled') return 'Not scheduled';
  return state.kind === 'incomplete' ? 'Dates incomplete' : 'Invalid schedule';
}

function ovRiskLabel(theme: WorkspaceThemeRow): string {
  if (theme.openFindingCount === 0) return 'Clear';
  const kinds = (['orphan', 'sequencing', 'effort'] as const).filter((kind) => theme.findingCounts[kind] > 0);
  return `${theme.openFindingCount} (${kinds.join(', ')})`;
}

function ovThemeCell(theme: WorkspaceThemeRow): string {
  const countLabel = theme.featureCount === 0
    ? 'No features yet'
    : `${theme.featureCount} ${theme.featureCount === 1 ? 'feature' : 'features'}`;
  return `${theme.themeName} (${countLabel})`;
}

/** Locate a slide by its exact subtitle run (table titles, never callout prose). */
function slideWithSubtitle(slides: readonly string[], subtitle: string): string | undefined {
  return slides.find((xml) => slideLinesOf(xml).includes(subtitle));
}

describe('exportSummaryPptx Overview parity', () => {
  it('renders every Project Rollup and Theme Rollup figure from projectWorkspaceProjectRow', async () => {
    const analysis = ovAnalysisInput();
    const row = projectWorkspaceProjectRow(analysis);

    // Fixture sanity: the parity assertions below only prove something if the
    // fixture actually carries distinct weights, flags and clears.
    expect(row.themes.map((theme) => theme.strategyShare)).toEqual([20, 60, 20, null]);
    expect(row.coverage.weightCoveragePercentage).toBe(75);
    expect(row.openFindingCount).toBeGreaterThan(0);
    expect(row.themes.filter((theme) => theme.openFindingCount > 0).length).toBe(2);
    expect(row.themes.filter((theme) => theme.openFindingCount === 0).length).toBe(2);

    const result = await exportSummaryPptx(ovInput(analysis));
    if (!result.ok) throw new Error(`expected success, received: ${result.error}`);

    expect(result.value.filename).toBe('overview-programme-overview.pptx');
    expect(result.value.mimeType).toBe(PPTX_MIME);
    expect((await validatePptx(result.value.bytes)).valid).toBe(true);

    const slides = await allSlideXml(result.value.bytes);
    const text = slides.map(slideTextOf).join('\n');
    expect(text).toContain('Portfolio Overview Summary');

    /* Project Rollup: every labelled metric paired with its exact value. */
    const projectSlide = slideWithSubtitle(slides, 'Project Rollup');
    expect(projectSlide).toBeDefined();
    const projectRows = extractTableRows(projectSlide as string);
    expect(projectRows).toEqual([
      ['Metric', 'Value'],
      ['Features total', String(row.featureCount)],
      ['Delivery status', ovStatusPhrase(row.statusCounts)],
      ['Story points', ovPointsPhrase(row.points)],
      ['Unestimated features', String(row.points.unestimated)],
      ['Open risks', String(row.openFindingCount)],
      [
        'Coverage',
        `Weight ${row.coverage.weightCoveragePercentage}% · Effort ${row.coverage.effortCoveragePercentage}% · Schedule ${row.coverage.scheduleCoveragePercentage}%`,
      ],
    ]);
    // Pin the derived figures too, so a wrong *projection* cannot pass by
    // matching a wrong deck.
    expect(projectRows).toEqual([
      ['Metric', 'Value'],
      ['Features total', '5'],
      ['Delivery status', '3 Not started · 1 In progress · 1 Delivered'],
      ['Story points', '6 of 13'],
      ['Unestimated features', '1'],
      ['Open risks', '1'],
      ['Coverage', 'Weight 75% · Effort 50% · Schedule 0%'],
    ]);

    /* Theme Rollup: one ordered six-cell row per theme, cell for cell. */
    const themeSlide = slideWithSubtitle(slides, 'Theme Rollup');
    expect(themeSlide).toBeDefined();
    const themeRows = extractTableRows(themeSlide as string);
    expect(row.themes.length).toBe(4);
    expect(themeRows).toEqual([
      ['Theme', 'Weight', 'Feature status', 'Points', 'Planned window', 'Risk'],
      ...row.themes.map((theme) => [
        ovThemeCell(theme),
        theme.strategyShare === null ? 'Not set' : `${theme.strategyShare}%`,
        ovStatusPhrase(theme.statusCounts),
        ovPointsPhrase(theme.points),
        ovPlannedWindow(theme),
        ovRiskLabel(theme),
      ]),
    ]);
    // The rows are complete and correctly attributed: swapping any two themes'
    // planned-window cells (or weights, statuses, points, risks) fails here.
    expect(themeRows.slice(1)).toEqual([
      ['Scheduled Theme (3 features)', '20%', '1 Not started · 1 In progress · 1 Delivered', '6 of 8', '2026-01-01 → 2026-06-30', '1 (effort)'],
      ['Unscheduled Theme (1 feature)', '60%', '1 Not started', '0 of 2', 'Not scheduled', '1 (effort)'],
      ['Incomplete Theme (No features yet)', '20%', 'No features yet', 'No estimates', 'Dates incomplete', 'Clear'],
      ['Invalid Theme (No features yet)', 'Not set', 'No features yet', 'No estimates', 'Invalid schedule', 'Clear'],
    ]);

    /* Scope Exclusions & Notes: every non-zero exclusion, line for line. */
    const calloutSlide = slides.find((xml) => slideLinesOf(xml).includes('Scope Exclusions & Notes'));
    expect(calloutSlide).toBeDefined();
    const calloutLines = slideLinesOf(calloutSlide as string);
    for (const note of [
      '2 themes not fully scheduled (excluded from planned timeline spans; still listed in Theme Rollup)',
      '1 theme with an invalid schedule (excluded from planned timeline spans; still listed in Theme Rollup)',
      '1 feature unestimated (excluded from story-point totals; still included in feature and status counts)',
      '1 feature without a theme (excluded from Theme Rollup rows; still included in Project Rollup totals)',
    ]) {
      expect(calloutLines).toContain(note);
    }
  });

  it('omits the exclusions callout slide when nothing is excluded', async () => {
    const cleanNodes: readonly Node[] = [
      ovTheme(210, 'Clean Theme', '2026-01-01', '2026-02-01'),
      ovFeature(211, ovId(210), 'Clean Feature', { effortPoints: 2, deliveryStatus: 'delivered' }),
    ];
    const analysis = ovAnalysisInput({ projectName: 'Clean Programme', projectRevision: 1, nodes: cleanNodes });
    const result = await exportSummaryPptx(ovInput(analysis));
    if (!result.ok) throw new Error(`expected success, received: ${result.error}`);

    expect((await validatePptx(result.value.bytes)).valid).toBe(true);
    const slides = await allSlideXml(result.value.bytes);
    const text = slides.map(slideTextOf).join('\n');
    expect(text).not.toContain('Scope Exclusions & Notes');
    expect(text).toContain('Clean Theme (1 feature)');
    expect(text).toContain('2 of 2');

    // Zero exclusions still renders the theme's complete rollup row.
    const themeSlide = slideWithSubtitle(slides, 'Theme Rollup');
    expect(themeSlide).toBeDefined();
    expect(extractTableRows(themeSlide as string).slice(1)).toEqual([
      ['Clean Theme (1 feature)', 'Not set', '1 Delivered', '2 of 2', '2026-01-01 → 2026-02-01', 'Clear'],
    ]);
  });

  it('exports an empty revision-0 Overview as header-only rollup tables', async () => {
    const analysis = ovAnalysisInput({ projectName: 'Empty Programme', projectRevision: 0, nodes: [] });
    const result = await exportSummaryPptx(ovInput(analysis));
    if (!result.ok) throw new Error(`expected success, received: ${result.error}`);

    expect(result.value.filename).toBe('empty-programme-overview.pptx');
    expect((await validatePptx(result.value.bytes)).valid).toBe(true);
    const slides = await allSlideXml(result.value.bytes);
    const text = slides.map(slideTextOf).join('\n');

    expect(text).toContain('Project Rollup');
    expect(text).toContain('Features total\n0');
    expect(text).toContain('No features yet');
    expect(text).toContain('No estimates');

    // The Theme Rollup slide keeps its column headers with zero data rows.
    const themeSlide = slideWithSubtitle(slides, 'Theme Rollup');
    expect(themeSlide).toBeDefined();
    // Header-only: exactly one row, no theme names beyond the header row.
    expect(extractTableRows(themeSlide as string)).toEqual([
      ['Theme', 'Weight', 'Feature status', 'Points', 'Planned window', 'Risk'],
    ]);
    expect(slideTextOf(themeSlide as string)).not.toContain('Not scheduled');

    const projectSlide = slideWithSubtitle(slides, 'Project Rollup');
    expect(projectSlide).toBeDefined();
    expect(extractTableRows(projectSlide as string)).toEqual([
      ['Metric', 'Value'],
      ['Features total', '0'],
      ['Delivery status', 'No features yet'],
      ['Story points', 'No estimates'],
      ['Unestimated features', '0'],
      ['Open risks', '0'],
      ['Coverage', 'Weight 0% · Effort 0% · Schedule 0%'],
    ]);
  });

  it('paginates more than 12 themes into Theme Rollup (cont.) slides with repeated headers', async () => {
    const nodes: Node[] = [];
    for (let i = 0; i < 15; i += 1) {
      const themeId = ovId(300 + i * 2);
      nodes.push(ovTheme(300 + i * 2, `Theme ${String(i + 1).padStart(2, '0')}`, '2026-01-01', '2026-06-30'));
      nodes.push(ovFeature(301 + i * 2, themeId, `Feature ${i + 1}`, { effortPoints: 1, deliveryStatus: 'delivered' }));
    }
    const analysis = ovAnalysisInput({ projectName: 'Paged Programme', projectRevision: 2, nodes });
    const result = await exportSummaryPptx(ovInput(analysis));
    if (!result.ok) throw new Error(`expected success, received: ${result.error}`);

    expect((await validatePptx(result.value.bytes)).valid).toBe(true);
    const slides = await allSlideXml(result.value.bytes);
    const continuationSlides = slides.filter((xml) => slideLinesOf(xml).includes('Theme Rollup (cont.)'));
    expect(continuationSlides.length).toBeGreaterThanOrEqual(1);
    // Column headers repeat on each continuation page, with cell boundaries intact.
    const themePages = slides.filter(
      (xml) => slideLinesOf(xml).includes('Theme Rollup') || slideLinesOf(xml).includes('Theme Rollup (cont.)'),
    );
    expect(themePages.length).toBeGreaterThanOrEqual(2);
    const themeNames: string[] = [];
    for (const xml of themePages) {
      const rows = extractTableRows(xml);
      expect(rows[0]).toEqual(['Theme', 'Weight', 'Feature status', 'Points', 'Planned window', 'Risk']);
      for (const cells of rows.slice(1)) {
        expect(cells).toHaveLength(6);
        expect(cells[4]).toBe('2026-01-01 → 2026-06-30');
        themeNames.push(cells[0]);
      }
    }
    // Every theme appears exactly once across the paginated slides.
    expect(themeNames).toEqual(
      Array.from({ length: 15 }, (_, i) => `Theme ${String(i + 1).padStart(2, '0')} (1 feature)`),
    );
    const text = slides.map(slideTextOf).join('\n');
    for (let i = 0; i < 15; i += 1) {
      expect(text).toContain(`Theme ${String(i + 1).padStart(2, '0')}`);
    }
  });

  it('strips XML-forbidden control characters from project and theme names', async () => {
    const nodes: readonly Node[] = [
      ovTheme(410, 'Bad\u0001 Theme\u000b', '2026-01-01', '2026-02-01'),
      ovFeature(411, ovId(410), 'Feature\u0007 One', { effortPoints: 1, deliveryStatus: 'delivered' }),
    ];
    const analysis = ovAnalysisInput({ projectName: 'Proj\u0000ect\u0002 Name', projectRevision: 1, nodes });
    const result = await exportSummaryPptx(ovInput(analysis));
    if (!result.ok) throw new Error(`expected success, received: ${result.error}`);

    expect((await validatePptx(result.value.bytes)).valid).toBe(true);
    const slides = await allSlideXml(result.value.bytes);
    const text = slides.map(slideTextOf).join('\n');
    expect(text).toContain('Bad Theme');
    expect(text).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/);
  });

  it('produces byte-identical slide XML for repeated Overview runs with the same generatedAt', async () => {
    const analysis = ovAnalysisInput();
    const first = await exportSummaryPptx(ovInput(analysis));
    const second = await exportSummaryPptx(ovInput(analysis));
    if (!first.ok || !second.ok) throw new Error('expected both Overview exports to succeed');
    expect(await allSlideXml(second.value.bytes)).toEqual(await allSlideXml(first.value.bytes));
  });
});
