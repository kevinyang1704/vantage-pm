/**
 * Meridian token set — typed, frozen source of every design value.
 *
 * Impeccable facelift (2026-12): colours are OKLCH, defined once for dark
 * (primary, bare :root) and once for light (`-light` peers). Text roles each
 * clear 4.5:1 on every surface they sit on and fills clear 3:1, asserted in
 * contrast.spec.ts. DESIGN.md at the repo root describes the system in prose.
 *
 * Status colour (delivered, in progress, not started, blocked) appears only in
 * data: bars, chips and the risk column. Each status also steps in lightness,
 * so it reads without hue. Amber is the single warning colour and marks
 * blocked work only. Red (`danger`) is reserved for destructive actions.
 *
 * Conventions (root AGENTS.md):
 *   - Readonly<> + Object.freeze() on every map
 *   - ESM only
 *   - No as any / @ts-ignore
 */

// ── Dark colours (primary mode) ──────────────────────────────────────────

const darkColors = Object.freeze({
  canvas: 'oklch(17% 0.012 265)', // paper
  surface: 'oklch(20.5% 0.013 265)', // panel
  elevated: 'oklch(24% 0.014 265)', // sunk
  border: 'oklch(30% 0.014 265)', // rule
  'border-strong': 'oklch(54% 0.02 265)', // rule-strong; control outlines, 3:1
  'text-primary': 'oklch(94% 0.006 265)', // ink
  'text-secondary': 'oklch(80% 0.012 265)', // ink-2
  'text-muted': 'oklch(72% 0.014 265)', // ink-3
  'text-on-focus': 'oklch(100% 0 0)', // text on the dark focus tint
  // Accent: a lighter Vantage blue on dark. Fills carry dark ink (`on-accent`).
  accent: 'oklch(70% 0.15 262)',
  'accent-hover': 'oklch(76% 0.12 262)',
  'accent-ink': 'oklch(80% 0.1 262)', // accent as text and links
  'accent-soft': 'oklch(29% 0.06 262)', // tint: active nav, selection
  'accent-strong': 'oklch(70% 0.15 262)', // primary button fill
  'accent-strong-hover': 'oklch(76% 0.12 262)',
  'on-accent': 'oklch(17% 0.02 265)', // text on accent fills
  focus: 'oklch(70% 0.15 262)',
  'focus-bg': 'oklch(27% 0.05 262)',
  'selection-bg': 'oklch(29% 0.06 262)',
  'selection-ink': 'oklch(94% 0.006 265)',
  success: 'oklch(74% 0.14 150)',
  // Coherence flags. Orphan and effort are not warnings: they read as quiet
  // neutral text with their glyph. Sequencing conflicts are blocked work and
  // share the amber ramp.
  'flag-orphan': 'oklch(80% 0.012 265)',
  'flag-seq': 'oklch(82% 0.14 75)',
  'flag-effort': 'oklch(80% 0.012 265)',
  'orphan-bg': 'oklch(26% 0.014 265)',
  'seq-bg': 'oklch(29% 0.05 70)',
  'effort-bg': 'oklch(26% 0.014 265)',
  warn: 'oklch(82% 0.14 75)',
  'warn-bg': 'color-mix(in oklch, oklch(82% 0.14 75) 14%, var(--pm-surface))',
  // Status ramp, light to dark: blocked 82, delivered 74, in progress 62, not started 42.
  'status-delivered': 'oklch(74% 0.14 150)',
  'status-progress': 'oklch(62% 0.16 262)',
  'status-idle': 'oklch(42% 0.012 265)',
  'status-blocked': 'oklch(82% 0.14 75)',
  'status-blocked-bg': 'oklch(29% 0.05 70)',
  danger: 'oklch(70% 0.17 22)',
  'danger-bg': 'oklch(28% 0.06 22)',
  bar: 'oklch(66% 0.16 262)',
  'bar-2': 'oklch(52% 0.03 265)',
  grid: 'oklch(23% 0.013 265)',
  // ── Gantt workstream ramp ────────────────────────────────────────────────
  // The timeline is the one rich visual, so it keeps six categorical hues,
  // assigned to workstreams (nearest Theme ancestor) in document order and
  // wrapped after six. All sit at a similar lightness so none leads; each
  // clears 3:1 on `canvas` and takes `workstream-ink` labels at 4.5:1.
  'workstream-1': 'oklch(70% 0.15 262)',
  'workstream-2': 'oklch(72% 0.12 230)',
  'workstream-3': 'oklch(74% 0.14 150)',
  'workstream-4': 'oklch(72% 0.14 295)',
  'workstream-5': 'oklch(72% 0.14 355)',
  'workstream-6': 'oklch(74% 0.13 55)',
  // Near-black label ink for the dark-mode workstream fills. No light peer:
  // light fills are deep and take white ink via a CSS override.
  'workstream-ink': 'oklch(17% 0.02 265)',
  // Vantage mark facets (brand/vantage-mark.ts), darkest to lightest. The
  // mark is the same in both themes, so these have no light peers. Also
  // baked into the generated app, favicon and PWA icons, so they stay hex.
  'brand-facet-deep': '#0E2A9C',
  'brand-facet-strong': '#1C47E6',
  'brand-facet-mid': '#3569FF',
  'brand-facet-bright': '#6C9BFF',
  'brand-facet-pale': '#B9D1FF',
  'brand-facet-glint': '#EEF4FF',
  // App-icon tile behind the mark: a navy-to-black fall with a blue glow.
  'brand-tile-top': '#0D1A4A',
  'brand-tile-bottom': '#04060F',
  'brand-tile-glow': '#1F4BFF',
} as const);

// ── Light-mode peers ──────────────────────────────────────────────────────

const lightColors = Object.freeze({
  'canvas-light': 'oklch(98.6% 0.003 260)',
  'surface-light': 'oklch(100% 0 0)',
  'elevated-light': 'oklch(96.4% 0.005 260)',
  'border-light': 'oklch(91% 0.006 265)',
  'border-strong-light': 'oklch(62% 0.015 265)',
  'text-primary-light': 'oklch(22% 0.02 265)',
  'text-secondary-light': 'oklch(42% 0.02 265)',
  'text-muted-light': 'oklch(50% 0.018 265)',
  'text-on-focus-light': 'oklch(22% 0.02 265)', // text on the pale focus tint
  // Accent: the Vantage blue #1F52D6, with #1A44B3 for text and hover.
  'accent-light': 'oklch(49.4% 0.21 264)',
  'accent-hover-light': 'oklch(43.5% 0.182 264)',
  'accent-ink-light': 'oklch(43.5% 0.182 264)',
  'accent-soft-light': 'oklch(95.5% 0.025 265)',
  'accent-strong-light': 'oklch(49.4% 0.21 264)',
  'accent-strong-hover-light': 'oklch(43.5% 0.182 264)',
  'on-accent-light': 'oklch(100% 0 0)',
  'focus-light': 'oklch(49.4% 0.21 264)',
  'focus-bg-light': 'oklch(95.5% 0.025 265)',
  'selection-bg-light': 'oklch(92% 0.045 265)',
  'selection-ink-light': 'oklch(22% 0.02 265)',
  'success-light': 'oklch(48% 0.11 150)',
  'flag-orphan-light': 'oklch(42% 0.02 265)',
  'flag-seq-light': 'oklch(47% 0.12 60)',
  'flag-effort-light': 'oklch(42% 0.02 265)',
  'orphan-bg-light': 'oklch(96.4% 0.005 260)',
  'seq-bg-light': 'oklch(96% 0.035 75)',
  'effort-bg-light': 'oklch(96.4% 0.005 260)',
  'warn-light': 'oklch(47% 0.12 60)',
  'warn-bg-light': 'oklch(96% 0.035 75)',
  // Status ramp, dark to light: delivered 40, in progress 56, blocked 66, not started 86.
  'status-delivered-light': 'oklch(40% 0.1 150)',
  'status-progress-light': 'oklch(56% 0.18 262)',
  'status-idle-light': 'oklch(86% 0.008 265)',
  'status-blocked-light': 'oklch(66% 0.15 65)',
  'status-blocked-bg-light': 'oklch(96% 0.035 75)',
  'danger-light': 'oklch(50% 0.18 25)',
  'danger-bg-light': 'oklch(96% 0.025 25)',
  'bar-light': 'oklch(49.4% 0.21 264)',
  'bar-2-light': 'oklch(62% 0.02 265)',
  'grid-light': 'oklch(92% 0.006 265)',
  // Gantt workstream ramp — light peers. Deep, at a similar lightness, each
  // clearing 3:1 on `canvas-light` and taking white label ink at 4.5:1.
  'workstream-1-light': 'oklch(49.4% 0.21 264)',
  'workstream-2-light': 'oklch(50% 0.09 228)',
  'workstream-3-light': 'oklch(51% 0.12 152)',
  'workstream-4-light': 'oklch(50% 0.2 291)',
  'workstream-5-light': 'oklch(52% 0.16 359)',
  'workstream-6-light': 'oklch(53% 0.12 54)',
} as const);

// ── Derived tokens (dark-only — no light peers) ───────────────────────────
//
// The phase ramp, connector tints, tag-dim and node-editing ground are
// derived against the dark canvas only. A guard (check-design-tokens.mjs)
// fails the build if a light-mode rule references one of them.

const derivedDark = Object.freeze({
  'phase-1': 'oklch(70% 0.15 262)',
  'phase-2': 'oklch(64% 0.12 262)',
  'phase-3': 'oklch(58% 0.09 262)',
  'phase-4': 'oklch(54% 0.06 262)',
  'connector-rail': 'oklch(50% 0.03 265)',
  'connector-drop': 'oklch(54% 0.04 265)',
  'tag-dim': 'oklch(72% 0.014 265)',
  'node-editing-bg': 'oklch(22% 0.03 262)',
} as const);

/**
 * Tokens that have NO light-mode peer.
 * A guard (scripts/check-design-tokens.mjs) fails the build if any
 * light-mode CSS rule references one of these.
 */
export const DARK_ONLY_DERIVED: Readonly<Set<string>> = Object.freeze(
  new Set(Object.keys(derivedDark)),
);

// ── warning, bound by reference ───────────────────────────────────────────
// `--pm-warning` is the legacy name for the single amber. It is bound to
// `warn` so the two can never drift. `danger` is its own red, for
// destructive actions only.

const warning = darkColors['warn'];
const warningLight = lightColors['warn-light'];

// ── Full colour maps ──────────────────────────────────────────────────────

export const colors: Readonly<Record<string, string>> = Object.freeze({
  ...darkColors,
  ...lightColors,
  ...derivedDark,
  warning,
  'warning-light': warningLight,
});

// ── Typography ────────────────────────────────────────────────────────────
//
// IBM Plex Sans for the interface, IBM Plex Mono for figures (counts, points,
// dates, percentages) with tabular numbers. Functional text never goes below
// 12px; body is 13px. No role carries uppercase tracking: every
// letter-spacing is 0.

const sansFamily =
  '"IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
const monoFamily =
  '"IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace';

export interface TypographyRole {
  readonly fontFamily: string;
  readonly fontSize: string; // rem, computed as px / 16
  readonly fontWeight: string;
  readonly lineHeight?: string;
  readonly letterSpacing?: string;
}

export const typography: Readonly<Record<string, Readonly<TypographyRole>>> =
  Object.freeze({
    body: Object.freeze({
      fontFamily: sansFamily,
      fontSize: '0.8125rem', // 13px
      fontWeight: '400',
      lineHeight: '1.5',
    }),
    'node-title': Object.freeze({
      fontFamily: sansFamily,
      fontSize: '0.9375rem', // 15px — authored content
      fontWeight: '400',
      lineHeight: '1.4',
    }),
    'node-title-structural': Object.freeze({
      fontFamily: sansFamily,
      fontSize: '0.8125rem', // 13px
      fontWeight: '600',
      letterSpacing: '0em',
    }),
    'node-title-trunk': Object.freeze({
      fontFamily: sansFamily,
      fontSize: '0.9375rem', // 15px
      fontWeight: '600',
    }),
    'ac-text': Object.freeze({
      fontFamily: sansFamily,
      fontSize: '0.75rem', // 12px
      fontWeight: '400',
    }),
    'panel-title': Object.freeze({
      fontFamily: sansFamily,
      fontSize: '1rem', // 16px
      fontWeight: '600',
      letterSpacing: '0em',
    }),
    'card-title': Object.freeze({
      fontFamily: sansFamily,
      fontSize: '1rem', // 16px
      fontWeight: '600',
      letterSpacing: '0em',
    }),
    'stat-value': Object.freeze({
      fontFamily: monoFamily,
      fontSize: '1.25rem', // 20px
      fontWeight: '500',
      lineHeight: '1.25',
    }),
    control: Object.freeze({
      fontFamily: sansFamily,
      fontSize: '0.8125rem', // 13px
      fontWeight: '400',
    }),
    chip: Object.freeze({
      fontFamily: sansFamily,
      fontSize: '0.75rem', // 12px
      fontWeight: '400',
    }),
    'mono-meta': Object.freeze({
      fontFamily: sansFamily,
      fontSize: '0.75rem', // 12px
      fontWeight: '400',
    }),
    'mono-meta-sm': Object.freeze({
      fontFamily: sansFamily,
      fontSize: '0.75rem', // 12px — the functional floor
      fontWeight: '400',
    }),
    'mono-pill': Object.freeze({
      fontFamily: sansFamily,
      fontSize: '0.75rem', // 12px
      fontWeight: '500',
    }),
    'mono-status': Object.freeze({
      fontFamily: sansFamily,
      fontSize: '0.75rem', // 12px
      fontWeight: '500',
    }),
    'type-tag': Object.freeze({
      fontFamily: sansFamily,
      fontSize: '0.75rem', // 12px
      fontWeight: '500',
      letterSpacing: '0em',
    }),
    'type-tag-svg': Object.freeze({
      fontFamily: sansFamily,
      fontSize: '0.75rem', // 12px
      fontWeight: '500',
      letterSpacing: '0em',
    }),
    'column-header': Object.freeze({
      fontFamily: sansFamily,
      fontSize: '0.75rem', // 12px
      fontWeight: '500',
      letterSpacing: '0em',
    }),
    'stat-label': Object.freeze({
      fontFamily: sansFamily,
      fontSize: '0.75rem', // 12px
      fontWeight: '500',
      letterSpacing: '0em',
    }),
    'section-label': Object.freeze({
      fontFamily: sansFamily,
      fontSize: '0.75rem', // 12px
      fontWeight: '500',
      letterSpacing: '0em',
    }),
    figure: Object.freeze({
      fontFamily: monoFamily,
      fontSize: '0.8125rem', // 13px
      fontWeight: '400',
    }),
    'figure-sm': Object.freeze({
      fontFamily: monoFamily,
      fontSize: '0.75rem', // 12px
      fontWeight: '400',
    }),
  });

/**
 * Roles that were historically monospace metadata. They are labels, not
 * figures, so they stay in the sans family. The set name is retained for
 * compatibility with the codegen and spec guards.
 */
export const MONO_ROLES: Readonly<Set<string>> = Object.freeze(
  new Set([
    'mono-meta',
    'mono-meta-sm',
    'mono-pill',
    'mono-status',
    'type-tag',
    'type-tag-svg',
    'column-header',
    'stat-label',
    'section-label',
  ]),
);

/** Figure roles: numbers set in IBM Plex Mono with tabular figures. */
export const FIGURE_ROLES: Readonly<Set<string>> = Object.freeze(
  new Set(['stat-value', 'figure', 'figure-sm']),
);

// ── Rounded corners ───────────────────────────────────────────────────────
// Chips 4, controls 6, cards and panels 8.

export const rounded: Readonly<Record<string, string>> = Object.freeze({
  xs: '2px',
  sm: '4px',
  DEFAULT: '4px',
  md: '6px',
  lg: '6px',
  xl: '8px',
  '2xl': '8px',
  full: '99px',
});

// ── Spacing scale ─────────────────────────────────────────────────────────
// A 4px grid. `base` (2px) is for nudges inside small controls only.

export const spacing: Readonly<Record<string, string>> = Object.freeze({
  base: '2px',
  '1': '4px',
  '2': '8px',
  '3': '8px',
  '4': '12px',
  '5': '12px',
  '6': '16px',
  '7': '20px',
  '8': '24px',
  '9': '28px',
  row: '40px',
  'row-overview': '32px',
  'table-header': '36px',
  toolbar: '40px',
  themebar: '36px',
  statusline: '28px',
  'flag-gutter': '20px',
  indent: '16px',
  caret: '12px',
  'gantt-hierarchy-col': '268px',
  'pane-pad': '20px',
  'section-gap': '32px',
  'card-gap': '16px',
  'tree-canvas-pad': '24px 16px 28px',
});

// ── Motion ────────────────────────────────────────────────────────────────
// Hover and press feedback only: colour, background, border, opacity and
// transform, 120–200ms on one ease-out curve. Every duration is 0ms under
// prefers-reduced-motion (generated CSS and theme/base.css).

export const motion: Readonly<Record<string, string>> = Object.freeze({
  'ease-out': 'cubic-bezier(0.16, 1, 0.3, 1)',
  'motion-fast': '120ms',
  'motion-base': '160ms',
  'motion-slow': '200ms',
});

// ── Sanctioned dash patterns ──────────────────────────────────────────────
// DESIGN.md → Shapes: "Dashed borders carry meaning and are never decorative."

export const SANCTIONED_DASH_PATTERNS: Readonly<Set<string>> = Object.freeze(
  new Set([
    '5 4', // orphan
    '4 4', // ghost
    '3 3', // open editable field
    'dashed', // inherited value (dashed border on a pill)
  ]),
);

// ── Font family exports (for CSS generation) ──────────────────────────────

export const fontFamilies: Readonly<Record<string, string>> = Object.freeze({
  sans: sansFamily,
  mono: monoFamily,
});
