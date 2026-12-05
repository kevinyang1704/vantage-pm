/**
 * Theme timeline (Story 24.2, DO-FR4/DO-FR5, DO-UX3).
 *
 * Renders every theme lane against one shared project domain so schedules
 * compare directly. Pure geometry lives in
 * `application/workspace/workspace-overview-timeline.ts`; this component only
 * lays it out. Bars express planned dates — never progress, effort or
 * forecast confidence. No dragging, resizing or date mutation.
 */

import type {
  TimelineDomain,
  TimelineScheduleState,
  TimelineTick,
} from '../../../application/workspace/workspace-overview-timeline';
import {
  computeTimelineBar,
  computeTimelineTicks,
  todayPositionPercent,
} from '../../../application/workspace/workspace-overview-timeline';
import './theme-timeline.css';

/**
 * Tick ceiling for the phone layout (mobile browser release).
 *
 * The shared axis sits in a full-width row on a phone, but that row is still
 * only ~250px wide at 320 — a month-and-year label is ~50px, so at most three
 * of them fit with a clear gap. Desktop keeps the projection's own adaptive
 * set (up to 8 ticks) because the third grid column is wide enough there.
 */
export const PHONE_TIMELINE_AXIS_MAX_TICKS = 3;

export interface ThemeTimelineAxisProps {
  readonly domain: TimelineDomain;
  readonly todayIso: string | null;
  readonly label: string;
  /**
   * Upper bound on rendered ticks. Omitted on desktop, where the projection's
   * adaptive set is already legible.
   *
   * Positions and labels always come from `computeTimelineTicks`, so the axis
   * still states the same shared range; this only picks how many of those
   * ticks are drawn (plan step 2: "if a label set cannot fit, render fewer
   * ticks — never overlapping text"). The phone stylesheet is what makes the
   * phone set legible, by anchoring the two edge labels inside the track.
   */
  readonly maxTicks?: number;
}

/**
 * Evenly spaced subset of the projected ticks, always keeping the first and
 * the last so the axis reads as the domain's range rather than an arbitrary
 * slice. An omitted/invalid cap returns the projection's set untouched, which
 * is the desktop path.
 */
export function thinTicks(
  ticks: readonly TimelineTick[],
  maxTicks?: number,
): readonly TimelineTick[] {
  if (maxTicks === undefined || !Number.isFinite(maxTicks)) return ticks;
  const limit = Math.floor(maxTicks);
  if (limit < 1 || ticks.length <= limit) return ticks;
  if (limit === 1) return ticks.slice(0, 1);

  const picked: TimelineTick[] = [];
  for (let step = 0; step < limit; step += 1) {
    picked.push(ticks[Math.round((step * (ticks.length - 1)) / (limit - 1))]);
  }
  return Object.freeze(picked);
}

/**
 * Near either end of the track a centred tick label would spill over the row,
 * so the phone stylesheet anchors it to that edge instead. The classes are
 * inert above the breakpoint, so desktop geometry is unchanged.
 */
export function tickEdgeModifier(percent: number): string {
  if (percent < 8) return ' pm-theme-timeline-axis__tick--start';
  if (percent > 92) return ' pm-theme-timeline-axis__tick--end';
  return '';
}

function formatExactDate(iso: string): string {
  // ISO YYYY-MM-DD -> "Mon D" (local date, no timezone conversion).
  const [, month, day] = iso.split('-');
  const monthAbbr = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const index = Number(month) - 1;
  return `${monthAbbr[index] ?? month} ${Number(day)}`;
}

/**
 * Near either end of the axis a centred label would spill past the timeline,
 * so it anchors to that edge instead.
 */
export function todayLabelEdgeModifier(percent: number): string {
  if (percent < 8) return ' pm-theme-timeline-axis__today-label--start';
  if (percent > 92) return ' pm-theme-timeline-axis__today-label--end';
  return '';
}

export function ThemeTimelineAxis({
  domain,
  todayIso,
  label,
  maxTicks,
}: ThemeTimelineAxisProps): React.ReactElement {
  const ticks = thinTicks(computeTimelineTicks(domain), maxTicks);
  const todayPercent = todayIso ? todayPositionPercent(domain, todayIso) : null;

  return (
    <div className="pm-theme-timeline-axis" role="img" aria-label={label}>
      <div className="pm-theme-timeline-axis__track">
        {ticks.map((tick) => (
          <span
            key={`${tick.label}-${tick.leftPercent}`}
            className={`pm-theme-timeline-axis__tick pm-theme-timeline-axis__tick--${tick.kind}${tickEdgeModifier(tick.leftPercent)}`}
            style={{ left: `${tick.leftPercent}%` }}
          >
            {tick.label}
          </span>
        ))}
        {todayPercent !== null && (
          <span
            className={`pm-theme-timeline-axis__today-label${todayLabelEdgeModifier(todayPercent)}`}
            style={{ left: `${todayPercent}%` }}
          >
            Today · {formatExactDate(todayIso as string)}
          </span>
        )}
      </div>
    </div>
  );
}

export interface ThemeTimelineLaneProps {
  readonly domain: TimelineDomain;
  readonly state: TimelineScheduleState;
  readonly todayIso: string | null;
  readonly themeName: string;
}

export function ThemeTimelineLane({ domain, state, todayIso, themeName }: ThemeTimelineLaneProps): React.ReactElement {
  if (state.kind !== 'scheduled') {
    const message =
      state.kind === 'not_scheduled'
        ? 'Not scheduled'
        : state.kind === 'incomplete'
          ? 'Dates incomplete'
          : 'Invalid schedule';
    return (
      <div className="pm-theme-timeline-lane pm-theme-timeline-lane--empty">
        <span className="pm-theme-timeline-lane__state">{message}</span>
      </div>
    );
  }

  const bar = computeTimelineBar(state, domain);
  const todayPercent = todayIso ? todayPositionPercent(domain, todayIso) : null;
  const startLabel = formatExactDate(state.startDate);
  const endLabel = formatExactDate(state.endDate);
  const ariaLabel = `${themeName}: planned ${state.startDate} to ${state.endDate}`;

  return (
    <div className="pm-theme-timeline-lane">
      <div className="pm-theme-timeline-lane__chart" role="img" aria-label={ariaLabel}>
        {bar && (
          <span
            className="pm-theme-timeline-lane__bar"
            style={{ left: `${bar.leftPercent}%`, width: `${bar.widthPercent}%` }}
          />
        )}
        {todayPercent !== null && (
          <span
            className="pm-theme-timeline-lane__today"
            style={{ left: `${todayPercent}%` }}
            aria-hidden="true"
          />
        )}
      </div>
      <span className="pm-theme-timeline-lane__dates">
        {startLabel} – {endLabel}
      </span>
    </div>
  );
}
