/**
 * Outline focus helpers (FP-06230a88).
 *
 * Pure predicates used by "open this Feature in Outline": whether a focus
 * target lives inside the saved zoom subtree (so the Outline does not have to
 * widen its zoom to reach it), and where that target sits in the virtualized
 * item list (which includes contextual insertion cues between rows).
 */

import { describe, expect, it } from 'vitest';
import {
  findOutlineItemIndex,
  isNodeWithinSubtree,
  resolveZoomRootForFocusTarget,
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
