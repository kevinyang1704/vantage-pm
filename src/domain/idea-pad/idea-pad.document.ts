/**
 * The Idea Pad document: cards, groups and connections on a free-form canvas.
 *
 * Nothing here is part of the plan. A group or card only points at the plan
 * through `featureNodeId`, set when someone adds it as a feature; whether that
 * feature still exists is always read from the live plan.
 */

export type IdeaKind = 'idea' | 'question' | 'must';
export const IDEA_KINDS: readonly IdeaKind[] = Object.freeze(['idea', 'question', 'must']);

export type Side = 'top' | 'right' | 'bottom' | 'left';
export const SIDES: readonly Side[] = Object.freeze(['top', 'right', 'bottom', 'left']);

export interface IdeaCard {
  readonly id: string;
  readonly kind: IdeaKind;
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly groupId: string | null;
  readonly featureNodeId: string | null;
}

export interface IdeaGroup {
  readonly id: string;
  readonly title: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly featureNodeId: string | null;
}

/** One end of a connection. A null side attaches to whichever side is closest. */
export interface LinkEnd {
  readonly id: string;
  readonly side: Side | null;
}

export interface IdeaLink {
  readonly id: string;
  readonly from: LinkEnd;
  readonly to: LinkEnd;
}

export interface IdeaPadDocument {
  readonly version: 1;
  readonly cards: readonly IdeaCard[];
  readonly groups: readonly IdeaGroup[];
  readonly links: readonly IdeaLink[];
}

export const MAX_CARDS = 1000;
export const MAX_CARD_TEXT = 2000;
export const MAX_GROUP_TITLE = 500;

export const EMPTY_IDEA_PAD: IdeaPadDocument = Object.freeze({
  version: 1,
  cards: Object.freeze([]),
  groups: Object.freeze([]),
  links: Object.freeze([]),
});

/** The stored pad is damaged or was written by a newer version. */
export class IdeaPadUnreadableError extends Error {
  constructor(detail: string) {
    super(`IDEA_PAD_UNREADABLE: ${detail}`);
    this.name = 'IdeaPadUnreadableError';
  }
}

type Raw = Record<string, unknown>;

function fail(detail: string): never {
  throw new IdeaPadUnreadableError(detail);
}

function object(value: unknown, at: string): Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Raw) : fail(at);
}

function list(value: unknown, at: string): readonly unknown[] {
  return Array.isArray(value) ? value : fail(at);
}

function text(value: unknown, at: string): string {
  return typeof value === 'string' ? value : fail(at);
}

function number(value: unknown, at: string): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fail(at);
}

function optionalText(value: unknown, at: string): string | null {
  return value === null || value === undefined ? null : text(value, at);
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], at: string): T {
  return allowed.find((candidate) => candidate === value) ?? fail(at);
}

function linkEnd(value: unknown, at: string): LinkEnd {
  const end = object(value, at);
  return Object.freeze({
    id: text(end.id, `${at}.id`),
    side: end.side === null || end.side === undefined ? null : oneOf(end.side, SIDES, `${at}.side`),
  });
}

/**
 * Reads a stored pad. A damaged document is refused rather than repaired, so a
 * later save can never replace ideas the app failed to understand. References
 * to missing cards or groups are the one thing dropped: they carry no content.
 */
export function parseIdeaPad(json: string | null): IdeaPadDocument {
  if (json === null) return EMPTY_IDEA_PAD;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return fail('not JSON');
  }
  const root = object(value, 'document');
  if (root.version !== 1) fail('version');

  const ids = new Set<string>();
  const uniqueId = (raw: unknown, at: string): string => {
    const id = text(raw, at);
    if (id === '' || ids.has(id)) fail(at);
    ids.add(id);
    return id;
  };
  const groups = list(root.groups, 'groups').map((raw, index): IdeaGroup => {
    const at = `groups[${index}]`;
    const g = object(raw, at);
    return Object.freeze({
      id: uniqueId(g.id, `${at}.id`),
      title: text(g.title, `${at}.title`),
      x: number(g.x, `${at}.x`),
      y: number(g.y, `${at}.y`),
      w: number(g.w, `${at}.w`),
      h: number(g.h, `${at}.h`),
      featureNodeId: optionalText(g.featureNodeId, `${at}.featureNodeId`),
    });
  });
  const groupIds = new Set(groups.map((g) => g.id));
  const cards = list(root.cards, 'cards').map((raw, index): IdeaCard => {
    const at = `cards[${index}]`;
    const c = object(raw, at);
    const groupId = optionalText(c.groupId, `${at}.groupId`);
    return Object.freeze({
      id: uniqueId(c.id, `${at}.id`),
      kind: oneOf(c.kind, IDEA_KINDS, `${at}.kind`),
      text: text(c.text, `${at}.text`),
      x: number(c.x, `${at}.x`),
      y: number(c.y, `${at}.y`),
      groupId: groupId !== null && groupIds.has(groupId) ? groupId : null,
      featureNodeId: optionalText(c.featureNodeId, `${at}.featureNodeId`),
    });
  });
  const targets = new Set(ids);
  const links = list(root.links, 'links')
    .map((raw, index): IdeaLink => {
      const at = `links[${index}]`;
      const l = object(raw, at);
      return Object.freeze({
        id: uniqueId(l.id, `${at}.id`),
        from: linkEnd(l.from, `${at}.from`),
        to: linkEnd(l.to, `${at}.to`),
      });
    })
    .filter((l) => targets.has(l.from.id) && targets.has(l.to.id));
  return Object.freeze({
    version: 1,
    cards: Object.freeze(cards),
    groups: Object.freeze(groups),
    links: Object.freeze(links),
  });
}

export function serializeIdeaPad(pad: IdeaPadDocument): string {
  return JSON.stringify(pad);
}
