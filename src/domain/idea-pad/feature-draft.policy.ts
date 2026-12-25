/** What a group or a single card becomes when it is added to the plan. */

import type { Node } from '../tree/node.entity';
import { MAX_NODE_BODY_LENGTH, MAX_NODE_TITLE_LENGTH } from '../tree/node.policy';
import { canParentNodeType } from '../tree/node-hierarchy.policy';
import type { IdeaPadDocument } from './idea-pad.document';

export interface FeatureDraft {
  readonly title: string;
  /** Idea cards, in reading order. */
  readonly ideas: readonly string[];
  /** Must dos become acceptance criteria. */
  readonly criteria: readonly string[];
  /** Questions stay open questions on the feature. */
  readonly questions: readonly string[];
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function featureDraft(pad: IdeaPadDocument, id: string): FeatureDraft | null {
  const card = pad.cards.find((c) => c.id === id);
  if (card) return Object.freeze({ title: oneLine(card.text), ideas: [], criteria: [], questions: [] });
  const group = pad.groups.find((g) => g.id === id);
  if (!group) return null;
  const mine = pad.cards.filter((c) => c.groupId === id).sort((a, b) => a.y - b.y || a.x - b.x);
  const texts = (kind: string): readonly string[] => mine.filter((c) => c.kind === kind).map((c) => c.text);
  return Object.freeze({ title: group.title, ideas: texts('idea'), criteria: texts('must'), questions: texts('question') });
}

/** Idea cards as a short Markdown brief: one idea reads as a sentence, several as a list. */
export function draftDescription(ideas: readonly string[]): string | null {
  if (ideas.length === 0) return null;
  if (ideas.length === 1) return ideas[0];
  return ideas.map((idea) => `- ${idea.replace(/\n/g, '\n  ')}`).join('\n');
}

/**
 * Why a draft cannot be added as it stands, or null when it can. Refused up
 * front so nothing is cut short on its way into the plan.
 */
export function draftProblem(draft: FeatureDraft): string | null {
  const length = (text: string): number => [...text].length;
  if (oneLine(draft.title) === '') return 'Give the feature a name.';
  if (length(oneLine(draft.title)) > MAX_NODE_TITLE_LENGTH) return `Shorten the name to ${MAX_NODE_TITLE_LENGTH} characters.`;
  if (draft.criteria.some((c) => length(oneLine(c)) > MAX_NODE_TITLE_LENGTH)) {
    return `Shorten the must do that is over ${MAX_NODE_TITLE_LENGTH} characters.`;
  }
  if (length(draftDescription(draft.ideas) ?? '') > MAX_NODE_BODY_LENGTH) return 'There is too much text for one feature. Split the group.';
  return null;
}

export interface FeatureHome {
  /** Null puts the feature at the top level of the plan. */
  readonly nodeId: string | null;
  readonly label: string;
}

/** Everywhere a feature may go, components first, each with its path. */
export function featureHomes(nodes: readonly Node[]): readonly FeatureHome[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const path = (node: Node): string => {
    const names: string[] = [];
    const seen = new Set<string>();
    for (let at: Node | undefined = node; at && !seen.has(at.id); at = at.parentId ? byId.get(at.parentId) : undefined) {
      seen.add(at.id);
      names.unshift(oneLine(at.title) || 'Untitled');
    }
    return names.join(' / ');
  };
  const rank = (node: Node): number =>
    node.nodeType === 'Component' ? 0 : node.nodeType === 'Theme' ? 1 : node.nodeType === 'Vision' ? 2 : 3;
  const homes = nodes
    .filter((n) => n.nodeType !== 'Feature' && canParentNodeType(n.nodeType, 'Feature') && (n.nodeType !== null || oneLine(n.title) !== ''))
    .map((node) => ({ nodeId: node.id, label: path(node), rank: rank(node) }))
    .sort((a, b) => a.rank - b.rank || a.label.localeCompare(b.label))
    .map(({ nodeId, label }) => Object.freeze({ nodeId, label }));
  return Object.freeze([...homes, Object.freeze({ nodeId: null, label: 'Top level of the plan' })]);
}

export { oneLine };
