/** A mounted Hairline figure: set moves its one number, destroy empties the svg and stops its loop. */
export interface HairlineHandle {
  set(value: number): void;
  destroy(): void;
}

export interface HairlineMount {
  readonly stage: HTMLElement;
  readonly svg: SVGElement;
  /** The corner read-out: only textContent is written. */
  readonly read: { textContent: string | null };
}

export interface HairlineFigure {
  readonly name: string;
  readonly means: string;
  readonly rules: readonly number[];
  /** The figure's number at intensity 0, 0.5 and 1; the middle one is the default. */
  readonly range: readonly [number, number, number];
  readonly tour: readonly (readonly [number, number] | null)[] | null;
  mount(host: HairlineMount, value: number): HairlineHandle;
}

export declare const stepsFigure: HairlineFigure;
