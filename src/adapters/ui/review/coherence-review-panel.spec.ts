/**
 * CoherenceReviewPanel cycle-path steps (FP-910e25c1).
 *
 * Vitest runs without a DOM, so the panel's markup contract is read from
 * `renderToString` and `CyclePathSteps` is walked as a React element tree so
 * each step button's real `onClick` can be invoked.
 */

import { describe, expect, it, vi } from 'vitest';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import {
  CoherenceReviewPanel,
  CyclePathSteps,
  buildCyclePathSteps,
} from './coherence-review-panel';
import type { GroupedCoherenceReview } from '../../../application/review/coherence-review.projection';
import type {
  DateSequencingConflictFinding,
  PhaseSequencingConflictFinding,
  UnlockCycleFinding,
} from '../../../contracts/analysis-protocol';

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

const baseFinding = {
  projectId: 'proj-1',
  targetNodeId: 'a',
  narrative: 'Work that unlocks itself can never start.',
  fingerprint: 'fp-cycle',
};

function cycleFinding(overrides: Partial<UnlockCycleFinding> = {}): UnlockCycleFinding {
  return Object.freeze({
    ...baseFinding,
    id: 'cycle-1',
    kind: 'UnlockCycle' as const,
    cycleId: 'cycle-1',
    pathNodeIds: Object.freeze(['a', 'b', 'c', 'a']),
    pathNodeTitles: Object.freeze(['Alpha', 'Beta', 'Gamma', 'Alpha']),
    edgeIds: Object.freeze(['e-ab', 'e-bc', 'e-ca']),
    title: 'Unlock cycle: Alpha → Beta → Gamma → Alpha',
    ...overrides,
  });
}

function phaseConflictFinding(): PhaseSequencingConflictFinding {
  return Object.freeze({
    ...baseFinding,
    id: 'conflict-1',
    kind: 'PhaseSequencingConflict' as const,
    targetNodeId: 'b',
    edgeId: 'e-bc',
    sourceNodeId: 'b',
    sourcePhaseId: 'phase-2',
    sourcePhaseName: 'Phase 2',
    targetPhaseId: 'phase-1',
    targetPhaseName: 'Phase 1',
    title: 'Beta unlocks Phase 1 work',
  });
}

function dateConflictFinding(): DateSequencingConflictFinding {
  return Object.freeze({
    ...baseFinding,
    id: 'date-1',
    kind: 'DateSequencingConflict' as const,
    targetNodeId: 'c',
    edgeId: 'e-ca',
    sourceNodeId: 'c',
    sourceEndDate: '2026-09-20',
    targetStartDate: '2026-09-01',
    overlapDays: 19,
    title: 'Gamma ends after Alpha starts',
  });
}

function reviewOf(groupB: GroupedCoherenceReview['groupBSequencingAndCycles']): GroupedCoherenceReview {
  return Object.freeze({
    groupAOrphans: Object.freeze([]),
    groupBSequencingAndCycles: Object.freeze(groupB),
    groupCImbalances: Object.freeze([]),
    totalOpenCount: groupB.length,
  });
}

describe('buildCyclePathSteps', () => {
  it('keeps the loop-closing order and flags only the final step', () => {
    const steps = buildCyclePathSteps(cycleFinding());

    expect(steps).toHaveLength(4);
    expect(steps.map((step) => step.nodeId)).toEqual(['a', 'b', 'c', 'a']);
    expect(steps.map((step) => step.title)).toEqual(['Alpha', 'Beta', 'Gamma', 'Alpha']);
    expect(steps.map((step) => step.index)).toEqual([0, 1, 2, 3]);
    expect(steps.map((step) => step.isLoopClosing)).toEqual([false, false, false, true]);
  });

  it('does not mark the last step as loop-closing when the path does not return to its start', () => {
    const steps = buildCyclePathSteps({
      pathNodeIds: ['a', 'b'],
      pathNodeTitles: ['Alpha', 'Beta'],
    });

    expect(steps.map((step) => step.isLoopClosing)).toEqual([false, false]);
    // A two-node path where the second node is the first node again closes a
    // one-hop self loop, which is still a closing step.
    expect(
      buildCyclePathSteps({ pathNodeIds: ['a', 'a'], pathNodeTitles: ['Alpha', 'Alpha'] }).map(
        (step) => step.isLoopClosing,
      ),
    ).toEqual([false, true]);
  });

  it('falls back to (Untitled) for missing or blank titles', () => {
    const steps = buildCyclePathSteps({
      pathNodeIds: ['a', 'b', 'c', 'a'],
      pathNodeTitles: ['Alpha', '   ', ''],
    });

    expect(steps.map((step) => step.title)).toEqual(['Alpha', '(Untitled)', '(Untitled)', '(Untitled)']);
  });

  it('yields no steps for an empty path', () => {
    expect(buildCyclePathSteps({ pathNodeIds: [], pathNodeTitles: [] })).toEqual([]);
  });
});

describe('CyclePathSteps', () => {
  // The component is hook-free, so it can be called as a plain function and its
  // element tree walked — the same shape `ThemeDetailsTable` uses.
  const cycleStepsTree = (onFocusNode: (nodeId: string) => void): ReactNode =>
    CyclePathSteps({ finding: cycleFinding(), onFocusNode }) as ReactNode;

  const isStepButton = (element: ReactElement<Props>): boolean =>
    element.props.className === 'pm-coherence-panel__cycle-step-btn';

  const isArrow = (element: ReactElement<Props>): boolean =>
    element.props.className === 'pm-coherence-panel__cycle-arrow';

  it('renders an ordered list of step buttons separated by decorative arrows', () => {
    const tree = cycleStepsTree(() => {});

    const lists = findAll(tree, (element) => element.type === 'ol');
    expect(lists).toHaveLength(1);
    expect(lists[0].props['aria-label']).toBe('Cycle path');
    expect(lists[0].props.className).toBe('pm-coherence-panel__cycle-path');

    // The <ol> holds list items only: separator arrows stay inside the <li>.
    const listChildren = ([] as ReactNode[])
      .concat(lists[0].props.children as ReactNode)
      .filter((child): child is ReactElement<Props> => isValidElement(child));
    expect(listChildren).toHaveLength(4);
    expect(listChildren.every((child) => child.type === 'li')).toBe(true);
    for (const child of listChildren) {
      expect(findAll(child.props.children, isArrow).length).toBeLessThanOrEqual(1);
    }

    const items = findAll(tree, (element) => element.type === 'li');
    expect(items).toHaveLength(4);

    const buttons = findAll(tree, isStepButton);
    expect(buttons).toHaveLength(4);
    expect(buttons.every((button) => button.type === 'button')).toBe(true);
    expect(buttons.every((button) => button.props.type === 'button')).toBe(true);

    const arrows = findAll(tree, isArrow);
    expect(arrows).toHaveLength(3);
    expect(arrows.every((arrow) => arrow.props['aria-hidden'] === 'true')).toBe(true);
    expect(arrows.map((arrow) => arrow.props.children)).toEqual(['→', '→', '→']);
  });

  it('invokes onFocusNode with each node id in loop-closing order', () => {
    const onFocusNode = vi.fn();
    const tree = cycleStepsTree(onFocusNode);

    const buttons = findAll(tree, isStepButton);
    expect(buttons.map((button) => button.props['data-node-id'])).toEqual(['a', 'b', 'c', 'a']);
    expect(buttons.map((button) => button.props.children)).toEqual(['Alpha', 'Beta', 'Gamma', 'Alpha']);

    for (const button of buttons) (button.props.onClick as () => void)();

    expect(onFocusNode.mock.calls).toEqual([['a'], ['b'], ['c'], ['a']]);
  });

  it('renders nothing for a cycle with an empty path', () => {
    const tree = CyclePathSteps({
      finding: cycleFinding({ pathNodeIds: Object.freeze([]), pathNodeTitles: Object.freeze([]) }),
      onFocusNode: () => {},
    }) as ReactNode;

    expect(tree).toBeNull();
    expect(renderToString(createElement('div', null, tree))).toBe('<div></div>');
  });
});

describe('CoherenceReviewPanel cycle path markup', () => {
  const renderPanel = (groupB: GroupedCoherenceReview['groupBSequencingAndCycles']): string =>
    renderToString(
      createElement(CoherenceReviewPanel, {
        isOpen: true,
        review: reviewOf(groupB),
        onClose: () => {},
        onFocusNode: () => {},
        onDismissFinding: () => {},
      }),
    );

  it('renders one clickable step per path node for an UnlockCycle finding', () => {
    const html = renderPanel([cycleFinding()]);

    expect(html).toContain('<ol class="pm-coherence-panel__cycle-path" aria-label="Cycle path">');
    const buttons = html.match(/<button[^>]*pm-coherence-panel__cycle-step-btn[^>]*>/g) ?? [];
    expect(buttons).toHaveLength(4);
    for (const button of buttons) expect(button).toContain('type="button"');
    expect(html.match(/data-node-id="a"/g) ?? []).toHaveLength(2);
    expect(html.match(/pm-coherence-panel__cycle-arrow/g) ?? []).toHaveLength(3);
  });

  it('omits the cycle path for sequencing-conflict findings', () => {
    const html = renderPanel([phaseConflictFinding(), dateConflictFinding()]);

    expect(html).toContain('pm-coherence-panel__node-link');
    expect(html).not.toContain('pm-coherence-panel__cycle-path');
    expect(html).not.toContain('pm-coherence-panel__cycle-step-btn');
  });

  it('omits the cycle path for a cycle finding whose path is empty', () => {
    const html = renderPanel([
      cycleFinding({ pathNodeIds: Object.freeze([]), pathNodeTitles: Object.freeze([]) }),
    ]);

    expect(html).toContain('pm-coherence-panel__node-link');
    expect(html).not.toContain('pm-coherence-panel__cycle-path');
  });

  it('keeps the existing node link, narrative, dismiss action and native buttons', () => {
    const html = renderPanel([cycleFinding()]);

    expect(html).toContain('pm-coherence-panel__node-link');
    expect(html).toContain('pm-coherence-panel__narrative');
    expect(html).toContain('pm-coherence-panel__dismiss-btn');
    // Every interactive control is a native button — no ARIA-role substitutes.
    const buttons = html.match(/<button[^>]*>/g) ?? [];
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) expect(button).toContain('type="button"');
    expect(html).not.toContain('role="button"');
  });
});
