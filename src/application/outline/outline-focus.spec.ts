/**
 * Outline focus helpers (FP-06230a88).
 *
 * Pure predicates used by "open this Feature in Outline": whether a focus
 * target lives inside the saved zoom subtree (so the Outline does not have to
 * widen its zoom to reach it), and where that target sits in the virtualized
 * item list (which includes contextual insertion cues between rows).
 */

import { describe, expect, it, vi } from 'vitest';
import {
  classifyOutlineRowActiveElement,
  executeGuardedViewSwitch,
  executeOutlineJump,
  findOutlineItemIndex,
  isNodeWithinSubtree,
  resolveZoomRootForFocusTarget,
  shouldOutlineRowFocusTitleInput,
  type ContainsCheck,
  type ExecuteOutlineJumpInput,
  type OutlineRowActiveElementRelation,
  type PendingOutlineFocusTarget,
  type QueueSettleOutcome,
} from './outline-focus';

interface MiniNode {
  readonly id: string;
  readonly parentId: string | null;
}

/** root -> theme -> featureOne -> subOne; themeTwo is a root sibling. */
const TREE: readonly MiniNode[] = Object.freeze([
  Object.freeze({ id: 'root', parentId: null }),
  Object.freeze({ id: 'theme', parentId: 'root' }),
  Object.freeze({ id: 'featureOne', parentId: 'theme' }),
  Object.freeze({ id: 'subOne', parentId: 'featureOne' }),
  Object.freeze({ id: 'themeTwo', parentId: 'root' }),
]);

describe('isNodeWithinSubtree', () => {
  it('treats the root as inside its own subtree', () => {
    expect(isNodeWithinSubtree(TREE, 'theme', 'theme')).toBe(true);
    expect(isNodeWithinSubtree(TREE, 'root', 'root')).toBe(true);
  });

  it('finds a direct child', () => {
    expect(isNodeWithinSubtree(TREE, 'theme', 'featureOne')).toBe(true);
  });

  it('finds a deep descendant', () => {
    expect(isNodeWithinSubtree(TREE, 'root', 'subOne')).toBe(true);
    expect(isNodeWithinSubtree(TREE, 'theme', 'subOne')).toBe(true);
  });

  it('rejects a sibling or an ancestor of the root', () => {
    expect(isNodeWithinSubtree(TREE, 'theme', 'themeTwo')).toBe(false);
    expect(isNodeWithinSubtree(TREE, 'featureOne', 'theme')).toBe(false);
  });

  it('rejects a target that is not in the project', () => {
    expect(isNodeWithinSubtree(TREE, 'theme', 'missing')).toBe(false);
  });

  it('rejects a root that is not in the project', () => {
    expect(isNodeWithinSubtree(TREE, 'missing', 'subOne')).toBe(false);
  });

  it('terminates instead of looping on a parent cycle', () => {
    const cyclic: readonly MiniNode[] = Object.freeze([
      Object.freeze({ id: 'a', parentId: 'b' }),
      Object.freeze({ id: 'b', parentId: 'a' }),
      Object.freeze({ id: 'c', parentId: null }),
    ]);
    expect(isNodeWithinSubtree(cyclic, 'c', 'a')).toBe(false);
    expect(isNodeWithinSubtree(cyclic, 'a', 'a')).toBe(true);
    expect(isNodeWithinSubtree(cyclic, 'b', 'a')).toBe(true);
  });

  it('ignores the parent chain of an unrelated subtree', () => {
    const orphan: readonly MiniNode[] = Object.freeze([Object.freeze({ id: 'lonely', parentId: null })]);
    expect(isNodeWithinSubtree(orphan, 'lonely', 'lonely')).toBe(true);
    expect(isNodeWithinSubtree(orphan, 'lonely', 'root')).toBe(false);
  });
});

describe('resolveZoomRootForFocusTarget', () => {
  it('keeps a null zoom', () => {
    expect(resolveZoomRootForFocusTarget(TREE, null, 'subOne')).toBeNull();
  });

  it('keeps the saved zoom when there is no focus target', () => {
    expect(resolveZoomRootForFocusTarget(TREE, 'theme', null)).toBe('theme');
  });

  it('keeps the saved zoom when the target is inside the zoom subtree', () => {
    expect(resolveZoomRootForFocusTarget(TREE, 'theme', 'subOne')).toBe('theme');
  });

  it('clears the zoom when the target is outside the zoom subtree', () => {
    expect(resolveZoomRootForFocusTarget(TREE, 'theme', 'themeTwo')).toBeNull();
    expect(resolveZoomRootForFocusTarget(TREE, 'featureOne', 'theme')).toBeNull();
  });

  it('keeps the saved zoom when the target is missing or stale', () => {
    expect(resolveZoomRootForFocusTarget(TREE, 'theme', 'deleted-node')).toBe('theme');
  });

  it('widens away from a stale saved zoom root that cannot contain the target', () => {
    expect(resolveZoomRootForFocusTarget(TREE, 'gone-theme', 'subOne')).toBeNull();
  });
});

describe('findOutlineItemIndex', () => {
  const items = Object.freeze([
    Object.freeze({ kind: 'row' as const, rowIndex: 0, nodeId: 'root' }),
    Object.freeze({ kind: 'cue' as const, anchorNodeId: 'root', depth: 0 }),
    Object.freeze({ kind: 'row' as const, rowIndex: 1, nodeId: 'theme' }),
    Object.freeze({ kind: 'cue' as const, anchorNodeId: 'theme', depth: 1 }),
    Object.freeze({ kind: 'row' as const, rowIndex: 2, nodeId: 'featureOne' }),
  ]);

  it('finds a row at the head of the list', () => {
    expect(findOutlineItemIndex(items, 'root')).toBe(0);
  });

  it('counts preceding insertion cues so the index matches the virtualized list', () => {
    expect(findOutlineItemIndex(items, 'featureOne')).toBe(4);
    expect(findOutlineItemIndex(items, 'theme')).toBe(2);
  });

  it('returns -1 for a node that is not a row', () => {
    expect(findOutlineItemIndex(items, 'missing')).toBe(-1);
    expect(findOutlineItemIndex([], 'root')).toBe(-1);
  });

  it('matches only row items, never a cue anchor', () => {
    const cueOnly = Object.freeze([Object.freeze({ kind: 'cue' as const, anchorNodeId: 'theme', depth: 1 })]);
    expect(findOutlineItemIndex(cueOnly, 'theme')).toBe(-1);
  });
});

/* ── executeOutlineJump: "open in Outline" over an async command queue ──── */

const PROJECT_A = '018f6c40-3333-7000-8000-00000000000a';
const PROJECT_B = '018f6c40-3333-7000-8000-00000000000b';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** A harness mirroring the app: live project/view/zoom state plus spies. */
function makeHarness(overrides?: {
  savedZoomRootId?: string | null;
  projectId?: string;
  viewMode?: string;
}) {
  const state = {
    projectId: overrides?.projectId ?? PROJECT_A,
    viewMode: overrides?.viewMode ?? 'project',
    zoomRootId: overrides?.savedZoomRootId ?? null,
    requestId: 0,
    pendingFocus: null as PendingOutlineFocusTarget | null,
    focusedNodeId: null as string | null,
    activeView: 'gantt' as string,
    statusMessage: null as string | null,
  };
  const applyZoomRoot = vi.fn((zoomRootId: string | null) => {
    state.zoomRootId = zoomRootId;
  });
  const commitOutlineView = vi.fn(() => {
    state.activeView = 'outline';
  });
  const onBlocked = vi.fn((cause: string | null) => {
    state.statusMessage = `blocked:${cause ?? 'unknown'}`;
  });

  const input = (settleQueue: (projectId: string) => Promise<QueueSettleOutcome>): ExecuteOutlineJumpInput => ({
    originatingProjectId: state.projectId,
    requestId: ++state.requestId,
    targetNodeId: 'featureOne',
    getLatestRequestId: () => state.requestId,
    getCurrentProjectId: () => state.projectId,
    getCurrentViewMode: () => state.viewMode,
    settleQueue,
    getNodes: () => TREE,
    getSavedZoomRootId: () => state.zoomRootId,
    applyZoomRoot,
    setPendingFocus: (target) => {
      state.pendingFocus = target;
    },
    setFocusedNode: (id) => {
      state.focusedNodeId = id;
    },
    commitOutlineView,
    onBlocked,
  });

  return { state, input, applyZoomRoot, commitOutlineView, onBlocked };
}

describe('executeOutlineJump', () => {
  it('keeps the saved zoom when the target is already inside it', async () => {
    const h = makeHarness({ savedZoomRootId: 'theme' });
    const settleQueue = vi.fn(async (): Promise<QueueSettleOutcome> => Object.freeze({ ok: true }));

    const outcome = await executeOutlineJump(h.input(settleQueue));

    expect(settleQueue).toHaveBeenCalledWith(PROJECT_A);
    expect(outcome).toEqual({ kind: 'Switched', nodeId: 'featureOne', zoomWidened: false });
    expect(h.state.zoomRootId).toBe('theme');
    expect(h.applyZoomRoot).not.toHaveBeenCalled();
    expect(h.state.pendingFocus).toEqual({
      projectId: PROJECT_A,
      nodeId: 'featureOne',
      requestId: 1,
    });
    expect(h.state.focusedNodeId).toBe('featureOne');
    expect(h.state.activeView).toBe('outline');
  });

  it('widens the zoom only after the queue settles, for a target outside the saved zoom', async () => {
    // The saved zoom sits on a sibling subtree, so `featureOne` is unreachable
    // inside it and the Outline has to widen to the whole project.
    const h = makeHarness({ savedZoomRootId: 'themeTwo' });
    const gate = deferred<QueueSettleOutcome>();
    const settleQueue = vi.fn(() => gate.promise);

    const pending = executeOutlineJump(h.input(settleQueue));
    // While the queue is still settling, nothing has been mutated.
    await Promise.resolve();
    expect(h.applyZoomRoot).not.toHaveBeenCalled();
    expect(h.state.zoomRootId).toBe('themeTwo');
    expect(h.state.pendingFocus).toBeNull();
    expect(h.state.activeView).toBe('gantt');

    gate.resolve(Object.freeze({ ok: true }));
    const outcome = await pending;

    // Only now, after settlement, does the zoom widen to the whole project.
    expect(outcome).toEqual({ kind: 'Switched', nodeId: 'featureOne', zoomWidened: true });
    expect(h.applyZoomRoot).toHaveBeenCalledWith(null);
    expect(h.state.zoomRootId).toBeNull();
    expect(h.state.pendingFocus?.nodeId).toBe('featureOne');
    expect(h.state.activeView).toBe('outline');
  });

  it('leaves the zoom, view state and pending focus untouched when the queue blocks', async () => {
    const h = makeHarness({ savedZoomRootId: 'featureOne' });
    const settleQueue = vi.fn(async (): Promise<QueueSettleOutcome> =>
      Object.freeze({ ok: false, cause: 'CommandRejected' }),
    );

    const outcome = await executeOutlineJump(h.input(settleQueue));

    expect(outcome).toEqual({ kind: 'Blocked', cause: 'CommandRejected' });
    expect(h.applyZoomRoot).not.toHaveBeenCalled();
    expect(h.state.zoomRootId).toBe('featureOne');
    expect(h.state.pendingFocus).toBeNull();
    expect(h.state.focusedNodeId).toBeNull();
    expect(h.commitOutlineView).not.toHaveBeenCalled();
    expect(h.state.activeView).toBe('gantt');
    expect(h.onBlocked).toHaveBeenCalledWith('CommandRejected');
    expect(h.state.statusMessage).toBe('blocked:CommandRejected');
  });

  it('drops an overlapping jump that settles after a newer one started', async () => {
    const h = makeHarness({ savedZoomRootId: 'featureOne' });
    const firstGate = deferred<QueueSettleOutcome>();
    const secondGate = deferred<QueueSettleOutcome>();

    const first = executeOutlineJump(h.input(() => firstGate.promise));
    await Promise.resolve();
    // A second jump supersedes the first while it is still waiting.
    const second = executeOutlineJump(h.input(() => secondGate.promise));

    // The stale jump settles first and must do nothing at all.
    firstGate.resolve(Object.freeze({ ok: true }));
    expect(await first).toEqual({ kind: 'Superseded' });
    expect(h.applyZoomRoot).not.toHaveBeenCalled();
    expect(h.state.pendingFocus).toBeNull();
    expect(h.state.activeView).toBe('gantt');
    expect(h.commitOutlineView).not.toHaveBeenCalled();

    secondGate.resolve(Object.freeze({ ok: true }));
    const secondOutcome = await second;
    expect(secondOutcome.kind).toBe('Switched');
    // The newer jump's pending focus survives; the stale one did not clear it.
    expect(h.state.pendingFocus?.requestId).toBe(2);
    expect(h.state.activeView).toBe('outline');
    expect(h.commitOutlineView).toHaveBeenCalledTimes(1);
  });

  it('emits no stale blocked status when a superseded jump is refused', async () => {
    const h = makeHarness();
    const firstGate = deferred<QueueSettleOutcome>();
    const first = executeOutlineJump(h.input(() => firstGate.promise));
    await Promise.resolve();
    // Superseded by a plain view switch (no new jump object).
    h.state.requestId += 1;

    firstGate.resolve(Object.freeze({ ok: false, cause: 'SaveNotSettled' }));
    expect(await first).toEqual({ kind: 'Superseded' });
    expect(h.onBlocked).not.toHaveBeenCalled();
    expect(h.state.statusMessage).toBeNull();
    expect(h.state.activeView).toBe('gantt');
  });

  it('exits with no side effects when the project switches while the queue settles', async () => {
    const h = makeHarness({ savedZoomRootId: 'featureOne' });
    const gate = deferred<QueueSettleOutcome>();
    const jump = executeOutlineJump(h.input(() => gate.promise));
    await Promise.resolve();

    // The user switched projects: the jump now belongs to a project that is gone.
    h.state.projectId = PROJECT_B;
    h.state.zoomRootId = 'themeTwo';
    gate.resolve(Object.freeze({ ok: true }));

    expect(await jump).toEqual({ kind: 'Superseded' });
    expect(h.applyZoomRoot).not.toHaveBeenCalled();
    expect(h.state.zoomRootId).toBe('themeTwo');
    expect(h.state.pendingFocus).toBeNull();
    expect(h.state.focusedNodeId).toBeNull();
    expect(h.state.activeView).toBe('gantt');
    expect(h.state.statusMessage).toBeNull();
  });

  it('does not jump out of the workspace overview', async () => {
    const h = makeHarness({ viewMode: 'workspace' });
    const settleQueue = vi.fn(async (): Promise<QueueSettleOutcome> => Object.freeze({ ok: true }));

    expect(await executeOutlineJump(h.input(settleQueue))).toEqual({ kind: 'Superseded' });
    expect(settleQueue).not.toHaveBeenCalled();
  });
});

/* ── executeGuardedViewSwitch: newer navigation kills a waiting jump ─────── */

describe('executeGuardedViewSwitch superseding an in-flight Outline jump', () => {
  /** Shared harness: one request counter, one project, one active view. */
  function makeSharedHarness(savedZoomRootId: string) {
    const state = {
      projectId: PROJECT_A,
      viewMode: 'project',
      zoomRootId: savedZoomRootId as string | null,
      requestId: 0,
      pendingFocus: null as PendingOutlineFocusTarget | null,
      activeView: 'gantt',
      statusMessage: null as string | null,
    };
    const applyZoomRoot = vi.fn((zoomRootId: string | null) => { state.zoomRootId = zoomRootId; });
    const jumpInput = (settleQueue: (projectId: string) => Promise<QueueSettleOutcome>): ExecuteOutlineJumpInput => ({
      originatingProjectId: state.projectId,
      requestId: ++state.requestId,
      targetNodeId: 'featureOne',
      getLatestRequestId: () => state.requestId,
      getCurrentProjectId: () => state.projectId,
      getCurrentViewMode: () => state.viewMode,
      settleQueue,
      getNodes: () => TREE,
      getSavedZoomRootId: () => state.zoomRootId,
      applyZoomRoot,
      setPendingFocus: (target) => { state.pendingFocus = target; },
      setFocusedNode: () => undefined,
      commitOutlineView: () => { state.activeView = 'outline'; },
      onBlocked: (cause) => { state.statusMessage = `jump-blocked:${cause ?? 'unknown'}`; },
    });
    const forecastInput = (settleQueue: (projectId: string) => Promise<QueueSettleOutcome>) => ({
      originatingProjectId: state.projectId as string | null,
      requestId: ++state.requestId,
      getLatestRequestId: () => state.requestId,
      getCurrentProjectId: () => state.projectId as string | null,
      getCurrentViewMode: () => state.viewMode,
      settleQueue,
      commitView: () => { state.activeView = 'forecast'; },
      onBlocked: (cause: string | null) => { state.statusMessage = `switch-blocked:${cause ?? 'unknown'}`; },
    });
    return { state, jumpInput, forecastInput, applyZoomRoot };
  }

  it('lets Forecast win and never widens Outline zoom when the jump settles first', async () => {
    const h = makeSharedHarness('themeTwo');
    const jumpGate = deferred<QueueSettleOutcome>();
    const forecastGate = deferred<QueueSettleOutcome>();

    const jump = executeOutlineJump(h.jumpInput(() => jumpGate.promise));
    await Promise.resolve();
    const forecast = executeGuardedViewSwitch(h.forecastInput(() => forecastGate.promise));

    jumpGate.resolve(Object.freeze({ ok: true }));
    expect(await jump).toEqual({ kind: 'Superseded' });
    forecastGate.resolve(Object.freeze({ ok: true }));
    expect(await forecast).toEqual({ kind: 'Switched' });

    expect(h.state.activeView).toBe('forecast');
    expect(h.applyZoomRoot).not.toHaveBeenCalled();
    expect(h.state.zoomRootId).toBe('themeTwo');
    expect(h.state.pendingFocus).toBeNull();
    expect(h.state.statusMessage).toBeNull();
  });

  it('lets Forecast win when the Forecast switch settles first', async () => {
    const h = makeSharedHarness('themeTwo');
    const jumpGate = deferred<QueueSettleOutcome>();
    const forecastGate = deferred<QueueSettleOutcome>();

    const jump = executeOutlineJump(h.jumpInput(() => jumpGate.promise));
    await Promise.resolve();
    const forecast = executeGuardedViewSwitch(h.forecastInput(() => forecastGate.promise));

    forecastGate.resolve(Object.freeze({ ok: true }));
    expect(await forecast).toEqual({ kind: 'Switched' });
    expect(h.state.activeView).toBe('forecast');

    jumpGate.resolve(Object.freeze({ ok: true }));
    expect(await jump).toEqual({ kind: 'Superseded' });
    expect(h.state.activeView).toBe('forecast');
    expect(h.applyZoomRoot).not.toHaveBeenCalled();
    expect(h.state.pendingFocus).toBeNull();
  });

  it('reports a blocked switch without committing the view', async () => {
    const h = makeSharedHarness('themeTwo');
    const outcome = await executeGuardedViewSwitch(
      h.forecastInput(async () => Object.freeze({ ok: false, cause: 'CommandRejected' })),
    );
    expect(outcome).toEqual({ kind: 'Blocked', cause: 'CommandRejected' });
    expect(h.state.activeView).toBe('gantt');
    expect(h.state.statusMessage).toBe('switch-blocked:CommandRejected');
  });

  it('switches without settling when no project is open', async () => {
    const settle = vi.fn(async (): Promise<QueueSettleOutcome> => Object.freeze({ ok: true }));
    const commitView = vi.fn();
    const outcome = await executeGuardedViewSwitch({
      originatingProjectId: null,
      requestId: 5,
      getLatestRequestId: () => 5,
      getCurrentProjectId: () => null,
      getCurrentViewMode: () => 'project',
      settleQueue: settle,
      commitView,
      onBlocked: vi.fn(),
    });
    expect(outcome).toEqual({ kind: 'Switched' });
    expect(settle).not.toHaveBeenCalled();
    expect(commitView).toHaveBeenCalledTimes(1);
  });
});

/* ── OutlineRow title-input focus decision (BF-7179b27d) ─────────────────── */

/**
 * A tiny DOM-shaped tree: a `[role="tree"]` holding two rows, each row holding
 * a title input, plus a filter-chip button that lives outside the tree.
 */
function buildFocusTree(): {
  readonly body: { readonly name: string };
  readonly documentElement: { readonly name: string };
  readonly chip: { readonly name: string };
  readonly tree: ContainsCheck<unknown> & { readonly name: string };
  readonly row: ContainsCheck<unknown> & { readonly name: string };
  readonly input: { readonly name: string };
  readonly otherRowControl: { readonly name: string };
} {
  const treeName = 'tree';
  const rowName = 'row';
  const body = { name: 'body' };
  const documentElement = { name: 'html' };
  const chip = { name: 'filter-chip' };
  const input = { name: 'title-input' };
  const otherRowControl = { name: 'other-row-control' };
  const tree = {
    name: treeName,
    contains: (target: unknown): boolean =>
      target === tree || target === row || target === input || target === otherRowControl,
  };
  const row = {
    name: rowName,
    contains: (target: unknown): boolean => target === row || target === input,
  };
  return { body, documentElement, chip, tree, row, input, otherRowControl };
}

describe('classifyOutlineRowActiveElement', () => {
  const dom = buildFocusTree();
  const classify = (activeElement: unknown) =>
    classifyOutlineRowActiveElement<unknown>({
      activeElement,
      inputElement: dom.input,
      rowElement: dom.row,
      treeElement: dom.tree,
      bodyElement: dom.body,
      documentElement: dom.documentElement,
    });

  it('treats a missing active element, body and documentElement as none-or-body', () => {
    expect(classify(null)).toBe('none-or-body');
    expect(classify(dom.body)).toBe('none-or-body');
    expect(classify(dom.documentElement)).toBe('none-or-body');
  });

  it('recognises the row title input itself', () => {
    expect(classify(dom.input)).toBe('self-input');
  });

  it('recognises any other control inside the row', () => {
    expect(classify(dom.row)).toBe('inside-row');
  });

  it('recognises a control inside the tree but outside this row', () => {
    expect(classify(dom.tree)).toBe('inside-tree');
    expect(classify(dom.otherRowControl)).toBe('inside-tree');
  });

  it('treats a control outside the tree (a filter chip) as outside-tree', () => {
    expect(classify(dom.chip)).toBe('outside-tree');
  });

  it('treats everything outside the tree as outside-tree when no tree is resolved', () => {
    const relation = classifyOutlineRowActiveElement<unknown>({
      activeElement: dom.chip,
      inputElement: dom.input,
      rowElement: dom.row,
      treeElement: null,
      bodyElement: dom.body,
      documentElement: dom.documentElement,
    });
    expect(relation).toBe('outside-tree');

    const insideRow = classifyOutlineRowActiveElement<unknown>({
      activeElement: dom.row,
      inputElement: dom.input,
      rowElement: dom.row,
      treeElement: null,
      bodyElement: dom.body,
      documentElement: dom.documentElement,
    });
    expect(insideRow).toBe('inside-row');
  });

  it('never reports inside-row or inside-tree when both containers are null', () => {
    const relation = classifyOutlineRowActiveElement<unknown>({
      activeElement: dom.otherRowControl,
      inputElement: dom.input,
      rowElement: null,
      treeElement: null,
      bodyElement: dom.body,
      documentElement: dom.documentElement,
    });
    expect(relation).toBe('outside-tree');
  });
});

describe('shouldOutlineRowFocusTitleInput', () => {
  const ALL_RELATIONS: readonly OutlineRowActiveElementRelation[] = [
    'self-input',
    'inside-row',
    'inside-tree',
    'outside-tree',
    'none-or-body',
  ];

  it('never focuses on an initial mount or a remount (previous is null)', () => {
    for (const activeElementRelation of ALL_RELATIONS) {
      for (const isEditingBody of [false, true]) {
        expect(
          shouldOutlineRowFocusTitleInput({
            isFocused: true,
            isEditingBody,
            previous: null,
            activeElementRelation,
          }),
        ).toBe(false);
      }
    }
  });

  it('never focuses a row that is not focused or is editing its body', () => {
    for (const activeElementRelation of ALL_RELATIONS) {
      expect(
        shouldOutlineRowFocusTitleInput({
          isFocused: false,
          isEditingBody: false,
          previous: { isFocused: false, isEditingBody: false },
          activeElementRelation,
        }),
      ).toBe(false);
      expect(
        shouldOutlineRowFocusTitleInput({
          isFocused: true,
          isEditingBody: true,
          previous: { isFocused: false, isEditingBody: false },
          activeElementRelation,
        }),
      ).toBe(false);
    }
  });

  it('never steals focus from its own input, its own controls or an external control', () => {
    const previousStates = [
      { isFocused: false, isEditingBody: false },
      { isFocused: false, isEditingBody: true },
      { isFocused: true, isEditingBody: true },
      { isFocused: true, isEditingBody: false },
    ] as const;
    for (const activeElementRelation of ['self-input', 'inside-row', 'outside-tree'] as const) {
      for (const previous of previousStates) {
        expect(
          shouldOutlineRowFocusTitleInput({
            isFocused: true,
            isEditingBody: false,
            previous,
            activeElementRelation,
          }),
        ).toBe(false);
      }
    }
  });

  it('focuses a mounted row that just gained focus when focus is in the tree or nowhere', () => {
    for (const activeElementRelation of ['inside-tree', 'none-or-body'] as const) {
      expect(
        shouldOutlineRowFocusTitleInput({
          isFocused: true,
          isEditingBody: false,
          previous: { isFocused: false, isEditingBody: false },
          activeElementRelation,
        }),
      ).toBe(true);
    }
    for (const activeElementRelation of ['outside-tree', 'inside-row', 'self-input'] as const) {
      expect(
        shouldOutlineRowFocusTitleInput({
          isFocused: true,
          isEditingBody: false,
          previous: { isFocused: false, isEditingBody: false },
          activeElementRelation,
        }),
      ).toBe(false);
    }
  });

  it('lets focus acquisition win over a simultaneous body close', () => {
    for (const activeElementRelation of ['inside-tree', 'none-or-body'] as const) {
      expect(
        shouldOutlineRowFocusTitleInput({
          isFocused: true,
          isEditingBody: false,
          previous: { isFocused: false, isEditingBody: true },
          activeElementRelation,
        }),
      ).toBe(true);
    }
    for (const activeElementRelation of ['outside-tree', 'inside-row', 'self-input'] as const) {
      expect(
        shouldOutlineRowFocusTitleInput({
          isFocused: true,
          isEditingBody: false,
          previous: { isFocused: false, isEditingBody: true },
          activeElementRelation,
        }),
      ).toBe(false);
    }
  });

  it('returns focus to the title only when the body close dropped focus to nowhere', () => {
    expect(
      shouldOutlineRowFocusTitleInput({
        isFocused: true,
        isEditingBody: false,
        previous: { isFocused: true, isEditingBody: true },
        activeElementRelation: 'none-or-body',
      }),
    ).toBe(true);
    for (const activeElementRelation of ['inside-tree', 'outside-tree', 'inside-row', 'self-input'] as const) {
      expect(
        shouldOutlineRowFocusTitleInput({
          isFocused: true,
          isEditingBody: false,
          previous: { isFocused: true, isEditingBody: true },
          activeElementRelation,
        }),
      ).toBe(false);
    }
  });

  it('is a no-op when the row was already focused and not editing (StrictMode re-run)', () => {
    for (const activeElementRelation of ALL_RELATIONS) {
      expect(
        shouldOutlineRowFocusTitleInput({
          isFocused: true,
          isEditingBody: false,
          previous: { isFocused: true, isEditingBody: false },
          activeElementRelation,
        }),
      ).toBe(false);
    }
  });

  it('preserves filter-chip focus when a previously focused row remounts after filter restoration', () => {
    const dom = buildFocusTree();
    const classify = (activeElement: unknown): OutlineRowActiveElementRelation =>
      classifyOutlineRowActiveElement<unknown>({
        activeElement,
        inputElement: dom.input,
        rowElement: dom.row,
        treeElement: dom.tree,
        bodyElement: dom.body,
        documentElement: dom.documentElement,
      });
    const focusOnMountEffect = (
      activeElement: unknown,
      previous: Readonly<{ isFocused: boolean; isEditingBody: boolean }> | null,
    ): boolean =>
      shouldOutlineRowFocusTitleInput({
        isFocused: true,
        isEditingBody: false,
        previous,
        activeElementRelation: classify(activeElement),
      });

    // 1. Focus a `Not started` row, filter to `In progress` (the row unmounts
    //    while `focusedNodeId` survives), then press `Home` + `Enter` to
    //    restore `All`. The reactivated chip sits outside the tree, so the
    //    remounting row must stay passive and leave focus on the chip.
    expect(classify(dom.chip)).toBe('outside-tree');
    expect(focusOnMountEffect(dom.chip, null)).toBe(false);

    // 2. React StrictMode re-runs the mount effect with the same props. The
    //    chip still owns focus, so the repeated run must also stay passive.
    expect(focusOnMountEffect(dom.chip, { isFocused: true, isEditingBody: false })).toBe(false);

    // 3. A browser that does not focus a clicked chip leaves `activeElement`
    //    on `body`; the remount guard must hold there too.
    expect(classify(dom.body)).toBe('none-or-body');
    expect(focusOnMountEffect(dom.body, null)).toBe(false);
  });
});
