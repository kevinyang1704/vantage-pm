/**
 * Word export preview counts (FP-99046823).
 *
 * The pre-export preview line is derived from `projectDocument` itself; these
 * specs prove the counts it reports match what the real DOCX renderer emits
 * for every combination of inclusion toggles, and that the projection and
 * rendered bytes stay deterministic.
 */

import { describe, it, expect } from 'vitest';
import JSZip from 'jszip';
import { createNode, type Node } from '../../domain/tree/node.entity';
import type { NodeOpenQuestion } from '../../domain/tree/node-question.entity';
import type { ViewScope } from '../../contracts/view-scope';
import type { DocumentProjection } from '../../contracts/document';
import { projectDocument } from '../document/document.projection';
import { projectGantt } from '../gantt/gantt.projection';
import { resolveGanttExportScope } from '../gantt/resolve-gantt-export-scope';
import { renderDocx } from '../../adapters/export-worker/document-docx.renderer';
import { formatExportScopeSentence } from './format-export-scope-sentence';
import {
  applyDocxOptionsToPreview,
  projectFeatureOnePager,
  resolveDocxExportOptions,
  summarizeDocumentProjection,
  summarizeDocxExportCounts,
  summarizeDocxExportPreview,
  type DocxExportOptions,
} from './project-document';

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
