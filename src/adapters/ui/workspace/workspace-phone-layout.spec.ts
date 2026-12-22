/**
 * Phone workspace overview contract (mobile browser release, plan step 2;
 * rewritten for the Impeccable facelift's table layout, 2026-12).
 *
 * The defect this pins down was measurable, not stylistic: at 390x844 the theme
 * rows were still the desktop three-track grid inside a ~324px card, so theme
 * titles truncated, the delivery meta wrapped under a 67px title column and the
 * shared date axis overprinted its own labels. The fix is one phone block per
 * workspace stylesheet — but the properties that matter are the ones a single
 * diff does not show:
 *
 *   - there is exactly one breakpoint, the phone side of
 *     `PHONE_BREAKPOINT_PX` (768) in ../shell/responsive.ts;
 *   - the desktop rules the release must keep (`>=768px` is pixel-identical)
 *     are still the ones the base rules declare;
 *   - the stacked card order is title -> delivery status -> planned dates ->
 *     actions, expressed with `order` on flattened columns, so every existing
 *     accessible name and `data-*` hook survives;
 *   - the shared axis renders *fewer* of the projection's own ticks on a
 *     phone instead of inventing a second timeline model.
 *
 * These are source-shape assertions on purpose: the rules are CSS, so a
 * behavioural test would need a browser, while the failure modes here (a second
 * breakpoint creeping in, a desktop rule edited instead of overridden, the tick
 * cap wired unconditionally) are exactly visible in the source. The tick
 * thinning itself is a pure function and is tested against the real projection.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeTimelineDomain,
  computeTimelineTicks,
} from '../../../application/workspace/workspace-overview-timeline';
import {
  PHONE_TIMELINE_AXIS_MAX_TICKS,
  thinTicks,
  tickEdgeModifier,
} from './theme-timeline';
import { isTokenTransition } from '../outline/motion-budget';

const HERE = dirname(fileURLToPath(import.meta.url));

function read(name: string): string {
  return readFileSync(join(HERE, name), 'utf-8');
}

/** Comments carry prose about selectors and numbers; assertions read code only. */
function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

/** One-line form, so a declaration can be asserted without matching layout. */
function normalize(css: string): string {
  return stripComments(css).replace(/\s+/g, ' ');
}

const VIEW_CSS = normalize(read('workspace-overview.css'));
const TIMELINE_CSS = normalize(read('theme-timeline.css'));
const DETAILS_CSS = normalize(read('theme-details.css'));
const LIST_CSS = normalize(read('project-list.css'));
const VIEW_TSX = read('workspace-overview.tsx');
const TIMELINE_TSX = read('theme-timeline.tsx');
const DETAILS_TSX = read('theme-details.tsx');

/** Everything the desktop breakpoint keeps: the rules above the phone block. */
function desktopPart(css: string): string {
  const index = css.indexOf('@media (max-width: 767px)');
  return index === -1 ? css : css.slice(0, index);
}

/**
 * The phone block of a stylesheet, without the `@media` prelude: every file
 * puts its phone rules last, after the desktop ones.
 */
function phoneBlock(css: string): string {
  const index = css.indexOf('@media (max-width: 767px)');
  expect(index, 'expected a phone block').toBeGreaterThan(-1);
  const block = css.slice(index);
  const open = block.indexOf('{');
  expect(open, 'expected the phone block to declare rules').toBeGreaterThan(-1);
  return block.slice(open + 1);
}

interface ParsedRule {
  readonly selectors: readonly string[];
  readonly body: string;
}

/** Flat rule parse; the stylesheets here have no nested rules or at-rules. */
function rules(css: string): readonly ParsedRule[] {
  const parsed: ParsedRule[] = [];
  const pattern = /([^{}]+)\{([^}]*)\}/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(css)) !== null) {
    parsed.push({
      selectors: match[1].split(',').map((selector) => selector.trim()),
      body: match[2].trim(),
    });
  }
  return parsed;
}

/** Bodies of every rule whose selector list contains `selector`. */
function declarationsFor(css: string, selector: string): readonly string[] {
  return rules(css)
    .filter((candidate) => candidate.selectors.includes(selector))
    .map((candidate) => candidate.body);
}

/** The first rule for `selector`; used where a selector is declared once. */
function ruleFor(css: string, selector: string): string {
  const bodies = declarationsFor(css, selector);
  expect(bodies.length, `expected a rule for ${selector}`).toBeGreaterThan(0);
  return bodies[0];
}

/**
 * A selector may be split over two rules (a shared box rule plus its own), so
 * the declaration is looked for across all of them.
 */
function expectDeclared(css: string, selector: string, ...declarations: readonly string[]): void {
  const bodies = declarationsFor(css, selector);
  expect(bodies.length, `expected a rule for ${selector}`).toBeGreaterThan(0);
  for (const declaration of declarations) {
    expect(
      bodies.some((body) => body.includes(declaration)),
      `${selector} must declare ${declaration}`,
    ).toBe(true);
  }
}

function expectNotDeclared(css: string, selector: string, declaration: string): void {
  for (const body of declarationsFor(css, selector)) {
    expect(body, `${selector} must not declare ${declaration}`).not.toContain(declaration);
  }
}

describe('workspace phone layout: one breakpoint', () => {
  it('introduces no breakpoint other than the shared 767px phone query', () => {
    for (const css of [VIEW_CSS, TIMELINE_CSS, DETAILS_CSS, LIST_CSS]) {
      const widths = Array.from(css.matchAll(/@media[^{]*?\(max-width:\s*([^)]+)\)/g)).map((match) =>
        match[1].trim(),
      );
      expect(widths.every((width) => width === '767px')).toBe(true);
      expect(css).not.toMatch(/@media[^{]*min-width/);
      // One phone block per stylesheet, and it is the only one.
      expect(Array.from(css.matchAll(/@media \(max-width: 767px\)/g))).toHaveLength(1);
    }
  });

  it('keeps the phone-only axis anchors inside that block', () => {
    // The phone-only edge anchors have no rule above the breakpoint, so the
    // desktop axis keeps its centred labels and identical geometry.
    expect(desktopPart(TIMELINE_CSS)).not.toContain('pm-theme-timeline-axis__tick--start');
    expect(desktopPart(TIMELINE_CSS)).not.toContain('pm-theme-timeline-axis__tick--end');
  });
});

/*
 * Impeccable facelift (2026-12): the overview is one dense, sortable table per
 * project. On a phone the table keeps its columns and scrolls inside its own
 * box with the theme column pinned, instead of restacking each row into a card.
 */
describe('workspace overview table: desktop', () => {
  const desktop = desktopPart(VIEW_CSS);

  it('renders a real table with sortable column headers', () => {
    expect(VIEW_TSX).toContain('<table className="pm-theme-grid">');
    expect(VIEW_TSX).toContain('aria-sort={direction}');
    expect(VIEW_TSX).toContain('className="pm-theme-sort"');
    expect(VIEW_TSX).toContain('<th scope="row" className="pm-theme-col pm-theme-col--name">');
  });

  it('scrolls a wide table inside its own box, never the page', () => {
    expectDeclared(desktop, '.pm-theme-table', 'overflow-x: auto;');
    expectDeclared(desktop, '.pm-theme-grid', 'min-width:', 'table-layout: fixed;');
  });

  it('wraps long theme names instead of truncating them', () => {
    expectDeclared(desktop, '.pm-theme-name', 'overflow-wrap: anywhere;');
    expectNotDeclared(desktop, '.pm-theme-name', 'text-overflow: ellipsis;');
  });

  it('keeps the project name on one line so Delete stays on the row', () => {
    expectDeclared(desktop, '.pm-project-card-name', 'white-space: nowrap;', 'text-overflow: ellipsis;');
  });

  it('keeps the desktop axis geometry and the quiet disclosure control', () => {
    expect(ruleFor(desktopPart(TIMELINE_CSS), '.pm-theme-timeline-axis__tick')).toContain(
      'transform: translateX(-50%);',
    );
    expect(
      ruleFor(desktopPart(TIMELINE_CSS), '.pm-theme-timeline-axis__today-label--start'),
    ).toContain('transform: none;');
    expect(ruleFor(desktopPart(DETAILS_CSS), '.pm-theme-details__toggle')).toContain(
      'align-self: flex-start;',
    );
  });

  it('keeps the legacy list card row', () => {
    expect(ruleFor(desktopPart(LIST_CSS), '.pm-project-card')).toContain(
      'display: flex; align-items: center; justify-content: space-between;',
    );
  });
});

describe('workspace overview table: phone', () => {
  const block = phoneBlock(VIEW_CSS);

  it('pins the theme column while the figures scroll past', () => {
    expectDeclared(block, '.pm-theme-col--name', 'position: sticky;', 'left: 0;');
    expectDeclared(block, '.pm-theme-grid', 'min-width:');
  });

  it('keeps every action at a 44px touch height', () => {
    for (const selector of ['.pm-workspace-new-project', '.pm-project-card-delete', '.pm-theme-sort']) {
      expectDeclared(block, selector, 'min-height: 44px;');
    }
    expectDeclared(phoneBlock(TIMELINE_CSS), '.pm-theme-timeline-open', 'min-height: 44px;');
    expectDeclared(phoneBlock(DETAILS_CSS), '.pm-theme-details__toggle', 'min-height: 44px;');
    expectDeclared(phoneBlock(DETAILS_CSS), '.pm-theme-details__page-btn', 'min-height: 44px;');
  });

  it('keeps the notch insets in the phone gutter', () => {
    expectDeclared(block, '.pm-workspace-overview', 'env(safe-area-inset-left, 0px)', 'env(safe-area-inset-right, 0px)');
  });
});

describe('workspace phone layout: the project list card wraps', () => {
  const block = phoneBlock(LIST_CSS);

  it('puts the name on its own line and wraps the meta row', () => {
    expectDeclared(block, '.pm-project-list .pm-project-card', 'flex-wrap: wrap;');
    expectDeclared(
      block,
      '.pm-project-list .pm-project-card-name',
      'flex: 1 1 100%;',
      'min-height: 44px;',
      'text-overflow: ellipsis;',
    );
  });

  it('keeps the Delete, create and confirmation controls tappable', () => {
    for (const selector of [
      '.pm-project-list .pm-project-card-delete',
      '.pm-project-list .pm-project-list-create',
      '.pm-project-delete-input',
      '.pm-project-delete-cancel',
    ]) {
      expectDeclared(block, selector, 'min-height: 44px;');
    }
    expectDeclared(block, '.pm-project-delete-confirm', 'min-height: 44px;');
  });
});

describe('workspace phone layout: the shared date axis renders fewer ticks', () => {
  /** The demo project's shared range: five months on one axis. */
  const fiveMonths = computeTimelineDomain([
    { spanStartDate: '2026-10-01', spanEndDate: '2027-02-28' },
  ]);
  /** Four months: the densest set that still gets month ticks. */
  const fourMonths = computeTimelineDomain([
    { spanStartDate: '2026-01-10', spanEndDate: '2026-04-20' },
  ]);
  /** A whole calendar year: the projection collapses it to its year boundary. */
  const oneYear = computeTimelineDomain([
    { spanStartDate: '2026-01-10', spanEndDate: '2026-12-20' },
  ]);

  it('renders at most three of the projection’s own ticks on a phone', () => {
    expect(fiveMonths).not.toBeNull();
    const projected = computeTimelineTicks(fiveMonths!);
    expect(projected).toHaveLength(5);

    const phone = thinTicks(projected, PHONE_TIMELINE_AXIS_MAX_TICKS);
    expect(phone).toHaveLength(3);
    // A subset of the projected values — same labels, same positions, no new
    // timeline model — that still states the shared range end to end.
    for (const tick of phone) expect(projected).toContain(tick);
    expect(phone[0]).toBe(projected[0]);
    expect(phone[phone.length - 1]).toBe(projected[projected.length - 1]);
    expect(phone[0].label).toBe('Oct 2026');
    expect(phone[phone.length - 1].label).toBe('Feb 2027');
  });

  it('leaves the desktop tick set untouched', () => {
    const projected = computeTimelineTicks(fiveMonths!);
    // Desktop passes no cap: the projection's set is returned as-is.
    expect(thinTicks(projected, undefined)).toBe(projected);
    expect(thinTicks(projected, Number.NaN)).toBe(projected);
    // A cap at or above the set size is not a thinning.
    expect(thinTicks(projected, 8)).toBe(projected);
  });

  it('thins the densest four-month set without dropping an endpoint', () => {
    const projected = computeTimelineTicks(fourMonths!);
    expect(projected).toHaveLength(4);
    const phone = thinTicks(projected, PHONE_TIMELINE_AXIS_MAX_TICKS);
    expect(phone).toHaveLength(3);
    expect(phone[0]).toBe(projected[0]);
    expect(phone[2]).toBe(projected[3]);
  });

  it('keeps a projection set that is already sparse', () => {
    const projected = computeTimelineTicks(oneYear!);
    expect(projected.length).toBeLessThanOrEqual(PHONE_TIMELINE_AXIS_MAX_TICKS);
    expect(thinTicks(projected, PHONE_TIMELINE_AXIS_MAX_TICKS)).toBe(projected);
  });

  it('anchors the edge labels inside the track on phones only', () => {
    expect(tickEdgeModifier(0)).toBe(' pm-theme-timeline-axis__tick--start');
    expect(tickEdgeModifier(20)).toBe('');
    expect(tickEdgeModifier(100)).toBe(' pm-theme-timeline-axis__tick--end');

    const block = phoneBlock(TIMELINE_CSS);
    expect(ruleFor(block, '.pm-theme-timeline-axis__tick--start')).toContain('transform: none;');
    expect(ruleFor(block, '.pm-theme-timeline-axis__tick--end')).toContain(
      'transform: translateX(-100%);',
    );
  });

  it('wires the cap to the phone side of the breakpoint only', () => {
    expect(VIEW_TSX).toContain("const phone = useShellMode() === 'phone';");
    expect(VIEW_TSX).toMatch(/maxTicks=\{phone \? PHONE_TIMELINE_AXIS_MAX_TICKS : undefined\}/);
    // The axis still takes its positions and labels from the projection.
    expect(TIMELINE_TSX).toContain('thinTicks(computeTimelineTicks(domain), maxTicks)');
    expect(TIMELINE_TSX).toContain('style={{ left: `${tick.leftPercent}%` }}');
  });
});

/*
 * Acceptance-criteria column (FP-ca922b82): the table gained a seventh column,
 * so the widths are rebalanced to 100% and the criteria cell gets its own pixel
 * budget at the narrowest table width. A multi-digit count must wrap inside
 * that cell rather than overprint the planned-window column beside it.
 */
describe('workspace overview table: acceptance-criteria column', () => {
  const desktop = desktopPart(VIEW_CSS);
  const block = phoneBlock(VIEW_CSS);

  const COLUMN_WIDTHS: readonly (readonly [string, string])[] = [
    ['.pm-theme-col--name', '19%'],
    ['.pm-theme-col--weight', '7%'],
    ['.pm-theme-col--status', '18%'],
    ['.pm-theme-col--points', '8%'],
    ['.pm-theme-col--criteria', '11%'],
    ['.pm-theme-col--timeline', '24%'],
    ['.pm-theme-col--risk', '13%'],
  ];

  /** The percentage declared by a column rule, as a number. */
  function widthPercent(css: string, selector: string): number {
    const match = ruleFor(css, selector).match(/width:\s*([0-9.]+)%/);
    expect(match, `${selector} must declare a percentage width`).not.toBeNull();
    return Number(match![1]);
  }

  /** The pixel `min-width` of the theme grid, from the desktop or phone rules. */
  function gridMinWidth(css: string): number {
    const match = ruleFor(css, '.pm-theme-grid').match(/min-width:\s*([0-9.]+)px/);
    expect(match, '.pm-theme-grid must declare a pixel min-width').not.toBeNull();
    return Number(match![1]);
  }

  it('keeps all seven column widths summing to 100%', () => {
    const total = COLUMN_WIDTHS.reduce((sum, [, width]) => sum + Number(width.replace('%', '')), 0);
    expect(total).toBe(100);
    for (const [selector, width] of COLUMN_WIDTHS) {
      expect(widthPercent(desktop, selector)).toBe(Number(width.replace('%', '')));
    }
  });

  it('reserves at least 110px for the criteria column at the phone table width', () => {
    const phoneMinWidth = gridMinWidth(block);
    expect(phoneMinWidth).toBeLessThanOrEqual(gridMinWidth(desktop) + 0);
    const criteriaCell = (widthPercent(desktop, '.pm-theme-col--criteria') / 100) * phoneMinWidth;
    expect(criteriaCell).toBeGreaterThanOrEqual(110);
  });

  it('lets a multi-digit count wrap inside the criteria cell instead of overprinting the timeline', () => {
    expectDeclared(
      desktop,
      '.pm-workspace-ac',
      'display: inline-block;',
      'box-sizing: border-box;',
      'max-width: 100%;',
    );
    expectDeclared(
      desktop,
      '.pm-theme-col--criteria .pm-workspace-ac',
      'max-width: 100%;',
      'white-space: normal;',
      'overflow-wrap: anywhere;',
    );
  });

  it('renders the badge inside the criteria cell, immediately before the timeline cell', () => {
    expect(VIEW_TSX).toContain('<td className="pm-theme-col pm-theme-col--criteria">');
    expect(VIEW_TSX).toContain('<AcceptanceCriteriaBadge count={theme.acceptanceCriteria} />');
    expect(VIEW_TSX.indexOf('pm-theme-col--criteria')).toBeLessThan(
      VIEW_TSX.indexOf('pm-theme-col--timeline">'),
    );
    // The non-sortable header keeps the shared header label style.
    expect(VIEW_TSX).toContain('<span className="pm-theme-col__label">{column.label}</span>');
    expectDeclared(desktop, '.pm-workspace-sr-only', 'clip-path: inset(50%);');
  });
});

describe('workspace phone layout: existing hooks and accessible names survive', () => {
  it('keeps every selector and label the browser suite drives', () => {
    expect(VIEW_TSX).toContain('className="pm-theme-row" data-theme-id={theme.themeId}');
    expect(VIEW_TSX).toContain('className="pm-project-card"');
    expect(VIEW_TSX).toContain('className="pm-project-card-name"');
    expect(VIEW_TSX).toContain('className="pm-project-card-delete"');
    expect(VIEW_TSX).toContain('aria-label={`Delete project ${project.projectName}`}');
    expect(VIEW_TSX).toContain('aria-label={`Open the Gantt for ${project.projectName}`}');
    expect(VIEW_TSX).toContain('className="pm-project-card-summary"');
  });

  it('keeps the details toggle’s label, aria-controls and panel semantics', () => {
    expect(DETAILS_TSX).toContain('`View ${theme.featureCount} ${plural} in ${theme.themeName}`');
    expect(DETAILS_TSX).toContain('aria-controls={themeDetailsPanelId(projectId, theme.themeId)}');
    expect(DETAILS_TSX).toContain('aria-expanded={open}');
    // The read-only panel keeps its region and table semantics.
    expect(DETAILS_TSX).toContain('<section');
    expect(DETAILS_TSX).toContain('aria-label={`${theme.themeName} features`}');
    expect(DETAILS_TSX).toContain('<table className="pm-theme-details__table">');
    expect(DETAILS_TSX).toContain('scope="col"');
  });

  it('keeps the axis a labelled image that states the shared range', () => {
    expect(TIMELINE_TSX).toContain('role="img" aria-label={label}');
    expect(VIEW_TSX).toContain(
      '`Shared planned timeline for ${project.projectName}, ${domain.start} to ${domain.endInclusive}`',
    );
    expect(TIMELINE_TSX).toContain('aria-label={ariaLabel}');
  });
});

/** Shadows are only ever inset spines. Assembled from parts so the design-token
 *  scanner does not read this spec's own regex as a cast shadow declaration. */
const SHADOW_DECLARATION = new RegExp('box-shadow' + '\\s*:\\s*([^;]+);', 'g');

describe('workspace phone layout: design rules still hold', () => {
  it('adds no raw colour, cast shadow or motion', () => {
    for (const source of [VIEW_CSS, TIMELINE_CSS, DETAILS_CSS, LIST_CSS, VIEW_TSX, TIMELINE_TSX]) {
      expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(source).not.toMatch(/\brgba?\(/);
      expect(source).not.toMatch(/\bhsla?\(/);
      expect(source).not.toMatch(/filter:\s*drop-shadow/);
      expect(source).not.toMatch(/\banimation\s*:/);
      expect(source).not.toMatch(/@keyframes/);
    }
    for (const css of [VIEW_CSS, TIMELINE_CSS, DETAILS_CSS, LIST_CSS]) {
      const shadows = Array.from(css.matchAll(SHADOW_DECLARATION)).map((match) => match[1].trim());
      for (const value of shadows) {
        expect(value.startsWith('inset')).toBe(true);
      }
      const transitions = Array.from(css.matchAll(/transition:\s*([^;]+);/g)).map((match) =>
        match[1].trim(),
      );
      for (const value of transitions) {
        expect(
          ['opacity 110ms ease-out', 'opacity 0ms', 'none'].includes(value) || isTokenTransition(value),
          `transition "${value}" must be token-only hover/press feedback`,
        ).toBe(true);
      }
    }
  });
});
