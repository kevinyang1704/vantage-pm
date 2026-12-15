/**
 * Sprint plan actions shared by the desktop sprint board and the phone
 * Forecast: put an item in a sprint, take it back out, and save a sprint plan.
 *
 * Every change is checked with the same placement policy before it is saved,
 * so a refused move (full sprint, a dependency in a later sprint, no estimate,
 * blocked) is explained in words and nothing is written.
 *
 * `commit` replaces saving: the phone's "try changes" mode keeps the new plan
 * as an unsaved preview instead of writing it.
 */

import { useState } from 'react';
import type { BacklogItem } from './backlog-pane';
import type { ForecastSprintPlan } from '../../../domain/forecast/forecast-plan.entity';
import {
  describeHold,
  evaluateSprintDrop,
  type SprintBoardProjection,
} from '../../../application/forecast/sprint-board-projection';
import { evaluateSprintPlanChange, type SprintPlanVerdict } from '../../../domain/forecast/sprint-placement.policy';

/**
 * Placement points for a Backlog item: remaining points when known, else the
 * total estimate. Kept separate from `points` so the Backlog's effort input
 * keeps editing the total estimate, and spelled with `??` so an item with
 * nothing left (`remainingPoints: 0`) is not silently treated as unestimated
 * or as its full estimate.
 */
export function backlogItemPoints(
  item: Pick<BacklogItem, 'points' | 'remainingPoints'> | null | undefined,
): number | null {
  return item?.remainingPoints ?? item?.points ?? null;
}

export type SprintPlanCommit = (sprintPlan: ForecastSprintPlan, success: string, addFeatureId?: string) => void;

export interface SprintPlanActionsInput {
  readonly board: SprintBoardProjection;
  readonly backlogItems: readonly BacklogItem[];
  /** Delivery status by item id, for items not in the plan. */
  readonly deliveredIds: ReadonlySet<string>;
  readonly onSetSprintPlan?: (
    sprintPlan: ForecastSprintPlan,
    addFeatureId?: string,
    options?: { readonly pointsPerSprint?: number },
  ) => Promise<boolean>;
  readonly onAnnounce: (text: string) => void;
  readonly onError: (text: string | null) => void;
  /** Keep the change instead of saving it (an unsaved preview). */
  readonly commit?: SprintPlanCommit;
}

export type DropItem = Readonly<{ id: string; points: number | null; delivered: boolean; blocked: boolean }>;

export interface SprintPlanActions {
  readonly busy: boolean;
  readonly titleOf: (id: string) => string;
  readonly dropItem: (id: string) => DropItem;
  readonly verdictFor: (id: string, sprint: number) => SprintPlanVerdict;
  readonly refusal: (verdict: Extract<SprintPlanVerdict, { ok: false }>, subject: string, sprint: number | null) => string;
  readonly save: (
    sprintPlan: ForecastSprintPlan,
    success: string,
    addFeatureId?: string,
    options?: { readonly pointsPerSprint?: number },
  ) => Promise<boolean>;
  /** Put an item in a sprint; false when the move was refused (and explained). */
  readonly placeInto: (id: string, sprint: number) => boolean;
  /** Take an item out of its sprint; false when something depending on it would lose its sprint. */
  readonly unplace: (id: string) => boolean;
}

export function useSprintPlanActions(input: SprintPlanActionsInput): SprintPlanActions {
  const { board, backlogItems, deliveredIds, onSetSprintPlan, onAnnounce, onError, commit } = input;
  const [busy, setBusy] = useState(false);

  const titleOf = (id: string): string =>
    board.cards.get(id)?.title ?? backlogItems.find((item) => item.id === id)?.title ?? 'Untitled work';

  const dropItem = (id: string): DropItem => {
    const card = board.cards.get(id);
    if (card) {
      return {
        id,
        points: card.remainingPoints,
        delivered: card.deliveryStatus === 'delivered',
        blocked: card.blocked,
      };
    }
    // Not on the board yet: weigh what is left of it, like a placed card.
    const item = backlogItems.find((candidate) => candidate.id === id);
    return { id, points: backlogItemPoints(item), delivered: deliveredIds.has(id), blocked: false };
  };

  const verdictFor = (id: string, sprint: number): SprintPlanVerdict => evaluateSprintDrop(board, dropItem(id), sprint);

  const refusal = (verdict: Extract<SprintPlanVerdict, { ok: false }>, subject: string, sprint: number | null): string => {
    const reason = describeHold(verdict.reason, titleOf);
    if (verdict.displaced.length > 0) {
      const names = verdict.displaced.map(titleOf).join(', ');
      const where = `${names} would no longer fit where ${verdict.displaced.length === 1 ? 'it is' : 'they are'}.`;
      return sprint !== null ? `${subject} can't go in Sprint ${sprint}: ${where}` : where;
    }
    return sprint !== null ? `${subject} can't go in Sprint ${sprint}. ${reason}` : reason;
  };

  const save = async (
    sprintPlan: ForecastSprintPlan,
    success: string,
    addFeatureId?: string,
    options?: { readonly pointsPerSprint?: number },
  ): Promise<boolean> => {
    if (!onSetSprintPlan) return false;
    setBusy(true);
    try {
      const ok = await onSetSprintPlan(sprintPlan, addFeatureId, options);
      if (ok) {
        onError(null);
        onAnnounce(success);
      } else {
        onError('The sprint plan could not be saved. Nothing was changed.');
      }
      return ok;
    } finally {
      setBusy(false);
    }
  };

  const write = (sprintPlan: ForecastSprintPlan, success: string, addFeatureId?: string): void => {
    if (commit) {
      onError(null);
      commit(sprintPlan, success, addFeatureId);
      return;
    }
    void save(sprintPlan, success, addFeatureId);
  };

  const placeInto = (id: string, sprint: number): boolean => {
    const title = titleOf(id);
    const verdict = verdictFor(id, sprint);
    if (!verdict.ok) {
      onError(refusal(verdict, title, sprint));
      onAnnounce(refusal(verdict, title, sprint));
      return false;
    }
    const kept = verdict.addedPlacements.map(titleOf);
    const note = kept.length > 0 ? ` ${kept.join(', ')} ${kept.length === 1 ? 'stays' : 'stay'} where ${kept.length === 1 ? 'it is' : 'they are'}, since ${title} depends on ${kept.length === 1 ? 'it' : 'them'}.` : '';
    const inPlan = board.cards.has(id);
    write(
      { placements: verdict.placements, capacities: board.input.capacities },
      `Put ${title} in Sprint ${sprint}.${note}`,
      inPlan ? undefined : id,
    );
    return true;
  };

  const unplace = (id: string): boolean => {
    const title = titleOf(id);
    const placements = board.input.placements.filter((placement) => placement.itemId !== id);
    if (placements.length === board.input.placements.length) return false;
    // Nothing that depends on it may lose its sprint.
    const verdict = evaluateSprintPlanChange(board.input, { placements, capacities: board.input.capacities });
    if (!verdict.ok) {
      onError(`${title} has to stay in its sprint. ${refusal(verdict, title, null)}`);
      return false;
    }
    write({ placements, capacities: board.input.capacities }, `${title} is back in the Backlog.`);
    return true;
  };

  return { busy, titleOf, dropItem, verdictFor, refusal, save, placeInto, unplace };
}
