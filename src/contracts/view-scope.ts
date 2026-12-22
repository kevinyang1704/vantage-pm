/**
 * ViewScope contract (Story 8.1, AD-12, AD-2).
 *
 * Discriminated derived projection describing exactly what an export would
 * contain from the invoking view. Pure derived projection — never persisted,
 * never in a ChangeSet, never in the portable file (AD-2/AD-13).
 *
 * Each variant is a thin wrapper that re-expresses an existing view projection's
 * membership computation as ordered entity IDs plus exclusion metadata. It does
 * NOT re-walk the tree a second, competing way, and it does NOT replace the
 * three existing functions' own return shapes.
 */

import type { GanttWindowScope } from './gantt';
import type { WorkspaceProjectRow } from './workspace-overview';
import type {
  ForecastNodeLevel,
  ForecastPlan,
  ForecastPolicyVersion,
} from '../domain/forecast/forecast-plan.entity';
import type { ForecastResult } from '../domain/forecast/forecast-result';
import type { DeliveryMilestone } from '../application/forecast/delivery-board-projection';

export type ScopeExclusionReason =
  | 'collapsed'
  | 'zoom-out-of-scope'
  | 'undated'
  | 'out-of-window'
  | 'unestimated';

export interface ScopeExclusion {
  readonly nodeId: string;
  readonly title: string;
  readonly reason: ScopeExclusionReason;
}

export interface OutlineVisibleScope {
  readonly kind: 'OutlineVisible';
  readonly projectId: string;
  readonly projectRevision: number;
  readonly zoomRootId: string | null;
  readonly orderedNodeIds: readonly string[]; // matches VisibleOutlineRow order exactly
  readonly excluded: readonly ScopeExclusion[];
}

export interface VisualFocusScope {
  readonly kind: 'VisualFocus';
  readonly projectId: string;
  readonly projectRevision: number;
  readonly themeId: string;
  readonly orderedNodeIds: readonly string[]; // matches VisualTreeNode pre-order exactly
  readonly nodeCount: number;
  readonly degraded: boolean; // echoes VisualTreeProjection.degraded, NFR-22
}

export interface GanttVisibleScope {
  readonly kind: 'GanttVisible';
  readonly projectId: string;
  readonly projectRevision: number;
  readonly window: GanttWindowScope;
  readonly orderedNodeIds: readonly string[]; // matches GanttVisibleScopeResult.visibleRows order exactly
  readonly undatedCount: number;
  readonly outOfWindowCount: number;
  readonly collapsedCount: number;
}

/**
 * Forecast view projection scope (G4 cross-view parity): the settled forecast
 * plan/result plus the delivery milestones and conditional blockers derived
 * from it. Pure derived projection — every figure is carried through from the
 * forecast domain functions verbatim, never recomputed here.
 */
/**
 * One saved scenario projected into the Forecast summary: its captured
 * provenance plus the verbatim strings of its settled `ScenarioEvaluation`
 * (completion per side, comparison cause summary, coverage/cleanup status).
 * Pure projection — no forecast arithmetic runs here.
 */
export interface ForecastSavedScenarioSummary {
  readonly scenarioId: string;
  readonly label: string;
  readonly baselineRevision: number;
  readonly planningLevel: ForecastNodeLevel;
  readonly policyVersion: ForecastPolicyVersion;
  readonly evaluationOk: boolean;
  readonly baselineCompletion: string;
  readonly variantCompletion: string;
  readonly comparisonSummary: string;
  readonly statusSummary: string;
}

export interface ForecastSummaryScope {
  readonly kind: 'ForecastSummary';
  readonly projectId: string;
  readonly projectRevision: number;
  readonly planningLevel: ForecastNodeLevel;
  readonly orderedNodeIds: readonly string[];
  readonly plan: ForecastPlan;
  readonly result: ForecastResult;
  readonly milestones: readonly DeliveryMilestone[];
  readonly blockedItemIds: readonly string[];
  readonly blockedItemTitles: readonly string[];
  readonly unestimatedCount: number;
  /**
   * Settled saved-scenario summaries in persisted order. Omitted entirely when
   * no scenario settles, so existing scope fixtures stay backward-compatible.
   */
  readonly savedScenarios?: readonly ForecastSavedScenarioSummary[];
}

export type ViewScope = OutlineVisibleScope | VisualFocusScope | GanttVisibleScope | ForecastSummaryScope | OverviewScope;

/**
 * Portfolio Overview scope: wraps the settled snapshot's own rollup row
 * (`projectWorkspaceProjectRow`) so an Overview export renders exactly what
 * `WorkspaceOverview` shows — no competing recomputation, no heuristics.
 * `undatedThemeCount` (`not_scheduled`/`incomplete`) stays separate from
 * `invalidScheduleThemeCount` (reversed/malformed dates), as on screen.
 */
export interface OverviewScope {
  readonly kind: 'Overview';
  readonly projectId: string;
  readonly projectRevision: number;
  readonly orderedNodeIds: readonly string[]; // theme ids in row order, each followed by its feature ids
  readonly project: WorkspaceProjectRow;
  readonly undatedThemeCount: number;
  readonly invalidScheduleThemeCount: number;
  readonly unestimatedFeatureCount: number;
}
