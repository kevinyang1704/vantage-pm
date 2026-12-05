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
import type { GanttRow } from '../../../contracts/gantt';
import { isValidIsoDate } from '../../../domain/tree/schedule.policy';
import { focusableWithin, useShellMode } from '../../../adapters/ui/shell/responsive';
import './GanttDateEditorDialog.css';

/** Id shared by the form and the submit button that lives in the footer. */
const FORM_ID = 'gantt-date-editor-form';

export interface GanttDateEditorDialogProps {
  readonly row: GanttRow;
  readonly isOpen: boolean;
  readonly onClose: () => void;
  readonly onSave: (patch: {
    startDate: string;
    endDate: string;
    durationDays: number;
  }) => void;
}

export function GanttDateEditorDialog({
  row,
  isOpen,
  onClose,
  onSave,
}: GanttDateEditorDialogProps): React.JSX.Element | null {
  const [startDate, setStartDate] = useState(row.startDate);
  const [endDate, setEndDate] = useState(row.endDate);
  const [error, setError] = useState<string | null>(null);
  const firstInputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  /** The bar (or control) that opened the dialog; focus returns there on close. */
  const triggerFocusRef = useRef<HTMLElement | null>(null);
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
      if (element?.isConnected) element.focus({ preventScroll: true });
    };
  }, [isOpen]);

  useEffect(() => {
    if (isOpen) {
      setStartDate(row.startDate);
      setEndDate(row.endDate);
      setError(null);
      const frame = setTimeout(() => firstInputRef.current?.focus(), 50);
      return () => clearTimeout(frame);
    }
    return undefined;
  }, [isOpen, row.startDate, row.endDate]);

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
    if (!isValidIsoDate(startDate)) {
      setError('Start date must be a valid ISO date (YYYY-MM-DD)');
      return;
    }
    if (!isValidIsoDate(endDate)) {
      setError('End date must be a valid ISO date (YYYY-MM-DD)');
      return;
    }
    if (startDate > endDate) {
      setError('Start date cannot be after end date');
      return;
    }

    // Calculate duration in days
    const start = new Date(startDate);
    const end = new Date(endDate);
    const diffTime = Math.abs(end.getTime() - start.getTime());
    const durationDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24)) + 1;

    onSave({ startDate, endDate, durationDays });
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
        <div className="pm-gantt-dialog__actions pm-phone-panel__footer">
          <button
            type="button"
            onClick={onClose}
            className="pm-gantt-dialog__btn pm-gantt-dialog__btn--cancel"
          >
            Cancel
          </button>
          <button
            type="submit"
            form={FORM_ID}
            className="pm-gantt-dialog__btn pm-gantt-dialog__btn--save"
          >
            Save Schedule
          </button>
        </div>
      </div>
    </div>
  );
}
