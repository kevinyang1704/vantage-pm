/**
 * Project switch decision policy (Story 5.4 Task 1, AD-4/AD-5).
 *
 * Pure function deciding whether a project switch may proceed.
 * Queue predicates are caller-supplied so this stays unit-testable
 * without a fake dispatcher.
 *
 * FP-06230a88 adds the read-before-commit half of a switch: a switch that
 * jumps straight to a Feature must either complete *every* fallible read or
 * leave the user exactly where they were. `loadProjectSwitchData` performs the
 * reads and mutates nothing; `loadAndCommitProjectSwitch` hands the frozen
 * payload to a synchronous commit only once all of them resolved.
 */

export type ProjectSwitchDecision =
  | Readonly<{ kind: 'NoOp' }>
  | Readonly<{ kind: 'Blocked'; cause: string }>
  | Readonly<{ kind: 'Proceed' }>;

export function decideProjectSwitch(params: {
  targetProjectId: string;
  currentProjectId: string | null;
  isQueueSettled: boolean;
  blockingCause: string | null;
}): ProjectSwitchDecision {
  if (params.targetProjectId === params.currentProjectId) {
    return Object.freeze({ kind: 'NoOp' });
  }

  if (!params.isQueueSettled) {
    return Object.freeze({
      kind: 'Blocked',
      cause: params.blockingCause ?? 'Command queue is not settled.',
    });
  }

  return Object.freeze({ kind: 'Proceed' });
}

/** The fallible repository reads a project switch performs, in read order. */
export interface ProjectSwitchReadPorts<TModel, TViewState, TAffected, TSnapshot, TProject> {
  readonly queryProjectNodes: (projectId: string) => Promise<TModel>;
  readonly queryViewState: (projectId: string, viewId: 'outline' | 'visual' | 'gantt') => Promise<TViewState>;
  readonly queryAffectedReasons: (projectId: string) => Promise<TAffected>;
  /**
   * `null` when no analysis client is composed: forecast snapshots are then
   * not part of the switch at all.
   */
  readonly queryAnalysisSnapshot: ((projectId: string) => Promise<TSnapshot>) | null;
  readonly queryProjects: () => Promise<TProject>;
}

/** Every payload a committed switch needs, loaded before anything is mutated. */
export interface ProjectSwitchLoadedData<TModel, TViewState, TAffected, TSnapshot, TProject> {
  readonly model: TModel;
  readonly outlineViewState: TViewState;
  readonly visualViewState: TViewState;
  readonly ganttViewState: TViewState;
  readonly affectedReasons: TAffected;
  readonly analysisSnapshot: TSnapshot | null;
  readonly projects: TProject;
}

/**
 * Whether the focus of the project being left may be recorded in the session.
 *
 * The outline model in memory is not necessarily the outgoing project's: a
 * shelf selection inside Workspace Overview changes the selected project
 * without reloading the model, so the focused node can belong to a different
 * project. Recording it anyway would hand the next visit a foreign node id.
 */
export type OutgoingSessionFocusDecision =
  | Readonly<{ shouldSave: false }>
  | Readonly<{ shouldSave: true; focusedNodeId: string | null }>;

export function resolveOutgoingSessionFocus(params: {
  readonly outgoingProjectId: string | null;
  readonly loadedOutlineProjectId: string | null;
  readonly loadedOutlineNodes: readonly { readonly id: string }[];
  readonly focusedNodeId: string | null;
}): OutgoingSessionFocusDecision {
  if (
    params.outgoingProjectId === null ||
    params.loadedOutlineProjectId !== params.outgoingProjectId
  ) {
    return Object.freeze({ shouldSave: false });
  }

  if (
    params.focusedNodeId !== null &&
    !params.loadedOutlineNodes.some((node) => node.id === params.focusedNodeId)
  ) {
    return Object.freeze({ shouldSave: false });
  }

  return Object.freeze({ shouldSave: true, focusedNodeId: params.focusedNodeId });
}

/**
 * Await every read the switch needs. Throws on the first failure and has no
 * side effects, so a caller that commits afterwards never sees a half-loaded
 * project.
 */
export async function loadProjectSwitchData<TModel, TViewState, TAffected, TSnapshot, TProject>(
  targetProjectId: string,
  ports: ProjectSwitchReadPorts<TModel, TViewState, TAffected, TSnapshot, TProject>,
): Promise<ProjectSwitchLoadedData<TModel, TViewState, TAffected, TSnapshot, TProject>> {
  const model = await ports.queryProjectNodes(targetProjectId);
  const outlineViewState = await ports.queryViewState(targetProjectId, 'outline');
  const visualViewState = await ports.queryViewState(targetProjectId, 'visual');
  const ganttViewState = await ports.queryViewState(targetProjectId, 'gantt');
  const affectedReasons = await ports.queryAffectedReasons(targetProjectId);
  const analysisSnapshot = ports.queryAnalysisSnapshot
    ? await ports.queryAnalysisSnapshot(targetProjectId)
    : null;
  const projects = await ports.queryProjects();

  return Object.freeze({
    model,
    outlineViewState,
    visualViewState,
    ganttViewState,
    affectedReasons,
    analysisSnapshot,
    projects,
  });
}

/**
 * Load, then commit. `commit` runs at most once, synchronously, and only when
 * every read resolved — so a rejected read can never leave navigation state,
 * pending focus or a view-state patch behind.
 */
export async function loadAndCommitProjectSwitch<TModel, TViewState, TAffected, TSnapshot, TProject>(
  targetProjectId: string,
  ports: ProjectSwitchReadPorts<TModel, TViewState, TAffected, TSnapshot, TProject>,
  commit: (loaded: ProjectSwitchLoadedData<TModel, TViewState, TAffected, TSnapshot, TProject>) => void,
): Promise<ProjectSwitchLoadedData<TModel, TViewState, TAffected, TSnapshot, TProject>> {
  const loaded = await loadProjectSwitchData(targetProjectId, ports);
  commit(loaded);
  return loaded;
}

/** Shown when a theme open from Workspace Overview fails (matches the other overview routes). */
export const OPEN_THEME_FAILED_MESSAGE =
  'The theme could not be opened. Your projects are safe; try again.';

/** The views a project switch may land on. */
export type ProjectSwitchTargetView = 'outline' | 'visual' | 'gantt' | 'forecast' | 'ideas';

/** The slice of a view-state snapshot a committed switch needs to read. */
export type ProjectSwitchViewStateLike = Readonly<{
  readonly fields: Readonly<{
    readonly zoomRootId: string | null;
    readonly focusedThemeId: string | null;
  }>;
}>;

/** Everything a committed switch needs to seed view state and pick the focus. */
export type CommitProjectSwitchViewAndFocusInput<TViewState extends ProjectSwitchViewStateLike> =
  Readonly<{
    readonly targetProjectId: string;
    readonly targetView?: ProjectSwitchTargetView;
    /**
     * The theme the switch must focus. Present only when the switch was
     * started by opening a specific theme; it outranks whatever the target
     * project has saved.
     */
    readonly focusedThemeId?: string;
    readonly outlineViewState: TViewState;
    readonly visualViewState: TViewState;
    readonly ganttViewState: TViewState;
    readonly savedZoomRootId: string | null;
    readonly effectiveZoomRootId: string | null;
  }>;

/** The synchronous ports `commitProjectSwitchViewAndFocus` drives. */
export type CommitProjectSwitchViewAndFocusPorts<TViewState extends ProjectSwitchViewStateLike> =
  Readonly<{
    readonly setSnapshot: (snapshot: TViewState) => void;
    readonly submitOutlineZoomRoot: (projectId: string, zoomRootId: string | null) => void;
    readonly submitVisualFocusedTheme: (projectId: string, focusedThemeId: string) => void;
    readonly setViewMode: (mode: 'project') => void;
    readonly setActiveViewId: (viewId: ProjectSwitchTargetView) => void;
    readonly setSelectedProjectId: (projectId: string) => void;
    readonly setZoomRootId: (zoomRootId: string | null) => void;
    readonly setFocusedThemeId: (themeId: string | null) => void;
    readonly setVisualFocusedThemeId: (themeId: string | null) => void;
    readonly setFocusedNodeId: (nodeId: string | null) => void;
  }>;

/**
 * The one synchronous commit of a project switch: seed the target project's
 * view-state lanes, then move view mode, active view, selection, zoom root and
 * focus in the same tick so the first frame of the new project is already the
 * requested one.
 *
 * When a theme was requested, both the outline and the visual lane are
 * overridden with it: restoring the target project's own saved theme would
 * silently open a different theme than the one the user clicked. Without one,
 * every field keeps its existing "whatever was saved" behaviour.
 */
export function commitProjectSwitchViewAndFocus<TViewState extends ProjectSwitchViewStateLike>(
  input: CommitProjectSwitchViewAndFocusInput<TViewState>,
  ports: CommitProjectSwitchViewAndFocusPorts<TViewState>,
): void {
  ports.setSnapshot(input.outlineViewState);
  ports.setSnapshot(input.visualViewState);
  ports.setSnapshot(input.ganttViewState);
  if (input.effectiveZoomRootId !== input.savedZoomRootId) {
    ports.submitOutlineZoomRoot(input.targetProjectId, input.effectiveZoomRootId);
  }
  // Seeded above, so the patch lands on the freshly loaded revision and is
  // already visible to `getSnapshot` on the switched-to project's first render.
  if (input.focusedThemeId !== undefined) {
    ports.submitVisualFocusedTheme(input.targetProjectId, input.focusedThemeId);
  }

  ports.setViewMode('project');
  if (input.targetView) ports.setActiveViewId(input.targetView);
  ports.setSelectedProjectId(input.targetProjectId);
  ports.setZoomRootId(input.effectiveZoomRootId);

  if (input.focusedThemeId !== undefined) {
    ports.setFocusedThemeId(input.focusedThemeId);
    ports.setVisualFocusedThemeId(input.focusedThemeId);
    ports.setFocusedNodeId(input.focusedThemeId);
  } else {
    ports.setFocusedThemeId(input.outlineViewState.fields.focusedThemeId);
  }
}

/** What `switchProject` reported, reduced to what a theme open cares about. */
export type OpenThemeSwitchOutcome =
  | Readonly<{ kind: 'NoOp' }>
  | Readonly<{ kind: 'Blocked'; cause: string }>
  | Readonly<{ kind: 'Switched'; projectId: string }>;

/** What opening a theme from Workspace Overview ended up doing. */
export type OpenThemeResult =
  | Readonly<{ kind: 'Opened'; projectId: string; themeId: string }>
  | Readonly<{ kind: 'Blocked'; cause: string }>
  | Readonly<{ kind: 'Failed'; error: unknown }>;

/**
 * Ports for `openThemeFromOverview`. `switchProject` owns every mutation on a
 * `Switched` outcome; the focus/view ports below are the fallback used only
 * when the switch reported `NoOp` and therefore committed nothing itself.
 */
export type OpenThemeFromOverviewDeps = Readonly<{
  readonly switchProject: (
    projectId: string,
    options: Readonly<{ targetView: 'visual'; focusedThemeId: string }>,
  ) => Promise<OpenThemeSwitchOutcome>;
  readonly submitVisualFocusedTheme: (projectId: string, themeId: string) => void;
  readonly setFocusedThemeId: (themeId: string) => void;
  readonly setVisualFocusedThemeId: (themeId: string) => void;
  readonly setFocusedNodeId: (nodeId: string) => void;
  readonly setActiveViewId: (viewId: 'visual') => void;
  readonly setViewMode: (mode: 'project') => void;
  readonly setStatusMessage: (message: string | null) => void;
  readonly onError?: (error: unknown) => void;
}>;

/**
 * Open a theme from Workspace Overview.
 *
 * Nothing is mutated before `switchProject` resolves: a blocked switch, a
 * pending command queue or a failing read therefore leaves the user's focus,
 * view state and view mode exactly as they were. On a `Switched` outcome the
 * switch's own synchronous commit has already applied the target view, focus
 * and `projectId`-keyed view-state patch, so this applies no fallback; on a
 * `NoOp` outcome (no commit ran) it applies them here, keyed to the project
 * that was actually requested rather than to whatever the previous render had
 * selected.
 */
export async function openThemeFromOverview(
  projectId: string,
  themeId: string,
  deps: OpenThemeFromOverviewDeps,
): Promise<OpenThemeResult> {
  deps.setStatusMessage(null);

  try {
    const outcome = await deps.switchProject(projectId, {
      targetView: 'visual',
      focusedThemeId: themeId,
    });

    if (outcome.kind === 'Blocked') {
      deps.setStatusMessage(outcome.cause);
      return Object.freeze({ kind: 'Blocked', cause: outcome.cause });
    }

    if (outcome.kind === 'NoOp') {
      deps.submitVisualFocusedTheme(projectId, themeId);
      deps.setFocusedThemeId(themeId);
      deps.setVisualFocusedThemeId(themeId);
      deps.setFocusedNodeId(themeId);
      deps.setActiveViewId('visual');
      deps.setViewMode('project');
    }

    return Object.freeze({ kind: 'Opened', projectId, themeId });
  } catch (error) {
    deps.onError?.(error);
    deps.setStatusMessage(OPEN_THEME_FAILED_MESSAGE);
    return Object.freeze({ kind: 'Failed', error });
  }
}
