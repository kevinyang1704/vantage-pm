import { describe, expect, it } from 'vitest';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { describeAffectedSprint, ScheduleShiftStrip } from './schedule-shift-strip';
import type { SprintScheduleShift } from '../../../application/forecast/sprint-schedule-shift';

const titles: Record<string, string> = { a: 'Alpha', b: 'Beta' };
const titleOf = (id: string): string => titles[id] ?? id;

const shift: SprintScheduleShift = {
  sprints: [
    {
      sprint: 3,
      entered: [],
      left: ['b'],
      pointsBefore: 6,
      pointsAfter: 0,
      capacityBefore: 10,
      capacityAfter: 2,
      windowBefore: { startDate: '2026-11-30', endDate: '2026-12-13' },
      windowAfter: { startDate: '2026-11-30', endDate: '2026-12-13' },
      datesMoved: false,
    },
    {
      sprint: 4,
      entered: ['b'],
      left: [],
      pointsBefore: 0,
      pointsAfter: 6,
      capacityBefore: 10,
      capacityAfter: 10,
      windowBefore: { startDate: '2026-12-14', endDate: '2026-12-27' },
      windowAfter: { startDate: '2026-12-21', endDate: '2027-01-03' },
      datesMoved: true,
    },
  ],
  moved: [{ id: 'b', title: 'Beta', before: { startSprint: 3, finishSprint: 3 }, after: { startSprint: 4, finishSprint: 4 }, heldReason: null }],
  launchBefore: { sprint: 3, date: '2026-12-13' },
  launchAfter: { sprint: 4, date: '2027-01-03' },
  launchMoved: true,
  titles: new Map([['b', 'Beta']]),
};

describe('describeAffectedSprint', () => {
  it('says what came in, went out, and what changed', () => {
    expect(describeAffectedSprint(shift.sprints[0], titleOf)).toEqual([
      'Out: Beta',
      'Load: 6 pts → 0 pts',
      'Capacity: 10 pts → 2 pts',
    ]);
    expect(describeAffectedSprint(shift.sprints[1], titleOf)).toEqual([
      'In: Beta',
      'Load: 0 pts → 6 pts',
      'Dates: Dec 14 - Dec 27 → Dec 21 - Jan 3',
    ]);
  });
});

describe('ScheduleShiftStrip', () => {
  it('lists the affected sprints, the launch move and the moved items', () => {
    const html = renderToString(
      React.createElement(ScheduleShiftStrip, {
        shift,
        titleOf,
        onJumpToSprint: () => undefined,
        canJumpTo: (sprint: number) => sprint !== 3,
        onDismiss: () => undefined,
      }),
    );
    expect(html).toContain('Schedule moved');
    expect(html).toContain('Sprints 3–4 affected · Launch Sprint 3 → Sprint 4');
    expect(html).toContain('(ends Jan 3)');
    // Sprint 3 is off the board, so it is a label; Sprint 4 is a jump button.
    expect(html).toContain('pm-delivery__shift-jump is-static');
    expect(html).toContain('aria-label="Show Sprint 4 on the board"');
    expect(html).not.toContain('aria-label="Show Sprint 3 on the board"');
    expect(html).toContain('1 item moved');
    expect(html).toContain('<b>Beta</b>: Sprint 3 → Sprint 4');
  });
});
