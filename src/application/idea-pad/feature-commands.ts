/**
 * Turns an Idea Pad draft into plan commands. The caller applies them as one
 * batch, so the feature arrives whole and is one undo step.
 */

import type { ProductCommand } from '../../contracts/repository-commands';
import {
  createAddNodeQuestionWireCommand,
  createCreateNodeWireCommand,
  createSetNodeBodyTextWireCommand,
  createSetNodeTypeWireCommand,
} from '../../contracts/repository-commands';
import { draftDescription, oneLine, type FeatureDraft } from '../../domain/idea-pad';
import type { Node } from '../../domain/tree/node.entity';
import { createAddNodeQuestionCommand } from '../../domain/tree/node-question.commands';
import { SIBLING_POSITION_GAP, positionForAppend } from '../../domain/tree/sibling-position.policy';

export interface FeatureCommandsInput {
  readonly projectId: string;
  readonly baseRevision: number;
  readonly nodes: readonly Node[];
  readonly parentId: string | null;
  readonly draft: FeatureDraft;
  readonly createId: () => string;
  readonly nowISO: string;
}

export function buildFeatureCommands(input: FeatureCommandsInput): Readonly<{ featureId: string; commands: readonly ProductCommand[] }> {
  const { projectId, nodes, parentId, draft, createId, nowISO } = input;
  const commands: ProductCommand[] = [];
  const base = (): { commandId: string; projectId: string; baseRevision: number } => ({
    commandId: createId(),
    projectId,
    baseRevision: input.baseRevision + commands.length,
  });
  const lastSibling = nodes
    .filter((n) => n.parentId === parentId)
    .reduce<bigint | null>((last, n) => (last === null || n.position > last ? n.position : last), null);

  const featureId = createId();
  commands.push(createCreateNodeWireCommand({
    type: 'CreateNode', ...base(), nodeId: featureId, parentId, position: positionForAppend(lastSibling), title: oneLine(draft.title),
  }));
  commands.push(createSetNodeTypeWireCommand({ type: 'SetNodeType', ...base(), nodeId: featureId, nodeType: 'Feature' }));
  const bodyText = draftDescription(draft.ideas);
  if (bodyText !== null) {
    commands.push(createSetNodeBodyTextWireCommand({ type: 'SetNodeBodyText', ...base(), nodeId: featureId, bodyText }));
  }
  draft.criteria.forEach((criterion, index) => {
    const nodeId = createId();
    commands.push(createCreateNodeWireCommand({
      type: 'CreateNode', ...base(), nodeId, parentId: featureId, position: BigInt(index + 1) * SIBLING_POSITION_GAP, title: oneLine(criterion),
    }));
    commands.push(createSetNodeTypeWireCommand({ type: 'SetNodeType', ...base(), nodeId, nodeType: 'AcceptanceCriterion' }));
  });
  draft.questions.forEach((questionText, index) => {
    commands.push(createAddNodeQuestionWireCommand(createAddNodeQuestionCommand({
      ...base(), questionId: createId(), nodeId: featureId, questionText, position: BigInt(index + 1) * SIBLING_POSITION_GAP, createdAtISO: nowISO,
    })));
  });
  return Object.freeze({ featureId, commands: Object.freeze(commands) });
}
