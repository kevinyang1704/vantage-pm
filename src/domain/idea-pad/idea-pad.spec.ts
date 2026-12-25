import { describe, expect, it } from 'vitest';
import type { Node } from '../tree/node.entity';
import {
  CARD_WIDTH,
  EMPTY_IDEA_PAD,
  IdeaPadUnreadableError,
  MAX_CARDS,
  addCardAt,
  addCards,
  allBoxes,
  boxOf,
  canConnect,
  cardsIn,
  cardsTouching,
  connectionPoint,
  draftDescription,
  draftProblem,
  dropCards,
  featureDraft,
  featureHomes,
  flipLink,
  groupBox,
  groupCards,
  itemAt,
  keepFeatureLinks,
  linkFeature,
  moveItems,
  overlaps,
  parseIdeaPad,
  putLink,
  removeItems,
  routeLink,
  serializeIdeaPad,
  setCardKind,
  setCardText,
  setGroupTitle,
  snapSide,
  splitIdeas,
  tidyGroup,
  ungroup,
  type Box,
  type IdeaPadDocument,
} from './index';

const heights = new Map<string, number>();
const AREA: Box = { x: 0, y: 0, w: 640, h: 400 };

function padWith(...texts: string[]): IdeaPadDocument {
  return addCards(EMPTY_IDEA_PAD, texts.map((text, i) => ({ id: `c${i + 1}`, text })), AREA, heights);
}

function expectNoOverlap(pad: IdeaPadDocument): void {
  const boxes = pad.cards.map((c) => boxOf(pad, c.id, heights) as Box);
  boxes.forEach((a, i) => boxes.slice(i + 1).forEach((b) => expect(overlaps(a, b)).toBe(false)));
}

describe('adding ideas', () => {
  it('splits a pasted list into one idea per line without its bullets', () => {
    expect(splitIdeas('- First\r\n\n  * Second\n1. Third\n12) Fourth\n• Fifth\n- [ ] Sixth\n[x] Seventh\n  ')).toEqual([
      'First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth', 'Seventh',
    ]);
  });

  it('keeps numbers and dashes that are part of the idea', () => {
    expect(splitIdeas('3D view\n2026 plan\n-5% churn')).toEqual(['3D view', '2026 plan', '-5% churn']);
  });

  it('places many cards without overlapping cards or groups already there', () => {
    const first = groupCards(padWith('One', 'Two'), 'g1', 'Group', ['c1', 'c2'], heights);
    const pad = addCards(first, Array.from({ length: 30 }, (_, i) => ({ id: `n${i}`, text: `Idea ${i} `.repeat(1 + (i % 5)) })), AREA, heights);
    expect(pad.cards).toHaveLength(32);
    expectNoOverlap(pad);
    const group = boxOf(pad, 'g1', heights) as Box;
    pad.cards.slice(2).forEach((c) => expect(overlaps(boxOf(pad, c.id, heights) as Box, group)).toBe(false));
  });

  it('starts a line that asks something as a question', () => {
    expect(padWith('Who pays?', 'Pay later').cards.map((c) => c.kind)).toEqual(['question', 'idea']);
  });

  it('stops at the card limit', () => {
    const full = addCards(EMPTY_IDEA_PAD, Array.from({ length: MAX_CARDS + 5 }, (_, i) => ({ id: `c${i}`, text: 'x' })), AREA, heights);
    expect(full.cards).toHaveLength(MAX_CARDS);
    expect(addCardAt(full, 'more', 'x', { x: 0, y: 0 }, heights)).toBe(full);
  });
});

describe('editing cards', () => {
  it('changes text and kind, and treats emptied text as deleting the card', () => {
    const pad = padWith('Idea', 'Other');
    expect(setCardText(pad, 'c1', ' Is it? ').cards[0]).toMatchObject({ text: 'Is it?', kind: 'question' });
    expect(setCardText(setCardKind(pad, 'c1', 'must'), 'c1', 'Is it?').cards[0].kind).toBe('must');
    expect(setCardText(pad, 'c1', '  ').cards.map((c) => c.id)).toEqual(['c2']);
  });

  it('returns the same document when nothing changed', () => {
    const pad = padWith('Idea');
    expect(setCardText(pad, 'c1', 'Idea')).toBe(pad);
    expect(setCardKind(pad, 'c1', 'idea')).toBe(pad);
    expect(moveItems(pad, ['c1'], 0, 0)).toBe(pad);
    expect(removeItems(pad, ['missing'])).toBe(pad);
    expect(tidyGroup(pad, 'missing', heights)).toBe(pad);
    expect(ungroup(pad, 'missing')).toBe(pad);
  });
});

describe('groups', () => {
  const grouped = groupCards(padWith('One', 'Two', 'Three'), 'g1', 'Group', ['c1', 'c2'], heights);

  it('wraps the chosen cards and carries them when it moves', () => {
    expect(cardsIn(grouped, 'g1').map((c) => c.id)).toEqual(['c1', 'c2']);
    const moved = moveItems(grouped, ['g1'], 100, 50);
    expect(moved.cards[0]).toMatchObject({ x: grouped.cards[0].x + 100, y: grouped.cards[0].y + 50 });
    expect(moved.cards[2]).toBe(grouped.cards[2]);
  });

  it('never swallows a card that was not chosen', () => {
    const pad = groupCards(padWith('One', 'Two', 'Three', 'Four'), 'g1', 'G', ['c1', 'c3'], heights);
    const box = boxOf(pad, 'g1', heights) as Box;
    ['c2', 'c4'].forEach((id) => expect(overlaps(box, boxOf(pad, id, heights) as Box)).toBe(false));
    cardsIn(pad, 'g1').forEach((c) => expect(overlaps(box, boxOf(pad, c.id, heights) as Box)).toBe(true));
    expect(cardsIn(pad, 'g1')).toHaveLength(2);
  });

  it('takes a dropped card in and grows to hold it, and lets go of one dragged out', () => {
    const group = grouped.groups[0];
    const card = grouped.cards[2];
    const over = moveItems(grouped, ['c3'], group.x + group.w - CARD_WIDTH / 2 - 10 - card.x, group.y + 60 - card.y);
    const joined = dropCards(over, ['c3'], heights);
    expect(joined.cards[2].groupId).toBe('g1');
    const box = boxOf(joined, 'c3', heights) as Box;
    expect(box.x + box.w).toBeLessThan(joined.groups[0].x + joined.groups[0].w);
    const left = dropCards(moveItems(joined, ['c3'], 2000, 0), ['c3'], heights);
    expect(left.cards[2].groupId).toBeNull();
  });

  it('draws a box around loose cards only', () => {
    const boxed = groupBox(grouped, 'g2', 'Second', { x: -100, y: -100, w: 2000, h: 2000 }, heights);
    expect(cardsIn(boxed, 'g2').map((c) => c.id)).toEqual(['c3']);
    expect(cardsIn(boxed, 'g1')).toHaveLength(2);
  });

  it('tidies into rows that do not overlap and stay inside the box', () => {
    const pad = groupCards(padWith(...Array.from({ length: 8 }, (_, i) => `Card ${i} `.repeat(i + 1))), 'g1', 'G', Array.from({ length: 8 }, (_, i) => `c${i + 1}`), heights);
    const piled = { ...pad, cards: pad.cards.map((c) => ({ ...c, x: pad.groups[0].x, y: pad.groups[0].y })) };
    const tidy = tidyGroup(piled, 'g1', heights);
    expectNoOverlap(tidy);
    const g = tidy.groups[0];
    allBoxes(tidy, heights).forEach((b) => {
      expect(b.x + b.w).toBeLessThanOrEqual(g.x + g.w);
      expect(b.y + b.h).toBeLessThanOrEqual(g.y + g.h);
    });
  });

  it('keeps cards when ungrouped and deletes them with the group', () => {
    expect(ungroup(grouped, 'g1')).toMatchObject({ groups: [], cards: [{ groupId: null }, { groupId: null }, {}] });
    expect(removeItems(grouped, ['g1']).cards.map((c) => c.id)).toEqual(['c3']);
  });

  it('ignores a blank name', () => {
    expect(setGroupTitle(grouped, 'g1', ' ')).toBe(grouped);
    expect(setGroupTitle(grouped, 'g1', ' Pay later ').groups[0].title).toBe('Pay later');
  });
});

describe('connections', () => {
  const end = (id: string): { id: string; side: null } => ({ id, side: null });
  const pad = groupCards(padWith('One', 'Two', 'Three'), 'g1', 'Group', ['c1', 'c2'], heights);

  it('refuses a card to itself or its own group', () => {
    expect(canConnect(pad, 'c1', 'c1')).toBe(false);
    expect(canConnect(pad, 'c1', 'g1')).toBe(false);
    expect(canConnect(pad, 'g1', 'c1')).toBe(false);
    expect(canConnect(pad, 'c3', 'g1')).toBe(true);
    expect(putLink(pad, 'l1', end('c1'), end('c1'))).toBe(pad);
  });

  it('keeps one connection per direction, and moves and flips it in place', () => {
    const two = putLink(putLink(pad, 'l1', end('c1'), end('c2')), 'l2', end('c1'), { id: 'c2', side: 'top' });
    expect(two.links).toEqual([{ id: 'l2', from: end('c1'), to: { id: 'c2', side: 'top' } }]);
    expect(putLink(two, 'l2', end('c1'), end('c3')).links).toEqual([{ id: 'l2', from: end('c1'), to: end('c3') }]);
    expect(flipLink(two, 'l2').links[0]).toMatchObject({ from: { id: 'c2', side: 'top' }, to: { id: 'c1' } });
  });

  it('goes with either end, and when a card joins the group it was connected to', () => {
    const linked = putLink(pad, 'l1', end('c3'), end('g1'));
    expect(removeItems(linked, ['c3']).links).toEqual([]);
    const c3 = linked.cards[2];
    const inside = moveItems(linked, ['c3'], linked.groups[0].x + 60 - c3.x, linked.groups[0].y + 60 - c3.y);
    expect(dropCards(inside, ['c3'], heights).links).toEqual([]);
  });

  it('attaches to a chosen side, or the closest one', () => {
    const linked = putLink(pad, 'l1', { id: 'c1', side: 'bottom' }, end('c2'));
    const from = boxOf(linked, 'c1', heights) as Box;
    const to = boxOf(linked, 'c2', heights) as Box;
    const drawn = routeLink(linked, linked.links[0].from, linked.links[0].to, heights);
    expect(drawn?.start).toEqual(connectionPoint(from, 'bottom'));
    expect(drawn?.end).toEqual(connectionPoint(to, 'left'));
  });

  it('snaps to a point only when the pointer is near it', () => {
    const box: Box = { x: 0, y: 0, w: 200, h: 100 };
    expect(snapSide(box, { x: 195, y: 60 }, 30)).toBe('right');
    expect(snapSide(box, { x: 100, y: 50 }, 30)).toBeNull();
  });
});

describe('finding things', () => {
  it('prefers a card over the group holding it', () => {
    const pad = groupCards(padWith('One'), 'g1', 'G', ['c1'], heights);
    expect(itemAt(pad, { x: 10, y: 10 }, heights)).toBe('c1');
    expect(itemAt(pad, { x: -10, y: -10 }, heights)).toBe('g1');
    expect(itemAt(pad, { x: -500, y: 0 }, heights)).toBeNull();
    expect(cardsTouching(pad, { x: 190, y: 0, w: 50, h: 10 }, heights)).toEqual(['c1']);
  });
});

describe('the stored document', () => {
  const pad = putLink(groupCards(padWith('One', 'Two', 'Three'), 'g1', 'G', ['c1'], heights), 'l1', { id: 'c2', side: 'left' }, { id: 'c3', side: null });

  it('round-trips, and starts empty', () => {
    expect(parseIdeaPad(serializeIdeaPad(pad))).toEqual(pad);
    expect(parseIdeaPad(null)).toBe(EMPTY_IDEA_PAD);
  });

  it.each([
    ['not json', '{'],
    ['a newer version', JSON.stringify({ ...pad, version: 2 })],
    ['missing lists', '{"version":1}'],
    ['a card without a position', JSON.stringify({ ...pad, cards: [{ ...pad.cards[0], x: null }] })],
    ['an unknown kind', JSON.stringify({ ...pad, cards: [{ ...pad.cards[0], kind: 'risk' }] })],
    ['a repeated id', JSON.stringify({ ...pad, cards: [pad.cards[0], pad.cards[0]] })],
  ])('refuses %s instead of repairing it', (_name, json) => {
    expect(() => parseIdeaPad(json)).toThrow(IdeaPadUnreadableError);
  });

  it('drops references to things that are gone', () => {
    const read = parseIdeaPad(JSON.stringify({ ...pad, groups: [], cards: pad.cards.slice(0, 2) }));
    expect(read.cards[0].groupId).toBeNull();
    expect(read.links).toEqual([]);
  });
});

describe('turning ideas into a feature', () => {
  const base = padWith('Share a link', 'Order ships when paid', 'What if one never pays?', 'Show who paid');
  const pad = groupCards(setCardKind(base, 'c2', 'must'), 'g1', 'Split the bill', ['c1', 'c2', 'c3', 'c4'], heights);

  it('sorts a group into description, criteria and questions, and a card into a name', () => {
    expect(featureDraft(pad, 'g1')).toEqual({
      title: 'Split the bill',
      ideas: ['Share a link', 'Show who paid'],
      criteria: ['Order ships when paid'],
      questions: ['What if one never pays?'],
    });
    expect(featureDraft(pad, 'c1')).toEqual({ title: 'Share a link', ideas: [], criteria: [], questions: [] });
    expect(featureDraft(pad, 'nope')).toBeNull();
  });

  it('writes one idea as a sentence and several as a list', () => {
    expect(draftDescription([])).toBeNull();
    expect(draftDescription(['Only'])).toBe('Only');
    expect(draftDescription(['A', 'B\nmore'])).toBe('- A\n- B\n  more');
  });

  it('explains what must change instead of cutting text short', () => {
    const draft = featureDraft(pad, 'g1')!;
    expect(draftProblem(draft)).toBeNull();
    expect(draftProblem({ ...draft, title: ' ' })).toContain('name');
    expect(draftProblem({ ...draft, title: 'x'.repeat(501) })).toContain('500');
    expect(draftProblem({ ...draft, criteria: ['x'.repeat(501)] })).toContain('must do');
    expect(draftProblem({ ...draft, ideas: Array(11).fill('x'.repeat(2000)) })).toContain('Split');
  });

  it('keeps the feature link when stepping back through undo', () => {
    const planned = linkFeature(pad, 'g1', 'node-1');
    expect(keepFeatureLinks(pad, planned).groups[0].featureNodeId).toBe('node-1');
    expect(keepFeatureLinks(planned, linkFeature(planned, 'g1', null)).groups[0].featureNodeId).toBeNull();
  });

  it('offers components first, then the rest of the plan, and always the top level', () => {
    const node = (id: string, title: string, nodeType: Node['nodeType'], parentId: string | null = null): Node =>
      ({ id, title, nodeType, parentId }) as unknown as Node;
    const homes = featureHomes([
      node('t', 'Payments', 'Theme'),
      node('c', 'Checkout', 'Component', 't'),
      node('f', 'Feature', 'Feature', 'c'),
      node('a', 'Criterion', 'AcceptanceCriterion', 'f'),
      node('u', 'Loose', null),
      node('blank', '', null),
    ]);
    expect(homes.map((h) => [h.nodeId, h.label])).toEqual([
      ['c', 'Payments / Checkout'], ['t', 'Payments'], ['u', 'Loose'], [null, 'Top level of the plan'],
    ]);
    expect(featureHomes([])).toEqual([{ nodeId: null, label: 'Top level of the plan' }]);
  });
});
