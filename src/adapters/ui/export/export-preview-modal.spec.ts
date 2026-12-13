/**
 * ExportPreviewModal Word options (FP-99046823).
 *
 * Vitest runs in Node without a DOM, so the dialog is driven through its pure
 * state reducer and the presentational `ExportPreviewModalView`: each step
 * renders the view, finds the live element by `data-testid`, and invokes its
 * real `onClick` / `onChange` handler.
 */

import { describe, it, expect, vi } from 'vitest';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import type { ViewScope } from '../../../contracts/view-scope';
import type { DocxProjectionCounts } from '../../../contracts/document';
import {
  ExportPreviewModal,
  ExportPreviewModalView,
  createExportPreviewDialogState,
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
