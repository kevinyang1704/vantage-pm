/**
 * Preset what-if scenarios for the sprint plan.
 *
 * The Delivery Board is planned by hand: only work someone put in a sprint is
 * in it, so a change of capacity on its own moves nothing. A scenario
 * therefore re-packs the planned work: everything in a sprint that is free to
 * move is placed again, in the order it is planned today (sprint, then
 * rank), so that it finishes as early as room and its dependencies allow. Work in the Backlog stays in the Backlog. The result is
 * an ordinary sprint plan, checked by the same placement policy as a drag, so
 * a preview can be applied exactly as shown.
 *
 * Pure: no I/O, inputs are never mutated.
 */

import type { ForecastSprintPlan } from '../../domain/forecast/forecast-plan.entity';
import { calculateSprintPlacement, type SprintPlacementInput } from '../../domain/forecast/sprint-placement.policy';
import type { SprintBoardProjection } from './sprint-board-projection';

export type RepackOptions = Readonly<{
  teamCapacity: number;
  capacities: Readonly<Record<string, number>>;
  /** Placements that stay exactly where they are. */
  keep: (placement: Readonly<{ itemId: string; sprint: number }>) => boolean;
  /** Planned order for the work that moves; defaults to its current sprint, then rank. */
  order?: (a: string, b: string) => number;
  /** No moved item starts before this sprint (default: the current sprint). */
  earliestStart?: number;
}>;

export type ScenarioResult = Readonly<{
  sprintPlan: ForecastSprintPlan;
  /** The team capacity the scenario plans with. */
  teamCapacity: number;
  /** Items whose sprint changed. */
  moved: readonly string[];
}>;

/**
 * Re-pack the planned work under new capacities, by the same rule as a hand
 * placement: an item starts in a sprint with room and runs on through the
 * next sprints until its points are done. Each item that moves gets the
 * earliest finish after everything it depends on (and, of the starts that
 * finish then, the latest). An item without an estimate stays where it is. Returns null when the result would not pass
 * the placement policy (it then cannot be previewed honestly).
 */
export function repackSprintPlan(input: SprintPlacementInput, options: RepackOptions): ScenarioResult | null {
  const placedSprint = new Map(input.placements.map((p) => [p.itemId, p.sprint] as const));
  const itemById = new Map(input.items.map((item) => [item.id, item] as const));
  const rank = new Map(input.items.map((item, index) => [item.id, index] as const));

  const pinned = input.placements.filter((placement) => {
    const item = itemById.get(placement.itemId);
    return options.keep(placement) || !item || item.points === null;
  });
  const pinnedIds = new Set(pinned.map((p) => p.itemId));

  // The board's own placement rule is the simulator: a candidate sprint is
  // tried by placing the item there, exactly as a hand placement would be.
  const run = (placements: readonly { itemId: string; sprint: number }[]) =>
    calculateSprintPlacement({
      ...input,
      teamCapacity: options.teamCapacity,
      capacities: options.capacities,
      placements,
      autoFill: false,
    });
  const placements: { itemId: string; sprint: number }[] = [...pinned];
  let current = run(placements);
  const finishOf = (id: string): number | undefined => current.allocations.get(id)?.finishSprint;

  const defaultOrder = (a: string, b: string): number =>
    (placedSprint.get(a) ?? Number.MAX_SAFE_INTEGER) - (placedSprint.get(b) ?? Number.MAX_SAFE_INTEGER) ||
    (rank.get(a) ?? 0) - (rank.get(b) ?? 0);
  const order = options.order ?? defaultOrder;
  const pending = input.placements
    .map((p) => p.itemId)
    .filter((id) => !pinnedIds.has(id))
    .sort(order);
  const toPlace = new Set(pending);

  const sourcesOf = (id: string): readonly string[] =>
    input.dependencies.filter((edge) => edge.targetId === id).map((edge) => edge.sourceId);
  const horizon = input.firstSprint + Math.max(input.horizonSprints ?? 520, 1) - 1;

  // Place in priority order. An item's dependencies go in first, wherever
  // they rank: priority decides the order, dependencies still decide what can
  // come first. A dependency loop leaves its items where they were.
  const visiting = new Set<string>();
  const place = (id: string): void => {
    if (!toPlace.has(id) || visiting.has(id)) return;
    visiting.add(id);
    let earliest = Math.max(input.firstSprint, options.earliestStart ?? input.firstSprint);
    for (const source of sourcesOf(id)) {
      const sourceItem = itemById.get(source);
      const outside = input.outsideItems?.get(source);
      if (sourceItem?.delivered || outside?.delivered) continue;
      if (finishOf(source) === undefined) place(source);
      const done = finishOf(source);
      if (done !== undefined) earliest = Math.max(earliest, done + 1);
    }
    visiting.delete(id);
    if (!toPlace.has(id)) return;
    toPlace.delete(id);

    // The earliest finish that pushes nothing already placed later. Of the
    // starts that finish then: where it is today (a scenario only moves what
    // it improves), else the latest (not spread thin across sprints).
    const todayStart = placedSprint.get(id);
    const candidates: { sprint: number; finish: number; result: ReturnType<typeof run> }[] = [];
    let soonest = Number.MAX_SAFE_INTEGER;
    for (let start = earliest; start <= horizon && start <= soonest; start += 1) {
      const trial = run([...placements, { itemId: id, sprint: start }]);
      const allocation = trial.allocations.get(id);
      if (!allocation || trial.brokenPlacements.length > current.brokenPlacements.length) continue;
      const pushed = placements.some((p) => {
        const before = current.allocations.get(p.itemId)?.finishSprint;
        const after = trial.allocations.get(p.itemId)?.finishSprint;
        return before !== undefined && (after === undefined || after > before);
      });
      if (pushed) continue;
      candidates.push({ sprint: start, finish: allocation.finishSprint, result: trial });
      soonest = Math.min(soonest, allocation.finishSprint);
    }
    const finishing = candidates.filter((candidate) => candidate.finish === soonest);
    const best =
      finishing.find((candidate) => candidate.sprint === todayStart) ?? finishing[finishing.length - 1] ?? null;
    // No room anywhere ahead: it stays where it was.
    const sprint = best?.sprint ?? todayStart!;
    placements.push({ itemId: id, sprint });
    current = best?.result ?? run(placements);
  };
  for (const id of pending) place(id);
  // Anything left is in a dependency loop: it stays where it was.
  for (const id of toPlace) placements.push({ itemId: id, sprint: placedSprint.get(id)! });

  const sprintPlan: ForecastSprintPlan = Object.freeze({
    placements: Object.freeze(placements.map((p) => Object.freeze({ ...p }))),
    capacities: Object.freeze({ ...options.capacities }),
  });
  // Every planned item must hold where the scenario puts it. (A drag is also
  // refused for pushing existing work later; a scenario may do that on
  // purpose, so only holding is checked.)
  const check = calculateSprintPlacement({
    ...input,
    teamCapacity: options.teamCapacity,
    capacities: options.capacities,
    placements: sprintPlan.placements,
    autoFill: false,
  });
  if (check.brokenPlacements.length > 0) return null;

  const moved = input.placements
    .filter((p) => placements.find((q) => q.itemId === p.itemId)?.sprint !== p.sprint)
    .map((p) => p.itemId);
  return Object.freeze({ sprintPlan, teamCapacity: options.teamCapacity, moved: Object.freeze(moved) });
}

/** Points one engineer adds: team capacity over the roster's people (weights), when there is a roster. */
export function pointsPerEngineer(teamCapacity: number, rosterWeightUnits: readonly number[]): number | null {
  const people = rosterWeightUnits.reduce((sum, units) => sum + units, 0) / 100;
  if (people <= 0 || teamCapacity <= 0) return null;
  return Math.max(1, Math.round(teamCapacity / people));
}

export type AddEngineersOptions = Readonly<{
  engineers: number;
  pointsPerEngineer: number;
  /** The first sprint they work in; earlier sprints keep today's capacity. */
  fromSprint: number;
}>;

/**
 * More people from a sprint on: the team capacity rises by their points,
 * sprints before `fromSprint` keep today's capacity (as per-sprint values),
 * and work from `fromSprint` on is re-packed into the room that opens up.
 */
export function addEngineersScenario(board: SprintBoardProjection, options: AddEngineersOptions): ScenarioResult | null {
  const before = board.teamCapacity;
  const after = before + Math.max(options.engineers, 0) * Math.max(options.pointsPerEngineer, 0);
  const capacities: Record<string, number> = { ...board.input.capacities };
  for (let sprint = board.firstSprint; sprint < options.fromSprint; sprint += 1) {
    if (typeof capacities[String(sprint)] !== 'number') capacities[String(sprint)] = before;
  }
  return repackSprintPlan(board.input, {
    teamCapacity: after,
    capacities,
    keep: (placement) => placement.sprint < options.fromSprint,
    earliestStart: options.fromSprint,
  });
}

// ── Re-prioritize ──────────────────────────────────────────────────────────

/** One ancestor of a planned item, from the top of the tree down. */
export type PriorityAncestor = Readonly<{ id: string; title: string; nodeType: string | null }>;

export type PriorityNode = Readonly<{
  id: string;
  title: string;
  nodeType: string | null;
  parentId: string | null;
  /** Planned items under it that a re-prioritization can move. */
  itemCount: number;
  /** Child groups (not items), in today's order. */
  children: readonly string[];
}>;

export type PriorityTree = Readonly<{
  nodes: ReadonlyMap<string, PriorityNode>;
  /** Top-level groups (visions), in today's order. */
  roots: readonly string[];
}>;

/** The key a level's order is stored under: its parent's id, or '' for the top. */
export const PRIORITY_TOP = '';

function movableIds(board: SprintBoardProjection): readonly string[] {
  return board.input.placements
    .filter((placement) => {
      const card = board.cards.get(placement.itemId);
      // Not started (or no status recorded): started and delivered work stays put.
      return (
        placement.sprint >= board.firstSprint &&
        card !== undefined &&
        card.deliveryStatus !== 'in_progress' &&
        card.deliveryStatus !== 'delivered'
      );
    })
    .map((placement) => placement.itemId);
}

/**
 * The groups (visions, themes, components…) that hold the planned work, in
 * today's order: a group comes where its earliest-planned item comes.
 */
export function buildPriorityTree(
  board: SprintBoardProjection,
  ancestorsOf: (id: string) => readonly PriorityAncestor[],
): PriorityTree {
  const placedSprint = new Map(board.input.placements.map((p) => [p.itemId, p.sprint] as const));
  const ids = [...movableIds(board)].sort(
    (a, b) =>
      (placedSprint.get(a) ?? 0) - (placedSprint.get(b) ?? 0) ||
      (board.cards.get(a)?.rank ?? 0) - (board.cards.get(b)?.rank ?? 0),
  );
  const nodes = new Map<string, { id: string; title: string; nodeType: string | null; parentId: string | null; itemCount: number; children: string[] }>();
  const roots: string[] = [];
  for (const id of ids) {
    let parentId: string | null = null;
    for (const ancestor of ancestorsOf(id)) {
      let node = nodes.get(ancestor.id);
      if (!node) {
        node = { id: ancestor.id, title: ancestor.title, nodeType: ancestor.nodeType, parentId, itemCount: 0, children: [] };
        nodes.set(ancestor.id, node);
        if (parentId === null) roots.push(ancestor.id);
        else nodes.get(parentId)?.children.push(ancestor.id);
      }
      node.itemCount += 1;
      parentId = ancestor.id;
    }
  }
  const frozen = new Map<string, PriorityNode>();
  for (const [id, node] of nodes) frozen.set(id, Object.freeze({ ...node, children: Object.freeze([...node.children]) }));
  return Object.freeze({ nodes: frozen, roots: Object.freeze(roots) });
}

/**
 * Re-pack planned work by a new priority. `order` holds, per level, the
 * groups in their new order (keyed by the parent group's id, `PRIORITY_TOP`
 * for the top). Items compare by their groups top-down, but only at levels
 * whose order changed; everywhere else, and within a group, today's order
 * holds. Work already started, and work in
 * past sprints, stays where it is; dependencies still come first.
 */
export function reprioritizeScenario(
  board: SprintBoardProjection,
  ancestorsOf: (id: string) => readonly PriorityAncestor[],
  order: ReadonlyMap<string, readonly string[]>,
): ScenarioResult | null {
  const tree = buildPriorityTree(board, ancestorsOf);
  const placedSprint = new Map(board.input.placements.map((p) => [p.itemId, p.sprint] as const));
  const indexIn = (parentKey: string, id: string): number => {
    const custom = order.get(parentKey);
    const list = custom ?? (parentKey === PRIORITY_TOP ? tree.roots : (tree.nodes.get(parentKey)?.children ?? []));
    const index = list.indexOf(id);
    return index === -1 ? Number.MAX_SAFE_INTEGER : index;
  };
  const today = (a: string, b: string): number =>
    (placedSprint.get(a) ?? 0) - (placedSprint.get(b) ?? 0) ||
    (board.cards.get(a)?.rank ?? 0) - (board.cards.get(b)?.rank ?? 0);
  // Only a level someone reordered groups the work. Today's sprints interleave
  // work from different groups, so sorting an untouched level by group would
  // reshuffle the plan nobody asked to change.
  const reordered = (parentKey: string): boolean => {
    const custom = order.get(parentKey);
    if (!custom) return false;
    const today = parentKey === PRIORITY_TOP ? tree.roots : (tree.nodes.get(parentKey)?.children ?? []);
    return custom.length !== today.length || custom.some((id, index) => id !== today[index]);
  };
  const compare = (a: string, b: string): number => {
    const pathA = ancestorsOf(a);
    const pathB = ancestorsOf(b);
    let parentKey = PRIORITY_TOP;
    for (let depth = 0; depth < Math.min(pathA.length, pathB.length); depth += 1) {
      const ga = pathA[depth].id;
      const gb = pathB[depth].id;
      if (ga !== gb) return (reordered(parentKey) ? indexIn(parentKey, ga) - indexIn(parentKey, gb) : 0) || today(a, b);
      parentKey = ga;
    }
    return today(a, b);
  };
  const movable = new Set(movableIds(board));
  return repackSprintPlan(board.input, {
    teamCapacity: board.teamCapacity,
    capacities: board.input.capacities,
    keep: (placement) => !movable.has(placement.itemId),
    order: compare,
  });
}
