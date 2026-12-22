import { useEffect, useRef, useState } from 'react';
import type {
  WorkspaceAcceptanceCriteriaCounts,
  WorkspaceOverviewProjection,
  WorkspacePoints,
  WorkspaceProjectRow,
  WorkspaceThemeRow,
} from '../../../contracts/workspace-overview';
import { formatAcceptanceCriteriaReadiness } from '../../../application/forecast/sprint-board-projection';
import { DeleteProjectDialog } from './delete-project-dialog';
import { CoherenceChips } from './coherence-chips';
import { encodeCoherenceChips } from './coherence.encoding';
import { ThemeDetailsToggle, ThemeDetailsPanel } from './theme-details';
import {
  PHONE_TIMELINE_AXIS_MAX_TICKS,
  ThemeTimelineAxis,
  ThemeTimelineLane,
} from './theme-timeline';
import { deliveryBuckets, deliveryCountPhrase } from './delivery-status';
import { useLocalToday } from './use-local-today';
import { useShellMode } from '../shell/responsive';
import { EmptyStepsFigure } from './empty-steps-figure';
import {
  classifyTimelineSpan,
  computeTimelineDomain,
  type TimelineDomain,
} from '../../../application/workspace/workspace-overview-timeline';
import { itemCountPhrase, riskCountPhrase } from '../vocabulary';
import { Fragment } from 'react';
import './workspace-overview.css';

export interface WorkspaceOverviewProps {
  overview: WorkspaceOverviewProjection;
  /**
   * App-level status/refusal copy (Epic 17). The overview has no StatusLine,
   * so refusals and confirmations are surfaced here.
   */
  statusMessage?: string | null;
  pendingRenameProjectId?: string | null;
  onPendingRenameConsumed?: () => void;
  onCreateProject: (name: string) => void;
  /**
   * Adds a fresh fictional demo project. Offered in the empty workspace only
   * where the side nav offers it too (the demo-eligible web build).
   */
  onAddDemoProject?: () => void;
  /** True while a demo project is being prepared; the button waits. */
  demoProjectBusy?: boolean;
  onRenameProject: (projectId: string, name: string) => void;
  onDeleteProject: (projectId: string) => void;
  onOpenTheme: (projectId: string, themeId: string) => void;
  /**
   * Open a specific project in the full Gantt through the guarded project/view
   * route (AC 24.2-5). Never falls back to Outline or the previously selected
   * project's Gantt.
   */
  onOpenGantt: (projectId: string) => void;
  /**
   * Open one Feature in the Outline through the same guarded project/view
   * route, switching active project selection when the Feature belongs to a
   * non-active project (FP-06230a88). The overview stays read-only: opening a
   * Feature reads, never writes.
   */
  onOpenFeature: (projectId: string, featureId: string) => void;
  /** Injected local calendar date for deterministic runs (tests). */
  todayIso?: string | null;
}

function featureCountPhrase(count: number): string {
  return `${count} ${count === 1 ? 'feature' : 'features'}`;
}

/** Non-zero status buckets as an accessible phrase, e.g. `2 Not started · 1 Delivered`. */
function statusPhrase(statusCounts: WorkspaceProjectRow['statusCounts']): string {
  const parts = deliveryBuckets(statusCounts).map(deliveryCountPhrase);
  return parts.length > 0 ? parts.join(' · ') : 'No features yet';
}

function pointsPhrase(points: WorkspacePoints): string {
  return `${points.done} of ${points.total} points done`;
}

/**
 * Acceptance-criteria readiness on a project card or theme row. The visible
 * abbreviation (`2/4 AC`) is hidden from assistive tech and paired with the
 * spoken phrase, so a screen reader announces the full sentence once; `title`
 * carries the same phrase for a pointer. Both are read-only derived counts.
 */
function AcceptanceCriteriaBadge({
  count,
  className,
}: {
  count: WorkspaceAcceptanceCriteriaCounts;
  className?: string;
}): React.ReactElement {
  const ac = formatAcceptanceCriteriaReadiness(count);
  return (
    <span
      className={['pm-workspace-ac', `pm-workspace-ac--${ac.state}`, className]
        .filter(Boolean)
        .join(' ')}
      title={ac.ariaLabel}
    >
      <span className={ac.state === 'none' ? undefined : 'pm-fig'} aria-hidden="true">
        {ac.label}
      </span>
      <span className="pm-workspace-sr-only">{ac.ariaLabel}</span>
    </span>
  );
}

function ProjectDeliverySummary({ project }: { project: WorkspaceProjectRow }): React.ReactElement {
  return (
    <p className="pm-project-card-summary">
      <span className="pm-project-card-count">
        <span className="pm-fig">{project.nodeCount}</span> {project.nodeCount === 1 ? 'item' : 'items'}
      </span>
      <span className="pm-project-card-count">
        <span className="pm-fig">{project.featureCount}</span> {project.featureCount === 1 ? 'feature' : 'features'}
      </span>
      <span className="pm-project-card-count pm-project-card-count--delivered">
        <strong className="pm-fig">{project.statusCounts.delivered}</strong> delivered
      </span>
      {project.points.total > 0 && (
        <span className="pm-project-card-count" aria-label={pointsPhrase(project.points)}>
          <span className="pm-fig">{project.points.done}</span> of{' '}
          <span className="pm-fig">{project.points.total}</span> points done
        </span>
      )}
      <AcceptanceCriteriaBadge
        count={project.acceptanceCriteria}
        className="pm-project-card-count pm-project-card-count--ac"
      />
      {project.openFindingCount > 0 ? (
        <span className="pm-flag-count-chip pm-flag-count-chip--has-flags">
          {riskCountPhrase(project.openFindingCount)}
        </span>
      ) : (
        <span className="pm-flag-count-chip pm-flag-count-chip--no-flags">
          {riskCountPhrase(0)}
        </span>
      )}
      {project.unattributedFeatureCount > 0 && (
        <span className="pm-project-card-count pm-project-card-count--unattributed">
          {featureCountPhrase(project.unattributedFeatureCount)} without a theme
        </span>
      )}
    </p>
  );
}

type SortKey = 'theme' | 'weight' | 'status' | 'points' | 'window' | 'risk';
type SortState = Readonly<{ key: SortKey; direction: 'ascending' | 'descending' }> | null;

type ThemeColumn =
  | { readonly id: SortKey; readonly sortable: true; readonly label: string; readonly className: string }
  | { readonly id: 'criteria'; readonly sortable: false; readonly label: string; readonly className: string };

/**
 * Column definitions in display order. `criteria` is a read-only derived figure
 * with nothing to order by, so it is rendered as a plain header cell while the
 * other columns keep their sort button (SortKey and `sortThemes` unchanged).
 */
const THEME_COLUMNS: readonly ThemeColumn[] = [
  { id: 'theme', sortable: true, label: 'Theme', className: 'pm-theme-col--name' },
  { id: 'weight', sortable: true, label: 'Weight', className: 'pm-theme-col--weight' },
  { id: 'status', sortable: true, label: 'Feature status', className: 'pm-theme-col--status' },
  { id: 'points', sortable: true, label: 'Points', className: 'pm-theme-col--points' },
  { id: 'criteria', sortable: false, label: 'Criteria', className: 'pm-theme-col--criteria' },
  { id: 'window', sortable: true, label: 'Planned window', className: 'pm-theme-col--timeline' },
  { id: 'risk', sortable: true, label: 'Risk', className: 'pm-theme-col--risk' },
];

/** Sort value for a theme row; `null` always sorts last whatever the direction. */
function sortValue(theme: WorkspaceThemeRow, key: SortKey): string | number | null {
  switch (key) {
    case 'theme':
      return theme.themeName.toLocaleLowerCase();
    case 'weight':
      return theme.strategyShare;
    case 'status':
      return theme.featureCount > 0 ? theme.statusCounts.delivered / theme.featureCount : null;
    case 'points':
      return theme.points.total > 0 ? theme.points.done / theme.points.total : null;
    case 'window':
      return theme.spanStartDate;
    case 'risk':
      return theme.openFindingCount;
  }
}

export function sortThemes(themes: readonly WorkspaceThemeRow[], sort: SortState): readonly WorkspaceThemeRow[] {
  if (sort === null) return themes;
  const sign = sort.direction === 'ascending' ? 1 : -1;
  return [...themes].sort((a, b) => {
    const va = sortValue(a, sort.key);
    const vb = sortValue(b, sort.key);
    if (va === null && vb === null) return 0;
    if (va === null) return 1;
    if (vb === null) return -1;
    if (va < vb) return -sign;
    if (va > vb) return sign;
    return 0;
  });
}

function SortIcon({ direction }: { direction: 'ascending' | 'descending' | 'none' }): React.ReactElement {
  return (
    <svg className="pm-theme-sort__icon" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {direction === 'ascending' && <path d="M3 7.5 6 4.5l3 3" />}
      {direction === 'descending' && <path d="M3 4.5 6 7.5l3-3" />}
      {direction === 'none' && <path d="M3.5 5 6 2.5 8.5 5M3.5 7 6 9.5 8.5 7" />}
    </svg>
  );
}

export function WorkspaceOverview({
  overview,
  statusMessage,
  pendingRenameProjectId,
  onPendingRenameConsumed,
  onCreateProject,
  onAddDemoProject,
  demoProjectBusy = false,
  onRenameProject,
  onDeleteProject,
  onOpenTheme,
  onOpenGantt,
  onOpenFeature,
  todayIso = null,
}: WorkspaceOverviewProps): React.ReactElement {
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState('');
  // Disclosure state lives only here (in-memory), keyed by projectId/themeId.
  // Never persisted, never a graph write (AC 24.3-3/4).
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  // Column sort is view state only: in memory, shared by every project table,
  // never persisted. `null` keeps the projection's own order.
  const [sort, setSort] = useState<SortState>(null);

  const cycleSort = (key: SortKey): void => {
    setSort((current) => {
      if (current === null || current.key !== key) return { key, direction: 'ascending' };
      if (current.direction === 'ascending') return { key, direction: 'descending' };
      return null;
    });
  };

  const today = useLocalToday({ fixedTodayIso: todayIso });
  // The shared axis is ~250px wide inside a stacked phone card, so the phone
  // layout renders fewer of the projection's ticks (never overlapping text).
  // Desktop keeps the projection's full adaptive set.
  const phone = useShellMode() === 'phone';

  useEffect(() => {
    if (!pendingRenameProjectId) return;
    const target = overview.projects.find((p) => p.projectId === pendingRenameProjectId);
    if (!target) return;
    setEditingId(target.projectId);
    setEditValue(target.projectName);
    onPendingRenameConsumed?.();
  }, [pendingRenameProjectId, overview.projects, onPendingRenameConsumed]);

  // Drop stale disclosure state when a project/theme disappears (AC 24.3-4).
  useEffect(() => {
    const live = new Set<string>();
    for (const project of overview.projects) {
      for (const theme of project.themes) {
        // A theme with no Features has no expansion control, so any retained
        // key would re-open a panel that does not exist (AC 24.3-4).
        if (theme.featureCount > 0) live.add(`${project.projectId}:${theme.themeId}`);
      }
    }
    setExpanded((current) => {
      let changed = false;
      const next = new Set<string>();
      for (const key of current) {
        if (live.has(key)) next.add(key);
        else changed = true;
      }
      return changed ? next : current;
    });
  }, [overview.projects]);

  const pendingDeleteProject = overview.projects.find((p) => p.projectId === pendingDeleteId);

  // Story 25.4 AC 25.4-1/-2: after a project is removed, focus falls to <body>
  // because the deleted card's controls (and the confirm button) unmount. Record
  // the deleted project's identity + index so a surviving neighbour's delete
  // control, or the empty-state action, can take focus once the project is
  // actually gone (the overview can refresh more than once during a delete).
  const pendingFocusRef = useRef<{ projectId: string; index: number } | null>(null);
  const newProjectRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (pending === null) return;
    // Wait until the deleted project is no longer in the list, so a transient
    // intermediate refresh cannot consume the focus target.
    if (overview.projects.some((p) => p.projectId === pending.projectId)) return;
    pendingFocusRef.current = null;

    // `offsetParent` alone is null for position:fixed elements, so use a
    // layout-rect check that also covers hidden ancestors.
    const isVisible = (el: HTMLElement): boolean => el.getClientRects().length > 0;
    const focusables = Array.from(
      document.querySelectorAll<HTMLElement>('.pm-project-card .pm-project-card-delete'),
    ).filter(isVisible);
    if (focusables.length > 0) {
      focusables[Math.min(pending.index, focusables.length - 1)]?.focus();
      return;
    }
    // No cards remain (or none are visible): the empty-state action, else the
    // always-present header action, is the surviving target. Query the empty
    // action directly rather than via a ref shared with the header button,
    // which would win the ref assignment (Story 25.4 AC 25.4-2).
    const emptyAction = document.querySelector<HTMLElement>('.pm-workspace-new-project--empty');
    (emptyAction && isVisible(emptyAction) ? emptyAction : newProjectRef.current)?.focus();
  }, [overview.projects]);

  const startEdit = (project: WorkspaceProjectRow): void => {
    setEditingId(project.projectId);
    setEditValue(project.projectName);
  };

  const confirmEdit = (project: WorkspaceProjectRow): void => {
    const trimmed = editValue.trim();
    if (editingId === project.projectId && trimmed.length > 0 && trimmed !== project.projectName) {
      onRenameProject(project.projectId, trimmed);
    }
    setEditingId(null);
    setEditValue('');
  };

  const handleEditKeyDown = (e: React.KeyboardEvent<HTMLInputElement>, project: WorkspaceProjectRow): void => {
    if (e.key === 'Enter') {
      e.preventDefault();
      confirmEdit(project);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setEditingId(null);
      setEditValue('');
    }
  };

  const toggleTheme = (projectId: string, themeId: string): void => {
    const key = `${projectId}:${themeId}`;
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  return (
    <main className="pm-workspace-overview">
      <header className="pm-workspace-header">
        <h1 className="pm-workspace-title">Workspace</h1>
        <button
          type="button"
          className="pm-workspace-new-project"
          ref={newProjectRef}
          onClick={() => onCreateProject('New Project')}
        >
          New project
        </button>
      </header>

      {statusMessage && (
        <p className="pm-workspace-status" role="status">
          {statusMessage}
        </p>
      )}

      {overview.limitWarning && (
        <div className="pm-workspace-limit-warning" role="status">
          {overview.limitWarning.exceededProjectCount &&
            `This workspace has ${overview.limitWarning.observedProjectCount} projects, above the supported limit of ${overview.limitWarning.supportedProjectCount}.`}
          {overview.limitWarning.overLimitNodeProjects.length > 0 &&
            ` ${overview.limitWarning.overLimitNodeProjects
              .map((p) => `"${p.projectId}" has ${itemCountPhrase(p.nodeCount)}, above ${p.supportedNodeCount}.`)
              .join(' ')}`}
        </div>
      )}

      {overview.projects.length === 0 ? (
        <div className="pm-workspace-empty">
          <EmptyStepsFigure />
          <h2 className="pm-workspace-empty-copy">No projects yet</h2>
          <p className="pm-workspace-empty-action">Create a project to start planning.</p>
          <div className="pm-workspace-empty-buttons">
            <button
              type="button"
              className="pm-workspace-new-project pm-workspace-new-project--empty"
              ref={newProjectRef}
              onClick={() => onCreateProject('New Project')}
            >
              New project
            </button>
            {onAddDemoProject && (
              <button
                type="button"
                className="pm-workspace-new-project pm-workspace-demo-project"
                disabled={demoProjectBusy}
                aria-busy={demoProjectBusy}
                onClick={onAddDemoProject}
              >
                Add demo project
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="pm-workspace-project-grid">
          {overview.projects.map((project) => {
            const isEditing = editingId === project.projectId;
            const hasThemes = project.themes.length > 0;
            const domain: TimelineDomain | null = hasThemes
              ? computeTimelineDomain(
                  project.themes.map((t) => ({
                    spanStartDate: t.spanStartDate,
                    spanEndDate: t.spanEndDate,
                  })),
                )
              : null;
            const axisLabel = domain
              ? `Shared planned timeline for ${project.projectName}, ${domain.start} to ${domain.endInclusive}`
              : `No scheduled themes for ${project.projectName}`;
            const hasScheduledTheme = project.themes.some(
              (t) => classifyTimelineSpan({ spanStartDate: t.spanStartDate, spanEndDate: t.spanEndDate }).kind === 'scheduled',
            );
            const undated = project.themes.filter((t) => {
              const kind = classifyTimelineSpan({ spanStartDate: t.spanStartDate, spanEndDate: t.spanEndDate }).kind;
              return kind === 'not_scheduled' || kind === 'incomplete';
            }).length;
            const invalidCount = project.themes.filter(
              (t) => classifyTimelineSpan({ spanStartDate: t.spanStartDate, spanEndDate: t.spanEndDate }).kind === 'invalid',
            ).length;

            return (
              <article key={project.projectId} className="pm-project-card">
                <header className="pm-project-card-header">
                  <div className="pm-project-card-name-row">
                    {isEditing ? (
                      <input
                        className="pm-project-card-name-input"
                        value={editValue}
                        autoFocus
                        onChange={(e) => setEditValue(e.target.value)}
                        onBlur={() => confirmEdit(project)}
                        onKeyDown={(e) => handleEditKeyDown(e, project)}
                        aria-label="Project name"
                      />
                    ) : (
                      <h2 className="pm-project-card-title">
                        <button
                          type="button"
                          className="pm-project-card-name"
                          title="Rename project"
                          onClick={() => startEdit(project)}
                        >
                          {project.projectName}
                        </button>
                      </h2>
                    )}
                    <button
                      type="button"
                      className="pm-project-card-delete"
                      aria-label={`Delete project ${project.projectName}`}
                      onClick={() => setPendingDeleteId(project.projectId)}
                    >
                      Delete
                    </button>
                  </div>

                  <ProjectDeliverySummary project={project} />

                  <details className="pm-project-card-details">
                    <summary className="pm-project-card-details__summary">Project details</summary>
                    <div className="pm-project-card-details__body">
                      <p className="pm-project-card-details__row">
                        <span className="pm-project-card-details__label">Revision</span>
                        <span className="pm-project-card-details__value">
                          <span className="pm-project-card-revision">v{project.projectRevision}</span>
                          {', '}increments with every change to this project
                        </span>
                      </p>
                      <p className="pm-project-card-details__row">
                        <span className="pm-project-card-details__label">Coverage</span>
                        <span className="pm-project-card-details__value">
                          {Math.round(
                            (project.coverage.weightCoveragePercentage +
                              project.coverage.effortCoveragePercentage +
                              project.coverage.scheduleCoveragePercentage) /
                              3,
                          )}
                          %, the average across themes of complete strategic weight, effort and schedule inputs.
                        </span>
                      </p>
                    </div>
                  </details>
                </header>

                {hasThemes ? (
                  <>
                    <div className="pm-theme-table" role="region" aria-label={`Delivery by theme, ${project.projectName}`} tabIndex={0}>
                      <table className="pm-theme-grid">
                        <caption className="pm-theme-grid__caption">Delivery by theme</caption>
                        <thead>
                          <tr className="pm-theme-row pm-theme-row--header">
                            {THEME_COLUMNS.map((column) => {
                              if (!column.sortable) {
                                return (
                                  <th
                                    key={column.id}
                                    scope="col"
                                    className={`pm-theme-col ${column.className}`}
                                  >
                                    <span className="pm-theme-col__label">{column.label}</span>
                                  </th>
                                );
                              }
                              const direction = sort?.key === column.id ? sort.direction : 'none';
                              return (
                                <th
                                  key={column.id}
                                  scope="col"
                                  className={`pm-theme-col ${column.className}`}
                                  aria-sort={direction}
                                >
                                  <button
                                    type="button"
                                    className="pm-theme-sort"
                                    onClick={() => cycleSort(column.id)}
                                  >
                                    {column.label}
                                    <SortIcon direction={direction} />
                                  </button>
                                  {column.id === 'window' &&
                                    (domain ? (
                                      <ThemeTimelineAxis
                                        domain={domain}
                                        todayIso={today}
                                        label={axisLabel}
                                        maxTicks={phone ? PHONE_TIMELINE_AXIS_MAX_TICKS : undefined}
                                      />
                                    ) : (
                                      <span className="pm-theme-col__timeline-empty">{axisLabel}</span>
                                    ))}
                                </th>
                              );
                            })}
                          </tr>
                        </thead>
                        <tbody>
                          {sortThemes(project.themes, sort).map((theme) => {
                            const spanState = classifyTimelineSpan({
                              spanStartDate: theme.spanStartDate,
                              spanEndDate: theme.spanEndDate,
                            });
                            const buckets = deliveryBuckets(theme.statusCounts);
                            const detailKey = `${project.projectId}:${theme.themeId}`;
                            const isOpen = expanded.has(detailKey);
                            return (
                              <Fragment key={theme.themeId}>
                                <tr className="pm-theme-row" data-theme-id={theme.themeId}>
                                  <th scope="row" className="pm-theme-col pm-theme-col--name">
                                    <button
                                      type="button"
                                      className="pm-theme-name"
                                      onClick={() => onOpenTheme(project.projectId, theme.themeId)}
                                    >
                                      {theme.themeName}
                                    </button>
                                    <span className="pm-theme-meta">
                                      {theme.featureCount === 0 ? 'No features yet' : featureCountPhrase(theme.featureCount)}
                                    </span>
                                    <ThemeDetailsToggle
                                      projectId={project.projectId}
                                      theme={theme}
                                      open={isOpen}
                                      onToggle={toggleTheme}
                                    />
                                  </th>

                                  <td className="pm-theme-col pm-theme-col--weight">
                                    {theme.strategyShare === null ? (
                                      <span className="pm-theme-absent">Not set</span>
                                    ) : (
                                      <span className="pm-fig">{theme.strategyShare}%</span>
                                    )}
                                  </td>

                                  <td className="pm-theme-col pm-theme-col--status">
                                    {theme.featureCount === 0 ? (
                                      <span className="pm-theme-status-empty">No features yet</span>
                                    ) : (
                                      <>
                                        <span
                                          className="pm-theme-distribution"
                                          role="img"
                                          aria-label={statusPhrase(theme.statusCounts)}
                                        >
                                          {buckets.map((bucket) => (
                                            <span
                                              key={bucket.descriptor.value}
                                              className={`pm-theme-distribution__seg pm-theme-distribution__seg--${bucket.descriptor.modifier}`}
                                              style={{ flexGrow: bucket.count }}
                                            />
                                          ))}
                                        </span>
                                        <span className="pm-theme-status-counts">
                                          {buckets.map((bucket) => (
                                            <span key={bucket.descriptor.value} className="pm-theme-status-count">
                                              <span
                                                className={`pm-theme-status-dot pm-theme-status-dot--${bucket.descriptor.modifier}`}
                                                aria-hidden="true"
                                              />
                                              <span className="pm-fig">{bucket.count}</span> {bucket.descriptor.label}
                                            </span>
                                          ))}
                                        </span>
                                      </>
                                    )}
                                  </td>

                                  <td className="pm-theme-col pm-theme-col--points">
                                    {theme.points.total === 0 ? (
                                      <span className="pm-theme-absent">No estimates</span>
                                    ) : (
                                      <span className="pm-theme-points" aria-label={pointsPhrase(theme.points)}>
                                        <span className="pm-fig">{theme.points.done}</span>
                                        <span className="pm-theme-points__of"> of </span>
                                        <span className="pm-fig">{theme.points.total}</span>
                                      </span>
                                    )}
                                  </td>

                                  <td className="pm-theme-col pm-theme-col--criteria">
                                    <AcceptanceCriteriaBadge count={theme.acceptanceCriteria} />
                                  </td>

                                  <td className="pm-theme-col pm-theme-col--timeline">
                                    {domain ? (
                                      <ThemeTimelineLane
                                        domain={domain}
                                        state={spanState}
                                        todayIso={today}
                                        themeName={theme.themeName}
                                      />
                                    ) : (
                                      <span className="pm-theme-timeline-lane__state">
                                        {spanState.kind === 'not_scheduled'
                                          ? 'Not scheduled'
                                          : spanState.kind === 'incomplete'
                                            ? 'Dates incomplete'
                                            : 'Invalid schedule'}
                                      </span>
                                    )}
                                    {spanState.kind === 'scheduled' && domain && (
                                      <button
                                        type="button"
                                        className="pm-theme-timeline-open"
                                        aria-label={`Open the Gantt for ${project.projectName}`}
                                        onClick={() => onOpenGantt(project.projectId)}
                                      >
                                        Open Gantt
                                      </button>
                                    )}
                                  </td>

                                  <td className="pm-theme-col pm-theme-col--risk">
                                    <CoherenceChips chips={encodeCoherenceChips(theme.findingCounts)} />
                                  </td>
                                </tr>
                                {theme.featureCount > 0 && (
                                  <tr className="pm-theme-details-row" hidden={!isOpen}>
                                    <td colSpan={THEME_COLUMNS.length}>
                                      <ThemeDetailsPanel
                                        projectId={project.projectId}
                                        theme={theme}
                                        open={isOpen}
                                        onOpenFeature={onOpenFeature}
                                      />
                                    </td>
                                  </tr>
                                )}
                              </Fragment>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>

                    {undated > 0 && (
                      <p className="pm-theme-absence-note">
                        {undated} theme(s) not fully scheduled
                      </p>
                    )}
                    {invalidCount > 0 && (
                      <p className="pm-theme-absence-note">
                        {invalidCount} theme(s) with an invalid schedule
                      </p>
                    )}
                    {!hasScheduledTheme && (
                      <p className="pm-theme-absence-note">
                        No theme in this project has a complete scheduled span.
                      </p>
                    )}
                  </>
                ) : (
                  <div className="pm-project-card-empty">
                    <span className="pm-absence-text">No themes yet.</span>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}

      {pendingDeleteProject && (
        <DeleteProjectDialog
          projectName={pendingDeleteProject.projectName}
          onConfirm={() => {
            pendingFocusRef.current = {
              projectId: pendingDeleteProject.projectId,
              index: overview.projects.findIndex((p) => p.projectId === pendingDeleteProject.projectId),
            };
            onDeleteProject(pendingDeleteProject.projectId);
            setPendingDeleteId(null);
          }}
          onCancel={() => {
            // A cancelled delete must not leave a stale focus intent that a
            // later unrelated refresh could consume.
            pendingFocusRef.current = null;
            setPendingDeleteId(null);
          }}
        />
      )}
    </main>
  );
}
