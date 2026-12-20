/**
 * ExportPreviewModal Word options (FP-99046823).
 *
 * Vitest runs in Node without a DOM, so the dialog is driven through its pure
 * state reducer and the presentational `ExportPreviewModalView`: each step
 * renders the view, finds the live element by `data-testid`, and invokes its
 * real `onClick` / `onChange` handler.
 */

import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import type { ForecastSummaryScope, OverviewScope, ViewScope } from '../../../contracts/view-scope';
import type { WorkspaceProjectRow } from '../../../contracts/workspace-overview';
import type { DocxProjectionCounts } from '../../../contracts/document';
import {
  ExportPreviewModal,
  ExportPreviewModalView,
  createExportPreviewDialogState,
  isSummaryViewScope,
  reduceExportPreviewDialogState,
  resolvePreviewSentence,
  type ExportPreviewDialogAction,
  type ExportPreviewDialogState,
} from './export-preview-modal';

type Props = Record<string, unknown> & { children?: ReactNode };

const BASE = '2 themes · 3 features';
const counts: DocxProjectionCounts = Object.freeze({
  sectionCount: 5,
  sectionBriefCount: 3,
  criterionBriefCount: 1,
  briefItemCount: 4,
  itemsWithCriteriaCount: 2,
  acceptanceCriteriaCount: 5,
  openQuestionItemCount: 2,
  openQuestionCount: 3,
});

const scope: ViewScope = {
  kind: 'OutlineVisible',
  projectId: '019ffe30-0000-7000-8000-000000000001',
  projectRevision: 1,
  zoomRootId: null,
  orderedNodeIds: [],
  excluded: [],
};

function expand(node: ReactNode): ReactNode {
  if (isValidElement(node) && typeof node.type === 'function') {
    const render = node.type as (props: unknown) => ReactNode;
    return expand(render(node.props));
  }
  return node;
}

function findByTestId(node: ReactNode, testId: string): ReactElement<Props> | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findByTestId(child, testId);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const props = node.props as Props;
  if (props['data-testid'] === testId) return node as ReactElement<Props>;
  return findByTestId(props.children, testId);
}

function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (isValidElement(node)) return textOf((node.props as Props).children);
  return '';
}

function labelTextOf(tree: ReactNode, checkboxTestId: string): string {
  const options = findByTestId(tree, 'export-docx-options');
  const labels = ([] as ReactNode[]).concat(options?.props.children ?? []);
  for (const label of labels) {
    if (findByTestId(label, checkboxTestId)) return textOf(label);
  }
  throw new Error(`label for ${checkboxTestId} not found`);
}

describe('ExportPreviewModalView interactive Word options', () => {
  it('drives format and checkbox changes through live handlers to onConfirm', () => {
    let state: ExportPreviewDialogState = createExportPreviewDialogState('pptx');
    const dispatch = (action: ExportPreviewDialogAction) => {
      state = reduceExportPreviewDialogState(state, action);
    };
    const onConfirm = vi.fn();
    const render = () =>
      expand(createElement(ExportPreviewModalView, { state, dispatch, sentence: BASE, docxCounts: counts, onClose: () => {}, onConfirm }));
    const sentence = (tree: ReactNode) => textOf(findByTestId(tree, 'export-preview-sentence'));
    const click = (tree: ReactNode, testId: string) => (findByTestId(tree, testId)?.props.onClick as () => void)();
    const toggle = (tree: ReactNode, testId: string, checked: boolean) =>
      (findByTestId(tree, testId)?.props.onChange as (e: { target: { checked: boolean } }) => void)({ target: { checked } });

    let tree = render();
    expect(findByTestId(tree, 'export-docx-options')).toBeNull();
    expect(sentence(tree)).toBe(BASE);

    click(tree, 'export-format-docx');
    tree = render();
    expect(findByTestId(tree, 'export-docx-options')).not.toBeNull();
    expect(findByTestId(tree, 'export-option-include-briefs')?.props.checked).toBe(true);
    expect(findByTestId(tree, 'export-option-include-open-questions')?.props.checked).toBe(true);
    expect(sentence(tree)).toBe(`${BASE} · 4 briefs · 2 items with acceptance criteria (5) · 3 open questions`);

    toggle(tree, 'export-option-include-briefs', false);
    tree = render();
    expect(sentence(tree)).toBe(`${BASE} · 0 briefs · 2 items with acceptance criteria (5) · 3 open questions`);
    toggle(tree, 'export-option-include-open-questions', false);
    tree = render();
    expect(sentence(tree)).toBe(`${BASE} · 0 briefs · 2 items with acceptance criteria (5) · 0 open questions`);
    expect(labelTextOf(tree, 'export-option-include-briefs')).toBe('Include brief sections (4)');
    expect(labelTextOf(tree, 'export-option-include-open-questions')).toBe('Include open questions (3)');

    click(tree, 'export-format-pptx');
    tree = render();
    expect(findByTestId(tree, 'export-docx-options')).toBeNull();
    expect(sentence(tree)).toBe(BASE);
    click(tree, 'export-format-docx');
    tree = render();
    expect(findByTestId(tree, 'export-option-include-briefs')?.props.checked).toBe(false);
    expect(findByTestId(tree, 'export-option-include-open-questions')?.props.checked).toBe(false);

    click(tree, 'export-confirm');
    expect(onConfirm).toHaveBeenCalledWith('docx', { includeBriefs: false, includeOpenQuestions: false });
  });

  it('treats explicitly undefined initial options as checked defaults', () => {
    const state = createExportPreviewDialogState('docx', { includeBriefs: undefined, includeOpenQuestions: undefined });
    expect(state.includeBriefs).toBe(true);
    expect(state.includeOpenQuestions).toBe(true);
    const tree = expand(
      createElement(ExportPreviewModalView, { state, dispatch: () => {}, sentence: BASE, docxCounts: counts, onClose: () => {}, onConfirm: () => {} }),
    );
    expect(findByTestId(tree, 'export-option-include-briefs')?.props.checked).toBe(true);
    expect(findByTestId(tree, 'export-option-include-open-questions')?.props.checked).toBe(true);
  });

  it('reports zero items and zero total criteria in the Word preview sentence', () => {
    const zeroCriteria: DocxProjectionCounts = Object.freeze({ ...counts, itemsWithCriteriaCount: 0, acceptanceCriteriaCount: 0 });
    const state = createExportPreviewDialogState('docx');
    const tree = expand(
      createElement(ExportPreviewModalView, { state, dispatch: () => {}, sentence: BASE, docxCounts: zeroCriteria, onClose: () => {}, onConfirm: () => {} }),
    );
    expect(textOf(findByTestId(tree, 'export-preview-sentence'))).toBe(
      `${BASE} · 4 briefs · 0 items with acceptance criteria (0) · 3 open questions`,
    );
  });

  it('resolvePreviewSentence leaves the base sentence alone without Word counts', () => {
    expect(resolvePreviewSentence(BASE, 'docx')).toBe(BASE);
    expect(resolvePreviewSentence(BASE, 'pptx', counts)).toBe(BASE);
    expect(resolvePreviewSentence(BASE, 'docx', counts, { includeOpenQuestions: false })).toBe(
      `${BASE} · 4 briefs · 2 items with acceptance criteria (5) · 0 open questions`,
    );
  });
});

describe('ExportPreviewModal initial render', () => {
  const props = { sentence: BASE, scope, docxCounts: counts, onClose: () => {}, onConfirm: () => {} };

  it('renders Word options from defaultFormat and initialDocxOptions', () => {
    const html = renderToString(
      createElement(ExportPreviewModal, { ...props, defaultFormat: 'docx', initialDocxOptions: { includeOpenQuestions: false } }),
    );
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('data-testid="export-docx-options"');
    expect(html).toContain('Include brief sections (4)');
    expect(html).toContain('Include open questions (3)');
    expect(html).toContain('0 open questions');
    expect(html).toMatch(/data-testid="export-format-docx"[^>]*aria-checked="true"|aria-checked="true"[^>]*data-testid="export-format-docx"/);
  });

  it('hides Word options when PowerPoint is the default', () => {
    const html = renderToString(createElement(ExportPreviewModal, { ...props, defaultFormat: 'pptx' }));
    expect(html).not.toContain('export-docx-options');
    expect(html).toContain(`>${BASE}</p>`);
  });
});


/* ── Forecast summary preview: blockers callout, PPTX disabling (FP-68a77f18) ── */

function forecastScope(overrides: Partial<ForecastSummaryScope> = {}): ForecastSummaryScope {
  return {
    kind: 'ForecastSummary',
    projectId: '019ffe30-0000-7000-8000-000000000001',
    projectRevision: 1,
    planningLevel: 'Feature',
    orderedNodeIds: [],
    plan: { planningLevel: 'Feature' } as ForecastSummaryScope['plan'],
    result: {} as ForecastSummaryScope['result'],
    milestones: [],
    blockedItemIds: [],
    blockedItemTitles: [],
    unestimatedCount: 0,
    ...overrides,
  };
}

const FORECAST_SENTENCE = '3 features · 2 delivery milestones · 1 conditional blocker';

describe('ExportPreviewModalView Forecast summary scope', () => {
  const renderView = (
    scopeValue: ViewScope,
    state = createExportPreviewDialogState('docx'),
    dispatch: (action: ExportPreviewDialogAction) => void = () => {},
  ) =>
    expand(
      createElement(ExportPreviewModalView, {
        state,
        dispatch,
        sentence: FORECAST_SENTENCE,
        scope: scopeValue,
        docxCounts: counts,
        onClose: () => {},
        onConfirm: () => {},
      }),
    );

  it('renders a conditional-blocker callout naming each blocked item and the caveat', () => {
    const tree = renderView(
      forecastScope({
        blockedItemIds: ['019ffe30-0000-7000-8000-000000000011', '019ffe30-0000-7000-8000-000000000012'],
        blockedItemTitles: ['Payments migration', 'Search indexing'],
      }),
    );
    const callout = findByTestId(tree, 'export-conditional-blocker-callout');
    expect(callout).not.toBeNull();
    const text = textOf(callout);
    expect(text).toContain('Conditional forecast (2 blocked items)');
    expect(text).toContain('no assumed delay');
    expect(text).toContain('Payments migration');
    expect(text).toContain('Search indexing');
  });

  it('uses the singular form for a single blocked item', () => {
    const tree = renderView(
      forecastScope({
        blockedItemIds: ['019ffe30-0000-7000-8000-000000000011'],
        blockedItemTitles: ['Payments migration'],
      }),
    );
    expect(textOf(findByTestId(tree, 'export-conditional-blocker-callout'))).toContain(
      'Conditional forecast (1 blocked item)',
    );
  });

  it('suppresses the callout when nothing is blocked or the scope is not a Forecast summary', () => {
    expect(findByTestId(renderView(forecastScope()), 'export-conditional-blocker-callout')).toBeNull();
    expect(findByTestId(renderView(scope), 'export-conditional-blocker-callout')).toBeNull();
  });

  it('renders 25 blockers (including a long unspaced title) with close and confirm controls intact', () => {
    const ids = Array.from({ length: 25 }, (_, i) => `019ffe30-0000-7000-8000-${String(100 + i).padStart(12, '0')}`);
    const longTitle = 'X'.repeat(180);
    const titles = ids.map((_, i) => (i === 7 ? longTitle : `Blocked item ${i}`));
    const tree = renderView(forecastScope({ blockedItemIds: ids, blockedItemTitles: titles }));
    const callout = findByTestId(tree, 'export-conditional-blocker-callout');
    expect(callout).not.toBeNull();
    expect(textOf(callout)).toContain('Conditional forecast (25 blocked items)');
    expect(textOf(callout)).toContain(longTitle);
    expect(findByTestId(tree, 'export-confirm')).not.toBeNull();
    // Header close control stays reachable above the scroll region.
    const dialogs = renderToString(
      createElement(ExportPreviewModalView, {
        state: createExportPreviewDialogState('docx'),
        dispatch: () => {},
        sentence: FORECAST_SENTENCE,
        scope: forecastScope({ blockedItemIds: ids, blockedItemTitles: titles }),
        onClose: () => {},
        onConfirm: () => {},
      }),
    );
    expect(dialogs).toContain('aria-label="Close export preview"');
    expect(dialogs).toContain('data-testid="export-confirm"');
  });

  it('constrains modal height, scrolls the body and wraps long blocker titles in CSS', () => {
    const css = readFileSync(
      fileURLToPath(new URL('./export-preview-modal.css', import.meta.url)),
      'utf8',
    );
    const rule = (selector: string): string => {
      const start = css.indexOf(`${selector} {`);
      if (start < 0) throw new Error(`missing CSS rule for ${selector}`);
      return css.slice(start, css.indexOf('}', start));
    };

    const panel = rule('.pm-export-preview');
    expect(panel).toContain('max-height: calc(100vh - 32px)');
    expect(panel).toContain('display: flex');
    expect(panel).toContain('flex-direction: column');
    expect(panel).toContain('overflow: hidden');

    const body = rule('.pm-export-preview__body');
    expect(body).toContain('min-height: 0');
    expect(body).toContain('overflow-y: auto');

    expect(rule('.pm-export-preview__header')).toContain('flex: 0 0 auto');
    expect(rule('.pm-export-preview__actions')).toContain('flex: 0 0 auto');

    const list = rule('.pm-export-preview__callout-list');
    expect(list).toContain('overflow-wrap: anywhere');
    expect(list).toContain('word-break: break-word');

    expect(rule('.pm-export-preview__callout--warning')).toContain('var(--pm-warning)');
  });

  it('enables PowerPoint for summary scopes, hides Word narrative options and keeps the Forecast sentence unadorned', () => {
    let state: ExportPreviewDialogState = createExportPreviewDialogState('docx');
    const dispatch = (action: ExportPreviewDialogAction) => {
      state = reduceExportPreviewDialogState(state, action);
    };
    const confirmed: string[] = [];
    const render = () =>
      expand(
        createElement(ExportPreviewModalView, {
          state,
          dispatch,
          sentence: FORECAST_SENTENCE,
          scope: forecastScope(),
          docxCounts: counts,
          onClose: () => {},
          onConfirm: (format) => confirmed.push(format),
        }),
      );

    // Word stays the default for ForecastSummary scopes.
    let tree = render();
    const pptx = findByTestId(tree, 'export-format-pptx');
    expect(pptx?.props.disabled).toBeFalsy();
    expect(pptx?.props['aria-disabled']).toBeFalsy();
    expect(pptx?.props.title).toBeUndefined();

    // Narrative Word options are hidden for summary scopes in both formats.
    expect(findByTestId(tree, 'export-docx-options')).toBeNull();
    expect(findByTestId(tree, 'export-option-include-briefs')).toBeNull();
    // The sentence keeps no brief/criteria/question suffix.
    expect(textOf(findByTestId(tree, 'export-preview-sentence'))).toBe(FORECAST_SENTENCE);

    // Clicking PowerPoint switches the format and confirms with 'pptx'.
    (pptx?.props.onClick as () => void)();
    tree = render();
    expect(state.format).toBe('pptx');
    expect(findByTestId(tree, 'export-docx-options')).toBeNull();
    expect(textOf(findByTestId(tree, 'export-preview-sentence'))).toBe(FORECAST_SENTENCE);
    const confirm = findByTestId(tree, 'export-confirm');
    (confirm?.props.onClick as () => void)();
    expect(confirmed).toEqual(['pptx']);
  });

  it('isSummaryViewScope and resolvePreviewSentence recognise summary scopes', () => {
    expect(isSummaryViewScope('ForecastSummary')).toBe(true);
    expect(isSummaryViewScope('OutlineVisible')).toBe(false);
    expect(isSummaryViewScope(undefined)).toBe(false);
    expect(resolvePreviewSentence(FORECAST_SENTENCE, 'docx', counts, undefined, 'ForecastSummary')).toBe(
      FORECAST_SENTENCE,
    );
    expect(resolvePreviewSentence(BASE, 'docx', counts, undefined, 'OutlineVisible')).toBe(
      `${BASE} · 4 briefs · 2 items with acceptance criteria (5) · 3 open questions`,
    );
  });
});

describe('ExportPreviewModalView for an Overview scope', () => {
  const overviewSentence = 'Overview: Overview Programme · 2 themes · 4 features · 1 theme not fully scheduled';
  const overviewScope = Object.freeze({
    kind: 'Overview',
    projectId: '019ffe30-0000-7000-8000-000000000009',
    projectRevision: 2,
    orderedNodeIds: Object.freeze([]),
    project: Object.freeze({ themeCount: 2, featureCount: 4 }) as unknown as WorkspaceProjectRow,
    undatedThemeCount: 1,
    invalidScheduleThemeCount: 0,
    unestimatedFeatureCount: 0,
  }) as OverviewScope;

  it('identifies summary scopes', () => {
    expect(isSummaryViewScope('Overview')).toBe(true);
    expect(isSummaryViewScope('OutlineVisible')).toBe(false);
    expect(isSummaryViewScope(undefined)).toBe(false);
  });

  it('shows the Overview sentence verbatim, hides narrative options and enables PowerPoint', () => {
    // FP-f56aecbb (Slice 3b): Overview's PowerPoint deck now ships, so the format
    // radio is enabled for summary scopes exactly like ForecastSummary while Word
    // stays the default.
    const state = createExportPreviewDialogState('docx');
    const dispatched: ExportPreviewDialogAction[] = [];
    const onConfirm = vi.fn();
    const tree = expand(
      createElement(ExportPreviewModalView, {
        state,
        dispatch: (action: ExportPreviewDialogAction) => dispatched.push(action),
        sentence: overviewSentence,
        docxCounts: counts,
        scope: overviewScope,
        onClose: () => {},
        onConfirm,
      }),
    );

    // The rollup tables already carry every figure: no brief/criteria/question counts.
    expect(textOf(findByTestId(tree, 'export-preview-sentence'))).toBe(overviewSentence);
    expect(findByTestId(tree, 'export-docx-options')).toBeNull();
    expect(findByTestId(tree, 'export-format-docx')?.props['aria-checked']).toBe(true);
    const pptx = findByTestId(tree, 'export-format-pptx');
    expect(pptx?.props.disabled).toBeFalsy();
    expect(pptx?.props['aria-disabled']).toBeFalsy();
    expect(pptx?.props.title).toBeUndefined();

    (findByTestId(tree, 'export-confirm')?.props.onClick as () => void)();
    expect(onConfirm).toHaveBeenLastCalledWith('docx', { includeBriefs: true, includeOpenQuestions: true });

    // Selecting PowerPoint switches the dialog state and keeps the sentence unadorned.
    (pptx?.props.onClick as () => void)();
    expect(dispatched).toEqual([{ type: 'setFormat', format: 'pptx' }]);
    const pptxState = reduceExportPreviewDialogState(createExportPreviewDialogState('docx'), dispatched[0]);
    const pptxTree = expand(
      createElement(ExportPreviewModalView, {
        state: pptxState,
        dispatch: () => {},
        sentence: overviewSentence,
        docxCounts: counts,
        scope: overviewScope,
        onClose: () => {},
        onConfirm,
      }),
    );
    expect(findByTestId(pptxTree, 'export-docx-options')).toBeNull();
    expect(textOf(findByTestId(pptxTree, 'export-preview-sentence'))).toBe(overviewSentence);
    expect(findByTestId(pptxTree, 'export-format-pptx')?.props['aria-checked']).toBe(true);
    (findByTestId(pptxTree, 'export-confirm')?.props.onClick as () => void)();
    expect(onConfirm).toHaveBeenLastCalledWith('pptx', { includeBriefs: true, includeOpenQuestions: true });
  });

  it('locks PowerPoint for an Overview scope while a confirmation is busy', () => {
    const state = createExportPreviewDialogState('docx');
    const dispatched: ExportPreviewDialogAction[] = [];
    const tree = expand(
      createElement(ExportPreviewModalView, {
        state,
        dispatch: (action: ExportPreviewDialogAction) => dispatched.push(action),
        sentence: overviewSentence,
        docxCounts: counts,
        scope: overviewScope,
        busy: true,
        onClose: () => {},
        onConfirm: () => {},
      }),
    );

    const pptx = findByTestId(tree, 'export-format-pptx');
    expect(pptx?.props.disabled).toBe(true);
    expect(pptx?.props['aria-disabled']).toBe(true);
    (pptx?.props.onClick as () => void)();
    expect(dispatched).toEqual([]);
  });

  it('resolvePreviewSentence omits narrative segments for a summary scope', () => {
    expect(resolvePreviewSentence(overviewSentence, 'docx', counts, undefined, 'Overview')).toBe(overviewSentence);
  });
});

describe('ExportPreviewModalView while a confirmation is busy', () => {
  it('locks Confirm and both formats while keeping Cancel and Close active', () => {
    const state = createExportPreviewDialogState('docx');
    const onClose = vi.fn();
    const onConfirm = vi.fn();
    const tree = expand(
      createElement(ExportPreviewModalView, {
        state,
        dispatch: () => {},
        sentence: BASE,
        docxCounts: counts,
        scope,
        busy: true,
        onClose,
        onConfirm,
      }),
    );

    const confirm = findByTestId(tree, 'export-confirm');
    expect(confirm?.props.disabled).toBe(true);
    expect(confirm?.props['aria-busy']).toBe(true);
    expect(confirm?.props['aria-disabled']).toBe(true);
    expect(findByTestId(tree, 'export-format-docx')?.props.disabled).toBe(true);
    expect(findByTestId(tree, 'export-format-pptx')?.props.disabled).toBe(true);

    // Cancel and Close stay live, so the user can abandon a stuck confirmation.
    expect(findByTestId(tree, 'export-cancel')?.props.disabled).toBeUndefined();
    const close = findByTestId(tree, 'export-close');
    expect(close?.props.disabled).toBeUndefined();
    (close?.props.onClick as () => void)();
    (findByTestId(tree, 'export-cancel')?.props.onClick as () => void)();
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(onConfirm).not.toHaveBeenCalled();
  });
});
