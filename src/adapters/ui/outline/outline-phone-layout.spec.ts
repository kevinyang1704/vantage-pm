/**
 * Phone outline contract (Package 2, mobile browser release).
 *
 * The phone rule set is spread over two stylesheets, one component and the
 * view, and the properties that matter are the ones a reviewer cannot see by
 * reading a single diff: that there is only *one* breakpoint, that the visual
 * depth cap is a single shared step feeding the row, the cue and the drop
 * lines while the accessibility semantics keep the true depth, and that the
 * touch controls which used to be hover-only are real 44 x 44 targets.
 *
 * These are source-shape assertions on purpose: the rules themselves are CSS,
 * so a behavioural test would need a browser, while the failure modes here
 * (a second breakpoint creeping in, the cap applied to one of the three
 * indentation sites, a hover-only control left unreachable on touch) are
 * exactly visible in the source.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isTokenTransition } from './motion-budget';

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

const ROW_CSS = normalize(read('outline-row.css'));
const VIEW_CSS = normalize(read('outline-view.css'));
const ROW_TSX = read('outline-row.tsx');
const VIEW_TSX = read('outline-view.tsx');

/** The phone block of a stylesheet: both files put theirs last. */
function phoneBlock(css: string): string {
  const index = css.indexOf('@media (max-width: 767px)');
  expect(index).toBeGreaterThan(-1);
  return css.slice(index);
}

function ruleFor(block: string, selector: string): string {
  const index = block.indexOf(selector);
  expect(index, `expected a rule for ${selector}`).toBeGreaterThan(-1);
  const open = block.indexOf('{', index);
  const close = block.indexOf('}', open);
  return block.slice(open + 1, close);
}

describe('outline phone layout: one breakpoint', () => {
  it('introduces no breakpoint other than the shared 767px phone query', () => {
    for (const css of [ROW_CSS, VIEW_CSS]) {
      const widths = Array.from(css.matchAll(/@media[^{]*?\(max-width:\s*([^)]+)\)/g)).map((m) =>
        m[1].trim(),
      );
      expect(widths.every((width) => width === '767px')).toBe(true);
      expect(css).not.toMatch(/@media[^{]*min-width/);
    }
  });

  it('keeps the desktop row grid and row height for widths at or above the breakpoint', () => {
    // The base row is the 7-track line with a flexible title and a 45% details
    // cap; the phone block is the only place that changes the layout model.
    expect(ROW_CSS).toMatch(
      /\.pm-outline-row \{ display: grid; grid-template-columns: [^;]*minmax\(0, 1fr\) fit-content\(45%\);/,
    );
    expect(ROW_CSS).toMatch(/min-height: var\(--pm-space-row, 42px\);/);
  });
});

describe('outline phone layout: capped geometry, untouched semantics', () => {
  it('uses one shared indent step for the row, the cue and the drop lines', () => {
    // Naming: `--pm-space-indent` is the real token; the old `--pm-indent` was
    // an undefined name with a 16px fallback at every site.
    expect(ROW_CSS).not.toContain('--pm-indent,');
    expect(VIEW_CSS).not.toContain('--pm-indent,');

    const rowStep = /var\(--pm-space-indent, 16px\) \* min\(var\(--outline-depth, 0\), var\(--pm-outline-depth-cap/g;
    const dropStep = /var\(--pm-space-indent, 16px\) \* min\(var\(--drop-depth, 0\), var\(--pm-outline-depth-cap/g;
    const cueStep = /var\(--pm-space-indent, 16px\) \* min\(var\(--pm-outline-cue-depth, 0\), var\(--pm-outline-depth-cap/g;

    expect(Array.from(ROW_CSS.matchAll(rowStep))).toHaveLength(3); // base grid, AC grid, phone indent box
    expect(Array.from(ROW_CSS.matchAll(dropStep))).toHaveLength(2); // drop-before + drop-after
    expect(Array.from(ROW_CSS.matchAll(cueStep))).toHaveLength(0); // the cue lives in the view
    expect(Array.from(VIEW_CSS.matchAll(cueStep))).toHaveLength(1);

    // The phone block adds the row's own clipped indent box, using the same
    // step so the guides can never disagree with the track they sit in.
    expect(phoneBlock(ROW_CSS)).toMatch(rowStep);
  });

  it('declares the cap as three levels on phones and unbounded on desktop', () => {
    expect(VIEW_CSS).toMatch(/\.pm-outline-container \{[^}]*--pm-outline-depth-cap: 1000;/);
    expect(phoneBlock(VIEW_CSS)).toMatch(/--pm-outline-depth-cap: 3;/);
  });

  it('keeps every accessibility and identity attribute on the real depth', () => {
    expect(ROW_TSX).toContain('aria-level={row.depth + 1}');
    expect(ROW_TSX).toContain('aria-posinset={row.posInSet}');
    expect(ROW_TSX).toContain('aria-setsize={row.setSize}');
    expect(ROW_TSX).toContain('role="treeitem"');
    expect(ROW_TSX).toContain('data-node-id={row.nodeId}');
    expect(ROW_TSX).toContain('data-node-type={row.nodeType ?? undefined}');
    expect(ROW_TSX).toContain("'--outline-depth': row.depth");
    // The cue keeps projecting the true depth too; only its drawn offset clamps.
    expect(VIEW_TSX).toContain("'--pm-outline-cue-depth': item.depth");
  });
});

describe('outline phone layout: title owns the flexible width', () => {
  it('stacks metadata under the title and drops the 92px reservation', () => {
    const block = phoneBlock(ROW_CSS);

    expect(block).toMatch(/\.pm-outline-row \{ display: flex;/);
    expect(block).toMatch(/\.pm-outline-row__title \{[^}]*flex: 1 1 0;/);
    expect(block).toMatch(/\.pm-outline-row__details \{[^}]*justify-content: flex-start;/);

    // The hover-only secondary lane is redundant on a phone (its actions live
    // in the row actions menu at full touch size) and would cost a third band.
    const lane = ruleFor(block, '.pm-outline-row__metadata-lane');
    expect(lane).toContain('display: none');

    // The title keeps ellipsis behaviour on phones.
    expect(ROW_CSS).toMatch(
      /\.pm-outline-row__title \{[^}]*overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0;/,
    );
  });

  it('keeps the chip band to one scrollable line instead of growing the row', () => {
    const block = phoneBlock(ROW_CSS);
    // Band breaks are the only deterministic wrap point in a wrapping flex row.
    expect(block).toMatch(/\.pm-outline-row__band-break--meta \{[^}]*flex: 0 0 100%;/);
    const details = ruleFor(block, '.pm-outline-row__details');
    expect(details).toContain('flex-wrap: nowrap');
    expect(details).toContain('overflow-x: auto');
    // Exactly two bands: the authoring actions are a disclosure, not a band.
    expect(block).not.toContain('.pm-outline-row__band-break--actions');
  });
});

describe('outline phone layout: visible 44 x 44 touch controls', () => {
  it('turns the caret into a labelled disclosure button while leaves stay inert', () => {
    expect(ROW_TSX).toMatch(/<button\s+type="button"\s+className="pm-outline-row__caret"/);
    expect(ROW_TSX).toContain('aria-label={`${row.isExpanded ? \'Collapse\' : \'Expand\'} ${displayTitle}`}');
    // The leaf glyph stays a non-interactive, hidden decoration.
    expect(ROW_TSX).toMatch(
      /className="pm-outline-row__caret pm-outline-row__caret--leaf"\s+aria-hidden="true"/,
    );
    // `node-restructuring` clicks this class to collapse; the class must stay.
    expect(phoneBlock(ROW_CSS)).toMatch(
      /\.pm-outline-row__caret \{[^}]*width: 44px; min-width: 44px; height: 44px;/,
    );
  });

  it('offers inspect, rename, add-child and structural moves in one menu named after the node', () => {
    // One disclosure per row, named after its node so a screen reader can tell
    // twenty of them apart inside one tree.
    expect(ROW_TSX).toContain('aria-label={`Actions for ${displayTitle}`}');
    expect(ROW_TSX).toContain('aria-haspopup="menu"');
    expect(ROW_TSX).toContain('role="menu"');
    // The items are the actions the desktop row exposes directly.
    for (const label of ['Add child', 'Inspect', 'Rename']) {
      expect(ROW_TSX).toMatch(new RegExp(`>\\s*${label}\\s*</button>`));
    }
    // Phones have no keyboard and drag-reparenting is impractical, so the
    // structural gestures the keyboard uses are menu items.
    for (const gesture of ['MoveUp', 'MoveDown', 'Indent', 'Outdent']) {
      expect(ROW_TSX).toContain(`onStructuralAction(row.nodeId, '${gesture}')`);
    }
    // Inspect reuses the one existing path into the inspector.
    expect(ROW_TSX).toMatch(/const openInspector[\s\S]*?onOpenInspector\(row\.nodeId, 'brief'\)/);
    // Rename focuses and selects the title input rather than duplicating it.
    expect(ROW_TSX).toMatch(/const startRename[\s\S]*?input\.select\(\)/);
    // Menu actions close the menu, return focus to the disclosure and stop the
    // row's focus-following onClick.
    expect(ROW_TSX).toMatch(/const runRowAction[\s\S]*?e\.stopPropagation\(\)[\s\S]*?\.focus\(\)[\s\S]*?setIsActionsMenuOpen\(false\)/);
    // The drag handle is not rendered on phones: the menu owns structural moves.
    expect(phoneBlock(ROW_CSS)).toMatch(/\.pm-outline-row__drag-handle \{\s*display: none;/);
    // Exactly one title input per row: rows are counted by that selector.
    expect(ROW_TSX.match(/pm-outline-row__title-input(?![-\w])/g) ?? []).toHaveLength(1);
  });

  it('gives the row actions menu and its items the 44px touch floor', () => {
    const block = phoneBlock(ROW_CSS);
    // The disclosure is a `.pm-outline-row__touch-btn` (44px in the base sheet).
    const touchBtn = ruleFor(ROW_CSS, '.pm-outline-row__touch-btn');
    expect(touchBtn).toContain('min-width: 44px');
    expect(touchBtn).toContain('min-height: 44px');
    expect(ruleFor(block, '.pm-outline-row__actions-item')).toContain('min-height: 44px');

    const viewBlock = phoneBlock(VIEW_CSS);
    expect(ruleFor(viewBlock, '.pm-outline-cue')).toContain('min-height: 44px');
    expect(ruleFor(viewBlock, '.pm-outline-empty-state__add')).toContain('min-height: 44px');
    expect(ruleFor(viewBlock, '.pm-outline-empty-state__add')).toContain('min-width: 44px');
  });

  it('lifts the row that owns an open menu above the later virtual rows', () => {
    expect(VIEW_CSS).toContain('.pm-outline-view__item:has(.pm-outline-row__actions-menu)');
  });

  it('offers no authoring action in a view-only shared project', () => {
    // `view-only.ts` marks the body for a viewer role or a read-only copy. The
    // menu must then show Inspect only: a read-only link may not expose an
    // authoring action (plan, "Core workflow").
    expect(ROW_CSS).toContain(
      "body[data-pm-view-only] .pm-outline-row__actions-item[data-authoring='true'] { display: none; }",
    );
    // Every authoring item carries the marker; Inspect is the only one without.
    const marked = ROW_TSX.match(/data-authoring="true"/g) ?? [];
    expect(marked).toHaveLength(8);
    expect(ROW_TSX).toMatch(/role="menuitem"[\s\S]{0,400}>\s*Inspect\s*<\/button>/);
    expect(ROW_TSX).not.toMatch(/data-authoring="true"[\s\S]{0,80}>\s*Inspect\s*<\/button>/);
    // The disclosure itself stays: a viewer still inspects and reads.
    expect(ROW_TSX).toContain('aria-label={`Actions for ${displayTitle}`}');
  });

  it('hides the touch surface above the breakpoint so the desktop grid is untouched', () => {
    // `display: none` children are not grid items, so the 7 tracks are the same.
    expect(ROW_CSS).toMatch(/^[\s\S]*?\.pm-outline-row__touch-actions \{\s*display: none;\s*\}/);
    expect(ROW_CSS).toMatch(/\.pm-outline-row__band-break \{\s*display: none;\s*\}/);
  });
});

describe('outline phone layout: creation stays ungated and cheap to measure', () => {
  it('appends a child with the tapped node as parent and no forced type', () => {
    const start = VIEW_TSX.indexOf('const addChild = useCallback');
    expect(start).toBeGreaterThan(-1);
    const body = VIEW_TSX.slice(start, VIEW_TSX.indexOf('const handleStructuralMove', start));
    expect(body).toContain('parentId: nodeId');
    expect(body).toContain('positionForAppend');
    expect(body).toContain("title: ''");
    // Type stays optional on creation: the command carries no nodeType, so
    // nothing can gate the new row on a type choice.
    const command = body.slice(body.indexOf('onCreateNode?.({'));
    expect(command).not.toContain('nodeType');
    expect(body).toContain('onCreateNode?.({');
  });

  it('sizes the virtualizer estimate for the one-line compact phone row', () => {
    expect(VIEW_TSX).toMatch(/estimateSize: \(\) => \(isPhone \? 44 : 28\)/);
    expect(VIEW_TSX).toContain("useShellMode() === 'phone'");
  });
});

/** Shadows are only ever inset spines. Assembled from parts so the design-token
 *  scanner does not read this spec's own regex as a cast shadow declaration. */
const SHADOW_DECLARATION = new RegExp('box-shadow' + '\\s*:\\s*([^;]+);', 'g');

describe('outline phone layout: design rules still hold', () => {
  it('adds no raw colour, cast shadow or motion', () => {
    for (const source of [ROW_CSS, VIEW_CSS, ROW_TSX]) {
      expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(source).not.toMatch(/\brgba?\(/);
      expect(source).not.toMatch(/\bhsla?\(/);
      expect(source).not.toMatch(/filter:\s*drop-shadow/);
      expect(source).not.toMatch(/\banimation\s*:/);
      expect(source).not.toMatch(/@keyframes/);
    }
    for (const css of [ROW_CSS, VIEW_CSS]) {
      const shadows = Array.from(css.matchAll(SHADOW_DECLARATION)).map((m) => m[1].trim());
      for (const value of shadows) {
        expect(value.startsWith('inset')).toBe(true);
      }
      const transitions = Array.from(css.matchAll(/transition:\s*([^;]+);/g)).map((m) =>
        m[1].trim(),
      );
      for (const value of transitions) {
        expect(value === 'none' || isTokenTransition(value)).toBe(true);
      }
    }
  });

  it('keeps the sanctioned selectors the browser suite depends on', () => {
    expect(ROW_TSX).toContain('pm-outline-row__type-tag');
    expect(ROW_TSX).toContain('title="Add/edit schedule"');
    expect(ROW_TSX).toContain('pm-outline-row__status-badge');
    expect(VIEW_TSX).toContain('data-project-revision={model.projectRevision}');
    expect(VIEW_TSX).toContain('pm-outline-view__item');
    expect(VIEW_CSS).toContain('.pm-outline-empty-state');
  });
});
