/**
 * Idea Pad edits. Every function takes a document and returns the next one;
 * an edit that changes nothing returns the same document, so callers can skip
 * the undo step and the save.
 */

import {
  MAX_CARDS,
  MAX_CARD_TEXT,
  MAX_GROUP_TITLE,
  type IdeaCard,
  type IdeaGroup,
  type IdeaKind,
  type IdeaLink,
  type IdeaPadDocument,
  type LinkEnd,
} from './idea-pad.document';
import {
  CARD_GAP,
  CARD_WIDTH,
  GROUP_HEAD,
  GROUP_PAD,
  MIN_GROUP_H,
  MIN_GROUP_W,
  allBoxes,
  boundsOf,
  cardBox,
  center,
  contains,
  estimateCardHeight,
  freeSpot,
  overlaps,
  type Box,
  type CardHeights,
  type Point,
} from './idea-pad.geometry';

const BULLET = /^\s*(?:[-*•–]\s+|\d{1,3}[.)]\s+)?(?:\[[ xX]?\]\s+)?/;

/** One idea per line; list bullets, numbers and checkboxes are dropped. */
export function splitIdeas(pasted: string): readonly string[] {
  return pasted
    .split(/\r?\n/)
    .map((line) => line.replace(BULLET, '').trim().slice(0, MAX_CARD_TEXT))
    .filter((line) => line !== '');
}

/** A new line that asks something starts as a question. */
export function kindForText(text: string): IdeaKind {
  return text.trimEnd().endsWith('?') ? 'question' : 'idea';
}

function edit(pad: IdeaPadDocument, change: Partial<Omit<IdeaPadDocument, 'version'>>): IdeaPadDocument {
  return Object.freeze({ ...pad, ...change });
}

function mapCard(pad: IdeaPadDocument, id: string, change: (card: IdeaCard) => IdeaCard): IdeaPadDocument {
  const card = pad.cards.find((c) => c.id === id);
  if (!card) return pad;
  const next = change(card);
  return next === card ? pad : edit(pad, { cards: pad.cards.map((c) => (c === card ? Object.freeze(next) : c)) });
}

function mapGroup(pad: IdeaPadDocument, id: string, change: (group: IdeaGroup) => IdeaGroup): IdeaPadDocument {
  const group = pad.groups.find((g) => g.id === id);
  if (!group) return pad;
  const next = change(group);
  return next === group ? pad : edit(pad, { groups: pad.groups.map((g) => (g === group ? Object.freeze(next) : g)) });
}

function newCard(id: string, text: string, at: Point): IdeaCard {
  return Object.freeze({ id, kind: kindForText(text), text, x: at.x, y: at.y, groupId: null, featureNodeId: null });
}

/** Adds one card exactly where asked, joining the group under it. */
export function addCardAt(pad: IdeaPadDocument, id: string, text: string, at: Point, heights: CardHeights): IdeaPadDocument {
  if (pad.cards.length >= MAX_CARDS) return pad;
  return dropCards(edit(pad, { cards: [...pad.cards, newCard(id, text, at)] }), [id], heights);
}

/** Adds cards in free space inside `area`, spilling below it when it is full. */
export function addCards(
  pad: IdeaPadDocument,
  ideas: readonly Readonly<{ id: string; text: string }>[],
  area: Box,
  heights: CardHeights,
): IdeaPadDocument {
  const room = ideas.slice(0, Math.max(0, MAX_CARDS - pad.cards.length));
  if (room.length === 0) return pad;
  const taken: Box[] = [...allBoxes(pad, heights)];
  // Each search starts at the row of the last card, which keeps a pasted list in order.
  let { y } = area;
  const added = room.map(({ id, text }) => {
    const size = { w: CARD_WIDTH, h: estimateCardHeight(text) };
    const at = freeSpot(taken, { ...area, y }, size);
    y = at.y;
    taken.push({ ...at, ...size });
    return newCard(id, text, at);
  });
  return edit(pad, { cards: [...pad.cards, ...added] });
}

/** Empty text removes the card: a card with nothing on it holds no idea. */
export function setCardText(pad: IdeaPadDocument, id: string, text: string): IdeaPadDocument {
  const next = text.trim().slice(0, MAX_CARD_TEXT);
  if (next === '') return removeItems(pad, [id]);
  return mapCard(pad, id, (card) =>
    card.text === next ? card : { ...card, text: next, kind: card.kind === 'idea' ? kindForText(next) : card.kind },
  );
}

export function setCardKind(pad: IdeaPadDocument, id: string, kind: IdeaKind): IdeaPadDocument {
  return mapCard(pad, id, (card) => (card.kind === kind ? card : { ...card, kind }));
}

export function setGroupTitle(pad: IdeaPadDocument, id: string, title: string): IdeaPadDocument {
  const next = title.trim().slice(0, MAX_GROUP_TITLE);
  return mapGroup(pad, id, (group) => (next === '' || group.title === next ? group : { ...group, title: next }));
}

export function cardsIn(pad: IdeaPadDocument, groupId: string): readonly IdeaCard[] {
  return pad.cards.filter((c) => c.groupId === groupId);
}

/** Moves cards and groups; a group carries its cards. */
export function moveItems(pad: IdeaPadDocument, ids: readonly string[], dx: number, dy: number): IdeaPadDocument {
  if (dx === 0 && dy === 0) return pad;
  const moving = new Set(ids);
  const shift = <T extends Point>(item: T): T => Object.freeze({ ...item, x: item.x + dx, y: item.y + dy });
  return edit(pad, {
    cards: pad.cards.map((c) => (moving.has(c.id) || (c.groupId !== null && moving.has(c.groupId)) ? shift(c) : c)),
    groups: pad.groups.map((g) => (moving.has(g.id) ? shift(g) : g)),
  });
}

function grow(group: IdeaGroup, cards: readonly Box[]): IdeaGroup {
  if (cards.length === 0) return group;
  const x = Math.min(group.x, ...cards.map((b) => b.x - GROUP_PAD));
  const y = Math.min(group.y, ...cards.map((b) => b.y - GROUP_HEAD));
  const w = Math.max(group.x + group.w, ...cards.map((b) => b.x + b.w + GROUP_PAD)) - x;
  const h = Math.max(group.y + group.h, ...cards.map((b) => b.y + b.h + GROUP_PAD)) - y;
  return x === group.x && y === group.y && w === group.w && h === group.h ? group : Object.freeze({ ...group, x, y, w, h });
}

/** The group a card would join if dropped here. */
export function groupUnder(pad: IdeaPadDocument, card: IdeaCard, heights: CardHeights): IdeaGroup | null {
  const middle = center(cardBox(card, heights));
  return [...pad.groups].reverse().find((g) => contains(g, middle)) ?? null;
}

/** Settles moved cards: each joins the group its middle is over, which grows to hold it. */
export function dropCards(pad: IdeaPadDocument, ids: readonly string[], heights: CardHeights): IdeaPadDocument {
  const dropped = new Set(ids);
  const joined = new Set<string>();
  const cards = pad.cards.map((card) => {
    if (!dropped.has(card.id)) return card;
    const groupId = groupUnder(pad, card, heights)?.id ?? null;
    if (groupId !== null) joined.add(groupId);
    return groupId === card.groupId ? card : Object.freeze({ ...card, groupId });
  });
  const groups = pad.groups.map((g) =>
    joined.has(g.id) ? grow(g, cards.filter((c) => c.groupId === g.id).map((c) => cardBox(c, heights))) : g,
  );
  return dropOwnLinks(edit(pad, { cards, groups }));
}

/**
 * Groups cards where they are. If the box would also cover something that was
 * not chosen, the cards are lined up and the group moves to the nearest free
 * space below, so what is inside the box is always what is in the group.
 */
export function groupCards(
  pad: IdeaPadDocument,
  groupId: string,
  title: string,
  ids: readonly string[],
  heights: CardHeights,
): IdeaPadDocument {
  const chosen = new Set(ids);
  const bounds = boundsOf(pad.cards.filter((c) => chosen.has(c.id)).map((c) => cardBox(c, heights)));
  if (!bounds) return pad;
  const group: IdeaGroup = Object.freeze({
    id: groupId,
    title,
    x: bounds.x - GROUP_PAD,
    y: bounds.y - GROUP_HEAD,
    w: bounds.w + GROUP_PAD * 2,
    h: bounds.h + GROUP_HEAD + GROUP_PAD,
    featureNodeId: null,
  });
  const grouped = dropOwnLinks(edit(pad, {
    cards: pad.cards.map((c) => (chosen.has(c.id) ? Object.freeze({ ...c, groupId }) : c)),
    groups: [...pad.groups, group],
  }));
  const others = [...pad.cards.filter((c) => !chosen.has(c.id)).map((c) => cardBox(c, heights)), ...pad.groups];
  if (!others.some((box) => overlaps(group, box))) return grouped;
  const tidy = tidyGroup(grouped, groupId, heights);
  const box = tidy.groups[tidy.groups.length - 1];
  const at = freeSpot(others, { x: box.x, y: box.y, w: box.w, h: box.h }, { w: box.w, h: box.h });
  return moveItems(tidy, [groupId], at.x - box.x, at.y - box.y);
}

/** Draws a group box around whatever loose cards sit inside it. */
export function groupBox(pad: IdeaPadDocument, groupId: string, title: string, box: Box, heights: CardHeights): IdeaPadDocument {
  const drawn = { ...box, w: Math.max(MIN_GROUP_W, box.w), h: Math.max(MIN_GROUP_H, box.h) };
  const inside = pad.cards.filter((c) => c.groupId === null && contains(drawn, center(cardBox(c, heights))));
  const group = grow({ id: groupId, title, ...drawn, featureNodeId: null }, inside.map((c) => cardBox(c, heights)));
  const ids = new Set(inside.map((c) => c.id));
  return dropOwnLinks(edit(pad, {
    cards: pad.cards.map((c) => (ids.has(c.id) ? Object.freeze({ ...c, groupId }) : c)),
    groups: [...pad.groups, Object.freeze(group)],
  }));
}

/** Removes the box and keeps its cards where they are. */
export function ungroup(pad: IdeaPadDocument, groupId: string): IdeaPadDocument {
  if (!pad.groups.some((g) => g.id === groupId)) return pad;
  return edit(pad, {
    cards: pad.cards.map((c) => (c.groupId === groupId ? Object.freeze({ ...c, groupId: null }) : c)),
    groups: pad.groups.filter((g) => g.id !== groupId),
    links: pad.links.filter((l) => l.from.id !== groupId && l.to.id !== groupId),
  });
}

/** Lines a group's cards up in reading order and fits the box to them. */
export function tidyGroup(pad: IdeaPadDocument, groupId: string, heights: CardHeights): IdeaPadDocument {
  const group = pad.groups.find((g) => g.id === groupId);
  const mine = [...cardsIn(pad, groupId)].sort((a, b) => a.y - b.y || a.x - b.x);
  if (!group || mine.length === 0) return pad;
  const columns = mine.length > 6 ? 3 : mine.length > 1 ? 2 : 1;
  const placed = new Map<string, Point>();
  let y = group.y + GROUP_HEAD;
  for (let i = 0; i < mine.length; i += columns) {
    const row = mine.slice(i, i + columns);
    row.forEach((card, column) => {
      placed.set(card.id, { x: group.x + GROUP_PAD + column * (CARD_WIDTH + CARD_GAP), y });
    });
    y += Math.max(...row.map((c) => cardBox(c, heights).h)) + CARD_GAP;
  }
  return edit(pad, {
    cards: pad.cards.map((c) => (placed.has(c.id) ? Object.freeze({ ...c, ...placed.get(c.id) }) : c)),
    groups: pad.groups.map((g) =>
      g === group
        ? Object.freeze({
            ...g,
            w: GROUP_PAD * 2 + columns * CARD_WIDTH + (columns - 1) * CARD_GAP,
            h: y - CARD_GAP + GROUP_PAD - group.y,
          })
        : g,
    ),
  });
}

/** Deletes cards, groups (with their cards) and connections, plus anything left dangling. */
export function removeItems(pad: IdeaPadDocument, ids: readonly string[]): IdeaPadDocument {
  const gone = new Set(ids);
  const cards = pad.cards.filter((c) => !gone.has(c.id) && !(c.groupId !== null && gone.has(c.groupId)));
  const groups = pad.groups.filter((g) => !gone.has(g.id));
  const left = new Set([...cards, ...groups].map((item) => item.id));
  const links = pad.links.filter((l) => !gone.has(l.id) && left.has(l.from.id) && left.has(l.to.id));
  const unchanged = cards.length === pad.cards.length && groups.length === pad.groups.length && links.length === pad.links.length;
  return unchanged ? pad : edit(pad, { cards, groups, links });
}

/** A card cannot connect to itself or to the group it sits in. */
export function canConnect(pad: IdeaPadDocument, a: string, b: string): boolean {
  if (a === b) return false;
  const groupOf = (id: string): string | null => pad.cards.find((c) => c.id === id)?.groupId ?? null;
  const known = (id: string): boolean => pad.cards.some((c) => c.id === id) || pad.groups.some((g) => g.id === id);
  return known(a) && known(b) && groupOf(a) !== b && groupOf(b) !== a;
}

function dropOwnLinks(pad: IdeaPadDocument): IdeaPadDocument {
  const links = pad.links.filter((l) => canConnect(pad, l.from.id, l.to.id));
  return links.length === pad.links.length ? pad : edit(pad, { links });
}

/** Adds or replaces a connection. Two items share at most one connection in each direction. */
export function putLink(pad: IdeaPadDocument, id: string, from: LinkEnd, to: LinkEnd): IdeaPadDocument {
  if (!canConnect(pad, from.id, to.id)) return pad;
  const link: IdeaLink = Object.freeze({ id, from: Object.freeze({ ...from }), to: Object.freeze({ ...to }) });
  return edit(pad, {
    links: [...pad.links.filter((l) => l.id !== id && !(l.from.id === from.id && l.to.id === to.id)), link],
  });
}

export function flipLink(pad: IdeaPadDocument, id: string): IdeaPadDocument {
  const link = pad.links.find((l) => l.id === id);
  return link ? putLink(pad, id, link.to, link.from) : pad;
}

/** Points a card or group at the feature it became. */
export function linkFeature(pad: IdeaPadDocument, id: string, featureNodeId: string | null): IdeaPadDocument {
  const set = <T extends { readonly featureNodeId: string | null }>(item: T): T =>
    item.featureNodeId === featureNodeId ? item : { ...item, featureNodeId };
  return mapGroup(mapCard(pad, id, set), id, set);
}

/**
 * Undo and redo restore the canvas, not the plan: items keep the feature they
 * currently point at, so stepping back cannot offer to add a feature twice.
 */
export function keepFeatureLinks(restored: IdeaPadDocument, current: IdeaPadDocument): IdeaPadDocument {
  return [...current.cards, ...current.groups].reduce((pad, item) => linkFeature(pad, item.id, item.featureNodeId), restored);
}

/** Cards touched by a selection rectangle. */
export function cardsTouching(pad: IdeaPadDocument, box: Box, heights: CardHeights): readonly string[] {
  return pad.cards.filter((c) => overlaps(cardBox(c, heights), box)).map((c) => c.id);
}
