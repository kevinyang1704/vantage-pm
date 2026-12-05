/**
 * The empty-workspace figure: Hairline's "steps", an empty roadmap of four
 * phases climbing away, each with a bay that holds nothing yet. The step under
 * the pointer rises and the corner read-out names it ("step 2 · 0"). Its theme
 * mapping lives in workspace-overview.css.
 */
import { HairlineEmptyFigure } from './hairline-empty-figure';
import { stepsFigure } from './hairline/steps-figure.js';

export function EmptyStepsFigure(): React.ReactElement {
  return <HairlineEmptyFigure figure={stepsFigure} block="pm-empty-steps" testId="empty-steps-figure" />;
}
