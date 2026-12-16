import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { DeliveryBoard, type DeliveryBoardProps } from './delivery-board';
import { createForecastConfiguration, createForecastPlan } from '../../../domain/forecast/forecast-plan.entity';
import type { ForecastResult } from '../../../domain/forecast/forecast-result';

const PROJECT_ID = '019ffe00-0000-7000-8000-000000000001';
const A = '019ffe00-0000-7000-8000-000000000002';
const B = '019ffe00-0000-7000-8000-000000000003';

const plan = createForecastPlan({
  projectId: PROJECT_ID,
  selectedFeatureIds: [A, B],
  sprintPlan: { placements: [{ itemId: A, sprint: 10 }, { itemId: B, sprint: 11 }], capacities: {} },
  configuration: createForecastConfiguration({
    pointsPerSprint: 10,
    sprintLengthDays: 14,
    startSprintOrdinal: 10,
    startDate: '2026-09-07',
  }),
});

const result: ForecastResult = {
  state: 'ready',
  projectId: PROJECT_ID,
  projectRevision: 4,
  policyVersion: 'shared-capacity-v1',
  materialFingerprint: 'fp',
  coverage: {
    selectedCount: 2,
    estimatedCount: 2,
    ratio: { numerator: 1, denominator: 1 },
  },
  totalKnownPoints: 20,
  arithmetic: {
    totalPoints: 20,
    pointsPerSprint: 10,
    requiredSprints: { numerator: 2, denominator: 1 },
    occupiedSprints: 2,
    completionSprint: 11,
    completionDate: '2026-10-04',
    sprintLengthDays: 14,
    startSprintOrdinal: 10,
    startDate: '2026-09-07',
    asOfDate: '2026-09-08',
  },
  assumptions: {
    policyVersion: 'shared-capacity-v1',
    cadence: 'fixed-contiguous',
    groupingPremise: 'sequential-only',
    rounding: 'ceil-once',
  },
  issues: [],
  allocation: {
    timelines: [
      {
        featureId: A,
        estimate: 10,
        isMilestone: false,
        startOffset: { numerator: 0, denominator: 1 },
        finishOffset: { numerator: 1, denominator: 1 },
        startSprintOrdinal: 10,
        completionSprintOrdinal: 10,
        startDate: '2026-09-07',
        completionDate: '2026-09-20',
        parallelGroupIndex: null,
      },
      {
        featureId: B,
        estimate: 10,
        isMilestone: false,
        startOffset: { numerator: 1, denominator: 1 },
        finishOffset: { numerator: 2, denominator: 1 },
        startSprintOrdinal: 11,
        completionSprintOrdinal: 11,
        startDate: '2026-09-21',
        completionDate: '2026-10-04',
        parallelGroupIndex: null,
      },
    ],
    events: [],
  },
};

const baseProps: DeliveryBoardProps = {
  projectId: PROJECT_ID,
  plan,
  result,
  resultPending: false,
  eligibleFeatures: [
    { id: A, title: 'Social login', effortPoints: 10, included: true },
    { id: B, title: 'Email and password', effortPoints: 10, included: true },
  ],
  backlogItems: [
    { id: '019ffe00-0000-7000-8000-000000000004', title: 'Saved cards', points: 5, inPlan: false },
  ],
  planningLevel: 'Feature',
  levelOptions: [
    { level: 'Feature', count: 2, enabled: true, blurb: 'Finest detail.' },
  ],
  onSaveConfiguration: vi.fn(),
  onToggleMembership: vi.fn().mockResolvedValue(true),
  onSetEffort: vi.fn(),
  onSetForecastSequence: vi.fn(),
  onChoosePlanningLevel: vi.fn(),
  onSwitchView: vi.fn(),
};

/** The full `<span class="pm-delivery__ac ...">...</span>` element, spans balanced. */
function badgeMarkup(markup: string, stateClass: string): string {
  const start = markup.indexOf(`<span class="pm-delivery__ac ${stateClass}"`);
  expect(start, `badge ${stateClass}`).toBeGreaterThan(-1);
  let depth = 0;
  let index = start;
  while (index < markup.length) {
    const open = markup.indexOf('<span', index);
    const close = markup.indexOf('</span>', index);
    if (close === -1) break;
    if (open !== -1 && open < close) {
      depth += 1;
      index = open + '<span'.length;
    } else {
      depth -= 1;
      index = close + '</span>'.length;
      if (depth === 0) return markup.slice(start, index);
    }
  }
  return markup.slice(start);
}

function html(props: DeliveryBoardProps): string {
  return renderToString(React.createElement(DeliveryBoard, props)).replace(/<!-- -->/g, '');
}

describe('DeliveryBoard', () => {
  it('renders the delivery outcome, milestone ships, ranks, backlog and trade-offs', () => {
    const markup = html(baseProps);
    expect(markup).toContain('Delivery board');
    expect(markup).toContain('Projected launch');
    expect(markup).toContain('Sprint 11');
    expect(markup).toContain('What ships');
    expect(markup).toContain('Ships');
    expect(markup).toContain('Social login');
    expect(markup).toContain('Email and password');
    expect(markup).toContain('01');
    expect(markup).toContain('02');
    expect(markup).toContain('Backlog');
    expect(markup).not.toContain('Trade-offs');
    expect(markup).toContain('Plan sprints by hand');
    expect(markup).toContain('List view');
  });

  it('holds a blocked item back from the sprints and says why', () => {
    const blockedPlan = createForecastPlan({
      ...plan,
      blockedFeatureIds: [A],
    });
    const markup = html({
      ...baseProps,
      plan: blockedPlan,
      result: { ...result, state: 'conditional' },
    });
    expect(markup).toContain('1 not in a sprint');
    expect(markup).toContain('Can&#x27;t schedule yet');
    expect(markup).toContain('Blocked. Clear the blocker before putting it in a sprint.');
  });

  it('shows hand-placed work, per-sprint capacity and dependencies', () => {
    const placedPlan = createForecastPlan({
      ...plan,
      sprintPlan: { placements: [{ itemId: B, sprint: 10 }], capacities: { '11': 4 } },
    });
    // Social login is in the plan but not dragged into a sprint: it waits in the Backlog.
    const markup = html({
      ...baseProps,
      plan: placedPlan,
      unlockEdges: [],
      onSetSprintPlan: vi.fn().mockResolvedValue(true),
    });
    expect(markup).toContain('Ready to schedule');
    expect(markup).toContain('1 not in a sprint');
    expect(markup).toContain('/ 4 pts');
    expect(markup).toContain('Full');
    expect(markup).not.toContain('Forecast');
    const dependent = html({
      ...baseProps,
      unlockEdges: [{ sourceNodeId: A, targetNodeId: B }],
    });
    expect(dependent).toContain('After Social login');
  });

  it('keeps the sprint board available while the forecast updates', () => {
    const markup = html({ ...baseProps, resultPending: true });
    expect(markup).toContain('Projected launch');
    expect(markup).toContain('Sprint 10');
  });

  it('shows the level step when no plan exists', () => {
    const markup = html({ ...baseProps, plan: null, result: null });
    expect(markup).toContain('What are you forecasting?');
    // The Hairline "lanes" figure sits above the step, decorative.
    expect(markup).toMatch(/<div class="pm-empty-lanes" aria-hidden="true" data-testid="empty-lanes-figure">/);
    expect(markup.indexOf('empty-lanes-figure')).toBeLessThan(markup.indexOf('What are you forecasting?'));
  });

  it('asks for configuration when the plan has no baseline', () => {
    const incomplete = createForecastPlan({ projectId: PROJECT_ID });
    const markup = html({ ...baseProps, plan: incomplete, result: null });
    expect(markup).toContain('Finish the plan configuration');
    expect(markup.indexOf('empty-lanes-figure')).toBeGreaterThan(-1);
    expect(markup.indexOf('empty-lanes-figure')).toBeLessThan(markup.indexOf('Finish the plan configuration'));
  });

  it('shows read-only acceptance criteria readiness on sprint cards and every Backlog section', () => {
    const backlogId = '019ffe00-0000-7000-8000-000000000004';
    const heldId = '019ffe00-0000-7000-8000-000000000005';
    const deliveredId = '019ffe00-0000-7000-8000-000000000006';
    const placedPlan = createForecastPlan({
      ...plan,
      selectedFeatureIds: [A, B, deliveredId, heldId],
      sprintPlan: { placements: [{ itemId: B, sprint: 10 }], capacities: {} },
    });
    const markup = html({
      ...baseProps,
      plan: placedPlan,
      eligibleFeatures: [
        // Delivered work with a complete count.
        { id: deliveredId, title: 'Receipts', effortPoints: 2, included: true, deliveryStatus: 'delivered', acceptanceCriteria: { completed: 2, total: 2 } },
        // Ready to schedule (in the plan, not yet in a sprint) with a partial count.
        { id: A, title: 'Social login', effortPoints: 10, included: true, acceptanceCriteria: { completed: 2, total: 4 } },
        // Placed in Sprint 10 with a complete count.
        { id: B, title: 'Email and password', effortPoints: 10, included: true, acceptanceCriteria: { completed: 3, total: 3 } },
        // Held back for its own reason (no estimate) and carrying no criteria.
        { id: heldId, title: 'Wallet', effortPoints: null, included: true },
      ],
      backlogItems: [
        { id: backlogId, title: 'Saved cards', points: 5, inPlan: false, acceptanceCriteria: { completed: 1, total: 2 } },
      ],
      onSetSprintPlan: vi.fn().mockResolvedValue(true),
    });
    // Placed card, unscheduled, held and unplanned rows all carry counts.
    expect(markup).toContain('3/3 AC');
    expect(markup).toContain('2/4 AC');
    expect(markup).toContain('1/2 AC');
    expect(markup).toContain('2/2 AC');
    expect(markup).toContain('No AC');
    expect(markup).toContain('2 of 4 acceptance criteria complete');
    expect(markup).toContain('No acceptance criteria defined');
    expect(markup).toContain('Ready to schedule');
    expect(markup).toContain('Can&#x27;t schedule yet');
    expect(markup).toContain('Not in the plan');
    expect(markup).toContain('Delivered');
    // Cards link to their readiness description.
    expect(markup).toMatch(
      /<span id="[^"]*-ac-sprint-019ffe00-0000-7000-8000-000000000003" class="pm-delivery__sr-only">3 of 3 acceptance criteria complete<\/span>/,
    );
    expect(markup).toMatch(/aria-describedby="[^"]*-ac-ready-019ffe00-0000-7000-8000-000000000002"/);
    expect(markup).toMatch(/aria-describedby="[^"]*-ac-held-019ffe00-0000-7000-8000-000000000005"/);
    expect(markup).toMatch(/aria-describedby="[^"]*-ac-unplanned-019ffe00-0000-7000-8000-000000000004"/);
    expect(markup).toMatch(/aria-describedby="[^"]*-ac-delivered-019ffe00-0000-7000-8000-000000000006"/);
    // Read-only: the badge itself exposes no controls.
    const badge = badgeMarkup(markup, 'is-partial');
    expect(badge).toContain('2/4 AC');
    expect(badge).not.toMatch(/<(input|button|select|textarea)/);
    // Scheduling maths is untouched by the badge.
    expect(markup).toContain('Projected launch');
    expect(markup).toContain('Sprint 11');
  });

  it('never blocks, gates or moves items just because they have no acceptance criteria', () => {
    const eligible = '019ffe00-0000-7000-8000-000000000007';
    const unestimated = '019ffe00-0000-7000-8000-000000000008';
    const overlapping = '019ffe00-0000-7000-8000-000000000009';
    const delivered = '019ffe00-0000-7000-8000-00000000000a';
    const placedPlan = createForecastPlan({
      ...plan,
      selectedFeatureIds: [A, B, unestimated, delivered],
      sprintPlan: { placements: [{ itemId: B, sprint: 10 }], capacities: {} },
    });
    const markup = html({
      ...baseProps,
      plan: placedPlan,
      eligibleFeatures: [
        { id: A, title: 'Social login', effortPoints: 10, included: true },
        { id: B, title: 'Email and password', effortPoints: 10, included: true },
        { id: unestimated, title: 'Wallet', effortPoints: null, included: true },
        { id: delivered, title: 'Receipts', effortPoints: 2, included: true, deliveryStatus: 'delivered' },
      ],
      backlogItems: [
        { id: eligible, title: 'Saved cards', points: 5, inPlan: false },
        { id: overlapping, title: 'Checkout rewrite', points: 8, inPlan: false, overlap: true },
      ],
      onSetSprintPlan: vi.fn().mockResolvedValue(true),
    });
    const card = (title: string): string => {
      const titleAt = markup.indexOf(`>${title}<`);
      expect(titleAt, `backlog card for ${title}`).toBeGreaterThan(-1);
      const start = markup.lastIndexOf('<div class="pm-delivery__backlog-card', titleAt);
      expect(start, `card start for ${title}`).toBeGreaterThan(-1);
      const candidates = [
        markup.indexOf('<div class="pm-delivery__backlog-card', titleAt),
        markup.indexOf('<div class="pm-delivery__backlog-section', titleAt),
        markup.indexOf('<button type="button" class="pm-delivery__backlog-section', titleAt),
        markup.indexOf('</div></section>', titleAt),
      ].filter((index) => index > start);
      const end = candidates.length > 0 ? Math.min(...candidates) : markup.length;
      return markup.slice(start, end);
    };
    // An eligible item with no criteria stays addable and draggable.
    const addable = card('Saved cards');
    expect(addable).toContain('draggable="true"');
    expect(addable).not.toMatch(/<button[^>]*pm-delivery__backlog-add[^>]*disabled/);
    // Independently restricted items keep their existing restrictions.
    const blocked = card('Checkout rewrite');
    expect(blocked).not.toContain('draggable="true"');
    expect(blocked).toMatch(/<button[^>]*pm-delivery__backlog-add[^>]*disabled/);
    // Unestimated work is still held back for its own reason, not for its badge.
    expect(markup).toContain('Can&#x27;t schedule yet');
    expect(markup).toContain('Needs an estimate before it can go in a sprint.');
    // Delivered work stays out of the drag and add affordances.
    const deliveredCard = card('Receipts');
    expect(deliveredCard).toContain('is-delivered');
    expect(deliveredCard).not.toContain('draggable="true"');
    expect(deliveredCard).not.toContain('pm-delivery__backlog-add');
  });

  it('shows the empty result without fabricating a date', () => {
    const emptyPlan = createForecastPlan({
      projectId: PROJECT_ID,
      configuration: plan.configuration,
    });
    const markup = html({
      ...baseProps,
      plan: emptyPlan,
      eligibleFeatures: [],
      backlogItems: baseProps.backlogItems,
      result: { ...result, state: 'empty', arithmetic: null, allocation: null },
    });
    expect(markup).toContain('Nothing scheduled');
    expect(markup).toContain('Drag Backlog work into a sprint to start the plan.');
    // The sprint columns already show the empty sprints; no figure repeats them.
    expect(markup).not.toContain('empty-lanes-figure');
  });
});
