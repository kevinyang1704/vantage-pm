/**
 * Accessible date editor dialog for Gantt bars (Story 7.8, NFR-10, EXPERIENCE.md).
 *
 * Provides a fully keyboard-accessible modal alternative to drag-and-drop authoring.
 * Supports start date, end date, duration, and explicit override toggling.
 *
 * Mobile browser release: a timeline bar tap opens this dialog on phones, so it
 * opts into the shared phone-panel contract
 * (`src/adapters/ui/phone-panel.css`). Below 768px the dialog is a full-width
 * panel whose header and Cancel / Save Schedule row stay put while only the
 * body scrolls; the footer is pinned to the visual viewport so it stays above
 * the on-screen keyboard. Every control meets the 44px touch floor, Escape
 * dismisses the dialog, Tab stays inside it on phones, and focus returns to the
 * bar that opened it. Desktop keeps the centred 380px dialog unchanged.
 */

import React, { useState, useEffect, useRef } from 'react';
import { Temporal } from 'temporal-polyfill';
import { isValidIsoDate } from '../../../domain/tree/schedule.policy';
import { focusableWithin, useShellMode } from '../../../adapters/ui/shell/responsive';
import './GanttDateEditorDialog.css';

/** Id shared by the form and the submit button that lives in the footer. */
const FORM_ID = 'gantt-date-editor-form';

/** Narrower than `GanttRow`: undated items have no bar row. `canClear` is false for derived spans. */
export type GanttDateEditorTarget = Readonly<{ nodeId: string; title: string; startDate: string | null; endDate: string | null; canClear?: boolean }>;

export type GanttScheduleDraftValidation =
  | Readonly<{ ok: true; startDate: string; endDate: string; durationDays: number }>
  | Readonly<{ ok: false; error: string }>;

export function validateGanttScheduleDraft(startDate: string, endDate: string): GanttScheduleDraftValidation {
  const error = !isValidIsoDate(startDate) ? 'Start date must be a valid ISO date (YYYY-MM-DD)'
    : !isValidIsoDate(endDate) ? 'End date must be a valid ISO date (YYYY-MM-DD)'
    : startDate > endDate ? 'Start date cannot be after end date' : null;
  if (error !== null) return Object.freeze({ ok: false, error });
  const days = Temporal.PlainDate.from(startDate).until(Temporal.PlainDate.from(endDate), { largestUnit: 'day' }).days;
  return Object.freeze({ ok: true, startDate, endDate, durationDays: days + 1 });
}

export const shouldShowClearDates = (row: GanttDateEditorTarget, hasOnClear: boolean): boolean => hasOnClear && (row.canClear ?? Boolean(row.startDate || row.endDate));

export interface GanttDateEditorDialogProps {
  readonly row: GanttDateEditorTarget;
  readonly isOpen: boolean;
  readonly onClose: () => void;
  readonly onSave: (patch: {
    startDate: string;
    endDate: string;
    durationDays: number;
  }) => void;
  readonly onClear?: () => void;
  readonly resolveFallbackFocus?: () => HTMLElement | null;
}

export function GanttDateEditorDialog({
  row,
  isOpen,
  onClose,
  onSave,
  onClear,
  resolveFallbackFocus,
}: GanttDateEditorDialogProps): React.JSX.Element | null {
  const [startDate, setStartDate] = useState(row.startDate ?? '');
  const [endDate, setEndDate] = useState(row.endDate ?? '');
  const [error, setError] = useState<string | null>(null);
  const firstInputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  /** The bar (or control) that opened the dialog; focus returns there on close. */
  const triggerFocusRef = useRef<HTMLElement | null>(null);
  /** Focus target when this edit removed the trigger; read at close time. */
  const resolveFallbackFocusRef = useRef(resolveFallbackFocus);
  resolveFallbackFocusRef.current = resolveFallbackFocus;
  // Below 768px the dialog covers the app, so it is a modal surface (Tab
  // contained). Above it the dialog is a centred card over a scrim and the
  // existing behaviour is untouched.
  const isPhonePanel = useShellMode() === 'phone';

  // Remember where focus came from and return it there when the dialog closes.
  // Declared before the initial-focus effect so the capture still sees the
  // trigger rather than the dialog's own first input.
  useEffect(() => {
    if (!isOpen) return;
    const trigger = document.activeElement;
    triggerFocusRef.current =
      trigger instanceof HTMLElement && trigger !== document.body ? trigger : null;
    return () => {
      const element = triggerFocusRef.current;
      triggerFocusRef.current = null;
      const target = element?.isConnected ? element : resolveFallbackFocusRef.current?.();
      if (target?.isConnected) target.focus({ preventScroll: true });
    };
  }, [isOpen]);

  useEffect(() => {
    if (isOpen) {
      setStartDate(row.startDate ?? '');
      setEndDate(row.endDate ?? '');
      setError(null);
      const frame = setTimeout(() => firstInputRef.current?.focus(), 50);
      return () => clearTimeout(frame);
    }
    return undefined;
  }, [isOpen, row.nodeId, row.startDate, row.endDate]);

  // Escape dismisses the dialog; below 768px Tab stays inside it (the phone
  // panel is the whole surface). Bubble phase plus `defaultPrevented` keeps a
  // control's own key handling authoritative.
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== 'Tab' || !isPhonePanel || event.defaultPrevented) return;
      const panel = panelRef.current;
      const focusable = focusableWithin(panel);
      if (!panel || focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (!(active instanceof Node) || !panel.contains(active)) {
        event.preventDefault();
        first.focus();
        return;
      }
      if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
        return;
      }
      if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, isPhonePanel, onClose]);

  if (!isOpen) return null;

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const validation = validateGanttScheduleDraft(startDate, endDate);
    if (!validation.ok) {
      setError(validation.error);
      return;
    }
    onSave({ startDate, endDate, durationDays: validation.durationDays });
    onClose();
  }

  return (
    <div
      role="presentation"
      className="pm-gantt-dialog-overlay"
      onClick={onClose}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="gantt-editor-title"
        onClick={(e) => e.stopPropagation()}
        className="pm-gantt-dialog pm-phone-panel"
      >
        {/* Phone treatment: the title row pins; otherwise this wrapper is
            `display: contents` so the desktop card keeps its original flow. */}
        <div className="pm-gantt-dialog__header pm-phone-panel__header">
          <h2 id="gantt-editor-title" className="pm-gantt-dialog__title">
            Edit Schedule: {row.title || 'Untitled'}
          </h2>
          <button
            type="button"
            className="pm-gantt-dialog__close pm-phone-panel__close"
            aria-label="Close schedule editor"
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        <div className="pm-gantt-dialog__body pm-phone-panel__body">
          {error && (
            <div role="alert" className="pm-gantt-dialog__error">
              {error}
            </div>
          )}

          <form id={FORM_ID} onSubmit={handleSubmit}>
            <div className="pm-gantt-dialog__field">
              <label htmlFor="gantt-start-date" className="pm-gantt-dialog__label">
                Start Date (YYYY-MM-DD)
              </label>
              <input
                id="gantt-start-date"
                ref={firstInputRef}
                type="date"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                className="pm-gantt-dialog__input"
              />
            </div>

            <div className="pm-gantt-dialog__field pm-gantt-dialog__field--last">
              <label htmlFor="gantt-end-date" className="pm-gantt-dialog__label">
                End Date (YYYY-MM-DD)
              </label>
              <input
                id="gantt-end-date"
                type="date"
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
                className="pm-gantt-dialog__input"
              />
            </div>
          </form>
        </div>

        {/* Commit / cancel. On a phone this is the pinned footer above the
            on-screen keyboard; the submit button reaches the form through its
            `form` attribute. */}
        <GanttDateEditorActions
          showClear={shouldShowClearDates(row, Boolean(onClear))}
          onClose={onClose}
          onClear={onClear ? () => { onClear(); onClose(); } : undefined}
        />
      </div>
    </div>
  );
}

/** Footer actions; hook-free so tests can drive the real click handlers. */
export function GanttDateEditorActions({ showClear, onClose, onClear }: { readonly showClear: boolean; readonly onClose: () => void; readonly onClear?: () => void }): React.JSX.Element {
  return (
    <div className="pm-gantt-dialog__actions pm-phone-panel__footer">
      {showClear && <button type="button" data-testid="gantt-dialog-clear" className="pm-gantt-dialog__btn pm-gantt-dialog__btn--clear" onClick={onClear}>Clear Dates</button>}
      <button type="button" onClick={onClose} className="pm-gantt-dialog__btn pm-gantt-dialog__btn--cancel">Cancel</button>
      <button type="submit" form={FORM_ID} className="pm-gantt-dialog__btn pm-gantt-dialog__btn--save">Save Schedule</button>
    </div>
  );
}
