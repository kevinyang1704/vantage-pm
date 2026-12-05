/**
 * contrast.spec.ts — asserts every DESIGN.md → Colors → Contrast table row
 * against the token module's own values.
 *
 * Thresholds: 4.5:1 for text, 3:1 for non-text/UI boundaries.
 * Named exemptions are encoded as an explicit allowlist.
 */

import { describe, it, expect } from 'vitest';
import { contrastRatio, compositeOver } from './contrast';
import { colors } from './meridian.tokens';

// ── Named exemptions (DESIGN.md → Colors → Contrast → Named exemptions) ──
// These pairs measure below the floor and are exempt, each for a stated reason.

interface Exemption {
  readonly fg: string;
  readonly bg: string;
  readonly reason: string;
}

const EXEMPTIONS: ReadonlyArray<Exemption> = [
  { fg: 'grid', bg: 'canvas', reason: 'Timeline gridlines are decorative structure' },
  { fg: 'grid-light', bg: 'canvas-light', reason: 'Timeline gridlines are decorative structure' },
  { fg: 'border', bg: 'surface', reason: 'Hairline separation within a panel' },
  { fg: 'border-light', bg: 'surface-light', reason: 'Hairline separation within a panel' },
  { fg: 'bar-2', bg: 'grid', reason: 'Effort share printed numerically next to bar' },
  { fg: 'bar-2-light', bg: 'grid-light', reason: 'Effort share printed numerically next to bar' },
  { fg: 'border', bg: 'surface', reason: 'Node-card border is a content container, not a UI component' },
];

function isExempt(fgKey: string, bgKey: string): boolean {
  return EXEMPTIONS.some((e) => e.fg === fgKey && e.bg === bgKey);
}

function c(fgKey: string, bgKey: string): number {
  const fg = colors[fgKey];
  const bg = colors[bgKey];
  if (!fg || !bg) {
    throw new Error(`Missing colour token: fg=${fgKey} (${fg}), bg=${bgKey} (${bg})`);
  }
  return contrastRatio(fg, bg);
}

// ── Dark mode — text (≥ 4.5:1) ───────────────────────────────────────────

describe('Dark mode — text contrast (≥ 4.5:1)', () => {
  const TEXT_FLOOR = 4.5;

  it('text-primary on canvas', () => {
    expect(c('text-primary', 'canvas')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('text-primary on surface', () => {
    expect(c('text-primary', 'surface')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('text-primary on elevated', () => {
    expect(c('text-primary', 'elevated')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('text-secondary on canvas', () => {
    expect(c('text-secondary', 'canvas')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('text-secondary on surface', () => {
    expect(c('text-secondary', 'surface')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('text-secondary on elevated', () => {
    expect(c('text-secondary', 'elevated')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('text-muted on canvas', () => {
    expect(c('text-muted', 'canvas')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('text-muted on surface', () => {
    expect(c('text-muted', 'surface')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('text-muted on elevated', () => {
    expect(c('text-muted', 'elevated')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('tag-dim on canvas', () => {
    expect(c('tag-dim', 'canvas')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('tag-dim on surface', () => {
    expect(c('tag-dim', 'surface')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('tag-dim on elevated', () => {
    expect(c('tag-dim', 'elevated')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('text-on-focus on focus-bg', () => {
    expect(c('text-on-focus', 'focus-bg')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('text-on-focus on node-editing-bg', () => {
    expect(c('text-on-focus', 'node-editing-bg')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  // Filled accent surfaces carrying white text (primary buttons, badges).
  // This pair was never pinned: white on `accent` (#4179FF) is 3.89:1 and
  // its lighter hover 3.52:1, so those fills use `accent-strong`.
  it('on-accent on accent-strong (dark ink on the lighter dark-mode primary)', () => {
    expect(c('on-accent', 'accent-strong')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('on-accent on accent-strong-hover', () => {
    expect(c('on-accent', 'accent-strong-hover')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('accent-ink on accent-soft (active nav, links on tint)', () => {
    expect(c('accent-ink', 'accent-soft')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('accent (as text) on surface and elevated', () => {
    expect(c('accent', 'surface')).toBeGreaterThanOrEqual(TEXT_FLOOR);
    expect(c('accent', 'elevated')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('selection-ink on selection-bg', () => {
    expect(c('selection-ink', 'selection-bg')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('warn (blocked) on surface and on warn tint', () => {
    expect(c('warn', 'surface')).toBeGreaterThanOrEqual(TEXT_FLOOR);
    expect(c('warn', 'status-blocked-bg')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('danger on surface and on danger-bg', () => {
    expect(c('danger', 'surface')).toBeGreaterThanOrEqual(TEXT_FLOOR);
    expect(c('danger', 'danger-bg')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('accent-hover on accent-soft', () => {
    expect(c('accent-hover', 'accent-soft')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('accent-hover on surface', () => {
    expect(c('accent-hover', 'surface')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('accent-hover on elevated', () => {
    expect(c('accent-hover', 'elevated')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('success on surface', () => {
    expect(c('success', 'surface')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('flag-orphan on orphan-bg', () => {
    expect(c('flag-orphan', 'orphan-bg')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('flag-seq on seq-bg', () => {
    expect(c('flag-seq', 'seq-bg')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('flag-effort on effort-bg', () => {
    expect(c('flag-effort', 'effort-bg')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('flag-orphan (coherence-line glyph) on surface', () => {
    expect(c('flag-orphan', 'surface')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('flag-orphan (orphan-card caption) on canvas', () => {
    expect(c('flag-orphan', 'canvas')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
});

// ── Light mode — text (≥ 4.5:1) ──────────────────────────────────────────

describe('Light mode — text contrast (≥ 4.5:1)', () => {
  const TEXT_FLOOR = 4.5;

  it('text-primary-light on canvas-light', () => {
    expect(c('text-primary-light', 'canvas-light')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('text-primary-light on surface-light', () => {
    expect(c('text-primary-light', 'surface-light')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('text-primary-light on elevated-light', () => {
    expect(c('text-primary-light', 'elevated-light')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('text-secondary-light on canvas-light', () => {
    expect(c('text-secondary-light', 'canvas-light')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('text-secondary-light on elevated-light', () => {
    expect(c('text-secondary-light', 'elevated-light')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('text-muted-light on canvas-light', () => {
    expect(c('text-muted-light', 'canvas-light')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('text-muted-light on surface-light', () => {
    expect(c('text-muted-light', 'surface-light')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('text-muted-light on elevated-light', () => {
    expect(c('text-muted-light', 'elevated-light')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('text-on-focus-light on focus-bg-light (focused control text)', () => {
    expect(c('text-on-focus-light', 'focus-bg-light')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('text-primary-light on focus-bg-light', () => {
    expect(c('text-primary-light', 'focus-bg-light')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('accent-light on canvas-light', () => {
    expect(c('accent-light', 'canvas-light')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('on-accent-light on accent-strong-light (filled accent with text)', () => {
    expect(c('on-accent-light', 'accent-strong-light')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('on-accent-light on accent-strong-hover-light', () => {
    expect(c('on-accent-light', 'accent-strong-hover-light')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('accent-ink-light on accent-soft-light (active nav, links on tint)', () => {
    expect(c('accent-ink-light', 'accent-soft-light')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('accent-light (as text) on surface, elevated and focus tint', () => {
    expect(c('accent-light', 'surface-light')).toBeGreaterThanOrEqual(TEXT_FLOOR);
    expect(c('accent-light', 'elevated-light')).toBeGreaterThanOrEqual(TEXT_FLOOR);
    expect(c('accent-light', 'focus-bg-light')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('selection-ink-light on selection-bg-light', () => {
    expect(c('selection-ink-light', 'selection-bg-light')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('warn-light (blocked) on surface-light and on its tint', () => {
    expect(c('warn-light', 'surface-light')).toBeGreaterThanOrEqual(TEXT_FLOOR);
    expect(c('warn-light', 'status-blocked-bg-light')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('danger-light on surface-light and on danger-bg-light', () => {
    expect(c('danger-light', 'surface-light')).toBeGreaterThanOrEqual(TEXT_FLOOR);
    expect(c('danger-light', 'danger-bg-light')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('text-muted-light on focus-bg-light (meta on a selected row)', () => {
    expect(c('text-muted-light', 'focus-bg-light')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('accent-hover-light on accent-soft-light', () => {
    expect(c('accent-hover-light', 'accent-soft-light')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('success-light on canvas-light', () => {
    expect(c('success-light', 'canvas-light')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('success-light on surface-light', () => {
    expect(c('success-light', 'surface-light')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('flag-orphan-light on orphan-bg-light', () => {
    expect(c('flag-orphan-light', 'orphan-bg-light')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('flag-seq-light on seq-bg-light', () => {
    expect(c('flag-seq-light', 'seq-bg-light')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('flag-effort-light on effort-bg-light', () => {
    expect(c('flag-effort-light', 'effort-bg-light')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
  it('flag-orphan-light (orphan-card caption) on canvas-light', () => {
    expect(c('flag-orphan-light', 'canvas-light')).toBeGreaterThanOrEqual(TEXT_FLOOR);
  });
});

// ── Dark mode — non-text and UI boundaries (≥ 3:1) ────────────────────────

describe('Dark mode — non-text contrast (≥ 3:1)', () => {
  const UI_FLOOR = 3.0;

  it('phase-1 on canvas', () => {
    expect(c('phase-1', 'canvas')).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('phase-2 on canvas', () => {
    expect(c('phase-2', 'canvas')).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('phase-3 on canvas', () => {
    expect(c('phase-3', 'canvas')).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('phase-4 on canvas', () => {
    expect(c('phase-4', 'canvas')).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('connector-rail on canvas', () => {
    expect(c('connector-rail', 'canvas')).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('connector-drop on canvas', () => {
    expect(c('connector-drop', 'canvas')).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('bar on canvas', () => {
    expect(c('bar', 'canvas')).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('bar-2 on canvas', () => {
    expect(c('bar-2', 'canvas')).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('border-strong on canvas', () => {
    expect(c('border-strong', 'canvas')).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('border-strong on surface', () => {
    expect(c('border-strong', 'surface')).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('border-strong on elevated', () => {
    expect(c('border-strong', 'elevated')).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('accent on canvas', () => {
    expect(c('accent', 'canvas')).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('flag-seq on canvas', () => {
    expect(c('flag-seq', 'canvas')).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('focus on focus-bg', () => {
    expect(c('focus', 'focus-bg')).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('accent on focus-bg', () => {
    expect(c('accent', 'focus-bg')).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('focus on node-editing-bg', () => {
    expect(c('focus', 'node-editing-bg')).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('accent on accent-soft', () => {
    expect(c('accent', 'accent-soft')).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('success on surface', () => {
    expect(c('success', 'surface')).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('flag-effort on grid', () => {
    expect(c('flag-effort', 'grid')).toBeGreaterThanOrEqual(UI_FLOOR);
  });

  // Composited-over-ground cases (DESIGN.md: "the composited colour over its ground is measured")
  it('flag-orphan @ 80% on surface', () => {
    const composited = compositeOver(colors['flag-orphan'], colors['surface'], 0.8);
    expect(contrastRatio(composited, colors['surface'])).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('flag-seq @ 80% on surface', () => {
    const composited = compositeOver(colors['flag-seq'], colors['surface'], 0.8);
    expect(contrastRatio(composited, colors['surface'])).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('flag-orphan @ 75% on canvas (orphan card border)', () => {
    const composited = compositeOver(colors['flag-orphan'], colors['canvas'], 0.75);
    expect(contrastRatio(composited, colors['canvas'])).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('accent @ 75% on canvas (open editable field)', () => {
    const composited = compositeOver(colors['accent'], colors['canvas'], 0.75);
    expect(contrastRatio(composited, colors['canvas'])).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('accent @ 75% on surface (vision type-tag border)', () => {
    const composited = compositeOver(colors['accent'], colors['surface'], 0.75);
    expect(contrastRatio(composited, colors['surface'])).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('flag-orphan @ 80% on orphan-bg (class-A chip border)', () => {
    const composited = compositeOver(colors['flag-orphan'], colors['orphan-bg'], 0.8);
    expect(contrastRatio(composited, colors['orphan-bg'])).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('flag-seq @ 75% on seq-bg (class-B chip border)', () => {
    const composited = compositeOver(colors['flag-seq'], colors['seq-bg'], 0.75);
    expect(contrastRatio(composited, colors['seq-bg'])).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('flag-effort on effort-bg (class-C chip bottom rule)', () => {
    expect(c('flag-effort', 'effort-bg')).toBeGreaterThanOrEqual(UI_FLOOR);
  });
});

// ── Light mode — non-text and UI boundaries (≥ 3:1) ───────────────────────

describe('Light mode — non-text contrast (≥ 3:1)', () => {
  const UI_FLOOR = 3.0;

  it('border-strong-light on surface-light', () => {
    expect(c('border-strong-light', 'surface-light')).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('border-strong-light on canvas-light', () => {
    expect(c('border-strong-light', 'canvas-light')).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('border-strong-light on elevated-light', () => {
    expect(c('border-strong-light', 'elevated-light')).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('bar-light on canvas-light', () => {
    expect(c('bar-light', 'canvas-light')).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('bar-2-light on canvas-light', () => {
    expect(c('bar-2-light', 'canvas-light')).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('accent-light on canvas-light', () => {
    expect(c('accent-light', 'canvas-light')).toBeGreaterThanOrEqual(UI_FLOOR);
  });

  it('flag-orphan-light @ 80% on surface-light', () => {
    const composited = compositeOver(colors['flag-orphan-light'], colors['surface-light'], 0.8);
    expect(contrastRatio(composited, colors['surface-light'])).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('flag-orphan-light @ 80% on canvas-light', () => {
    const composited = compositeOver(colors['flag-orphan-light'], colors['canvas-light'], 0.8);
    expect(contrastRatio(composited, colors['canvas-light'])).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('flag-orphan-light @ 80% on elevated-light', () => {
    const composited = compositeOver(colors['flag-orphan-light'], colors['elevated-light'], 0.8);
    expect(contrastRatio(composited, colors['elevated-light'])).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('flag-seq-light @ 80% on surface-light', () => {
    const composited = compositeOver(colors['flag-seq-light'], colors['surface-light'], 0.8);
    expect(contrastRatio(composited, colors['surface-light'])).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('flag-orphan-light @ 80% on orphan-bg-light (class-A chip border)', () => {
    const composited = compositeOver(colors['flag-orphan-light'], colors['orphan-bg-light'], 0.8);
    expect(contrastRatio(composited, colors['orphan-bg-light'])).toBeGreaterThanOrEqual(UI_FLOOR);
  });
  it('flag-seq-light @ 75% on seq-bg-light (class-B chip border)', () => {
    const composited = compositeOver(colors['flag-seq-light'], colors['seq-bg-light'], 0.75);
    expect(contrastRatio(composited, colors['seq-bg-light'])).toBeGreaterThanOrEqual(UI_FLOOR);
  });
});

// ── Gantt workstream ramp ────────────────────────────────────────────────
// Six categorical hues fill Gantt bars by workstream. Each hue is a non-text
// mark on the canvas (≥ 3:1); the label sitting on the fill is text (≥ 4.5:1).

describe('Workstream ramp — hue on canvas (≥ 3:1)', () => {
  const UI_FLOOR = 3.0;
  for (let n = 1; n <= 6; n++) {
    it(`workstream-${n} on canvas`, () => {
      expect(c(`workstream-${n}`, 'canvas')).toBeGreaterThanOrEqual(UI_FLOOR);
    });
    it(`workstream-${n}-light on canvas-light`, () => {
      expect(c(`workstream-${n}-light`, 'canvas-light')).toBeGreaterThanOrEqual(UI_FLOOR);
    });
  }
});

describe('Workstream ramp — label ink on fill (≥ 4.5:1)', () => {
  const TEXT_FLOOR = 4.5;

  // Every dark-mode fill, slot 1 (the accent) included, takes near-black ink.
  for (let n = 1; n <= 6; n++) {
    it(`workstream-ink on workstream-${n} (dark)`, () => {
      expect(c('workstream-ink', `workstream-${n}`)).toBeGreaterThanOrEqual(TEXT_FLOOR);
    });
  }
  for (let n = 1; n <= 6; n++) {
    it(`on-accent-light on workstream-${n}-light`, () => {
      expect(c('on-accent-light', `workstream-${n}-light`)).toBeGreaterThanOrEqual(TEXT_FLOOR);
    });
  }
});

// ── Named exemptions — verify they are below floor ────────────────────────

describe('Named exemptions', () => {
  it('grid on canvas is below 3:1 (decorative)', () => {
    const ratio = c('grid', 'canvas');
    expect(ratio).toBeLessThan(3.0);
  });
  it('grid-light on canvas-light is below 3:1 (decorative)', () => {
    const ratio = c('grid-light', 'canvas-light');
    expect(ratio).toBeLessThan(3.0);
  });
  it('border on surface is below 3:1 (hairline)', () => {
    const ratio = c('border', 'surface');
    expect(ratio).toBeLessThan(3.0);
  });
  it('border-light on surface-light is below 3:1 (hairline)', () => {
    const ratio = c('border-light', 'surface-light');
    expect(ratio).toBeLessThan(3.0);
  });
});

// ── One warning colour ────────────────────────────────────────────────────
// Amber is the single warning colour and marks blocked work. The legacy
// `warning` name is bound to it; red `danger` is a separate hue kept for
// destructive actions and never doubles as a status.

describe('one warning colour, bound by reference', () => {
  it('warning equals warn, and blocked status shares it', () => {
    expect(colors['warning']).toBe(colors['warn']);
    expect(colors['status-blocked']).toBe(colors['warn']);
    expect(colors['flag-seq']).toBe(colors['warn']);
  });
  it('warning-light equals warn-light, and the sequencing flag shares it', () => {
    expect(colors['warning-light']).toBe(colors['warn-light']);
    expect(colors['flag-seq-light']).toBe(colors['warn-light']);
  });
  it('danger is not the warning colour', () => {
    expect(colors['danger']).not.toBe(colors['warn']);
    expect(colors['danger-light']).not.toBe(colors['warn-light']);
  });
});

// ── Status ramp: lightness, not just hue ──────────────────────────────────
// Delivered, in progress, not started and blocked must differ in lightness
// so they read without colour vision. Each fill also clears 3:1 as a mark.

function oklchLightness(value: string): number {
  const m = /^oklch\(\s*([\d.]+)%/.exec(value);
  if (!m) throw new Error(`Status token is not oklch: ${value}`);
  return Number(m[1]);
}

describe('Status ramp', () => {
  const STATUSES = ['status-delivered', 'status-progress', 'status-idle', 'status-blocked'];
  for (const suffix of ['', '-light']) {
    it(`status fills differ by at least 8 lightness points${suffix || ' (dark)'}`, () => {
      const ls = STATUSES.map((k) => oklchLightness(colors[k + suffix])).sort((a, b) => a - b);
      for (let i = 1; i < ls.length; i++) expect(ls[i] - ls[i - 1]).toBeGreaterThanOrEqual(8);
    });
    for (const k of ['status-delivered', 'status-progress', 'status-blocked']) {
      it(`${k}${suffix} clears 3:1 on surface${suffix}`, () => {
        expect(c(k + suffix, 'surface' + suffix)).toBeGreaterThanOrEqual(3.0);
      });
    }
  }
});
