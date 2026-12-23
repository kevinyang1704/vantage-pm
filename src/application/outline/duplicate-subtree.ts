/**
 * Duplicate-subtree command shaping (BF-aed7ea8e).
 *
 * Shared, view-agnostic builder for the `DuplicateSubtree` wire command —
 * extracted from `handleDuplicateSubtree` so the exact production command
 * (including the descendant `idMap`) is unit- and SQLite-WASM-testable.
 * Pure: no React, no I/O.
 */

import {
  createDuplicateSubtreeWireCommand,
  type DuplicateSubtreeWireCommand,
} from '../../contracts/repository-commands';
import { positionBetween, positionForAppend } from '../../domain/tree/sibling-position.policy';
import { createChildrenIndex } from '../../domain/tree/tree-walk.policy';
import { createUuidV7 } from '../../../spikes/phase-0-durability/src/command-receipt';

export interface DuplicateSubtreeNodeInput {
  readonly id: string;
  readonly parentId: string | null;
  readonly position: bigint;
}

export interface BuildDuplicateSubtreeCommandInput {
  readonly projectId: string;
  readonly baseRevision: number;
  readonly sourceNodeId: string;
  readonly nodes: readonly DuplicateSubtreeNodeInput[];
  /** Injectable id mint — defaults to `createUuidV7`. */
  readonly createId?: () => string;
}

/**
 * Build the `DuplicateSubtree` wire command for `sourceNodeId`.
 *
 * Both persistence handlers resolve each non-root row's new id via
 * `idMap[srcId]` and its `parent_id` via `idMap[row.parent_id]`, falling back to
 * the source id when absent — so an empty map re-inserts descendants under
 * their existing primary keys. The map therefore pins `sourceNodeId ->
 * newRootId` (so direct children re-parent onto the copy) and mints a fresh id
 * for every reachable descendant.
 *
 * The descendant walk is an explicit stack over `createChildrenIndex` rather
 * than a recursive walker: arbitrarily deep trees cannot exhaust the call
 * stack, and the visited set (seeded with `sourceNodeId`) keeps it cycle-safe.
 */
export function buildDuplicateSubtreeWireCommand(
  input: BuildDuplicateSubtreeCommandInput,
): DuplicateSubtreeWireCommand {
  const mintId = input.createId ?? createUuidV7;

  const sourceNode = input.nodes.find((n) => n.id === input.sourceNodeId);
  const siblings = input.nodes
    .filter((n) => n.parentId === (sourceNode?.parentId ?? null))
    .slice()
    .sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0));
  const sourceIndex = sourceNode ? siblings.findIndex((n) => n.id === sourceNode.id) : -1;
  const nextSibling = sourceIndex !== -1 ? siblings[sourceIndex + 1] : undefined;
  const posRes = positionBetween(sourceNode?.position ?? null, nextSibling?.position ?? null);
  const newPosition = posRes.kind === 'Position' ? posRes.position : positionForAppend(sourceNode?.position ?? null);

  const newRootId = mintId();
  const idMap: Record<string, string> = { [input.sourceNodeId]: newRootId };

  const { childrenMap } = createChildrenIndex(input.nodes);
  const visited = new Set<string>([input.sourceNodeId]);
  const stack: string[] = [input.sourceNodeId];
  while (stack.length > 0) {
    const currentId = stack.pop()!;
    for (const child of childrenMap.get(currentId) ?? []) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      idMap[child.id] = mintId();
      stack.push(child.id);
    }
  }

  return createDuplicateSubtreeWireCommand({
    commandId: mintId(),
    projectId: input.projectId,
    baseRevision: input.baseRevision,
    sourceNodeId: input.sourceNodeId,
    newRootId,
    idMap: Object.freeze(idMap),
    newPosition,
  });
}
