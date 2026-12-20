import { describe, expect, it, vi } from 'vitest';
import { horizonGanttZoom, resolveGanttVisibleScope } from './gantt-scope';
import {
  captureGanttExportFields,
  GanttExportSessionTracker,
  resolveGanttExportScope,
  resolveGanttExportWindow,
} from './resolve-gantt-export-scope';
import { ViewStateCoalescer } from '../view-state/view-state-coalescer';
import type { InteractionStatePort, PutViewStateResult } from '../view-state/interaction-state.port';
import {
  createViewStateSnapshot,
  type ViewId,
  type ViewStateFields,
  type ViewStatePatch,
} from '../../contracts/view-state';
import type { GanttProjection, GanttRow } from '../../contracts/gantt';

// Same project the pre-existing export-scope fixtures use.
const PROJECT_ID = '018f6c40-1111-7000-8000-000000000001';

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

const mockProjection: GanttProjection = {
  projectId: '018f6c40-1111-7000-8000-000000000001',
  projectRevision: 1,
  rows: [
    createMockRow({ nodeId: 'node-1', startDate: '2026-06-01', endDate: '2026-06-15' }),
    createMockRow({ nodeId: 'node-2', startDate: '2026-07-01', endDate: '2026-07-20' }),
    createMockRow({ nodeId: 'node-3', startDate: '2026-08-10', endDate: '2026-08-30' }),
  ],
  totalProjectNodes: 5,
  datedNodeCount: 3,
  undatedCount: 2,
  minProjectDate: '2026-06-01',
  maxProjectDate: '2026-08-30',
};

const window = {
  dateWindowStart: '2026-06-10',
  dateWindowEnd: '2026-07-15',
  granularity: 'month' as const,
};

describe('resolveGanttExportScope (Story 8.1 Task 4)', () => {
  it('orderedNodeIds matches resolveGanttVisibleScope visibleRows order exactly (no reimplementation)', () => {
    const input = { projection: mockProjection, window };
    const scope = resolveGanttExportScope(input);
    const direct = resolveGanttVisibleScope(input);
    expect(scope.orderedNodeIds).toEqual(direct.visibleRows.map((r) => r.nodeId));
    expect(scope.orderedNodeIds).toEqual(['node-1', 'node-2']);
  });

  it('passes counts and window through byte-for-byte identical to the direct call', () => {
    const input = { projection: mockProjection, window };
    const scope = resolveGanttExportScope(input);
    const direct = resolveGanttVisibleScope(input);
    expect(scope.undatedCount).toBe(direct.undatedCount);
    expect(scope.outOfWindowCount).toBe(direct.outOfWindowCount);
    expect(scope.collapsedCount).toBe(direct.collapsedCount);
    expect(scope.window).toEqual(direct.window);
    expect(scope.undatedCount).toBe(2);
    expect(scope.outOfWindowCount).toBe(1);
    expect(scope.collapsedCount).toBe(0);
  });

  it('carries projectId and projectRevision from the projection', () => {
    const scope = resolveGanttExportScope({ projection: mockProjection, window });
    expect(scope.projectId).toBe(mockProjection.projectId);
    expect(scope.projectRevision).toBe(mockProjection.projectRevision);
  });
});

const shortProjection: GanttProjection = {
  ...mockProjection,
  rows: [
    createMockRow({ nodeId: 'node-1', startDate: '2026-06-10', endDate: '2026-06-20' }),
    createMockRow({ nodeId: 'node-2', startDate: '2026-07-01', endDate: '2026-07-15' }),
  ],
  datedNodeCount: 2,
  undatedCount: 0,
  minProjectDate: '2026-06-10',
  maxProjectDate: '2026-07-15',
};

/** A store whose writes only land when the test resolves the deferred port. */
function makeGanttStore(initial: Partial<ViewStateFields>) {
  const state = {
    fields: createViewStateSnapshot({ projectId: PROJECT_ID, viewId: 'gantt', viewStateRevision: 1, fields: initial }),
  };
  const calls: ViewStatePatch[] = [];
  const resolvers: ((result: PutViewStateResult) => void)[] = [];
  const port: InteractionStatePort = {
    getViewState: vi.fn(async () => state.fields),
    putViewState: vi.fn((projectId: string, viewId: ViewId, baseRevision: number, patch: ViewStatePatch) => {
      calls.push(patch);
      return new Promise<PutViewStateResult>((resolveResult) => {
        resolvers.push((result) => {
          if (result.kind === 'Applied') state.fields = result.snapshot;
          resolveResult(result);
        });
      });
    }),
  };
  return {
    state,
    calls,
    port,
    apply: (index: number) => {
      const patch = calls[index];
      resolvers[index]({
        kind: 'Applied' as const,
        snapshot: createViewStateSnapshot({
          projectId: PROJECT_ID,
          viewId: 'gantt',
          viewStateRevision: state.fields.viewStateRevision + 1,
          fields: { ...state.fields.fields, ...patch },
        }),
      });
    },
    fail: (index: number, code = 'FAILED') => {
      resolvers[index]({
        kind: 'Failed' as const,
        code,
        cause: code === 'UNSUPPORTED_NEWER_SCHEMA' ? 'refused' : 'disk full',
        snapshot: null,
      });
    },
  };
}

const flushMicrotasks = (): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('resolveGanttExportWindow & coherent session capture (BF-c080cec2)', () => {
  it.each(['week', 'month', 'quarter'] as const)(
    'matches horizonGanttZoom for the %s scale when not fitted',
    (granularity) => {
      const window = resolveGanttExportWindow({
        projection: shortProjection,
        dateWindowStart: null,
        dateWindowEnd: null,
        granularity,
        viewportWidth: 840,
      });

      const ruler = horizonGanttZoom('2026-06-10', '2026-07-15', 840, granularity);
      expect(window.dateWindowStart).toBe(ruler.dateWindowStart);
      expect(window.dateWindowEnd).toBe(ruler.dateWindowEnd);
      expect(window.granularity).toBe(granularity);
      // The whole point: not the raw bounds the projection/store reported.
      expect(window.dateWindowStart).not.toBe('2026-06-10');
      expect(Object.isFrozen(window)).toBe(true);
    },
  );

  it('treats an explicit fitted: false like omitted', () => {
    const omitted = resolveGanttExportWindow({ projection: shortProjection, granularity: 'month' });
    const explicit = resolveGanttExportWindow({
      projection: shortProjection,
      granularity: 'month',
      fitted: false,
    });
    expect(explicit).toEqual(omitted);
  });

  it('applies horizonGanttZoom to saved narrow view-state dates and matches preview + PPTX scope', () => {
    const window = resolveGanttExportWindow({
      projection: mockProjection,
      dateWindowStart: '2026-06-10',
      dateWindowEnd: '2026-07-15',
      granularity: 'month',
      fitted: false,
    });
    expect(window).toEqual({
      dateWindowStart: '2026-06-01',
      dateWindowEnd: '2026-11-30',
      granularity: 'month',
    });

    const preview = resolveGanttExportScope({ projection: mockProjection, window });
    const pptx = resolveGanttVisibleScope({ projection: mockProjection, window });

    expect(preview.orderedNodeIds).toEqual(['node-1', 'node-2', 'node-3']);
    expect(preview.outOfWindowCount).toBe(0);
    expect(pptx.window).toEqual(window);
    expect(pptx.visibleRows.map((r) => r.nodeId)).toEqual(preview.orderedNodeIds);
    expect(pptx.outOfWindowCount).toBe(preview.outOfWindowCount);
    expect(pptx.undatedCount).toBe(preview.undatedCount);
  });

  it('preserves raw bounds when fitted: true', () => {
    const window = resolveGanttExportWindow({
      projection: mockProjection,
      dateWindowStart: '2026-06-10',
      dateWindowEnd: '2026-07-15',
      granularity: 'month',
      fitted: true,
    });
    expect(window).toEqual({
      dateWindowStart: '2026-06-10',
      dateWindowEnd: '2026-07-15',
      granularity: 'month',
    });

    const preview = resolveGanttExportScope({ projection: mockProjection, window });
    expect(preview.orderedNodeIds).toEqual(['node-1', 'node-2']);
    expect(preview.outOfWindowCount).toBe(1);
  });

  it('extends past the default horizon for long projects and handles null projection dates', () => {
    const longProject: GanttProjection = {
      ...mockProjection,
      minProjectDate: '2026-06-10',
      maxProjectDate: '2028-03-15',
    };
    const longWindow = resolveGanttExportWindow({
      projection: longProject,
      granularity: 'month',
      viewportWidth: 1200,
    });
    expect(longWindow.dateWindowStart).toBe('2026-06-01');
    expect(longWindow.dateWindowEnd).toBe('2028-03-15');

    const undatedProject: GanttProjection = {
      ...mockProjection,
      rows: [],
      datedNodeCount: 0,
      minProjectDate: null,
      maxProjectDate: null,
    };
    expect(resolveGanttExportWindow({ projection: undatedProject })).toEqual({
      dateWindowStart: '2026-01-01',
      dateWindowEnd: '2026-12-31',
      granularity: 'month',
    });
  });

  it('waits for a deferred Fit write before reading, and reports fitted: true with the new bounds', async () => {
    const store = makeGanttStore({
      dateWindowStart: '2026-01-01',
      dateWindowEnd: '2026-12-31',
      granularity: 'month',
    });
    const coalescer = new ViewStateCoalescer(store.port, 10_000);
    coalescer.setSnapshot(store.state.fields);

    const session = new GanttExportSessionTracker();
    session.syncLifecycle(true, PROJECT_ID);

    // Fit: GanttView sets `fitted` and emits the new range synchronously.
    session.recordViewStatePatch({ dateWindowStart: '2026-06-10', dateWindowEnd: '2026-07-15' });
    coalescer.submitPatch(PROJECT_ID, 'gantt', {
      dateWindowStart: '2026-06-10',
      dateWindowEnd: '2026-07-15',
    });

    const readFields = vi.fn(async () => (await store.port.getViewState(PROJECT_ID, 'gantt')).fields);
    let settled: unknown = 'unsettled';
    const capture = captureGanttExportFields({
      projectId: PROJECT_ID,
      requireActiveSession: true,
      session,
      flushAndSettle: () => coalescer.flushAndSettle(PROJECT_ID, 'gantt'),
      readFields,
    }).then((r) => {
      settled = r;
      return r;
    });

    await flushMicrotasks();
    expect(store.calls).toHaveLength(1);
    expect(readFields).not.toHaveBeenCalled();
    expect(settled).toBe('unsettled');

    store.apply(0);
    const result = await capture;

    expect(readFields).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('capture unexpectedly blocked');
    expect(result.fitted).toBe(true);
    expect(result.fields.dateWindowStart).toBe('2026-06-10');
    expect(result.fields.dateWindowEnd).toBe('2026-07-15');
  });

  it('blocks the export when the Fit write fails instead of mixing live fitted with stale bounds', async () => {
    const store = makeGanttStore({
      dateWindowStart: '2026-01-01',
      dateWindowEnd: '2026-12-31',
      granularity: 'month',
    });
    const coalescer = new ViewStateCoalescer(store.port, 10_000);
    coalescer.setSnapshot(store.state.fields);

    const session = new GanttExportSessionTracker();
    session.syncLifecycle(true, PROJECT_ID);
    session.recordViewStatePatch({ dateWindowStart: '2026-06-10', dateWindowEnd: '2026-07-15' });
    coalescer.submitPatch(PROJECT_ID, 'gantt', {
      dateWindowStart: '2026-06-10',
      dateWindowEnd: '2026-07-15',
    });

    const readFields = vi.fn(async () => (await store.port.getViewState(PROJECT_ID, 'gantt')).fields);
    const capture = captureGanttExportFields({
      projectId: PROJECT_ID,
      requireActiveSession: true,
      session,
      flushAndSettle: () => coalescer.flushAndSettle(PROJECT_ID, 'gantt'),
      readFields,
    });

    await flushMicrotasks();
    store.fail(0);
    const result = await capture;

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('capture unexpectedly succeeded');
    expect(result.reason).toBe('FlushFailed');
    expect(result.cause).toBe('disk full');
    expect(readFields).not.toHaveBeenCalled();
  });

  it('invalidates the capture on a same-project scale change during a deferred read', async () => {
    const session = new GanttExportSessionTracker();
    session.syncLifecycle(true, PROJECT_ID);
    session.recordViewStatePatch({ dateWindowStart: '2026-06-10', dateWindowEnd: '2026-07-15' });

    let resolveRead: ((fields: ViewStateFields) => void) | null = null;
    const capture = captureGanttExportFields({
      projectId: PROJECT_ID,
      requireActiveSession: true,
      session,
      flushAndSettle: async () => ({ ok: true as const }),
      readFields: () => new Promise<ViewStateFields>((resolveFields) => {
        resolveRead = resolveFields;
      }),
    });

    await flushMicrotasks();
    expect(resolveRead).not.toBeNull();
    // The user switches to the Week scale mid-read: GanttView sets fitted false.
    session.recordViewStatePatch({ granularity: 'week' });
    resolveRead!(createViewStateSnapshot({
      projectId: PROJECT_ID,
      viewId: 'gantt',
      viewStateRevision: 2,
      fields: { dateWindowStart: '2026-06-10', dateWindowEnd: '2026-07-15', granularity: 'month' },
    }).fields);

    const result = await capture;
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('capture unexpectedly succeeded');
    expect(result.reason).toBe('SessionChanged');
  });

  it('invalidates the capture when Gantt is left and reopened on the same project mid-read', async () => {
    const session = new GanttExportSessionTracker();
    session.syncLifecycle(true, PROJECT_ID);
    session.recordViewStatePatch({ dateWindowStart: '2026-06-10', dateWindowEnd: '2026-07-15' });

    let resolveRead: ((fields: ViewStateFields) => void) | null = null;
    const capture = captureGanttExportFields({
      projectId: PROJECT_ID,
      requireActiveSession: true,
      session,
      flushAndSettle: async () => ({ ok: true as const }),
      readFields: () => new Promise<ViewStateFields>((resolveFields) => {
        resolveRead = resolveFields;
      }),
    });

    await flushMicrotasks();
    // Leave Gantt (Outline), then reopen it: a new session, `fitted` reset to false.
    session.syncLifecycle(false, PROJECT_ID);
    session.syncLifecycle(true, PROJECT_ID);
    expect(session.snapshot().fitted).toBe(false);
    resolveRead!(createViewStateSnapshot({
      projectId: PROJECT_ID,
      viewId: 'gantt',
      viewStateRevision: 2,
      fields: { dateWindowStart: '2026-06-10', dateWindowEnd: '2026-07-15' },
    }).fields);

    const result = await capture;
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('capture unexpectedly succeeded');
    expect(result.reason).toBe('SessionChanged');
  });

  it('cross-view PPTX capture flushes pending Gantt writes and always reports fitted: false', async () => {
    const store = makeGanttStore({
      dateWindowStart: '2026-06-10',
      dateWindowEnd: '2026-07-15',
      granularity: 'month',
    });
    const coalescer = new ViewStateCoalescer(store.port, 10_000);
    coalescer.setSnapshot(store.state.fields);

    const session = new GanttExportSessionTracker();
    // Gantt was fitted earlier, then the user previewed from the Outline view.
    session.syncLifecycle(true, PROJECT_ID);
    session.recordViewStatePatch({ dateWindowStart: '2026-06-10', dateWindowEnd: '2026-07-15' });
    session.syncLifecycle(false, PROJECT_ID);

    coalescer.submitPatch(PROJECT_ID, 'gantt', { granularity: 'month' });

    const readFields = vi.fn(async () => (await store.port.getViewState(PROJECT_ID, 'gantt')).fields);
    const capture = captureGanttExportFields({
      projectId: PROJECT_ID,
      requireActiveSession: false,
      session,
      flushAndSettle: () => coalescer.flushAndSettle(PROJECT_ID, 'gantt'),
      readFields,
    });

    await flushMicrotasks();
    expect(readFields).not.toHaveBeenCalled();
    store.apply(0);
    const result = await capture;

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('capture unexpectedly blocked');
    expect(result.fitted).toBe(false);

    const window = resolveGanttExportWindow({
      projection: mockProjection,
      dateWindowStart: result.fields.dateWindowStart,
      dateWindowEnd: result.fields.dateWindowEnd,
      granularity: result.fields.granularity,
      fitted: result.fitted,
    });
    expect(window).toEqual({
      dateWindowStart: '2026-06-01',
      dateWindowEnd: '2026-11-30',
      granularity: 'month',
    });
  });

  it('rejects an inactive session when the active one is required', async () => {
    const session = new GanttExportSessionTracker();
    const result = await captureGanttExportFields({
      projectId: PROJECT_ID,
      requireActiveSession: true,
      session,
      flushAndSettle: async () => ({ ok: true as const }),
      readFields: async () => {
        throw new Error('readFields must not run for an inactive session');
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('capture unexpectedly succeeded');
    expect(result.reason).toBe('SessionChanged');
  });

  it('tracks fitted and session versions across the GanttView transitions', () => {
    const session = new GanttExportSessionTracker();
    const initial = session.snapshot();
    expect(initial).toEqual({ active: false, projectId: null, sessionId: 0, version: 0, fitted: false });

    // Repeating an identical lifecycle sync is a no-op, not a new session.
    session.syncLifecycle(false, null);
    expect(session.snapshot()).toEqual(initial);

    session.syncLifecycle(true, PROJECT_ID);
    const opened = session.snapshot();
    expect(opened.active).toBe(true);
    expect(opened.sessionId).toBe(1);
    expect(opened.fitted).toBe(false);

    session.recordViewStatePatch({ dateWindowStart: '2026-06-10', dateWindowEnd: '2026-07-15' });
    const fittedSnapshot = session.snapshot();
    expect(fittedSnapshot.fitted).toBe(true);
    expect(fittedSnapshot.version).toBeGreaterThan(opened.version);

    // A collapse toggle changes visible rows but never the time window.
    session.recordViewStatePatch({ collapsedNodeIds: ['node-1'] });
    const collapsed = session.snapshot();
    expect(collapsed.fitted).toBe(true);
    expect(collapsed.version).toBeGreaterThan(fittedSnapshot.version);

    // Unrelated patches (e.g. navCollapsed) leave the version alone.
    session.recordViewStatePatch({});
    expect(session.snapshot()).toEqual(collapsed);

    // Selecting a scale returns to the horizon ruler.
    session.recordViewStatePatch({ granularity: 'week' });
    expect(session.snapshot().fitted).toBe(false);

    // A project switch is a new session and resets fitted.
    session.recordViewStatePatch({ dateWindowStart: '2026-06-10' });
    expect(session.snapshot().fitted).toBe(true);
    session.syncLifecycle(true, '018f6c40-2222-7000-8000-000000000002');
    const switched = session.snapshot();
    expect(switched.sessionId).toBe(2);
    expect(switched.fitted).toBe(false);
    expect(session.matches(fittedSnapshot)).toBe(false);
    expect(session.matches(session.snapshot())).toBe(true);
  });

  it('blocks capture when a background Fit flush was refused by a newer schema', async () => {
    const store = makeGanttStore({
      dateWindowStart: '2026-01-01',
      dateWindowEnd: '2026-12-31',
      granularity: 'month',
    });
    const coalescer = new ViewStateCoalescer(store.port, 10_000, 0);
    coalescer.setSnapshot(store.state.fields);

    const session = new GanttExportSessionTracker();
    session.syncLifecycle(true, PROJECT_ID);
    // Fit: `fitted` flips and the new bounds are queued for persistence.
    session.recordViewStatePatch({ dateWindowStart: '2026-06-10', dateWindowEnd: '2026-07-15' });
    coalescer.submitPatch(PROJECT_ID, 'gantt', {
      dateWindowStart: '2026-06-10',
      dateWindowEnd: '2026-07-15',
    });

    // The debounced background flush is refused terminally, before Export opens:
    // nothing is left pending or in flight, but the persisted bounds are stale.
    const background = coalescer.flush(PROJECT_ID, 'gantt');
    await flushMicrotasks();
    store.fail(0, 'UNSUPPORTED_NEWER_SCHEMA');
    await background;

    const readFields = vi.fn(async () => (await store.port.getViewState(PROJECT_ID, 'gantt')).fields);
    const result = await captureGanttExportFields({
      projectId: PROJECT_ID,
      requireActiveSession: true,
      session,
      flushAndSettle: () => coalescer.flushAndSettle(PROJECT_ID, 'gantt'),
      readFields,
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('capture unexpectedly succeeded');
    expect(result.reason).toBe('FlushFailed');
    expect(result.cause).toBe('refused');
    expect(readFields).not.toHaveBeenCalled();
  });

  it('invalidates a deferred cross-view capture when the committed view changes', async () => {
    const session = new GanttExportSessionTracker();
    session.syncLifecycle(false, PROJECT_ID, 'project:outline');

    let resolveRead: ((fields: ViewStateFields) => void) | null = null;
    const readFields = vi.fn(() => new Promise<ViewStateFields>((resolveFields) => {
      resolveRead = resolveFields;
    }));
    const capture = captureGanttExportFields({
      projectId: PROJECT_ID,
      requireActiveSession: false,
      session,
      flushAndSettle: async () => ({ ok: true as const }),
      readFields,
    });

    await flushMicrotasks();
    expect(resolveRead).not.toBeNull();

    // Same project, still not Gantt: the user just moved Outline -> Visual.
    session.syncLifecycle(false, PROJECT_ID, 'project:visual');
    expect(session.snapshot().sessionId).toBe(1);
    resolveRead!(createViewStateSnapshot({
      projectId: PROJECT_ID,
      viewId: 'gantt',
      viewStateRevision: 2,
      fields: { dateWindowStart: '2026-06-10', dateWindowEnd: '2026-07-15', granularity: 'month' },
    }).fields);

    const result = await capture;
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('capture unexpectedly succeeded');
    expect(result.reason).toBe('SessionChanged');
  });

  it('invalidates a deferred cross-view capture when the view mode changes', async () => {
    const session = new GanttExportSessionTracker();
    session.syncLifecycle(false, PROJECT_ID, 'project:outline');

    let resolveRead: ((fields: ViewStateFields) => void) | null = null;
    const capture = captureGanttExportFields({
      projectId: PROJECT_ID,
      requireActiveSession: false,
      session,
      flushAndSettle: async () => ({ ok: true as const }),
      readFields: () => new Promise<ViewStateFields>((resolveFields) => {
        resolveRead = resolveFields;
      }),
    });

    await flushMicrotasks();
    // `project` -> `workspace` overview while the read is still pending.
    session.syncLifecycle(false, PROJECT_ID, 'workspace:outline');
    resolveRead!(createViewStateSnapshot({
      projectId: PROJECT_ID,
      viewId: 'gantt',
      viewStateRevision: 2,
      fields: { dateWindowStart: '2026-06-10', dateWindowEnd: '2026-07-15', granularity: 'month' },
    }).fields);

    const result = await capture;
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('capture unexpectedly succeeded');
    expect(result.reason).toBe('SessionChanged');
  });

  it('keeps a capture valid when no committed view changes, and accepts switching away and back', async () => {
    const session = new GanttExportSessionTracker();
    session.syncLifecycle(false, PROJECT_ID, 'project:outline');
    const unchanged = session.snapshot();

    // Repeating the same committed view (or omitting it) is not a change.
    session.syncLifecycle(false, PROJECT_ID, 'project:outline');
    session.syncLifecycle(false, PROJECT_ID);
    expect(session.snapshot()).toEqual(unchanged);

    // Switching away and back bumps the version, so the stale snapshot no longer matches.
    session.syncLifecycle(false, PROJECT_ID, 'project:visual');
    session.syncLifecycle(false, PROJECT_ID, 'project:outline');
    expect(session.matches(unchanged)).toBe(false);
    // Switching views never opens a new Gantt session nor touches `fitted`.
    expect(session.snapshot().sessionId).toBe(unchanged.sessionId);
    expect(session.snapshot().fitted).toBe(unchanged.fitted);
  });

  it('returns a typed ReadFailed result when readFields rejects after settling succeeds', async () => {
    const session = new GanttExportSessionTracker();
    session.syncLifecycle(true, PROJECT_ID);

    const result = await captureGanttExportFields({
      projectId: PROJECT_ID,
      requireActiveSession: true,
      session,
      flushAndSettle: async () => ({ ok: true as const }),
      readFields: async () => {
        throw new Error('repository unavailable');
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('capture unexpectedly succeeded');
    expect(result.reason).toBe('ReadFailed');
    expect(result.cause).toBe('repository unavailable');
    expect(Object.isFrozen(result)).toBe(true);
  });

  it('uses a fallback cause when readFields rejects with a blank Error or non-Error', async () => {
    const session = new GanttExportSessionTracker();
    session.syncLifecycle(true, PROJECT_ID);

    const blank = await captureGanttExportFields({
      projectId: PROJECT_ID,
      requireActiveSession: true,
      session,
      flushAndSettle: async () => ({ ok: true as const }),
      readFields: async () => {
        throw new Error('   ');
      },
    });
    expect(blank.ok).toBe(false);
    if (blank.ok) throw new Error('capture unexpectedly succeeded');
    expect(blank.reason).toBe('ReadFailed');
    expect(blank.cause).toBe('Failed to read Gantt view state.');
    expect(Object.isFrozen(blank)).toBe(true);

    const nonError = await captureGanttExportFields({
      projectId: PROJECT_ID,
      requireActiveSession: true,
      session,
      flushAndSettle: async () => ({ ok: true as const }),
      readFields: async () => {
        throw 'storage closed';
      },
    });
    expect(nonError.ok).toBe(false);
    if (nonError.ok) throw new Error('capture unexpectedly succeeded');
    expect(nonError.reason).toBe('ReadFailed');
    expect(nonError.cause).toBe('Failed to read Gantt view state.');
    expect(Object.isFrozen(nonError)).toBe(true);
  });

  it('returns a typed ReadFailed result when readFields throws synchronously', async () => {
    const session = new GanttExportSessionTracker();
    session.syncLifecycle(true, PROJECT_ID);

    const result = await captureGanttExportFields({
      projectId: PROJECT_ID,
      requireActiveSession: true,
      session,
      flushAndSettle: async () => ({ ok: true as const }),
      readFields: () => {
        throw new Error('queryViewState is not available');
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('capture unexpectedly succeeded');
    expect(result.reason).toBe('ReadFailed');
    expect(result.cause).toBe('queryViewState is not available');
    expect(Object.isFrozen(result)).toBe(true);
  });

  it('returns a typed ReadFailed result for cross-view capture when readFields rejects', async () => {
    const session = new GanttExportSessionTracker();
    session.syncLifecycle(false, PROJECT_ID, 'project:outline');

    const result = await captureGanttExportFields({
      projectId: PROJECT_ID,
      requireActiveSession: false,
      session,
      flushAndSettle: async () => ({ ok: true as const }),
      readFields: async () => {
        throw new Error('repository unavailable');
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('capture unexpectedly succeeded');
    expect(result.reason).toBe('ReadFailed');
    expect(result.cause).toBe('repository unavailable');
    expect(Object.isFrozen(result)).toBe(true);
  });
});
