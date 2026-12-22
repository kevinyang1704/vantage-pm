/**
 * Theme details: paging (Story 24.3 AC 24.3-6) and feature navigation
 * (FP-06230a88).
 *
 * Vitest runs in Node without a DOM, so the panel is rendered with
 * `renderToString` for its markup contract and `ThemeDetailsTable` is walked as
 * a React element tree so each rendered button's real `onClick` can be invoked.
 */

import { describe, expect, it, vi } from 'vitest';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import {
  FEATURE_DETAIL_PAGE_SIZE,
  ThemeDetailsPanel,
  ThemeDetailsTable,
  paginateFeatures,
  themeDetailsPanelId,
  untitledFeature,
} from './theme-details';
import type { WorkspaceFeatureRow, WorkspaceThemeRow } from '../../../contracts/workspace-overview';

const PROJECT_ID = '019ffe00-0000-7000-8000-000000000001';
const THEME_ID = '019ffe00-0000-7000-8000-000000000020';

function feature(id: string, title: string): WorkspaceFeatureRow {
  return Object.freeze({ featureId: id, title, deliveryStatus: 'not_started' });
}

function many(count: number): readonly WorkspaceFeatureRow[] {
  return Object.freeze(
    Array.from({ length: count }, (_, i) => feature(`f-${String(i).padStart(4, '0')}`, `Feature ${i}`)),
  );
}

function theme(
  features: readonly WorkspaceFeatureRow[],
  overrides: Partial<WorkspaceThemeRow> = {},
): WorkspaceThemeRow {
  return Object.freeze({
    themeId: THEME_ID,
    themeName: 'Measurement at scale',
    featureCount: features.length,
    effortShare: null,
    spanShare: null,
    strategyShare: null,
    phase: null,
    spanStartDate: null,
    spanEndDate: null,
    coherenceState: 'clear' as const,
    openFindingCount: 0,
    findingCounts: Object.freeze({ orphan: 0, sequencing: 0, effort: 0 }),
    statusCounts: Object.freeze({
      notStarted: features.filter((f) => f.deliveryStatus === 'not_started').length,
      inProgress: features.filter((f) => f.deliveryStatus === 'in_progress').length,
      delivered: features.filter((f) => f.deliveryStatus === 'delivered').length,
    }),
    points: Object.freeze({ done: 0, total: 0, unestimated: 0 }),
    acceptanceCriteria: Object.freeze({ completed: 0, total: 0 }),
    features,
    ...overrides,
  });
}

interface Props extends Record<string, unknown> {
  children?: ReactNode;
}

/** Every element in the tree matching `predicate`, in document order. */
function findAll(
  node: ReactNode,
  predicate: (element: ReactElement<Props>) => boolean,
  found: ReactElement<Props>[] = [],
): readonly ReactElement<Props>[] {
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, found);
    return found;
  }
  if (!isValidElement(node)) return found;
  const element = node as ReactElement<Props>;
  if (predicate(element)) found.push(element);
  findAll(element.props.children, predicate, found);
  return found;
}

const isFeatureButton = (element: ReactElement<Props>): boolean =>
  element.props.className === 'pm-theme-details__feature-btn';

const isFeatureRow = (element: ReactElement<Props>): boolean =>
  element.type === 'tr' && typeof element.props['data-feature-id'] === 'string';

describe('theme details paging (Story 24.3 AC 24.3-6)', () => {
  it('renders at most 50 rows per page', () => {
    const features = many(120);
    const page0 = paginateFeatures(features, 0);
    expect(page0.rows).toHaveLength(FEATURE_DETAIL_PAGE_SIZE);
    expect(page0.pageCount).toBe(3);
    expect(page0.page).toBe(0);
  });

  it('covers every Feature across pages with no omissions or duplicates', () => {
    const features = many(120);
    const seen: string[] = [];
    for (let page = 0; page < 3; page += 1) {
      const result = paginateFeatures(features, page);
      seen.push(...result.rows.map((row) => row.featureId));
    }
    expect(seen).toHaveLength(120);
    expect(new Set(seen).size).toBe(120);
  });

  it('clamps an out-of-range page onto the last available page', () => {
    const features = many(10);
    expect(paginateFeatures(features, 5).page).toBe(0);
    expect(paginateFeatures(many(120), 99).page).toBe(2);
  });

  it('reports a single page when there are no Features', () => {
    const result = paginateFeatures([], 0);
    expect(result.pageCount).toBe(1);
    expect(result.rows).toEqual([]);
  });

  it('has an exactly-50 boundary with one page only', () => {
    const result = paginateFeatures(many(50), 0);
    expect(result.pageCount).toBe(1);
    expect(result.rows).toHaveLength(50);
  });

  it('uses a deterministic, DOM-safe panel id', () => {
    expect(themeDetailsPanelId('019ffe00-0000-7000-8000-000000000001', '019ffe00-0000-7000-8000-000000000020')).toBe(
      'pm-theme-details-019ffe00-0000-7000-8000-000000000001-019ffe00-0000-7000-8000-000000000020',
    );
  });

  it('applies the existing Untitled fallback only to blank titles', () => {
    expect(untitledFeature('')).toBe('Untitled Feature');
    expect(untitledFeature('   ')).toBe('Untitled Feature');
    expect(untitledFeature('Named')).toBe('Named');
  });
});

describe('theme details feature navigation (FP-06230a88)', () => {
  const features: readonly WorkspaceFeatureRow[] = Object.freeze([
    Object.freeze({
      featureId: '019ffe00-0001-7000-8000-000000000001',
      title: 'Experiment event collection',
      deliveryStatus: 'delivered' as const,
    }),
    Object.freeze({
      featureId: '019ffe00-0001-7000-8000-000000000002',
      title: 'Segment comparisons',
      deliveryStatus: 'not_started' as const,
    }),
    Object.freeze({
      featureId: '019ffe00-0001-7000-8000-000000000003',
      title: '   ',
      deliveryStatus: 'in_progress' as const,
    }),
  ]);

  /** SSR separates adjacent text nodes with `<!-- -->`; the markup contract does not. */
  function renderPanel(open: boolean): string {
    return renderToString(
      createElement(ThemeDetailsPanel, {
        projectId: PROJECT_ID,
        theme: theme(features),
        open,
        onOpenFeature: () => {},
      }),
    ).replace(/<!-- -->/g, '');
  }

  function tableTree(projectId: string, onOpenFeature: (projectId: string, featureId: string) => void) {
    return ThemeDetailsTable({
      projectId,
      themeName: 'Measurement at scale',
      rows: features,
      onOpenFeature,
    }) as ReactNode;
  }

  it('renders every feature title as a button inside the read-only table', () => {
    const html = renderPanel(true);

    expect(html).toContain('<section');
    expect(html).toContain('<table class="pm-theme-details__table">');
    expect(html).toContain('<th scope="col"');

    const buttons = html.match(/<button[^>]*pm-theme-details__feature-btn[^>]*>/g) ?? [];
    expect(buttons).toHaveLength(features.length);
    for (const button of buttons) {
      expect(button).toContain('type="button"');
    }

    // Each row is addressable by its Feature id, and the visible title is the
    // button's text with an "Open … in Outline" accessible name.
    expect(html).toContain('data-feature-id="019ffe00-0001-7000-8000-000000000001"');
    expect(html).toContain('aria-label="Open Experiment event collection in Outline"');
    expect(html).toContain('>Experiment event collection</button>');
    expect(html).toContain('aria-label="Open Segment comparisons in Outline"');
    // A blank title keeps the existing Untitled fallback in the label and the
    // accessible name rather than rendering an unnamed button.
    expect(html).toContain('aria-label="Open Untitled Feature in Outline"');
    expect(html).toContain('>Untitled Feature</button>');
  });

  it('keeps the read-only table semantics, with no editable control', () => {
    const html = renderPanel(true);

    expect(html).toContain('Measurement at scale / Features');
    expect(html).toContain('>Delivered<');
    expect(html).toContain('>Not started<');
    expect(html).toContain('>In progress<');

    expect(html).not.toContain('<input');
    expect(html).not.toContain('<textarea');
    expect(html).not.toContain('<select');
    expect(html).not.toContain('contenteditable');
  });

  it('renders no feature rows or buttons while the panel is collapsed', () => {
    const html = renderPanel(false);

    expect(html).toContain('<section');
    expect(html).not.toContain('pm-theme-details__feature-btn');
    expect(html).not.toContain('data-feature-id');
    expect(html).not.toContain('<tbody');
    expect(html).not.toContain('<table');
  });

  it('gives each row its own button and invokes onOpenFeature with exact ids', () => {
    const onOpenFeature = vi.fn();
    const tree = tableTree(PROJECT_ID, onOpenFeature);

    const rows = findAll(tree, isFeatureRow);
    expect(rows.map((row) => row.props['data-feature-id'])).toEqual(features.map((f) => f.featureId));

    const buttons = findAll(tree, isFeatureButton);
    expect(buttons).toHaveLength(features.length);
    // One button per row, in the same order, so a click cannot reach another
    // row's Feature.
    expect(buttons.map((button) => button.props.type)).toEqual(['button', 'button', 'button']);

    for (let index = 0; index < buttons.length; index += 1) {
      (buttons[index].props.onClick as () => void)();
    }

    expect(onOpenFeature.mock.calls).toEqual(features.map((f) => [PROJECT_ID, f.featureId]));
  });

  it('uses the row’s own project id, so a non-active project still navigates', () => {
    const onOpenFeature = vi.fn();
    const otherProject = '019ffe00-0000-7000-8000-000000000002';
    const tree = tableTree(otherProject, onOpenFeature);

    const buttons = findAll(tree, isFeatureButton);
    expect(buttons).toHaveLength(features.length);
    (buttons[1].props.onClick as () => void)();

    expect(onOpenFeature).toHaveBeenCalledTimes(1);
    expect(onOpenFeature).toHaveBeenCalledWith(otherProject, features[1].featureId);
  });

  it('labels each button with the Untitled fallback only for blank titles', () => {
    const tree = tableTree(PROJECT_ID, () => {});
    const buttons = findAll(tree, isFeatureButton);
    const labels = buttons.map((button) => button.props['aria-label']);

    expect(labels).toEqual([
      'Open Experiment event collection in Outline',
      'Open Segment comparisons in Outline',
      'Open Untitled Feature in Outline',
    ]);
  });
});
