/**
 * Navigation, theme, project and Inspector action declarations (FR-11, E16-UX2).
 *
 * The command palette renders whatever `actionDeclarations` holds, so every
 * top-level destination — the other views, the workspace overview, the theme
 * toggle, New Project, sharing, and the Inspector tabs — is declared here.
 *
 * Pure factory: the caller supplies the effects, so this layer never imports
 * from the UI adapters. Declared key bindings are display-only; the global key
 * handler remains the single authority for the keys it owns.
 */

import { createActionDeclaration, type ActionAvailability, type ActionDeclaration } from './action';
import type { ActionContext } from './action-context';

export type NavigationViewId = 'outline' | 'visual' | 'gantt' | 'ideas';

export type NavigationInspectorTab = 'brief' | 'questions' | 'acceptance' | 'unlocks';

export interface NavigationActionDeps {
  readonly isSharingAvailable: () => boolean;
  readonly openOverview: () => void;
  readonly selectView: (view: NavigationViewId) => void;
  readonly toggleTheme: () => void;
  readonly createProject: () => void;
  readonly openShareDialog: () => void;
  readonly openInspectorTab: (tab: NavigationInspectorTab) => void;
  readonly toggleInspector: () => void;
}

const AVAILABLE: ActionAvailability = Object.freeze({ kind: 'Available' as const });

function unavailable(reason: string): ActionAvailability {
  return Object.freeze({ kind: 'Unavailable' as const, reason });
}

const NO_ACTIVE_PROJECT = 'No active project.';
const NO_FOCUSED_ITEM = 'No item is focused.';
const NO_PROJECT_VIEW_FOR_INSPECTOR = 'Open a project view to use the Inspector.';
const SHARING_UNAVAILABLE = 'Sharing is not available in this build.';
const ALREADY_ON_OVERVIEW = 'Already on the workspace overview.';

/** Guard shared by the three project-view switches: they need an active project. */
function projectViewAvailability(ctx: ActionContext): ActionAvailability {
  return ctx.projectId ? AVAILABLE : unavailable(NO_ACTIVE_PROJECT);
}

/** Guard shared by the four Inspector tab commands: a focused item in a project view. */
function inspectorTabAvailability(ctx: ActionContext): ActionAvailability {
  if (ctx.viewId === 'overview') return unavailable(NO_PROJECT_VIEW_FOR_INSPECTOR);
  return ctx.focusedNodeId ? AVAILABLE : unavailable(NO_FOCUSED_ITEM);
}

function overviewAvailability(ctx: ActionContext): ActionAvailability {
  return ctx.viewId === 'overview' ? unavailable(ALREADY_ON_OVERVIEW) : AVAILABLE;
}

function inspectorToggleAvailability(ctx: ActionContext): ActionAvailability {
  return ctx.viewId === 'overview' ? unavailable(NO_PROJECT_VIEW_FOR_INSPECTOR) : AVAILABLE;
}

function viewAction(
  id: string,
  label: string,
  keywords: readonly string[],
  key: string,
  view: NavigationViewId,
  deps: NavigationActionDeps,
): ActionDeclaration {
  return createActionDeclaration({
    id,
    label,
    keywords,
    requirement: ['FR-11'],
    scope: 'view',
    binding: { key, alt: true },
    paletteVisibility: 'listed',
    focusPolicy: 'ReturnToInvoker',
    isAvailable: projectViewAvailability,
    run: (ctx) => {
      if (projectViewAvailability(ctx).kind === 'Available') deps.selectView(view);
    },
  });
}

function inspectorTabAction(
  id: string,
  label: string,
  keywords: readonly string[],
  tab: NavigationInspectorTab,
  deps: NavigationActionDeps,
): ActionDeclaration {
  return createActionDeclaration({
    id,
    label,
    keywords,
    requirement: ['FR-11', 'E16-UX2'],
    scope: 'node',
    binding: null,
    paletteVisibility: 'listed',
    focusPolicy: 'ReturnToInvoker',
    isAvailable: inspectorTabAvailability,
    run: (ctx) => {
      if (inspectorTabAvailability(ctx).kind === 'Available') deps.openInspectorTab(tab);
    },
  });
}

export function createNavigationActions(deps: NavigationActionDeps): readonly ActionDeclaration[] {
  const sharingAvailability = (ctx: ActionContext): ActionAvailability => {
    if (!deps.isSharingAvailable()) return unavailable(SHARING_UNAVAILABLE);
    return projectViewAvailability(ctx);
  };

  return Object.freeze([
    createActionDeclaration({
      id: 'view.open-overview',
      label: 'Go to Workspace Overview',
      keywords: ['overview', 'workspace', 'home', 'portfolio', 'projects', 'themes'],
      requirement: ['FR-11'],
      scope: 'workspace',
      binding: null,
      paletteVisibility: 'listed',
      focusPolicy: 'ReturnToInvoker',
      isAvailable: overviewAvailability,
      run: (ctx) => {
        if (overviewAvailability(ctx).kind === 'Available') deps.openOverview();
      },
    }),
    viewAction('view.open-outline', 'Switch to Outline View', ['outline', 'outliner', 'list', 'view'], '1', 'outline', deps),
    viewAction('view.open-visual', 'Switch to Visual Tree View', ['visual', 'visual tree', 'map', 'diagram', 'view'], '2', 'visual', deps),
    viewAction('view.open-gantt', 'Switch to Gantt View', ['gantt', 'timeline', 'schedule', 'roadmap', 'view'], '3', 'gantt', deps),
    viewAction('view.open-ideas', 'Switch to Idea Pad', ['idea', 'ideas', 'brainstorm', 'canvas', 'sketch', 'notes', 'view'], '5', 'ideas', deps),
    createActionDeclaration({
      id: 'theme.toggle',
      label: 'Toggle Light/Dark Theme',
      keywords: ['theme', 'dark', 'light', 'dark mode', 'light mode', 'appearance', 'color scheme'],
      requirement: ['FR-11'],
      scope: 'workspace',
      binding: null,
      paletteVisibility: 'listed',
      focusPolicy: 'ReturnToInvoker',
      isAvailable: () => AVAILABLE,
      run: () => deps.toggleTheme(),
    }),
    createActionDeclaration({
      id: 'project.create',
      label: 'New Project',
      keywords: ['new', 'create', 'add project', 'project'],
      requirement: ['FR-1', 'FR-11'],
      scope: 'workspace',
      binding: null,
      paletteVisibility: 'listed',
      focusPolicy: 'ReturnToInvoker',
      isAvailable: () => AVAILABLE,
      run: () => deps.createProject(),
    }),
    createActionDeclaration({
      id: 'project.share',
      label: 'Share Project',
      keywords: ['share', 'sharing', 'collaborate', 'collaboration', 'invite', 'members'],
      requirement: ['FR-11'],
      scope: 'project',
      binding: null,
      paletteVisibility: 'listed',
      focusPolicy: 'ReturnToInvoker',
      isAvailable: sharingAvailability,
      run: (ctx) => {
        if (sharingAvailability(ctx).kind === 'Available') deps.openShareDialog();
      },
    }),
    inspectorTabAction('inspector.open-brief', 'Inspector: Open Brief Tab', ['inspector', 'brief', 'details', 'description'], 'brief', deps),
    inspectorTabAction('inspector.open-questions', 'Inspector: Open Questions Tab', ['inspector', 'questions', 'open questions', 'decisions'], 'questions', deps),
    inspectorTabAction('inspector.open-acceptance', 'Inspector: Open Acceptance Criteria Tab', ['inspector', 'acceptance', 'criteria', 'definition of done'], 'acceptance', deps),
    inspectorTabAction('inspector.open-unlocks', 'Inspector: Open Unlocks Tab', ['inspector', 'unlocks', 'dependencies', 'blockers'], 'unlocks', deps),
    createActionDeclaration({
      id: 'inspector.toggle',
      label: 'Toggle Inspector',
      keywords: ['inspector', 'drawer', 'panel', 'details'],
      requirement: ['FR-11', 'E16-UX2'],
      scope: 'view',
      binding: { key: 'e', ctrlOrMeta: true },
      paletteVisibility: 'listed',
      focusPolicy: 'ReturnToInvoker',
      isAvailable: inspectorToggleAvailability,
      run: (ctx) => {
        if (inspectorToggleAvailability(ctx).kind === 'Available') deps.toggleInspector();
      },
    }),
  ]);
}

/** The ids produced by the factory, in declaration order. */
export const NAVIGATION_ACTION_IDS: readonly string[] = Object.freeze([
  'view.open-overview',
  'view.open-outline',
  'view.open-visual',
  'view.open-gantt',
  'view.open-ideas',
  'theme.toggle',
  'project.create',
  'project.share',
  'inspector.open-brief',
  'inspector.open-questions',
  'inspector.open-acceptance',
  'inspector.open-unlocks',
  'inspector.toggle',
]);
