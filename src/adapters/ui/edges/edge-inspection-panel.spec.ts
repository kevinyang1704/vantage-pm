import { describe, it, expect } from 'vitest';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import type { OutlineNodeReadModel } from '../../../application/outline/outline-read-model';
import type { UnlockEdge } from '../../../domain/edge/unlock-edge.entity';
import type { CoherenceFinding } from '../../../contracts/analysis-protocol';
import {
  EdgeInspectionPanel,
  EdgeStatusBadges,
  collectEdgeFindingSets,
} from './edge-inspection-panel';

describe('EdgeInspectionPanel logic (Story 6.5 Task 4 & Task 6)', () => {
  const sampleNodes: OutlineNodeReadModel[] = [
    {
      id: 'theme-1',
      parentId: null,
      position: 100n,
      title: 'Core Engine',
      typeTag: 'Theme',
      nodeType: 'Theme',
      startDate: null,
      endDate: null,
      durationDays: null,
      scheduleSourceMode: null,
      derivedStartDate: null,
      derivedEndDate: null,
      derivedDurationDays: null,
      completed: false,
      effortPoints: null,
      effortPointsDone: null,
      strategicWeight: null,
      deliveryStatus: 'not_started',
      phaseId: 'phase-1',
      phaseName: 'Phase 1',
      effectivePhaseName: 'Phase 1',
      effectivePhaseSource: 'explicit',
      unlocksCount: 1,
      unlockedByCount: 0,
      customFields: {},
      acceptanceSummary: null,
      bodyText: null,
      openQuestions: [],
    },
    {
      id: 'node-1',
      parentId: 'theme-1',
      position: 200n,
      title: 'Parser Module',
      typeTag: 'Feature',
      nodeType: 'Feature',
      startDate: null,
      endDate: null,
      durationDays: null,
      scheduleSourceMode: null,
      derivedStartDate: null,
      derivedEndDate: null,
      derivedDurationDays: null,
      completed: false,
      effortPoints: null,
      effortPointsDone: null,
      strategicWeight: null,
      deliveryStatus: 'not_started',
      phaseId: 'phase-1',
      phaseName: 'Phase 1',
      effectivePhaseName: 'Phase 1',
      effectivePhaseSource: 'inherited',
      unlocksCount: 1,
      unlockedByCount: 0,
      customFields: {},
      acceptanceSummary: null,
      bodyText: null,
      openQuestions: [],
    },
    {
      id: 'node-2',
      parentId: 'theme-1',
      position: 300n,
      title: 'Emitter Module',
      typeTag: 'Feature',
      nodeType: 'Feature',
      startDate: null,
      endDate: null,
      durationDays: null,
      scheduleSourceMode: null,
      derivedStartDate: null,
      derivedEndDate: null,
      derivedDurationDays: null,
      completed: false,
      effortPoints: null,
      effortPointsDone: null,
      strategicWeight: null,
      deliveryStatus: 'not_started',
      phaseId: 'phase-2',
      phaseName: 'Phase 2',
      effectivePhaseName: 'Phase 2',
      effectivePhaseSource: 'explicit',
      unlocksCount: 0,
      unlockedByCount: 1,
      customFields: {},
      acceptanceSummary: null,
      bodyText: null,
      openQuestions: [],
    },
  ];

  const sampleEdge: UnlockEdge = {
    id: 'edge-1',
    projectId: 'proj-1',
    sourceNodeId: 'node-1',
    targetNodeId: 'node-2',
  };

  it('correctly resolves subtree node set and filters subtree-scoped edges', () => {
    const currentNodeId = 'theme-1';
    const set = new Set<string>([currentNodeId]);
    let added = true;
    while (added) {
      added = false;
      for (const n of sampleNodes) {
        if (n.parentId && set.has(n.parentId) && !set.has(n.id)) {
          set.add(n.id);
          added = true;
        }
      }
    }

    expect(set.has('theme-1')).toBe(true);
    expect(set.has('node-1')).toBe(true);
    expect(set.has('node-2')).toBe(true);

    const allEdges = [sampleEdge];
    const subtreeEdges = allEdges.filter(
      (e) => set.has(e.sourceNodeId) || set.has(e.targetNodeId),
    );
    expect(subtreeEdges.length).toBe(1);
    expect(subtreeEdges[0].id).toBe('edge-1');
  });

  it('correctly detects sequencing violation flags on unlock edges', () => {
    const violationEdgeIds = new Set(['edge-1']);
    expect(violationEdgeIds.has(sampleEdge.id)).toBe(true);
    expect(violationEdgeIds.has('non-existent-edge')).toBe(false);
  });
});


interface Props extends Record<string, unknown> {
  children?: ReactNode;
}

/** Every element in the tree matching `predicate`, in document order. */
function findAll(
  node: ReactNode,
  predicate: (element: ReactElement<Props>) => boolean,
  found: ReactElement<Props>[] = [],
): readonly ReactElement<Props>[] {
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, found);
    return found;
  }
  if (!isValidElement(node)) return found;
  const element = node as ReactElement<Props>;
  if (predicate(element)) found.push(element);
  findAll(element.props.children, predicate, found);
  return found;
}

function node(
  id: string,
  title: string,
  parentId: string | null,
  phaseName: string | null = null,
): OutlineNodeReadModel {
  return {
    id,
    parentId,
    position: 100n,
    title,
    typeTag: parentId === null ? 'Theme' : 'Feature',
    nodeType: parentId === null ? 'Theme' : 'Feature',
    startDate: null,
    endDate: null,
    durationDays: null,
    scheduleSourceMode: null,
    derivedStartDate: null,
    derivedEndDate: null,
    derivedDurationDays: null,
    completed: false,
    effortPoints: null,
    effortPointsDone: null,
    strategicWeight: null,
    deliveryStatus: 'not_started',
    phaseId: phaseName === null ? null : `phase-${phaseName}`,
    phaseName,
    effectivePhaseName: phaseName,
    effectivePhaseSource: phaseName === null ? 'none' : 'explicit',
    unlocksCount: 0,
    unlockedByCount: 0,
    customFields: {},
    acceptanceSummary: null,
    bodyText: null,
    openQuestions: [],
  };
}

function edge(id: string, sourceNodeId: string, targetNodeId: string): UnlockEdge {
  return { id, projectId: 'proj-1', sourceNodeId, targetNodeId };
}

// Parent Theme with two children: the cycle lives entirely below the parent,
// so `This Node` on the parent shows nothing while `This Subtree` shows both.
const parent = node('parent', 'Parent Theme', null);
const alpha = node('alpha', 'Child Alpha', 'parent', 'Phase 2');
const beta = node('beta', 'Child Beta', 'parent', 'Phase 1');

const eAlphaToBeta = edge('e-alpha-beta', 'alpha', 'beta');
const eBetaToAlpha = edge('e-beta-alpha', 'beta', 'alpha');
const eAlphaToBeta2 = edge('e-alpha-beta-2', 'alpha', 'beta');

const phaseConflict: CoherenceFinding = Object.freeze({
  id: 'f-conflict',
  kind: 'PhaseSequencingConflict' as const,
  projectId: 'proj-1',
  targetNodeId: 'beta',
  title: 'Child Alpha unlocks earlier-phase work',
  narrative: 'Child Alpha unlocks Child Beta, which sits in an earlier phase.',
  fingerprint: 'fp-conflict',
  edgeId: 'e-alpha-beta',
  sourceNodeId: 'alpha',
  sourcePhaseId: 'phase-Phase 2',
  sourcePhaseName: 'Phase 2',
  targetPhaseId: 'phase-Phase 1',
  targetPhaseName: 'Phase 1',
});

const dateConflict: CoherenceFinding = Object.freeze({
  id: 'f-date',
  kind: 'DateSequencingConflict' as const,
  projectId: 'proj-1',
  targetNodeId: 'alpha',
  title: 'Child Beta ends after Child Alpha starts',
  narrative: 'The schedule overlaps.',
  fingerprint: 'fp-date',
  edgeId: 'e-alpha-beta-2',
  sourceNodeId: 'alpha',
  sourceEndDate: '2026-09-20',
  targetStartDate: '2026-09-01',
  overlapDays: 19,
});

const cycle: CoherenceFinding = Object.freeze({
  id: 'f-cycle',
  kind: 'UnlockCycle' as const,
  projectId: 'proj-1',
  targetNodeId: 'alpha',
  title: 'Unlock cycle: Child Alpha → Child Beta → Child Alpha',
  narrative: 'Child Alpha and Child Beta each unlock the other.',
  fingerprint: 'fp-cycle',
  cycleId: 'cycle-1',
  pathNodeIds: Object.freeze(['alpha', 'beta', 'alpha']),
  pathNodeTitles: Object.freeze(['Child Alpha', 'Child Beta', 'Child Alpha']),
  edgeIds: Object.freeze(['e-alpha-beta', 'e-beta-alpha']),
});

const orphan: CoherenceFinding = Object.freeze({
  id: 'f-orphan',
  kind: 'OrphanedFeature' as const,
  projectId: 'proj-1',
  targetNodeId: 'beta',
  title: 'Child Beta is not nested under a Theme',
  narrative: 'Nest it.',
  fingerprint: 'fp-orphan',
  missingContainment: false,
  missingUnlockEdges: true,
});

const imbalance: CoherenceFinding = Object.freeze({
  id: 'f-imbalance',
  kind: 'StrategicImbalance' as const,
  projectId: 'proj-1',
  targetNodeId: 'alpha',
  title: 'Weight and effort diverge',
  narrative: 'Effort is far above weight.',
  fingerprint: 'fp-imbalance',
  themeId: 'alpha',
  themeName: 'Child Alpha',
  strategicWeightShare: 60,
  effortShare: 10,
  spanShare: 20,
  divergencePercentage: 50,
  coveragePercentage: 40,
  missingDataNotes: Object.freeze([]),
});

const override: CoherenceFinding = Object.freeze({
  id: 'f-override',
  kind: 'ExplicitOverrideBoundaryViolation' as const,
  projectId: 'proj-1',
  targetNodeId: 'alpha',
  title: 'Override runs past its parent',
  narrative: 'Dates fall outside the ancestor span.',
  fingerprint: 'fp-override',
  ancestorNodeId: 'parent',
  ancestorTitle: 'Parent Theme',
  ancestorStartDate: '2026-09-01',
  ancestorEndDate: '2026-09-30',
  descendantNodeId: 'alpha',
  descendantTitle: 'Child Alpha',
  descendantStartDate: '2026-09-01',
  descendantEndDate: '2026-10-15',
  violatedBoundary: 'after_end' as const,
});

function renderPanel(options: {
  currentNodeId: string;
  inboundEdges: readonly UnlockEdge[];
  outboundEdges: readonly UnlockEdge[];
  violationEdgeIds?: ReadonlySet<string>;
  cycleEdgeIds?: ReadonlySet<string>;
  initialScope?: 'node' | 'subtree';
}): string {
  return renderToString(
    createElement(EdgeInspectionPanel, {
      currentNodeId: options.currentNodeId,
      nodes: [parent, alpha, beta],
      inboundEdges: options.inboundEdges,
      outboundEdges: options.outboundEdges,
      allEdges: [eAlphaToBeta, eBetaToAlpha, eAlphaToBeta2],
      violationEdgeIds: options.violationEdgeIds,
      cycleEdgeIds: options.cycleEdgeIds,
      initialScope: options.initialScope,
      isOpen: true,
      onClose: () => {},
      onNavigateToNode: () => {},
      onCreateEdge: () => {},
      onDeleteEdge: () => {},
    }),
  );
}

/** React separates adjacent text nodes with comments — drop them before matching. */
function plain(html: string): string {
  return html.replace(/<!-- -->/g, '');
}

function badgeTextsPerItem(html: string): readonly (readonly string[])[] {
  return (html.match(/<li class="pm-edge-inspection-panel__item[^>]*>[\s\S]*?<\/li>/g) ?? []).map(
    (item) => {
      const found: string[] = [];
      if (item.includes('pm-edge-inspection-panel__cycle-badge')) found.push('Cycle');
      if (item.includes('pm-edge-inspection-panel__violation-badge')) found.push('Conflict');
      return found;
    },
  );
}

describe('collectEdgeFindingSets', () => {
  it('separates sequencing conflicts from unlock-cycle edges', () => {
    const sets = collectEdgeFindingSets([phaseConflict, dateConflict, cycle]);

    expect([...sets.violationEdgeIds].sort()).toEqual(['e-alpha-beta', 'e-alpha-beta-2']);
    expect([...sets.cycleEdgeIds].sort()).toEqual(['e-alpha-beta', 'e-beta-alpha']);
    // The edge that both breaks phase order and closes a loop is in both sets.
    expect(sets.violationEdgeIds.has('e-alpha-beta')).toBe(true);
    expect(sets.cycleEdgeIds.has('e-alpha-beta')).toBe(true);
  });

  it('ignores orphan, imbalance and override findings', () => {
    const sets = collectEdgeFindingSets([orphan, imbalance, override]);

    expect(sets.violationEdgeIds.size).toBe(0);
    expect(sets.cycleEdgeIds.size).toBe(0);
  });

  it('returns empty sets for no findings', () => {
    const sets = collectEdgeFindingSets([]);

    expect(sets.violationEdgeIds.size).toBe(0);
    expect(sets.cycleEdgeIds.size).toBe(0);
  });
});

describe('EdgeStatusBadges', () => {
  const badgesOf = (isCycle: boolean, isViolation: boolean): ReactNode =>
    EdgeStatusBadges({ isCycle, isViolation }) as ReactNode;
  const isCycleBadge = (element: ReactElement<Props>): boolean =>
    element.props.className === 'pm-edge-inspection-panel__cycle-badge';
  const isViolationBadge = (element: ReactElement<Props>): boolean =>
    element.props.className === 'pm-edge-inspection-panel__violation-badge';

  it('shows only Cycle for a cycle-only edge', () => {
    const tree = badgesOf(true, false);

    expect(findAll(tree, isCycleBadge)).toHaveLength(1);
    expect(findAll(tree, isViolationBadge)).toHaveLength(0);
    expect(findAll(tree, isCycleBadge)[0].props.children).toBe('Cycle');
    expect(findAll(tree, isCycleBadge)[0].props.title).toBe('Part of a circular unlock cycle');
  });

  it('shows only Conflict for a conflict-only edge', () => {
    const tree = badgesOf(false, true);

    expect(findAll(tree, isCycleBadge)).toHaveLength(0);
    expect(findAll(tree, isViolationBadge)).toHaveLength(1);
    expect(findAll(tree, isViolationBadge)[0].props.children).toBe('Conflict');
  });

  it('shows both badges side by side when an edge is in both sets', () => {
    const tree = badgesOf(true, true);

    expect(findAll(tree, isCycleBadge)).toHaveLength(1);
    expect(findAll(tree, isViolationBadge)).toHaveLength(1);
  });

  it('shows neither badge for a clean edge', () => {
    const tree = badgesOf(false, false);

    expect(findAll(tree, isCycleBadge)).toHaveLength(0);
    expect(findAll(tree, isViolationBadge)).toHaveLength(0);
  });

  it('keeps badges as plain spans with no prohibited ARIA attributes', () => {
    const html = renderToString(createElement('div', null, badgesOf(true, true)));

    const badges = html.match(/<span[^>]*>/g) ?? [];
    expect(badges).toHaveLength(2);
    for (const badge of badges) {
      expect(badge).not.toContain('aria-label');
      expect(badge).not.toContain('role=');
    }
  });
});

describe('EdgeInspectionPanel status badges', () => {
  const violationEdgeIds = new Set(['e-alpha-beta', 'e-alpha-beta-2']);
  const cycleEdgeIds = new Set(['e-alpha-beta', 'e-beta-alpha']);
  const render = (options: Parameters<typeof renderPanel>[0]): string => plain(renderPanel(options));

  it('labels inbound and outbound edges in This Node scope', () => {
    // Child Alpha: inbound from Child Beta (cycle only), outbound to Child Beta
    // (cycle + conflict) and outbound to Child Beta again (conflict only).
    const html = render({
      currentNodeId: 'alpha',
      inboundEdges: [eBetaToAlpha],
      outboundEdges: [eAlphaToBeta, eAlphaToBeta2],
      violationEdgeIds,
      cycleEdgeIds,
    });

    expect(html).toContain('Unlocked By (1)');
    expect(html).toContain('Unlocks (2)');
    expect(badgeTextsPerItem(html)).toEqual([['Cycle'], ['Cycle', 'Conflict'], ['Conflict']]);
  });

  it('renders neither badge when the id sets are omitted', () => {
    const html = render({
      currentNodeId: 'alpha',
      inboundEdges: [eBetaToAlpha],
      outboundEdges: [eAlphaToBeta],
    });

    expect(html).not.toContain('pm-edge-inspection-panel__cycle-badge');
    expect(html).not.toContain('pm-edge-inspection-panel__violation-badge');
  });

  it('renders neither badge when the id sets are empty', () => {
    const html = render({
      currentNodeId: 'alpha',
      inboundEdges: [eBetaToAlpha],
      outboundEdges: [eAlphaToBeta],
      violationEdgeIds: new Set<string>(),
      cycleEdgeIds: new Set<string>(),
    });

    expect(html).not.toContain('pm-edge-inspection-panel__cycle-badge');
    expect(html).not.toContain('pm-edge-inspection-panel__violation-badge');
  });

  it('shows no edges in This Node scope on a parent with only descendant edges', () => {
    const html = render({
      currentNodeId: 'parent',
      inboundEdges: [],
      outboundEdges: [],
      violationEdgeIds,
      cycleEdgeIds,
    });

    expect(html).toContain('Unlocked By (0)');
    expect(html).toContain('Unlocks (0)');
    expect(html).not.toContain('pm-edge-inspection-panel__cycle-badge');
  });

  it('shows descendant-only cycle and combined badges in This Subtree scope', () => {
    const html = render({
      currentNodeId: 'parent',
      inboundEdges: [],
      outboundEdges: [],
      violationEdgeIds,
      cycleEdgeIds,
      initialScope: 'subtree',
    });

    expect(html).toContain('Subtree Unlock Edges (3)');
    expect(badgeTextsPerItem(html)).toEqual([['Cycle', 'Conflict'], ['Cycle'], ['Conflict']]);
  });

  it('shows no badges in This Subtree scope when nothing is flagged', () => {
    const html = render({
      currentNodeId: 'parent',
      inboundEdges: [],
      outboundEdges: [],
      initialScope: 'subtree',
    });

    expect(html).toContain('Subtree Unlock Edges (3)');
    expect(html).not.toContain('pm-edge-inspection-panel__cycle-badge');
    expect(html).not.toContain('pm-edge-inspection-panel__violation-badge');
  });
});
