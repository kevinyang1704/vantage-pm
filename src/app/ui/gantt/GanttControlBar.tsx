/**
 * Gantt control bar component (Story 7.2, FR-44, FR-49, AD-10, EXPERIENCE.md).
 *
 * Controls visible timeline bounds, granularity, and reports explicit undated exclusions.
 */

import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { PHONE_MEDIA_QUERY } from '../../../adapters/ui/shell/responsive';
import type { GanttGranularity, GanttExcludedItem, GanttExcludedThemeGroup } from '../../../contracts/gantt';
import { formatNodeTypeLabel } from '../../../domain/tree/node-type.policy';
import './GanttControlBar.css';

/** Layout effect in the browser, `useEffect` in Node SSR (`renderToString` warns on `useLayoutEffect`). */
const useIsoLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export type GanttExclusionPopoverKind = 'undated' | 'out-of-window';

export const toggleExclusionPopoverKind = (current: GanttExclusionPopoverKind | null, clicked: GanttExclusionPopoverKind): GanttExclusionPopoverKind | null => (current === clicked ? null : clicked);

/** Escape dismisses unless a control handled it or a modal dialog owns Escape. */
export const shouldDismissExclusionOnEscape = (defaultPrevented: boolean, hasOpenModalDialog: boolean): boolean => !defaultPrevented && !hasOpenModalDialog;

export interface ExclusionFocusFallbackTargets { readonly trigger: HTMLElement | null; readonly originatingKind: GanttExclusionPopoverKind | null; readonly outOfWindowBadge: HTMLElement | null; readonly undatedBadge: HTMLElement | null; }

/** Focus home when the dialog's item vanished: trigger, else its badge, else undated badge. */
export function resolveExclusionFocusFallback(t: ExclusionFocusFallbackTargets): HTMLElement | null {
  const live = (el: HTMLElement | null): HTMLElement | null => (el?.isConnected ? el : null);
  return live(t.trigger) ?? (t.originatingKind === 'out-of-window' ? live(t.outOfWindowBadge) : null) ?? live(t.undatedBadge);
}

/* ── Desktop panel bounds: stay inside `.pm-gantt-view` (`overflow: hidden`) or, when its interior is shorter than the header, the visual viewport. */
export const GANTT_EXCLUSION_POPOVER_MAX_HEIGHT_PX = 420;
export const GANTT_EXCLUSION_POPOVER_BOTTOM_INSET_PX = 8;
export const GANTT_EXCLUSION_POPOVER_MIN_USABLE_HEIGHT_PX = 140;
export type DesktopExclusionPopoverBounds = Readonly<{ barTop: number; belowTop: number; containerTop: number | null; containerBottom: number | null; viewportTop: number; viewportBottom: number; bottomInset?: number }>;
export type DesktopExclusionPopoverLayout = Readonly<{ placement: 'below' | 'container' | 'viewport'; topPx: number | null; maxHeightPx: number }>;
const capPopoverHeight = (px: number): number => Math.min(GANTT_EXCLUSION_POPOVER_MAX_HEIGHT_PX, Math.max(0, px));
const popoverLayout = (placement: 'below' | 'container' | 'viewport', topPx: number | null, maxHeightPx: number): DesktopExclusionPopoverLayout => Object.freeze({ placement, topPx, maxHeightPx });

/** Below-bar while that space is usable, inside the container when it has more room, pinned to the visual viewport when the container is too short; unusable geometry keeps the below-bar default, which CSS bounds by `--pm-vv-height`. */
export function computeDesktopExclusionPopoverLayout(bounds: DesktopExclusionPopoverBounds): DesktopExclusionPopoverLayout {
  const { barTop, belowTop, containerTop, containerBottom, viewportTop, viewportBottom } = bounds;
  const inset = bounds.bottomInset ?? GANTT_EXCLUSION_POPOVER_BOTTOM_INSET_PX, hasContainer = containerTop !== null && containerBottom !== null;
  // A half-measured container is not trustworthy; neither is a non-finite one.
  const edges = [inset, barTop, belowTop, viewportTop, viewportBottom, hasContainer ? containerTop : 0, hasContainer ? containerBottom : 0];
  if (inset < 0 || !edges.every(Number.isFinite) || (!hasContainer && (containerTop !== null || containerBottom !== null))) return popoverLayout('below', null, GANTT_EXCLUSION_POPOVER_MAX_HEIGHT_PX);
  const vTop = viewportTop + inset, vBottom = viewportBottom - inset, cTop = (hasContainer ? Math.max(containerTop, viewportTop) : viewportTop) + inset, cBottom = (hasContainer ? Math.min(containerBottom, viewportBottom) : viewportBottom) - inset;
  const space = (top: number, bottom: number): number => Math.max(0, Math.floor(bottom - top));
  // `belowTop` must clear the upper clip: a panned visual viewport can push `cTop` past the bar's floor.
  const below = belowTop >= cTop ? space(belowTop, cBottom) : 0, inContainer = space(cTop, cBottom), inViewport = space(vTop, vBottom);
  if (below >= GANTT_EXCLUSION_POPOVER_MIN_USABLE_HEIGHT_PX) return popoverLayout('below', null, capPopoverHeight(below));
  // The container cannot hold a usable panel but the viewport can: leave the clipping box entirely.
  if (hasContainer && inContainer < GANTT_EXCLUSION_POPOVER_MIN_USABLE_HEIGHT_PX && inViewport > inContainer) { const topPx = Math.ceil(Math.max(vTop, Math.min(belowTop, vBottom - capPopoverHeight(inViewport)))); return popoverLayout('viewport', topPx, capPopoverHeight(Math.floor(vBottom - topPx))); }
  // Reposition upward inside the container: `topPx` is relative to the bar.
  if (inContainer > below) { const topPx = Math.ceil(Math.max(cTop, Math.min(belowTop, cBottom - capPopoverHeight(inContainer))) - barTop); return popoverLayout('container', topPx, capPopoverHeight(Math.floor(cBottom - (barTop + topPx)))); }
  return popoverLayout('below', null, capPopoverHeight(below));
}

/** Live geometry; `null` on the phone breakpoint, where the stylesheet pins the panel as a bottom sheet. */
export function measureDesktopExclusionPopoverLayout(popoverEl: HTMLElement, barEl: HTMLElement | null, win: Window = window): DesktopExclusionPopoverLayout | null {
  // Without `matchMedia`, the phone sheet is recognized by its fixed position; hide desktop viewport placement while reading it.
  const viewportPlaced = typeof win.matchMedia !== 'function' && popoverEl.getAttribute('data-desktop-placement') === 'viewport';
  if (viewportPlaced) popoverEl.removeAttribute('data-desktop-placement');
  try { if (typeof win.matchMedia === 'function' ? win.matchMedia(PHONE_MEDIA_QUERY).matches : win.getComputedStyle(popoverEl).position === 'fixed') return null; } finally { if (viewportPlaced) popoverEl.setAttribute('data-desktop-placement', 'viewport'); }
  const barRect = barEl?.getBoundingClientRect() ?? null, vv = win.visualViewport, panelTop = popoverEl.getBoundingClientRect().top;
  const containerRect = (barEl ?? popoverEl).closest('.pm-gantt-view')?.getBoundingClientRect() ?? null;
  // Always measured from the bar, never the panel: shifting the panel upward must not move the next baseline.
  return computeDesktopExclusionPopoverLayout({ barTop: barRect ? barRect.top : panelTop, belowTop: barRect ? barRect.bottom + GANTT_EXCLUSION_POPOVER_BOTTOM_INSET_PX : panelTop,
    containerTop: containerRect ? containerRect.top : null, containerBottom: containerRect ? containerRect.bottom : null,
    viewportTop: vv ? Math.max(0, vv.offsetTop) : 0, viewportBottom: vv ? Math.min(win.innerHeight, vv.offsetTop + vv.height) : win.innerHeight });
}

/** Publishes the bounds as custom properties/attributes across resizes, bar wrapping, visual-viewport changes and the phone breakpoint; the cleanup detaches everything it created. */
export function observeDesktopExclusionPopoverLayout(popoverEl: HTMLElement, barEl: HTMLElement | null, win: Window = window): () => void {
  const clear = (): void => { popoverEl.style.removeProperty('--pm-gantt-popover-max-height'); popoverEl.style.removeProperty('--pm-gantt-popover-top'); popoverEl.removeAttribute('data-desktop-placement'); popoverEl.removeAttribute('data-desktop-compact'); };
  const flag = (attr: string, on: boolean, value: string): void => { if (on) popoverEl.setAttribute(attr, value); else popoverEl.removeAttribute(attr); };
  const sync = (): void => {
    const layout = measureDesktopExclusionPopoverLayout(popoverEl, barEl, win);
    if (layout === null) { clear(); return; }
    popoverEl.style.setProperty('--pm-gantt-popover-max-height', `${layout.maxHeightPx}px`);
    if (layout.topPx === null) popoverEl.style.removeProperty('--pm-gantt-popover-top'); else popoverEl.style.setProperty('--pm-gantt-popover-top', `${layout.topPx}px`);
    flag('data-desktop-placement', layout.placement === 'viewport', 'viewport');
    flag('data-desktop-compact', layout.maxHeightPx < GANTT_EXCLUSION_POPOVER_MIN_USABLE_HEIGHT_PX, 'true'); // whole panel scrolls so the last item stays reachable
  };
  sync();
  const observerCtor = (win as Window & { ResizeObserver?: typeof ResizeObserver }).ResizeObserver ?? (typeof ResizeObserver === 'undefined' ? undefined : ResizeObserver);
  const observer = observerCtor ? new observerCtor(() => sync()) : null;
  const containerEl = (barEl ?? popoverEl).closest('.pm-gantt-view');
  for (const el of [barEl, containerEl]) if (el) observer?.observe(el);
  const onChange = (): void => sync(), bound: [EventTarget, string][] = [[win, 'resize'], [win, 'orientationchange']];
  const mql = typeof win.matchMedia === 'function' ? win.matchMedia(PHONE_MEDIA_QUERY) : null;
  if (mql) bound.push([mql, 'change']);
  if (win.visualViewport) bound.push([win.visualViewport, 'resize'], [win.visualViewport, 'scroll']);
  if (containerEl) bound.push([containerEl, 'scroll']); // a scrolling `.pm-gantt-view--empty` moves the bar under the panel
  for (const [target, type] of bound) target.addEventListener(type, onChange);
  return () => { for (const [target, type] of bound) target.removeEventListener(type, onChange); observer?.disconnect(); clear(); };
}

export interface GanttControlBarProps {
  readonly dateWindowStart: string;
  readonly dateWindowEnd: string;
  readonly granularity: GanttGranularity;
  /** The timeline is zoomed to fit (Fit), so no fixed scale is selected. */
  readonly fitted?: boolean;
  readonly undatedCount: number;
  readonly outOfWindowCount?: number;
  readonly onChangeWindow: (patch: {
    dateWindowStart?: string;
    dateWindowEnd?: string;
    granularity?: GanttGranularity;
  }) => void;
  readonly onResetToProjectSpan?: () => void;
  readonly undatedGroups?: readonly GanttExcludedThemeGroup[]; readonly outOfWindowGroups?: readonly GanttExcludedThemeGroup[]; readonly focusedNodeId?: string | null;
  /** Controlled open disclosure; omit to let the bar manage its own state. */
  readonly openExclusionKind?: GanttExclusionPopoverKind | null; readonly onToggleExclusionKind?: (kind: GanttExclusionPopoverKind) => void;
  readonly onSelectExcludedItem?: (item: GanttExcludedItem) => void; readonly onScheduleExcludedItem?: (item: GanttExcludedItem, trigger?: HTMLElement | null) => void;
  readonly onJumpToOutline?: (nodeId: string) => void; readonly undatedBadgeRef?: React.MutableRefObject<HTMLButtonElement | null>; readonly outOfWindowBadgeRef?: React.MutableRefObject<HTMLButtonElement | null>;
}

export interface GanttControlBarViewProps extends GanttControlBarProps {
  readonly activeExclusionKind: GanttExclusionPopoverKind | null; readonly onToggleKind: (kind: GanttExclusionPopoverKind) => void; readonly onDismissExclusion: () => void;
  readonly rightRef?: React.MutableRefObject<HTMLDivElement | null>; readonly barRef?: React.MutableRefObject<HTMLDivElement | null>; readonly popoverRef?: React.MutableRefObject<HTMLDivElement | null>;
}

const POPOVER_ID = 'pm-gantt-exclusion-popover';

/** Hook-free presentational bar, so tests can drive the real click handlers. */
export function GanttControlBarView({
  dateWindowStart, dateWindowEnd, granularity, fitted = false, undatedCount, outOfWindowCount = 0, onChangeWindow, onResetToProjectSpan, undatedGroups = [], outOfWindowGroups = [], focusedNodeId = null,
  activeExclusionKind, onToggleKind, onDismissExclusion, onSelectExcludedItem, onScheduleExcludedItem, onJumpToOutline, undatedBadgeRef, outOfWindowBadgeRef, rightRef, barRef, popoverRef,
}: GanttControlBarViewProps): React.JSX.Element {
  const granularities: readonly GanttGranularity[] = ['week', 'month', 'quarter'];
  const isUndated = activeExclusionKind === 'undated';
  const groups = isUndated ? undatedGroups : outOfWindowGroups;

  return (
    <div
      ref={barRef}
      role="toolbar"
      aria-label="Gantt Timeline Controls"
      className="pm-gantt-control-bar"
    >
      {/* Left section: Granularity Segmented Control */}
      <div className="pm-gantt-control-bar__left">
        <span className="pm-gantt-control-bar__scale-label">Scale:</span>
        <div
          role="group"
          aria-label="Timeline Granularity"
          className="pm-gantt-control-bar__group"
        >
          {granularities.map((g) => {
            const isSelected = !fitted && granularity === g;
            return (
              <button
                key={g}
                type="button"
                aria-pressed={isSelected}
                title={`Show ${g === 'week' ? '12 weeks' : g === 'month' ? '6 months' : '4 quarters'} across the timeline`}
                onClick={() => onChangeWindow({ granularity: g })}
                className={`pm-gantt-control-bar__seg-btn ${isSelected ? 'pm-gantt-control-bar__seg-btn--selected' : ''}`}
              >
                {g}
              </button>
            );
          })}
        </div>

        {/* Date Window Controls */}
        <div className="pm-gantt-control-bar__date-controls">
          <input
            type="date"
            aria-label="Timeline Start Date"
            value={dateWindowStart}
            onChange={(e) => {
              if (e.target.value && e.target.value <= dateWindowEnd) {
                onChangeWindow({ dateWindowStart: e.target.value });
              }
            }}
            className="pm-gantt-control-bar__date-input"
          />
          <span aria-hidden="true">–</span>
          <input
            type="date"
            aria-label="Timeline End Date"
            value={dateWindowEnd}
            onChange={(e) => {
              if (e.target.value && e.target.value >= dateWindowStart) {
                onChangeWindow({ dateWindowEnd: e.target.value });
              }
            }}
            className="pm-gantt-control-bar__date-input"
          />
          {onResetToProjectSpan && (
            <button
              type="button"
              onClick={onResetToProjectSpan}
              title="Show the whole project span"
              aria-pressed={fitted}
              className={`pm-gantt-control-bar__fit-btn${fitted ? ' pm-gantt-control-bar__fit-btn--active' : ''}`}
            >
              Fit
            </button>
          )}
        </div>
      </div>

      {/* Right section: Exclusion Indicators */}
      <div ref={rightRef} className="pm-gantt-control-bar__right">
        {/* Explicit Undated Exclusion Badge (FR-49) */}
        <button type="button" ref={undatedBadgeRef} data-testid="gantt-badge-undated" onClick={() => onToggleKind('undated')} aria-expanded={isUndated} aria-controls={POPOVER_ID}
          title={`${undatedCount} items have no scheduling dates and are excluded from the timeline`} className="pm-gantt-control-bar__badge pm-gantt-control-bar__badge--undated">
          <span className="pm-gantt-control-bar__badge-count">{undatedCount}</span> undated · excluded
        </button>

        {/* Out of Window Indicator */}
        {outOfWindowCount > 0 && (
          <button type="button" ref={outOfWindowBadgeRef} data-testid="gantt-badge-out-of-window" onClick={() => onToggleKind('out-of-window')} aria-expanded={activeExclusionKind === 'out-of-window'} aria-controls={POPOVER_ID}
            title={`${outOfWindowCount} dated items fall outside the selected timeline window`} className="pm-gantt-control-bar__badge pm-gantt-control-bar__badge--out-of-window">
            <span className="pm-gantt-control-bar__badge-count">{outOfWindowCount}</span> outside window
          </button>
        )}

        {/* Non-modal disclosure: no scrim, no `aria-modal` — the timeline stays usable. */}
        {activeExclusionKind !== null && (
          <div id={POPOVER_ID} ref={popoverRef} role="region" className="pm-gantt-exclusion-popover"
            aria-label={isUndated ? `Undated items excluded from the timeline (${undatedCount})` : `Dated items outside the timeline window (${outOfWindowCount})`}>
            <div className="pm-gantt-exclusion-popover__header">
              <h2 className="pm-gantt-exclusion-popover__title">{isUndated ? `Undated items (${undatedCount})` : `Outside window (${outOfWindowCount})`}</h2>
              <button type="button" data-testid="gantt-exclusion-close" aria-label="Close excluded items list" onClick={onDismissExclusion} className="pm-gantt-exclusion-popover__close">✕</button>
            </div>
            <div className="pm-gantt-exclusion-popover__body">
              {groups.length === 0 ? (<p className="pm-gantt-exclusion-popover__empty">{isUndated ? 'Every item in this project has scheduling dates.' : 'Every dated item falls inside the selected window.'}</p>) : groups.map((group) => (
                <section key={group.themeId ?? '__ungrouped'} className="pm-gantt-exclusion-popover__group">
                  <h3 className="pm-gantt-exclusion-popover__theme">{group.themeTitle}</h3>
                  <ul className="pm-gantt-exclusion-popover__list">
                    {group.items.map((item) => {
                      const isFocused = focusedNodeId === item.nodeId, hasDates = item.startDate !== null && item.endDate !== null;
                      return (
                        <li key={item.nodeId} data-node-id={item.nodeId} className="pm-gantt-exclusion-popover__item">
                          <button type="button" data-testid={`gantt-excluded-item-${item.nodeId}`} aria-current={isFocused ? 'true' : undefined} className="pm-gantt-exclusion-popover__item-btn"
                            onClick={(e) => { onSelectExcludedItem?.(item); if (isFocused) onScheduleExcludedItem?.(item, e?.currentTarget ?? null); }}>
                            <span className="pm-gantt-exclusion-popover__item-title">{item.title || 'Untitled'}</span>{item.nodeType && <span className="pm-gantt-exclusion-popover__item-type">{formatNodeTypeLabel(item.nodeType)}</span>}{hasDates && <span className="pm-gantt-exclusion-popover__item-dates">{item.startDate} – {item.endDate}</span>}
                          </button>
                          <div className="pm-gantt-exclusion-popover__actions">
                            <button type="button" data-testid={`gantt-excluded-schedule-${item.nodeId}`} className="pm-gantt-exclusion-popover__action" onClick={(e) => { onSelectExcludedItem?.(item); onScheduleExcludedItem?.(item, e?.currentTarget ?? null); }}>{hasDates ? 'Edit dates' : 'Schedule'}</button>
                            {onJumpToOutline && <button type="button" data-testid={`gantt-excluded-outline-${item.nodeId}`} className="pm-gantt-exclusion-popover__action" onClick={() => onJumpToOutline(item.nodeId)}>Outline</button>}
                          </div>
                        </li>
                      );
                    })}
                  </ul></section>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export function GanttControlBar({ openExclusionKind, onToggleExclusionKind, ...rest }: GanttControlBarProps): React.JSX.Element {
  const isControlled = openExclusionKind !== undefined, [uncontrolledKind, setUncontrolledKind] = useState<GanttExclusionPopoverKind | null>(null);
  const activeKind = isControlled ? (openExclusionKind ?? null) : uncontrolledKind;
  const rightRef = useRef<HTMLDivElement | null>(null), barRef = useRef<HTMLDivElement | null>(null), popoverRef = useRef<HTMLDivElement | null>(null);
  const onToggleRef = useRef(onToggleExclusionKind); onToggleRef.current = onToggleExclusionKind;
  const toggleKind = (kind: GanttExclusionPopoverKind): void => { onToggleRef.current?.(kind); if (!isControlled) setUncontrolledKind((current) => toggleExclusionPopoverKind(current, kind)); };

  // Escape (unless a modal owns it) and pointer presses outside the bar / date dialog close it.
  useEffect(() => {
    if (activeKind === null) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && shouldDismissExclusionOnEscape(event.defaultPrevented, document.querySelector('[role="dialog"][aria-modal="true"]') !== null)) toggleKind(activeKind);
    };
    const onPointerDown = ({ target }: PointerEvent): void => {
      if (!(target instanceof Node) || rightRef.current?.contains(target) || (target instanceof Element && target.closest('.pm-gantt-dialog-overlay'))) return;
      toggleKind(activeKind);
    };
    window.addEventListener('keydown', onKeyDown); document.addEventListener('pointerdown', onPointerDown);
    return () => { window.removeEventListener('keydown', onKeyDown); document.removeEventListener('pointerdown', onPointerDown); };
  }, [activeKind, isControlled]);

  // Empty <-> populated toggles the empty-state padding and the Fit button: re-measure pre-paint, without resubscribing on a fresh callback identity.
  const hasResetToProjectSpan = rest.onResetToProjectSpan !== undefined;
  useIsoLayoutEffect(() => {   // desktop panel bounds follow live geometry; the phone sheet is stylesheet-only
    const popoverEl = popoverRef.current;
    return activeKind === null || popoverEl === null ? undefined : observeDesktopExclusionPopoverLayout(popoverEl, barRef.current);
  }, [activeKind, rest.undatedCount, rest.outOfWindowCount, hasResetToProjectSpan]);

  return (<GanttControlBarView {...rest} activeExclusionKind={activeKind} onToggleKind={toggleKind} rightRef={rightRef} barRef={barRef} popoverRef={popoverRef}
    onDismissExclusion={() => { if (activeKind !== null) toggleKind(activeKind); }} />);
}
