/**
 * Word export preview counts (FP-99046823).
 *
 * The pre-export preview line is derived from `projectDocument` itself; these
 * specs prove the counts it reports match what the real DOCX renderer emits
 * for every combination of inclusion toggles, and that the projection and
 * rendered bytes stay deterministic.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import JSZip from 'jszip';
import { validateDocx } from '../../../tests/support/oracles/office-package.oracle';
import { ExportWorkerClient } from '../../adapters/export-worker/export-worker.client';
import { DOCX_MIME } from '../../adapters/export-worker/document-docx.renderer';
import { exportDocumentDocx } from './export-document-docx.use-case';
import { createNode, type Node } from '../../domain/tree/node.entity';
import type { NodeOpenQuestion } from '../../domain/tree/node-question.entity';
import type {
  ForecastSavedScenarioSummary,
  ForecastSummaryScope,
  OverviewScope,
  ViewScope,
} from '../../contracts/view-scope';
import type { ProjectAnalysisInput } from '../workspace/workspace-overview.projection';
import { createForecastPlan } from '../../domain/forecast/forecast-plan.entity';
import type { ForecastInputs, ForecastResult } from '../../domain/forecast/forecast-result';
import type { DocumentProjection } from '../../contracts/document';
import { projectDocument } from '../document/document.projection';
import { projectGantt } from '../gantt/gantt.projection';
import { resolveGanttExportScope } from '../gantt/resolve-gantt-export-scope';
import { renderDocx } from '../../adapters/export-worker/document-docx.renderer';
import { formatExportScopeSentence } from './format-export-scope-sentence';
import {
  applyDocxOptionsToPreview,
  bindSettledScenarioEvaluation,
  projectExportDocument,
  projectFeatureOnePager,
  projectForecastSummaryDocument,
  projectOverviewDocument,
  resolveOverviewExportScope,
  resolveForecastSummaryScope,
  resolveForecastViewExport,
  resolveDocxExportOptions,
  summarizeDocumentProjection,
  summarizeDocxExportCounts,
  summarizeDocxExportPreview,
  type DocxExportOptions,
  type SettledScenarioEvaluation,
} from './project-document';
import type { PersistedForecastScenario } from '../../domain/forecast/scenario';
import type { ScenarioEvaluation } from '../../domain/forecast/scenario-evaluate';
import type { ForecastComparison } from '../../domain/forecast/compare.policy';

const P = '019ffe20-0000-7000-8000-000000000001';
const id = (n: number) => `019ffe20-0000-7000-8000-${String(n).padStart(12, '0')}`;
const THEME = id(10);
const FEAT_A = id(11);
const FEAT_B = id(12);
const UNTYPED = id(13);
const AC1 = id(20);
const AC2 = id(21);
const AC3 = id(22);
const FEAT_OUT = id(14);
const AC_OUT = id(23);

const nodes: readonly Node[] = [
  createNode({ id: THEME, projectId: P, position: 0n, title: 'Theme', nodeType: 'Theme', bodyText: 'BRIEFX theme' }),
  createNode({ id: FEAT_A, projectId: P, parentId: THEME, position: 0n, title: 'Feature A', nodeType: 'Feature', bodyText: 'BRIEFX feature a' }),
  createNode({ id: FEAT_B, projectId: P, parentId: THEME, position: 1n, title: 'Feature B', nodeType: 'Feature', bodyText: '  \n ' }),
  createNode({ id: UNTYPED, projectId: P, parentId: THEME, position: 2n, title: 'Loose note' }),
  createNode({ id: FEAT_OUT, projectId: P, parentId: THEME, position: 3n, title: 'Hidden Feature', nodeType: 'Feature', bodyText: 'BRIEFX hidden' }),
  createNode({ id: AC1, projectId: P, parentId: FEAT_A, position: 0n, title: 'Criterion one', nodeType: 'AcceptanceCriterion', bodyText: 'BRIEFX ac1', completed: true }),
  createNode({ id: AC2, projectId: P, parentId: FEAT_A, position: 1n, title: 'Criterion two', nodeType: 'AcceptanceCriterion', bodyText: '   ' }),
  createNode({ id: AC3, projectId: P, parentId: FEAT_B, position: 0n, title: 'Criterion three', nodeType: 'AcceptanceCriterion', bodyText: 'BRIEFX ac3' }),
  createNode({ id: AC_OUT, projectId: P, parentId: FEAT_OUT, position: 0n, title: 'Hidden criterion', nodeType: 'AcceptanceCriterion', bodyText: 'BRIEFX hidden ac' }),
];

function question(n: number, nodeId: string, status: 'OPEN' | 'DECIDED', position: bigint): NodeOpenQuestion {
  return Object.freeze({
    id: id(n),
    projectId: P,
    nodeId,
    questionText: `QUESTIONX ${n}`,
    status,
    decisionText: status === 'DECIDED' ? 'Settled' : null,
    position,
    resolvedAtISO: status === 'DECIDED' ? '2026-12-01T00:00:00Z' : null,
    createdAtISO: '2026-11-01T00:00:00Z',
  });
}

const openQuestionsByNode = new Map<string, readonly NodeOpenQuestion[]>([
  [THEME, [question(30, THEME, 'OPEN', 0n)]],
  [FEAT_A, [question(31, FEAT_A, 'OPEN', 0n), question(32, FEAT_A, 'DECIDED', 1n)]],
  [FEAT_OUT, [question(33, FEAT_OUT, 'OPEN', 0n)]],
]);

// Outline scope omits criteria rows (Story 16.3) and here excludes FEAT_OUT.
const outlineScope: ViewScope = Object.freeze({
  kind: 'OutlineVisible',
  projectId: P,
  projectRevision: 4,
  zoomRootId: null,
  orderedNodeIds: Object.freeze([THEME, FEAT_A, FEAT_B, UNTYPED]),
  excluded: Object.freeze([]),
});

function project(ns: readonly Node[], options?: Partial<DocxExportOptions>, scope: ViewScope = outlineScope): DocumentProjection {
  return projectDocument({
    projectId: P,
    projectRevision: 4,
    projectName: 'Counts',
    nodes: ns,
    phases: [],
    scope,
    generatedAt: '2026-12-13T00:00:00Z',
    locale: 'en-US',
    openQuestionsByNode,
    options,
  });
}

async function documentXml(projection: DocumentProjection): Promise<string> {
  const bytes = await renderDocx(projection, { generatedAtISO: '2026-12-13T00:00:00Z' });
  const zip = await JSZip.loadAsync(bytes);
  const xml = await zip.file('word/document.xml')?.async('string');
  if (xml === undefined) throw new Error('word/document.xml missing');
  return xml;
}

const occurrences = (xml: string, needle: string) => xml.split(needle).length - 1;

describe('summarizeDocumentProjection / summarizeDocxExportCounts', () => {
  it('counts an empty scope as all zeros', () => {
    const empty: ViewScope = { ...outlineScope, orderedNodeIds: [] };
    expect(summarizeDocxExportCounts({ scope: empty, nodes, openQuestionsByNode })).toEqual({
      sectionCount: 0,
      sectionBriefCount: 0,
      criterionBriefCount: 0,
      briefItemCount: 0,
      itemsWithCriteriaCount: 0,
      acceptanceCriteriaCount: 0,
      openQuestionItemCount: 0,
      openQuestionCount: 0,
    });
  });

  it('counts mixed node types, whitespace briefs, multiple criteria and OPEN/DECIDED questions; ignores out-of-scope children', () => {
    const counts = summarizeDocxExportCounts({ scope: outlineScope, nodes, openQuestionsByNode });
    expect(counts).toEqual({
      sectionCount: 4,
      sectionBriefCount: 2,
      criterionBriefCount: 2,
      briefItemCount: 4,
      itemsWithCriteriaCount: 2,
      acceptanceCriteriaCount: 3,
      openQuestionItemCount: 2,
      openQuestionCount: 3,
    });
    expect(Object.isFrozen(counts)).toBe(true);
    expect(summarizeDocumentProjection(project(nodes))).toEqual(counts);
  });

  it('excludes Gantt-hidden criteria', () => {
    const dated = (n: number, parentId: string | null, position: bigint, start: string | null, nodeType: 'Feature' | 'AcceptanceCriterion') =>
      createNode({
        id: id(n), projectId: P, parentId, position, title: `G${n}`, nodeType, bodyText: `brief ${n}`,
        ...(start ? { startDate: start, endDate: start, durationDays: 1, scheduleSourceMode: 'start_end' as const } : {}),
      });
    const gNodes = [
      dated(40, null, 0n, '2026-02-02', 'Feature'),
      dated(41, id(40), 0n, '2026-02-03', 'AcceptanceCriterion'),
      dated(42, id(40), 1n, null, 'AcceptanceCriterion'),
      dated(43, id(40), 2n, '2028-01-01', 'AcceptanceCriterion'),
    ];
    const projection = projectGantt({ projectId: P, projectRevision: 4, nodes: gNodes });
    const scope = resolveGanttExportScope({
      projection,
      window: { dateWindowStart: '2026-01-01', dateWindowEnd: '2026-12-31', granularity: 'month' },
    });
    expect(summarizeDocxExportCounts({ scope, nodes: gNodes })).toMatchObject({
      sectionCount: 1,
      sectionBriefCount: 1,
      criterionBriefCount: 1,
      itemsWithCriteriaCount: 1,
      acceptanceCriteriaCount: 1,
    });
  });
});

describe('applyDocxOptionsToPreview / summarizeDocxExportPreview', () => {
  it('keeps authored counts and zeroes toggled-off inclusions', () => {
    const authored = summarizeDocxExportCounts({ scope: outlineScope, nodes, openQuestionsByNode });
    expect(applyDocxOptionsToPreview(authored)).toEqual({
      authoredSectionBriefCount: 2,
      authoredCriterionBriefCount: 2,
      authoredBriefItemCount: 4,
      includedBriefItemCount: 4,
      itemsWithCriteriaCount: 2,
      acceptanceCriteriaCount: 3,
      authoredOpenQuestionCount: 3,
      includedOpenQuestionItemCount: 2,
      includedOpenQuestionCount: 3,
    });
    expect(summarizeDocxExportPreview({ scope: outlineScope, nodes, openQuestionsByNode, options: { includeBriefs: false, includeOpenQuestions: false } })).toMatchObject({
      authoredBriefItemCount: 4,
      includedBriefItemCount: 0,
      authoredOpenQuestionCount: 3,
      includedOpenQuestionItemCount: 0,
      includedOpenQuestionCount: 0,
      acceptanceCriteriaCount: 3,
    });
  });

  it('counts a criterion-only brief and renders it only when briefs are included', async () => {
    const parentId = id(50);
    const ns = [
      createNode({ id: parentId, projectId: P, position: 0n, title: 'Bare Feature', nodeType: 'Feature' }),
      createNode({ id: id(51), projectId: P, parentId, position: 0n, title: 'Only criterion', nodeType: 'AcceptanceCriterion', bodyText: 'CRITBRIEF only' }),
    ];
    const scope: ViewScope = { ...outlineScope, orderedNodeIds: [parentId] };
    const on = summarizeDocxExportPreview({ scope, nodes: ns });
    expect(on).toMatchObject({ authoredSectionBriefCount: 0, authoredCriterionBriefCount: 1, authoredBriefItemCount: 1, includedBriefItemCount: 1 });
    expect(formatExportScopeSentence(scope, ns, on)).toContain('· 1 brief ·');
    const off = summarizeDocxExportPreview({ scope, nodes: ns, options: { includeBriefs: false } });
    expect(formatExportScopeSentence(scope, ns, off)).toContain('· 0 briefs ·');

    const render = (includeBriefs: boolean) =>
      documentXml(projectDocument({
        projectId: P, projectRevision: 4, projectName: 'Counts', nodes: ns, phases: [], scope,
        generatedAt: '2026-12-13T00:00:00Z', locale: 'en-US', options: { includeBriefs },
      }));
    expect(await render(true)).toContain('CRITBRIEF only');
    const offXml = await render(false);
    expect(offXml).not.toContain('CRITBRIEF only');
    expect(offXml).toContain('Only criterion');
  });
});

describe('rendered .docx matches the preview counts (all toggle combinations)', () => {
  const combos: Array<[boolean, boolean]> = [[true, true], [true, false], [false, true], [false, false]];

  for (const [includeBriefs, includeOpenQuestions] of combos) {
    it(`includeBriefs=${includeBriefs}, includeOpenQuestions=${includeOpenQuestions}`, async () => {
      const options = { includeBriefs, includeOpenQuestions };
      const summary = summarizeDocxExportPreview({ scope: outlineScope, nodes, openQuestionsByNode, options });
      const xml = await documentXml(project(nodes, options));

      expect(occurrences(xml, 'BRIEFX')).toBe(summary.includedBriefItemCount);
      expect(occurrences(xml, 'Acceptance Criteria:')).toBe(summary.itemsWithCriteriaCount);
      expect(occurrences(xml, '☑') + occurrences(xml, '☐')).toBe(summary.acceptanceCriteriaCount);
      expect(occurrences(xml, 'Open Questions &amp; Decisions')).toBe(summary.includedOpenQuestionItemCount);
      expect(occurrences(xml, '❓') + occurrences(xml, '✅')).toBe(summary.includedOpenQuestionCount);

      const sentence = formatExportScopeSentence(outlineScope, nodes, summary);
      const briefs = summary.includedBriefItemCount;
      expect(sentence).toContain(`${briefs} brief${briefs === 1 ? '' : 's'}`);
      expect(sentence).toContain(`${summary.itemsWithCriteriaCount} items with acceptance criteria (${summary.acceptanceCriteriaCount})`);
      const qs = summary.includedOpenQuestionCount;
      expect(sentence).toContain(`${qs} open question${qs === 1 ? '' : 's'}`);

      // Deterministic: repeated runs and shuffled input give identical XML.
      expect(await documentXml(project(nodes, options))).toBe(xml);
      expect(await documentXml(project([...nodes].reverse(), options))).toBe(xml);
    });
  }
});

describe('projectFeatureOnePager options and tie-breaking', () => {
  const featureId = id(60);
  const acLow = id(61);
  const acHigh = id(62);
  const onePagerNodes: readonly Node[] = [
    createNode({ id: featureId, projectId: P, position: 0n, title: 'Solo Feature', nodeType: 'Feature', bodyText: 'Solo brief' }),
    createNode({ id: acHigh, projectId: P, parentId: featureId, position: 0n, title: 'Tied B', nodeType: 'AcceptanceCriterion', bodyText: 'Tied B brief' }),
    createNode({ id: acLow, projectId: P, parentId: featureId, position: 0n, title: 'Tied A', nodeType: 'AcceptanceCriterion' }),
  ];
  const questions = new Map([[featureId, [question(63, featureId, 'OPEN', 0n)]]]);

  function onePager(ns: readonly Node[], options?: Partial<DocxExportOptions>): DocumentProjection {
    const built = projectFeatureOnePager({
      projectId: P, projectRevision: 4, projectName: 'Counts', featureNodeId: featureId, nodes: ns, phases: [],
      unlockEdges: [], openQuestionsByNode: questions, generatedAt: '2026-12-13T00:00:00Z', locale: 'en-US', options,
    });
    if (!('projection' in built)) throw new Error(built.error);
    return built.projection;
  }

  it('includeBriefs: false clears feature and criterion briefs', () => {
    const [section] = onePager(onePagerNodes, { includeBriefs: false }).sections;
    expect(section.bodyText).toBeNull();
    expect(section.acceptanceCriteria.map((c) => c.bodyText)).toEqual([null, null]);
    expect(section.openQuestions).toHaveLength(1);
  });

  it('includeOpenQuestions: false strips the questions', () => {
    const [section] = onePager(onePagerNodes, { includeOpenQuestions: false }).sections;
    expect(section.openQuestions).toEqual([]);
    expect(section.bodyText).toBe('Solo brief');
  });

  it('breaks equal sibling positions by id, independent of input order', async () => {
    const forward = onePager(onePagerNodes);
    const reversed = onePager([...onePagerNodes].reverse());
    expect(forward.sections[0].acceptanceCriteria.map((c) => c.nodeId)).toEqual([acLow, acHigh]);
    expect(JSON.stringify(reversed)).toBe(JSON.stringify(forward));
    expect(await documentXml(reversed)).toBe(await documentXml(forward));
  });
});

describe('explicitly undefined options fall back to the defaults', () => {
  const undef = { includeBriefs: undefined, includeOpenQuestions: undefined };

  it('resolveDocxExportOptions / applyDocxOptionsToPreview / summarizeDocxExportPreview', () => {
    expect(resolveDocxExportOptions(undef)).toEqual({ includeBriefs: true, includeOpenQuestions: true });
    expect(resolveDocxExportOptions({ includeBriefs: false, includeOpenQuestions: undefined })).toEqual({ includeBriefs: false, includeOpenQuestions: true });
    const authored = summarizeDocxExportCounts({ scope: outlineScope, nodes, openQuestionsByNode });
    expect(applyDocxOptionsToPreview(authored, undef)).toEqual(applyDocxOptionsToPreview(authored));
    expect(summarizeDocxExportPreview({ scope: outlineScope, nodes, openQuestionsByNode, options: undef })).toMatchObject({
      includedBriefItemCount: 4,
      includedOpenQuestionCount: 3,
    });
    expect(applyDocxOptionsToPreview(authored, { includeBriefs: false, includeOpenQuestions: false })).toMatchObject({
      includedBriefItemCount: 0,
      includedOpenQuestionCount: 0,
    });
  });

  it('projectFeatureOnePager', () => {
    const featureId = id(70);
    const ns = [
      createNode({ id: featureId, projectId: P, position: 0n, title: 'F', nodeType: 'Feature', bodyText: 'F brief' }),
      createNode({ id: id(71), projectId: P, parentId: featureId, position: 0n, title: 'C', nodeType: 'AcceptanceCriterion', bodyText: 'C brief' }),
    ];
    const build = (options: Partial<DocxExportOptions>) => {
      const built = projectFeatureOnePager({
        projectId: P, projectRevision: 4, projectName: 'Counts', featureNodeId: featureId, nodes: ns, phases: [], unlockEdges: [],
        openQuestionsByNode: new Map([[featureId, [question(72, featureId, 'OPEN', 0n)]]]),
        generatedAt: '2026-12-13T00:00:00Z', locale: 'en-US', options,
      });
      if (!('projection' in built)) throw new Error(built.error);
      return built.projection.sections[0];
    };
    const on = build(undef);
    expect(on.bodyText).toBe('F brief');
    expect(on.acceptanceCriteria[0].bodyText).toBe('C brief');
    expect(on.openQuestions).toHaveLength(1);
    const off = build({ includeBriefs: false, includeOpenQuestions: false });
    expect(off.bodyText).toBeNull();
    expect(off.acceptanceCriteria[0].bodyText).toBeNull();
    expect(off.openQuestions).toEqual([]);
  });
});

describe('XML 1.0 forbidden characters never reach word/document.xml', () => {
  // Independent XML 1.0 `Char` production check (Section 2.2), code point by code point.
  function forbiddenXmlChars(xml: string): number[] {
    const bad: number[] = [];
    for (let i = 0; i < xml.length; i++) {
      const c = xml.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff) {
        const next = xml.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) { i++; continue; }
        bad.push(c);
        continue;
      }
      if (c >= 0xdc00 && c <= 0xdfff) { bad.push(c); continue; }
      const ok = c === 0x9 || c === 0xa || c === 0xd || (c >= 0x20 && c <= 0xd7ff) || (c >= 0xe000 && c <= 0xfffd);
      if (!ok) bad.push(c);
    }
    return bad;
  }

  const featureId = id(80);
  const acId = id(81);
  const ctlOnlyId = id(82);
  const ns: readonly Node[] = [
    createNode({ id: featureId, projectId: P, position: 0n, title: 'Ctl Feature', nodeType: 'Feature', bodyText: 'Readable feature brief' }),
    createNode({ id: acId, projectId: P, parentId: featureId, position: 0n, title: 'Crit\u0001 title 🚀', nodeType: 'AcceptanceCriterion', bodyText: 'Crit\u0001 body café\t\nnext' }),
    createNode({ id: ctlOnlyId, projectId: P, position: 1n, title: 'Ctl Only', nodeType: 'Feature', bodyText: '\u0001' }),
  ];
  const q: NodeOpenQuestion = Object.freeze({
    ...question(83, featureId, 'DECIDED', 0n),
    questionText: 'Ask\u0001 me\u001f now',
    decisionText: 'Decided\u0001 yes\u001f ✅',
  });
  const qs = new Map([[featureId, [q]]]);
  const scope: ViewScope = { ...outlineScope, orderedNodeIds: [featureId, ctlOnlyId] };

  function assertClean(xml: string): void {
    expect(forbiddenXmlChars(xml)).toEqual([]);
    expect(xml).toContain('Crit title 🚀');
    expect(xml).toContain('Crit body café');
    expect(xml).toContain('Ask me now');
    expect(xml).toContain('Decided yes ✅');
  }

  it('projectDocument output is valid XML and preview counts match', async () => {
    const summary = summarizeDocxExportPreview({ scope, nodes: ns, openQuestionsByNode: qs });
    expect(summary.authoredBriefItemCount).toBe(2);
    expect(summary.includedBriefItemCount).toBe(2);
    const projection = projectDocument({
      projectId: P, projectRevision: 4, projectName: 'Counts', nodes: ns, phases: [], scope,
      generatedAt: '2026-12-13T00:00:00Z', locale: 'en-US', openQuestionsByNode: qs,
    });
    expect(projection.sections.find((s) => s.nodeId === ctlOnlyId)?.bodyText).toBeNull();
    const xml = await documentXml(projection);
    assertClean(xml);
    expect(xml).toContain('Readable feature brief');
    expect(summary.includedOpenQuestionCount).toBe(1);
    expect(occurrences(xml, 'Open Questions &amp; Decisions')).toBe(summary.includedOpenQuestionItemCount);
  });

  it('projectFeatureOnePager output is valid XML', async () => {
    const built = projectFeatureOnePager({
      projectId: P, projectRevision: 4, projectName: 'Counts\u0001', featureNodeId: featureId, nodes: ns, phases: [],
      unlockEdges: [], openQuestionsByNode: qs, generatedAt: '2026-12-13T00:00:00Z', locale: 'en-US',
    });
    if (!('projection' in built)) throw new Error(built.error);
    assertClean(await documentXml(built.projection));
  });
});

/* ── Forecast summary scope + Word projection (FP-68a77f18) ───────────────── */

describe('resolveForecastSummaryScope', () => {
  const FP = id(900);
  const THEME_X = id(901);
  const THEME_Y = id(902);
  const F1 = id(903);
  const F2 = id(904);
  const F3 = id(905);
  const REMOVED = id(906);
  const RETYPED = id(907);

  const forecastNodes: readonly Node[] = [
    createNode({ id: THEME_X, projectId: FP, position: 0n, title: 'Alpha Theme', nodeType: 'Theme' }),
    createNode({ id: THEME_Y, projectId: FP, position: 1n, title: 'Beta Theme', nodeType: 'Theme' }),
    createNode({ id: F1, projectId: FP, parentId: THEME_X, position: 0n, title: 'Feature One', nodeType: 'Feature', effortPoints: 10 }),
    createNode({ id: F2, projectId: FP, parentId: THEME_X, position: 1n, title: 'Feature Two', nodeType: 'Feature', effortPoints: 10 }),
    createNode({ id: F3, projectId: FP, parentId: THEME_Y, position: 0n, title: 'Feature Three', nodeType: 'Feature', effortPoints: 30 }),
    // A node that was retyped after selection: no longer a Feature.
    createNode({ id: RETYPED, projectId: FP, parentId: THEME_Y, position: 1n, title: 'Retyped Component', nodeType: 'Component', effortPoints: 5 }),
  ];

  function timeline(featureId: string, startSprint: number, finishSprint: number, extra?: Partial<NonNullable<ForecastResult['allocation']>['timelines'][number]>) {
    return {
      featureId,
      estimate: 10,
      isMilestone: false,
      startOffset: { numerator: 0, denominator: 1 },
      finishOffset: { numerator: 1, denominator: 1 },
      startSprintOrdinal: startSprint,
      completionSprintOrdinal: finishSprint,
      startDate: '2026-09-07',
      completionDate: '2026-09-20',
      parallelGroupIndex: null,
      ...extra,
    };
  }

  function forecastResult(overrides: Partial<ForecastResult> = {}): ForecastResult {
    return {
      state: 'conditional',
      projectId: FP,
      projectRevision: 7,
      policyVersion: 'shared-capacity-v1',
      materialFingerprint: 'fp',
      coverage: { selectedCount: 3, estimatedCount: 2, ratio: { numerator: 2, denominator: 3 } },
      totalKnownPoints: 50,
      arithmetic: {
        totalPoints: 50,
        pointsPerSprint: 10,
        requiredSprints: { numerator: 5, denominator: 1 },
        occupiedSprints: 3,
        completionSprint: 12,
        completionDate: '2026-10-18',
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
      issues: [],
      allocation: {
        timelines: [
          timeline(F1, 10, 10),
          timeline(F2, 11, 11),
          timeline(F3, 12, 12),
        ],
        events: [],
      },
      ...overrides,
    };
  }

  function plan(overrides: { selected?: readonly string[]; blocked?: readonly string[] } = {}) {
    return createForecastPlan({
      projectId: FP,
      selectedFeatureIds: overrides.selected ?? [F1, F2, F3],
      blockedFeatureIds: overrides.blocked ?? [F2],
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
  }

  it('derives ordered ids, shipping milestones, blockers and unestimated count verbatim', () => {
    const scope = resolveForecastSummaryScope({
      projectId: FP,
      projectRevision: 7,
      nodes: forecastNodes,
      plan: plan(),
      result: forecastResult(),
    });
    expect(scope.kind).toBe('ForecastSummary');
    expect(scope.orderedNodeIds).toEqual([F1, F2, F3]);
    expect(scope.milestones.map((m) => m.sprint)).toEqual([10, 11, 12]);
    expect(scope.milestones.every((m) => m.ships)).toBe(true);
    // Milestone labels come from the Theme ancestor walk over the settled nodes.
    expect(scope.milestones[0].label).toBe('Alpha Theme');
    expect(scope.milestones[2].label).toBe('Beta Theme');
    expect(scope.blockedItemIds).toEqual([F2]);
    expect(scope.blockedItemTitles).toEqual(['Feature Two']);
    // coverage: 3 selected, 2 estimated → 1 unestimated, carried through verbatim.
    expect(scope.unestimatedCount).toBe(1);
    expect(Object.isFrozen(scope)).toBe(true);
  });

  it('resolves milestone group labels from the settled nodes after an ancestor rename or reparent', () => {
    const renamed = forecastNodes.map((n) => (n.id === THEME_X ? { ...n, title: 'Renamed Theme' } : n));
    const scope = resolveForecastSummaryScope({
      projectId: FP,
      projectRevision: 7,
      nodes: renamed,
      plan: plan(),
      result: forecastResult(),
    });
    expect(scope.milestones[0].label).toBe('Renamed Theme');

    // Reparent F3 under Alpha Theme: the settled nodes drive the label.
    const reparented = forecastNodes.map((n) => (n.id === F3 ? { ...n, parentId: THEME_X } : n));
    const after = resolveForecastSummaryScope({
      projectId: FP,
      projectRevision: 7,
      nodes: reparented,
      plan: plan(),
      result: forecastResult(),
    });
    expect(after.milestones[2].label).toBe('Renamed Theme'.replace('Renamed Theme', 'Alpha Theme'));

    // A parent cycle must not hang the ancestor walk.
    const cyclic = [
      { ...createNode({ id: THEME_X, projectId: FP, position: 0n, title: 'Loop A', nodeType: 'Theme' }), parentId: id(999) },
      { ...createNode({ id: F1, projectId: FP, position: 1n, title: 'Feature One', nodeType: 'Feature', effortPoints: 10 }), parentId: THEME_X },
    ];
    const safe = resolveForecastSummaryScope({
      projectId: FP,
      projectRevision: 7,
      nodes: cyclic,
      plan: plan({ selected: [F1], blocked: [] }),
      result: forecastResult({
        state: 'ready',
        allocation: { timelines: [timeline(F1, 10, 10)], events: [] },
      }),
    });
    expect(safe.orderedNodeIds).toEqual([F1]);
  });

  it('drops removed, retyped and delivered blockers while keeping them in the ranked schedule', () => {
    const delivered = id(908);
    const nodesWithDelivered: readonly Node[] = [
      ...forecastNodes,
      createNode({
        id: delivered,
        projectId: FP,
        parentId: THEME_Y,
        position: 2n,
        title: 'Delivered Feature',
        nodeType: 'Feature',
        effortPoints: 5,
        deliveryStatus: 'delivered',
      }),
    ];
    const scope = resolveForecastSummaryScope({
      projectId: FP,
      projectRevision: 7,
      nodes: nodesWithDelivered,
      plan: plan({
        selected: [F1, REMOVED, RETYPED, delivered],
        blocked: [F1, REMOVED, RETYPED, delivered],
      }),
      result: forecastResult({
        coverage: { selectedCount: 4, estimatedCount: 2, ratio: { numerator: 1, denominator: 2 } },
        allocation: {
          timelines: [
            timeline(F1, 10, 10),
            timeline(REMOVED, 10, 10),
            timeline(RETYPED, 10, 10),
            timeline(delivered, 10, 10),
          ],
          events: [],
        },
      }),
    });
    expect(scope.blockedItemIds).toEqual([F1]);
    expect(scope.blockedItemTitles).toEqual(['Feature One']);
    // Every selected reference stays in the ordered scope for the ranked table.
    expect(scope.orderedNodeIds).toEqual([F1, REMOVED, RETYPED, delivered]);
  });
});

/* ── Saved scenarios in the Forecast summary scope (FP-f3f484c5) ───────────── */

const SC_PROJECT_A = id(930);
const SC_PROJECT_B = id(931);
const SC_THEME = id(932);
const SC_F1 = id(933);
const SC_F2 = id(934);

const scNodes: readonly Node[] = [
  createNode({ id: SC_THEME, projectId: SC_PROJECT_A, position: 0n, title: 'Scenario Theme', nodeType: 'Theme' }),
  createNode({
    id: SC_F1,
    projectId: SC_PROJECT_A,
    parentId: SC_THEME,
    position: 0n,
    title: 'Checkout Flow',
    nodeType: 'Feature',
    effortPoints: 10,
  }),
  createNode({
    id: SC_F2,
    projectId: SC_PROJECT_A,
    parentId: SC_THEME,
    position: 1n,
    title: 'Refunds',
    nodeType: 'Feature',
    effortPoints: 10,
  }),
];

const scPlan = createForecastPlan({
  projectId: SC_PROJECT_A,
  selectedFeatureIds: [SC_F1, SC_F2],
  blockedFeatureIds: [],
  planningLevel: 'Feature',
  configuration: {
    pointsPerSprint: 10,
    sprintLengthDays: 14,
    cadence: 'fixed-contiguous',
    startSprintOrdinal: 1,
    startDate: '2026-09-07',
  },
  policyVersion: 'shared-capacity-v1',
  parallelGroups: [],
});

function scResult(overrides: Partial<ForecastResult> = {}): ForecastResult {
  return {
    state: 'ready',
    projectId: SC_PROJECT_A,
    projectRevision: 4,
    policyVersion: 'shared-capacity-v1',
    materialFingerprint: 'fp',
    coverage: { selectedCount: 2, estimatedCount: 2, ratio: { numerator: 1, denominator: 1 } },
    totalKnownPoints: 20,
    arithmetic: {
      totalPoints: 20,
      pointsPerSprint: 10,
      requiredSprints: { numerator: 2, denominator: 1 },
      occupiedSprints: 2,
      completionSprint: 2,
      completionDate: '2026-09-20',
      sprintLengthDays: 14,
      startSprintOrdinal: 1,
      startDate: '2026-09-07',
    },
    assumptions: {
      policyVersion: 'shared-capacity-v1',
      cadence: 'fixed-contiguous',
      groupingPremise: 'sequential-only',
      rounding: 'ceil-once',
    },
    issues: [],
    allocation: {
      timelines: [
        {
          featureId: SC_F1,
          estimate: 10,
          isMilestone: false,
          startOffset: { numerator: 0, denominator: 1 },
          finishOffset: { numerator: 1, denominator: 1 },
          startSprintOrdinal: 1,
          completionSprintOrdinal: 1,
          startDate: '2026-09-07',
          completionDate: '2026-09-20',
          parallelGroupIndex: null,
        },
        {
          featureId: SC_F2,
          estimate: 10,
          isMilestone: false,
          startOffset: { numerator: 1, denominator: 1 },
          finishOffset: { numerator: 2, denominator: 1 },
          startSprintOrdinal: 2,
          completionSprintOrdinal: 2,
          startDate: '2026-09-21',
          completionDate: '2026-10-04',
          parallelGroupIndex: null,
        },
      ],
      events: [],
    },
    ...overrides,
  };
}

function scInputs(projectId = SC_PROJECT_A): ForecastInputs {
  return {
    projectId,
    projectRevision: 4,
    policyVersion: 'shared-capacity-v1',
    selectedFeatureIds: [SC_F1, SC_F2],
    estimates: { [SC_F1]: 10, [SC_F2]: 10 },
    pointsPerSprint: 10,
    sprintLengthDays: 14,
    startSprintOrdinal: 1,
    startDate: '2026-09-07',
    parallelGroups: [],
    blockedFeatureIds: [],
  };
}

function scScenario(
  scenarioId: string,
  overrides: Partial<PersistedForecastScenario> = {},
): PersistedForecastScenario {
  return {
    scenarioId,
    projectId: SC_PROJECT_A,
    label: 'Faster team',
    baselineRevision: 4,
    baselineFingerprint: 'baseline-fp',
    policyVersion: 'shared-capacity-v1',
    createdAtISO: '2026-09-01T00:00:00Z',
    baseline: {
      planningLevel: 'Feature',
      orderedScope: [SC_F1, SC_F2],
      configuration: {
        pointsPerSprint: 10,
        sprintLengthDays: 14,
        cadence: 'fixed-contiguous',
        startSprintOrdinal: 1,
        startDate: '2026-09-07',
      },
      parallelGroups: [],
      blockedFeatureIds: [],
      factMap: {
        [SC_F1]: { effortPoints: 10, nodeType: 'Feature', projectId: SC_PROJECT_A, ancestorIds: [SC_THEME] },
        [SC_F2]: { effortPoints: 10, nodeType: 'Feature', projectId: SC_PROJECT_A, ancestorIds: [SC_THEME] },
      },
    },
    patch: { pointsPerSprint: 20 },
    ...overrides,
  };
}

function scComparison(overrides: Partial<ForecastComparison> = {}): ForecastComparison {
  return {
    causes: [],
    changedDimensions: { date: false, sequence: false, coverage: false, validity: false },
    sameCompletion: false,
    ...overrides,
  };
}

function scEvaluation(
  overrides: Partial<Extract<ScenarioEvaluation, { ok: true }>> = {},
): ScenarioEvaluation {
  return {
    ok: true,
    baselineInputs: scInputs(),
    variantInputs: scInputs(),
    baselineResult: scResult(),
    variantResult: scResult(),
    comparison: scComparison(),
    groupCleanups: [],
    assignmentCleanups: [],
    ...overrides,
  };
}

function scFailedEvaluation(
  issues: readonly unknown[] = [{ code: 'UNCAPTURED_FEATURE', featureId: SC_F2 }],
): ScenarioEvaluation {
  return { ok: false, issues } as ScenarioEvaluation;
}

function scScope(
  scenarios: readonly PersistedForecastScenario[],
  evaluations: ReadonlyMap<string, SettledScenarioEvaluation>,
  projectId = SC_PROJECT_A,
) {
  return resolveForecastSummaryScope({
    projectId,
    projectRevision: 4,
    nodes: scNodes,
    plan: scPlan,
    result: scResult(),
    scenarios,
    scenarioEvaluations: evaluations,
  });
}

const scBound = (scenario: PersistedForecastScenario, evaluation: ScenarioEvaluation) =>
  [scenario.scenarioId, bindSettledScenarioEvaluation(scenario, evaluation)] as const;

describe('resolveForecastSummaryScope – saved scenarios', () => {
  it('projects settled same-project scenarios in persisted order as frozen summary rows', () => {
    const readyScenario = scScenario(id(940), { label: 'Ready capacity override' });
    const sameCompletionScenario = scScenario(id(941), {
      label: 'Same completion',
      baseline: scScenario(id(941)).baseline,
      patch: { orderedScope: [SC_F2, SC_F1] },
    });
    const cleanupScenario = scScenario(id(942), { label: 'Cleanups', policyVersion: 'staffed-capacity-v1' });
    const withheldScenario = scScenario(id(943), { label: 'Withheld variant', patch: { pointOverrides: { [SC_F2]: 5 } } });
    const invalidScenario = scScenario(id(944), { label: 'Invalid scenario' });

    const readyEvaluation = scEvaluation({
      variantResult: scResult({
        arithmetic: { ...scResult().arithmetic!, completionSprint: 1, completionDate: '2026-09-20' },
      }),
      comparison: scComparison({
        causes: [
          Object.freeze({ kind: 'CapacityChanged' as const, field: 'capacity' as const, before: 10, after: 20 }),
        ],
        changedDimensions: { date: true, sequence: false, coverage: false, validity: false },
      }),
    });
    const sameCompletionEvaluation = scEvaluation({
      comparison: scComparison({
        causes: [
          Object.freeze({
            kind: 'OrderChanged' as const,
            field: 'order' as const,
            before: [SC_F1, SC_F2],
            after: [SC_F2, SC_F1],
          }),
        ],
        changedDimensions: { date: false, sequence: true, coverage: false, validity: false },
        sameCompletion: true,
      }),
    });
    const cleanupEvaluation = scEvaluation({
      groupCleanups: [{ keptFeatureIds: [SC_F1], removedFeatureIds: [SC_F2], dissolved: true }],
      assignmentCleanups: [{ featureId: SC_F2, removedPersonIds: ['p1'], reason: 'scope-removed' }],
      variantResult: scResult({ state: 'incomplete', arithmetic: null, allocation: null }),
    });
    const withheldEvaluation = scEvaluation({
      variantResult: scResult({ state: 'incomplete', arithmetic: null, allocation: null }),
      comparison: scComparison(),
    });
    const invalidEvaluation = scFailedEvaluation([{ code: 'UNCAPTURED_FEATURE', featureId: SC_F2 }]);

    const scenarios = [
      readyScenario,
      sameCompletionScenario,
      cleanupScenario,
      withheldScenario,
      invalidScenario,
    ];
    const evaluations = new Map<string, SettledScenarioEvaluation>([
      scBound(readyScenario, readyEvaluation),
      scBound(sameCompletionScenario, sameCompletionEvaluation),
      scBound(cleanupScenario, cleanupEvaluation),
      scBound(withheldScenario, withheldEvaluation),
      scBound(invalidScenario, invalidEvaluation),
    ]);

    const scope = scScope(scenarios, evaluations);
    const saved = scope.savedScenarios;
    expect(saved).toBeDefined();
    expect(saved).toHaveLength(5);
    expect(Object.isFrozen(saved)).toBe(true);
    expect(saved!.every((row) => Object.isFrozen(row))).toBe(true);
    expect(saved!.map((row) => row.label)).toEqual([
      'Ready capacity override',
      'Same completion',
      'Cleanups',
      'Withheld variant',
      'Invalid scenario',
    ]);
    expect(saved!.map((row) => row.scenarioId)).toEqual(scenarios.map((s) => s.scenarioId));

    const [ready, sameCompletion, cleanup, withheld, invalid] = saved!;

    expect(ready).toEqual({
      scenarioId: readyScenario.scenarioId,
      label: 'Ready capacity override',
      baselineRevision: 4,
      planningLevel: 'Feature',
      policyVersion: 'shared-capacity-v1',
      evaluationOk: true,
      baselineCompletion: 'Sprint 2 (2026-09-20)',
      variantCompletion: 'Sprint 1 (2026-09-20)',
      comparisonSummary: 'Capacity: 10 → 20 pts/sprint',
      statusSummary: 'Ready · 2 / 2 estimated (20 pts)',
    });

    expect(sameCompletion.comparisonSummary).toBe(
      'Same completion · feature timing changed; Priority order changed',
    );
    expect(sameCompletion.baselineCompletion).toBe('Sprint 2 (2026-09-20)');

    expect(cleanup.evaluationOk).toBe(true);
    expect(cleanup.policyVersion).toBe('staffed-capacity-v1');
    expect(cleanup.variantCompletion).toBe('Withheld');
    expect(cleanup.comparisonSummary).toBe('No material change');
    expect(cleanup.statusSummary).toBe(
      'Incomplete · 2 / 2 estimated (20 pts) · 1 group cleanup · 1 assignment cleanup',
    );

    expect(withheld.evaluationOk).toBe(true);
    expect(withheld.variantCompletion).toBe('Withheld');

    expect(invalid).toEqual({
      scenarioId: invalidScenario.scenarioId,
      label: 'Invalid scenario',
      baselineRevision: 4,
      planningLevel: 'Feature',
      policyVersion: 'shared-capacity-v1',
      evaluationOk: false,
      baselineCompletion: 'Unavailable',
      variantCompletion: 'Unavailable',
      comparisonSummary: 'Cannot evaluate: UNCAPTURED_FEATURE',
      statusSummary: 'Invalid scenario',
    });
  });

  it('omits savedScenarios when unsettled, duplicate, or cross-project scenarios are filtered out', () => {
    const unsettled = scScenario(id(950), { label: 'Unsettled' });
    const duplicate = scScenario(id(951), { label: 'First wins' });
    const duplicateLater = scScenario(id(951), { label: 'Ignored duplicate' });
    const foreign = scScenario(id(952), { label: 'Other project', projectId: SC_PROJECT_B });

    const evaluations = new Map<string, SettledScenarioEvaluation>([
      scBound(duplicate, scEvaluation()),
      scBound(foreign, scEvaluation()),
    ]);

    const scope = scScope([unsettled, duplicate, duplicateLater, foreign], evaluations, SC_PROJECT_A);
    expect(scope.savedScenarios?.map((r) => r.label)).toEqual(['First wins']);

    // Nothing settles at all -> the field is omitted entirely.
    const none = scScope([unsettled, foreign], new Map(), SC_PROJECT_A);
    expect(none.savedScenarios).toBeUndefined();
    expect('savedScenarios' in none).toBe(false);
  });

  it('excludes an evaluation left over from a same-ID scenario replacement until it is rebound', () => {
    const original = scScenario(id(960), { label: 'Original patch', patch: { pointsPerSprint: 20 } });
    const staleEvaluation = scEvaluation();
    const evaluations = new Map<string, SettledScenarioEvaluation>([
      scBound(original, staleEvaluation),
    ]);

    // A replaced scenario with the same id but a different patch.
    const replaced = scScenario(id(960), { label: 'Original patch', patch: { pointsPerSprint: 30 } });
    const pending = scScope([replaced], evaluations);
    expect(pending.savedScenarios).toBeUndefined();

    // A different baseline fingerprint also invalidates the binding.
    const refingerprinted = scScenario(id(960), { label: 'Original patch', baselineFingerprint: 'other-fp' });
    expect(scScope([refingerprinted], evaluations).savedScenarios).toBeUndefined();

    // A relabel likewise invalidates the binding.
    const relabelled = scScenario(id(960), { label: 'Edited label' });
    expect(scScope([relabelled], evaluations).savedScenarios).toBeUndefined();

    // Once reconciliation rebinds the evaluation to the replacement, it settles.
    const rebound = new Map<string, SettledScenarioEvaluation>([
      scBound(replaced, scEvaluation({
        comparison: scComparison({
          causes: [
            Object.freeze({ kind: 'CapacityChanged' as const, field: 'capacity' as const, before: 10, after: 30 }),
          ],
          changedDimensions: { date: true, sequence: false, coverage: false, validity: false },
        }),
      })),
    ]);
    const settled = scScope([replaced], rebound);
    expect(settled.savedScenarios?.map((r) => r.comparisonSummary)).toEqual(['Capacity: 10 → 30 pts/sprint']);
  });

  it('excludes a stale failed evaluation from a prior project even when the id matches', () => {
    const projectAScenario = scScenario(id(970), { label: 'Project A scenario' });
    const failed = scFailedEvaluation([{ code: 'NOT_A_FEATURE', featureId: SC_F2 }]);
    const evaluations = new Map<string, SettledScenarioEvaluation>([
      scBound(projectAScenario, failed),
    ]);

    // Resolving Project B while the failed (project-less) evaluation is still bound to the
    // Project A scenario content key must exclude it.
    const scopeB = resolveForecastSummaryScope({
      projectId: SC_PROJECT_B,
      projectRevision: 4,
      nodes: [],
      plan: createForecastPlan({ projectId: SC_PROJECT_B, planningLevel: 'Feature' }),
      result: scResult({ projectId: SC_PROJECT_B }),
      scenarios: [scScenario(id(970), { label: 'Project B scenario', projectId: SC_PROJECT_B })],
      scenarioEvaluations: evaluations,
    });
    expect(scopeB.savedScenarios).toBeUndefined();

    // A project A scenario itself is excluded from Project B's scope.
    expect(scScope([projectAScenario], evaluations, SC_PROJECT_B).savedScenarios).toBeUndefined();
  });

  it('never substitutes live node titles into saved-scenario comparison summaries', () => {
    const scenario = scScenario(id(980), { label: 'Rename-proof' });
    const evaluation = scEvaluation({
      comparison: scComparison({
        causes: [
          Object.freeze({
            kind: 'EstimateIncreased' as const,
            field: 'estimate' as const,
            featureId: SC_F1,
            before: 10,
            after: 20,
          }),
          Object.freeze({
            kind: 'AssignmentChanged' as const,
            field: 'assignment' as const,
            featureId: SC_F2,
            before: [],
            after: ['Ada Lovelace'],
          }),
        ],
        changedDimensions: { date: true, sequence: false, coverage: true, validity: false },
      }),
    });

    const scope = scScope([scenario], new Map([scBound(scenario, evaluation)]));
    const summary = scope.savedScenarios![0].comparisonSummary;
    expect(summary).toBe(
      `Estimate (…${SC_F1.slice(-6)}): 10 → 20 pts; Assignment (…${SC_F2.slice(-6)}): unassigned → Ada Lovelace`,
    );
    expect(summary).not.toContain('Checkout Flow');
    expect(summary).not.toContain('Refunds');
    expect(summary).toContain(SC_F1.slice(-6));
  });
});

describe('resolveForecastViewExport', () => {
  const FP = id(900);
  const F1 = id(903);
  const THEME_X = id(901);

  const forecastPlan = createForecastPlan({
    projectId: FP,
    selectedFeatureIds: [F1],
    blockedFeatureIds: [],
    planningLevel: 'Feature',
    configuration: {
      pointsPerSprint: 10,
      sprintLengthDays: 14,
      cadence: 'fixed-contiguous',
      startSprintOrdinal: 1,
      startDate: '2026-09-07',
    },
    policyVersion: 'shared-capacity-v1',
    parallelGroups: [],
  });

  const forecastNodes: readonly Node[] = [
    createNode({ id: THEME_X, projectId: FP, position: 0n, title: 'Theme', nodeType: 'Theme' }),
    createNode({ id: F1, projectId: FP, parentId: THEME_X, position: 0n, title: 'Feature One', nodeType: 'Feature', effortPoints: 10 }),
  ];

  const settledResult: ForecastResult = {
    state: 'ready',
    projectId: FP,
    projectRevision: 9,
    policyVersion: 'shared-capacity-v1',
    materialFingerprint: 'fp',
    coverage: { selectedCount: 1, estimatedCount: 1, ratio: { numerator: 1, denominator: 1 } },
    totalKnownPoints: 10,
    arithmetic: {
      totalPoints: 10,
      pointsPerSprint: 10,
      requiredSprints: { numerator: 1, denominator: 1 },
      occupiedSprints: 1,
      completionSprint: 1,
      completionDate: '2026-09-20',
      sprintLengthDays: 14,
      startSprintOrdinal: 1,
      startDate: '2026-09-07',
    },
    assumptions: {
      policyVersion: 'shared-capacity-v1',
      cadence: 'fixed-contiguous',
      groupingPremise: 'sequential-only',
      rounding: 'ceil-once',
    },
    issues: [],
    allocation: {
      timelines: [
        {
          featureId: F1,
          estimate: 10,
          isMilestone: false,
          startOffset: { numerator: 0, denominator: 1 },
          finishOffset: { numerator: 1, denominator: 1 },
          startSprintOrdinal: 1,
          completionSprintOrdinal: 1,
          startDate: '2026-09-07',
          completionDate: '2026-09-20',
          parallelGroupIndex: null,
        },
      ],
      events: [],
    },
  };

  const base = {
    projectId: FP,
    projectRevision: 9,
    nodes: forecastNodes,
    plan: forecastPlan,
    result: settledResult,
    pending: false,
    error: null,
  } as const;

  it('blocks while the forecast is pending, errored, missing or stale', () => {
    expect(resolveForecastViewExport({ ...base, pending: true })).toEqual({
      ok: false,
      cause: 'The forecast is still updating. Try again in a moment.',
    });
    expect(resolveForecastViewExport({ ...base, error: 'analysis failed' })).toEqual({
      ok: false,
      cause: 'analysis failed',
    });
    expect(resolveForecastViewExport({ ...base, result: null })).toEqual({
      ok: false,
      cause: 'The forecast has not settled for the current revision. Try again in a moment.',
    });
    expect(
      resolveForecastViewExport({ ...base, result: { ...settledResult, projectRevision: 8 } }),
    ).toEqual({
      ok: false,
      cause: 'The forecast has not settled for the current revision. Try again in a moment.',
    });
    expect(
      resolveForecastViewExport({ ...base, result: { ...settledResult, projectId: id(998) } }),
    ).toEqual({
      ok: false,
      cause: 'The forecast has not settled for the current revision. Try again in a moment.',
    });
    expect(
      resolveForecastViewExport({
        ...base,
        plan: createForecastPlan({ projectId: id(997), planningLevel: 'Feature' }),
      }),
    ).toEqual({ ok: false, cause: 'The forecast plan does not match the active project.' });
  });

  it('falls back to an empty plan when the plan is null and the result is settled', () => {
    const resolved = resolveForecastViewExport({ ...base, plan: null });
    if (!resolved.ok) throw new Error(resolved.cause);
    expect(resolved.scope.orderedNodeIds).toEqual([]);
    expect(resolved.scope.plan.selectedFeatureIds).toEqual([]);
    expect(resolved.scope.milestones).toEqual([]);
    expect(resolved.scope.blockedItemIds).toEqual([]);
  });

  it('returns the resolved scope when the forecast is settled at the captured revision', () => {
    const resolved = resolveForecastViewExport(base);
    if (!resolved.ok) throw new Error(resolved.cause);
    expect(resolved.scope.kind).toBe('ForecastSummary');
    expect(resolved.scope.orderedNodeIds).toEqual([F1]);
    expect(resolved.scope.milestones[0].label).toBe('Theme');
    expect(resolved.scope.unestimatedCount).toBe(0);
  });

  it('forwards scenarios and content-key-matched evaluations into scope.savedScenarios', () => {
    const scenario = {
      scenarioId: '019ffe20-0000-7000-8000-000000009999',
      projectId: FP,
      label: 'More capacity',
      baselineRevision: 9,
      baselineFingerprint: 'baseline-fp',
      policyVersion: 'shared-capacity-v1',
      createdAtISO: '2026-09-01T00:00:00Z',
      baseline: {
        planningLevel: 'Feature',
        orderedScope: [F1],
        configuration: {
          pointsPerSprint: 10,
          sprintLengthDays: 14,
          cadence: 'fixed-contiguous',
          startSprintOrdinal: 1,
          startDate: '2026-09-07',
        },
        parallelGroups: [],
        blockedFeatureIds: [],
        factMap: {
          [F1]: { effortPoints: 10, nodeType: 'Feature', projectId: FP, ancestorIds: [] },
        },
      },
      patch: { pointsPerSprint: 20 },
    } as unknown as PersistedForecastScenario;

    const evaluation = {
      ok: true,
      baselineInputs: {
        projectId: FP,
        projectRevision: 9,
        policyVersion: 'shared-capacity-v1',
        selectedFeatureIds: [F1],
        estimates: { [F1]: 10 },
        pointsPerSprint: 10,
        sprintLengthDays: 14,
        startSprintOrdinal: 1,
        startDate: '2026-09-07',
        parallelGroups: [],
        blockedFeatureIds: [],
      },
      variantInputs: {
        projectId: FP,
        projectRevision: 9,
        policyVersion: 'shared-capacity-v1',
        selectedFeatureIds: [F1],
        estimates: { [F1]: 10 },
        pointsPerSprint: 20,
        sprintLengthDays: 14,
        startSprintOrdinal: 1,
        startDate: '2026-09-07',
        parallelGroups: [],
        blockedFeatureIds: [],
      },
      baselineResult: settledResult,
      variantResult: settledResult,
      comparison: {
        causes: [
          Object.freeze({
            kind: 'CapacityChanged' as const,
            field: 'capacity' as const,
            before: 10,
            after: 20,
          }),
        ],
        changedDimensions: { date: false, sequence: false, coverage: false, validity: false },
        sameCompletion: false,
      },
      groupCleanups: [],
      assignmentCleanups: [],
    } as unknown as ScenarioEvaluation;

    const settled = new Map<string, SettledScenarioEvaluation>([
      [scenario.scenarioId, bindSettledScenarioEvaluation(scenario, evaluation)],
    ]);

    const resolved = resolveForecastViewExport({
      ...base,
      scenarios: [scenario],
      scenarioEvaluations: settled,
    });
    if (!resolved.ok) throw new Error(resolved.cause);
    expect(resolved.scope.savedScenarios?.map((row) => row.label)).toEqual(['More capacity']);
    expect(resolved.scope.savedScenarios?.[0].comparisonSummary).toBe('Capacity: 10 → 20 pts/sprint');

    // A stale binding (content key no longer matches the scenario) is excluded.
    const staleScenario = { ...scenario, patch: { pointsPerSprint: 40 } };
    const stale = resolveForecastViewExport({
      ...base,
      scenarios: [staleScenario],
      scenarioEvaluations: settled,
    });
    if (!stale.ok) throw new Error(stale.cause);
    expect(stale.scope.savedScenarios).toBeUndefined();
  });
});

describe('projectForecastSummaryDocument / projectExportDocument', () => {
  const FP = id(920);
  const THEME_X = id(921);
  const F1 = id(922);
  const F2 = id(923);
  const MISSING = id(924);

  const forecastNodes: readonly Node[] = [
    createNode({ id: THEME_X, projectId: FP, position: 0n, title: 'Ctl\u0001 Theme', nodeType: 'Theme' }),
    createNode({ id: F1, projectId: FP, parentId: THEME_X, position: 0n, title: 'Feature\u0001 One', nodeType: 'Feature', effortPoints: 10 }),
    createNode({ id: F2, projectId: FP, parentId: THEME_X, position: 1n, title: 'Feature Two', nodeType: 'Feature', effortPoints: 10 }),
  ];

  const fPlan = createForecastPlan({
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

  const fResult: ForecastResult = {
    state: 'conditional',
    projectId: FP,
    projectRevision: 5,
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
      asOfDate: '2026-09-10',
    },
    assumptions: {
      policyVersion: 'shared-capacity-v1',
      cadence: 'fixed-contiguous',
      groupingPremise: 'sequential-only',
      rounding: 'ceil-once',
    },
    issues: [
      { code: 'CONDITIONAL_BLOCKER', field: 'blockedFeatureIds', message: 'Blocked items present' },
      { code: 'MISSING_ESTIMATE', field: 'estimates', message: 'Estimate\u0001 missing' },
    ],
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

  const scope = resolveForecastSummaryScope({
    projectId: FP,
    projectRevision: 5,
    nodes: forecastNodes,
    plan: fPlan,
    result: fResult,
  });

  const input = {
    projectId: FP,
    projectRevision: 5,
    projectName: 'Forecast\u0001 Project',
    nodes: forecastNodes,
    phases: [],
    generatedAt: '2026-12-13T00:00:00Z',
    locale: 'en-US',
    scope,
  } as const;

  it('projects identical frozen summary documents across repeated calls', () => {
    const a = projectForecastSummaryDocument(input);
    const b = projectExportDocument(input);
    expect(a).toEqual(b);
    expect(a.subtitle).toBe('Forecast Summary');
    expect(a.sections).toEqual([]);
    expect(a.generatedAt).toBe('2026-12-13T00:00:00Z');
    expect(Object.isFrozen(a)).toBe(true);
    expect(Object.isFrozen(b)).toBe(true);
    expect(Object.isFrozen(a.summaryTables)).toBe(true);
    expect(a.exclusions).toEqual({
      totalProjectNodes: 3,
      includedNodeCount: 3,
      undatedCount: 0,
      collapsedCount: 0,
      outOfWindowCount: 0,
    });
  });

  it('builds the completion, milestones and ranked schedule tables', () => {
    const projection = projectForecastSummaryDocument(input);
    const tables = projection.summaryTables ?? [];
    expect(tables.map((t) => t.title)).toEqual([
      'Forecast Completion & Assumptions',
      'Delivery Milestones',
      'Ranked Schedule',
    ]);

    const completion = tables[0];
    expect(completion.columns).toEqual(['Metric', 'Value']);
    expect(completion.rows).toEqual([
      ['State', 'Conditional (blocked items)'],
      ['Completion', 'Sprint 11 (2026-09-20) · as of 2026-09-10'],
      ['Planning level', 'Feature'],
      ['Scope coverage', '2 / 3 estimated (20 pts)'],
      ['Policy & cadence', 'shared-capacity-v1 · fixed-contiguous · sequential-only · ceil-once'],
      ['Team capacity', '10 pts/sprint'],
      ['Sprint cadence', '14 days · starts Sprint 10 (2026-09-07)'],
    ]);

    const milestones = tables[1];
    expect(milestones.columns).toEqual(['Sprint', 'Date Range', 'Deliverables', 'Items', 'Blocked']);
    expect(milestones.rows).toHaveLength(2);
    expect(milestones.rows[0][0]).toBe('Sprint 10');
    expect(milestones.rows[0][2]).toBe('Ctl Theme');
    expect(milestones.rows[0][4]).toBe('1');

    const ranked = tables[2];
    expect(ranked.columns).toEqual(['Rank', 'Item', 'Points', 'Start', 'Finish', 'Status']);
    expect(ranked.rows[0]).toEqual([
      '1',
      'Feature One',
      '10 pt',
      'Sprint 10 (2026-09-07)',
      'Sprint 10 (2026-09-20)',
      'Blocked (conditional)',
    ]);
    expect(ranked.rows[1][5]).toBe('Scheduled');
    // Removed reference stays visible as an invalid row.
    expect(ranked.rows[2]).toEqual(['3', '(removed Feature)', '—', 'Withheld', 'Withheld', 'Invalid reference']);
  });

  it('sanitizes XML control characters and skips duplicate CONDITIONAL_BLOCKER notes', () => {
    const projection = projectForecastSummaryDocument(input);
    expect(projection.projectName).toBe('Forecast Project');
    const callouts = projection.callouts ?? [];
    expect(callouts.map((c) => c.tone)).toEqual(['warning', 'info']);
    expect(callouts[0].title).toBe('Conditional Forecast — Active Blockers');
    expect(callouts[0].lines).toEqual([
      'Blocked items are scheduled with no assumed delay, so completion dates may slip.',
      'Feature One — blocked (no delay assumed)',
    ]);
    // The CONDITIONAL_BLOCKER issue duplicates the warning callout, so it is filtered.
    expect(callouts[1].lines).toEqual([
      '1 unestimated feature excluded from ready timelines.',
      'Estimate\u0001 missing'.replace('\u0001', ''),
    ]);
  });

  it('omits the blocker callout when nothing is blocked and falls back when milestones are empty', () => {
    const readyScope: ForecastSummaryScope = Object.freeze({
      ...scope,
      result: { ...fResult, state: 'ready' as const, issues: [] },
      milestones: Object.freeze([]),
      blockedItemIds: Object.freeze([]),
      blockedItemTitles: Object.freeze([]),
      unestimatedCount: 0,
    });
    const projection = projectForecastSummaryDocument({ ...input, scope: readyScope });
    const callouts = projection.callouts ?? [];
    expect(callouts.find((c) => c.tone === 'warning')).toBeUndefined();
    const milestones = (projection.summaryTables ?? [])[1];
    expect(milestones.rows).toEqual([['—', '—', 'No shipping milestones available', '0', '0']]);
  });

  it('reports all-zero narrative counts for a ForecastSummary scope', () => {
    expect(summarizeDocxExportCounts({ scope, nodes: forecastNodes })).toEqual({
      sectionCount: 0,
      sectionBriefCount: 0,
      criterionBriefCount: 0,
      briefItemCount: 0,
      itemsWithCriteriaCount: 0,
      acceptanceCriteriaCount: 0,
      openQuestionItemCount: 0,
      openQuestionCount: 0,
    });
  });

  /* ── Saved Scenarios table (FP-f3f484c5) ──────────────────────────────── */

  const SAVED_COLUMNS = [
    'Scenario',
    'Baseline',
    'Baseline Completion',
    'Variant Completion',
    'Comparison',
    'Status',
  ];

  function savedScenarioScope(
    rows: readonly ForecastSavedScenarioSummary[],
  ): ForecastSummaryScope {
    return Object.freeze({ ...scope, savedScenarios: Object.freeze([...rows]) });
  }

  function savedRow(
    overrides: Partial<ForecastSavedScenarioSummary> = {},
  ): ForecastSavedScenarioSummary {
    return Object.freeze({
      scenarioId: id(995),
      label: 'Faster team',
      baselineRevision: 5,
      planningLevel: 'Feature',
      policyVersion: 'shared-capacity-v1',
      evaluationOk: true,
      baselineCompletion: 'Sprint 11 (2026-09-20)',
      variantCompletion: 'Sprint 10 (2026-09-20)',
      comparisonSummary: 'Capacity: 10 → 20 pts/sprint',
      statusSummary: 'Ready · 2 / 2 estimated (20 pts)',
      ...overrides,
    });
  }

  it('appends a frozen Saved Scenarios table with the pre-settled cell values', () => {
    const rows = [
      savedRow({ label: 'Faster\u0001 team' }),
      savedRow({
        scenarioId: id(996),
        label: 'Weight tweak',
        policyVersion: 'staffed-capacity-v1',
        comparisonSummary: `Weight (Ada\u0001 Lovelace): 1.00 → 0.50`,
        statusSummary: 'Incomplete · 2 / 2 estimated (20 pts)',
      }),
    ];
    const projection = projectForecastSummaryDocument({
      ...input,
      scope: savedScenarioScope(rows),
    });
    const tables = projection.summaryTables ?? [];
    expect(tables.map((t) => t.title)).toEqual([
      'Forecast Completion & Assumptions',
      'Delivery Milestones',
      'Ranked Schedule',
      'Saved Scenarios',
    ]);

    const savedTable = tables[3];
    expect(Object.isFrozen(savedTable)).toBe(true);
    expect(savedTable.columns).toEqual(SAVED_COLUMNS);
    expect(savedTable.rows).toHaveLength(2);
    // XML control characters never survive into a table cell.
    expect(savedTable.rows[0]).toEqual([
      'Faster team',
      'Rev 5 · Feature · Shared',
      'Sprint 11 (2026-09-20)',
      'Sprint 10 (2026-09-20)',
      'Capacity: 10 → 20 pts/sprint',
      'Ready · 2 / 2 estimated (20 pts)',
    ]);
    expect(savedTable.rows[1]).toEqual([
      'Weight tweak',
      'Rev 5 · Feature · Staffed',
      'Sprint 11 (2026-09-20)',
      'Sprint 10 (2026-09-20)',
      'Weight (Ada Lovelace): 1.00 → 0.50',
      'Incomplete · 2 / 2 estimated (20 pts)',
    ]);
  });

  it('splits an oversized comparison into bounded continuation rows without losing text', () => {
    const causes = Array.from(
      { length: 30 },
      (_, i) => `Estimate (…feature${String(i).padStart(2, '0')}): 10 → 20 pts`,
    );
    const comparisonSummary = causes.join('; ');
    expect(comparisonSummary.length).toBeGreaterThan(360);

    const projection = projectForecastSummaryDocument({
      ...input,
      scope: savedScenarioScope([savedRow({ label: 'Long comparison', comparisonSummary })]),
    });
    const savedTable = (projection.summaryTables ?? [])[3];
    expect(savedTable.rows.length).toBeGreaterThan(1);
    // Every emitted comparison cell is bounded and free of embedded newlines.
    for (const row of savedTable.rows) {
      expect(row[4].length).toBeLessThanOrEqual(360);
      expect(row[4]).not.toMatch(/[\r\n]/);
    }
    // Primary row carries the label; continuation rows are marked and dashes elsewhere.
    expect(savedTable.rows[0][0]).toBe('Long comparison');
    for (const row of savedTable.rows.slice(1)) {
      expect(row[0]).toBe('Long comparison (cont.)');
      expect(row[1]).toBe('—');
      expect(row[2]).toBe('—');
      expect(row[3]).toBe('—');
      expect(row[5]).toBe('—');
    }
    // All settled cause text survives, exactly once and in persisted order.
    const rejoined = savedTable.rows.map((row) => row[4]).join('\n');
    let cursor = 0;
    for (const cause of causes) {
      const at = rejoined.indexOf(cause, cursor);
      expect(at).toBeGreaterThanOrEqual(0);
      expect(rejoined.indexOf(cause, at + 1)).toBe(-1);
      cursor = at + cause.length;
    }
  });

  it('splits a single oversized cause and strips embedded newlines', () => {
    const longCause = `Assignment (…abcdef): ${Array.from({ length: 40 }, (_, i) => `Person ${i}`).join(', ')} → unassigned`;
    expect(longCause.length).toBeGreaterThan(360);

    const projection = projectForecastSummaryDocument({
      ...input,
      scope: savedScenarioScope([
        savedRow({ label: 'One huge cause', comparisonSummary: `Capacity: 10 → 20 pts/sprint\n${longCause}` }),
      ]),
    });
    const savedTable = (projection.summaryTables ?? [])[3];
    expect(savedTable.rows.length).toBeGreaterThan(1);
    for (const row of savedTable.rows) {
      expect(row[4].length).toBeLessThanOrEqual(360);
      expect(row[4]).not.toMatch(/[\r\n]/);
    }
    const rejoined = savedTable.rows.map((row) => row[4]).join(' ');
    expect(rejoined).toContain('Capacity: 10 → 20 pts/sprint');
    expect(rejoined).toContain('Assignment (…abcdef):');
    expect(rejoined).toContain('Person 39');
    expect(rejoined).toContain('unassigned');
  });

  it('omits the Saved Scenarios table when no settled scenarios exist', () => {
    const tables = projectForecastSummaryDocument(input).summaryTables ?? [];
    expect(tables.map((t) => t.title)).toEqual([
      'Forecast Completion & Assumptions',
      'Delivery Milestones',
      'Ranked Schedule',
    ]);
    const empty = projectForecastSummaryDocument({
      ...input,
      scope: savedScenarioScope([]),
    }).summaryTables ?? [];
    expect(empty.map((t) => t.title)).toEqual([
      'Forecast Completion & Assumptions',
      'Delivery Milestones',
      'Ranked Schedule',
    ]);
  });

  it('projects identical frozen Saved Scenarios tables across repeated calls and keeps counts at zero', () => {
    const saved = savedScenarioScope([
      savedRow({
        comparisonSummary: Array.from({ length: 25 }, (_, i) => `Estimate (…item${i}): 10 → 20 pts`).join('; '),
      }),
    ]);
    const a = projectForecastSummaryDocument({ ...input, scope: saved });
    const b = projectExportDocument({ ...input, scope: saved });
    expect(a).toEqual(b);
    expect(a.summaryTables?.[3].rows).toEqual(b.summaryTables?.[3].rows);
    expect(summarizeDocxExportCounts({ scope: saved, nodes: forecastNodes })).toEqual({
      sectionCount: 0,
      sectionBriefCount: 0,
      criterionBriefCount: 0,
      briefItemCount: 0,
      itemsWithCriteriaCount: 0,
      acceptanceCriteriaCount: 0,
      openQuestionItemCount: 0,
      openQuestionCount: 0,
    });
  });

  /** Rows of the Saved Scenarios table plus the hard cell bounds of criterion 4. */
  function savedScenarioRows(label: string, comparisonSummary: string): readonly (readonly string[])[] {
    const projection = projectForecastSummaryDocument({
      ...input,
      scope: savedScenarioScope([savedRow({ label, comparisonSummary })]),
    });
    const savedTable = (projection.summaryTables ?? [])[3];
    expect(savedTable.title).toBe('Saved Scenarios');
    for (const row of savedTable.rows) {
      expect(row[0].length).toBeLessThanOrEqual(160);
      expect(row[0]).not.toMatch(/[\r\n]/);
      expect(row[4].length).toBeLessThanOrEqual(360);
      expect(row[4]).not.toMatch(/[\r\n]/);
    }
    return savedTable.rows;
  }

  const UNPAIRED_SURROGATES = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

  it.each([
    [
      'standalone CR',
      'Assignment (…abcdef): Ada\rLovelace → unassigned',
      ['Assignment (…abcdef): Ada', 'Lovelace → unassigned'],
    ],
    [
      'CRLF',
      'Capacity: 10 → 20 pts/sprint\r\nPriority order changed',
      ['Capacity: 10 → 20 pts/sprint', 'Priority order changed'],
    ],
    [
      'LF',
      'Capacity: 10 → 20 pts/sprint\nPriority order changed',
      ['Capacity: 10 → 20 pts/sprint', 'Priority order changed'],
    ],
  ])(
    'keeps an explicit %s line break as its own row instead of packing it with "; "',
    (_name, comparisonSummary, expected) => {
      const rows = savedScenarioRows('Faster team', comparisonSummary);
      expect(rows.map((row) => row[4])).toEqual(expected);
      expect(rows).toHaveLength(2);
      // Short multiline comparisons still get labelled continuation association.
      expect(rows[1][0]).toBe('Faster team (cont.)');
      expect(rows[1][1]).toBe('—');
      expect(rows[1][5]).toBe('—');
    },
  );

  it('bounds an oversized Unicode grapheme cluster and reconstructs the comparison exactly', () => {
    const inputs = ['a' + '\u0301'.repeat(360), '😀' + '\u0301'.repeat(360)];
    for (const text of inputs) {
      expect(text.length).toBeGreaterThan(360);
      const rows = savedScenarioRows('Combining marks', text);
      expect(rows.length).toBeGreaterThan(1);
      for (const row of rows) {
        expect(row[4].length).toBeLessThanOrEqual(360);
        // Surrogate pairs are never cut in half.
        expect(row[4].replace(UNPAIRED_SURROGATES, '')).toBe(row[4]);
      }
      // Every code unit survives, in order.
      expect(rows.map((row) => row[4]).join('')).toBe(text);
    }
  });

  it('bounds a multiline scenario label across continuation rows without dropping words', () => {
    const words = Array.from({ length: 100 }, (_, i) => `word${String(i).padStart(2, '0')}`);
    const rows = savedScenarioRows(words.join('\n'), 'Capacity: 10 → 20 pts/sprint');
    expect(rows.length).toBeGreaterThan(1);
    for (const row of rows.slice(1)) expect(row[0].endsWith(' (cont.)')).toBe(true);
    // Every label word survives, in order (cell boundaries may trim a space).
    const labelText = rows.map((row) => row[0].replace(/ \(cont\.\)$/, '')).join(' ');
    let cursor = 0;
    for (const word of words) {
      const at = labelText.indexOf(word, cursor);
      expect(at).toBeGreaterThanOrEqual(0);
      cursor = at + word.length;
    }
    // The single-row comparison is not repeated onto label continuation rows.
    expect(rows[0][4]).toBe('Capacity: 10 → 20 pts/sprint');
    for (const row of rows.slice(1)) expect(row[4]).toBe('—');
  });

  it('bounds an oversized spaceless scenario label without losing characters', () => {
    const label = `LongSpacelessLabel${'x'.repeat(2500 - 'LongSpacelessLabel'.length)}`;
    const rows = savedScenarioRows(label, 'Capacity: 10 → 20 pts/sprint');
    expect(rows.length).toBeGreaterThan(1);
    expect(rows.map((row) => row[0].replace(/ \(cont\.\)$/, '')).join('')).toBe(label);
  });

  it('keeps a bounded identifying label on comparison-only continuation rows', () => {
    const label = `ScenarioLabelPrefix${'y'.repeat(240)}`;
    const causes = Array.from(
      { length: 40 },
      (_, i) => `Estimate (…f${String(i).padStart(2, '0')}): 10 → 20 pts`,
    );
    const comparisonSummary = causes.join('; ');
    const rows = savedScenarioRows(label, comparisonSummary);
    // The label needs two rows while the comparison needs many more, so the
    // trailing rows are comparison-only continuations.
    const ellipsisRows = rows.filter((row) => row[0].endsWith('… (cont.)'));
    expect(ellipsisRows.length).toBeGreaterThan(0);
    for (const row of ellipsisRows) {
      expect(row[0]).toBe(`${label.slice(0, 80)}… (cont.)`);
      expect(row[0].length).toBeLessThanOrEqual(160);
      expect(row[1]).toBe('—');
      expect(row[5]).toBe('—');
    }
    // Label text itself is fully present across its own rows.
    const shownLabel = rows
      .filter((row) => !row[0].endsWith('… (cont.)'))
      .map((row) => row[0].replace(/ \(cont\.\)$/, ''))
      .join('');
    expect(shownLabel).toBe(label);
    // Every settled cause survives, once, in persisted order.
    const rejoined = rows.map((row) => row[4]).join(' ');
    let cursor = 0;
    for (const cause of causes) {
      const at = rejoined.indexOf(cause, cursor);
      expect(at).toBeGreaterThanOrEqual(0);
      expect(rejoined.indexOf(cause, at + 1)).toBe(-1);
      cursor = at + cause.length;
    }
  });

  it('bounds an oversized combining-mark scenario label', () => {
    const label = `L${'\u0301'.repeat(400)}`;
    const rows = savedScenarioRows(label, 'Capacity: 10 → 20 pts/sprint');
    expect(rows.length).toBeGreaterThan(1);
    for (const row of rows) {
      expect(row[0].replace(UNPAIRED_SURROGATES, '')).toBe(row[0]);
    }
    expect(rows.map((row) => row[0].replace(/ \(cont\.\)$/, '')).join('')).toBe(label);
  });

  it('keeps the exact label and (cont.) marker for a normal single-line label', () => {
    const causes = Array.from({ length: 30 }, (_, i) => `Estimate (…item${i}): 10 → 20 pts`);
    const rows = savedScenarioRows('Faster team', causes.join('; '));
    expect(rows.length).toBeGreaterThan(1);
    expect(rows[0][0]).toBe('Faster team');
    for (const row of rows.slice(1)) expect(row[0]).toBe('Faster team (cont.)');
  });
});

/* -------------------------------------------------------------------------- */
/* Portfolio Overview (ViewScope 'Overview')                                   */
/* -------------------------------------------------------------------------- */

const OV_PROJECT = '019ffe20-0000-7000-8000-000000000101';
const ov = (n: number) => `019ffe20-0000-7000-8000-${String(n).padStart(12, '0')}`;

function datedTheme(n: number, title: string, start: string | null, end: string | null): Node {
  return createNode({
    id: ov(n),
    projectId: OV_PROJECT,
    position: BigInt(n),
    title,
    nodeType: 'Theme',
    ...(start !== null ? { startDate: start } : {}),
    ...(end !== null ? { endDate: end } : {}),
  });
}

/**
 * Mixed-span fixture: one scheduled theme, one wholly unscheduled, one with
 * only a start date (incomplete), and one with a reversed pair (invalid) —
 * plus an estimated Feature, an unestimated Feature and a theme-less Feature.
 */
function overviewNodes(): readonly Node[] {
  const scheduled = datedTheme(110, 'Scheduled Theme', '2026-01-01', '2026-06-30');
  const unscheduled = datedTheme(120, 'Unscheduled Theme', null, null);
  const incomplete = datedTheme(130, 'Incomplete Theme', '2026-03-01', null);
  const invalid = datedTheme(140, 'Invalid Theme', '2026-09-30', '2026-01-01');
  return [
    scheduled,
    createNode({
      id: ov(111), projectId: OV_PROJECT, parentId: scheduled.id, position: 0n,
      title: 'Estimated Feature', nodeType: 'Feature', effortPoints: 5, deliveryStatus: 'delivered',
    }),
    createNode({
      id: ov(112), projectId: OV_PROJECT, parentId: scheduled.id, position: 1n,
      title: 'Unestimated Feature', nodeType: 'Feature', deliveryStatus: 'in_progress',
    }),
    unscheduled,
    incomplete,
    invalid,
    // No parent: the nearest Theme ancestor is null, so it is unattributed.
    createNode({
      id: ov(150), projectId: OV_PROJECT, parentId: null, position: 3n,
      title: 'Loose Feature', nodeType: 'Feature', effortPoints: 3, deliveryStatus: 'not_started',
    }),
  ];
}

function overviewAnalysisInput(): ProjectAnalysisInput {
  return Object.freeze({
    projectId: OV_PROJECT,
    projectName: 'Overview Programme',
    projectRevision: 6,
    nodes: overviewNodes(),
    phases: [],
    unlockEdges: [],
    dismissals: [],
  });
}

function overviewProjection(scope: OverviewScope): DocumentProjection {
  return projectOverviewDocument({
    projectId: OV_PROJECT,
    projectRevision: 6,
    projectName: 'Overview Programme',
    nodes: overviewNodes(),
    phases: [],
    scope,
    generatedAt: '2026-12-13T00:00:00Z',
    locale: 'en-US',
  });
}

const rollupRow = (projection: DocumentProjection, table: string, label: string): readonly string[] | undefined =>
  projection.summaryTables
    ?.find((t) => t.title === table)
    ?.rows.find((r) => r[0] === label);

describe('resolveOverviewExportScope', () => {
  it('separates undated/incomplete themes from invalid-schedule themes, like WorkspaceOverview', () => {
    const scope = resolveOverviewExportScope(overviewAnalysisInput());
    // not_scheduled + incomplete = 2; reversed pair = 1.
    expect(scope.undatedThemeCount).toBe(2);
    expect(scope.invalidScheduleThemeCount).toBe(1);
    expect(scope.unestimatedFeatureCount).toBe(scope.project.points.unestimated);
    expect(scope.unestimatedFeatureCount).toBe(1);
    expect(scope.project.unattributedFeatureCount).toBe(1);
    expect(scope.projectRevision).toBe(6);
    expect(Object.isFrozen(scope)).toBe(true);
    expect(Object.isFrozen(scope.orderedNodeIds)).toBe(true);
  });

  it('orders node ids as themes in row order with each theme feature after its theme', () => {
    const scope = resolveOverviewExportScope(overviewAnalysisInput());
    expect(scope.orderedNodeIds).toEqual([
      ov(110), ov(111), ov(112), ov(120), ov(130), ov(140),
    ]);
  });
});

describe('projectOverviewDocument', () => {
  it('renders deterministic Project Rollup and Theme Rollup tables matching the on-screen columns', () => {
    const scope = resolveOverviewExportScope(overviewAnalysisInput());
    const projection = overviewProjection(scope);
    expect(projection.subtitle).toBe('Portfolio Overview Summary');
    expect(projection.sections).toEqual([]);
    expect(projection.summaryTables?.map((t) => t.title)).toEqual(['Project Rollup', 'Theme Rollup']);
    expect(projection.summaryTables?.[0].columns).toEqual(['Metric', 'Value']);
    expect(projection.summaryTables?.[1].columns).toEqual([
      'Theme', 'Weight', 'Feature status', 'Points', 'Planned window', 'Risk',
    ]);

    expect(rollupRow(projection, 'Project Rollup', 'Features total')).toEqual(['Features total', '3']);
    expect(rollupRow(projection, 'Project Rollup', 'Unestimated features')).toEqual(['Unestimated features', '1']);
    expect(rollupRow(projection, 'Project Rollup', 'Story points')).toEqual(['Story points', '5 of 8']);
    expect(rollupRow(projection, 'Project Rollup', 'Delivery status')?.[1]).toContain('1 Delivered');

    // Every theme keeps a row even when its span is unusable — the rollup lists
    // them and only the planned window says why it has no bar.
    const windows = Object.fromEntries(
      (projection.summaryTables?.[1].rows ?? []).map((r) => [r[0].split(' (')[0], r[4]]),
    );
    expect(windows['Scheduled Theme']).toBe('2026-01-01 → 2026-06-30');
    expect(windows['Unscheduled Theme']).toBe('Not scheduled');
    expect(windows['Incomplete Theme']).toBe('Dates incomplete');
    expect(windows['Invalid Theme']).toBe('Invalid schedule');
    expect(projection.summaryTables?.[1].rows).toHaveLength(4);
  });

  it('emits calculation-qualified callout lines only for non-zero exclusions', () => {
    const scope = resolveOverviewExportScope(overviewAnalysisInput());
    const callouts = overviewProjection(scope).callouts ?? [];
    expect(callouts).toHaveLength(1);
    expect(callouts[0].title).toBe('Scope Exclusions & Notes');
    expect(callouts[0].tone).toBe('info');
    expect(callouts[0].lines).toEqual([
      '2 themes not fully scheduled (excluded from planned timeline spans; still listed in Theme Rollup)',
      '1 theme with an invalid schedule (excluded from planned timeline spans; still listed in Theme Rollup)',
      '1 feature unestimated (excluded from story-point totals; still included in feature and status counts)',
      '1 feature without a theme (excluded from Theme Rollup rows; still included in Project Rollup totals)',
    ]);
  });

  it('omits the callout entirely when nothing is excluded', () => {
    const cleanNodes: readonly Node[] = [
      datedTheme(210, 'Clean Theme', '2026-01-01', '2026-02-01'),
      createNode({
        id: ov(211), projectId: OV_PROJECT, parentId: ov(210), position: 0n,
        title: 'Clean Feature', nodeType: 'Feature', effortPoints: 2, deliveryStatus: 'delivered',
      }),
    ];
    const scope = resolveOverviewExportScope({
      projectId: OV_PROJECT, projectName: 'Clean', projectRevision: 1,
      nodes: cleanNodes, phases: [], unlockEdges: [], dismissals: [],
    });
    expect(scope.undatedThemeCount).toBe(0);
    expect(scope.invalidScheduleThemeCount).toBe(0);
    expect(scope.unestimatedFeatureCount).toBe(0);
    const projection = projectOverviewDocument({
      projectId: OV_PROJECT, projectRevision: 1, projectName: 'Clean', nodes: cleanNodes,
      phases: [], scope, generatedAt: '2026-12-13T00:00:00Z', locale: 'en-US',
    });
    expect(projection.callouts).toEqual([]);
  });

  it('sanitizes XML-forbidden characters in titles, rows and callout lines', () => {
    const dirty = [
      createNode({
        id: ov(310), projectId: OV_PROJECT, position: 0n,
        title: 'Theme\u0007Name', nodeType: 'Theme', startDate: '2026-01-01', endDate: '2026-02-01',
      }),
    ];
    const scope = resolveOverviewExportScope({
      projectId: OV_PROJECT, projectName: 'Dir\u0000ty', projectRevision: 1,
      nodes: dirty, phases: [], unlockEdges: [], dismissals: [],
    });
    const projection = projectOverviewDocument({
      projectId: OV_PROJECT, projectRevision: 1, projectName: 'Dir\u0000ty', nodes: dirty,
      phases: [], scope, generatedAt: '2026-12-13T00:00:00Z', locale: 'en-US',
    });
    const json = JSON.stringify(projection);
    for (const char of ['\u0000', '\u0007']) expect(json).not.toContain(char);
  });
});

describe('projectExportDocument / summarizeDocxExportCounts for Overview', () => {
  it('dispatches Overview to the rollup projection and leaves other scopes untouched', () => {
    const scope = resolveOverviewExportScope(overviewAnalysisInput());
    const input = {
      projectId: OV_PROJECT,
      projectRevision: 6,
      projectName: 'Overview Programme',
      nodes: overviewNodes(),
      phases: [],
      scope,
      generatedAt: '2026-12-13T00:00:00Z',
      locale: 'en-US',
    };
    expect(projectExportDocument(input)).toEqual(projectOverviewDocument(input));

    const narrative = projectExportDocument({
      projectId: P, projectRevision: 4, projectName: 'Counts', nodes, phases: [],
      scope: outlineScope, generatedAt: '2026-12-13T00:00:00Z', locale: 'en-US',
      openQuestionsByNode,
    });
    expect(narrative).toEqual(project(nodes));
    expect(narrative.summaryTables).toBeUndefined();
  });

  it('reports all-zero narrative counts for an Overview scope', () => {
    const scope = resolveOverviewExportScope(overviewAnalysisInput());
    expect(summarizeDocxExportCounts({ scope, nodes: overviewNodes() })).toEqual({
      sectionCount: 0,
      sectionBriefCount: 0,
      criterionBriefCount: 0,
      briefItemCount: 0,
      itemsWithCriteriaCount: 0,
      acceptanceCriteriaCount: 0,
      openQuestionItemCount: 0,
      openQuestionCount: 0,
    });
  });
});

describe('Overview Word export (renderDocx / validateDocx)', () => {
  it('renders valid OOXML with rollup tables, span states and a spacer between every table', async () => {
    const scope = resolveOverviewExportScope(overviewAnalysisInput());
    const projection = overviewProjection(scope);
    const bytes = await renderDocx(projection, { generatedAtISO: '2026-12-13T00:00:00Z' });

    expect((await validateDocx(bytes)).valid).toBe(true);

    const zip = await JSZip.loadAsync(bytes);
    const xml = (await zip.file('word/document.xml')?.async('string')) ?? '';
    for (const expected of [
      'Portfolio Overview Summary',
      'Project Rollup',
      'Theme Rollup',
      '2026-01-01 → 2026-06-30',
      'Not scheduled',
      'Dates incomplete',
      'Invalid schedule',
      'Scope Exclusions &amp; Notes',
      'Metric',
      'Planned window',
    ]) {
      expect(xml).toContain(expected);
    }
    // Every callout and every rollup table is followed by a spacer paragraph, so
    // no two <w:tbl> elements are ever adjacent (Word would merge them).
    expect(xml).not.toContain('</w:tbl><w:tbl>');
    expect(xml).not.toContain('<w:tbl><w:tbl>');
    expect(xml).toContain('</w:tbl><w:p');
  });

  it('strips XML 1.0 control characters from the rendered document body', async () => {
    const dirty = [
      createNode({
        id: ov(410), projectId: OV_PROJECT, position: 0n,
        title: 'Dirty\u0007Theme', nodeType: 'Theme', startDate: '2026-01-01', endDate: '2026-02-01',
      }),
    ];
    const scope = resolveOverviewExportScope({
      projectId: OV_PROJECT, projectName: 'Clean\u0000Name', projectRevision: 1,
      nodes: dirty, phases: [], unlockEdges: [], dismissals: [],
    });
    const projection = projectOverviewDocument({
      projectId: OV_PROJECT, projectRevision: 1, projectName: 'Clean\u0000Name', nodes: dirty,
      phases: [], scope, generatedAt: '2026-12-13T00:00:00Z', locale: 'en-US',
    });
    const bytes = await renderDocx(projection, { generatedAtISO: '2026-12-13T00:00:00Z' });
    expect((await validateDocx(bytes)).valid).toBe(true);
    const zip = await JSZip.loadAsync(bytes);
    const xml = (await zip.file('word/document.xml')?.async('string')) ?? '';
    expect(xml).not.toContain('\u0000');
    expect(xml).not.toContain('\u0007');
    expect(xml).toContain('DirtyTheme');
  });
});

describe('exportDocumentDocx with an OverviewScope', () => {
  const REQUEST_ID = '019ffe20-0000-7000-8000-0000000000ff';

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function stubWorker(): () => number {
    let constructed = 0;
    class CountingWorker {
      onmessage: ((e: MessageEvent) => void) | null = null;
      onerror: ((e: ErrorEvent) => void) | null = null;
      onmessageerror: (() => void) | null = null;
      constructor() {
        constructed += 1;
      }
      postMessage(): void {}
      terminate(): void {}
    }
    vi.stubGlobal('Worker', CountingWorker);
    vi.stubGlobal('window', {});
    return () => constructed;
  }

  it('renders the rollups to <slug>-overview.docx and terminates the client it created', async () => {
    const scope = resolveOverviewExportScope(overviewAnalysisInput());
    const bytes = await renderDocx(overviewProjection(scope), { generatedAtISO: '2026-12-13T00:00:00Z' }).then(
      (rendered) => rendered,
    );
    const requestSpy = vi.spyOn(ExportWorkerClient.prototype, 'request').mockResolvedValue(
      Object.freeze({
        type: 'ExportDocxResult',
        requestId: REQUEST_ID,
        format: 'docx',
        projectId: OV_PROJECT,
        projectRevision: 6,
        bytes,
      }) as never,
    );
    const terminateSpy = vi.spyOn(ExportWorkerClient.prototype, 'terminate');
    const workers = stubWorker();

    const result = await exportDocumentDocx({
      scope,
      phases: [],
      nodes: overviewNodes(),
      projectName: 'Overview Programme',
      projectId: OV_PROJECT,
      projectRevision: 6,
      generatedAt: '2026-12-13T00:00:00Z',
      locale: 'en-US',
    });

    if (!result.ok) throw new Error(`expected success, received: ${result.error}`);
    expect(result.value.filename).toBe('overview-programme-overview.docx');
    expect(result.value.mimeType).toBe(DOCX_MIME);
    expect((await validateDocx(result.value.bytes)).valid).toBe(true);
    const zip = await JSZip.loadAsync(result.value.bytes);
    const xml = (await zip.file('word/document.xml')?.async('string')) ?? '';
    expect(xml).toContain('Theme Rollup');
    // The client exportDocumentDocx constructed is terminated; the request payload
    // carried the rollup tables rather than an outline.
    expect(requestSpy).toHaveBeenCalledTimes(1);
    expect(terminateSpy).toHaveBeenCalledTimes(1);
    // Exactly one internally created client/worker, and it is terminated.
    expect(workers()).toBe(1);
    const request = requestSpy.mock.calls[0][0] as { projection: DocumentProjection };
    expect(request.projection.summaryTables?.map((t) => t.title)).toEqual(['Project Rollup', 'Theme Rollup']);
  });
});

/* ── Standalone criteria in the Gantt Word export (BF-f60b9ef4) ───────────── */

describe('Gantt Word export with criteria whose parent is outside the window', () => {
  const dated = (
    n: number,
    parentId: string | null,
    position: bigint,
    start: string | null,
    title: string,
    nodeType: 'Theme' | 'Feature' | 'AcceptanceCriterion',
    extra: { bodyText?: string; completed?: boolean } = {},
  ): Node =>
    createNode({
      id: id(n), projectId: P, parentId, position, title, nodeType,
      ...extra,
      ...(start ? { startDate: start, endDate: start, durationDays: 1, scheduleSourceMode: 'start_end' as const } : {}),
    });

  function ganttScope(gNodes: readonly Node[]) {
    const projection = projectGantt({ projectId: P, projectRevision: 4, nodes: gNodes });
    return resolveGanttExportScope({
      projection,
      window: { dateWindowStart: '2026-01-01', dateWindowEnd: '2026-12-31', granularity: 'month' },
    });
  }

  function ganttProject(ns: readonly Node[], scope: ViewScope, options?: Partial<DocxExportOptions>) {
    return projectDocument({
      projectId: P,
      projectRevision: 4,
      projectName: 'Gantt Standalone',
      nodes: ns,
      phases: [],
      scope,
      generatedAt: '2026-12-13T00:00:00Z',
      locale: 'en-US',
      options,
    });
  }

  /** Excluded Feature (2027) owning two in-window criteria (one with a brief). */
  const pureNodes: readonly Node[] = [
    dated(400, null, 0n, '2027-03-03', 'OUTFEAT excluded feature', 'Feature'),
    dated(401, id(400), 0n, '2026-02-02', 'Standalone one', 'AcceptanceCriterion', { bodyText: 'STANDALONEBRIEF one', completed: true }),
    dated(402, id(400), 1n, '2026-02-03', 'Standalone two', 'AcceptanceCriterion'),
  ];

  it('counts, formats and renders a pure standalone Gantt export', async () => {
    const scope = ganttScope(pureNodes);
    expect(scope.orderedNodeIds).not.toContain(id(400));

    expect(summarizeDocxExportCounts({ scope, nodes: pureNodes })).toEqual({
      sectionCount: 0,
      sectionBriefCount: 0,
      criterionBriefCount: 1,
      briefItemCount: 1,
      itemsWithCriteriaCount: 0,
      acceptanceCriteriaCount: 2,
      standaloneCriteriaCount: 2,
      openQuestionItemCount: 0,
      openQuestionCount: 0,
    });

    const summary = summarizeDocxExportPreview({ scope, nodes: pureNodes });
    expect(summary).toMatchObject({
      includedBriefItemCount: 1,
      itemsWithCriteriaCount: 0,
      acceptanceCriteriaCount: 2,
      standaloneCriteriaCount: 2,
    });
    const sentence = formatExportScopeSentence(scope, pureNodes, summary);
    expect(sentence).toContain('2 standalone acceptance criteria');
    expect(sentence).not.toContain('with acceptance criteria (2)');

    const offSummary = summarizeDocxExportPreview({ scope, nodes: pureNodes, options: { includeBriefs: false } });
    expect(offSummary).toMatchObject({ includedBriefItemCount: 0, acceptanceCriteriaCount: 2, standaloneCriteriaCount: 2 });

    const onBytes = await renderDocx(ganttProject(pureNodes, scope), { generatedAtISO: '2026-12-13T00:00:00Z' });
    expect((await validateDocx(onBytes)).valid).toBe(true);
    const onXml = await documentXml(ganttProject(pureNodes, scope));
    expect(onXml).toContain('Standalone Acceptance Criteria');
    expect(onXml).toContain('Standalone one');
    expect(onXml).toContain('Standalone two');
    expect(occurrences(onXml, '☑') + occurrences(onXml, '☐')).toBe(2);
    expect(occurrences(onXml, 'STANDALONEBRIEF')).toBe(1);
    expect(onXml).not.toContain('OUTFEAT');

    const offXml = await documentXml(ganttProject(pureNodes, scope, { includeBriefs: false }));
    expect(occurrences(offXml, 'STANDALONEBRIEF')).toBe(0);
    expect(occurrences(offXml, '☑') + occurrences(offXml, '☐')).toBe(2);

    // Deterministic across shuffled input.
    expect(await documentXml(ganttProject([...pureNodes].reverse(), scope))).toBe(onXml);
  });

  it('counts, formats and renders mixed folded + standalone criteria', async () => {
    const mixedNodes: readonly Node[] = [
      dated(410, null, 0n, '2026-01-04', 'In-window Theme', 'Theme'),
      dated(411, id(410), 0n, '2026-02-02', 'INFEAT visible feature', 'Feature'),
      dated(412, id(411), 0n, '2026-02-03', 'Folded criterion', 'AcceptanceCriterion'),
      dated(413, id(410), 1n, '2027-04-04', 'OUTFEAT hidden feature', 'Feature'),
      dated(414, id(413), 0n, '2026-02-05', 'Orphan criterion one', 'AcceptanceCriterion'),
      dated(415, id(413), 1n, '2026-02-06', 'Orphan criterion two', 'AcceptanceCriterion'),
    ];
    const scope = ganttScope(mixedNodes);
    expect(scope.orderedNodeIds).not.toContain(id(413));

    expect(summarizeDocxExportCounts({ scope, nodes: mixedNodes })).toMatchObject({
      sectionCount: 2,
      itemsWithCriteriaCount: 1,
      acceptanceCriteriaCount: 3,
      standaloneCriteriaCount: 2,
    });
    const summary = summarizeDocxExportPreview({ scope, nodes: mixedNodes });
    expect(summary).toMatchObject({
      itemsWithCriteriaCount: 1,
      acceptanceCriteriaCount: 3,
      standaloneCriteriaCount: 2,
    });
    expect(formatExportScopeSentence(scope, mixedNodes, summary)).toContain('1 item with acceptance criteria (3, 2 standalone)');

    const xml = await documentXml(ganttProject(mixedNodes, scope));
    expect(occurrences(xml, 'Acceptance Criteria:')).toBe(1);
    expect(occurrences(xml, 'Standalone Acceptance Criteria')).toBe(1);
    expect(occurrences(xml, '☑') + occurrences(xml, '☐')).toBe(3);
    expect(xml).toContain('Folded criterion');
    expect(xml).toContain('Orphan criterion one');
    expect(xml).toContain('Orphan criterion two');
    expect(xml).not.toContain('OUTFEAT');
  });
});
