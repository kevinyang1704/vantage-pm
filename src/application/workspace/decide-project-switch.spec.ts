import { describe, expect, it, vi } from 'vitest';
import {
  OPEN_THEME_FAILED_MESSAGE,
  commitProjectSwitchViewAndFocus,
  decideProjectSwitch,
  loadAndCommitProjectSwitch,
  loadProjectSwitchData,
  openThemeFromOverview,
  resolveOutgoingSessionFocus,
  type CommitProjectSwitchViewAndFocusPorts,
  type OpenThemeFromOverviewDeps,
  type OpenThemeSwitchOutcome,
  type ProjectSwitchLoadedData,
  type ProjectSwitchReadPorts,
} from './decide-project-switch';
import { ViewStateCoalescer } from '../view-state/view-state-coalescer';
import type { InteractionStatePort } from '../view-state/interaction-state.port';
import {
  createViewStateSnapshot,
  type ViewId,
  type ViewStatePatch,
  type ViewStateSnapshot,
} from '../../contracts/view-state';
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

const THEME_A = '019ffe00-0000-7000-8000-0000000000a1';
const THEME_B = '019ffe00-0000-7000-8000-0000000000b2';
const SAVED_OUTLINE_THEME = '019ffe00-0000-7000-8000-0000000000c3';
const SAVED_VISUAL_THEME = '019ffe00-0000-7000-8000-0000000000d4';

type ThemePorts = ProjectSwitchReadPorts<
  Model,
  ViewStateSnapshot,
  readonly Affected[],
  Snapshot,
  readonly Project[]
>;

/** Reads whose saved outline and visual themes differ from the requested one. */
function themeReadPorts(log: string[]): ThemePorts {
  return {
    queryProjectNodes: async (projectId: string) => {
      log.push(`nodes:${projectId}`);
      return MODEL;
    },
    queryViewState: async (projectId: string, viewId: 'outline' | 'visual' | 'gantt') => {
      log.push(`view:${projectId}:${viewId}`);
      return createViewStateSnapshot({
        projectId,
        viewId,
        viewStateRevision: 4,
        fields: {
          focusedThemeId:
            viewId === 'outline'
              ? SAVED_OUTLINE_THEME
              : viewId === 'visual'
                ? SAVED_VISUAL_THEME
                : null,
        },
      });
    },
    queryAffectedReasons: async (projectId: string) => {
      log.push(`affected:${projectId}`);
      return AFFECTED;
    },
    queryAnalysisSnapshot: async (projectId: string) => {
      log.push(`snapshot:${projectId}`);
      return SNAPSHOT;
    },
    queryProjects: async () => {
      log.push('projects');
      return PROJECTS;
    },
  };
}

/** Real coalescer plus a port that records every write that reaches persistence. */
function coalescerWithWrites(idleDelayMs: number): {
  coalescer: ViewStateCoalescer;
  writes: { projectId: string; viewId: ViewId; patch: ViewStatePatch }[];
} {
  const writes: { projectId: string; viewId: ViewId; patch: ViewStatePatch }[] = [];
  const port: InteractionStatePort = {
    getViewState: async (projectId, viewId) =>
      createViewStateSnapshot({ projectId, viewId, viewStateRevision: 1 }),
    putViewState: async (projectId, viewId, baseViewStateRevision, patch) => {
      writes.push({ projectId, viewId, patch });
      return Object.freeze({
        kind: 'Applied' as const,
        snapshot: createViewStateSnapshot({
          projectId,
          viewId,
          viewStateRevision: baseViewStateRevision + 1,
          fields: patch,
        }),
      });
    },
  };
  return { coalescer: new ViewStateCoalescer(port, idleDelayMs), writes };
}

/** P1 already visited: its visual lane holds THEME_A, which no switch may disturb. */
function seededCoalescer(idleDelayMs: number): {
  coalescer: ViewStateCoalescer;
  writes: { projectId: string; viewId: ViewId; patch: ViewStatePatch }[];
} {
  const { coalescer, writes } = coalescerWithWrites(idleDelayMs);
  coalescer.setSnapshot(
    createViewStateSnapshot({
      projectId: P1,
      viewId: 'visual',
      viewStateRevision: 1,
      fields: { focusedThemeId: THEME_A },
    }),
  );
  return { coalescer, writes };
}

describe('commitProjectSwitchViewAndFocus', () => {
  function commitSpies() {
    return {
      setViewMode: vi.fn(),
      setActiveViewId: vi.fn(),
      setSelectedProjectId: vi.fn(),
      setZoomRootId: vi.fn(),
      setFocusedThemeId: vi.fn(),
      setVisualFocusedThemeId: vi.fn(),
      setFocusedNodeId: vi.fn(),
    };
  }

  function commitPorts(
    coalescer: ViewStateCoalescer,
    spies: ReturnType<typeof commitSpies>,
  ): CommitProjectSwitchViewAndFocusPorts<ViewStateSnapshot> {
    return {
      setSnapshot: (snapshot) => coalescer.setSnapshot(snapshot),
      submitOutlineZoomRoot: (projectId, zoomRootId) =>
        coalescer.submitPatch(projectId, 'outline', { zoomRootId }),
      submitVisualFocusedTheme: (projectId, focusedThemeId) =>
        coalescer.submitPatch(projectId, 'visual', { focusedThemeId }),
      setViewMode: (mode) => spies.setViewMode(mode),
      setActiveViewId: (viewId) => spies.setActiveViewId(viewId),
      setSelectedProjectId: (projectId) => spies.setSelectedProjectId(projectId),
      setZoomRootId: (zoomRootId) => spies.setZoomRootId(zoomRootId),
      setFocusedThemeId: (themeId) => spies.setFocusedThemeId(themeId),
      setVisualFocusedThemeId: (themeId) => spies.setVisualFocusedThemeId(themeId),
      setFocusedNodeId: (nodeId) => spies.setFocusedNodeId(nodeId),
    };
  }

  it('overrides distinct saved outline and visual themes in one synchronous commit', async () => {
    const { coalescer, writes } = seededCoalescer(60_000);
    const spies = commitSpies();

    await loadAndCommitProjectSwitch(P2, themeReadPorts([]), (data) => {
      commitProjectSwitchViewAndFocus(
        {
          targetProjectId: P2,
          targetView: 'visual',
          focusedThemeId: THEME_B,
          outlineViewState: data.outlineViewState,
          visualViewState: data.visualViewState,
          ganttViewState: data.ganttViewState,
          savedZoomRootId: data.outlineViewState.fields.zoomRootId,
          effectiveZoomRootId: data.outlineViewState.fields.zoomRootId,
        },
        commitPorts(coalescer, spies),
      );

      // Asserted during the commit: the switched-to project must already see
      // the requested theme on its very first render.
      expect(coalescer.getSnapshot(P2, 'visual')?.fields.focusedThemeId).toBe(THEME_B);
      expect(coalescer.getSnapshot(P1, 'visual')?.fields.focusedThemeId).toBe(THEME_A);
      expect(spies.setFocusedThemeId).toHaveBeenCalledTimes(1);
      expect(spies.setFocusedThemeId).toHaveBeenCalledWith(THEME_B);
      expect(spies.setVisualFocusedThemeId).toHaveBeenCalledTimes(1);
      expect(spies.setVisualFocusedThemeId).toHaveBeenCalledWith(THEME_B);
      expect(spies.setFocusedNodeId).toHaveBeenCalledTimes(1);
      expect(spies.setFocusedNodeId).toHaveBeenCalledWith(THEME_B);
      expect(spies.setActiveViewId).toHaveBeenCalledWith('visual');
      expect(spies.setViewMode).toHaveBeenCalledWith('project');
      expect(spies.setSelectedProjectId).toHaveBeenCalledWith(P2);
    });

    expect(spies.setFocusedThemeId).not.toHaveBeenCalledWith(SAVED_OUTLINE_THEME);
    expect(spies.setVisualFocusedThemeId).not.toHaveBeenCalledWith(SAVED_VISUAL_THEME);
    expect(spies.setFocusedNodeId).not.toHaveBeenCalledWith(SAVED_VISUAL_THEME);
    // The patch never left the coalescer: no flush has been sent for P1 or P2.
    expect(writes).toEqual([]);
  });

  it('preserves standard switch behaviour when focusedThemeId is omitted', async () => {
    const { coalescer, writes } = seededCoalescer(60_000);
    const spies = commitSpies();

    await loadAndCommitProjectSwitch(P2, themeReadPorts([]), (data) => {
      commitProjectSwitchViewAndFocus(
        {
          targetProjectId: P2,
          outlineViewState: data.outlineViewState,
          visualViewState: data.visualViewState,
          ganttViewState: data.ganttViewState,
          savedZoomRootId: data.outlineViewState.fields.zoomRootId,
          effectiveZoomRootId: data.outlineViewState.fields.zoomRootId,
        },
        commitPorts(coalescer, spies),
      );
    });

    expect(spies.setFocusedThemeId).toHaveBeenCalledTimes(1);
    expect(spies.setFocusedThemeId).toHaveBeenCalledWith(SAVED_OUTLINE_THEME);
    expect(spies.setVisualFocusedThemeId).not.toHaveBeenCalled();
    expect(spies.setFocusedNodeId).not.toHaveBeenCalled();
    // The saved visual lane is passed through untouched, with no patch queued.
    expect(coalescer.getSnapshot(P2, 'visual')?.fields.focusedThemeId).toBe(SAVED_VISUAL_THEME);
    expect(writes).toEqual([]);
  });
});

describe('openThemeFromOverview', () => {
  /**
   * The overview's own (fallback) setters and `switchProjectInner`'s commit
   * setters are separate spies, so a mutation applied twice — or by the wrong
   * owner — is visible.
   */
  function harness(
    switchProject: (
      projectId: string,
      options: Readonly<{ targetView: 'visual'; focusedThemeId: string }>,
    ) => Promise<OpenThemeSwitchOutcome>,
    idleDelayMs: number = 60_000,
  ) {
    const { coalescer, writes } = seededCoalescer(idleDelayMs);
    const commit = {
      setViewMode: vi.fn(),
      setActiveViewId: vi.fn(),
      setSelectedProjectId: vi.fn(),
      setZoomRootId: vi.fn(),
      setFocusedThemeId: vi.fn(),
      setVisualFocusedThemeId: vi.fn(),
      setFocusedNodeId: vi.fn(),
    };
    const fallback = {
      submitVisualFocusedTheme: vi.fn((projectId: string, focusedThemeId: string) =>
        coalescer.submitPatch(projectId, 'visual', { focusedThemeId }),
      ),
      setFocusedThemeId: vi.fn(),
      setVisualFocusedThemeId: vi.fn(),
      setFocusedNodeId: vi.fn(),
      setActiveViewId: vi.fn(),
      setViewMode: vi.fn(),
    };
    const setStatusMessage = vi.fn();
    const onError = vi.fn();

    /** Mirrors `switchProjectInner`: one synchronous commit once every read resolved. */
    const commitThemeOpen = (
      loaded: ProjectSwitchLoadedData<
        Model,
        ViewStateSnapshot,
        readonly Affected[],
        Snapshot,
        readonly Project[]
      >,
      focusedThemeId: string,
    ): void => {
      commitProjectSwitchViewAndFocus(
        {
          targetProjectId: P2,
          targetView: 'visual',
          focusedThemeId,
          outlineViewState: loaded.outlineViewState,
          visualViewState: loaded.visualViewState,
          ganttViewState: loaded.ganttViewState,
          savedZoomRootId: loaded.outlineViewState.fields.zoomRootId,
          effectiveZoomRootId: loaded.outlineViewState.fields.zoomRootId,
        },
        {
          setSnapshot: (snapshot) => coalescer.setSnapshot(snapshot),
          submitOutlineZoomRoot: (projectId, zoomRootId) =>
            coalescer.submitPatch(projectId, 'outline', { zoomRootId }),
          submitVisualFocusedTheme: (projectId, focusedThemeId) =>
            coalescer.submitPatch(projectId, 'visual', { focusedThemeId }),
          setViewMode: (mode) => commit.setViewMode(mode),
          setActiveViewId: (viewId) => commit.setActiveViewId(viewId),
          setSelectedProjectId: (projectId) => commit.setSelectedProjectId(projectId),
          setZoomRootId: (zoomRootId) => commit.setZoomRootId(zoomRootId),
          setFocusedThemeId: (themeId) => commit.setFocusedThemeId(themeId),
          setVisualFocusedThemeId: (themeId) => commit.setVisualFocusedThemeId(themeId),
          setFocusedNodeId: (nodeId) => commit.setFocusedNodeId(nodeId),
        },
      );
    };

    const deps: OpenThemeFromOverviewDeps = {
      switchProject,
      submitVisualFocusedTheme: fallback.submitVisualFocusedTheme,
      setFocusedThemeId: fallback.setFocusedThemeId,
      setVisualFocusedThemeId: fallback.setVisualFocusedThemeId,
      setFocusedNodeId: fallback.setFocusedNodeId,
      setActiveViewId: fallback.setActiveViewId,
      setViewMode: fallback.setViewMode,
      setStatusMessage,
      onError,
    };

    return { coalescer, writes, commit, fallback, setStatusMessage, onError, deps, commitThemeOpen };
  }

  it('commits a Switched theme open from a null selection through the switch commit alone', async () => {
    const gate: { release: () => void } = { release: () => {} };
    const pending = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    const h = harness(async (projectId, options) => {
      const reads = themeReadPorts([]);
      // Hold one fallible read open: until it resolves, nothing may be mutated.
      const gated: ThemePorts = {
        ...reads,
        queryAffectedReasons: async (id) => {
          await pending;
          return reads.queryAffectedReasons(id);
        },
      };
      await loadAndCommitProjectSwitch(projectId, gated, (data) =>
        h.commitThemeOpen(data, options.focusedThemeId),
      );
      return Object.freeze({ kind: 'Switched' as const, projectId });
    });
    const opening = openThemeFromOverview(P2, THEME_B, h.deps);
    await Promise.resolve();
    await Promise.resolve();

    // Reads still pending: no focus, view-state, view-mode or active-view change.
    expect(h.fallback.setFocusedThemeId).not.toHaveBeenCalled();
    expect(h.fallback.setVisualFocusedThemeId).not.toHaveBeenCalled();
    expect(h.fallback.setFocusedNodeId).not.toHaveBeenCalled();
    expect(h.fallback.setActiveViewId).not.toHaveBeenCalled();
    expect(h.fallback.setViewMode).not.toHaveBeenCalled();
    expect(h.fallback.submitVisualFocusedTheme).not.toHaveBeenCalled();
    expect(h.commit.setFocusedThemeId).not.toHaveBeenCalled();
    expect(h.commit.setActiveViewId).not.toHaveBeenCalled();
    expect(h.commit.setViewMode).not.toHaveBeenCalled();
    expect(h.coalescer.getSnapshot(P2, 'visual')).toBeUndefined();

    gate.release();
    const result = await opening;

    expect(result).toEqual({ kind: 'Opened', projectId: P2, themeId: THEME_B });
    expect(h.commit.setFocusedThemeId).toHaveBeenCalledTimes(1);
    expect(h.commit.setFocusedThemeId).toHaveBeenCalledWith(THEME_B);
    expect(h.commit.setVisualFocusedThemeId).toHaveBeenCalledTimes(1);
    expect(h.commit.setVisualFocusedThemeId).toHaveBeenCalledWith(THEME_B);
    expect(h.commit.setFocusedNodeId).toHaveBeenCalledTimes(1);
    expect(h.commit.setFocusedNodeId).toHaveBeenCalledWith(THEME_B);
    expect(h.commit.setActiveViewId).toHaveBeenCalledWith('visual');
    expect(h.commit.setViewMode).toHaveBeenCalledWith('project');
    expect(h.commit.setSelectedProjectId).toHaveBeenCalledWith(P2);
    // Single ownership: the overview applied nothing of its own on Switched.
    expect(h.fallback.submitVisualFocusedTheme).not.toHaveBeenCalled();
    expect(h.fallback.setFocusedThemeId).not.toHaveBeenCalled();
    expect(h.fallback.setVisualFocusedThemeId).not.toHaveBeenCalled();
    expect(h.fallback.setFocusedNodeId).not.toHaveBeenCalled();
    expect(h.fallback.setActiveViewId).not.toHaveBeenCalled();
    expect(h.fallback.setViewMode).not.toHaveBeenCalled();
    expect(h.coalescer.getSnapshot(P2, 'visual')?.fields.focusedThemeId).toBe(THEME_B);
  });

  it('switches from projectA to projectB without mutating projectA', async () => {
    const h = harness(async (projectId, options) => {
      await loadAndCommitProjectSwitch(projectId, themeReadPorts([]), (data) =>
        h.commitThemeOpen(data, options.focusedThemeId),
      );
      return Object.freeze({ kind: 'Switched' as const, projectId });
    });

    const result = await openThemeFromOverview(P2, THEME_B, h.deps);

    expect(result).toEqual({ kind: 'Opened', projectId: P2, themeId: THEME_B });
    expect(h.coalescer.getSnapshot(P2, 'visual')?.fields.focusedThemeId).toBe(THEME_B);
    expect(h.coalescer.getSnapshot(P1, 'visual')?.fields.focusedThemeId).toBe(THEME_A);
    expect(h.writes).toEqual([]);
    expect(h.fallback.submitVisualFocusedTheme).not.toHaveBeenCalled();
    expect(h.fallback.setFocusedThemeId).not.toHaveBeenCalled();
    expect(h.fallback.setActiveViewId).not.toHaveBeenCalled();
    expect(h.fallback.setViewMode).not.toHaveBeenCalled();
  });

  it('applies NoOp fallback updates keyed to the requested project', async () => {
    const h = harness(async () => Object.freeze({ kind: 'NoOp' as const }));
    h.coalescer.setSnapshot(
      createViewStateSnapshot({
        projectId: P2,
        viewId: 'visual',
        viewStateRevision: 4,
        fields: { focusedThemeId: SAVED_VISUAL_THEME },
      }),
    );

    const result = await openThemeFromOverview(P2, THEME_B, h.deps);

    expect(result).toEqual({ kind: 'Opened', projectId: P2, themeId: THEME_B });
    expect(h.coalescer.getSnapshot(P2, 'visual')?.fields.focusedThemeId).toBe(THEME_B);
    expect(h.coalescer.getSnapshot(P1, 'visual')?.fields.focusedThemeId).toBe(THEME_A);
    expect(h.fallback.submitVisualFocusedTheme).toHaveBeenCalledWith(P2, THEME_B);
    expect(h.fallback.setFocusedThemeId).toHaveBeenCalledWith(THEME_B);
    expect(h.fallback.setVisualFocusedThemeId).toHaveBeenCalledWith(THEME_B);
    expect(h.fallback.setFocusedNodeId).toHaveBeenCalledWith(THEME_B);
    expect(h.fallback.setActiveViewId).toHaveBeenCalledWith('visual');
    expect(h.fallback.setViewMode).toHaveBeenCalledWith('project');
    expect(h.commit.setFocusedThemeId).not.toHaveBeenCalled();
    expect(h.writes).toEqual([]);
  });

  it('leaves focus and view state unchanged on a Blocked switch', async () => {
    const cause = 'A command is still in flight.';
    const h = harness(async () => Object.freeze({ kind: 'Blocked' as const, cause }));
    h.coalescer.setSnapshot(
      createViewStateSnapshot({
        projectId: P2,
        viewId: 'visual',
        viewStateRevision: 4,
        fields: { focusedThemeId: SAVED_VISUAL_THEME },
      }),
    );

    const result = await openThemeFromOverview(P2, THEME_B, h.deps);

    expect(result).toEqual({ kind: 'Blocked', cause });
    expect(h.setStatusMessage.mock.calls).toEqual([[null], [cause]]);
    expect(h.commit.setFocusedThemeId).not.toHaveBeenCalled();
    expect(h.commit.setActiveViewId).not.toHaveBeenCalled();
    expect(h.commit.setViewMode).not.toHaveBeenCalled();
    expect(h.fallback.submitVisualFocusedTheme).not.toHaveBeenCalled();
    expect(h.fallback.setFocusedThemeId).not.toHaveBeenCalled();
    expect(h.fallback.setVisualFocusedThemeId).not.toHaveBeenCalled();
    expect(h.fallback.setFocusedNodeId).not.toHaveBeenCalled();
    expect(h.fallback.setActiveViewId).not.toHaveBeenCalled();
    expect(h.fallback.setViewMode).not.toHaveBeenCalled();
    expect(h.coalescer.getSnapshot(P1, 'visual')?.fields.focusedThemeId).toBe(THEME_A);
    expect(h.coalescer.getSnapshot(P2, 'visual')?.fields.focusedThemeId).toBe(SAVED_VISUAL_THEME);
    expect(h.writes).toEqual([]);
  });

  it('reports a pre-commit rejection without mutating anything', async () => {
    const boom = new Error('view state read failed');
    const h = harness(async (projectId, options) => {
      const reads = themeReadPorts([]);
      const failing: ThemePorts = {
        ...reads,
        queryViewState: async (id, viewId) => {
          if (viewId === 'visual') throw boom;
          return reads.queryViewState(id, viewId);
        },
      };
      await loadAndCommitProjectSwitch(projectId, failing, (data) =>
        h.commitThemeOpen(data, options.focusedThemeId),
      );
      return Object.freeze({ kind: 'Switched' as const, projectId });
    });
    h.coalescer.setSnapshot(
      createViewStateSnapshot({
        projectId: P2,
        viewId: 'visual',
        viewStateRevision: 4,
        fields: { focusedThemeId: SAVED_VISUAL_THEME },
      }),
    );

    const result = await openThemeFromOverview(P2, THEME_B, h.deps);

    expect(result).toEqual({ kind: 'Failed', error: boom });
    expect(h.onError).toHaveBeenCalledTimes(1);
    expect(h.onError).toHaveBeenCalledWith(boom);
    expect(h.setStatusMessage.mock.calls).toEqual([[null], [OPEN_THEME_FAILED_MESSAGE]]);
    expect(h.commit.setFocusedThemeId).not.toHaveBeenCalled();
    expect(h.commit.setVisualFocusedThemeId).not.toHaveBeenCalled();
    expect(h.commit.setFocusedNodeId).not.toHaveBeenCalled();
    expect(h.commit.setActiveViewId).not.toHaveBeenCalled();
    expect(h.commit.setViewMode).not.toHaveBeenCalled();
    expect(h.fallback.submitVisualFocusedTheme).not.toHaveBeenCalled();
    expect(h.fallback.setFocusedThemeId).not.toHaveBeenCalled();
    expect(h.fallback.setActiveViewId).not.toHaveBeenCalled();
    expect(h.fallback.setViewMode).not.toHaveBeenCalled();
    expect(h.coalescer.getSnapshot(P1, 'visual')?.fields.focusedThemeId).toBe(THEME_A);
    expect(h.coalescer.getSnapshot(P2, 'visual')?.fields.focusedThemeId).toBe(SAVED_VISUAL_THEME);
    expect(h.writes).toEqual([]);
  });

  it('catches a post-commit rejection without further fallback mutations', async () => {
    const boom = new Error('search index rebuild failed');
    const h = harness(async (projectId, options) => {
      await loadAndCommitProjectSwitch(projectId, themeReadPorts([]), (data) =>
        h.commitThemeOpen(data, options.focusedThemeId),
      );
      // Simulates post-commit work (index rebuild, analysis dispatch) throwing.
      throw boom;
    });

    const result = await openThemeFromOverview(P2, THEME_B, h.deps);

    expect(result).toEqual({ kind: 'Failed', error: boom });
    expect(h.onError).toHaveBeenCalledTimes(1);
    expect(h.onError).toHaveBeenCalledWith(boom);
    expect(h.setStatusMessage.mock.calls).toEqual([[null], [OPEN_THEME_FAILED_MESSAGE]]);
    expect(h.fallback.submitVisualFocusedTheme).not.toHaveBeenCalled();
    expect(h.fallback.setFocusedThemeId).not.toHaveBeenCalled();
    expect(h.fallback.setVisualFocusedThemeId).not.toHaveBeenCalled();
    expect(h.fallback.setFocusedNodeId).not.toHaveBeenCalled();
    expect(h.fallback.setActiveViewId).not.toHaveBeenCalled();
    expect(h.fallback.setViewMode).not.toHaveBeenCalled();
  });
});
