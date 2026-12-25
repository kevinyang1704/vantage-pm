import { describe, it, expect, vi } from 'vitest';
import { createDefaultActionContext } from './action-context';
import type { ActionDeclaration, KeyBinding } from './action';
import {
  NAVIGATION_ACTION_IDS,
  createNavigationActions,
  type NavigationActionDeps,
  type NavigationInspectorTab,
  type NavigationViewId,
} from './navigation-actions';
import { PRD_ACTION_INVENTORY } from './prd-action-inventory';

interface Spies {
  readonly deps: NavigationActionDeps;
  readonly isSharingAvailable: ReturnType<typeof vi.fn>;
  readonly openOverview: ReturnType<typeof vi.fn>;
  readonly selectView: ReturnType<typeof vi.fn>;
  readonly toggleTheme: ReturnType<typeof vi.fn>;
  readonly createProject: ReturnType<typeof vi.fn>;
  readonly openShareDialog: ReturnType<typeof vi.fn>;
  readonly openInspectorTab: ReturnType<typeof vi.fn>;
  readonly toggleInspector: ReturnType<typeof vi.fn>;
}

function makeDeps(overrides: Partial<NavigationActionDeps> = {}): Spies {
  const isSharingAvailable = vi.fn(() => true);
  const openOverview = vi.fn();
  const selectView = vi.fn<(view: NavigationViewId) => void>();
  const toggleTheme = vi.fn();
  const createProject = vi.fn();
  const openShareDialog = vi.fn();
  const openInspectorTab = vi.fn<(tab: NavigationInspectorTab) => void>();
  const toggleInspector = vi.fn();
  const deps: NavigationActionDeps = {
    isSharingAvailable,
    openOverview,
    selectView,
    toggleTheme,
    createProject,
    openShareDialog,
    openInspectorTab,
    toggleInspector,
    ...overrides,
  };
  return {
    deps,
    isSharingAvailable,
    openOverview,
    selectView,
    toggleTheme,
    createProject,
    openShareDialog,
    openInspectorTab,
    toggleInspector,
  };
}

function byId(actions: readonly ActionDeclaration[]): Map<string, ActionDeclaration> {
  return new Map(actions.map((a) => [a.id, a]));
}

function bindingKey(binding: KeyBinding): string {
  return [
    binding.ctrlOrMeta ? 'Ctrl' : '',
    binding.alt ? 'Alt' : '',
    binding.shift ? 'Shift' : '',
    binding.key.toLowerCase(),
  ]
    .filter((part) => part.length > 0)
    .join('+');
}

describe('navigation actions', () => {
  it('declares exactly the 13 navigation ids, listed, with searchable keywords', () => {
    const actions = createNavigationActions(makeDeps().deps);
    expect(actions.map((a) => a.id)).toEqual([...NAVIGATION_ACTION_IDS]);
    expect(new Set(actions.map((a) => a.id)).size).toBe(13);
    for (const action of actions) {
      expect(action.paletteVisibility).toBe('listed');
      expect(action.focusPolicy).toBe('ReturnToInvoker');
      expect(action.keywords.length).toBeGreaterThan(0);
    }
  });

  it('does not collide with the actions already in the palette', () => {
    const existing = ['forecast.open', 'project.backup', 'edges.inspect-unlocks', 'search.jump-to-node'];
    for (const id of NAVIGATION_ACTION_IDS) {
      expect(existing).not.toContain(id);
    }
  });

  it('binds only Alt+1/2/3/5 and Ctrl+E, with no duplicates and no reserved binding', () => {
    const actions = createNavigationActions(makeDeps().deps);
    const keys = actions
      .filter((a): a is ActionDeclaration & { binding: KeyBinding } => a.binding !== null)
      .map((a) => bindingKey(a.binding));
    expect(keys.slice().sort()).toEqual(['Alt+1', 'Alt+2', 'Alt+3', 'Alt+5', 'Ctrl+e']);
    expect(new Set(keys).size).toBe(keys.length);

    const reserved = [
      'Ctrl+k',
      'Ctrl+/',
      'Ctrl+u',
      'Ctrl+z',
      'Ctrl+Shift+z',
      'Ctrl+d',
      'Ctrl+.',
      'Ctrl+,',
      'Ctrl+Shift+c',
      'Ctrl+Shift+a',
      'Alt+4',
      'Alt+Enter',
      'Shift+Delete',
    ];
    for (const key of keys) {
      expect(reserved).not.toContain(key);
    }
  });

  it('refuses the view switches with "No active project." and does nothing when run', () => {
    const spies = makeDeps();
    const actions = byId(createNavigationActions(spies.deps));
    const noProject = createDefaultActionContext({ projectId: null, viewId: 'outline' });
    for (const [id, view] of [
      ['view.open-outline', 'outline'],
      ['view.open-visual', 'visual'],
      ['view.open-gantt', 'gantt'],
      ['view.open-ideas', 'ideas'],
    ] as const) {
      const action = actions.get(id)!;
      expect(action.isAvailable(noProject)).toEqual({
        kind: 'Unavailable',
        reason: 'No active project.',
      });
      action.run(noProject);
      expect(spies.selectView).not.toHaveBeenCalledWith(view);
    }
    expect(spies.selectView).not.toHaveBeenCalled();
  });

  it('switches to each view when a project is open', () => {
    const spies = makeDeps();
    const actions = byId(createNavigationActions(spies.deps));
    const ctx = createDefaultActionContext({ projectId: 'p1', viewId: 'outline' });
    for (const [id, view] of [
      ['view.open-outline', 'outline'],
      ['view.open-visual', 'visual'],
      ['view.open-gantt', 'gantt'],
      ['view.open-ideas', 'ideas'],
    ] as const) {
      const action = actions.get(id)!;
      expect(action.isAvailable(ctx)).toEqual({ kind: 'Available' });
      action.run(ctx);
      expect(spies.selectView).toHaveBeenLastCalledWith(view);
    }
    expect(spies.selectView).toHaveBeenCalledTimes(4);
  });

  it('refuses the workspace overview when it is already showing', () => {
    const spies = makeDeps();
    const action = byId(createNavigationActions(spies.deps)).get('view.open-overview')!;
    const overview = createDefaultActionContext({ projectId: 'p1', viewId: 'overview' });
    expect(action.isAvailable(overview)).toEqual({
      kind: 'Unavailable',
      reason: 'Already on the workspace overview.',
    });
    action.run(overview);
    expect(spies.openOverview).not.toHaveBeenCalled();

    const outline = createDefaultActionContext({ projectId: 'p1', viewId: 'outline' });
    expect(action.isAvailable(outline)).toEqual({ kind: 'Available' });
    action.run(outline);
    expect(spies.openOverview).toHaveBeenCalledTimes(1);
  });

  it('lets the build guard win over the active-project guard on Share Project', () => {
    const spies = makeDeps({ isSharingAvailable: () => false });
    const action = byId(createNavigationActions(spies.deps)).get('project.share')!;
    const ctx = createDefaultActionContext({ projectId: 'p1' });
    expect(action.isAvailable(ctx)).toEqual({
      kind: 'Unavailable',
      reason: 'Sharing is not available in this build.',
    });
    action.run(ctx);
    expect(spies.openShareDialog).not.toHaveBeenCalled();
  });

  it('refuses Share Project without an active project and opens the dialog otherwise', () => {
    const spies = makeDeps();
    const action = byId(createNavigationActions(spies.deps)).get('project.share')!;
    const noProject = createDefaultActionContext({ projectId: null });
    expect(action.isAvailable(noProject)).toEqual({
      kind: 'Unavailable',
      reason: 'No active project.',
    });
    action.run(noProject);
    expect(spies.openShareDialog).not.toHaveBeenCalled();

    const ctx = createDefaultActionContext({ projectId: 'p1' });
    expect(action.isAvailable(ctx)).toEqual({ kind: 'Available' });
    action.run(ctx);
    expect(spies.openShareDialog).toHaveBeenCalledTimes(1);
  });

  it('refuses inspector tab commands with no focused item or on the overview', () => {
    const spies = makeDeps();
    const actions = byId(createNavigationActions(spies.deps));
    const inspectorIds = [
      'inspector.open-brief',
      'inspector.open-questions',
      'inspector.open-acceptance',
      'inspector.open-unlocks',
    ] as const;

    const noFocus = createDefaultActionContext({ projectId: 'p1', viewId: 'outline', focusedNodeId: null });
    const overview = createDefaultActionContext({ projectId: 'p1', viewId: 'overview', focusedNodeId: 'n1' });
    for (const id of inspectorIds) {
      const action = actions.get(id)!;
      expect(action.isAvailable(noFocus)).toEqual({ kind: 'Unavailable', reason: 'No item is focused.' });
      expect(action.isAvailable(overview)).toEqual({
        kind: 'Unavailable',
        reason: 'Open a project view to use the Inspector.',
      });
      action.run(noFocus);
      action.run(overview);
    }
    expect(spies.openInspectorTab).not.toHaveBeenCalled();
  });

  it('opens each inspector tab on a focused node in a project view', () => {
    const spies = makeDeps();
    const actions = byId(createNavigationActions(spies.deps));
    const ctx = createDefaultActionContext({ projectId: 'p1', viewId: 'outline', focusedNodeId: 'n1' });
    for (const [id, tab] of [
      ['inspector.open-brief', 'brief'],
      ['inspector.open-questions', 'questions'],
      ['inspector.open-acceptance', 'acceptance'],
      ['inspector.open-unlocks', 'unlocks'],
    ] as const) {
      const action = actions.get(id)!;
      expect(action.isAvailable(ctx)).toEqual({ kind: 'Available' });
      action.run(ctx);
      expect(spies.openInspectorTab).toHaveBeenLastCalledWith(tab);
    }
    expect(spies.openInspectorTab).toHaveBeenCalledTimes(4);
  });

  it('requires a project view to toggle the inspector', () => {
    const spies = makeDeps();
    const action = byId(createNavigationActions(spies.deps)).get('inspector.toggle')!;
    const overview = createDefaultActionContext({ projectId: 'p1', viewId: 'overview', focusedNodeId: 'n1' });
    expect(action.isAvailable(overview)).toEqual({
      kind: 'Unavailable',
      reason: 'Open a project view to use the Inspector.',
    });
    action.run(overview);
    expect(spies.toggleInspector).not.toHaveBeenCalled();

    const outline = createDefaultActionContext({ projectId: 'p1', viewId: 'outline' });
    expect(action.isAvailable(outline)).toEqual({ kind: 'Available' });
    action.run(outline);
    expect(spies.toggleInspector).toHaveBeenCalledTimes(1);
  });

  it('always offers the theme toggle and New Project, and runs them', () => {
    const spies = makeDeps();
    const actions = byId(createNavigationActions(spies.deps));
    const bare = createDefaultActionContext({ projectId: null, viewId: 'overview', focusedNodeId: null });

    const theme = actions.get('theme.toggle')!;
    expect(theme.isAvailable(bare)).toEqual({ kind: 'Available' });
    theme.run(bare);
    expect(spies.toggleTheme).toHaveBeenCalledTimes(1);

    const create = actions.get('project.create')!;
    expect(create.isAvailable(bare)).toEqual({ kind: 'Available' });
    create.run(bare);
    expect(spies.createProject).toHaveBeenCalledTimes(1);
  });

  it('registers every navigation id that the PRD inventory calls registered', () => {
    const actions = byId(createNavigationActions(makeDeps().deps));
    const registered = PRD_ACTION_INVENTORY.filter(
      (entry) => entry.status === 'registered' && NAVIGATION_ACTION_IDS.includes(entry.actionId),
    );
    expect(registered.length).toBe(12);
    for (const entry of registered) {
      expect(actions.has(entry.actionId)).toBe(true);
    }
  });
});
