/**
 * ExportPreviewModal — one-sentence export scope preview with confirm/cancel
 * (Story 8.1 Task 7, AC3/AC4; UAT #5 format picker).
 *
 * Shows exactly the resolved scope sentence before the user can confirm
 * generation, plus a PPTX/DOCX format selector. The default format follows the
 * invoking view (Gantt → PowerPoint, Outline/Visual → Word); the user may
 * switch it before confirming.
 */

import React, { useEffect, useReducer, useRef } from 'react';
import type { ViewScope } from '../../../contracts/view-scope';
import type { ExportFormat } from '../../../contracts/export-protocol';
import type { DocxExportOptions, DocxProjectionCounts } from '../../../contracts/document';
import { resolveDocxExportOptions } from '../../../contracts/document';
import { applyDocxOptionsToPreview } from '../../../application/export/project-document';
import { appendDocxPreviewToSentence } from '../../../application/export/format-export-scope-sentence';
import { focusableWithin, useShellMode } from '../shell/responsive';
import './export-preview-modal.css';

export interface ExportPreviewModalProps {
  readonly sentence: string;
  readonly scope: ViewScope;
  readonly defaultFormat: ExportFormat;
  /** Authored Word counts (from summarizeDocxExportCounts) shown when Word is selected. */
  readonly docxCounts?: DocxProjectionCounts;
  readonly initialDocxOptions?: Partial<DocxExportOptions>;
  readonly busy?: boolean; // a confirmation is in flight: Confirm + formats lock
  readonly onClose: () => void;
  readonly onConfirm: (format: ExportFormat, docxOptions: DocxExportOptions) => void;
}

export interface ExportPreviewDialogState extends DocxExportOptions {
  readonly format: ExportFormat;
}

export type ExportPreviewDialogAction =
  | { readonly type: 'setFormat'; readonly format: ExportFormat }
  | { readonly type: 'setIncludeBriefs'; readonly value: boolean }
  | { readonly type: 'setIncludeOpenQuestions'; readonly value: boolean };

export function createExportPreviewDialogState(
  defaultFormat: ExportFormat,
  initialDocxOptions?: Partial<DocxExportOptions>,
): ExportPreviewDialogState {
  return Object.freeze({ format: defaultFormat, ...resolveDocxExportOptions(initialDocxOptions) });
}

export function reduceExportPreviewDialogState(
  state: ExportPreviewDialogState,
  action: ExportPreviewDialogAction,
): ExportPreviewDialogState {
  switch (action.type) {
    case 'setFormat':
      return Object.freeze({ ...state, format: action.format });
    case 'setIncludeBriefs':
      return Object.freeze({ ...state, includeBriefs: action.value });
    case 'setIncludeOpenQuestions':
      return Object.freeze({ ...state, includeOpenQuestions: action.value });
  }
}

/** Summary scopes (Forecast/Overview) export tables, not narrative sections. */
export function isSummaryViewScope(kind?: ViewScope['kind']): boolean {
  return kind === 'ForecastSummary' || kind === 'Overview';
}

/** The Word preview line appends brief/criteria/open-question counts; PowerPoint keeps the base sentence. */
export function resolvePreviewSentence(
  baseSentence: string,
  format: ExportFormat,
  docxCounts?: DocxProjectionCounts,
  docxOptions?: Partial<DocxExportOptions>,
  scopeKind?: ViewScope['kind'],
): string {
  if (isSummaryViewScope(scopeKind)) return baseSentence;
  if (format !== 'docx' || !docxCounts) return baseSentence;
  return appendDocxPreviewToSentence(baseSentence, applyDocxOptionsToPreview(docxCounts, docxOptions));
}

export interface ExportPreviewModalViewProps {
  readonly state: ExportPreviewDialogState;
  readonly dispatch: (action: ExportPreviewDialogAction) => void;
  readonly sentence: string;
  /** Resolved scope; drives summary-view behaviour (callouts, hidden Word narrative options). */
  readonly scope?: ViewScope;
  readonly docxCounts?: DocxProjectionCounts;
  readonly busy?: boolean; // a confirmation is in flight
  readonly onClose: () => void;
  readonly onConfirm: (format: ExportFormat, docxOptions: DocxExportOptions) => void;
  readonly panelRef?: React.Ref<HTMLDivElement>;
}

export function defaultExportFormatForScope(scope: ViewScope): ExportFormat {
  return scope.kind === 'GanttVisible' ? 'pptx' : 'docx';
}

export const ExportPreviewModal: React.FC<ExportPreviewModalProps> = ({
  sentence,
  scope,
  defaultFormat,
  docxCounts,
  initialDocxOptions,
  busy,
  onClose,
  onConfirm,
}) => {
  const [state, dispatch] = useReducer(
    reduceExportPreviewDialogState,
    { defaultFormat, initialDocxOptions },
    (init) => createExportPreviewDialogState(init.defaultFormat, init.initialDocxOptions),
  );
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
    <ExportPreviewModalView
      state={state}
      dispatch={dispatch}
      sentence={sentence}
      scope={scope}
      docxCounts={docxCounts}
      busy={busy}
      onClose={onClose}
      onConfirm={onConfirm}
      panelRef={panelRef}
    />
  );
};

export const ExportPreviewModalView: React.FC<ExportPreviewModalViewProps> = ({
  state,
  dispatch,
  sentence,
  scope,
  docxCounts,
  busy = false,
  onClose,
  onConfirm,
  panelRef,
}) => {
  const { format } = state;
  const summaryScope = isSummaryViewScope(scope?.kind);
  const blockedItemCount =
    scope?.kind === 'ForecastSummary' ? scope.blockedItemIds.length : 0;
  const docxOptions: DocxExportOptions = Object.freeze({
    includeBriefs: state.includeBriefs,
    includeOpenQuestions: state.includeOpenQuestions,
  });
  const authored = docxCounts ? applyDocxOptionsToPreview(docxCounts) : null;
  // FP-6752346b (Slice 3a): Forecast summaries export a PowerPoint deck; Overview's arrives in Slice 3b.
  const pptxUnavailable = scope?.kind === 'Overview';
  const pptxDisabled = pptxUnavailable || busy;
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
            data-testid="export-close"
            onClick={onClose}
            aria-label="Close export preview"
          >
            ✕
          </button>
        </div>
        <div className="pm-export-preview__body pm-phone-panel__body">
          <p className="pm-export-preview__sentence" data-testid="export-preview-sentence">
            {resolvePreviewSentence(sentence, format, docxCounts, docxOptions, scope?.kind)}
          </p>
          {scope?.kind === 'ForecastSummary' && blockedItemCount > 0 && (
            <div
              className="pm-export-preview__callout pm-export-preview__callout--warning"
              role="note"
              data-testid="export-conditional-blocker-callout"
            >
              <p className="pm-export-preview__callout-title">
                {`Conditional forecast (${blockedItemCount} blocked ${blockedItemCount === 1 ? 'item' : 'items'})`}
              </p>
              <p className="pm-export-preview__callout-text">
                Blocked items are scheduled with no assumed delay; completion dates in this export may slip.
              </p>
              <ul className="pm-export-preview__callout-list">
                {scope.blockedItemIds.map((id, index) => (
                  <li key={id} className="pm-export-preview__callout-item">
                    {scope.blockedItemTitles[index] ?? id}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="pm-export-preview__format" role="radiogroup" aria-label="Export format">
            <button
              type="button"
              role="radio"
              aria-checked={format === 'pptx'}
              aria-disabled={pptxDisabled}
              disabled={pptxDisabled}
              title={pptxUnavailable ? 'PowerPoint summaries are not available for this scope yet.' : undefined}
              data-testid="export-format-pptx"
              className={`pm-export-preview__format-btn ${format === 'pptx' ? 'pm-export-preview__format-btn--selected' : ''}`}
              onClick={() => {
                if (!pptxDisabled) dispatch({ type: 'setFormat', format: 'pptx' });
              }}
            >
              PowerPoint (.pptx)
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={format === 'docx'}
              aria-disabled={busy}
              disabled={busy}
              data-testid="export-format-docx"
              className={`pm-export-preview__format-btn ${format === 'docx' ? 'pm-export-preview__format-btn--selected' : ''}`}
              onClick={() => dispatch({ type: 'setFormat', format: 'docx' })}
            >
              Word (.docx)
            </button>
          </div>
          {format === 'docx' && !summaryScope && (
            <fieldset className="pm-export-preview__options" data-testid="export-docx-options">
              <legend className="pm-export-preview__options-legend">Word content</legend>
              <label className="pm-export-preview__option">
                <input
                  type="checkbox"
                  className="pm-export-preview__option-checkbox"
                  data-testid="export-option-include-briefs"
                  checked={state.includeBriefs}
                  onChange={(event) => dispatch({ type: 'setIncludeBriefs', value: event.target.checked })}
                />
                {`Include brief sections${authored ? ` (${authored.authoredBriefItemCount})` : ''}`}
              </label>
              <label className="pm-export-preview__option">
                <input
                  type="checkbox"
                  className="pm-export-preview__option-checkbox"
                  data-testid="export-option-include-open-questions"
                  checked={state.includeOpenQuestions}
                  onChange={(event) => dispatch({ type: 'setIncludeOpenQuestions', value: event.target.checked })}
                />
                {`Include open questions${authored ? ` (${authored.authoredOpenQuestionCount})` : ''}`}
              </label>
            </fieldset>
          )}
        </div>
        <div className="pm-export-preview__actions pm-phone-panel__footer">
          <button
            type="button"
            className="pm-export-preview__btn pm-export-preview__btn--secondary"
            data-testid="export-cancel"
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="button"
            className="pm-export-preview__btn pm-export-preview__btn--primary"
            data-testid="export-confirm"
            aria-busy={busy}
            aria-disabled={busy}
            disabled={busy}
            onClick={() => onConfirm(format, docxOptions)}
          >
            Confirm
          </button>
        </div>
      </div>
    </div>
  );
};
