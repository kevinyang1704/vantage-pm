import { describe, expect, it, vi } from 'vitest';
import {
  decideProjectSwitch,
  loadAndCommitProjectSwitch,
  loadProjectSwitchData,
  resolveOutgoingSessionFocus,
  type ProjectSwitchLoadedData,
  type ProjectSwitchReadPorts,
} from './decide-project-switch';
import {
  createDefaultSessionViewContext,
  sessionViewContextKey,
} from './session-view-context';

const P1 = '019ffe00-0000-7000-8000-000000000001';
const P2 = '019ffe00-0000-7000-8000-000000000002';

/** Minimal stand-ins for the repository payloads these helpers only pass through. */
type Model = Readonly<{ projectId: string; projectRevision: number; nodes: readonly { id: string; parentId: string | null }[] }>;
type ViewState = Readonly<{ viewId: string; fields: Readonly<{ zoomRootId: string | null; collapsedNodeIds: readonly string[]; focusedThemeId: string | null }> }>;
type Affected = Readonly<{ nodeId: string; cause: string }>;
type Snapshot = Readonly<{ projectId: string; projectRevision: number }>;
type Project = Readonly<{ id: string; name: string }>;

const MODEL: Model = Object.freeze({ projectId: P2, projectRevision: 7, nodes: Object.freeze([]) });
const OUTLINE_VIEW: ViewState = Object.freeze({
  viewId: 'outline',
  fields: Object.freeze({ zoomRootId: null, collapsedNodeIds: Object.freeze([]), focusedThemeId: null }),
});
const VISUAL_VIEW: ViewState = Object.freeze({
  viewId: 'visual',
  fields: Object.freeze({ zoomRootId: null, collapsedNodeIds: Object.freeze([]), focusedThemeId: null }),
});
const GANTT_VIEW: ViewState = Object.freeze({
  viewId: 'gantt',
  fields: Object.freeze({ zoomRootId: null, collapsedNodeIds: Object.freeze([]), focusedThemeId: null }),
});
const AFFECTED: readonly Affected[] = Object.freeze([Object.freeze({ nodeId: 'n1', cause: 'blocked' })]);
const SNAPSHOT: Snapshot = Object.freeze({ projectId: P2, projectRevision: 7 });
const PROJECTS: readonly Project[] = Object.freeze([Object.freeze({ id: P2, name: 'Beta' })]);

/** Read-order log shared by the happy-path assertions. */
function ports(
  log: string[],
  overrides: Partial<{
    queryAnalysisSnapshot: ProjectSwitchReadPorts<Model, ViewState, readonly Affected[], Snapshot, readonly Project[]>['queryAnalysisSnapshot'];
    queryAffectedReasons: () => Promise<readonly Affected[]>;
    queryProjects: () => Promise<readonly Project[]>;
    queryViewState: ProjectSwitchReadPorts<Model, ViewState, readonly Affected[], Snapshot, readonly Project[]>['queryViewState'];
  }> = {},
): ProjectSwitchReadPorts<Model, ViewState, readonly Affected[], Snapshot, readonly Project[]> {
  return {
    queryProjectNodes: async (projectId: string) => {
      log.push(`nodes:${projectId}`);
      return MODEL;
    },
    queryViewState:
      overrides.queryViewState ??
      (async (projectId: string, viewId: 'outline' | 'visual' | 'gantt') => {
        log.push(`view:${projectId}:${viewId}`);
        if (viewId === 'outline') return OUTLINE_VIEW;
        if (viewId === 'visual') return VISUAL_VIEW;
        return GANTT_VIEW;
      }),
    queryAffectedReasons:
      overrides.queryAffectedReasons ??
      (async (projectId: string) => {
        log.push(`affected:${projectId}`);
        return AFFECTED;
      }),
    queryAnalysisSnapshot:
      overrides.queryAnalysisSnapshot === undefined
        ? async (projectId: string) => {
            log.push(`snapshot:${projectId}`);
            return SNAPSHOT;
          }
        : overrides.queryAnalysisSnapshot,
    queryProjects:
      overrides.queryProjects ??
      (async () => {
        log.push('projects');
        return PROJECTS;
      }),
  };
}

describe('loadProjectSwitchData', () => {
  it('reads every payload for the target project and freezes the result', async () => {
    const log: string[] = [];
    const loaded = await loadProjectSwitchData(P2, ports(log));

    expect(log).toEqual([
      `nodes:${P2}`,
      `view:${P2}:outline`,
      `view:${P2}:visual`,
      `view:${P2}:gantt`,
      `affected:${P2}`,
      `snapshot:${P2}`,
      'projects',
    ]);
    expect(loaded.model).toBe(MODEL);
    expect(loaded.outlineViewState).toBe(OUTLINE_VIEW);
    expect(loaded.visualViewState).toBe(VISUAL_VIEW);
    expect(loaded.ganttViewState).toBe(GANTT_VIEW);
    expect(loaded.affectedReasons).toBe(AFFECTED);
    expect(loaded.analysisSnapshot).toBe(SNAPSHOT);
    expect(loaded.projects).toBe(PROJECTS);
    expect(Object.isFrozen(loaded)).toBe(true);
  });

  it('skips the optional analysis snapshot when the analysis client is absent', async () => {
    const log: string[] = [];
    const loaded = await loadProjectSwitchData(P2, ports(log, { queryAnalysisSnapshot: null }));

    expect(log).not.toContain(`snapshot:${P2}`);
    expect(loaded.analysisSnapshot).toBeNull();
  });

  it.each([
    ['queryAffectedReasons', 'affected'],
    ['queryAnalysisSnapshot', 'snapshot'],
    ['queryProjects', 'projects'],
  ] as const)('rejects when %s fails, after earlier reads already ran', async (_name, stage) => {
    const log: string[] = [];
    const boom = new Error(`${stage} failed`);
    const base = ports(log);
    const failing: ProjectSwitchReadPorts<Model, ViewState, readonly Affected[], Snapshot, readonly Project[]> = {
      ...base,
      queryAffectedReasons:
        stage === 'affected' ? async () => { throw boom; } : base.queryAffectedReasons,
      queryAnalysisSnapshot:
        stage === 'snapshot' ? async () => { throw boom; } : base.queryAnalysisSnapshot,
      queryProjects: stage === 'projects' ? async () => { throw boom; } : base.queryProjects,
    };

    await expect(loadProjectSwitchData(P2, failing)).rejects.toThrow(boom.message);
  });
});

describe('decide-project-switch', () => {
  it('returns NoOp for the same project', () => {
    expect(
      decideProjectSwitch({
        targetProjectId: P1,
        currentProjectId: P1,
        isQueueSettled: true,
        blockingCause: null,
      }),
    ).toEqual({ kind: 'NoOp' });
  });

  it('returns Proceed for a settled queue and different project', () => {
    expect(
      decideProjectSwitch({
        targetProjectId: P2,
        currentProjectId: P1,
        isQueueSettled: true,
        blockingCause: null,
      }),
    ).toEqual({ kind: 'Proceed' });
  });

  it('returns Blocked with the cause passed through verbatim when queue unsettled', () => {
    for (const cause of [
      'A command is still in flight.',
      '2 commands are pending.',
      'A command failed and is waiting for retry or discard.',
    ]) {
      expect(
        decideProjectSwitch({
          targetProjectId: P2,
          currentProjectId: P1,
          isQueueSettled: false,
          blockingCause: cause,
        }),
      ).toEqual({ kind: 'Blocked', cause });
    }
  });

  it('returns Blocked with a default cause when unsettled and no cause supplied', () => {
    const decision = decideProjectSwitch({
      targetProjectId: P2,
      currentProjectId: P1,
      isQueueSettled: false,
      blockingCause: null,
    });

    expect(decision.kind).toBe('Blocked');
    if (decision.kind === 'Blocked') {
      expect(decision.cause.length).toBeGreaterThan(0);
    }
  });

  it('treats a null current project as a plain switch target', () => {
    expect(
      decideProjectSwitch({
        targetProjectId: P1,
        currentProjectId: null,
        isQueueSettled: true,
        blockingCause: null,
      }),
    ).toEqual({ kind: 'Proceed' });
  });
});

describe('session-view-context', () => {
  it('keys by projectId:viewId', () => {
    expect(sessionViewContextKey(P1, 'outline')).toBe(`${P1}:outline`);
    expect(sessionViewContextKey(P2, 'gantt')).toBe(`${P2}:gantt`);
  });

  it('produces a frozen default with null focus fields', () => {
    const ctx = createDefaultSessionViewContext();
    expect(ctx).toEqual({ focusedNodeId: null, focusReturnNodeId: null });
    expect(Object.isFrozen(ctx)).toBe(true);
  });
});

describe('loadAndCommitProjectSwitch', () => {
  it('runs the commit exactly once, after every read completed', async () => {
    const order: string[] = [];
    const log: string[] = [];
    const readThenLog: Parameters<typeof loadAndCommitProjectSwitch<Model, ViewState, readonly Affected[], Snapshot, readonly Project[]>>[1] =
      ports(log);
    const commit = vi.fn((loaded: ProjectSwitchLoadedData<Model, ViewState, readonly Affected[], Snapshot, readonly Project[]>) => {
      order.push(`commit:${log.length}`);
      expect(loaded.projects).toBe(PROJECTS);
    });

    const loaded = await loadAndCommitProjectSwitch(P2, readThenLog, commit);

    expect(commit).toHaveBeenCalledTimes(1);
    // Every read had already happened when the commit ran, so the last one is
    // in the log before the commit marker.
    expect(log).toHaveLength(7);
    expect(order).toEqual(['commit:7']);
    expect(commit.mock.calls[0][0]).toBe(loaded);
  });

  it.each([
    ['queryAffectedReasons', 'affected'],
    ['queryAnalysisSnapshot', 'snapshot'],
    ['queryProjects', 'projects'],
  ] as const)('never commits when %s rejects', async (_name, stage) => {
    const log: string[] = [];
    const boom = new Error(`${stage} failed`);
    const base = ports(log);
    const failing: ProjectSwitchReadPorts<Model, ViewState, readonly Affected[], Snapshot, readonly Project[]> = {
      ...base,
      queryAffectedReasons:
        stage === 'affected' ? async () => { throw boom; } : base.queryAffectedReasons,
      queryAnalysisSnapshot:
        stage === 'snapshot' ? async () => { throw boom; } : base.queryAnalysisSnapshot,
      queryProjects: stage === 'projects' ? async () => { throw boom; } : base.queryProjects,
    };
    const commit = vi.fn();

    await expect(loadAndCommitProjectSwitch(P2, failing, commit)).rejects.toThrow(boom.message);
    expect(commit).not.toHaveBeenCalled();
  });

  it('never commits when an early read rejects', async () => {
    const log: string[] = [];
    const base = ports(log);
    const commit = vi.fn();
    const failing: ProjectSwitchReadPorts<Model, ViewState, readonly Affected[], Snapshot, readonly Project[]> = {
      ...base,
      queryProjectNodes: async () => {
        throw new Error('nodes failed');
      },
    };

    await expect(loadAndCommitProjectSwitch(P2, failing, commit)).rejects.toThrow('nodes failed');
    expect(commit).not.toHaveBeenCalled();
  });
});

describe('resolveOutgoingSessionFocus', () => {
  const NODES = Object.freeze([Object.freeze({ id: 'node-a' }), Object.freeze({ id: 'node-b' })]);

  it('saves the focused node when it belongs to the outgoing project', () => {
    const decision = resolveOutgoingSessionFocus({
      outgoingProjectId: P1,
      loadedOutlineProjectId: P1,
      loadedOutlineNodes: NODES,
      focusedNodeId: 'node-b',
    });

    expect(decision).toEqual({ shouldSave: true, focusedNodeId: 'node-b' });
    expect(Object.isFrozen(decision)).toBe(true);
  });

  it('saves an explicit null focus for the outgoing project', () => {
    const decision = resolveOutgoingSessionFocus({
      outgoingProjectId: P1,
      loadedOutlineProjectId: P1,
      loadedOutlineNodes: NODES,
      focusedNodeId: null,
    });

    expect(decision).toEqual({ shouldSave: true, focusedNodeId: null });
    expect(Object.isFrozen(decision)).toBe(true);
  });

  it('saves nothing when there is no outgoing project', () => {
    const decision = resolveOutgoingSessionFocus({
      outgoingProjectId: null,
      loadedOutlineProjectId: P1,
      loadedOutlineNodes: NODES,
      focusedNodeId: 'node-a',
    });

    expect(decision).toEqual({ shouldSave: false });
    expect(Object.isFrozen(decision)).toBe(true);
  });

  it('saves nothing when the loaded outline still belongs to another project', () => {
    // Overview shelf selection changes the selection without reloading the
    // outline, so the focused node can belong to the previously loaded project.
    const decision = resolveOutgoingSessionFocus({
      outgoingProjectId: P1,
      loadedOutlineProjectId: P2,
      loadedOutlineNodes: NODES,
      focusedNodeId: 'node-a',
    });

    expect(decision).toEqual({ shouldSave: false });
  });

  it('saves nothing when the focused node is not part of the loaded outline', () => {
    const decision = resolveOutgoingSessionFocus({
      outgoingProjectId: P1,
      loadedOutlineProjectId: P1,
      loadedOutlineNodes: NODES,
      focusedNodeId: 'foreign-node',
    });

    expect(decision).toEqual({ shouldSave: false });
  });
});

describe('loadAndCommitProjectSwitch session focus preservation', () => {
  type SessionFocus = Readonly<{ focusedNodeId: string | null; focusReturnNodeId: string | null }>;
  type SessionMap = Map<string, SessionFocus>;

  const EXISTING: SessionFocus = Object.freeze({ focusedNodeId: 'existing-node', focusReturnNodeId: null });
  const OUTLINE_KEY = sessionViewContextKey(P1, 'outline');

  function sessionWithExistingFocus(): SessionMap {
    return new Map<string, SessionFocus>([[OUTLINE_KEY, EXISTING]]);
  }

  /** Mirrors the synchronous commit callback in `src/app/main.tsx`. */
  function captureOutgoingFocus(
    session: SessionMap,
    params: Readonly<{
      outgoingProjectId: string | null;
      loadedOutlineProjectId: string | null;
      loadedOutlineNodes: readonly { id: string }[];
      focusedNodeId: string | null;
    }>,
  ): void {
    const decision = resolveOutgoingSessionFocus(params);
    if (decision.shouldSave && params.outgoingProjectId !== null) {
      session.set(sessionViewContextKey(params.outgoingProjectId, 'outline'), Object.freeze({
        focusedNodeId: decision.focusedNodeId,
        focusReturnNodeId: null,
      }));
    }
  }

  it.each([
    ['queryAffectedReasons', 'affected'],
    ['queryAnalysisSnapshot', 'snapshot'],
    ['queryProjects', 'projects'],
  ] as const)('leaves the existing session focus untouched when %s rejects', async (_name, stage) => {
    const session = sessionWithExistingFocus();
    const log: string[] = [];
    const base = ports(log);
    const boom = new Error(`${stage} failed`);
    const failing: ProjectSwitchReadPorts<Model, ViewState, readonly Affected[], Snapshot, readonly Project[]> = {
      ...base,
      queryAffectedReasons:
        stage === 'affected' ? async () => { throw boom; } : base.queryAffectedReasons,
      queryAnalysisSnapshot:
        stage === 'snapshot' ? async () => { throw boom; } : base.queryAnalysisSnapshot,
      queryProjects: stage === 'projects' ? async () => { throw boom; } : base.queryProjects,
    };

    await expect(
      loadAndCommitProjectSwitch(P2, failing, () => {
        captureOutgoingFocus(session, {
          outgoingProjectId: P1,
          loadedOutlineProjectId: P1,
          loadedOutlineNodes: Object.freeze([Object.freeze({ id: 'node-b' })]),
          focusedNodeId: 'node-b',
        });
      }),
    ).rejects.toThrow(boom.message);

    expect(session.get(OUTLINE_KEY)).toBe(EXISTING);
    expect(session.size).toBe(1);
  });

  it('leaves the existing session focus untouched when the shelf selection is not the loaded outline project', async () => {
    const session = sessionWithExistingFocus();
    const log: string[] = [];
    const commit = vi.fn(() => {
      captureOutgoingFocus(session, {
        outgoingProjectId: P1,
        loadedOutlineProjectId: P2,
        loadedOutlineNodes: Object.freeze([Object.freeze({ id: 'node-b' })]),
        focusedNodeId: 'node-b',
      });
    });

    await loadAndCommitProjectSwitch(P2, ports(log), commit);

    expect(commit).toHaveBeenCalledTimes(1);
    expect(session.get(OUTLINE_KEY)).toBe(EXISTING);
  });

  it('leaves the existing session focus untouched when the focused node belongs to another project', async () => {
    const session = sessionWithExistingFocus();
    const log: string[] = [];

    await loadAndCommitProjectSwitch(P2, ports(log), () => {
      captureOutgoingFocus(session, {
        outgoingProjectId: P1,
        loadedOutlineProjectId: P1,
        loadedOutlineNodes: Object.freeze([Object.freeze({ id: 'node-a' })]),
        focusedNodeId: 'node-b',
      });
    });

    expect(session.get(OUTLINE_KEY)).toBe(EXISTING);
  });

  it('updates the session focus once every read resolved and the node belongs to the outgoing project', async () => {
    const session = sessionWithExistingFocus();
    const log: string[] = [];

    await loadAndCommitProjectSwitch(P2, ports(log), () => {
      captureOutgoingFocus(session, {
        outgoingProjectId: P1,
        loadedOutlineProjectId: P1,
        loadedOutlineNodes: Object.freeze([Object.freeze({ id: 'node-a' }), Object.freeze({ id: 'node-b' })]),
        focusedNodeId: 'node-b',
      });
    });

    expect(log).toHaveLength(7);
    expect(session.get(OUTLINE_KEY)).toEqual({ focusedNodeId: 'node-b', focusReturnNodeId: null });
  });
});
