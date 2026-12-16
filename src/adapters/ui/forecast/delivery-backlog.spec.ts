import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { DeliveryBacklog, type DeliveryBacklogProps } from './delivery-backlog';
import type { BacklogItem } from './backlog-pane';

const A = '019ffe00-0000-7000-8000-0000000000a1';
const B = '019ffe00-0000-7000-8000-0000000000b1';
const C = '019ffe00-0000-7000-8000-0000000000c1';
const D = '019ffe00-0000-7000-8000-0000000000d1';
const E = '019ffe00-0000-7000-8000-0000000000e1';
const F = '019ffe00-0000-7000-8000-0000000000f1';

const items: BacklogItem[] = [
  { id: A, title: 'Saved cards', points: 5, inPlan: false, acceptanceCriteria: { completed: 2, total: 4 } },
  { id: B, title: 'Apple Pay', points: 3, inPlan: false, acceptanceCriteria: { completed: 2, total: 2 } },
  { id: C, title: 'Gift cards', points: 2, inPlan: false },
  // Independently restricted items carrying no acceptance criteria at all.
  { id: D, title: 'Checkout rewrite', points: 8, inPlan: false, overlap: true },
  { id: E, title: 'Wallet sync', points: 4, inPlan: false, blockedBy: 'parent' },
  { id: F, title: 'Receipts', points: 1, inPlan: true },
];

const baseProps: DeliveryBacklogProps = {
  levelLabel: 'Feature',
  items,
  onAdd: vi.fn().mockResolvedValue(true),
  onSetPoints: vi.fn(),
  onDragItemStart: vi.fn(),
  onDragItemEnd: vi.fn(),
  onAnnounce: vi.fn(),
};

function html(props: DeliveryBacklogProps): string {
  return renderToString(React.createElement(DeliveryBacklog, props)).replace(/<!-- -->/g, '');
}

/** The card markup for one item, isolated from the rest of the list. */
function cardFor(markup: string, title: string): string {
  const cards = markup.split('<div class="pm-delivery__backlog-card');
  const card = cards.find((chunk) => chunk.includes(`>${title}<`));
  expect(card, `card for ${title}`).toBeDefined();
  return `<div class="pm-delivery__backlog-card${card}`;
}

function descriptionFor(markup: string, id: string): string | null {
  const match = markup.match(new RegExp(`<span id="([^"]*-ac-${id}[^"]*)" class="pm-delivery__sr-only">([^<]*)</span>`));
  return match ? match[2] : null;
}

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

describe('DeliveryBacklog acceptance criteria readiness', () => {
  it('renders partial, complete and missing criteria counts on Backlog rows', () => {
    const markup = html(baseProps);
    expect(markup).toContain('2/4 AC');
    expect(markup).toContain('2/2 AC');
    expect(markup).toContain('No AC');
    expect(markup).toContain('2 of 4 acceptance criteria complete');
    expect(markup).toContain('2 of 2 acceptance criteria complete');
    expect(markup).toContain('No acceptance criteria defined');
  });

  it('links each row to its readiness description and keeps the badge read-only', () => {
    const markup = html(baseProps);
    const partial = cardFor(markup, 'Saved cards');
    const describedBy = partial.match(/aria-describedby="([^"]+)"/)?.[1];
    expect(describedBy).toBeTruthy();
    expect(descriptionFor(markup, A)).toBe('2 of 4 acceptance criteria complete');
    expect(describedBy).toContain(`-ac-${A}`);

    const empty = cardFor(markup, 'Gift cards');
    expect(empty).toContain('aria-describedby=');
    expect(descriptionFor(markup, C)).toBe('No acceptance criteria defined');

    // The badge exposes no controls: it is a read-only count.
    const badge = badgeMarkup(markup, 'is-partial');
    expect(badge).toContain('2/4 AC');
    expect(badge).not.toMatch(/<(input|button|select|textarea)/);
  });

  it('keeps an eligible item with no criteria addable and draggable', () => {
    const markup = html(baseProps);
    const card = cardFor(markup, 'Gift cards');
    expect(card).toContain('draggable="true"');
    expect(card).toContain('class="pm-delivery__backlog-add"');
    expect(card).not.toMatch(/<button[^>]*pm-delivery__backlog-add[^>]*disabled/);
  });

  it('keeps the existing restrictions on items that carry no criteria', () => {
    const markup = html(baseProps);
    const overlapping = cardFor(markup, 'Checkout rewrite');
    expect(overlapping).not.toContain('draggable="true"');
    expect(overlapping).toMatch(/<button[^>]*pm-delivery__backlog-add[^>]*disabled/);

    const blocked = cardFor(markup, 'Wallet sync');
    expect(blocked).not.toContain('draggable="true"');
    expect(blocked).toMatch(/<button[^>]*pm-delivery__backlog-add[^>]*disabled/);

    const inPlan = cardFor(markup, 'Receipts');
    expect(inPlan).not.toContain('draggable="true"');
    expect(inPlan).toMatch(/<button[^>]*pm-delivery__backlog-add[^>]*disabled/);
  });
});
