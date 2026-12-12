/**
 * Affected sprints strip (Delivery Board).
 *
 * Shown after a change moves the sprint schedule: names the sprints the change
 * touched, what came into and left each one, and where launch landed. Each
 * sprint can be jumped to on the board. The strip stays until it is dismissed
 * or the next change replaces it. It is a view of `diffSprintSchedules`; it
 * saves nothing.
 */

import { readableForecastDate } from '../../../application/forecast/forecast-timeline';
import {
  describeScheduleShift,
  describeSpan,
  type AffectedSprint,
  type SprintScheduleShift,
  type SprintWindow,
} from '../../../application/forecast/sprint-schedule-shift';

export interface ScheduleShiftStripProps {
  readonly shift: SprintScheduleShift;
  readonly titleOf: (id: string) => string;
  /** Jump the board to a sprint; absent or returning false when it is not on the board. */
  readonly onJumpToSprint?: (sprint: number) => void;
  readonly canJumpTo?: (sprint: number) => boolean;
  readonly onDismiss: () => void;
}

function windowLabel(window: SprintWindow): string {
  return `${readableForecastDate(window.startDate)} - ${readableForecastDate(window.endDate)}`;
}

function pointsLabel(points: number): string {
  return `${points} pt${points === 1 ? '' : 's'}`;
}

/** The plain-language changes in one sprint, one per line. */
export function describeAffectedSprint(sprint: AffectedSprint, titleOf: (id: string) => string): readonly string[] {
  const lines: string[] = [];
  if (sprint.entered.length > 0) lines.push(`In: ${sprint.entered.map(titleOf).join(', ')}`);
  if (sprint.left.length > 0) lines.push(`Out: ${sprint.left.map(titleOf).join(', ')}`);
  if (sprint.pointsBefore !== sprint.pointsAfter) {
    lines.push(`Load: ${pointsLabel(sprint.pointsBefore)} → ${pointsLabel(sprint.pointsAfter)}`);
  }
  if (sprint.capacityBefore !== null && sprint.capacityAfter !== null && sprint.capacityBefore !== sprint.capacityAfter) {
    lines.push(`Capacity: ${pointsLabel(sprint.capacityBefore)} → ${pointsLabel(sprint.capacityAfter)}`);
  }
  if (sprint.datesMoved && sprint.windowBefore && sprint.windowAfter) {
    lines.push(`Dates: ${windowLabel(sprint.windowBefore)} → ${windowLabel(sprint.windowAfter)}`);
  }
  if (lines.length === 0) lines.push('Work in it changed');
  return lines;
}

export function ScheduleShiftStrip(props: ScheduleShiftStripProps): React.ReactElement {
  const { shift, titleOf, onJumpToSprint, canJumpTo, onDismiss } = props;
  const launchDate = shift.launchMoved && shift.launchAfter.date ? readableForecastDate(shift.launchAfter.date) : null;
  return (
    <section className="pm-delivery__shift" aria-label="Affected sprints">
      <div className="pm-delivery__shift-head">
        <span className="pm-delivery__shift-title">Schedule moved</span>
        <span className="pm-delivery__shift-summary">
          {`${describeScheduleShift(shift)}${launchDate ? ` (ends ${launchDate})` : ''}`}
        </span>
        <button type="button" className="pm-delivery__inline-button" onClick={onDismiss}>
          Dismiss
        </button>
      </div>
      {shift.sprints.length > 0 && (
        <ul className="pm-delivery__shift-list">
          {shift.sprints.map((sprint) => {
            const jumpable = Boolean(onJumpToSprint) && (canJumpTo?.(sprint.sprint) ?? true);
            const window = sprint.windowAfter ?? sprint.windowBefore;
            return (
              <li key={sprint.sprint} className="pm-delivery__shift-sprint">
                {jumpable ? (
                  <button
                    type="button"
                    className="pm-delivery__shift-jump"
                    onClick={() => onJumpToSprint?.(sprint.sprint)}
                    aria-label={`Show Sprint ${sprint.sprint} on the board`}
                  >
                    Sprint {sprint.sprint}
                  </button>
                ) : (
                  <span className="pm-delivery__shift-jump is-static">Sprint {sprint.sprint}</span>
                )}
                {window && <em className="pm-delivery__shift-dates">{windowLabel(window)}</em>}
                <ul className="pm-delivery__shift-lines">
                  {describeAffectedSprint(sprint, titleOf).map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </li>
            );
          })}
        </ul>
      )}
      {shift.moved.length > 0 && (
        <details className="pm-delivery__shift-moved">
          <summary>{`${shift.moved.length} item${shift.moved.length === 1 ? '' : 's'} moved`}</summary>
          <ul>
            {shift.moved.map((item) => (
              <li key={item.id}>
                <b>{item.title}</b>
                {`: ${describeSpan(item.before)} → ${describeSpan(item.after)}${item.heldReason ? `. ${item.heldReason}` : ''}`}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
