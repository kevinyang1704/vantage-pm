/**
 * contrast.ts — pure WCAG 2.2 relative luminance and contrast ratio oracle.
 *
 * Used by contrast.spec.ts to assert every DESIGN.md → Colors → Contrast table row
 * against the token module's own values.
 *
 * Pure function, no DOM dependency — runs in the fast unit tier.
 */

const OKLCH_RE = /^oklch\(\s*([\d.]+)%\s+([\d.]+)\s+([\d.]+)\s*\)$/;

/**
 * Convert `oklch(L% C H)` to gamma-encoded sRGB channels (0–1), clipped to
 * the sRGB gamut. Björn Ottosson's OKLab matrices, as CSS Color 4 specifies.
 */
function oklchToRgb(value: string): [number, number, number] {
  const m = OKLCH_RE.exec(value.trim());
  if (!m) throw new Error(`Unsupported colour: ${value}`);
  const lightness = Number(m[1]) / 100;
  const chroma = Number(m[2]);
  const hue = (Number(m[3]) * Math.PI) / 180;
  const a = chroma * Math.cos(hue);
  const b = chroma * Math.sin(hue);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const mm = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const linear = [
    4.0767416621 * l - 3.3077115913 * mm + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * mm - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * mm + 1.707614701 * s,
  ];
  const encode = (c: number): number => {
    const v = Math.min(1, Math.max(0, c));
    return v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
  };
  return [encode(linear[0]), encode(linear[1]), encode(linear[2])];
}

/**
 * Convert a hex or `oklch()` colour string to sRGB channel values (0–1).
 */
function hexToRgb(color: string): [number, number, number] {
  if (color.trim().startsWith('oklch(')) return oklchToRgb(color);
  const h = color.replace('#', '');
  const r = parseInt(h.slice(0, 2), 16) / 255;
  const g = parseInt(h.slice(2, 4), 16) / 255;
  const b = parseInt(h.slice(4, 6), 16) / 255;
  return [r, g, b];
}

/**
 * Linearize a single sRGB channel value.
 */
function linearize(channel: number): number {
  if (channel <= 0.04045) {
    return channel / 12.92;
  }
  return Math.pow((channel + 0.055) / 1.055, 2.4);
}

/**
 * WCAG 2.2 relative luminance of a hex colour.
 */
export function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex);
  return 0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b);
}

/**
 * WCAG 2.2 contrast ratio between two hex colours.
 * Returns a value ≥ 1.0. Order of arguments does not matter.
 */
export function contrastRatio(hex1: string, hex2: string): number {
  const l1 = relativeLuminance(hex1);
  const l2 = relativeLuminance(hex2);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Composite a foreground colour at a given opacity over a background colour.
 * Returns the resulting hex colour.
 */
export function compositeOver(
  foregroundHex: string,
  backgroundHex: string,
  opacity: number,
): string {
  const [fr, fg, fb] = hexToRgb(foregroundHex);
  const [br, bg, bb] = hexToRgb(backgroundHex);

  const r = Math.round((fr * opacity + br * (1 - opacity)) * 255);
  const g = Math.round((fg * opacity + bg * (1 - opacity)) * 255);
  const b = Math.round((fb * opacity + bb * (1 - opacity)) * 255);

  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
}
