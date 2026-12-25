/** Idea Pad geometry: sizes, hit tests, free space and connection routes. */

import { SIDES, type IdeaCard, type IdeaPadDocument, type LinkEnd, type Side } from './idea-pad.document';

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface Box extends Point {
  readonly w: number;
  readonly h: number;
}

export const CARD_WIDTH = 196;
/** Wide enough to read a connection between two neighbours. */
export const CARD_GAP = 32;
export const GROUP_PAD = 20;
/** Room for the group's title above its cards. */
export const GROUP_HEAD = 48;
export const MIN_GROUP_W = CARD_WIDTH + GROUP_PAD * 2;
export const MIN_GROUP_H = 96;

/** Rendered card heights, measured by the view. */
export type CardHeights = ReadonlyMap<string, number>;

/** Before a card is rendered its height is estimated from its text. */
export function estimateCardHeight(text: string): number {
  const lines = text.split('\n').reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / 23)), 0);
  return 48 + 20 * lines;
}

export function cardBox(card: IdeaCard, heights: CardHeights): Box {
  return { x: card.x, y: card.y, w: CARD_WIDTH, h: heights.get(card.id) ?? estimateCardHeight(card.text) };
}

export function boxOf(pad: IdeaPadDocument, id: string, heights: CardHeights): Box | null {
  const card = pad.cards.find((c) => c.id === id);
  if (card) return cardBox(card, heights);
  return pad.groups.find((g) => g.id === id) ?? null;
}

export function contains(box: Box, p: Point, margin = 0): boolean {
  return p.x >= box.x - margin && p.x <= box.x + box.w + margin && p.y >= box.y - margin && p.y <= box.y + box.h + margin;
}

export function overlaps(a: Box, b: Box, gap = 0): boolean {
  return a.x < b.x + b.w + gap && b.x < a.x + a.w + gap && a.y < b.y + b.h + gap && b.y < a.y + a.h + gap;
}

export function center(box: Box): Point {
  return { x: box.x + box.w / 2, y: box.y + box.h / 2 };
}

/** The rectangle between two dragged corners. */
export function boxBetween(a: Point, b: Point): Box {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
}

export function boundsOf(boxes: readonly Box[]): Box | null {
  if (boxes.length === 0) return null;
  const x = Math.min(...boxes.map((b) => b.x));
  const y = Math.min(...boxes.map((b) => b.y));
  return {
    x,
    y,
    w: Math.max(...boxes.map((b) => b.x + b.w)) - x,
    h: Math.max(...boxes.map((b) => b.y + b.h)) - y,
  };
}

export function allBoxes(pad: IdeaPadDocument, heights: CardHeights): readonly Box[] {
  return [...pad.cards.map((c) => cardBox(c, heights)), ...pad.groups];
}

/** What a pointer is over: cards win over the group that holds them. */
export function itemAt(pad: IdeaPadDocument, p: Point, heights: CardHeights, margin = 0): string | null {
  const card = (within: number): string | undefined =>
    [...pad.cards].reverse().find((c) => contains(cardBox(c, heights), p, within))?.id;
  return card(0) ?? (margin > 0 ? card(margin) : undefined)
    ?? [...pad.groups].reverse().find((g) => contains(g, p, margin))?.id ?? null;
}

/** First free spot of `size` at or below the top of `area`, left to right, then down past its end. */
export function freeSpot(taken: readonly Box[], area: Box, size: Readonly<{ w: number; h: number }>): Point {
  const columns = Math.max(1, Math.floor((area.w + CARD_GAP) / (size.w + CARD_GAP)));
  for (let y = area.y; ; ) {
    let nextY = Infinity;
    for (let column = 0; column < columns; column += 1) {
      const spot = { x: area.x + column * (size.w + CARD_GAP), y, ...size };
      const blockers = taken.filter((b) => overlaps(spot, b, CARD_GAP));
      if (blockers.length === 0) return { x: spot.x, y };
      // The lowest edge blocking this column is the next row worth trying in it.
      nextY = Math.min(nextY, Math.max(...blockers.map((b) => b.y + b.h)) + CARD_GAP);
    }
    y = nextY;
  }
}

const SIDE_VECTORS: Readonly<Record<Side, readonly [number, number, number, number]>> = Object.freeze({
  top: [0.5, 0, 0, -1],
  right: [1, 0.5, 1, 0],
  bottom: [0.5, 1, 0, 1],
  left: [0, 0.5, -1, 0],
});

export function connectionPoint(box: Box, side: Side): Point {
  const [fx, fy] = SIDE_VECTORS[side];
  return { x: box.x + box.w * fx, y: box.y + box.h * fy };
}

/** The connection point within `reach` of the pointer, if any. */
export function snapSide(box: Box, p: Point, reach: number): Side | null {
  let best: { side: Side; distance: number } | null = null;
  for (const side of SIDES) {
    const at = connectionPoint(box, side);
    const distance = Math.hypot(at.x - p.x, at.y - p.y);
    if (distance <= reach && (best === null || distance < best.distance)) best = { side, distance };
  }
  return best?.side ?? null;
}

export interface Route {
  readonly start: Point;
  readonly end: Point;
  readonly middle: Point;
  /** SVG path data. */
  readonly path: string;
}

interface Anchor extends Point {
  readonly nx: number;
  readonly ny: number;
}

function anchors(box: Box, side: Side | null): readonly Anchor[] {
  if (box.w === 0 && box.h === 0) return [{ x: box.x, y: box.y, nx: 0, ny: 0 }];
  return (side ? [side] : SIDES).map((s) => {
    const [, , nx, ny] = SIDE_VECTORS[s];
    return { ...connectionPoint(box, s), nx, ny };
  });
}

/** Curves from one box to another, leaving and arriving square to the side. */
export function route(from: Box, fromSide: Side | null, to: Box, toSide: Side | null): Route {
  let start = anchors(from, fromSide)[0];
  let end = anchors(to, toSide)[0];
  let distance = Infinity;
  for (const a of anchors(from, fromSide)) {
    for (const b of anchors(to, toSide)) {
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (d < distance) [start, end, distance] = [a, b, d];
    }
  }
  const bend = Math.min(70, distance / 2);
  const p1 = { x: start.x + start.nx * bend, y: start.y + start.ny * bend };
  const p2 = { x: end.x + end.nx * bend, y: end.y + end.ny * bend };
  const n = (v: number): number => Math.round(v * 10) / 10;
  return {
    start: { x: start.x, y: start.y },
    end: { x: end.x, y: end.y },
    middle: { x: (start.x + 3 * p1.x + 3 * p2.x + end.x) / 8, y: (start.y + 3 * p1.y + 3 * p2.y + end.y) / 8 },
    path: `M${n(start.x)} ${n(start.y)} C${n(p1.x)} ${n(p1.y)} ${n(p2.x)} ${n(p2.y)} ${n(end.x)} ${n(end.y)}`,
  };
}

export function routeLink(pad: IdeaPadDocument, from: LinkEnd, to: LinkEnd, heights: CardHeights): Route | null {
  const a = boxOf(pad, from.id, heights);
  const b = boxOf(pad, to.id, heights);
  return a && b ? route(a, from.side, b, to.side) : null;
}
