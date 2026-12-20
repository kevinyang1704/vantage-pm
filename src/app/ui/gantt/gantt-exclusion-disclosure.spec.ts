/**
 * Gantt exclusion disclosure & quick-schedule workflow (FP-218ac30b, FR-49).
 *
 * Vitest runs in Node without a DOM, so the interactive contract is driven
 * through the hook-free presentational views (`GanttControlBarView` and
 * `GanttDateEditorActions`): each test renders the view, finds the live
 * element by `data-testid`, and invokes its real `onClick` / `onSubmit`
 * handler. The stateful components are asserted through `renderToString`, and
 * the responsive disclosure contract is asserted against the stylesheet.
 */

import { describe, expect, it, vi } from 'vitest';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type { GanttExcludedItem, GanttExcludedThemeGroup } from '../../../contracts/gantt';
import type { Node } from '../../../domain/tree/node.entity';
import { PHONE_BREAKPOINT_PX, PHONE_MEDIA_QUERY } from '../../../adapters/ui/shell/responsive';
import { resolveGanttUndatedGroups } from '../../../application/gantt/gantt-scope';
import { projectGantt } from '../../../application/gantt/gantt.projection';
import { resolveGanttExportScope } from '../../../application/gantt/resolve-gantt-export-scope';
import {
  GanttControlBar,
  GanttControlBarView,
  GANTT_EXCLUSION_POPOVER_MAX_HEIGHT_PX,
  GANTT_EXCLUSION_POPOVER_MIN_USABLE_HEIGHT_PX,
  computeDesktopExclusionPopoverLayout,
  measureDesktopExclusionPopoverLayout,
  observeDesktopExclusionPopoverLayout,
  resolveExclusionFocusFallback,
  shouldDismissExclusionOnEscape,
  toggleExclusionPopoverKind,
  type DesktopExclusionPopoverBounds,
  type GanttControlBarViewProps,
  type GanttExclusionPopoverKind,
} from './GanttControlBar';
import {
  GanttDateEditorActions,
  GanttDateEditorDialog,
  shouldShowClearDates,
  validateGanttScheduleDraft,
} from './GanttDateEditorDialog';
import {
  GanttView,
  buildGanttDateEditorTarget,
  evaluatePendingExclusionFocusRestore,
  isNodeListedInExclusionKind,
  resolveGanttDisclosureStateAfterScopeChange,
  type PendingExclusionFocusRestore,
} from './GanttView';
import {
  executeOutlineJump,
  type FocusTreeRef,
  type PendingOutlineFocusTarget,
  type QueueSettleOutcome,
} from '../../../application/outline/outline-focus';

type Props = Record<string, unknown> & { children?: ReactNode };

/* ── Tree helpers (mirrors src/adapters/ui/export/export-preview-modal.spec.ts) */

function findAll(
  node: ReactNode,
  predicate: (element: ReactElement<Props>) => boolean,
  out: ReactElement<Props>[] = [],
): ReactElement<Props>[] {
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const element = node as ReactElement<Props>;
  if (predicate(element)) out.push(element);
  findAll(element.props.children, predicate, out);
  return out;
}

function findByTestId(node: ReactNode, testId: string): ReactElement<Props> | null {
  return findAll(node, (el) => el.props['data-testid'] === testId)[0] ?? null;
}

function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (isValidElement(node)) return textOf((node.props as Props).children);
  return '';
}

/** Renders the hook-free control bar view into its element tree. */
function renderBarView(overrides?: Partial<GanttControlBarViewProps>): ReactElement<Props> {
  const props: GanttControlBarViewProps = {
    dateWindowStart: '2026-06-01',
    dateWindowEnd: '2026-06-30',
    granularity: 'month',
    undatedCount: 2,
    outOfWindowCount: 1,
    onChangeWindow: vi.fn(),
    activeExclusionKind: null,
    onToggleKind: vi.fn(),
    onDismissExclusion: vi.fn(),
    undatedGroups: [],
    outOfWindowGroups: [],
    ...overrides,
  };
  return GanttControlBarView(props) as ReactElement<Props>;
}

const UNDATED_GROUP: GanttExcludedThemeGroup = Object.freeze({
  themeId: 'theme-1',
  themeTitle: 'Payments',
  items: Object.freeze([
    Object.freeze({
      nodeId: 'feat-undated',
      title: 'Undated Feature',
      nodeType: 'Feature' as const,
      themeId: 'theme-1',
      themeTitle: 'Payments',
      startDate: null,
      endDate: null,
      canClear: false,
    }),
  ]),
});

const OUT_OF_WINDOW_GROUP: GanttExcludedThemeGroup = Object.freeze({
  themeId: 'theme-1',
  themeTitle: 'Payments',
  items: Object.freeze([
    Object.freeze({
      nodeId: 'feat-late',
      title: 'Late Feature',
      nodeType: 'Feature' as const,
      themeId: 'theme-1',
      themeTitle: 'Payments',
      startDate: '2026-11-01',
      endDate: '2026-11-10',
      canClear: true,
    }),
  ]),
});

describe('exclusion disclosure — pure helpers', () => {
  it('toggles a badge open, closes it on a second press, and swaps between badges', () => {
    expect(toggleExclusionPopoverKind(null, 'undated')).toBe('undated');
    expect(toggleExclusionPopoverKind('undated', 'undated')).toBeNull();
    expect(toggleExclusionPopoverKind('undated', 'out-of-window')).toBe('out-of-window');
    expect(toggleExclusionPopoverKind('out-of-window', 'undated')).toBe('undated');
    expect(toggleExclusionPopoverKind('out-of-window', 'out-of-window')).toBeNull();
  });

  it('lets Escape dismiss the disclosure unless a control or modal dialog already owns it', () => {
    expect(shouldDismissExclusionOnEscape(false, false)).toBe(true);
    expect(shouldDismissExclusionOnEscape(true, false)).toBe(false);
    expect(shouldDismissExclusionOnEscape(false, true)).toBe(false);
  });
});

describe('GanttControlBarView — exclusion disclosures', () => {
  it('opens the non-modal undated disclosure when the badge is pressed', () => {
    // A live toggle: the handler really flips the state the view renders from.
    let open: GanttExclusionPopoverKind | null = null;
    const onToggleKind = vi.fn((kind: GanttExclusionPopoverKind) => {
      open = toggleExclusionPopoverKind(open, kind);
    });

    const closed = renderBarView({ onToggleKind });
    const badge = findByTestId(closed, 'gantt-badge-undated');
    expect(badge?.props['aria-expanded']).toBe(false);
    expect(badge?.props['aria-controls']).toBe('pm-gantt-exclusion-popover');
    expect(textOf(closed)).toContain('2 undated · excluded');
    expect(findAll(closed, (el) => el.props.role === 'region')).toHaveLength(0);

    (badge?.props.onClick as () => void)();
    expect(onToggleKind).toHaveBeenCalledWith('undated');
    expect(open).toBe('undated');

    const opened = renderBarView({
      activeExclusionKind: open,
      undatedGroups: [UNDATED_GROUP],
      onToggleKind,
    });
    const region = findAll(opened, (el) => el.props.role === 'region')[0];
    expect(region).toBeDefined();
    expect(region.props.id).toBe('pm-gantt-exclusion-popover');
    // Non-modal: a region, never an aria-modal dialog that blocks the timeline.
    expect(region.props['aria-modal']).toBeUndefined();
    expect(textOf(opened)).toContain('Undated items (2)');
    expect(textOf(opened)).toContain('Payments');
    expect(findByTestId(opened, 'gantt-badge-undated')?.props['aria-expanded']).toBe(true);
  });

  it('names the selected node and exposes schedule + Outline actions per item', () => {
    const onSelectExcludedItem = vi.fn();
    const onScheduleExcludedItem = vi.fn();
    const onJumpToOutline = vi.fn();

    const tree = renderBarView({
      activeExclusionKind: 'undated',
      undatedGroups: [UNDATED_GROUP],
      focusedNodeId: 'feat-undated',
      onSelectExcludedItem,
      onScheduleExcludedItem,
      onJumpToOutline,
    });

    const itemButton = findByTestId(tree, 'gantt-excluded-item-feat-undated');
    expect(textOf(itemButton)).toContain('Undated Feature');
    expect(textOf(itemButton)).toContain('Feature');
    expect(itemButton?.props['aria-current']).toBe('true');

    (itemButton?.props.onClick as () => void)();
    expect(onSelectExcludedItem).toHaveBeenCalledTimes(1);
    expect(onSelectExcludedItem.mock.calls[0][0].nodeId).toBe('feat-undated');
    // Already focused: pressing the row opens the schedule editor too.
    expect(onScheduleExcludedItem).toHaveBeenCalledTimes(1);

    const scheduleButton = findByTestId(tree, 'gantt-excluded-schedule-feat-undated');
    expect(textOf(scheduleButton)).toBe('Schedule');
    (scheduleButton?.props.onClick as () => void)();
    expect(onSelectExcludedItem).toHaveBeenCalledTimes(2);
    expect(onScheduleExcludedItem).toHaveBeenCalledTimes(2);

    const outlineButton = findByTestId(tree, 'gantt-excluded-outline-feat-undated');
    expect(textOf(outlineButton)).toBe('Outline');
    (outlineButton?.props.onClick as () => void)();
    // The jump settles the queue before it may touch selection, so the click
    // itself must not re-select the item eagerly.
    expect(onSelectExcludedItem).toHaveBeenCalledTimes(2);
    expect(onJumpToOutline).toHaveBeenCalledWith('feat-undated');
  });

  it('keeps the previous selection when a blocked Outline jump never settles', async () => {
    const tree = { focused: 'other-node', zoomRootId: 'theme-1', status: null as string | null };
    let pendingFocus: PendingOutlineFocusTarget | null = null;
    let requestId = 0;
    const applyZoomRoot = vi.fn();
    const nodes: FocusTreeRef[] = [
      { id: 'theme-1', parentId: null },
      { id: 'feat-undated', parentId: 'theme-1' },
      { id: 'other-node', parentId: 'theme-1' },
    ];
    const blocked: QueueSettleOutcome = Object.freeze({ ok: false, cause: 'SaveNotSettled' });

    const view = renderBarView({
      activeExclusionKind: 'undated',
      undatedGroups: [UNDATED_GROUP],
      focusedNodeId: tree.focused,
      onSelectExcludedItem: vi.fn(),
      onJumpToOutline: (nodeId: string) => {
        void executeOutlineJump({
          originatingProjectId: 'project-1',
          requestId: ++requestId,
          targetNodeId: nodeId,
          getLatestRequestId: () => requestId,
          getCurrentProjectId: () => 'project-1',
          getCurrentViewMode: () => 'project',
          settleQueue: async () => blocked,
          getNodes: () => nodes,
          getSavedZoomRootId: () => tree.zoomRootId,
          applyZoomRoot,
          setPendingFocus: (target) => { pendingFocus = target; },
          setFocusedNode: (id) => { tree.focused = id; },
          commitOutlineView: vi.fn(),
          onBlocked: (cause) => { tree.status = `Outline jump blocked: ${cause ?? 'unknown'}`; },
        });
      },
    });

    (findByTestId(view, 'gantt-excluded-outline-feat-undated')?.props.onClick as () => void)();
    await Promise.resolve();
    await Promise.resolve();

    expect(tree.focused).toBe('other-node');
    expect(tree.zoomRootId).toBe('theme-1');
    expect(applyZoomRoot).not.toHaveBeenCalled();
    expect(pendingFocus).toBeNull();
    expect(tree.status).toBe('Outline jump blocked: SaveNotSettled');
  });

  it('switches to the outside-window list with dated rows and "Edit dates" actions', () => {
    const tree = renderBarView({
      activeExclusionKind: 'out-of-window',
      outOfWindowGroups: [OUT_OF_WINDOW_GROUP],
      onJumpToOutline: vi.fn(),
    });

    expect(textOf(tree)).toContain('Outside window (1)');
    const dates = textOf(findByTestId(tree, 'gantt-excluded-item-feat-late'));
    expect(dates).toContain('2026-11-01 – 2026-11-10');
    // A row that already has dates is edited, not scheduled.
    expect(textOf(findByTestId(tree, 'gantt-excluded-schedule-feat-late'))).toBe('Edit dates');
    expect(findByTestId(tree, 'gantt-excluded-outline-feat-late')).not.toBeNull();
  });

  it('tracks the live undated count and reports an empty scope', () => {
    const empty = renderBarView({ activeExclusionKind: 'undated', undatedGroups: [], undatedCount: 0 });
    expect(textOf(empty)).toContain('0 undated · excluded');
    expect(textOf(empty)).toContain('Undated items (0)');
    expect(textOf(empty)).toContain('Every item in this project has scheduling dates.');
  });

  it('renders and wires every item of a 25-item multi-theme list', () => {
    const groups: GanttExcludedThemeGroup[] = [0, 1, 2, 3, 4].map((themeIndex) =>
      Object.freeze({
        themeId: `theme-${themeIndex}`,
        themeTitle: `Theme ${themeIndex}`,
        items: Object.freeze(
          [0, 1, 2, 3, 4].map((itemIndex) => {
            const n = themeIndex * 5 + itemIndex;
            return Object.freeze({
              nodeId: `feat-${n}`,
              title: `Feature ${n}`,
              nodeType: 'Feature' as const,
              themeId: `theme-${themeIndex}`,
              themeTitle: `Theme ${themeIndex}`,
              startDate: null,
              endDate: null,
              canClear: false,
            });
          }),
        ),
      }),
    );

    const onScheduleExcludedItem = vi.fn();
    const onJumpToOutline = vi.fn();
    const tree = renderBarView({
      activeExclusionKind: 'undated',
      undatedGroups: groups,
      undatedCount: 25,
      onScheduleExcludedItem,
      onJumpToOutline,
    });

    expect(textOf(tree)).toContain('Undated items (25)');
    expect(findAll(tree, (el) => el.props['data-node-id'] !== undefined)).toHaveLength(25);
    expect(textOf(findByTestId(tree, 'gantt-excluded-item-feat-24'))).toContain('Feature 24');

    (findByTestId(tree, 'gantt-excluded-schedule-feat-24')?.props.onClick as () => void)();
    expect(onScheduleExcludedItem).toHaveBeenCalledTimes(1);
    expect(onScheduleExcludedItem.mock.calls[0][0].nodeId).toBe('feat-24');

    (findByTestId(tree, 'gantt-excluded-outline-feat-24')?.props.onClick as () => void)();
    expect(onJumpToOutline).toHaveBeenCalledWith('feat-24');
  });

  it('wires the disclosure close button and keeps the region non-modal', () => {
    const onDismissExclusion = vi.fn();
    const tree = renderBarView({
      activeExclusionKind: 'undated',
      undatedGroups: [UNDATED_GROUP],
      onDismissExclusion,
    });
    const close = findByTestId(tree, 'gantt-exclusion-close');
    expect(close?.props['aria-label']).toBe('Close excluded items list');
    (close?.props.onClick as () => void)();
    expect(onDismissExclusion).toHaveBeenCalledTimes(1);
  });
});

describe('GanttDateEditorDialog — scheduling and clearing', () => {
  const actions = (overrides?: Partial<Parameters<typeof GanttDateEditorActions>[0]>): ReactElement<Props> => {
    const props = { showClear: false, onClose: vi.fn(), ...overrides };
    return GanttDateEditorActions(props as Parameters<typeof GanttDateEditorActions>[0]) as ReactElement<Props>;
  };
  const renderDialog = (row: Record<string, unknown>, extra?: Record<string, unknown>): string =>
    renderToString(
      createElement(GanttDateEditorDialog, {
        row,
        isOpen: true,
        onClose: () => {},
        onSave: () => {},
        ...extra,
      } as never),
    ).replace(/<!-- -->/g, '');

  it('omits "Clear Dates" for an undated item but stays usable for scheduling', () => {
    const tree = actions();
    expect(findByTestId(tree, 'gantt-dialog-clear')).toBeNull();
    expect(textOf(tree)).toContain('Cancel');
    expect(textOf(tree)).toContain('Save Schedule');
    // The date inputs render empty so a previously undated item can be dated.
    const html = renderDialog({ nodeId: 'feat-1', title: 'Feature One', startDate: null, endDate: null });
    expect(html).toContain('Edit Schedule: Feature One');
    expect(html).toContain('value=""');
  });

  it('renders "Clear Dates" and invokes onClear when clearing is offered', () => {
    const onClear = vi.fn();
    const tree = actions({ showClear: true, onClear });
    const clear = findByTestId(tree, 'gantt-dialog-clear');
    expect(textOf(clear)).toBe('Clear Dates');
    expect(String(clear?.props.className)).toContain('pm-gantt-dialog__btn--clear');
    (clear?.props.onClick as () => void)();
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it('wires Cancel to onClose and Save Schedule to the form', () => {
    const onClose = vi.fn();
    const tree = actions({ onClose });
    const cancel = findAll(tree, (el) => el.type === 'button')[0];
    expect(textOf(cancel)).toBe('Cancel');
    (cancel.props.onClick as () => void)();
    expect(onClose).toHaveBeenCalledTimes(1);

    const save = findAll(tree, (el) => el.props.type === 'submit')[0];
    expect(textOf(save)).toBe('Save Schedule');
    expect(save.props.form).toBe('gantt-date-editor-form');
  });
});

describe('shouldShowClearDates', () => {
  it('requires both a clear handler and authored dates', () => {
    const authored = { nodeId: 'a', title: 'A', startDate: '2026-06-01', endDate: '2026-06-10' };
    const undated = { nodeId: 'b', title: 'B', startDate: null, endDate: null };
    expect(shouldShowClearDates(authored, true)).toBe(true);
    expect(shouldShowClearDates(authored, false)).toBe(false);
    expect(shouldShowClearDates(undated, true)).toBe(false);
    // A derived span sets `canClear: false`, so the action is withheld.
    expect(shouldShowClearDates({ ...authored, canClear: false }, true)).toBe(false);
  });
});

describe('validateGanttScheduleDraft', () => {
  it('reports invalid and inverted date ranges', () => {
    const empty = validateGanttScheduleDraft('', '');
    expect(empty.ok).toBe(false);
    expect(empty.ok === false && empty.error).toContain('Start date');

    const badEnd = validateGanttScheduleDraft('2026-06-01', '2026-13-40');
    expect(badEnd.ok).toBe(false);
    expect(badEnd.ok === false && badEnd.error).toContain('End date');

    const inverted = validateGanttScheduleDraft('2026-06-10', '2026-06-01');
    expect(inverted.ok).toBe(false);
    expect(inverted.ok === false && inverted.error).toBe('Start date cannot be after end date');
  });

  it('computes an inclusive duration for a valid range', () => {
    expect(validateGanttScheduleDraft('2026-06-01', '2026-06-01')).toEqual({
      ok: true,
      startDate: '2026-06-01',
      endDate: '2026-06-01',
      durationDays: 1,
    });
    const range = validateGanttScheduleDraft('2026-06-01', '2026-06-30');
    expect(range.ok).toBe(true);
    expect(range.ok === true && range.durationDays).toBe(30);
  });
});

/* ── Focus fallback and live scope transitions */

function fakeElement(connected: boolean): HTMLElement {
  const element = {
    isConnected: connected,
    focus: vi.fn(),
  };
  return element as unknown as HTMLElement;
}

describe('resolveExclusionFocusFallback', () => {
  it('returns the trigger while it is still mounted', () => {
    const trigger = fakeElement(true);
    const undatedBadge = fakeElement(true);
    expect(
      resolveExclusionFocusFallback({
        trigger,
        originatingKind: 'undated',
        outOfWindowBadge: null,
        undatedBadge,
      }),
    ).toBe(trigger);
  });

  it('falls back to the undated badge when scheduling the final undated item removes the trigger', () => {
    const trigger = fakeElement(false);
    const undatedBadge = fakeElement(true);
    expect(
      resolveExclusionFocusFallback({
        trigger,
        originatingKind: 'undated',
        outOfWindowBadge: null,
        undatedBadge,
      }),
    ).toBe(undatedBadge);
  });

  it('falls back to the outside-window badge when clearing a non-final out-of-window item removes the trigger', () => {
    const trigger = fakeElement(false);
    const outOfWindowBadge = fakeElement(true);
    const undatedBadge = fakeElement(true);
    expect(
      resolveExclusionFocusFallback({
        trigger,
        originatingKind: 'out-of-window',
        outOfWindowBadge,
        undatedBadge,
      }),
    ).toBe(outOfWindowBadge);
  });

  it('falls back to the undated badge when the final out-of-window item also removes that badge', () => {
    const undatedBadge = fakeElement(true);
    expect(
      resolveExclusionFocusFallback({
        trigger: fakeElement(false),
        originatingKind: 'out-of-window',
        outOfWindowBadge: fakeElement(false),
        undatedBadge,
      }),
    ).toBe(undatedBadge);
  });

  it('returns null when nothing at all is mounted', () => {
    expect(
      resolveExclusionFocusFallback({
        trigger: null,
        originatingKind: 'out-of-window',
        outOfWindowBadge: null,
        undatedBadge: null,
      }),
    ).toBeNull();
  });
});

describe('evaluatePendingExclusionFocusRestore — deferred projection updates', () => {
  const restore = (overrides: Partial<PendingExclusionFocusRestore> = {}): PendingExclusionFocusRestore =>
    Object.freeze({ originatingKind: 'undated', nodeId: 'feat-undated', trigger: null, ...overrides });
  const body = fakeElement(true);

  it('keeps waiting while the async schedule update has not removed the trigger, then restores once it does', () => {
    const trigger = fakeElement(true);
    const undatedBadge = fakeElement(true);
    const pending = restore({ trigger });

    // The dialog has closed but the projection still lists the final undated item.
    const waiting = evaluatePendingExclusionFocusRestore({
      pending, isDialogOpen: false, itemStillListed: true, activeElement: trigger,
      bodyElement: body, outOfWindowBadge: fakeElement(true), undatedBadge,
    });
    expect(waiting.action).toBe('keep');

    // The deferred update removes both the item and its trigger; focus fell to body.
    (trigger as unknown as { isConnected: boolean }).isConnected = false;
    const settled = evaluatePendingExclusionFocusRestore({
      pending, isDialogOpen: false, itemStillListed: false, activeElement: body,
      bodyElement: body, outOfWindowBadge: fakeElement(true), undatedBadge,
    });
    expect(settled).toEqual({ action: 'restore', target: undatedBadge });
  });

  it('keeps the dialog open state authoritative', () => {
    const pending = restore({ trigger: fakeElement(true) });
    expect(
      evaluatePendingExclusionFocusRestore({
        pending, isDialogOpen: true, itemStillListed: false, activeElement: null,
        bodyElement: body, outOfWindowBadge: null, undatedBadge: fakeElement(true),
      }).action,
    ).toBe('keep');
  });

  it('falls back to the undated badge when clearing the final out-of-window item removes its badge too', () => {
    const undatedBadge = fakeElement(true);
    const finalItem = evaluatePendingExclusionFocusRestore({
      pending: restore({ originatingKind: 'out-of-window', nodeId: 'feat-late', trigger: fakeElement(false) }),
      isDialogOpen: false, itemStillListed: false, activeElement: body, bodyElement: body,
      outOfWindowBadge: fakeElement(false), undatedBadge,
    });
    expect(finalItem).toEqual({ action: 'restore', target: undatedBadge });

    // A non-final out-of-window clear leaves that badge mounted, so it wins.
    const outOfWindowBadge = fakeElement(true);
    const nonFinal = evaluatePendingExclusionFocusRestore({
      pending: restore({ originatingKind: 'out-of-window', nodeId: 'feat-late', trigger: fakeElement(false) }),
      isDialogOpen: false, itemStillListed: false, activeElement: body, bodyElement: body,
      outOfWindowBadge, undatedBadge,
    });
    expect(nonFinal).toEqual({ action: 'restore', target: outOfWindowBadge });
  });

  it('clears instead of stealing focus when the user moved to another control', () => {
    const elsewhere = fakeElement(true);
    const decision = evaluatePendingExclusionFocusRestore({
      pending: restore({ trigger: fakeElement(false) }),
      isDialogOpen: false, itemStillListed: false, activeElement: elsewhere,
      bodyElement: body, outOfWindowBadge: null, undatedBadge: fakeElement(true),
    });
    expect(decision).toEqual({ action: 'clear' });
    expect((elsewhere as unknown as { focus: () => void }).focus).not.toHaveBeenCalled();
  });

  it('survives dialog cleanup focusing the out-of-window badge on pointer activation, then restores to the undated badge', () => {
    // Pointer activation did not focus the action, so no trigger was captured.
    const pending = restore({ originatingKind: 'out-of-window', nodeId: 'feat-late', trigger: null });
    const outOfWindowBadge = fakeElement(true);
    const undatedBadge = fakeElement(true);

    // Dialog cleanup focused the still-connected out-of-window badge before the async clear settled.
    const waiting = evaluatePendingExclusionFocusRestore({
      pending, isDialogOpen: false,
      itemStillListed: isNodeListedInExclusionKind('out-of-window', 'feat-late', [], [OUT_OF_WINDOW_GROUP]),
      activeElement: outOfWindowBadge, bodyElement: body, outOfWindowBadge, undatedBadge,
    });
    expect(waiting).toEqual({ action: 'keep' });

    // The clear settles: the item moves into the undated list and the out-of-window badge unmounts.
    const clearedInUndated: GanttExcludedThemeGroup = Object.freeze({
      ...OUT_OF_WINDOW_GROUP,
      items: Object.freeze([Object.freeze({ ...OUT_OF_WINDOW_GROUP.items[0], startDate: null, endDate: null, canClear: false })]),
    });
    (outOfWindowBadge as unknown as { isConnected: boolean }).isConnected = false;
    const settled = evaluatePendingExclusionFocusRestore({
      pending, isDialogOpen: false,
      itemStillListed: isNodeListedInExclusionKind('out-of-window', 'feat-late', [clearedInUndated], []),
      activeElement: body, bodyElement: body, outOfWindowBadge: null, undatedBadge,
    });
    expect(settled).toEqual({ action: 'restore', target: undatedBadge });
  });

  it('clears without stealing focus when the user moved to the opposite badge', () => {
    const undatedBadge = fakeElement(true);
    const outOfWindowBadge = fakeElement(true);
    const fromOutOfWindow = evaluatePendingExclusionFocusRestore({
      pending: restore({ originatingKind: 'out-of-window', nodeId: 'feat-late', trigger: null }),
      isDialogOpen: false, itemStillListed: true, activeElement: undatedBadge,
      bodyElement: body, outOfWindowBadge, undatedBadge,
    });
    expect(fromOutOfWindow).toEqual({ action: 'clear' });

    const fromUndated = evaluatePendingExclusionFocusRestore({
      pending: restore({ originatingKind: 'undated', nodeId: 'feat-undated', trigger: null }),
      isDialogOpen: false, itemStillListed: true, activeElement: outOfWindowBadge,
      bodyElement: body, outOfWindowBadge, undatedBadge,
    });
    expect(fromUndated).toEqual({ action: 'clear' });
    expect((undatedBadge as unknown as { focus: () => void }).focus).not.toHaveBeenCalled();
    expect((outOfWindowBadge as unknown as { focus: () => void }).focus).not.toHaveBeenCalled();
  });
});

describe('isNodeListedInExclusionKind — originating list membership', () => {
  it('reports an out-of-window item as gone once clearing moves it into the undated list', () => {
    expect(isNodeListedInExclusionKind('out-of-window', 'feat-late', [], [OUT_OF_WINDOW_GROUP])).toBe(true);
    const moved: GanttExcludedThemeGroup = Object.freeze({ ...UNDATED_GROUP, items: Object.freeze([Object.freeze({ ...UNDATED_GROUP.items[0], nodeId: 'feat-late' })]) });
    expect(isNodeListedInExclusionKind('out-of-window', 'feat-late', [moved], [])).toBe(false);
  });

  it('reports an undated item as gone once scheduling outside the window moves it into the out-of-window list', () => {
    expect(isNodeListedInExclusionKind('undated', 'feat-undated', [UNDATED_GROUP], [])).toBe(true);
    const moved: GanttExcludedThemeGroup = Object.freeze({ ...OUT_OF_WINDOW_GROUP, items: Object.freeze([Object.freeze({ ...OUT_OF_WINDOW_GROUP.items[0], nodeId: 'feat-undated' })]) });
    expect(isNodeListedInExclusionKind('undated', 'feat-undated', [], [moved])).toBe(false);
  });
});

describe('GanttControlBarView — forwards the clicked action element', () => {
  it('passes event.currentTarget to onScheduleExcludedItem from the item row and the schedule action', () => {
    const onScheduleExcludedItem = vi.fn();
    const tree = renderBarView({
      activeExclusionKind: 'undated',
      undatedGroups: [UNDATED_GROUP],
      focusedNodeId: 'feat-undated',
      onSelectExcludedItem: vi.fn(),
      onScheduleExcludedItem,
    });
    const rowTarget = fakeElement(true);
    const actionTarget = fakeElement(true);
    (findByTestId(tree, 'gantt-excluded-item-feat-undated')?.props.onClick as (e: { currentTarget: HTMLElement }) => void)({ currentTarget: rowTarget });
    (findByTestId(tree, 'gantt-excluded-schedule-feat-undated')?.props.onClick as (e: { currentTarget: HTMLElement }) => void)({ currentTarget: actionTarget });
    expect(onScheduleExcludedItem.mock.calls[0][1]).toBe(rowTarget);
    expect(onScheduleExcludedItem.mock.calls[1][1]).toBe(actionTarget);
  });
});

describe('resolveGanttDisclosureStateAfterScopeChange', () => {
  it('auto-closes the outside-window list at zero while preserving the undated list', () => {
    expect(resolveGanttDisclosureStateAfterScopeChange('out-of-window', 0)).toBeNull();
    expect(resolveGanttDisclosureStateAfterScopeChange('out-of-window', 2)).toBe('out-of-window');
    expect(resolveGanttDisclosureStateAfterScopeChange('undated', 0)).toBe('undated');
    expect(resolveGanttDisclosureStateAfterScopeChange(null, 0)).toBeNull();
  });
});

/* ── GanttView helpers + SSR ─────────────────────────────────────────────── */

function domainNode(overrides: Partial<Node> & { id: string; position: bigint }): Node {
  return {
    projectId: '018f6c40-4444-7000-8000-000000000001',
    parentId: null,
    title: `Node ${overrides.id}`,
    bodyText: null,
    nodeType: 'Feature',
    startDate: null,
    endDate: null,
    durationDays: null,
    scheduleSourceMode: null,
    completed: false,
    effortPoints: null,
    effortPointsDone: null,
    strategicWeight: null,
    phaseId: null,
    deliveryStatus: 'not_started',
    ...overrides,
  };
}

const PROJECT_ID = '018f6c40-4444-7000-8000-000000000001';

function scheduledFeature(id: string, parentId: string | null, position: bigint): Node {
  return domainNode({
    id,
    parentId,
    position,
    nodeType: 'Feature',
    startDate: '2026-06-01',
    endDate: '2026-06-10',
    durationDays: 10,
    scheduleSourceMode: 'start_end',
  });
}

describe('buildGanttDateEditorTarget', () => {
  it('offers clearing only for nodes with authored schedule fields', () => {
    const nodes: readonly Node[] = [
      domainNode({ id: 'authored', position: 1000n, startDate: '2026-06-01', endDate: '2026-06-10' }),
      domainNode({ id: 'derived', position: 2000n, nodeType: 'Theme' }),
      domainNode({ id: 'undated', position: 3000n }),
      scheduledFeature('authored-child', 'derived', 1000n),
    ];

    const authored = buildGanttDateEditorTarget(
      { nodeId: 'authored', title: 'Authored', startDate: '2026-06-01', endDate: '2026-06-10' },
      nodes,
    );
    expect(authored.canClear).toBe(true);

    const derived = buildGanttDateEditorTarget(
      { nodeId: 'derived', title: 'Derived', startDate: '2026-06-01', endDate: '2026-06-10' },
      nodes,
    );
    expect(derived.canClear).toBe(false);

    const undated = buildGanttDateEditorTarget(
      { nodeId: 'undated', title: 'Undated', startDate: null, endDate: null },
      nodes,
    );
    expect(undated.canClear).toBe(false);
    expect(undated.startDate).toBeNull();
    expect(undated.endDate).toBeNull();
  });
});

describe('GanttView — exclusion disclosure SSR', () => {
  const renderGantt = (nodes: readonly Node[]): string =>
    renderToString(
      createElement(GanttView, {
        projectId: PROJECT_ID,
        projectRevision: 1,
        nodes,
        focusedNodeId: null,
        onSelectNode: () => {},
      }),
    ).replace(/<!-- -->/g, '');

  const badgeCount = (html: string): number => {
    const match = /data-testid="gantt-badge-undated"[\s\S]*?pm-gantt-control-bar__badge-count">(\d+)</.exec(html);
    return match === null ? -1 : Number(match[1]);
  };

  const exportUndatedCount = (nodes: readonly Node[]): number => {
    const projection = projectGantt({ projectId: PROJECT_ID, projectRevision: 1, nodes });
    return resolveGanttExportScope({
      projection,
      window: { dateWindowStart: '2026-06-01', dateWindowEnd: '2026-06-30', granularity: 'month' },
    }).undatedCount;
  };

  it('renders the undated badge on a populated timeline with the export scope count', () => {
    const nodes: readonly Node[] = [
      domainNode({ id: 'theme-1', position: 1000n, nodeType: 'Theme', title: 'Payments' }),
      scheduledFeature('feat-dated', 'theme-1', 1000n),
      domainNode({ id: 'feat-undated', parentId: 'theme-1', position: 2000n, title: 'Undated Feature' }),
    ];
    const html = renderGantt(nodes);

    expect(html).toContain('data-testid="gantt-badge-undated"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-controls="pm-gantt-exclusion-popover"');
    expect(badgeCount(html)).toBe(1);
    expect(badgeCount(html)).toBe(exportUndatedCount(nodes));
  });

  it('keeps the control bar and undated badge when every project item is undated', () => {
    const nodes: readonly Node[] = [
      domainNode({ id: 'theme-1', position: 1000n, nodeType: 'Theme', title: 'Payments' }),
      domainNode({ id: 'feat-a', parentId: 'theme-1', position: 1000n, title: 'Feature A' }),
      domainNode({ id: 'feat-b', parentId: 'theme-1', position: 2000n, title: 'Feature B' }),
    ];
    const html = renderGantt(nodes);

    expect(html).toContain('pm-gantt-view--empty');
    expect(html).toContain('data-testid="gantt-badge-undated"');
    expect(badgeCount(html)).toBe(3);
    expect(badgeCount(html)).toBe(exportUndatedCount(nodes));
  });

  it('updates the badge count live as dates are saved and then cleared', () => {
    const base: readonly Node[] = [
      domainNode({ id: 'theme-1', position: 1000n, nodeType: 'Theme', title: 'Payments' }),
      scheduledFeature('feat-dated', 'theme-1', 1000n),
      domainNode({ id: 'feat-undated', parentId: 'theme-1', position: 2000n, title: 'Undated Feature' }),
    ];
    const afterSave: readonly Node[] = base.map((node) =>
      node.id === 'feat-undated'
        ? scheduledFeature(node.id, node.parentId, node.position)
        : node,
    );
    const afterClear: readonly Node[] = afterSave.map((node) =>
      node.id === 'feat-undated'
        ? domainNode({ id: node.id, parentId: node.parentId, position: node.position })
        : node,
    );

    expect(badgeCount(renderGantt(base))).toBe(1);
    expect(badgeCount(renderGantt(afterSave))).toBe(0);
    expect(badgeCount(renderGantt(afterClear))).toBe(1);
    expect(badgeCount(renderGantt(afterSave))).toBe(exportUndatedCount(afterSave));
    expect(badgeCount(renderGantt(afterClear))).toBe(exportUndatedCount(afterClear));
  });

  it('renders the stateful control bar with interactive badge triggers', () => {
    const html = renderToString(
      createElement(GanttControlBar, {
        dateWindowStart: '2026-06-01',
        dateWindowEnd: '2026-06-30',
        granularity: 'month',
        undatedCount: 4,
        outOfWindowCount: 2,
        onChangeWindow: () => {},
        undatedGroups: [],
        outOfWindowGroups: [],
      }),
    )
      .replace(/<!-- -->/g, '');
    expect(html).toContain('<button type="button"');
    expect(html).toContain('data-testid="gantt-badge-undated"');
    expect(html).toContain('data-testid="gantt-badge-out-of-window"');
    expect(html).toContain('4');
    // No disclosure is mounted until a badge is pressed (the badges only
    // point at it through `aria-controls`).
    expect(html).not.toContain('id="pm-gantt-exclusion-popover"');
    expect(html).not.toContain('role="region"');
  });

  it('renders the stateful dialog with "Clear Dates" only when clearing is offered', () => {
    const withoutClear = renderToString(
      createElement(GanttDateEditorDialog, {
        row: { nodeId: 'feat-1', title: 'Undated', startDate: null, endDate: null },
        isOpen: true,
        onClose: () => {},
        onSave: () => {},
      }),
    ).replace(/<!-- -->/g, '');
    expect(withoutClear).toContain('Edit Schedule: Undated');
    expect(withoutClear).not.toContain('Clear Dates');

    const withClear = renderToString(
      createElement(GanttDateEditorDialog, {
        row: { nodeId: 'feat-1', title: 'Dated', startDate: '2026-06-01', endDate: '2026-06-10' },
        isOpen: true,
        onClose: () => {},
        onSave: () => {},
        onClear: () => {},
      }),
    ).replace(/<!-- -->/g, '');
    expect(withClear).toContain('data-testid="gantt-dialog-clear"');
    expect(withClear).toContain('Clear Dates');
  });
});

/* ── CSS contract: viewport-bounded, scrollable disclosure ──────────────── */

describe('main.tsx — Forecast navigation is guarded', () => {
  it('routes forecast.open through the guarded view switch instead of a direct view mutation', () => {
    const main = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '../../main.tsx'),
      'utf8',
    );
    const start = main.indexOf("id: 'forecast.open'");
    expect(start).toBeGreaterThan(-1);
    // The action ends at the next declaration; inspect only its own run body.
    const action = main.slice(start, main.indexOf('id:', main.indexOf('run: () =>', start)));
    expect(action).toContain("handleSelectViewRef.current('forecast')");
    expect(action).not.toContain("setActiveViewId('forecast')");
    // The guarded switch shares the jump request counter, so a waiting jump dies.
    expect(main).toContain('handleSelectViewRef.current = handleSelectView');
  });
});

describe('exclusion disclosure CSS contract', () => {
  const cssPath = join(dirname(fileURLToPath(import.meta.url)), 'GanttControlBar.css');
  const css = readFileSync(cssPath, 'utf8');
  const phoneStart = css.indexOf('@media (max-width: 767px)');
  expect(phoneStart).toBeGreaterThan(0);
  const desktopCss = css.slice(0, phoneStart);
  const phoneCss = css.slice(phoneStart);
  // The constrained-desktop fallback is the desktop side of the one breakpoint.
  const desktopMediaStart = css.indexOf('@media (min-width: 768px)');
  expect(desktopMediaStart).toBeGreaterThan(0);
  const desktopFallbackCss = css.slice(desktopMediaStart, phoneStart);

  const ruleBody = (source: string, selector: string): string => {
    const index = source.indexOf(`${selector} {`);
    expect(index).toBeGreaterThan(-1);
    return source.slice(index, source.indexOf('}', index));
  };

  /** Resolves a Meridian spacing token to its pixel value (single source of truth). */
  const pxToken = (source: string, name: string): number => {
    const match = new RegExp(`${name}:\\s*(\\d+(?:\\.\\d+)?)px`).exec(source);
    expect(match).not.toBeNull();
    return Number(match?.[1]);
  };

  it('bounds the desktop disclosure to the visual viewport with a scrolling body', () => {
    const popover = ruleBody(desktopCss, '.pm-gantt-exclusion-popover');
    expect(popover).toContain('display: flex');
    expect(popover).toContain('flex-direction: column');
    expect(popover).toContain('overflow: hidden');
    // Live geometry from `observeDesktopExclusionPopoverLayout` wins; the CSS
    // fallback still bounds the panel by the visual viewport with no floor, so a
    // short viewport never forces the panel past the container's bottom edge.
    expect(popover).toContain('top: var(--pm-gantt-popover-top,');
    expect(popover).toContain('max-height: var(--pm-gantt-popover-max-height,');
    expect(popover).toContain('--pm-vv-height');
    expect(popover).not.toContain('clamp(140px');

    const body = ruleBody(desktopCss, '.pm-gantt-exclusion-popover__body');
    expect(body).toContain('overflow-y: auto');
    expect(body).toContain('min-height: 0');

    const header = ruleBody(desktopCss, '.pm-gantt-exclusion-popover__header');
    expect(header).toContain('flex: 0 0 auto');
  });

  it('pins the constrained desktop disclosure to the viewport and scrolls the whole panel when it is shorter than its header', () => {
    // Exhausted below-bar space: escape `.pm-gantt-view { overflow: hidden }`.
    const viewportPlaced = ruleBody(desktopFallbackCss, '.pm-gantt-exclusion-popover[data-desktop-placement="viewport"]');
    expect(viewportPlaced).toContain('position: fixed');
    expect(viewportPlaced).toContain('top: var(--pm-gantt-popover-top,');
    expect(viewportPlaced).toContain('right: var(--pm-space-5)');
    expect(viewportPlaced).toContain('calc(100vw - 2 * var(--pm-space-4))');

    // Compact mode: the header is `flex: 0 0 auto`, so a body-only scroll box
    // shorter than the header would hide the final items. Scroll the panel.
    const compact = ruleBody(desktopFallbackCss, '.pm-gantt-exclusion-popover[data-desktop-compact="true"]');
    expect(compact).toContain('overflow-y: auto');

    const compactBody = ruleBody(
      desktopFallbackCss,
      '.pm-gantt-exclusion-popover[data-desktop-compact="true"] .pm-gantt-exclusion-popover__body',
    );
    expect(compactBody).toContain('flex: 0 0 auto');
    expect(compactBody).toContain('overflow-y: visible');
  });

  it('pins the phone disclosure to the viewport so .pm-gantt-view cannot clip it', () => {
    const popover = ruleBody(phoneCss, '.pm-gantt-exclusion-popover');
    expect(popover).toContain('position: fixed');
    expect(popover).toContain('max-height: min(70vh');
    expect(popover).toContain('--pm-vv-height');

    const body = ruleBody(phoneCss, '.pm-gantt-exclusion-popover__body');
    expect(body).toContain('-webkit-overflow-scrolling: touch');
  });

  it('gives the phone disclosure controls a 44px touch target', () => {
    expect(phoneCss).toContain('min-height: 44px');
    expect(phoneCss).toContain('.pm-gantt-exclusion-popover__action');
  });

  it('keeps a wrapped desktop disclosure inside the Gantt container when only the undated badge is present', () => {
    // Regression: the bar wraps (`flex-wrap: wrap`) under `justify-content: space-between`,
    // so a badge group that wraps onto a line by itself is placed at the leading edge. With
    // only the undated badge rendered, a 380px panel right-aligned to that leading-edge box
    // hangs past the left edge of `.pm-gantt-view` (`overflow: hidden`), which clips the theme
    // headings and item labels. The group must re-align to the trailing edge and the panel must
    // be anchored and width-bounded against the control bar (the Gantt container), not 100vw.
    expect(ruleBody(desktopCss, '.pm-gantt-control-bar')).toContain('position: relative');

    const rightGroup = ruleBody(desktopCss, '.pm-gantt-control-bar__right');
    expect(rightGroup).not.toContain('position: relative');
    expect(rightGroup).toContain('margin-inline-start: auto');

    const popover = ruleBody(desktopCss, '.pm-gantt-exclusion-popover');
    expect(popover).toContain('right: var(--pm-space-5)');
    expect(popover).toContain('box-sizing: border-box');
    expect(popover).toContain('calc(100% - 2 * var(--pm-space-5))');

    // Phone wrapping is leading-aligned (`justify-content: flex-start`), so the reset stays.
    expect(ruleBody(phoneCss, '.pm-gantt-control-bar__right')).toContain('margin-inline-start: 0');

    const themeCss = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '../../../adapters/ui/theme/meridian.generated.css'),
      'utf8',
    );
    const space5 = pxToken(themeCss, '--pm-space-5');
    const space4 = pxToken(themeCss, '--pm-space-4');

    const declaredWidth = /(?:^|[;\s])width:\s*(\d+)px/.exec(popover);
    expect(declaredWidth).not.toBeNull();
    const popoverWidth = Number(declaredWidth?.[1]);

    const rightOffset = /right:\s*(var\(--pm-space-5\)|0)/.exec(popover);
    expect(rightOffset).not.toBeNull();
    const inset = rightOffset?.[1] === '0' ? 0 : space5;

    // `100%` resolves against the containing block, and `box-sizing: border-box` keeps the
    // declared width inside it when padding is applied.
    const boundedByContainer = /max-width:.*calc\(100% - 2 \* var\(--pm-space-5\)\)/.exec(popover);
    expect(boundedByContainer).not.toBeNull();
    expect(popover).toContain('box-sizing: border-box');

    const containingBlockIsBar = !/position:\s*relative/.test(rightGroup);
    const groupTrailingAligned = /margin-inline-start:\s*auto/.test(rightGroup);

    const BADGE_WIDTH = 140; // "N undated · excluded" at control font size
    const VIEWPORT_WIDTH = 1280; // desktop viewport: the 100vw cap does not bind here

    for (const containerWidth of [720, 520, 360]) {
      // `.pm-gantt-control-bar` is the containing block when `__right` is static; otherwise the
      // panel resolves against the badge group's own box.
      const blockWidth = containingBlockIsBar ? containerWidth : BADGE_WIDTH;
      const badgeLeft = groupTrailingAligned ? containerWidth - inset - BADGE_WIDTH : 0;
      const badgeRight = badgeLeft + BADGE_WIDTH;

      const anchorRight = containingBlockIsBar ? containerWidth - inset : badgeRight - inset;
      const panelWidth = Math.min(
        popoverWidth,
        blockWidth - 2 * inset,
        VIEWPORT_WIDTH - 2 * space4,
      );
      const popoverLeft = anchorRight - panelWidth;
      const popoverRight = anchorRight;

      expect(panelWidth).toBeGreaterThan(0);
      expect(popoverLeft).toBeGreaterThanOrEqual(0);
      expect(popoverRight).toBeLessThanOrEqual(containerWidth);
      // The wrapped badge group hugs the trailing edge instead of the bar's leading edge.
      expect(badgeRight).toBe(containerWidth - inset);
      expect(badgeLeft).toBeGreaterThanOrEqual(0);
    }

    // Only the undated badge is rendered, so its disclosure must survive the wrap alone.
    const bar = renderBarView({
      undatedCount: 1,
      outOfWindowCount: 0,
      activeExclusionKind: 'undated',
      undatedGroups: [UNDATED_GROUP],
    });
    expect(findByTestId(bar, 'gantt-badge-out-of-window')).toBeNull();
    const region = findAll(bar, (el) => el.props.role === 'region');
    expect(region).toHaveLength(1);
    expect(region[0].props['aria-modal']).toBeUndefined();
    expect(textOf(bar)).toContain('Payments');
    expect(textOf(bar)).toContain('Undated Feature');
    expect(findAll(bar, (el) => el.props.className === 'pm-gantt-exclusion-popover__theme')).toHaveLength(1);
  });
});

/* ── Desktop exclusion panel bounds ───────────────────────────────────────── */

describe('computeDesktopExclusionPopoverLayout', () => {
  const bounds = (overrides?: Partial<DesktopExclusionPopoverBounds>): DesktopExclusionPopoverBounds => ({
    barTop: 72,
    belowTop: 172,
    containerTop: 40,
    containerBottom: 472,
    viewportTop: 0,
    viewportBottom: 500,
    ...overrides,
  });

  it('keeps the panel below the bar on a tall desktop, capped at 420px', () => {
    const layout = computeDesktopExclusionPopoverLayout(bounds({
      barTop: 72, belowTop: 172, containerTop: 40, containerBottom: 872, viewportTop: 0, viewportBottom: 900,
    }));
    expect(layout).toEqual({ placement: 'below', topPx: null, maxHeightPx: 420 });
  });

  it('bounds an all-undated empty-state panel at 800x500 with a wrapped control bar', () => {
    // `.pm-gantt-view` sits between the 40px toolbar and the 28px status line;
    // the empty state pads it by 32px, and the bar wraps to 92px at 800px wide.
    const layout = computeDesktopExclusionPopoverLayout(bounds({
      containerTop: 40, containerBottom: 472, barTop: 72, belowTop: 172, viewportTop: 0, viewportBottom: 500,
    }));
    expect(layout).toEqual({ placement: 'below', topPx: null, maxHeightPx: 292 });
    // 172 + 292 stays inside the container's inner bottom edge (472 - 8).
    expect(172 + layout.maxHeightPx).toBeLessThanOrEqual(472 - 8);
  });

  it('repositions inside .pm-gantt-view when the space below the bar is unusable but the container is not', () => {
    // 800x300: below the wrapped bar only 92px remain (< 140px); the container
    // interior still holds 216px, so the panel shifts up inside the container.
    const layout = computeDesktopExclusionPopoverLayout(bounds({
      barTop: 72, belowTop: 172, containerTop: 40, containerBottom: 272, viewportTop: 0, viewportBottom: 300,
    }));
    expect(layout).toEqual({ placement: 'container', topPx: -24, maxHeightPx: 216 });
    expect(layout.topPx).not.toBeNull();
    const top = 72 + (layout.topPx ?? 0);
    expect(top).toBeGreaterThanOrEqual(40 + 8);
    expect(top + layout.maxHeightPx).toBeLessThanOrEqual(272 - 8);
  });

  it('escapes to the visual viewport when the container itself cannot hold a usable panel', () => {
    // 800x200: below-bar space is exhausted and the container interior is 116px
    // (< 140px), while the visual viewport still offers 184px.
    const layout = computeDesktopExclusionPopoverLayout(bounds({
      barTop: 72, belowTop: 172, containerTop: 40, containerBottom: 172, viewportTop: 0, viewportBottom: 200,
    }));
    expect(layout).toEqual({ placement: 'viewport', topPx: 8, maxHeightPx: 184 });
    expect(layout.topPx ?? 0).toBeGreaterThanOrEqual(0 + 8);
    expect((layout.topPx ?? 0) + layout.maxHeightPx).toBeLessThanOrEqual(200 - 8);
  });

  it('falls back to the viewport in compact mode on an ultra-short desktop', () => {
    // 800x120: the viewport itself only offers 104px — the observer flags
    // `data-desktop-compact="true"` so the whole panel scrolls.
    const layout = computeDesktopExclusionPopoverLayout(bounds({
      barTop: 72, belowTop: 172, containerTop: 40, containerBottom: 92, viewportTop: 0, viewportBottom: 120,
    }));
    expect(layout).toEqual({ placement: 'viewport', topPx: 8, maxHeightPx: 104 });
    expect(layout.maxHeightPx).toBeLessThan(GANTT_EXCLUSION_POPOVER_MIN_USABLE_HEIGHT_PX);
  });

  it('clips against the visual viewport when it is shorter than the container', () => {
    // The status line pushes the container bottom past a shrunk visual viewport:
    // the smaller of the two bounds wins.
    const layout = computeDesktopExclusionPopoverLayout(bounds({
      barTop: 72, belowTop: 172, containerTop: 40, containerBottom: 472, viewportTop: 0, viewportBottom: 420,
    }));
    expect(layout).toEqual({ placement: 'below', topPx: null, maxHeightPx: 240 });
    expect(172 + layout.maxHeightPx).toBeLessThanOrEqual(Math.min(472, 420) - 8);
  });

  it('treats a missing container as bounded by the visual viewport', () => {
    const anchored = computeDesktopExclusionPopoverLayout(bounds({
      barTop: 72, belowTop: 172, containerTop: null, containerBottom: null, viewportTop: 0, viewportBottom: 500,
    }));
    expect(anchored).toEqual({ placement: 'below', topPx: null, maxHeightPx: 320 });

    // Below-bar space is unusable: shift relative to the bar, still inside the viewport.
    const shifted = computeDesktopExclusionPopoverLayout(bounds({
      barTop: 72, belowTop: 172, containerTop: null, containerBottom: null, viewportTop: 0, viewportBottom: 300,
    }));
    expect(shifted).toEqual({ placement: 'container', topPx: -64, maxHeightPx: 284 });
    const top = 72 + (shifted.topPx ?? 0);
    expect(top).toBeGreaterThanOrEqual(0 + 8);
    expect(top + shifted.maxHeightPx).toBeLessThanOrEqual(300 - 8);
  });

  it('repositions a standalone disclosure inside a panned visual viewport so its header is not clipped', () => {
    // A zoomed visual viewport scrolled 250px down: the bar's floor (172) sits above
    // the visible band, so the hidden strip must not be counted as usable below-bar space.
    const layout = computeDesktopExclusionPopoverLayout(bounds({
      barTop: 72, belowTop: 172, containerTop: null, containerBottom: null, viewportTop: 250, viewportBottom: 500,
    }));
    expect(layout).toEqual({ placement: 'container', topPx: 186, maxHeightPx: 234 });
    const top = 72 + (layout.topPx ?? 0);
    expect(top).toBeGreaterThanOrEqual(250 + 8);
    expect(top + layout.maxHeightPx).toBeLessThanOrEqual(500 - 8);
  });

  it('anchors a tall panned standalone viewport at the upper visible edge nearest the bar', () => {
    const layout = computeDesktopExclusionPopoverLayout(bounds({
      barTop: 72, belowTop: 172, containerTop: null, containerBottom: null, viewportTop: 250, viewportBottom: 900,
    }));
    expect(layout).toEqual({ placement: 'container', topPx: 186, maxHeightPx: 420 });
    const top = 72 + (layout.topPx ?? 0);
    expect(top).toBe(250 + 8);
    expect(top + layout.maxHeightPx).toBeLessThanOrEqual(900 - 8);
  });

  it('repositions a contained disclosure inside the container when the visual viewport is panned', () => {
    const layout = computeDesktopExclusionPopoverLayout(bounds({
      barTop: 72, belowTop: 172, containerTop: 40, containerBottom: 472, viewportTop: 250, viewportBottom: 500,
    }));
    expect(layout).toEqual({ placement: 'container', topPx: 186, maxHeightPx: 206 });
    const top = 72 + (layout.topPx ?? 0);
    expect(top).toBeGreaterThanOrEqual(Math.max(40, 250) + 8);
    expect(top + layout.maxHeightPx).toBeLessThanOrEqual(Math.min(472, 500) - 8);
  });

  it('escapes to the panned visual viewport when the container interior cannot hold a usable panel', () => {
    const layout = computeDesktopExclusionPopoverLayout(bounds({
      barTop: 72, belowTop: 172, containerTop: 40, containerBottom: 350, viewportTop: 250, viewportBottom: 500,
    }));
    expect(layout).toEqual({ placement: 'viewport', topPx: 258, maxHeightPx: 234 });
    expect(layout.topPx ?? 0).toBeGreaterThanOrEqual(250 + 8);
    expect((layout.topPx ?? 0) + layout.maxHeightPx).toBeLessThanOrEqual(500 - 8);
  });

  it('falls back to the default below-bar anchoring for unusable coordinates', () => {
    const fallback = { placement: 'below', topPx: null, maxHeightPx: GANTT_EXCLUSION_POPOVER_MAX_HEIGHT_PX };
    const unusable: Partial<DesktopExclusionPopoverBounds>[] = [
      { containerBottom: Number.NaN },
      { containerTop: Number.POSITIVE_INFINITY },
      { containerTop: 40, containerBottom: null },
      { containerTop: null, containerBottom: 472 },
      { barTop: Number.NaN },
      { belowTop: Number.NaN },
      { viewportBottom: Number.POSITIVE_INFINITY },
      { bottomInset: -1 },
      { bottomInset: Number.NaN },
    ];
    for (const overrides of unusable) {
      expect(computeDesktopExclusionPopoverLayout(bounds(overrides))).toEqual(fallback);
    }
  });
});

/* ── Simulated DOM: observers, empty state, cleanup ───────────────────────── */

type MockRect = {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
  x: number;
  y: number;
  toJSON: () => unknown;
};

function mockRect(top: number, bottom: number, left = 0, right = 480): MockRect {
  return {
    top, bottom, left, right, width: right - left, height: bottom - top, x: left, y: top,
    toJSON: () => undefined,
  };
}

/** Minimal element stand-in for the observer: styles, attributes, rects, closest. */
class MockElement {
  readonly styleValues = new Map<string, string>();
  readonly attributes = new Map<string, string>();
  readonly style = {
    setProperty: (name: string, value: string): void => { this.styleValues.set(name, value); },
    removeProperty: (name: string): void => { this.styleValues.delete(name); },
  };
  readonly listeners = new Map<string, Set<() => void>>();
  constructor(private rect: MockRect, private readonly container: MockElement | null = null) {}
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
  setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
  removeAttribute(name: string): void { this.attributes.delete(name); }
  getBoundingClientRect(): MockRect { return this.rect; }
  setRect(rect: MockRect): void { this.rect = rect; }
  closest(selector: string): MockElement | null { return selector === '.pm-gantt-view' ? this.container : null; }
  addEventListener(type: string, listener: () => void): void {
    const set = this.listeners.get(type) ?? new Set<() => void>();
    set.add(listener);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, listener: () => void): void { this.listeners.get(type)?.delete(listener); }
  dispatch(type: string): void { for (const listener of [...(this.listeners.get(type) ?? [])]) listener(); }
  listenerCount(): number {
    return [...this.listeners.values()].reduce((total, set) => total + set.size, 0);
  }
}

type MockWindow = {
  win: Window;
  setViewport: (width: number, height: number, vvHeight?: number, vvOffsetTop?: number) => void;
  fireWindowEvent: (type: string) => void;
  fireVisualViewportEvent: (type: string) => void;
  fireMatchMediaChange: () => void;
  observers: { observed: MockElement[]; disconnected: boolean; trigger: () => void }[];
  windowListeners: () => number;
  matchMediaListeners: () => number;
  visualViewportListeners: () => number;
};

/** A window stand-in with only what the observer touches: geometry, observers, media queries. */
function createMockWindow(options?: { height?: number; width?: number; matchMedia?: boolean }): MockWindow {
  const state = { height: options?.height ?? 500, width: options?.width ?? 800, phone: false };
  const vv = new MockElement(mockRect(0, state.height));
  const vvHeights = { height: state.height, offsetTop: 0 };
  const observers: { observed: MockElement[]; disconnected: boolean; trigger: () => void }[] = [];
  const matchMediaListeners = new Set<() => void>();
  const win = {
    innerHeight: state.height,
    innerWidth: state.width,
    getComputedStyle: (el: MockElement) => ({
      position: state.width < PHONE_BREAKPOINT_PX || el.getAttribute('data-desktop-placement') === 'viewport' ? 'fixed' : 'absolute',
    }),
    visualViewport: {
      get height() { return vvHeights.height; },
      get offsetTop() { return vvHeights.offsetTop; },
      addEventListener: (type: string, listener: () => void) => vv.addEventListener(type, listener),
      removeEventListener: (type: string, listener: () => void) => vv.removeEventListener(type, listener),
    },
    listeners: new Map<string, Set<() => void>>(),
    addEventListener(type: string, listener: () => void): void {
      const set = this.listeners.get(type) ?? new Set<() => void>();
      set.add(listener);
      this.listeners.set(type, set);
    },
    removeEventListener(type: string, listener: () => void): void { this.listeners.get(type)?.delete(listener); },
    dispatch(type: string): void { for (const listener of [...(this.listeners.get(type) ?? [])]) listener(); },
    listenerCount(): number {
      return [...this.listeners.values()].reduce((total, set) => total + set.size, 0);
    },
    ResizeObserver: class {
      readonly observed: MockElement[] = [];
      disconnected = false;
      constructor(private readonly callback: () => void) { observers.push(this); }
      observe(el: MockElement): void { this.observed.push(el); }
      unobserve(): void {}
      disconnect(): void { this.disconnected = true; }
      trigger(): void { this.callback(); }
    },
  };
  if (options?.matchMedia !== false) {
    (win as unknown as { matchMedia: unknown }).matchMedia = (query: string) => ({
      media: query,
      get matches() { return query === PHONE_MEDIA_QUERY ? state.phone : false; },
      addEventListener: (_: string, listener: () => void) => matchMediaListeners.add(listener),
      removeEventListener: (_: string, listener: () => void) => matchMediaListeners.delete(listener),
    });
  }
  const setViewport = (width: number, height: number, vvHeight = height, vvOffsetTop = 0): void => {
    state.width = width;
    state.height = height;
    (win as unknown as { innerHeight: number }).innerHeight = height;
    (win as unknown as { innerWidth: number }).innerWidth = width;
    vvHeights.height = vvHeight;
    vvHeights.offsetTop = vvOffsetTop;
  };
  return {
    win: win as unknown as Window,
    setViewport,
    fireWindowEvent: (type: string) => win.dispatch(type),
    fireVisualViewportEvent: (type: string) => vv.dispatch(type),
    fireMatchMediaChange: () => { state.phone = true; for (const listener of [...matchMediaListeners]) listener(); },
    observers,
    windowListeners: () => win.listenerCount(),
    matchMediaListeners: () => matchMediaListeners.size,
    visualViewportListeners: () => vv.listenerCount(),
  };
}

describe('observeDesktopExclusionPopoverLayout — simulated DOM', () => {
  const themeCss = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '../../../adapters/ui/theme/meridian.generated.css'),
    'utf8',
  );
  const viewCss = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'GanttView.css'), 'utf8');
  const pxToken = (name: string): number => {
    const match = new RegExp(`${name}:\\s*(\\d+(?:\\.\\d+)?)px`).exec(themeCss);
    expect(match).not.toBeNull();
    return Number(match?.[1]);
  };
  const TOOLBAR_H = pxToken('--pm-space-toolbar');
  const STATUS_H = pxToken('--pm-space-statusline');
  const POPOVER_INSET = pxToken('--pm-space-2');
  const EMPTY_PADDING = Number(/\.pm-gantt-view--empty \{[\s\S]*?padding:\s*(\d+)px/.exec(viewCss)?.[1] ?? Number.NaN);

  it('reads the shell spacing tokens the geometry is derived from', () => {
    expect(TOOLBAR_H).toBe(40);
    expect(STATUS_H).toBe(28);
    expect(POPOVER_INSET).toBe(8);
    expect(EMPTY_PADDING).toBe(32);
  });

  it('renders .pm-gantt-view--empty with the control bar and keeps the 24th undated item operable', () => {
    const nodes: Node[] = [domainNode({ id: 'theme-1', position: 1000n, nodeType: 'Theme', title: 'Payments' })];
    for (let index = 1; index <= 24; index += 1) {
      nodes.push(domainNode({
        id: index === 24 ? 'feat-last' : `feat-${index}`,
        parentId: 'theme-1',
        position: BigInt(index) * 1000n,
        title: index === 24 ? 'Last Feature' : `Feature ${index}`,
      }));
    }

    // The all-undated project renders the empty state, which still owns the bar.
    const html = renderToString(
      createElement(GanttView, { projectId: PROJECT_ID, projectRevision: 1, nodes, focusedNodeId: null, onSelectNode: () => {} }),
    ).replace(/<!-- -->/g, '');
    expect(html).toContain('pm-gantt-view--empty');
    expect(html).toContain('pm-gantt-control-bar');
    expect(html).toContain('data-testid="gantt-badge-undated"');

    const groups = resolveGanttUndatedGroups(nodes);
    expect(groups.flatMap((group) => group.items).some((item) => item.nodeId === 'feat-last')).toBe(true);

    const onSelectExcludedItem = vi.fn();
    const onScheduleExcludedItem = vi.fn();
    const onJumpToOutline = vi.fn();
    const onDismissExclusion = vi.fn();
    const bar = renderBarView({
      activeExclusionKind: 'undated',
      undatedCount: 24,
      undatedGroups: groups,
      onSelectExcludedItem,
      onScheduleExcludedItem,
      onJumpToOutline,
      onDismissExclusion,
    });

    // Dismissal stays rendered alongside the final row's actions.
    expect(textOf(findByTestId(bar, 'gantt-exclusion-close'))).toContain('✕');
    (findByTestId(bar, 'gantt-exclusion-close')?.props.onClick as () => void)();
    expect(onDismissExclusion).toHaveBeenCalledTimes(1);

    const lastRow = findAll(bar, (el) => el.props['data-node-id'] === 'feat-last');
    expect(lastRow).toHaveLength(1);
    expect(textOf(lastRow[0])).toContain('Last Feature');

    const scheduleTarget = fakeElement(true);
    (findByTestId(bar, 'gantt-excluded-schedule-feat-last')?.props.onClick as (e: { currentTarget: HTMLElement }) => void)({ currentTarget: scheduleTarget });
    expect(onScheduleExcludedItem).toHaveBeenCalledTimes(1);
    expect(onScheduleExcludedItem.mock.calls[0][0].nodeId).toBe('feat-last');
    expect(onScheduleExcludedItem.mock.calls[0][1]).toBe(scheduleTarget);

    (findByTestId(bar, 'gantt-excluded-outline-feat-last')?.props.onClick as () => void)();
    expect(onJumpToOutline).toHaveBeenCalledWith('feat-last');
  });

  it('keeps the panel inside its clipping bounds across viewport shrinks, recovery, and the phone breakpoint', () => {
    const mock = createMockWindow({ height: 500, width: 800 });
    const container = new MockElement(mockRect(TOOLBAR_H, 0));
    const bar = new MockElement(mockRect(0, 0), container);
    const popover = new MockElement(mockRect(0, 0), container);

    // The wrapped desktop bar: 72px tall below the 40px toolbar, plus the empty-state padding.
    const layoutFor = (viewportHeight: number, barHeight: number): void => {
      const containerBottom = viewportHeight - STATUS_H;
      const barTop = TOOLBAR_H + EMPTY_PADDING;
      container.setRect(mockRect(TOOLBAR_H, containerBottom));
      bar.setRect(mockRect(barTop, barTop + barHeight));
      popover.setRect(mockRect(barTop + barHeight + POPOVER_INSET, barTop + barHeight + POPOVER_INSET));
    };
    const assertInside = (): void => {
      const maxHeight = Number.parseFloat(popover.styleValues.get('--pm-gantt-popover-max-height') ?? 'NaN');
      const top = popover.styleValues.has('--pm-gantt-popover-top')
        ? Number.parseFloat(popover.styleValues.get('--pm-gantt-popover-top') ?? 'NaN')
        : null;
      expect(Number.isFinite(maxHeight)).toBe(true);
      const placement = popover.getAttribute('data-desktop-placement');
      const containerRect = container.getBoundingClientRect();
      const barRect = bar.getBoundingClientRect();
      if (placement === 'viewport') {
        expect(top).not.toBeNull();
        expect(top ?? 0).toBeGreaterThanOrEqual(0 + POPOVER_INSET);
        expect((top ?? 0) + maxHeight).toBeLessThanOrEqual(mock.win.innerHeight - POPOVER_INSET);
      } else if (top !== null) {
        // `--pm-gantt-popover-top` is relative to the bar.
        expect(barRect.top + top).toBeGreaterThanOrEqual(containerRect.top + POPOVER_INSET);
        expect(barRect.top + top + maxHeight).toBeLessThanOrEqual(containerRect.bottom - POPOVER_INSET);
      } else {
        const vvOffsetTop = mock.win.visualViewport?.offsetTop ?? 0;
        expect(barRect.bottom + POPOVER_INSET).toBeGreaterThanOrEqual(Math.max(containerRect.top, vvOffsetTop) + POPOVER_INSET);
        expect(barRect.bottom + POPOVER_INSET + maxHeight).toBeLessThanOrEqual(containerRect.bottom - POPOVER_INSET);
      }
    };

    // 800x500 mount, wrapped bar (92px): below the bar, capped by the container.
    layoutFor(500, 92);
    const cleanup = observeDesktopExclusionPopoverLayout(popover as unknown as HTMLElement, bar as unknown as HTMLElement, mock.win);
    expect(popover.getAttribute('data-desktop-placement')).toBeNull();
    expect(popover.styleValues.get('--pm-gantt-popover-max-height')).toBe('292px');
    expect(popover.styleValues.has('--pm-gantt-popover-top')).toBe(false);
    expect(popover.getAttribute('data-desktop-compact')).toBeNull();
    assertInside();

    // The bar wraps further on a resize observer tick: still bounded by the container.
    layoutFor(500, 132);
    expect(mock.observers).toHaveLength(1);
    mock.observers[0].trigger();
    expect(popover.styleValues.get('--pm-gantt-popover-max-height')).toBe('252px');
    assertInside();

    // Shrink to 800x300: below-bar space is unusable, so the panel repositions in the container.
    mock.setViewport(800, 300);
    layoutFor(300, 92);
    mock.fireWindowEvent('resize');
    expect(popover.getAttribute('data-desktop-placement')).toBeNull();
    expect(popover.styleValues.get('--pm-gantt-popover-top')).toBe('-24px');
    expect(popover.styleValues.get('--pm-gantt-popover-max-height')).toBe('216px');
    assertInside();

    // 800x200: exhausted below-bar space and a container too short for a usable panel.
    mock.setViewport(800, 200);
    layoutFor(200, 92);
    mock.fireVisualViewportEvent('resize');
    expect(popover.getAttribute('data-desktop-placement')).toBe('viewport');
    expect(popover.styleValues.get('--pm-gantt-popover-top')).toBe('8px');
    expect(popover.styleValues.get('--pm-gantt-popover-max-height')).toBe('184px');
    expect(popover.getAttribute('data-desktop-compact')).toBeNull();
    assertInside();

    // 800x120: even the viewport is shorter than the header plus padding.
    mock.setViewport(800, 120);
    layoutFor(120, 92);
    mock.fireVisualViewportEvent('scroll');
    expect(popover.getAttribute('data-desktop-placement')).toBe('viewport');
    expect(popover.getAttribute('data-desktop-compact')).toBe('true');
    expect(popover.styleValues.get('--pm-gantt-popover-max-height')).toBe('104px');
    assertInside();

    // Recovery to 1280x900: `barRect.bottom + 8` restores below-bar anchoring cleanly.
    mock.setViewport(1280, 900);
    layoutFor(900, 48);
    mock.fireWindowEvent('resize');
    expect(popover.styleValues.get('--pm-gantt-popover-max-height')).toBe(`${GANTT_EXCLUSION_POPOVER_MAX_HEIGHT_PX}px`);
    expect(popover.styleValues.has('--pm-gantt-popover-top')).toBe(false);
    expect(popover.getAttribute('data-desktop-placement')).toBeNull();
    expect(popover.getAttribute('data-desktop-compact')).toBeNull();
    assertInside();

    // Phone breakpoint: the stylesheet owns the bottom sheet, so every override clears.
    mock.fireMatchMediaChange();
    expect(popover.styleValues.size).toBe(0);
    expect(popover.attributes.size).toBe(0);

    // Teardown removes every observer and listener.
    expect(mock.observers[0].observed).toEqual([bar, container]);
    cleanup();
    expect(mock.observers[0].disconnected).toBe(true);
    expect(mock.matchMediaListeners()).toBe(0);
    expect(mock.windowListeners()).toBe(0);
    expect(popover.styleValues.size).toBe(0);
    expect(popover.attributes.size).toBe(0);
  });

  it('keeps a disclosure inside a panned visual viewport on scroll and recovers when the pan resets', () => {
    // Zoomed viewport scrolled 250px down (`offsetTop = 250`, `height = 250`, innerHeight 900):
    // `cTop` (258) is past the bar's floor (172), so the hidden strip above the fold must not be used.
    const assertBounds = (popover: MockElement, bar: MockElement, min: number, max: number): void => {
      const top = Number.parseFloat(popover.styleValues.get('--pm-gantt-popover-top') ?? 'NaN');
      const maxHeight = Number.parseFloat(popover.styleValues.get('--pm-gantt-popover-max-height') ?? 'NaN');
      const renderedTop = popover.getAttribute('data-desktop-placement') === 'viewport' ? top : bar.getBoundingClientRect().top + top;
      expect(Number.isFinite(renderedTop)).toBe(true);
      expect(Number.isFinite(maxHeight)).toBe(true);
      expect(renderedTop).toBeGreaterThanOrEqual(min + POPOVER_INSET);
      expect(renderedTop + maxHeight).toBeLessThanOrEqual(max - POPOVER_INSET);
    };

    // ── Standalone bar (no `.pm-gantt-view`): the visual viewport is the only clipping box.
    const standalone = createMockWindow({ height: 900, width: 800 });
    standalone.setViewport(800, 900, 250, 250);
    const standaloneBar = new MockElement(mockRect(72, 164));
    const standalonePopover = new MockElement(mockRect(172, 400));
    const cleanupStandalone = observeDesktopExclusionPopoverLayout(
      standalonePopover as unknown as HTMLElement, standaloneBar as unknown as HTMLElement, standalone.win,
    );
    expect(standalonePopover.styleValues.get('--pm-gantt-popover-top')).toBe('186px');
    expect(standalonePopover.styleValues.get('--pm-gantt-popover-max-height')).toBe('234px');
    expect(standalonePopover.getAttribute('data-desktop-placement')).toBeNull();
    expect(standalonePopover.getAttribute('data-desktop-compact')).toBeNull();
    assertBounds(standalonePopover, standaloneBar, 250, 500);

    // Further pans keep the panel inside the visible band.
    standalone.setViewport(800, 900, 250, 260);
    standalone.fireVisualViewportEvent('scroll');
    assertBounds(standalonePopover, standaloneBar, 260, 510);

    // Scrolling back to the top restores plain below-bar anchoring.
    standalone.setViewport(800, 900, 900, 0);
    standalone.fireVisualViewportEvent('scroll');
    expect(standalonePopover.styleValues.has('--pm-gantt-popover-top')).toBe(false);
    expect(standalonePopover.styleValues.get('--pm-gantt-popover-max-height')).toBe(`${GANTT_EXCLUSION_POPOVER_MAX_HEIGHT_PX}px`);
    expect(standalonePopover.getAttribute('data-desktop-placement')).toBeNull();
    expect(standalone.windowListeners()).toBe(2);
    expect(standalone.visualViewportListeners()).toBe(2);
    cleanupStandalone();
    expect(standalone.observers[0].disconnected).toBe(true);
    expect(standalone.windowListeners()).toBe(0);
    expect(standalone.visualViewportListeners()).toBe(0);
    expect(standalone.matchMediaListeners()).toBe(0);
    expect(standalonePopover.styleValues.size).toBe(0);
    expect(standalonePopover.attributes.size).toBe(0);

    // ── Contained disclosure: the container interior still holds the panel while it clears the fold.
    const contained = createMockWindow({ height: 900, width: 800 });
    contained.setViewport(800, 900, 250, 250);
    const container = new MockElement(mockRect(TOOLBAR_H, 472));
    const bar = new MockElement(mockRect(72, 164), container);
    const popover = new MockElement(mockRect(172, 400), container);
    const cleanupContained = observeDesktopExclusionPopoverLayout(
      popover as unknown as HTMLElement, bar as unknown as HTMLElement, contained.win,
    );
    expect(popover.getAttribute('data-desktop-placement')).toBeNull();
    expect(popover.styleValues.get('--pm-gantt-popover-top')).toBe('186px');
    expect(popover.styleValues.get('--pm-gantt-popover-max-height')).toBe('206px');
    assertBounds(popover, bar, 250, 472);
    expect(72 + Number.parseFloat(popover.styleValues.get('--pm-gantt-popover-top') ?? 'NaN') + 206)
      .toBeLessThanOrEqual(472 - POPOVER_INSET);

    // A container interior under 140px hands the panel to the visual viewport.
    container.setRect(mockRect(TOOLBAR_H, 350));
    contained.fireVisualViewportEvent('scroll');
    expect(popover.getAttribute('data-desktop-placement')).toBe('viewport');
    expect(popover.styleValues.get('--pm-gantt-popover-top')).toBe('258px');
    expect(popover.styleValues.get('--pm-gantt-popover-max-height')).toBe('234px');
    assertBounds(popover, bar, 250, 500);

    cleanupContained();
    expect(contained.observers[0].disconnected).toBe(true);
    expect(contained.windowListeners()).toBe(0);
    expect(contained.visualViewportListeners()).toBe(0);
    expect(contained.matchMediaListeners()).toBe(0);
    expect(popover.styleValues.size).toBe(0);
    expect(popover.attributes.size).toBe(0);
  });

  it('measures from the bar rather than the panel so upward shifts never feed back, and skips the phone sheet', () => {
    const mock = createMockWindow({ height: 500, width: 800 });
    const container = new MockElement(mockRect(TOOLBAR_H, 472));
    const bar = new MockElement(mockRect(72, 164), container);
    // The panel already shifted upward inside the container; the baseline stays the bar's.
    const popover = new MockElement(mockRect(40, 256), container);
    const layout = measureDesktopExclusionPopoverLayout(popover as unknown as HTMLElement, bar as unknown as HTMLElement, mock.win);
    expect(layout).toEqual({ placement: 'below', topPx: null, maxHeightPx: 292 });

    // Re-measuring after the panel moved is idempotent.
    popover.setRect(mockRect(120, 336));
    expect(measureDesktopExclusionPopoverLayout(popover as unknown as HTMLElement, bar as unknown as HTMLElement, mock.win)).toEqual(layout);

    // No container in the tree: the panel is bounded by the visual viewport alone.
    const standaloneBar = new MockElement(mockRect(72, 164));
    expect(measureDesktopExclusionPopoverLayout(popover as unknown as HTMLElement, standaloneBar as unknown as HTMLElement, mock.win))
      .toEqual({ placement: 'below', topPx: null, maxHeightPx: 320 });

    // Phone: the stylesheet's fixed bottom sheet wins, so nothing is published.
    mock.fireMatchMediaChange();
    expect(measureDesktopExclusionPopoverLayout(popover as unknown as HTMLElement, bar as unknown as HTMLElement, mock.win)).toBeNull();
  });

  it('keeps the fallback below-bar anchoring when the visual viewport is missing', () => {
    const mock = createMockWindow({ height: 500, width: 800 });
    (mock.win as unknown as { visualViewport: null }).visualViewport = null;
    const container = new MockElement(mockRect(TOOLBAR_H, 472));
    const bar = new MockElement(mockRect(72, 164), container);
    const popover = new MockElement(mockRect(172, 464), container);
    const layout = measureDesktopExclusionPopoverLayout(popover as unknown as HTMLElement, bar as unknown as HTMLElement, mock.win);
    expect(layout).toEqual({ placement: 'below', topPx: null, maxHeightPx: 292 });
  });

  it('recognizes the phone sheet without matchMedia after a fixed desktop viewport layout', () => {
    const mock = createMockWindow({ height: 200, width: 800, matchMedia: false });
    const container = new MockElement(mockRect(40, 172));
    const bar = new MockElement(mockRect(72, 164), container);
    const popover = new MockElement(mockRect(172, 400), container);

    // 800x200: the container interior is shorter than the panel floor, so the panel is pinned to the viewport.
    const cleanup = observeDesktopExclusionPopoverLayout(
      popover as unknown as HTMLElement, bar as unknown as HTMLElement, mock.win,
    );
    expect(popover.getAttribute('data-desktop-placement')).toBe('viewport');
    expect(popover.styleValues.get('--pm-gantt-popover-top')).toBe('8px');
    expect(popover.styleValues.get('--pm-gantt-popover-max-height')).toBe('184px');
    expect(popover.getAttribute('data-desktop-compact')).toBeNull();

    // 800x120 while `data-desktop-placement="viewport"` is already set: fixed desktop placement is not the phone sheet.
    mock.setViewport(800, 120);
    container.setRect(mockRect(40, 92));
    mock.fireWindowEvent('resize');
    expect(popover.getAttribute('data-desktop-placement')).toBe('viewport');
    expect(popover.getAttribute('data-desktop-compact')).toBe('true');
    expect(popover.styleValues.get('--pm-gantt-popover-top')).toBe('8px');
    expect(popover.styleValues.get('--pm-gantt-popover-max-height')).toBe('104px');

    // 390x200: the phone stylesheet pins a bottom sheet even while viewport placement is still applied.
    mock.setViewport(390, 200);
    container.setRect(mockRect(40, 172));
    expect(measureDesktopExclusionPopoverLayout(
      popover as unknown as HTMLElement, bar as unknown as HTMLElement, mock.win,
    )).toBeNull();
    expect(popover.getAttribute('data-desktop-placement')).toBe('viewport');
    mock.fireWindowEvent('resize');
    expect(popover.styleValues.size).toBe(0);
    expect(popover.attributes.size).toBe(0);
    expect(popover.styleValues.has('--pm-gantt-popover-max-height')).toBe(false);
    expect(popover.styleValues.has('--pm-gantt-popover-top')).toBe(false);
    expect(popover.getAttribute('data-desktop-placement')).toBeNull();
    expect(popover.getAttribute('data-desktop-compact')).toBeNull();

    // Back on desktop: 800x200 restores viewport placement, 1280x900 restores plain below-bar anchoring.
    mock.setViewport(800, 200);
    mock.fireWindowEvent('resize');
    expect(popover.getAttribute('data-desktop-placement')).toBe('viewport');
    expect(popover.styleValues.get('--pm-gantt-popover-top')).toBe('8px');
    expect(popover.styleValues.get('--pm-gantt-popover-max-height')).toBe('184px');

    mock.setViewport(1280, 900);
    container.setRect(mockRect(40, 872));
    bar.setRect(mockRect(72, 120));
    mock.fireWindowEvent('resize');
    expect(popover.getAttribute('data-desktop-placement')).toBeNull();
    expect(popover.getAttribute('data-desktop-compact')).toBeNull();
    expect(popover.styleValues.has('--pm-gantt-popover-top')).toBe(false);
    expect(popover.styleValues.get('--pm-gantt-popover-max-height')).toBe(`${GANTT_EXCLUSION_POPOVER_MAX_HEIGHT_PX}px`);

    expect(mock.observers[0].observed).toEqual([bar, container]);
    cleanup();
    expect(mock.observers[0].disconnected).toBe(true);
    expect(mock.windowListeners()).toBe(0);
    expect(mock.visualViewportListeners()).toBe(0);
    expect(mock.matchMediaListeners()).toBe(0);
    expect(popover.styleValues.size).toBe(0);
    expect(popover.attributes.size).toBe(0);
  });

  it('keeps a short wrapped empty state unclipped at the top and scrolls its disclosure trigger into reach', () => {
    const emptyBlock = /\.pm-gantt-view--empty \{([\s\S]*?)\n\}/.exec(viewCss)?.[1] ?? '';
    expect(emptyBlock).not.toBe('');
    // `flex-start` pins the padded bar below the top edge; the auto margins still centre the copy in free space.
    expect(emptyBlock).toContain('justify-content: flex-start;');
    expect(emptyBlock).not.toContain('justify-content: center');
    expect(emptyBlock).toContain('overflow-x: hidden;');
    expect(emptyBlock).toContain('overflow-y: auto;');
    expect(emptyBlock).toContain('padding: 32px;');
    expect(EMPTY_PADDING).toBe(32);
    expect(viewCss).toContain('.pm-gantt-view--empty > .pm-gantt-control-bar { align-self: stretch; flex: 0 0 auto; }');
    expect(viewCss).toContain('.pm-gantt-view--empty > .pm-gantt-view__empty-title { margin-top: auto; }');
    expect(viewCss).toContain('.pm-gantt-view--empty > .pm-gantt-view__empty-copy { margin-bottom: auto; }');

    // 800x200: the padded empty state leaves 132px of container for a 3-line wrapped bar.
    const containerTop = TOOLBAR_H, containerBottom = 200 - STATUS_H;
    const pinnedBarTop = containerTop + EMPTY_PADDING, pinnedBarBottom = pinnedBarTop + 132;
    expect(containerBottom).toBe(172);
    expect(pinnedBarTop).toBe(72);
    expect(pinnedBarBottom).toBe(204);
    expect(pinnedBarTop).toBeGreaterThanOrEqual(containerTop);
    expect(pinnedBarBottom - containerBottom).toBe(32);

    // Scrolling the empty state 32px brings the bottom wrapped row's disclosure trigger inside the scrollport.
    const scrolledBarTop = pinnedBarTop - EMPTY_PADDING, scrolledBarBottom = pinnedBarBottom - EMPTY_PADDING;
    expect(scrolledBarTop).toBe(40);
    expect(scrolledBarBottom).toBe(172);
    expect(scrolledBarTop).toBeGreaterThanOrEqual(containerTop);
    expect(scrolledBarBottom).toBeLessThanOrEqual(containerBottom);

    // Opening the disclosure there pins it to the visual viewport, inside [8, 192].
    const mock = createMockWindow({ height: 200, width: 800 });
    const container = new MockElement(mockRect(containerTop, containerBottom));
    const bar = new MockElement(mockRect(scrolledBarTop, scrolledBarBottom), container);
    const popover = new MockElement(mockRect(scrolledBarBottom + POPOVER_INSET, scrolledBarBottom + POPOVER_INSET + 120), container);
    const cleanup = observeDesktopExclusionPopoverLayout(
      popover as unknown as HTMLElement, bar as unknown as HTMLElement, mock.win,
    );
    expect(popover.getAttribute('data-desktop-placement')).toBe('viewport');
    expect(popover.styleValues.get('--pm-gantt-popover-top')).toBe('8px');
    expect(popover.styleValues.get('--pm-gantt-popover-max-height')).toBe('184px');
    const viewportTop = Number.parseFloat(popover.styleValues.get('--pm-gantt-popover-top') ?? 'NaN');
    const viewportMaxHeight = Number.parseFloat(popover.styleValues.get('--pm-gantt-popover-max-height') ?? 'NaN');
    expect(viewportTop).toBeGreaterThanOrEqual(POPOVER_INSET);
    expect(viewportTop + viewportMaxHeight).toBeLessThanOrEqual(200 - POPOVER_INSET);
    expect(container.listenerCount()).toBe(1);
    cleanup();
    expect(container.listenerCount()).toBe(0);
    expect(mock.observers[0].disconnected).toBe(true);
    expect(popover.styleValues.size).toBe(0);
    expect(popover.attributes.size).toBe(0);

    // 800x260: the container interior still holds the panel, so scrolling the empty state must re-sync it.
    const scrollMock = createMockWindow({ height: 260, width: 800 });
    const scrollContainer = new MockElement(mockRect(TOOLBAR_H, 260 - STATUS_H)); // 40..232
    const scrollBar = new MockElement(mockRect(TOOLBAR_H + EMPTY_PADDING, TOOLBAR_H + EMPTY_PADDING + 132), scrollContainer); // 72..204
    const scrollPopover = new MockElement(mockRect(212, 400), scrollContainer);
    const cleanupScroll = observeDesktopExclusionPopoverLayout(
      scrollPopover as unknown as HTMLElement, scrollBar as unknown as HTMLElement, scrollMock.win,
    );
    expect(scrollPopover.getAttribute('data-desktop-placement')).toBeNull();
    expect(scrollPopover.styleValues.get('--pm-gantt-popover-top')).toBe('-24px');
    expect(scrollPopover.styleValues.get('--pm-gantt-popover-max-height')).toBe('176px');
    expect(scrollContainer.listenerCount()).toBe(1);

    // Scrolling the empty container 40px moves the bar to 32..164 and re-syncs the panel inside [48, 224].
    scrollBar.setRect(mockRect(32, 164));
    scrollContainer.dispatch('scroll');
    expect(scrollPopover.getAttribute('data-desktop-placement')).toBeNull();
    expect(scrollPopover.styleValues.get('--pm-gantt-popover-top')).toBe('16px');
    expect(scrollPopover.styleValues.get('--pm-gantt-popover-max-height')).toBe('176px');
    const resyncedTop = 32 + Number.parseFloat(scrollPopover.styleValues.get('--pm-gantt-popover-top') ?? 'NaN');
    const resyncedMaxHeight = Number.parseFloat(scrollPopover.styleValues.get('--pm-gantt-popover-max-height') ?? 'NaN');
    expect(resyncedTop).toBeGreaterThanOrEqual(TOOLBAR_H + POPOVER_INSET);
    expect(resyncedTop + resyncedMaxHeight).toBeLessThanOrEqual(260 - STATUS_H - POPOVER_INSET);
    cleanupScroll();
    expect(scrollContainer.listenerCount()).toBe(0);
    expect(scrollMock.observers[0].disconnected).toBe(true);
    expect(scrollPopover.styleValues.size).toBe(0);
  });

  it('bounds a populated short wrapped bar inside the container or the visual viewport', () => {
    const cases = [
      { viewportHeight: 360, expected: 'below' },
      { viewportHeight: 280, expected: 'container' },
      { viewportHeight: 200, expected: 'viewport' },
    ] as const;
    for (const barHeight of [92, 132]) {
      for (const { viewportHeight, expected } of cases) {
        const mock = createMockWindow({ height: viewportHeight, width: 800 });
        const containerBottom = viewportHeight - STATUS_H;
        // A populated Gantt has no 32px empty-state padding: the bar starts at the container's top edge.
        const container = new MockElement(mockRect(TOOLBAR_H, containerBottom));
        const bar = new MockElement(mockRect(TOOLBAR_H, TOOLBAR_H + barHeight), container);
        const popover = new MockElement(mockRect(TOOLBAR_H + barHeight + POPOVER_INSET, TOOLBAR_H + barHeight + POPOVER_INSET), container);
        const cleanup = observeDesktopExclusionPopoverLayout(
          popover as unknown as HTMLElement, bar as unknown as HTMLElement, mock.win,
        );

        const maxHeight = Number.parseFloat(popover.styleValues.get('--pm-gantt-popover-max-height') ?? 'NaN');
        const hasTop = popover.styleValues.has('--pm-gantt-popover-top');
        const topOffset = hasTop ? Number.parseFloat(popover.styleValues.get('--pm-gantt-popover-top') ?? 'NaN') : null;
        expect(Number.isFinite(maxHeight)).toBe(true);
        expect(maxHeight).toBeLessThanOrEqual(GANTT_EXCLUSION_POPOVER_MAX_HEIGHT_PX);
        expect(popover.getAttribute('data-desktop-placement')).toBe(expected === 'viewport' ? 'viewport' : null);

        if (expected === 'viewport') {
          expect(topOffset).not.toBeNull();
          expect(topOffset ?? 0).toBeGreaterThanOrEqual(POPOVER_INSET);
          expect((topOffset ?? 0) + maxHeight).toBeLessThanOrEqual(viewportHeight - POPOVER_INSET);
        } else if (expected === 'container') {
          expect(topOffset).not.toBeNull();
          // `--pm-gantt-popover-top` is relative to the bar, which starts at the container's top edge.
          expect(TOOLBAR_H + (topOffset ?? 0)).toBeGreaterThanOrEqual(TOOLBAR_H + POPOVER_INSET);
          expect(TOOLBAR_H + (topOffset ?? 0) + maxHeight).toBeLessThanOrEqual(containerBottom - POPOVER_INSET);
        } else {
          expect(hasTop).toBe(false);
          const belowTop = TOOLBAR_H + barHeight + POPOVER_INSET;
          expect(belowTop).toBeGreaterThanOrEqual(TOOLBAR_H + POPOVER_INSET);
          expect(belowTop + maxHeight).toBeLessThanOrEqual(containerBottom - POPOVER_INSET);
        }

        expect(mock.observers).toHaveLength(1);
        cleanup();
        expect(mock.observers[0].disconnected).toBe(true);
        expect(container.listenerCount()).toBe(0);
        expect(mock.windowListeners()).toBe(0);
        expect(mock.visualViewportListeners()).toBe(0);
        expect(mock.matchMediaListeners()).toBe(0);
        expect(popover.styleValues.size).toBe(0);
        expect(popover.attributes.size).toBe(0);
      }
    }
  });

  it('re-measures the desktop disclosure synchronously across empty/populated transitions without a ResizeObserver tick', async () => {
    const globals = globalThis as unknown as Record<string, unknown>;
    const originalWindow = globals.window, originalDocument = globals.document;
    const mock = createMockWindow({ height: 340, width: 800 });
    const container = new MockElement(mockRect(TOOLBAR_H, 340 - STATUS_H)); // 40..312
    const bar = new MockElement(mockRect(TOOLBAR_H + EMPTY_PADDING, TOOLBAR_H + EMPTY_PADDING + 92), container); // 72..164
    const popover = new MockElement(mockRect(172, 400), container);
    const documentListeners = new Map<string, Set<() => void>>();
    const documentStub = {
      addEventListener: (type: string, listener: () => void): void => {
        const set = documentListeners.get(type) ?? new Set<() => void>();
        set.add(listener);
        documentListeners.set(type, set);
      },
      removeEventListener: (type: string, listener: () => void): void => { documentListeners.get(type)?.delete(listener); },
      listenerCount: (): number => [...documentListeners.values()].reduce((total, set) => total + set.size, 0),
      querySelector: (): null => null,
    };

    // Minimal hook runtime: refs attach during commit, before layout effects run (as React does).
    const states: unknown[] = [];
    const refs: { current: unknown }[] = [];
    const effects: { deps?: readonly unknown[]; cleanup?: void | (() => void) }[] = [];
    let stateIndex = 0, refIndex = 0, effectIndex = 0, pending: (() => void)[] = [];
    const depsChanged = (a?: readonly unknown[], b?: readonly unknown[]): boolean => !a || !b || a.length !== b.length || a.some((value, index) => !Object.is(value, b[index]));
    const useIsoEffect = (fn: () => void | (() => void), deps?: readonly unknown[]): void => {
      const index = effectIndex++;
      const slot = effects[index];
      if (slot !== undefined && !depsChanged(slot.deps, deps)) return;
      pending.push(() => { slot?.cleanup?.(); effects[index] = { deps, cleanup: fn() }; });
    };
    const react = {
      useState: (init: unknown) => {
        const index = stateIndex++;
        if (!(index in states)) states[index] = typeof init === 'function' ? (init as () => unknown)() : init;
        return [states[index], (next: unknown) => { states[index] = typeof next === 'function' ? (next as (value: unknown) => unknown)(states[index]) : next; }];
      },
      useRef: (init: unknown) => (refs[refIndex++] ??= { current: init }),
      useMemo: (fn: () => unknown) => fn(),
      useEffect: useIsoEffect,
      useLayoutEffect: useIsoEffect,
    };
    const renderBar = (hook: (props: unknown) => unknown, props: unknown): unknown => {
      stateIndex = refIndex = effectIndex = 0; pending = [];
      const out = hook(props);
      refs[1].current = bar; // barRef
      refs[2].current = popover; // popoverRef
      for (const run of pending) run();
      return out;
    };
    const unmount = (): void => { for (const slot of effects) { slot?.cleanup?.(); if (slot !== undefined) slot.cleanup = undefined; } };
    const baseProps = {
      dateWindowStart: '2026-01-01', dateWindowEnd: '2026-06-30', granularity: 'week',
      undatedCount: 2, outOfWindowCount: 0, onChangeWindow: () => undefined, openExclusionKind: 'undated',
    };

    globals.window = mock.win; globals.document = documentStub;
    try {
      vi.resetModules();
      vi.doMock('react', () => ({ __esModule: true, default: {}, ...react }));
      const { GanttControlBar: hookedBar } = await import('./GanttControlBar');
      const mount = (props: Record<string, unknown>): unknown => renderBar(hookedBar as unknown as (p: unknown) => unknown, props);

      // 1. Empty mount: the bar sits below the 32px empty-state padding.
      mount({ ...baseProps });
      expect(mock.observers).toHaveLength(1);
      expect(mock.observers[0].observed).toEqual([bar, container]);
      expect(popover.getAttribute('data-desktop-placement')).toBeNull();
      expect(popover.styleValues.get('--pm-gantt-popover-top')).toBe('-24px');
      expect(popover.styleValues.get('--pm-gantt-popover-max-height')).toBe('256px');
      expect(container.listenerCount()).toBe(1);

      // 2. Empty -> populated: the Fit button mounts and the empty-state padding collapses; no ResizeObserver tick.
      bar.setRect(mockRect(TOOLBAR_H, TOOLBAR_H + 92)); // 40..132
      mount({ ...baseProps, onResetToProjectSpan: () => undefined });
      expect(mock.observers).toHaveLength(2);
      expect(mock.observers[0].disconnected).toBe(true);
      expect(mock.observers[1].disconnected).toBe(false);
      expect(mock.observers[1].observed).toEqual([bar, container]);
      expect(popover.getAttribute('data-desktop-placement')).toBeNull();
      expect(popover.styleValues.has('--pm-gantt-popover-top')).toBe(false);
      expect(popover.styleValues.get('--pm-gantt-popover-max-height')).toBe('164px');
      expect(container.listenerCount()).toBe(1);

      // 3. A fresh callback reference must not resubscribe: the deps compare presence, not identity.
      mount({ ...baseProps, onResetToProjectSpan: () => undefined });
      expect(mock.observers).toHaveLength(2);
      expect(mock.observers[1].disconnected).toBe(false);
      expect(popover.styleValues.get('--pm-gantt-popover-max-height')).toBe('164px');
      expect(container.listenerCount()).toBe(1);

      // 4. Populated -> empty: the Fit button unmounts and the padded empty state returns.
      bar.setRect(mockRect(TOOLBAR_H + EMPTY_PADDING, TOOLBAR_H + EMPTY_PADDING + 92)); // 72..164
      mount({ ...baseProps });
      expect(mock.observers).toHaveLength(3);
      expect(mock.observers[1].disconnected).toBe(true);
      expect(mock.observers[2].disconnected).toBe(false);
      expect(popover.styleValues.get('--pm-gantt-popover-top')).toBe('-24px');
      expect(popover.styleValues.get('--pm-gantt-popover-max-height')).toBe('256px');

      // 5. Teardown leaves nothing behind.
      unmount();
      expect(mock.observers[2].disconnected).toBe(true);
      expect(container.listenerCount()).toBe(0);
      expect(mock.windowListeners()).toBe(0);
      expect(mock.visualViewportListeners()).toBe(0);
      expect(mock.matchMediaListeners()).toBe(0);
      expect(documentStub.listenerCount()).toBe(0);
      expect(popover.styleValues.size).toBe(0);
      expect(popover.attributes.size).toBe(0);
    } finally {
      vi.doUnmock('react');
      vi.resetModules();
      globals.window = originalWindow;
      globals.document = originalDocument;
    }
  });
});
