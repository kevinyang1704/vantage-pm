import { describe, expect, it } from 'vitest';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { AffectedWorkPanel, describeAffectedWorkSprint } from './affected-work-panel';
import type { AffectedWorkSprint } from '../../../application/forecast/affected-work-sprints';
import type { AffectedReason } from '../../../contracts/analysis-protocol';

// Saved end Dec 13; Sprint 5 ends Dec 15.
const inSprint: AffectedWorkSprint = {
  itemId: 'a',
  itemTitle: 'Alpha',
  viaAncestor: false,
  span: { startSprint: 4, finishSprint: 5 },
  heldReason: null,
  sprintEndDate: '2026-12-15',
  nodeEndDate: '2026-12-13',
};

// A flag as the date-change handler records it: the delta and the two start dates.
const reason = (id: string, causal: string, deltaDays: number, summary?: string): AffectedReason => ({
  id,
  projectId: 'p',
  affectedNodeId: 'a',
  causalNodeId: causal,
  causalNodeTitle: causal,
  deltaDays,
  causalDateSummary:
    summary ?? `Shifted by +${deltaDays} days (2026-11-02 → 2026-11-${String(2 + deltaDays).padStart(2, '0')})`,
  createdAt: '2026-12-01T00:00:00Z',
  acknowledgedAt: null,
});

describe('describeAffectedWorkSprint', () => {
  it('names the sprints and warns only when this shift runs past them', () => {
    expect(describeAffectedWorkSprint(inSprint, 7)).toEqual({
      text: 'In Sprints 4–5.',
      warning: 'Would end Dec 20, after Sprint 5 ends Dec 15.',
    });
    expect(describeAffectedWorkSprint(inSprint, 2)).toEqual({ text: 'In Sprints 4–5.', warning: null });
    expect(describeAffectedWorkSprint({ ...inSprint, viaAncestor: true }, 0)).toEqual({
      text: 'In Sprints 4–5 (via Alpha).',
      warning: null,
    });
    expect(describeAffectedWorkSprint({ ...inSprint, span: null, heldReason: 'Blocked.' }, 7).text).toBe(
      'In the sprint plan, not in a sprint yet. Blocked.',
    );
  });
});

describe('AffectedWorkPanel', () => {
  it('shows the affected sprints in the header, and judges each flag by its own shift', () => {
    const html = renderToString(
      React.createElement(AffectedWorkPanel, {
        isOpen: true,
        reasons: [reason('r1', 'Small', 2), reason('r2', 'Big', 8)],
        onClose: () => undefined,
        onFocusNode: () => undefined,
        onAcknowledgeReason: () => undefined,
        sprintOf: (id: string) => (id === 'a' ? inSprint : null),
      }),
    );
    expect(html).toContain('Sprints 4–5</span>');
    // Only the +8 flag warns; the +2 one fits inside Sprint 5.
    expect(html.match(/Would end/g)).toHaveLength(1);
    expect(html).toContain('Would end Dec 21, after Sprint 5 ends Dec 15.');
    expect(html).not.toContain('Would end Dec 15');
  });

  it('trusts only the shift a flag measured: an old placeholder +5 claims no projected end', () => {
    const html = renderToString(
      React.createElement(AffectedWorkPanel, {
        isOpen: true,
        reasons: [
          // Saved before the real shift was recorded: +5 whatever the move, and
          // here its dates say the move was really +1 day.
          reason('old', 'Old', 5, 'Shifted by +5 days (2026-11-02 → 2026-11-03)'),
          // Saved with no dates at all: nothing to measure from.
          reason('bare', 'Bare', 5, 'Schedule updated (+5 days)'),
          // Measured +5: Dec 13 + 5 = Dec 18, past Sprint 5's Dec 15.
          reason('real', 'Real', 5),
        ],
        onClose: () => undefined,
        onFocusNode: () => undefined,
        onAcknowledgeReason: () => undefined,
        sprintOf: (id: string) => (id === 'a' ? inSprint : null),
      }),
    );
    // Every row names the sprints; only the measured +5 warns.
    expect(html.match(/In Sprints 4–5\./g)).toHaveLength(3);
    expect(html.match(/Would end/g)).toHaveLength(1);
    expect(html).toContain('Would end Dec 18, after Sprint 5 ends Dec 15.');
    expect(describeAffectedWorkSprint(inSprint, null)).toEqual({ text: 'In Sprints 4–5.', warning: null });
  });
});
