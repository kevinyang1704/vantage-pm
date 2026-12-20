/**
 * Gantt export scope resolver (Story 8.1 Task 4, AD-12).
 *
 * Thin, order-preserving wrapper: calls `resolveGanttVisibleScope` verbatim and
 * maps its `visibleRows` to ordered node IDs, passing `undatedCount`/
 * `outOfWindowCount`/`collapsedCount`/`window` straight through unchanged.
 * Zero new membership logic — the collapsed-set + inclusive-window filter lives
 * in `resolveGanttVisibleScope` (Story 7.2/7.3).
 *
 * BF-c080cec2: exports never saw the horizon window `GanttView` actually draws.
 * `resolveGanttExportWindow` mirrors its fallback + `horizonGanttZoom` vs.
 * `fitted` selection, and `captureGanttExportFields` pairs the live `fitted`
 * flag with the fields persisted for the *same* Gantt session version, so a
 * pending write, a scale change, or a Gantt remount cannot produce a window
 * that disagrees with the screen.
 */

import {
  horizonGanttZoom,
  resolveGanttVisibleScope,
  type ResolveGanttScopeInput,
} from './gantt-scope';
import type {
  GanttGranularity,
  GanttProjection,
  GanttWindowScope,
} from '../../contracts/gantt';
import type { ViewStateFields } from '../../contracts/view-state';
import type { GanttVisibleScope } from '../../contracts/view-scope';
import type { FlushSettleResult } from '../view-state/view-state-coalescer';

export function resolveGanttExportScope(input: ResolveGanttScopeInput): GanttVisibleScope {
  const result = resolveGanttVisibleScope(input);
  return Object.freeze({
    kind: 'GanttVisible',
    projectId: input.projection.projectId,
    projectRevision: input.projection.projectRevision,
    window: result.window,
    orderedNodeIds: Object.freeze(result.visibleRows.map((r) => r.nodeId)),
    undatedCount: result.undatedCount,
    outOfWindowCount: result.outOfWindowCount,
    collapsedCount: result.collapsedCount,
  });
}

export interface ResolveGanttExportWindowInput {
  readonly projection: GanttProjection;
  readonly dateWindowStart?: string | null;
  readonly dateWindowEnd?: string | null;
  readonly granularity?: GanttGranularity | null;
  /** Live `GanttView` fit mode; falsy means the horizon ruler decides the window. */
  readonly fitted?: boolean;
  /** Canvas width in px; only affects `pixelsPerDay`, never the date window. */
  readonly viewportWidth?: number;
}

/**
 * The window `GanttView` is drawing, not the persisted bounds.
 *
 * Mirrors `GanttView`: explicit Fit/manual ranges (`fitted`) are used verbatim,
 * while opening Gantt or selecting a fixed scale shows that scale's calendar
 * horizon computed from the same fallback bounds.
 */
export function resolveGanttExportWindow(
  input: ResolveGanttExportWindowInput,
): GanttWindowScope {
  const rawStart = input.dateWindowStart ?? input.projection.minProjectDate ?? '2026-01-01';
  const rawEnd = input.dateWindowEnd ?? input.projection.maxProjectDate ?? '2026-12-31';
  const granularity: GanttGranularity = input.granularity ?? 'month';
  if (input.fitted === true) {
    return Object.freeze({
      dateWindowStart: rawStart,
      dateWindowEnd: rawEnd,
      granularity,
    });
  }
  const ruler = horizonGanttZoom(rawStart, rawEnd, input.viewportWidth ?? 1, granularity);
  return Object.freeze({
    dateWindowStart: ruler.dateWindowStart,
    dateWindowEnd: ruler.dateWindowEnd,
    granularity,
  });
}

/**
 * The Gantt presentation fields an export needs, as persisted for one version
 * of the Gantt session.
 */
export interface GanttExportFields {
  readonly dateWindowStart: string | null;
  readonly dateWindowEnd: string | null;
  readonly granularity: GanttGranularity | null;
  readonly collapsedNodeIds: readonly string[];
}

/**
 * The only `GanttView` state the export path cannot read back from the
 * repository: `fitted` is deliberately ephemeral (it resets on mount, project
 * change and scale change), so it lives here, updated synchronously.
 */
export interface GanttViewStatePatchSummary {
  readonly dateWindowStart?: string | null;
  readonly dateWindowEnd?: string | null;
  readonly granularity?: GanttGranularity | null;
  readonly collapsedNodeIds?: readonly string[];
}

export interface GanttExportSessionSnapshot {
  readonly active: boolean;
  readonly projectId: string | null;
  readonly sessionId: number;
  readonly version: number;
  readonly fitted: boolean;
}

/**
 * Coherent session/version/`fitted` state machine mirroring `GanttView`'s own
 * transitions: mount and project change reset `fitted` to `false`
 * (`syncLifecycle`), a scale change resets it (`recordViewStatePatch` with a
 * granularity), and a manual date edit sets it.
 */
export class GanttExportSessionTracker {
  private active = false;
  private projectId: string | null = null;
  private viewKey: string | null = null;
  private sessionId = 0;
  private version = 0;
  private fitted = false;

  /**
   * Mirrors Gantt mount/unmount and project switches; a new session resets
   * `fitted`. When the caller passes the committed `viewKey` (view mode plus
   * active view), any committed view change also bumps `version` — so a capture
   * taken from a non-Gantt view is invalidated when the user switches between
   * views on the same project, without opening a new Gantt session.
   */
  syncLifecycle(active: boolean, projectId: string | null, viewKey?: string | null): void {
    const nextViewKey = viewKey === undefined ? this.viewKey : viewKey;
    if (this.active !== active || this.projectId !== projectId) {
      this.active = active;
      this.projectId = projectId;
      this.viewKey = nextViewKey;
      this.sessionId += 1;
      this.version += 1;
      this.fitted = false;
      return;
    }
    if (this.viewKey !== nextViewKey) {
      this.viewKey = nextViewKey;
      this.version += 1;
    }
  }

  /** Records the same patch synchronously, before it is coalesced to the store. */
  recordViewStatePatch(patch: GanttViewStatePatchSummary): void {
    if (patch.granularity !== undefined) {
      // A fixed scale always redraws on the horizon ruler (`setFitted(false)`).
      this.fitted = false;
      this.version += 1;
      return;
    }
    if (patch.dateWindowStart !== undefined || patch.dateWindowEnd !== undefined) {
      this.fitted = true;
      this.version += 1;
      return;
    }
    if (patch.collapsedNodeIds !== undefined) {
      // Collapsing changes which rows are visible, not the time window.
      this.version += 1;
    }
  }

  snapshot(): GanttExportSessionSnapshot {
    return Object.freeze({
      active: this.active,
      projectId: this.projectId,
      sessionId: this.sessionId,
      version: this.version,
      fitted: this.fitted,
    });
  }

  /** True only while every field still matches the captured snapshot. */
  matches(expected: GanttExportSessionSnapshot): boolean {
    return this.active === expected.active
      && this.projectId === expected.projectId
      && this.sessionId === expected.sessionId
      && this.version === expected.version
      && this.fitted === expected.fitted;
  }
}

export interface CaptureGanttExportFieldsInput {
  readonly projectId: string;
  /** False when the export is invoked from another view but still needs the Gantt lane. */
  readonly requireActiveSession: boolean;
  readonly session: GanttExportSessionTracker;
  readonly flushAndSettle: () => Promise<FlushSettleResult>;
  readonly readFields: () => Promise<ViewStateFields>;
}

export type CaptureGanttExportFieldsResult =
  | Readonly<{
    ok: true;
    fields: GanttExportFields;
    fitted: boolean;
    sessionSnapshot: GanttExportSessionSnapshot;
  }>
  | Readonly<{
    ok: false;
    reason: 'SessionChanged' | 'FlushFailed' | 'ReadFailed';
    cause: string;
  }>;

const SESSION_CHANGED_CAUSE = 'The Gantt view changed while preparing the export.';
const READ_FAILED_CAUSE = 'Failed to read Gantt view state.';

function sessionChanged(): CaptureGanttExportFieldsResult {
  return Object.freeze({
    ok: false as const,
    reason: 'SessionChanged' as const,
    cause: SESSION_CHANGED_CAUSE,
  });
}

/**
 * A rejected view-state read (e.g. the repository query failing) becomes a typed
 * capture failure, so the fire-and-forget export handlers report
 * `Export blocked: <cause>` instead of an unhandled rejection.
 */
function readFailed(err: unknown): CaptureGanttExportFieldsResult {
  const message = err instanceof Error ? err.message.trim() : '';
  return Object.freeze({
    ok: false as const,
    reason: 'ReadFailed' as const,
    cause: message.length > 0 ? message : READ_FAILED_CAUSE,
  });
}

/**
 * Captures the Gantt fields and `fitted` flag from one session version, after
 * the pending write has actually landed.
 *
 * The flush comes first so the read cannot pair a live `fitted` with older
 * bounds/granularity, and the session is re-checked on both sides of the read so
 * a scale change, manual edit, collapse toggle, or Gantt remount during either
 * await cancels the capture rather than exporting a mixed window.
 */
export async function captureGanttExportFields(
  input: CaptureGanttExportFieldsInput,
): Promise<CaptureGanttExportFieldsResult> {
  const initial = input.session.snapshot();
  if (input.requireActiveSession && (!initial.active || initial.projectId !== input.projectId)) {
    return sessionChanged();
  }

  const flushResult = await input.flushAndSettle();
  if (!flushResult.ok) {
    return Object.freeze({ ok: false as const, reason: 'FlushFailed' as const, cause: flushResult.cause });
  }
  if (!input.session.matches(initial)) return sessionChanged();

  let fields: ViewStateFields;
  try {
    fields = await input.readFields();
  } catch (err) {
    return readFailed(err);
  }
  if (!input.session.matches(initial)) return sessionChanged();

  return Object.freeze({
    ok: true as const,
    fields: Object.freeze({
      dateWindowStart: fields.dateWindowStart,
      dateWindowEnd: fields.dateWindowEnd,
      granularity: fields.granularity,
      collapsedNodeIds: Object.freeze([...fields.collapsedNodeIds]),
    }),
    // Another view's export takes the Gantt lane as a viewer, not as the
    // session the user is looking at: it always shows the horizon ruler.
    fitted: input.requireActiveSession ? initial.fitted : false,
    sessionSnapshot: initial,
  });
}
