import { describe, it, expect } from 'vitest';
import {
  resolveGanttVisibleScope,
  generateHeaderColumns,
  resolveGanttUndatedGroups,
  resolveGanttOutOfWindowGroups,
} from './gantt-scope';
import { projectGantt } from './gantt.projection';
import { resolveGanttExportScope } from './resolve-gantt-export-scope';
import type { GanttProjection, GanttRow } from '../../contracts/gantt';
import type { Node } from '../../domain/tree/node.entity';

function createMockRow(overrides: Partial<GanttRow> & { nodeId: string; startDate: string; endDate: string }): GanttRow {
  return {
    parentId: null,
    depth: 0,
    title: `Row ${overrides.nodeId}`,
    nodeType: 'Feature',
    completed: false,
    siblingIndex: 0,
    siblingSetSize: 1,
    hasChildren: false,
    isCollapsed: false,
    barKind: 'authored',
    durationDays: 10,
    scheduleSourceMode: 'start_end',
    isExplicitOverride: false,
    workstreamId: null,
    workstreamHueIndex: null,
    ...overrides,
  };
}

describe('resolveGanttVisibleScope (Story 7.2 & 7.3)', () => {
  const row1 = createMockRow({
    nodeId: 'node-1',
    startDate: '2026-06-01',
    endDate: '2026-06-15',
  });
  const row2 = createMockRow({
    nodeId: 'node-2',
    startDate: '2026-07-01',
    endDate: '2026-07-20',
  });
  const row3 = createMockRow({
    nodeId: 'node-3',
    startDate: '2026-08-10',
    endDate: '2026-08-30',
  });

  const mockProjection: GanttProjection = {
    projectId: '018f6c40-1111-7000-8000-000000000001',
    projectRevision: 1,
    rows: [row1, row2, row3],
    totalProjectNodes: 5,
    datedNodeCount: 3,
    undatedCount: 2,
    minProjectDate: '2026-06-01',
    maxProjectDate: '2026-08-30',
  };

  it('filters rows intersecting active date window and computes outOfWindowCount', () => {
    const scope = resolveGanttVisibleScope({
      projection: mockProjection,
      window: {
        dateWindowStart: '2026-06-10',
        dateWindowEnd: '2026-07-15',
        granularity: 'month',
      },
    });

    // row1 (ends Jun 15) and row2 (starts Jul 01) intersect window
    // row3 (starts Aug 10) is completely out of window
    expect(scope.visibleRows.map((r) => r.nodeId)).toEqual(['node-1', 'node-2']);
    expect(scope.outOfWindowCount).toBe(1);
    expect(scope.undatedCount).toBe(2);
    expect(scope.totalProjectNodes).toBe(5);
  });

  it('generates monthly header columns accurately (Epic 14: major + minor week guides)', () => {
    const columns = generateHeaderColumns('2026-06-01', '2026-08-31', 'month', 5);
    const majors = columns.filter((c) => c.level === 'major');
    expect(majors.length).toBe(3);
    expect(majors[0].label).toBe('Jun 2026');
    expect(majors[1].label).toBe('Jul 2026');
    expect(majors[2].label).toBe('Aug 2026');
    // Minor week-start guides exist within the months (E14-FR2/AR3).
    const minors = columns.filter((c) => c.level === 'minor');
    expect(minors.length).toBeGreaterThan(0);
    for (const minor of minors) {
      expect(minor.label).toBe('');
      expect(minor.pixelWidth).toBe(0);
    }
  });

  it('generates quarterly header columns accurately (Epic 14: major + minor month guides)', () => {
    const columns = generateHeaderColumns('2026-01-01', '2026-12-31', 'quarter', 2);
    const majors = columns.filter((c) => c.level === 'major');
    expect(majors.length).toBe(4);
    expect(majors[0].label).toBe('Q1 2026');
    expect(majors[1].label).toBe('Q2 2026');
    expect(majors[2].label).toBe('Q3 2026');
    expect(majors[3].label).toBe('Q4 2026');
    // Minor month-start guides exist within the quarters.
    const minors = columns.filter((c) => c.level === 'minor');
    expect(minors.length).toBeGreaterThan(0);
  });

  it('generates weekly header columns with no minor tier (finest granularity)', () => {
    const columns = generateHeaderColumns('2026-06-01', '2026-06-21', 'week', 18);
    expect(columns.every((c) => c.level === 'major')).toBe(true);
    expect(columns.length).toBe(3);
  });
});

/* ── Exclusion disclosures (undated / out-of-window) ─────────────────────── */

function ganttNode(overrides: Partial<Node> & { id: string; position: bigint }): Node {
  return {
    projectId: '018f6c40-1111-7000-8000-0000000000aa',
    parentId: null,
    title: `Node ${overrides.id}`,
    bodyText: null,
    nodeType: 'Feature',
    startDate: null,
    endDate: null,
    durationDays: null,
    scheduleSourceMode: null,
    completed: false,
    effortPoints: null,
    effortPointsDone: null,
    strategicWeight: null,
    phaseId: null,
    deliveryStatus: 'not_started',
    ...overrides,
  };
}

function scheduled(id: string, parentId: string | null, position: bigint, startDate: string, endDate: string): Node {
  return ganttNode({
    id,
    parentId,
    position,
    nodeType: 'Feature',
    startDate,
    endDate,
    durationDays: 5,
    scheduleSourceMode: 'start_end',
  });
}

const PROJECT = '018f6c40-1111-7000-8000-0000000000aa';

/** theme-1(dated) -> [feature-dated, feature-undated, feature-deep -> sub-undated];
 *  theme-2(undated) ; unthemed feature-undated-2 ; unthemed dated feature. */
function sampleNodes(): readonly Node[] {
  return Object.freeze([
    ganttNode({ id: 'theme-1', position: 1000n, nodeType: 'Theme', title: 'Theme One' }),
    scheduled('feature-dated', 'theme-1', 1000n, '2026-06-01', '2026-06-10'),
    ganttNode({ id: 'feature-undated', parentId: 'theme-1', position: 2000n, title: 'Undated Feature' }),
    ganttNode({ id: 'feature-deep', parentId: 'theme-1', position: 3000n, title: 'Deep Feature' }),
    ganttNode({ id: 'sub-undated', parentId: 'feature-deep', position: 1000n, title: 'Undated Sub' }),
    ganttNode({ id: 'theme-2', position: 2000n, nodeType: 'Theme', title: 'Theme Two' }),
    ganttNode({ id: 'feature-unthemed', position: 3000n, title: 'Unthreaded Feature' }),
    scheduled('feature-unthemed-dated', null, 4000n, '2026-06-05', '2026-06-20'),
  ]);
}

describe('resolveGanttUndatedGroups', () => {
  it('groups undated nodes under their nearest Theme, unthemed last, and includes undated children of dated parents', () => {
    const groups = resolveGanttUndatedGroups(sampleNodes());

    // Theme Two is itself undated, so it opens a group and lists itself;
    // unthemed items land in a trailing Ungrouped bucket.
    expect(groups.map((g) => g.themeTitle)).toEqual(['Theme One', 'Theme Two', 'Ungrouped']);
    expect(groups[0].themeId).toBe('theme-1');

    // Datedness derives from dated children only, so an undated child leaves
    // its parent undated too: feature-deep is listed ahead of sub-undated.
    expect(groups[0].items.map((i) => i.nodeId)).toEqual([
      'feature-undated',
      'feature-deep',
      'sub-undated',
    ]);
    expect(groups[1].items.map((i) => i.nodeId)).toEqual(['theme-2']);
    expect(groups[1].themeId).toBe('theme-2');
    expect(groups[2].items.map((i) => i.nodeId)).toEqual(['feature-unthemed']);
    expect(groups[2].themeId).toBeNull();

    const undatedItem = groups[0].items[0];
    expect(undatedItem.startDate).toBeNull();
    expect(undatedItem.endDate).toBeNull();
    expect(undatedItem.canClear).toBe(false);
    expect(undatedItem.title).toBe('Undated Feature');
    expect(undatedItem.nodeType).toBe('Feature');
    expect(undatedItem.themeTitle).toBe('Theme One');
  });

  it('falls back to Untitled Theme when a Theme has no title', () => {
    const nodes = [
      ganttNode({ id: 'blank-theme', position: 1000n, nodeType: 'Theme', title: '' }),
      ganttNode({ id: 'feature', parentId: 'blank-theme', position: 1000n }),
    ];
    const groups = resolveGanttUndatedGroups(nodes);
    expect(groups.map((g) => g.themeTitle)).toEqual(['Untitled Theme']);
  });

  it('lists the same number of undated items as the projection, the scope and the export scope', () => {
    const nodes = sampleNodes();
    const projection = projectGantt({ projectId: PROJECT, projectRevision: 3, nodes });
    const window = {
      dateWindowStart: '2026-06-01',
      dateWindowEnd: '2026-06-30',
      granularity: 'month' as const,
    };

    const countListed = (): number =>
      resolveGanttUndatedGroups(nodes).reduce((total, group) => total + group.items.length, 0);

    expect(countListed()).toBe(projection.undatedCount);
    expect(resolveGanttVisibleScope({ projection, window }).undatedCount).toBe(projection.undatedCount);
    expect(resolveGanttExportScope({ projection, window }).undatedCount).toBe(projection.undatedCount);

    // Collapsing the dated branch hides rows but must not change the count.
    const collapsed = resolveGanttVisibleScope({
      projection,
      window,
      collapsedNodeIds: ['theme-1'],
    });
    expect(collapsed.undatedCount).toBe(projection.undatedCount);
    expect(countListed()).toBe(collapsed.undatedCount);

    // Saving dates on an undated node removes it (and any Theme it alone kept).
    const saved = nodes.map((n) =>
      n.id === 'sub-undated' ? scheduled(n.id, n.parentId, n.position, '2026-06-11', '2026-06-14') : n,
    );
    const projectionAfterSave = projectGantt({ projectId: PROJECT, projectRevision: 4, nodes: saved });
    const listedAfterSave = resolveGanttUndatedGroups(saved).reduce(
      (total, group) => total + group.items.length,
      0,
    );
    expect(projectionAfterSave.undatedCount).toBe(3);
    expect(listedAfterSave).toBe(projectionAfterSave.undatedCount);
    expect(
      resolveGanttExportScope({ projection: projectionAfterSave, window }).undatedCount,
    ).toBe(projectionAfterSave.undatedCount);

    // Clearing the dates again puts the items back in the disclosure.
    const cleared = saved.map((n) =>
      n.id === 'sub-undated'
        ? ganttNode({ id: n.id, parentId: n.parentId, position: n.position })
        : n,
    );
    const projectionAfterClear = projectGantt({ projectId: PROJECT, projectRevision: 5, nodes: cleared });
    const listedAfterClear = resolveGanttUndatedGroups(cleared).reduce(
      (total, group) => total + group.items.length,
      0,
    );
    expect(projectionAfterClear.undatedCount).toBe(projection.undatedCount);
    expect(listedAfterClear).toBe(projectionAfterClear.undatedCount);
    expect(
      resolveGanttExportScope({ projection: projectionAfterClear, window }).undatedCount,
    ).toBe(projectionAfterClear.undatedCount);
  });

  it('includes undated children of a dated parent', () => {
    const nodes = [
      scheduled('parent-feature', null, 1000n, '2026-06-01', '2026-06-30'),
      ganttNode({ id: 'child-undated', parentId: 'parent-feature', position: 1000n }),
    ];
    const groups = resolveGanttUndatedGroups(nodes);
    expect(groups.map((g) => g.themeId)).toEqual([null]);
    expect(groups[0].items.map((i) => i.nodeId)).toEqual(['child-undated']);
  });
});

describe('resolveGanttVisibleScope — outOfWindowRows', () => {
  const row1 = createMockRow({ nodeId: 'node-1', startDate: '2026-06-01', endDate: '2026-06-15' });
  const row2 = createMockRow({ nodeId: 'node-2', startDate: '2026-07-01', endDate: '2026-07-20' });
  const row3 = createMockRow({ nodeId: 'node-3', startDate: '2026-08-10', endDate: '2026-08-30' });
  const projection: GanttProjection = {
    projectId: '018f6c40-1111-7000-8000-000000000001',
    projectRevision: 1,
    rows: [row1, row2, row3],
    totalProjectNodes: 3,
    datedNodeCount: 3,
    undatedCount: 0,
    minProjectDate: '2026-06-01',
    maxProjectDate: '2026-08-30',
  };

  it('collects the excluded rows and agrees with outOfWindowCount', () => {
    const scope = resolveGanttVisibleScope({
      projection,
      window: { dateWindowStart: '2026-06-10', dateWindowEnd: '2026-07-15', granularity: 'month' },
    });
    expect(scope.outOfWindowCount).toBe(1);
    expect(scope.outOfWindowRows?.map((r) => r.nodeId)).toEqual(['node-3']);
  });

  it('returns an empty list when the whole project is inside the window', () => {
    const scope = resolveGanttVisibleScope({
      projection,
      window: { dateWindowStart: '2026-06-01', dateWindowEnd: '2026-12-31', granularity: 'month' },
    });
    expect(scope.outOfWindowCount).toBe(0);
    expect(scope.outOfWindowRows).toEqual([]);
  });
});

describe('resolveGanttOutOfWindowGroups', () => {
  it('groups out-of-window rows by Theme and flags only authored schedules as clearable', () => {
    const nodes = [
      ganttNode({ id: 'theme-1', position: 1000n, nodeType: 'Theme', title: 'Theme One' }),
      scheduled('authored', 'theme-1', 1000n, '2026-08-01', '2026-08-10'),
      ganttNode({ id: 'derived-parent', parentId: 'theme-1', position: 2000n, title: 'Derived Parent' }),
      scheduled('derived-child', 'derived-parent', 1000n, '2026-08-05', '2026-08-06'),
      scheduled('unthemed', null, 2000n, '2026-09-01', '2026-09-02'),
    ];
    const projection = projectGantt({ projectId: PROJECT, projectRevision: 1, nodes });
    const scope = resolveGanttVisibleScope({
      projection,
      window: { dateWindowStart: '2026-01-01', dateWindowEnd: '2026-01-31', granularity: 'month' },
    });
    expect(scope.outOfWindowRows?.length).toBe(scope.outOfWindowCount);

    const groups = resolveGanttOutOfWindowGroups(scope.outOfWindowRows ?? [], nodes);
    expect(groups.map((g) => g.themeTitle)).toEqual(['Theme One', 'Ungrouped']);

    const byId = new Map(groups.flatMap((g) => g.items).map((i) => [i.nodeId, i]));
    expect(byId.get('authored')?.canClear).toBe(true);
    expect(byId.get('authored')?.startDate).toBe('2026-08-01');
    expect(byId.get('authored')?.endDate).toBe('2026-08-10');
    // derived-parent has no authored fields of its own: nothing to clear.
    expect(byId.get('derived-parent')?.canClear).toBe(false);
    expect(byId.get('derived-parent')?.startDate).toBe('2026-08-05');
    expect(byId.get('unthemed')?.themeId).toBeNull();
    expect(byId.get('unthemed')?.canClear).toBe(true);
  });
});
