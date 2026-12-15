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
