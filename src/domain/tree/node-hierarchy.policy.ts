/**
 * Node hierarchy policy (Story 2.4, AD-16).
 *
 * Defines the fixed rank hierarchy:
 *   Vision (0) -> Theme (1) -> Component (2) -> Feature (3) -> Acceptance Criterion (4)
 *
 * Invariant: for every typed parent/child edge:
 *   rank(parent) <= rank(child)
 *
 * Equal ranks are valid (Vision -> Vision, Theme -> Theme, etc.).
 * Untyped (null) nodes are permanently permissive at either end.
 */

import type { NodeType } from './node.entity';
import { CANONICAL_NODE_TYPES, formatNodeTypeLabel } from './node-type.policy';

export const HIERARCHY_RANKS: Readonly<Record<NodeType, number>> = Object.freeze({
  Vision: 0,
  Theme: 1,
  Component: 2,
  Feature: 3,
  AcceptanceCriterion: 4,
});

export function nodeTypeRank(type: NodeType): number {
  return HIERARCHY_RANKS[type];
}

/**
 * Checks if parentType can validly contain childType.
 * Untyped (null) on either side is permissive and returns true.
 */
export function canParentNodeType(
  parentType: NodeType | null,
  childType: NodeType | null,
): boolean {
  if (parentType === null || childType === null) {
    return true;
  }
  return nodeTypeRank(parentType) <= nodeTypeRank(childType);
}

/**
 * Formats a plain-language explanation for why a typed parent/child edge is invalid.
 */
export function formatHierarchyInversionReason(
  parentType: NodeType,
  childType: NodeType,
): string {
  return `A ${formatNodeTypeLabel(parentType)} cannot contain a ${formatNodeTypeLabel(childType)}.`;
}

export type HierarchyValidationResult = Readonly<{
  valid: boolean;
  reason?: string;
}>;

/**
 * Validates a proposed node type against its immediate typed parent and all direct typed children.
 */
export function validateTypedNeighborhood(params: {
  parentType: NodeType | null;
  proposedType: NodeType | null;
  childTypes: readonly (NodeType | null)[];
}): HierarchyValidationResult {
  const { parentType, proposedType, childTypes } = params;

  if (proposedType === null) {
    return Object.freeze({ valid: true });
  }

  if (parentType !== null && !canParentNodeType(parentType, proposedType)) {
    return Object.freeze({
      valid: false,
      reason: formatHierarchyInversionReason(parentType, proposedType),
    });
  }

  for (const childType of childTypes) {
    if (childType !== null && !canParentNodeType(proposedType, childType)) {
      return Object.freeze({
        valid: false,
        reason: formatHierarchyInversionReason(proposedType, childType),
      });
    }
  }

  return Object.freeze({ valid: true });
}

/**
 * The type an item takes when its type is cycled from the keyboard: no type,
 * then each canonical type from the top of the hierarchy down, then back to no
 * type. A type that the parent or a direct child rules out is skipped. Returns
 * the current type when no other one fits.
 *
 * An acceptance criterion is not in the cycle, so a stray key cannot turn one
 * into an item that the same key could not turn back.
 */
export function nextNodeTypeInCycle(params: {
  currentType: NodeType | null;
  parentType: NodeType | null;
  childTypes: readonly (NodeType | null)[];
  direction: 1 | -1;
}): NodeType | null {
  const { currentType, parentType, childTypes, direction } = params;
  const cycle: readonly (NodeType | null)[] = [null, ...CANONICAL_NODE_TYPES];
  const start = cycle.indexOf(currentType);
  if (start === -1) return currentType;

  for (let step = 1; step < cycle.length; step++) {
    const candidate = cycle[(start + direction * step + cycle.length) % cycle.length];
    if (validateTypedNeighborhood({ parentType, proposedType: candidate, childTypes }).valid) {
      return candidate;
    }
  }
  return currentType;
}
