/**
 * Deterministic trade-off suggestions for the Delivery Board bench.
 *
 * These are suggestions, not an optimizer: capacity, a low-priority scope cut,
 * and the next adjacent pair that can run in parallel. Each carries a scenario
 * patch so the board can preview it through the existing scenario-draft
 * pipeline before anything is written.
 */

import type { ForecastPlan, ForecastParallelGroup } from '../../domain/forecast/forecast-plan.entity';
import type { ForecastResult } from '../../domain/forecast/forecast-result';
import type { ForecastScenarioPatch } from '../../domain/forecast/scenario';

export type DeliveryTradeOffRow = Readonly<{
  id: string;
  title: string;
}>;

export type TradeOffSuggestion = Readonly<{
  key: 'capacity' | 'scope' | 'parallel';
  title: string;
  detail: string;
  patch: ForecastScenarioPatch;
  /**
   * How the board can apply the suggestion once previewed. Scope changes have
   * no atomic bulk command, so they remain save-as-scenario only.
   */
  apply: 'capacity' | 'groups' | 'none';
}>;

export type TradeOffSuggestionInput = Readonly<{
  plan: ForecastPlan | null;
  result: ForecastResult | null;
  rows: readonly DeliveryTradeOffRow[];
}>;

function titleFor(rows: readonly DeliveryTradeOffRow[], id: string): string {
  return rows.find((row) => row.id === id)?.title ?? 'Untitled work';
}

function alreadyGrouped(plan: ForecastPlan, id: string): boolean {
  return plan.parallelGroups.some((group) => group.featureIds.includes(id));
}

function nextParallelPair(plan: ForecastPlan): readonly [string, string] | null {
  const ids = plan.selectedFeatureIds;
  for (let index = 0; index < ids.length - 1; index += 1) {
    const first = ids[index];
    const second = ids[index + 1];
    if (alreadyGrouped(plan, first) || alreadyGrouped(plan, second)) continue;
    return Object.freeze([first, second] as const);
  }
  return null;
}

export function suggestTradeOffs(input: TradeOffSuggestionInput): readonly TradeOffSuggestion[] {
  const { plan, result, rows } = input;
  if (!plan || !result || (result.state !== 'ready' && result.state !== 'conditional')) {
    return Object.freeze([]);
  }
  if (plan.selectedFeatureIds.length === 0) return Object.freeze([]);

  const suggestions: TradeOffSuggestion[] = [];
  const capacity = plan.configuration.pointsPerSprint;

  if (plan.policyVersion === 'shared-capacity-v1' && capacity !== null && capacity > 0) {
    const step = Math.max(1, Math.ceil(capacity / 3));
    suggestions.push(
      Object.freeze({
        key: 'capacity',
        title: `More capacity`,
        detail: `+${step} pts / sprint`,
        patch: Object.freeze({ pointsPerSprint: capacity + step }),
        apply: 'capacity',
      }),
    );
  }

  if (plan.selectedFeatureIds.length >= 2) {
    const removeCount = Math.min(2, plan.selectedFeatureIds.length - 1);
    const removed = plan.selectedFeatureIds.slice(-removeCount);
    const scope = plan.selectedFeatureIds.slice(0, -removeCount);
    suggestions.push(
      Object.freeze({
        key: 'scope',
        title: removeCount === 1 ? 'Cut the last feature' : 'Cut 2 features',
        detail: removed.map((id) => titleFor(rows, id)).join(' + '),
        patch: Object.freeze({ orderedScope: Object.freeze([...scope]) }),
        apply: 'none',
      }),
    );
  }

  const pair = nextParallelPair(plan);
  if (pair) {
    const groups: ForecastParallelGroup[] = [
      ...plan.parallelGroups.map((group) => Object.freeze({ featureIds: Object.freeze([...group.featureIds]) })),
      Object.freeze({ featureIds: Object.freeze([...pair]) }),
    ];
    suggestions.push(
      Object.freeze({
        key: 'parallel',
        title: 'Run two in parallel',
        detail: `${titleFor(rows, pair[0])} + ${titleFor(rows, pair[1])}`,
        patch: Object.freeze({ parallelGroups: Object.freeze(groups) }),
        apply: 'groups',
      }),
    );
  }

  return Object.freeze(suggestions);
}
