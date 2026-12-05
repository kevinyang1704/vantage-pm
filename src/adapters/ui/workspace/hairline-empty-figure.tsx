/**
 * Mounts one vendored Hairline figure as a decorative empty-state picture.
 *
 * Self-contained: the vendored kernel brings its loop, which sleeps offscreen
 * (IntersectionObserver) and lands every tween at once under reduced motion.
 * Colour comes only from Hairline's stroke classes, whose five variables the
 * caller's stylesheet maps to theme tokens on `<block>__stage`, so it follows
 * the theme.
 *
 * Decorative: the heading beside it says what is empty, so the figure and its
 * read-out are hidden from assistive technology and take no focus.
 */
import { useEffect, useRef } from 'react';
import { HL } from './hairline/hairline-kernel.js';
import type { HairlineFigure } from './hairline/steps-figure.js';

export interface HairlineEmptyFigureProps {
  readonly figure: HairlineFigure;
  /** The BEM block: the root gets it, the stage `<block>__stage`, the read-out `<block>__read`. */
  readonly block: string;
  readonly testId: string;
}

export function HairlineEmptyFigure({ figure, block, testId }: HairlineEmptyFigureProps): React.ReactElement {
  const stageRef = useRef<HTMLDivElement>(null);
  const readRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const stage = stageRef.current;
    const read = readRef.current;
    if (!stage || !read) return undefined;
    HL.inject(document);
    const svg = HL.mk('svg', { viewBox: '0 0 400 320', focusable: 'false' }, stage);
    read.textContent = 'rest';
    const handle = figure.mount({ stage, svg, read }, figure.range[1]);
    return () => {
      handle.destroy();
      svg.remove();
    };
  }, [figure]);

  return (
    <div className={block} aria-hidden="true" data-testid={testId}>
      <div ref={stageRef} className={`${block}__stage`} data-hairline={figure.name} />
      <span ref={readRef} className={`${block}__read`} />
    </div>
  );
}
