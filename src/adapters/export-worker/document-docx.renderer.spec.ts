/**
 * DOCX renderer specs (Story 16.4, E16-FR6, E16-FR7, E16-AR2, E16-AR3).
 *
 * Covers the Markdown AST → native Word paragraphs, the amber Open Questions
 * callout (suppressed when 0 questions), the 2-column metadata table, and the
 * filename sanitization contract.
 */

import { describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import { buildDocxDocument, metadataTable, renderDocx, summaryDataTable } from './document-docx.renderer';
import { createExportWorkerMessageHandler } from './export.worker';
import type { ExportWorkerResponse } from '../../contracts/export-protocol';
import { validateDocx } from '../../../tests/support/oracles/office-package.oracle';
import { projectFeatureOnePager } from '../../application/export/project-document';
import { buildFeatureOnePagerMetadataRows } from '../../application/export/export-document-docx.use-case';
import { buildFeatureOnePagerFilename, sanitizeFilenameBase } from '../../application/export/export-filename';
import type { DocumentProjection, DocumentSummaryTable } from '../../contracts/document';
import type { Node } from '../../domain/tree/node.entity';
import type { UnlockEdge } from '../../domain/edge/unlock-edge.entity';
import { createNode } from '../../domain/tree/node.entity';
import { createNodeOpenQuestion } from '../../domain/tree/node-question.entity';

const PROJECT_ID = '018f3a80-0000-7000-8000-000000000001';
const FEATURE_ID = '018f3a80-0000-7000-8000-000000000002';
const THEME_ID = '018f3a80-0000-7000-8000-000000000003';
const AC_ID = '018f3a80-0000-7000-8000-000000000004';
const Q1 = '018f3a80-0000-7000-8000-000000000005';

function makeNodes(): readonly Node[] {
  return [
    createNode({ id: THEME_ID, projectId: PROJECT_ID, parentId: null, title: 'Core Engine', position: 1n, nodeType: 'Theme' }),
    createNode({
      id: FEATURE_ID,
      projectId: PROJECT_ID,
      parentId: THEME_ID,
      title: 'SQLite-OPFS Persistence',
      position: 2n,
      nodeType: 'Feature',
      bodyText: '## Problem\n\nWe need **durable** local storage.\n\n- Option A\n- Option B',
      startDate: '2026-01-01',
      endDate: '2026-06-30',
      durationDays: 180,
      effortPoints: 5,
      deliveryStatus: 'in_progress',
    }),
    createNode({ id: AC_ID, projectId: PROJECT_ID, parentId: FEATURE_ID, title: 'Survives restart', position: 1n, nodeType: 'AcceptanceCriterion', completed: true }),
  ];
}

function makeEdges(): readonly UnlockEdge[] {
  return [
    Object.freeze({ id: '018f3a80-0000-7000-8000-000000000010', projectId: PROJECT_ID, sourceNodeId: THEME_ID, targetNodeId: FEATURE_ID }),
  ];
}

function makeQuestions(): ReadonlyMap<string, readonly ReturnType<typeof createNodeOpenQuestion>[]> {
  return new Map([
    [
      FEATURE_ID,
      [
        createNodeOpenQuestion({
          id: Q1,
          projectId: PROJECT_ID,
          nodeId: FEATURE_ID,
          questionText: 'Should we ship v1 without sync?',
          status: 'OPEN',
          position: 1n,
          createdAtISO: '2026-08-29T00:00:00.000Z',
        }),
      ],
    ],
  ]);
}

describe('projectFeatureOnePager (Story 16.4 AC1)', () => {
  it('builds a standalone one-pager projection with metadata, questions, and dependencies', () => {
    const result = projectFeatureOnePager({
      projectId: PROJECT_ID,
      projectRevision: 7,
      projectName: 'My Product Vision',
      featureNodeId: FEATURE_ID,
      nodes: makeNodes(),
      phases: [],
      unlockEdges: makeEdges(),
      openQuestionsByNode: makeQuestions(),
      generatedAt: '2026-08-29T00:00:00.000Z',
      locale: 'en-US',
    });

    expect('projection' in result).toBe(true);
    if (!('projection' in result)) return;

    expect(result.featureTitle).toBe('SQLite-OPFS Persistence');
    expect(result.metadata.theme).toBe('Core Engine');
    expect(result.metadata.phase).toBeNull();
    expect(result.metadata.span).toBe('2026-01-01 → 2026-06-30');
    expect(result.metadata.effort).toBe('5 pt');
    expect(result.metadata.status).toBe('In progress');
    expect(result.dependencyLines).toEqual(['Unlocked by: Core Engine']);

    const section = result.projection.sections[0];
    expect(section.openQuestionsCount).toBe(1);
    expect(section.openQuestions[0].questionText).toBe('Should we ship v1 without sync?');
    expect(section.acceptanceCriteria).toHaveLength(1);
    expect(section.acceptanceCriteria[0].completed).toBe(true);
  });

  it('rejects a non-Feature node with a typed error', () => {
    const result = projectFeatureOnePager({
      projectId: PROJECT_ID,
      projectRevision: 7,
      projectName: 'My Product Vision',
      featureNodeId: THEME_ID,
      nodes: makeNodes(),
      phases: [],
      unlockEdges: [],
      generatedAt: '2026-08-29T00:00:00.000Z',
      locale: 'en-US',
    });
    expect('projection' in result).toBe(false);
    if ('projection' in result) return;
    expect(result.error).toContain('not a Feature');
  });
});

describe('buildDocxDocument (Story 16.4 AC1/AC4)', () => {
  it('renders a projection with open questions into a Document without throwing', () => {
    const result = projectFeatureOnePager({
      projectId: PROJECT_ID,
      projectRevision: 7,
      projectName: 'My Product Vision',
      featureNodeId: FEATURE_ID,
      nodes: makeNodes(),
      phases: [],
      unlockEdges: makeEdges(),
      openQuestionsByNode: makeQuestions(),
      generatedAt: '2026-08-29T00:00:00.000Z',
      locale: 'en-US',
    });
    if (!('projection' in result)) throw new Error('projection failed');

    const doc = buildDocxDocument(result.projection, { generatedAtISO: '2026-08-29T00:00:00.000Z' });
    expect(doc).toBeDefined();
  });

  it('suppresses the callout cleanly when a section has 0 open questions', () => {
    const projection: DocumentProjection = Object.freeze({
      projectId: PROJECT_ID,
      projectRevision: 1,
      projectName: 'Empty',
      generatedAt: '2026-08-29T00:00:00.000Z',
      locale: 'en-US',
      sections: Object.freeze([
        Object.freeze({
          nodeId: FEATURE_ID,
          parentId: null,
          depth: 0,
          headingLevel: 1,
          title: 'No Questions',
          typeTag: 'FEATURE',
          nodeType: 'Feature',
          bodyText: null,
          startDate: null,
          endDate: null,
          durationDays: null,
          effectivePhaseName: null,
          effectivePhaseSource: 'none',
          completed: false,
          acceptanceCriteria: Object.freeze([]),
          acceptanceRatioText: null,
          openQuestions: Object.freeze([]),
          openQuestionsCount: 0,
          siblingIndex: 0,
          siblingSetSize: 1,
        }),
      ]),
      exclusions: Object.freeze({ totalProjectNodes: 1, includedNodeCount: 1, undatedCount: 0, collapsedCount: 0, outOfWindowCount: 0 }),
      style: Object.freeze({ headingFontFamily: 'Calibri', bodyFontFamily: 'Calibri', baseFontSizePt: 11, headingLevelFontSizesPt: Object.freeze({ 1: 20, 2: 16, 3: 14, 4: 12, 5: 11, 6: 11 }) }),
    });
    const doc = buildDocxDocument(projection, { generatedAtISO: '2026-08-29T00:00:00.000Z' });
    expect(doc).toBeDefined();
  });

  it('builds a 2-column metadata table only from present rows', () => {
    const table = metadataTable([
      { label: 'Theme', value: 'Core Engine' },
      { label: 'Phase', value: null },
      { label: 'Status', value: 'In Progress' },
    ]);
    expect(table).not.toBeNull();
    const empty = metadataTable([{ label: 'Phase', value: null }]);
    expect(empty).toBeNull();
  });
});

describe('export filename sanitization (Story 16.4 AC3)', () => {
  it('sanitizes OS reserved characters from feature titles', () => {
    expect(buildFeatureOnePagerFilename('SQLite-OPFS')).toBe('PMApp-Feature-SQLite-OPFS.docx');
    expect(buildFeatureOnePagerFilename('Feature: "A/B" <Test>?')).toBe('PMApp-Feature-Feature-A-B-Test.docx');
  });

  it('falls back to untitled for empty or reserved names', () => {
    expect(sanitizeFilenameBase('')).toBe('untitled');
    expect(sanitizeFilenameBase('   ')).toBe('untitled');
    expect(sanitizeFilenameBase('CON')).toBe('_CON');
  });
});

async function documentXml(bytes: ArrayBuffer): Promise<string> {
  const zip = await JSZip.loadAsync(bytes);
  const file = zip.file('word/document.xml');
  if (!file) throw new Error('word/document.xml missing from the rendered package');
  return file.async('string');
}

describe('Feature 1-Pager metadata table and dependency lines (BF-29d1d7ab)', () => {
  const GENERATED_AT = '2026-08-29T00:00:00.000Z';

  async function renderOnePager(
    meta: { metadataRows?: readonly { label: string; value: string | null }[]; dependencyLines?: readonly string[] },
  ): Promise<string> {
    const built = projectFeatureOnePager({
      projectId: PROJECT_ID,
      projectRevision: 7,
      projectName: 'My Product Vision',
      featureNodeId: FEATURE_ID,
      nodes: makeNodes(),
      phases: [],
      unlockEdges: makeEdges(),
      openQuestionsByNode: makeQuestions(),
      generatedAt: GENERATED_AT,
      locale: 'en-US',
    });
    if (!('projection' in built)) throw new Error(`projection failed: ${built.error}`);
    return documentXml(await renderDocx(built.projection, { generatedAtISO: GENERATED_AT, ...meta }));
  }

  it('renders metadata rows and dependency lines into word/document.xml', async () => {
    const xml = await renderOnePager({
      metadataRows: buildFeatureOnePagerMetadataRows({
        theme: 'Core Engine',
        phase: 'Phase One',
        span: '2026-01-01 → 2026-06-30',
        effort: '5 pt',
        status: 'In progress',
      }),
      dependencyLines: ['Unlocked by: Core Engine', 'Unlocks: Sync Engine'],
    });

    // Metadata rows land inside a table, not loose paragraphs.
    const tableMatch = xml.match(/<w:tbl>[\s\S]*?<\/w:tbl>/);
    expect(tableMatch).not.toBeNull();
    const firstTable = tableMatch![0];
    for (const label of ['Theme', 'Phase', 'Span', 'Effort', 'Status']) {
      expect(firstTable).toContain(label);
    }
    expect(firstTable).toContain('Core Engine');
    expect(firstTable).toContain('Phase One');
    expect(firstTable).toContain('5 pt');
    expect(firstTable).toContain('In progress');

    // Dependency lines and their label render as paragraphs.
    expect(xml).toContain('Dependencies:');
    expect(xml).toContain('Unlocked by: Core Engine');
    expect(xml).toContain('Unlocks: Sync Engine');

    // Adjacent tables must never touch (Word would merge them).
    expect(xml).not.toContain('</w:tbl><w:tbl');
    // The metadata table is followed by a paragraph (the spacer) before the
    // Open Questions callout table.
    const spacerIdx = xml.indexOf('</w:tbl><w:p');
    expect(spacerIdx).toBeGreaterThanOrEqual(0);
    expect(xml.slice(spacerIdx + '</w:tbl>'.length)).toMatch(/^<w:p[ >]/);
  });

  it('omits null and whitespace-only metadata rows', async () => {
    const xml = await renderOnePager({
      metadataRows: [
        { label: 'Theme', value: 'Core Engine' },
        { label: 'Phase', value: null },
        { label: 'Span', value: '   ' },
        { label: 'Status', value: 'In progress' },
      ],
    });

    const firstTable = xml.match(/<w:tbl>[\s\S]*?<\/w:tbl>/)![0];
    expect(firstTable).toContain('Theme');
    expect(firstTable).toContain('Status');
    expect(firstTable).not.toContain('Phase');
    expect(firstTable).not.toContain('Span');
    // No dependency lines requested → no Dependencies heading at all.
    expect(xml).not.toContain('Dependencies:');
  });

  it('suppresses metadata table and dependency block when absent, empty, or all-null', async () => {
    const withoutMeta = await renderOnePager({});
    expect(withoutMeta).not.toContain('Dependencies:');
    expect(withoutMeta).not.toContain('Theme');
    expect(withoutMeta).toContain('Open Questions &amp; Decisions');

    const emptyMeta = await renderOnePager({
      metadataRows: [
        { label: 'Theme', value: null },
        { label: 'Phase', value: '  ' },
      ],
      dependencyLines: [],
    });
    expect(emptyMeta).not.toContain('Dependencies:');
    // Only the Open Questions callout table remains.
    expect(emptyMeta.match(/<w:tbl>/g) ?? []).toHaveLength(1);
  });

  it('omits the metadata table entirely when the projection has no open questions either', async () => {
    const projection: DocumentProjection = Object.freeze({
      projectId: PROJECT_ID,
      projectRevision: 1,
      projectName: 'Sparse',
      generatedAt: GENERATED_AT,
      locale: 'en-US',
      sections: Object.freeze([
        Object.freeze({
          nodeId: FEATURE_ID,
          parentId: null,
          depth: 0,
          headingLevel: 1,
          title: 'No Questions',
          typeTag: 'FEATURE',
          nodeType: 'Feature',
          bodyText: null,
          startDate: null,
          endDate: null,
          durationDays: null,
          effectivePhaseName: null,
          effectivePhaseSource: 'none',
          completed: false,
          acceptanceCriteria: Object.freeze([]),
          acceptanceRatioText: null,
          openQuestions: Object.freeze([]),
          openQuestionsCount: 0,
          siblingIndex: 0,
          siblingSetSize: 1,
        }),
      ]),
      exclusions: Object.freeze({ totalProjectNodes: 1, includedNodeCount: 1, undatedCount: 0, collapsedCount: 0, outOfWindowCount: 0 }),
      style: Object.freeze({ headingFontFamily: 'Calibri', bodyFontFamily: 'Calibri', baseFontSizePt: 11, headingLevelFontSizesPt: Object.freeze({ 1: 20, 2: 16, 3: 14, 4: 12, 5: 11, 6: 11 }) }),
    });

    const xml = await documentXml(
      await renderDocx(projection, {
        generatedAtISO: GENERATED_AT,
        metadataRows: [
          { label: 'Theme', value: null },
          { label: 'Phase', value: null },
        ],
        dependencyLines: ['   '],
      }),
    );
    expect(xml).not.toContain('<w:tbl>');
    expect(xml).not.toContain('Dependencies:');
  });

  it('strips XML 1.0 forbidden control characters from metadata values and dependency lines', async () => {
    const xml = await renderOnePager({
      metadataRows: [
        { label: 'Theme', value: 'Core \u0001Engine' },
        { label: 'Phase', value: '\u0001\u001f' },
        { label: 'Effort', value: '5\u001f pt' },
      ],
      dependencyLines: ['Unlocked by: Core \u0001Engine', '\u0001'],
    });

    expect(xml).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/);
    expect(xml).toContain('Core Engine');
    expect(xml).toContain('5 pt');
    expect(xml).toContain('Unlocked by: Core Engine');
    const firstTable = xml.match(/<w:tbl>[\s\S]*?<\/w:tbl>/)![0];
    // The control-char-only Phase row is dropped after sanitization.
    expect(firstTable).not.toContain('Phase');
  });

  it('renders metadata table and dependency lines even when projection.sections is empty', async () => {
    const projection: DocumentProjection = Object.freeze({
      projectId: PROJECT_ID,
      projectRevision: 7,
      projectName: 'My Product Vision',
      generatedAt: GENERATED_AT,
      locale: 'en-US',
      sections: Object.freeze([]),
      exclusions: Object.freeze({ totalProjectNodes: 0, includedNodeCount: 0, undatedCount: 0, collapsedCount: 0, outOfWindowCount: 0 }),
      style: Object.freeze({ headingFontFamily: 'Calibri', bodyFontFamily: 'Calibri', baseFontSizePt: 11, headingLevelFontSizesPt: Object.freeze({ 1: 20, 2: 16, 3: 14, 4: 12, 5: 11, 6: 11 }) }),
    });

    const xml = await documentXml(
      await renderDocx(projection, {
        generatedAtISO: GENERATED_AT,
        metadataRows: [
          { label: 'Theme', value: 'Core Engine' },
          { label: 'Status', value: 'In progress' },
        ],
        dependencyLines: ['Unlocks: Sync Engine'],
      }),
    );

    const tableMatch = xml.match(/<w:tbl>[\s\S]*?<\/w:tbl>/);
    expect(tableMatch).not.toBeNull();
    const metadataTbl = tableMatch![0];
    expect(metadataTbl).toContain('Theme');
    expect(metadataTbl).toContain('Core Engine');
    expect(metadataTbl).toContain('Status');
    expect(metadataTbl).toContain('In progress');

    // The empty-sections fallback must still emit a spacer <w:p> after the table.
    expect(xml).not.toContain('</w:tbl><w:tbl');
    const spacerIdx = xml.indexOf('</w:tbl><w:p');
    expect(spacerIdx).toBeGreaterThanOrEqual(0);
    expect(xml.slice(spacerIdx + '</w:tbl>'.length)).toMatch(/^<w:p[ >]/);

    expect(xml).toContain('Dependencies:');
    expect(xml).toContain('Unlocks: Sync Engine');
  });
});

describe('export worker message handler (BF-29d1d7ab)', () => {
  const GENERATED_AT = '2026-08-29T00:00:00.000Z';
  const REQUEST_ID = '018f3a80-0000-7000-8000-000000000090';

  function onePagerProjection(): DocumentProjection {
    const built = projectFeatureOnePager({
      projectId: PROJECT_ID,
      projectRevision: 7,
      projectName: 'My Product Vision',
      featureNodeId: FEATURE_ID,
      nodes: makeNodes(),
      phases: [],
      unlockEdges: makeEdges(),
      openQuestionsByNode: makeQuestions(),
      generatedAt: GENERATED_AT,
      locale: 'en-US',
    });
    if (!('projection' in built)) throw new Error(`projection failed: ${built.error}`);
    return built.projection;
  }

  function docxRequest() {
    return {
      type: 'ExportDocx' as const,
      requestId: REQUEST_ID,
      format: 'docx' as const,
      projection: onePagerProjection(),
      metadataRows: buildFeatureOnePagerMetadataRows({
        theme: 'Core Engine',
        phase: 'Phase One',
        span: '2026-01-01 → 2026-06-30',
        effort: '5 pt',
        status: 'In progress',
      }),
      dependencyLines: ['Unlocked by: Core Engine', 'Unlocks: Sync Engine'],
      projectId: PROJECT_ID,
      projectRevision: 7,
      filename: 'one-pager.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    };
  }

  function dispatch(
    handler: (event: MessageEvent) => Promise<void> | void,
    data: unknown,
  ): Promise<void> {
    return Promise.resolve(handler({ data } as MessageEvent));
  }

  it('forwards metadataRows and dependencyLines to renderDocx and posts ExportDocxResult', async () => {
    const posted: ExportWorkerResponse[] = [];
    const handler = createExportWorkerMessageHandler((resp) => {
      posted.push(resp);
    });

    await dispatch(handler, docxRequest());

    expect(posted).toHaveLength(1);
    const response = posted[0];
    expect(response.type).toBe('ExportDocxResult');
    if (response.type !== 'ExportDocxResult') throw new Error('expected ExportDocxResult');
    expect(response.requestId).toBe(REQUEST_ID);

    const validation = await validateDocx(response.bytes);
    expect(validation.valid).toBe(true);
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
    expect(text).toContain('Unlocked by: Core Engine');
    expect(text).toContain('Unlocks: Sync Engine');
  });

  it('posts ExportWorkerFailed when postMessage throws on the rendered result', async () => {
    const posted: ExportWorkerResponse[] = [];
    let calls = 0;
    const handler = createExportWorkerMessageHandler((resp) => {
      calls += 1;
      if (calls === 1) throw new Error('Clone failed');
      posted.push(resp);
    });

    await dispatch(handler, docxRequest());

    expect(calls).toBe(2);
    expect(posted).toEqual([
      {
        type: 'ExportWorkerFailed',
        requestId: REQUEST_ID,
        format: 'docx',
        projectId: PROJECT_ID,
        projectRevision: 7,
        reason: 'Clone failed',
      },
    ]);
  });

  it('ignores malformed messages without posting', async () => {
    const posted: ExportWorkerResponse[] = [];
    const handler = createExportWorkerMessageHandler((resp) => {
      posted.push(resp);
    });

    await dispatch(handler, null);
    await dispatch(handler, undefined);

    expect(posted).toHaveLength(0);
  });
});

/* ── Standalone acceptance criteria rendering (BF-f60b9ef4) ───────────────── */

describe('buildDocxDocument standalone acceptance criteria', () => {
  const GENERATED_AT = '2026-12-13T00:00:00.000Z';

  function section(nodeId: string, title: string, headingLevel: number): DocumentProjection['sections'][number] {
    return Object.freeze({
      nodeId,
      parentId: null,
      depth: headingLevel - 1,
      headingLevel,
      title,
      typeTag: 'FEATURE',
      nodeType: 'Feature',
      bodyText: null,
      startDate: null,
      endDate: null,
      durationDays: null,
      effectivePhaseName: null,
      effectivePhaseSource: 'none',
      completed: false,
      acceptanceCriteria: Object.freeze([]),
      acceptanceRatioText: null,
      openQuestions: Object.freeze([]),
      openQuestionsCount: 0,
      siblingIndex: 0,
      siblingSetSize: 1,
    });
  }

  function standalone(
    overrides: Partial<NonNullable<DocumentProjection['standaloneCriteria']>[number]> = {},
  ): NonNullable<DocumentProjection['standaloneCriteria']>[number] {
    return Object.freeze({
      nodeId: overrides.nodeId ?? 'ac-1',
      parentId: overrides.parentId === undefined ? 'excluded-feature' : overrides.parentId,
      title: overrides.title ?? 'Survives restart',
      bodyText: overrides.bodyText === undefined ? 'VerifiedByTest' : overrides.bodyText,
      completed: overrides.completed ?? true,
      startDate: overrides.startDate === undefined ? '2026-02-02' : overrides.startDate,
      endDate: overrides.endDate === undefined ? '2026-02-11' : overrides.endDate,
      durationDays: overrides.durationDays === undefined ? 10 : overrides.durationDays,
    });
  }

  function projection(
    sections: readonly DocumentProjection['sections'][number][],
    standaloneCriteria?: DocumentProjection['standaloneCriteria'],
  ): DocumentProjection {
    return Object.freeze({
      projectId: PROJECT_ID,
      projectRevision: 7,
      projectName: 'My Product Vision',
      generatedAt: GENERATED_AT,
      locale: 'en-US',
      sections: Object.freeze([...sections]),
      ...(standaloneCriteria === undefined ? {} : { standaloneCriteria }),
      exclusions: Object.freeze({ totalProjectNodes: 3, includedNodeCount: 3, undatedCount: 0, collapsedCount: 0, outOfWindowCount: 0 }),
      style: Object.freeze({
        headingFontFamily: 'Calibri',
        bodyFontFamily: 'Calibri',
        baseFontSizePt: 11,
        headingLevelFontSizesPt: Object.freeze({ 1: 20, 2: 16, 3: 14, 4: 12, 5: 11, 6: 11 }),
      }),
    });
  }

  it('renders checkboxes, a formatted date range and the brief even when sections are empty', async () => {
    const bytes = await renderDocx(
      projection([], Object.freeze([standalone(), standalone({ nodeId: 'ac-2', title: 'Second', completed: false, bodyText: null, startDate: null, endDate: null, durationDays: null })])),
      { generatedAtISO: GENERATED_AT },
    );
    expect((await validateDocx(bytes)).valid).toBe(true);
    const xml = await documentXml(bytes);

    expect(xml).toContain('Standalone Acceptance Criteria');
    expect(xml).toContain('☑');
    expect(xml).toContain('☐');
    expect(xml).toContain('Survives restart');
    expect(xml).toContain('Feb 2, 2026 – Feb 11, 2026');
    expect(xml).toContain('VerifiedByTest');
    // A date range renders only when both bounds exist.
    expect(xml).not.toContain('null');
  });

  it('omits the standalone heading when standaloneCriteria is absent or empty', async () => {
    const absent = await documentXml(await renderDocx(projection([section('f-1', 'Feature One', 1)]), { generatedAtISO: GENERATED_AT }));
    expect(absent).not.toContain('Standalone Acceptance Criteria');

    const empty = await documentXml(
      await renderDocx(projection([section('f-1', 'Feature One', 1)], Object.freeze([])), { generatedAtISO: GENERATED_AT }),
    );
    expect(empty).not.toContain('Standalone Acceptance Criteria');
    expect(empty).toBe(absent);
  });

  it('strips XML 1.0 forbidden control characters from standalone criterion text', async () => {
    const xml = await documentXml(
      await renderDocx(
        projection([], Object.freeze([
          standalone({ title: 'Survives \u0001restart', bodyText: 'Brief\u0002\u001f text' }),
        ])),
        { generatedAtISO: GENERATED_AT },
      ),
    );
    expect(xml).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/);
    expect(xml).toContain('Survives restart');
    expect(xml).toContain('Brief text');
  });

  it('uses the Heading1 outline level, matching root sections, in a mixed document', async () => {
    const xml = await documentXml(
      await renderDocx(
        projection([section('t-1', 'Theme Section', 1), section('f-1', 'Feature Section', 2)], Object.freeze([standalone()])),
        { generatedAtISO: GENERATED_AT },
      ),
    );

    const paragraphOf = (needle: string): string => {
      const index = xml.indexOf(needle);
      expect(index).toBeGreaterThanOrEqual(0);
      return xml.slice(xml.lastIndexOf('<w:p>', index) >= 0 ? xml.lastIndexOf('<w:p>', index) : xml.lastIndexOf('<w:p ', index), index);
    };

    // Root section and standalone block share the same outline level, so the
    // standalone rows never nest beneath a preceding unrelated section.
    expect(paragraphOf('Theme Section')).toContain('<w:pStyle w:val="Heading1"/>');
    expect(paragraphOf('Standalone Acceptance Criteria')).toContain('<w:pStyle w:val="Heading1"/>');
    expect(paragraphOf('Feature Section')).toContain('<w:pStyle w:val="Heading2"/>');
  });
});

describe('summaryDataTable row-width contract (BF-1f20e694)', () => {
  const GENERATED_AT = '2026-12-20T00:00:00.000Z';

  function summaryProjection(tables: readonly DocumentSummaryTable[]): DocumentProjection {
    return Object.freeze({
      projectId: PROJECT_ID,
      projectRevision: 7,
      projectName: 'My Product Vision',
      generatedAt: GENERATED_AT,
      locale: 'en-US',
      sections: Object.freeze([]),
      summaryTables: tables,
      exclusions: Object.freeze({ totalProjectNodes: 0, includedNodeCount: 0, undatedCount: 0, collapsedCount: 0, outOfWindowCount: 0 }),
      style: Object.freeze({
        headingFontFamily: 'Calibri',
        bodyFontFamily: 'Calibri',
        baseFontSizePt: 11,
        headingLevelFontSizesPt: Object.freeze({ 1: 20, 2: 16, 3: 14, 4: 12, 5: 11, 6: 11 }),
      }),
    });
  }

  function tableRowXmls(xml: string): string[] {
    return xml.match(/<w:tr>[\s\S]*?<\/w:tr>/g) ?? [];
  }

  it('throws RangeError when a row is wider than its declared columns', () => {
    const wide: DocumentSummaryTable = { title: 'Wide', columns: ['A'], rows: [['first', 'second']] };
    expect(() => summaryDataTable(wide)).toThrowError(RangeError);
    expect(() => summaryDataTable(wide)).toThrowError(
      'Summary table "Wide" row 0 has 2 cells, exceeding the 1 declared column.',
    );
  });

  it('throws RangeError for a non-empty row on a 0-column table', () => {
    const orphaned: DocumentSummaryTable = { title: 'No Columns', columns: [], rows: [['orphan']] };
    expect(() => summaryDataTable(orphaned)).toThrowError(RangeError);
    expect(() => summaryDataTable(orphaned)).toThrowError(
      'Summary table "No Columns" row 0 has 1 cell, exceeding the 0 declared columns.',
    );
  });

  it('returns a heading-only block for a 0-column table with no rows', () => {
    expect(summaryDataTable({ title: 'No Columns', columns: [], rows: [] })).toHaveLength(1);
  });

  it('right-pads short rows to the declared column count', async () => {
    const table: DocumentSummaryTable = { title: 'Short', columns: ['A', 'B'], rows: [['only-first']] };
    expect(summaryDataTable(table)).toHaveLength(2);

    const bytes = await renderDocx(summaryProjection([table]), { generatedAtISO: GENERATED_AT });
    expect((await validateDocx(bytes)).valid).toBe(true);
    const rows = tableRowXmls(await documentXml(bytes));
    expect(rows).toHaveLength(2);
    // Header + body row each carry both declared columns; the padded cell renders blank.
    expect(rows[0].match(/<w:tc>/g) ?? []).toHaveLength(2);
    expect(rows[1].match(/<w:tc>/g) ?? []).toHaveLength(2);
    expect(rows[1]).toContain('only-first');
  });

  it('materializes mutable and frozen sparse rows with blank cells at unassigned positions', async () => {
    const mutableRow = new Array<string>(2);
    mutableRow[1] = 'second';
    const frozenSparse = new Array<string>(2);
    frozenSparse[1] = 'second';
    const frozenRow: readonly string[] = Object.freeze(frozenSparse);
    expect(0 in mutableRow).toBe(false);
    expect(0 in frozenRow).toBe(false);

    for (const row of [mutableRow, frozenRow]) {
      const table: DocumentSummaryTable = { title: 'Sparse', columns: ['A', 'B'], rows: [row] };
      expect(summaryDataTable(table)).toHaveLength(2);

      const bytes = await renderDocx(summaryProjection([table]), { generatedAtISO: GENERATED_AT });
      expect((await validateDocx(bytes)).valid).toBe(true);
      const rows = tableRowXmls(await documentXml(bytes));
      expect(rows).toHaveLength(2);
      expect(rows[1]).toContain('second');
      expect(rows[1]).not.toContain('undefined');
      // The unassigned (index 0) cell renders blank; the assigned one carries the text.
      const cells = rows[1].match(/<w:tc>[\s\S]*?<\/w:tc>/g) ?? [];
      expect(cells).toHaveLength(2);
      expect(cells[0]).not.toContain('second');
      expect(cells[1]).toContain('second');
    }
    // The caller's mutable sparse row is left untouched.
    expect(0 in mutableRow).toBe(false);
  });

  it('rejects with RangeError when a projection carries a wider-than-declared summary row', async () => {
    const projection = summaryProjection([{ title: 'Wide', columns: ['A'], rows: [['first', 'second']] }]);
    await expect(renderDocx(projection, { generatedAtISO: GENERATED_AT })).rejects.toThrowError(RangeError);
    await expect(renderDocx(projection, { generatedAtISO: GENERATED_AT })).rejects.toThrowError(
      'Summary table "Wide" row 0 has 2 cells, exceeding the 1 declared column.',
    );
  });

  it('rejects with RangeError when a projection carries a 0-column table with a non-empty row', async () => {
    const projection = summaryProjection([{ title: 'No Columns', columns: [], rows: [['orphan']] }]);
    await expect(renderDocx(projection, { generatedAtISO: GENERATED_AT })).rejects.toThrowError(RangeError);
  });
});
