import { describe, it, expect } from 'vitest';
import { renderGanttPptx } from './gantt-pptx.renderer';
import { renderDocx } from './document-docx.renderer';
import { createNode, type Node } from '../../domain/tree/node.entity';
import { createPhase, type Phase } from '../../domain/phase/phase.entity';
import { projectGantt } from '../../application/gantt/gantt.projection';
import { resolveGanttVisibleScope } from '../../application/gantt/gantt-scope';
import { buildGanttPptxSlidePlan } from '../../application/gantt/gantt-pptx.projection';
import { projectDocument } from '../../application/document/document.projection';
import { projectFeatureOnePager } from '../../application/export/project-document';
import { buildFeatureOnePagerMetadataRows } from '../../application/export/export-document-docx.use-case';
import { validateDocx } from '../../../tests/support/oracles/office-package.oracle';
import type { ViewScope } from '../../contracts/view-scope';

const P = '019ffe00-0000-7000-8000-000000000001';
const R = '019ffe00-0000-7000-8000-000000000010';
const F1 = '019ffe00-0000-7000-8000-000000000020';

describe('Office renderers (Story 8.3/8.4 structural smoke tests)', () => {
  it('renders a structurally valid PPTX (ZIP magic bytes)', async () => {
    const root = createNode({ id: R, projectId: P, position: 0n, title: 'Theme', nodeType: 'Theme' });
    const feat = createNode({
      id: F1, projectId: P, parentId: R, position: 0n, title: 'Feature One', nodeType: 'Feature',
      startDate: '2026-01-01', endDate: '2026-01-15', durationDays: 15, scheduleSourceMode: 'start_end',
    });
    const nodes: Node[] = [root, feat];
    const phases: Phase[] = [];
    const projection = projectGantt({ projectId: P, projectRevision: 1, nodes });
    const scope = resolveGanttVisibleScope({
      projection,
      window: { dateWindowStart: '2026-01-01', dateWindowEnd: '2026-01-31', granularity: 'month' },
    });
    const plan = buildGanttPptxSlidePlan({
      scope,
      phases,
      nodes,
      unlockEdges: [],
      projectName: 'Sample',
      generatedAt: '2026-08-16T12:00:00Z',
    });

    const bytes = await renderGanttPptx(plan);
    expect(bytes.byteLength).toBeGreaterThan(0);
    const view = new Uint8Array(bytes);
    // ZIP local-file-header magic: PK\x03\x04
    expect(view[0]).toBe(0x50);
    expect(view[1]).toBe(0x4B);
    expect(view[2]).toBe(0x03);
    expect(view[3]).toBe(0x04);
  });

  it('renders a structurally valid DOCX (ZIP magic bytes)', async () => {
    const root = createNode({ id: R, projectId: P, position: 0n, title: 'Vision', nodeType: 'Vision', bodyText: 'Body.' });
    const nodes: Node[] = [root];
    const viewScope: ViewScope = {
      kind: 'OutlineVisible',
      projectId: P,
      projectRevision: 1,
      zoomRootId: null,
      orderedNodeIds: [R],
      excluded: [],
    };
    const doc = projectDocument({
      projectId: P,
      projectRevision: 1,
      projectName: 'Sample',
      nodes,
      phases: [],
      scope: viewScope,
      generatedAt: '2026-08-16T12:00:00Z',
      locale: 'en-US',
    });

    const bytes = await renderDocx(doc, { generatedAtISO: '2026-08-16T12:00:00Z' });
    expect(bytes.byteLength).toBeGreaterThan(0);
    const view = new Uint8Array(bytes);
    expect(view[0]).toBe(0x50);
    expect(view[1]).toBe(0x4B);
    expect(view[2]).toBe(0x03);
    expect(view[3]).toBe(0x04);
  });

  it('renders a Feature 1-Pager DOCX with the metadata table and dependency lines', async () => {
    const T = '019ffe00-0000-7000-8000-000000000050';
    const F = '019ffe00-0000-7000-8000-000000000051';
    const U = '019ffe00-0000-7000-8000-000000000052';
    const D = '019ffe00-0000-7000-8000-000000000053';
    const PH = '019ffe00-0000-7000-8000-000000000054';

    const theme = createNode({ id: T, projectId: P, position: 0n, title: 'Core Engine', nodeType: 'Theme' });
    const feature = createNode({
      id: F, projectId: P, parentId: T, position: 0n, title: 'Feature One', nodeType: 'Feature',
      startDate: '2026-01-01', endDate: '2026-06-30', durationDays: 180,
      effortPoints: 5, deliveryStatus: 'in_progress',
      phaseId: PH,
    });
    const upstream = createNode({ id: U, projectId: P, parentId: T, position: 1n, title: 'Storage Spike', nodeType: 'Feature' });
    const downstream = createNode({ id: D, projectId: P, parentId: T, position: 2n, title: 'Sync Engine', nodeType: 'Feature' });

    const built = projectFeatureOnePager({
      projectId: P,
      projectRevision: 1,
      projectName: 'Sample',
      featureNodeId: F,
      nodes: [theme, feature, upstream, downstream],
      phases: [createPhase({ id: PH, projectId: P, name: 'Phase One', position: 0n })],
      unlockEdges: [
        Object.freeze({ id: '019ffe00-0000-7000-8000-000000000060', projectId: P, sourceNodeId: U, targetNodeId: F }),
        Object.freeze({ id: '019ffe00-0000-7000-8000-000000000061', projectId: P, sourceNodeId: F, targetNodeId: D }),
      ],
      generatedAt: '2026-08-16T12:00:00Z',
      locale: 'en-US',
    });
    if (!('projection' in built)) throw new Error(`projection failed: ${built.error}`);

    const bytes = await renderDocx(built.projection, {
      generatedAtISO: '2026-08-16T12:00:00Z',
      metadataRows: buildFeatureOnePagerMetadataRows(built.metadata),
      dependencyLines: built.dependencyLines,
    });

    const view = new Uint8Array(bytes);
    expect(view[0]).toBe(0x50);
    expect(view[1]).toBe(0x4B);
    expect(view[2]).toBe(0x03);
    expect(view[3]).toBe(0x04);

    const validation = await validateDocx(bytes);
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
    expect(text).toContain('Dependencies:');
    expect(text).toContain('Unlocked by: Storage Spike');
    expect(text).toContain('Unlocks: Sync Engine');
  });
});
