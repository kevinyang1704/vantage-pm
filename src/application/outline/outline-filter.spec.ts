import { describe, expect, it } from 'vitest';
import {
  ancestorPath,
  countOutlineFilters,
  filterOutlineNodes,
  nodeMatchesFilter,
  rolledUpPoints,
  type FilterableNode,
} from './outline-filter';

const node = (
  id: string,
  parentId: string | null,
  overrides: Partial<FilterableNode> = {},
): FilterableNode => ({
  id,
  parentId,
  title: id,
  nodeType: null,
  deliveryStatus: 'not_started',
  effortPoints: null,
  ...overrides,
});

// vision → theme t1 → component c1 → features f1..f4; theme t2 → c2 → f5, f6
const PLAN: readonly FilterableNode[] = [
  node('v', null),
  node('t1', 'v'),
  node('c1', 't1'),
  node('f1', 'c1', { deliveryStatus: 'delivered', effortPoints: 5 }),
  node('f2', 'c1', { deliveryStatus: 'in_progress', effortPoints: 13 }),
  node('f3', 'c1', { deliveryStatus: 'in_progress', effortPoints: 8 }),
  node('f4', 'c1', { effortPoints: 5 }),
  node('t2', 'v'),
  node('c2', 't2'),
  node('f5', 'c2', { deliveryStatus: 'in_progress', effortPoints: 8 }),
  node('f6', 'c2', { effortPoints: 13 }),
];
const RISKS = new Set(['f3', 'f5', 't2']);

describe('nodeMatchesFilter', () => {
  it('matches every node under "All"', () => {
    expect(nodeMatchesFilter(node('x', null), 'all', { isLeaf: false, hasRisk: false })).toBe(true);
  });

  it('matches status chips on work items only', () => {
    const parent = node('p', null, { deliveryStatus: 'in_progress' });
    expect(nodeMatchesFilter(parent, 'in_progress', { isLeaf: false, hasRisk: false })).toBe(false);
    expect(nodeMatchesFilter(parent, 'in_progress', { isLeaf: true, hasRisk: false })).toBe(true);
    expect(nodeMatchesFilter(parent, 'delivered', { isLeaf: true, hasRisk: false })).toBe(false);
  });

  it('matches risk at any level', () => {
    expect(nodeMatchesFilter(node('t', null), 'risk', { isLeaf: false, hasRisk: true })).toBe(true);
    expect(nodeMatchesFilter(node('t', null), 'risk', { isLeaf: true, hasRisk: false })).toBe(false);
  });
});

describe('countOutlineFilters', () => {
  it('counts work items per status, risks at any level', () => {
    expect(countOutlineFilters(PLAN, RISKS)).toEqual({
      all: 6,
      in_progress: 3,
      risk: 3,
      not_started: 2,
      delivered: 1,
    });
  });

  it('ignores acceptance criteria, which are never outline rows', () => {
    const withCriterion = [
      ...PLAN,
      node('ac', 'f4', { nodeType: 'AcceptanceCriterion', deliveryStatus: 'delivered' }),
    ];
    // f4 stays a leaf and the criterion is not a delivered item.
    expect(countOutlineFilters(withCriterion, RISKS)).toEqual(countOutlineFilters(PLAN, RISKS));
  });
});

describe('filterOutlineNodes', () => {
  it('returns the input unchanged for "All"', () => {
    expect(filterOutlineNodes(PLAN, 'all', RISKS)).toBe(PLAN);
  });

  it('keeps matches and their ancestors, in order', () => {
    expect(filterOutlineNodes(PLAN, 'in_progress', RISKS).map((n) => n.id)).toEqual([
      'v', 't1', 'c1', 'f2', 'f3', 't2', 'c2', 'f5',
    ]);
  });

  it('keeps a matching parent without pulling in its other children', () => {
    expect(filterOutlineNodes(PLAN, 'risk', RISKS).map((n) => n.id)).toEqual([
      'v', 't1', 'c1', 'f3', 't2', 'c2', 'f5',
    ]);
  });

  it('returns nothing when nothing matches', () => {
    expect(filterOutlineNodes(PLAN, 'risk', new Set())).toEqual([]);
  });
});

describe('ancestorPath', () => {
  it('lists ancestors outermost first, without the node', () => {
    expect(ancestorPath(PLAN, 'f2').map((s) => s.id)).toEqual(['v', 't1', 'c1']);
  });

  it('is empty for a top-level node or an unknown id', () => {
    expect(ancestorPath(PLAN, 'v')).toEqual([]);
    expect(ancestorPath(PLAN, 'missing')).toEqual([]);
  });

  it('stops at a broken parent chain instead of looping', () => {
    const cyclic = [node('a', 'b'), node('b', 'a')];
    expect(ancestorPath(cyclic, 'a').map((s) => s.id)).toEqual(['b']);
    expect(ancestorPath([node('a', 'gone')], 'a')).toEqual([]);
  });
});

describe('rolledUpPoints', () => {
  it('uses own points, otherwise the sum beneath', () => {
    const points = rolledUpPoints(PLAN);
    expect(points.get('f2')).toBe(13);
    expect(points.get('c1')).toBe(31);
    expect(points.get('c2')).toBe(21);
    expect(points.get('v')).toBe(52);
  });

  it('prefers a parent’s own estimate over its children', () => {
    const points = rolledUpPoints([node('p', null, { effortPoints: 3 }), node('c', 'p', { effortPoints: 8 })]);
    expect(points.get('p')).toBe(3);
  });

  it('is null for an unestimated branch, and survives a cycle', () => {
    expect(rolledUpPoints([node('p', null), node('c', 'p')]).get('p')).toBeNull();
    expect(rolledUpPoints([node('a', 'b'), node('b', 'a')]).get('a')).toBeNull();
  });
});
