/**
 * Types for the vendored Hairline kernel: only the calls the app makes itself.
 * Figures (plain JS beside this file) use the rest of HL directly.
 */
export interface HairlineKernel {
  /** Adds Hairline's stroke classes once per document or shadow root. */
  inject(root: Document | ShadowRoot): void;
  /** One SVG element, namespaced, appended to parent. */
  mk(tag: string, attrs: Readonly<Record<string, string | number>>, parent: Element): SVGElement;
}

export declare const HL: HairlineKernel;
