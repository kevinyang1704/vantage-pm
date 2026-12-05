/**
 * Phone Outline filters, "where you are" path and figure roll-up.
 *
 * Pure functions over outline read-model nodes: no I/O, no React. The phone
 * Outline uses them to narrow a long plan to the work that matters right now
 * (filter chips), to say where a row sits in the hierarchy (path bar), and to
 * give a parent row one honest figure (the points of the work under it).
 *
 * Nothing here changes the model. A filter is view state only: it decides
 * which existing nodes are shown, never what is stored.
 *
 * Acceptance criteria are never outline rows (see projectVisibleOutline), so
 * they are ignored everywhere in this module: they neither count as children
 * nor match a filter.
 */

import type { DeliveryStatus, NodeType } from '../../domain/tree/node.entity';

export type OutlineFilter = 'all' | 'in_progress' | 'risk' | 'not_started' | 'delivered';

export interface OutlineFilterOption {
  readonly id: OutlineFilter;
  readonly label: string;
}

/** Chip order: everything, then what needs attention, then what is done. */
export const OUTLINE_FILTERS: readonly OutlineFilterOption[] = Object.freeze([
  Object.freeze({ id: 'all', label: 'All' }),
  Object.freeze({ id: 'in_progress', label: 'In progress' }),
  Object.freeze({ id: 'risk', label: 'Risk' }),
  Object.freeze({ id: 'not_started', label: 'Not started' }),
  Object.freeze({ id: 'delivered', label: 'Delivered' }),
] as const);

/** The node fields this module reads. Any outline read-model node fits. */
export interface FilterableNode {
  readonly id: string;
  readonly parentId: string | null;
  readonly title: string;
  readonly nodeType: NodeType | null;
  readonly deliveryStatus: DeliveryStatus;
  readonly effortPoints: number | null;
}

/** What a filter needs to know about a node beyond its own fields. */
export interface FilterContext {
  /** No outline children: the node is a piece of work, not a container. */
  readonly isLeaf: boolean;
  /** An advisory finding (risk or blocker) currently targets the node. */
  readonly hasRisk: boolean;
}

/**
 * Whether one node matches a filter on its own (before ancestors are added).
 *
 * Status chips match work items only (leaves). A parent's own status is
 * usually the authored default ("Not started") while its children move, so
 * counting parents would make "Not started" look busier than the plan is.
 * Risk matches at any level, because findings often target a theme or a
 * component rather than a feature.
 */
export function nodeMatchesFilter(
  node: FilterableNode,
  filter: OutlineFilter,
  context: FilterContext,
): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'risk':
      return context.hasRisk;
    case 'in_progress':
    case 'not_started':
    case 'delivered':
      return context.isLeaf && node.deliveryStatus === filter;
  }
}

function outlineNodes<T extends FilterableNode>(nodes: readonly T[]): readonly T[] {
  return nodes.filter((n) => n.nodeType !== 'AcceptanceCriterion');
}

function parentsWithChildren(nodes: readonly FilterableNode[]): ReadonlySet<string> {
  const parents = new Set<string>();
  for (const n of nodes) {
    if (n.parentId !== null) parents.add(n.parentId);
  }
  return parents;
}

function contextFor(
  node: FilterableNode,
  parents: ReadonlySet<string>,
  riskNodeIds: ReadonlySet<string>,
): FilterContext {
  return { isLeaf: !parents.has(node.id), hasRisk: riskNodeIds.has(node.id) };
}

/** How many nodes each chip would match, for the counts shown on the chips. */
export function countOutlineFilters(
  nodes: readonly FilterableNode[],
  riskNodeIds: ReadonlySet<string>,
): Readonly<Record<OutlineFilter, number>> {
  const rows = outlineNodes(nodes);
  const parents = parentsWithChildren(rows);
  const counts: Record<OutlineFilter, number> = {
    all: 0,
    in_progress: 0,
    risk: 0,
    not_started: 0,
    delivered: 0,
  };
  for (const node of rows) {
    const context = contextFor(node, parents, riskNodeIds);
    for (const option of OUTLINE_FILTERS) {
      // "All" counts work items, so its figure reads on the same scale as the
      // status chips beside it.
      const matches =
        option.id === 'all' ? context.isLeaf : nodeMatchesFilter(node, option.id, context);
      if (matches) counts[option.id] += 1;
    }
  }
  return Object.freeze(counts);
}

/**
 * Nodes to show under a filter: every match plus each match's ancestors, so a
 * match is never shown out of its context. Order is preserved. "All" returns
 * the input unchanged (acceptance criteria included, for the caller's
 * projection to drop as it always does).
 */
export function filterOutlineNodes<T extends FilterableNode>(
  nodes: readonly T[],
  filter: OutlineFilter,
  riskNodeIds: ReadonlySet<string>,
): readonly T[] {
  if (filter === 'all') return nodes;
  const rows = outlineNodes(nodes);
  const parents = parentsWithChildren(rows);
  const byId = new Map(rows.map((n) => [n.id, n] as const));
  const keep = new Set<string>();
  for (const node of rows) {
    if (!nodeMatchesFilter(node, filter, contextFor(node, parents, riskNodeIds))) continue;
    let cursor: T | undefined = node;
    while (cursor && !keep.has(cursor.id)) {
      keep.add(cursor.id);
      cursor = cursor.parentId === null ? undefined : byId.get(cursor.parentId);
    }
  }
  return rows.filter((n) => keep.has(n.id));
}

export interface PathStep {
  readonly id: string;
  readonly title: string;
}

/**
 * The ancestors of a node, outermost first, not including the node itself.
 * Empty for a top-level node or an unknown id. A broken parent chain (a cycle
 * or a missing parent) ends the path instead of looping.
 */
export function ancestorPath(
  nodes: readonly FilterableNode[],
  nodeId: string,
): readonly PathStep[] {
  const byId = new Map(nodes.map((n) => [n.id, n] as const));
  const path: PathStep[] = [];
  const seen = new Set<string>([nodeId]);
  let parentId = byId.get(nodeId)?.parentId ?? null;
  while (parentId !== null && !seen.has(parentId)) {
    const parent = byId.get(parentId);
    if (!parent) break;
    seen.add(parentId);
    path.unshift({ id: parent.id, title: parent.title });
    parentId = parent.parentId;
  }
  return Object.freeze(path);
}

/**
 * One figure per node: its own effort points when it has them, otherwise the
 * sum of its children's figures. Null when nothing beneath it is estimated,
 * so an unestimated branch shows no figure rather than "0 pt".
 */
export function rolledUpPoints(nodes: readonly FilterableNode[]): ReadonlyMap<string, number | null> {
  const rows = outlineNodes(nodes);
  const children = new Map<string, FilterableNode[]>();
  for (const n of rows) {
    if (n.parentId === null) continue;
    const list = children.get(n.parentId) ?? [];
    list.push(n);
    children.set(n.parentId, list);
  }
  const result = new Map<string, number | null>();
  const visiting = new Set<string>();
  const figure = (node: FilterableNode): number | null => {
    const known = result.get(node.id);
    if (known !== undefined) return known;
    if (node.effortPoints !== null) {
      result.set(node.id, node.effortPoints);
      return node.effortPoints;
    }
    if (visiting.has(node.id)) return null;
    visiting.add(node.id);
    let sum: number | null = null;
    for (const child of children.get(node.id) ?? []) {
      const value = figure(child);
      if (value !== null) sum = (sum ?? 0) + value;
    }
    visiting.delete(node.id);
    result.set(node.id, sum);
    return sum;
  };
  for (const n of rows) figure(n);
  return result;
}
