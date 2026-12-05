/**
 * ExportPreviewModal — one-sentence export scope preview with confirm/cancel
 * (Story 8.1 Task 7, AC3/AC4; UAT #5 format picker).
 *
 * Shows exactly the resolved scope sentence before the user can confirm
 * generation, plus a PPTX/DOCX format selector. The default format follows the
 * invoking view (Gantt → PowerPoint, Outline/Visual → Word); the user may
 * switch it before confirming.
 */

import React, { useEffect, useRef, useState } from 'react';
import type { ViewScope } from '../../../contracts/view-scope';
import type { ExportFormat } from '../../../contracts/export-protocol';
import { focusableWithin, useShellMode } from '../shell/responsive';
import './export-preview-modal.css';

export interface ExportPreviewModalProps {
  readonly sentence: string;
  readonly scope: ViewScope;
  readonly defaultFormat: ExportFormat;
  readonly onClose: () => void;
  readonly onConfirm: (format: ExportFormat) => void;
}

export function defaultExportFormatForScope(scope: ViewScope): ExportFormat {
  return scope.kind === 'GanttVisible' ? 'pptx' : 'docx';
}

export const ExportPreviewModal: React.FC<ExportPreviewModalProps> = ({
  sentence,
  scope,
  defaultFormat,
  onClose,
  onConfirm,
}) => {
  const [format, setFormat] = useState<ExportFormat>(defaultFormat);
  const panelRef = useRef<HTMLDivElement>(null);
  /** The control that opened the preview; focus returns there on close. */
  const triggerFocusRef = useRef<HTMLElement | null>(null);
  // Below 768px the preview is a full-width panel covering the app, so Tab
  // stays inside it. Desktop keeps its current (non-trapping) behaviour.
  const isPhonePanel = useShellMode() === 'phone';

  useEffect(() => {
    const trigger = document.activeElement;
    triggerFocusRef.current =
      trigger instanceof HTMLElement && trigger !== document.body ? trigger : null;
    return () => {
      const element = triggerFocusRef.current;
      triggerFocusRef.current = null;
      if (element?.isConnected) element.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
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
  }, [isPhonePanel, onClose]);

  return (
    <div className="pm-export-preview__backdrop" role="dialog" aria-modal="true" aria-labelledby="export-preview-title">
      <div ref={panelRef} className="pm-export-preview pm-phone-panel">
        <div className="pm-export-preview__header pm-phone-panel__header">
          <h2 id="export-preview-title" className="pm-export-preview__title">
            Export Preview
          </h2>
          <button
            type="button"
            className="pm-export-preview__close-btn pm-phone-panel__close"
            onClick={onClose}
            aria-label="Close export preview"
          >
            ✕
          </button>
        </div>
        <div className="pm-export-preview__body pm-phone-panel__body">
          <p className="pm-export-preview__sentence" data-testid="export-preview-sentence">
            {sentence}
          </p>
          <div className="pm-export-preview__format" role="radiogroup" aria-label="Export format">
            <button
              type="button"
              role="radio"
              aria-checked={format === 'pptx'}
              data-testid="export-format-pptx"
              className={`pm-export-preview__format-btn ${format === 'pptx' ? 'pm-export-preview__format-btn--selected' : ''}`}
              onClick={() => setFormat('pptx')}
            >
              PowerPoint (.pptx)
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={format === 'docx'}
              data-testid="export-format-docx"
              className={`pm-export-preview__format-btn ${format === 'docx' ? 'pm-export-preview__format-btn--selected' : ''}`}
              onClick={() => setFormat('docx')}
            >
              Word (.docx)
            </button>
          </div>
        </div>
        <div className="pm-export-preview__actions pm-phone-panel__footer">
          <button
            type="button"
            className="pm-export-preview__btn pm-export-preview__btn--secondary"
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="button"
            className="pm-export-preview__btn pm-export-preview__btn--primary"
            data-testid="export-confirm"
            onClick={() => onConfirm(format)}
          >
            Confirm
          </button>
        </div>
      </div>
    </div>
  );
};
