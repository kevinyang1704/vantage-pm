/**
 * Outline focus resolution (Story 2.2 Task 3).
 *
 * Pure focus target resolver: determines which ancestors must be expanded
 * so the target node becomes part of the visible projection.
 */

import type { OutlineReadModel } from './outline-read-model';

export type FocusResolutionResult =
  | Readonly<{ kind: 'NotInProject' }>
  | Readonly<{
      kind: 'Resolved';
      collapsedAfterExpand: ReadonlySet<string>;
      ancestorsExpanded: readonly string[];
    }>;

export function resolveFocusTarget(
  model: OutlineReadModel,
  collapsedNodeIds: ReadonlySet<string>,
  targetNodeId: string,
): FocusResolutionResult {
  const nodeMap = new Map<string, string | null>(); // id -> parentId
  for (const node of model.nodes) {
    nodeMap.set(node.id, node.parentId);
  }

  if (!nodeMap.has(targetNodeId)) {
    return Object.freeze({ kind: 'NotInProject' });
  }

  const ancestorsExpanded: string[] = [];
  const nextCollapsed = new Set<string>(collapsedNodeIds);

  let currentParent = nodeMap.get(targetNodeId);
  const visited = new Set<string>();

  while (currentParent !== null && currentParent !== undefined) {
    if (visited.has(currentParent)) {
      break; // prevent cycle
    }
    visited.add(currentParent);

    if (nextCollapsed.has(currentParent)) {
      nextCollapsed.delete(currentParent);
      ancestorsExpanded.push(currentParent);
    }
    currentParent = nodeMap.get(currentParent);
  }

  return Object.freeze({
    kind: 'Resolved',
    collapsedAfterExpand: Object.freeze(nextCollapsed),
    ancestorsExpanded: Object.freeze(ancestorsExpanded),
  });
}

/** A node identity pair: enough to walk a parent chain. */
export interface FocusTreeRef {
  readonly id: string;
  readonly parentId: string | null;
}

/**
 * Whether `targetNodeId` sits at or below `rootNodeId` in the project tree.
 * A saved zoom root hides every node outside its subtree, so "open this
 * Feature in Outline" only has to widen the zoom when this is `false`.
 * An unknown target is not a descendant; a corrupt parent cycle terminates.
 */
export function isNodeWithinSubtree(
  nodes: readonly FocusTreeRef[],
  rootNodeId: string,
  targetNodeId: string,
): boolean {
  const parentOf = new Map<string, string | null>();
  for (const node of nodes) {
    parentOf.set(node.id, node.parentId);
  }

  if (!parentOf.has(targetNodeId)) return false;
  if (!parentOf.has(rootNodeId)) return false;

  const visited = new Set<string>();
  let current: string | null = targetNodeId;
  while (current !== null) {
    if (current === rootNodeId) return true;
    if (visited.has(current)) return false; // prevent cycle
    visited.add(current);
    const parent: string | null | undefined = parentOf.get(current);
    current = parent === undefined ? null : parent;
  }
  return false;
}

/**
 * The zoom root an Outline should adopt so `targetNodeId` is reachable.
 *
 * Keeps the saved zoom when there is no target, when the target is unknown (a
 * stale row must not destroy the user's saved zoom), or when the target is
 * already inside the zoom subtree. Otherwise widens to the whole project by
 * clearing the zoom root.
 */
export function resolveZoomRootForFocusTarget(
  nodes: readonly FocusTreeRef[],
  savedZoomRootId: string | null,
  targetNodeId: string | null,
): string | null {
  if (savedZoomRootId === null || targetNodeId === null) return savedZoomRootId;
  if (!nodes.some((node) => node.id === targetNodeId)) return savedZoomRootId;
  return isNodeWithinSubtree(nodes, savedZoomRootId, targetNodeId) ? savedZoomRootId : null;
}

/** One measured item in the Outline's virtualized list. */
export type OutlineListItem =
  | Readonly<{ kind: 'row'; nodeId: string }>
  | Readonly<{ kind: 'cue' }>;

/**
 * The virtualized item index of the row for `targetNodeId`, or `-1`.
 *
 * The virtualizer is indexed by *items*, not rows: a contextual insertion cue
 * may sit between two rows, so a row's virtual index is not its row index.
 */
export function findOutlineItemIndex(items: readonly OutlineListItem[], targetNodeId: string): number {
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item.kind === 'row' && item.nodeId === targetNodeId) return index;
  }
  return -1;
}

/* ── "Open in Outline" navigation handoff ──────────────────────────────── */

/** A node the Outline should focus once its project is on screen; newer `requestId`s win. */
export type PendingOutlineFocusTarget = Readonly<{ projectId: string; nodeId: string; requestId?: number }>;

export type OutlineJumpOutcome =
  | Readonly<{ kind: 'Switched'; nodeId: string; zoomWidened: boolean }>
  | Readonly<{ kind: 'Blocked'; cause: string | null }>
  | Readonly<{ kind: 'Superseded' }>;

export type QueueSettleOutcome = Readonly<{ ok: true }> | Readonly<{ ok: false; cause: string | null }>;

export type ExecuteOutlineJumpInput = Readonly<{
  originatingProjectId: string;
  requestId: number;
  targetNodeId: string;
  getLatestRequestId: () => number;
  getCurrentProjectId: () => string;
  getCurrentViewMode: () => string;
  settleQueue: (projectId: string) => Promise<QueueSettleOutcome>;
  getNodes: () => readonly FocusTreeRef[];
  getSavedZoomRootId: () => string | null;
  applyZoomRoot: (zoomRootId: string | null) => void;
  setPendingFocus: (target: PendingOutlineFocusTarget) => void;
  setFocusedNode: (nodeId: string) => void;
  commitOutlineView: () => void;
  onBlocked: (cause: string | null) => void;
}>;

/** Jumps to a node in Outline after the queue settles; blocked jumps touch nothing, stale ones exit silently. */
export async function executeOutlineJump(input: ExecuteOutlineJumpInput): Promise<OutlineJumpOutcome> {
  const { originatingProjectId: projectId, requestId, targetNodeId: nodeId } = input;
  const isStale = (): boolean => input.getLatestRequestId() !== requestId || input.getCurrentProjectId() !== projectId || input.getCurrentViewMode() !== 'project';
  if (isStale()) return Object.freeze({ kind: 'Superseded' });
  const settlement = await input.settleQueue(projectId);
  if (isStale()) return Object.freeze({ kind: 'Superseded' });
  if (!settlement.ok) {
    input.onBlocked(settlement.cause);
    return Object.freeze({ kind: 'Blocked', cause: settlement.cause });
  }
  const savedZoomRootId = input.getSavedZoomRootId();
  const nextZoomRootId = resolveZoomRootForFocusTarget(input.getNodes(), savedZoomRootId, nodeId);
  const zoomWidened = nextZoomRootId !== savedZoomRootId;
  if (zoomWidened) input.applyZoomRoot(nextZoomRootId);
  input.setPendingFocus({ projectId, nodeId, requestId });
  input.setFocusedNode(nodeId);
  input.commitOutlineView();
  return Object.freeze({ kind: 'Switched', nodeId, zoomWidened });
}

/* ── Guarded project-view switches (Forecast, Visual, Outline, Gantt) ────── */

export type GuardedViewSwitchOutcome =
  | Readonly<{ kind: 'Switched' }>
  | Readonly<{ kind: 'Blocked'; cause: string | null }>
  | Readonly<{ kind: 'Superseded' }>;

export type ExecuteGuardedViewSwitchInput = Readonly<{
  originatingProjectId: string | null;
  requestId: number;
  getLatestRequestId: () => number;
  getCurrentProjectId: () => string | null;
  getCurrentViewMode: () => string;
  settleQueue: (projectId: string) => Promise<QueueSettleOutcome>;
  commitView: () => void;
  onBlocked: (cause: string | null) => void;
}>;

/**
 * A project-view switch sharing `executeOutlineJump`'s settlement and
 * request-ID contract, so a newer navigation (Forecast, workspace, another
 * view) always supersedes a jump still waiting on the command queue.
 */
export async function executeGuardedViewSwitch(
  input: ExecuteGuardedViewSwitchInput,
): Promise<GuardedViewSwitchOutcome> {
  const projectId = input.originatingProjectId;
  const isStale = (): boolean => input.getLatestRequestId() !== input.requestId
    || input.getCurrentProjectId() !== projectId || input.getCurrentViewMode() !== 'project';
  if (projectId !== null) {
    const settlement = await input.settleQueue(projectId);
    if (isStale()) return Object.freeze({ kind: 'Superseded' });
    if (!settlement.ok) {
      input.onBlocked(settlement.cause);
      return Object.freeze({ kind: 'Blocked', cause: settlement.cause });
    }
  }
  if (isStale()) return Object.freeze({ kind: 'Superseded' });
  input.commitView();
  return Object.freeze({ kind: 'Switched' });
}

/* ── OutlineRow title-input focus decision (BF-7179b27d) ─────────────────── */

/** Where DOM focus sits at the moment an `OutlineRow` focus effect runs. */
export type OutlineRowActiveElementRelation =
  | 'self-input'
  | 'inside-row'
  | 'inside-tree'
  | 'outside-tree'
  | 'none-or-body';

/** The one DOM capability this module needs from a container element. */
export interface ContainsCheck<T> {
  contains(target: T): boolean;
}

export interface OutlineRowFocusEffectInput {
  readonly isFocused: boolean;
  readonly isEditingBody: boolean;
  readonly previous: Readonly<{
    isFocused: boolean;
    isEditingBody: boolean;
  }> | null;
  readonly activeElementRelation: OutlineRowActiveElementRelation;
}

/**
 * Classify `activeElement` relative to one row.
 *
 * The order matters: an unfocused document (`null`, `body`, `<html>`) reads as
 * "nowhere", and a control inside the row is never mistaken for a control
 * elsewhere in the tree — the row must not yank focus off a control the user
 * just clicked mid-gesture.
 */
export function classifyOutlineRowActiveElement<T>(
  params: Readonly<{
    activeElement: T | null;
    inputElement: T;
    rowElement: ContainsCheck<T> | null;
    treeElement: ContainsCheck<T> | null;
    bodyElement: T | null;
    documentElement: T | null;
  }>,
): OutlineRowActiveElementRelation {
  const { activeElement, inputElement, rowElement, treeElement, bodyElement, documentElement } = params;
  if (activeElement === null || activeElement === bodyElement || activeElement === documentElement) {
    return 'none-or-body';
  }
  if (activeElement === inputElement) return 'self-input';
  if (rowElement !== null && rowElement.contains(activeElement)) return 'inside-row';
  if (treeElement !== null && treeElement.contains(activeElement)) return 'inside-tree';
  return 'outside-tree';
}

/**
 * Whether an `OutlineRow` focus effect should move DOM focus to its title input.
 *
 * A passive mount or remount must never steal focus: when a filter restores a
 * previously focused row, focus belongs to the filter chip the user just
 * activated. Programmatic focus on a newly mounted row is the outline's job,
 * not the row's. Once mounted, the row follows an intentional focus move
 * inside the tree (or from nowhere) and picks focus back up when closing an
 * inline body edit dropped it on the document body.
 */
export function shouldOutlineRowFocusTitleInput(input: OutlineRowFocusEffectInput): boolean {
  if (!input.isFocused || input.isEditingBody) return false;
  if (input.previous === null) return false;
  const relation = input.activeElementRelation;
  if (relation === 'self-input' || relation === 'inside-row' || relation === 'outside-tree') return false;
  // Focus acquisition wins over a simultaneous body close: the row was not
  // focused before, so becoming focused is the move to honour.
  if (!input.previous.isFocused) return relation === 'inside-tree' || relation === 'none-or-body';
  // Closing the body editor on an already focused row only reclaims focus when
  // the editor took it nowhere; focus anywhere else is the user's own move.
  if (input.previous.isEditingBody) return relation === 'none-or-body';
  return false;
}
