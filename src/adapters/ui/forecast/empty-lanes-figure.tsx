/**
 * The Forecast board's empty-plan figure: Hairline's "lanes", four empty sprint
 * trays on a rail, the next sprint pulled forward and bright. The tray under
 * the pointer lifts and the corner read-out names it ("sprint 2 · 0 pts"). Its
 * theme mapping lives in delivery-board.css.
 */
import { HairlineEmptyFigure } from '../workspace/hairline-empty-figure';
import { lanesFigure } from '../workspace/hairline/lanes-figure.js';

export function EmptyLanesFigure(): React.ReactElement {
  return <HairlineEmptyFigure figure={lanesFigure} block="pm-empty-lanes" testId="empty-lanes-figure" />;
}
