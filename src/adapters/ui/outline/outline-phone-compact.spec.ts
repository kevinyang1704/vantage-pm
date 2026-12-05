/**
 * Phone Outline (compact tree, detail sheet, filters) source contract.
 *
 * Behaviour is exercised in the browser by tests/mobile/core-workflow and
 * outline-compact specs. These assertions pin what a reviewer cannot see in
 * one diff: every phone control is a 44px target, no text drops under 12px,
 * the stylesheet stays inside the Meridian rules (tokens, no cast shadow, no
 * motion), the sheet is a real modal dialog, and a view-only shared project
 * loses every authoring action the sheet offers.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatCompactFigure } from './outline-compact-row';
import { formatSheetDate, sheetDateSpan } from './outline-phone-sheet';
import { VISIBLE_PATH_STEPS } from './outline-phone-toolbar';

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (name: string): string => readFileSync(join(HERE, name), 'utf-8');
const normalize = (css: string): string =>
  css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ');

const CSS = normalize(read('outline-phone.css'));
const ROW_TSX = read('outline-compact-row.tsx');
const SHEET_TSX = read('outline-phone-sheet.tsx');
const TOOLBAR_TSX = read('outline-phone-toolbar.tsx');
const VIEW_TSX = read('outline-view.tsx');

function ruleFor(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`(?:^|[}\\s])${escaped} \\{([^}]*)\\}`).exec(css);
  return match?.[1] ?? '';
}

describe('phone Outline: touch targets and type size', () => {
  it('makes every row, toggle, chip, path step and sheet control at least 44px', () => {
    expect(ruleFor(CSS, '.pm-outline-crow')).toContain('min-height: 44px');
    expect(ruleFor(CSS, '.pm-outline-crow__toggle, .pm-outline-crow__slot')).toMatch(
      /width: 44px; height: 44px;/,
    );
    expect(ruleFor(CSS, '.pm-outline-filter')).toContain('min-height: 44px');
    expect(ruleFor(CSS, '.pm-outline-path')).toContain('min-height: 44px');
    expect(ruleFor(CSS, '.pm-outline-path__link')).toContain('min-height: 44px');
    expect(ruleFor(CSS, '.pm-outline-sheet__close')).toMatch(/width: 44px; height: 44px;/);
    expect(ruleFor(CSS, '.pm-outline-sheet__action')).toContain('min-height: 44px');
    expect(ruleFor(CSS, '.pm-outline-sheet__field')).toContain('min-height: 52px');
    expect(ruleFor(CSS, '.pm-outline-sheet__title')).toContain('min-height: 44px');
    expect(ruleFor(CSS, '.pm-outline-sheet__finding-dismiss')).toContain('min-height: 44px');
  });

  it('never sets a literal font size under 12px, and keeps focused fields at 16px or more', () => {
    for (const m of CSS.matchAll(/font-size: ([\d.]+)(px|rem)/g)) {
      const px = m[2] === 'rem' ? Number(m[1]) * 16 : Number(m[1]);
      expect(px).toBeGreaterThanOrEqual(12);
    }
    // Phones zoom into a focused text field set under 16px.
    expect(ruleFor(CSS, '.pm-outline-sheet__title')).toContain('font-size: 1.125rem');
    expect(ruleFor(CSS, '.pm-outline-sheet__select')).toContain('font-size: 1rem');
  });
});

describe('phone Outline: design rules', () => {
  it('uses tokens only: no raw colour, no cast shadow, no motion', () => {
    for (const source of [CSS, ROW_TSX, SHEET_TSX, TOOLBAR_TSX]) {
      expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(source).not.toMatch(/\brgba?\(/);
      expect(source).not.toMatch(/\bhsla?\(/);
      expect(source).not.toMatch(/oklch\(/);
    }
    expect(CSS).not.toMatch(new RegExp('box-' + 'shadow'));
    expect(CSS).not.toMatch(/\btransition\s*:/);
    expect(CSS).not.toMatch(/\banimation\s*:/);
  });

  it('shows selection as a tint, never a side stripe', () => {
    expect(ruleFor(CSS, '.pm-outline-crow--selected, .pm-outline-crow--selected:active')).toContain(
      'background-color: var(--pm-focus-bg)',
    );
    expect(CSS).not.toMatch(/\.pm-outline-crow[^{]*\{[^}]*border-left/);
  });

  it('keeps amber for the risk flag only', () => {
    const amber = Array.from(CSS.matchAll(/([^{}]+)\{[^}]*var\(--pm-status-blocked\)[^}]*\}/g)).map((m) =>
      m[1].trim(),
    );
    expect(amber).toEqual(['.pm-outline-crow__flag', '.pm-outline-sheet__finding-flag']);
  });
});

describe('phone Outline: semantics', () => {
  it('keeps the row a real treeitem with level, position and expansion', () => {
    for (const attr of ['role="treeitem"', 'aria-level=', 'aria-posinset=', 'aria-setsize=', 'aria-expanded=', 'aria-selected=']) {
      expect(ROW_TSX).toContain(attr);
    }
    expect(ROW_TSX).toContain('`${row.isExpanded ? \'Collapse\' : \'Expand\'} ${title}`');
  });

  it('makes the sheet a labelled modal dialog that traps Tab and closes on Escape', () => {
    expect(SHEET_TSX).toContain('role="dialog"');
    expect(SHEET_TSX).toContain('aria-modal="true"');
    expect(SHEET_TSX).toContain('aria-label={`Details for ${titleForLabel}`}');
    expect(SHEET_TSX).toContain("e.key === 'Escape'");
    expect(SHEET_TSX).toContain('focusableWithin(dialogRef.current)');
  });

  it('never gates creation on a type: "No type" is the first type choice', () => {
    expect(SHEET_TSX).toMatch(/<option value="">No type<\/option>\s*\{NODE_TYPE_OPTIONS/);
  });

  it('hides every authoring action from a view-only shared project', () => {
    const authoring = SHEET_TSX.match(/data-authoring="true"/g) ?? [];
    // Move up, Move down, Outdent, Indent (one mapped button), Add child, Add below.
    expect(authoring.length).toBe(3);
    expect(CSS).toContain("body[data-pm-view-only] .pm-outline-sheet [data-authoring='true'] { display: none; }");
    expect(CSS).toContain('body[data-pm-view-only] .pm-outline-sheet__moves { display: none; }');
  });

  it('only filters and compacts on the phone side of the breakpoint', () => {
    expect(VIEW_TSX).toContain("const isPhone = useShellMode() === 'phone';");
    expect(VIEW_TSX).toContain("const phoneFilterActive = isPhone && phoneFilter !== 'all';");
    expect(VIEW_TSX).toContain('!isPhone && focusedRowIndex !== -1');
  });
});

describe('phone Outline: formatting', () => {
  it('shows one figure in points, or nothing', () => {
    expect(formatCompactFigure(13)).toBe('13 pt');
    expect(formatCompactFigure(0)).toBe('0 pt');
    expect(formatCompactFigure(null)).toBeNull();
  });

  it('formats ISO dates as month and day, leaving anything else as authored', () => {
    expect(formatSheetDate('2026-10-19')).toBe('Oct 19');
    expect(formatSheetDate('2026-01-05')).toBe('Jan 5');
    expect(formatSheetDate('next week')).toBe('next week');
    expect(formatSheetDate('2026-13-01')).toBe('2026-13-01');
  });

  it('prefers authored dates, then derived ones, then a duration', () => {
    const none = { startDate: null, endDate: null, durationDays: null, derivedStartDate: null, derivedEndDate: null };
    expect(sheetDateSpan({ ...none, startDate: '2026-10-19', endDate: '2026-11-13' })).toBe('Oct 19 → Nov 13');
    expect(sheetDateSpan({ ...none, derivedStartDate: '2026-10-05', derivedEndDate: '2026-11-27' })).toBe(
      'Oct 5 → Nov 27',
    );
    expect(sheetDateSpan({ ...none, startDate: '2026-10-19', derivedEndDate: '2026-11-27' })).toBe('From Oct 19');
    expect(sheetDateSpan({ ...none, endDate: '2026-11-13' })).toBe('Until Nov 13');
    expect(sheetDateSpan({ ...none, durationDays: 10 })).toBe('10 days');
    expect(sheetDateSpan(none)).toBeNull();
  });

  it('shows at most two path steps', () => {
    expect(VISIBLE_PATH_STEPS).toBe(2);
  });
});
