/**
 * OutlinePhoneToolbar — "where you are" path and filter chips for the phone
 * Outline.
 *
 * The path names the containers around the selected row, or, with nothing
 * selected, around the row at the top of the scrolled list, so a user deep in
 * a long plan always knows which theme and component they are reading. Each
 * step is a button that jumps to that container. Only the last two steps are
 * shown; a phone has no room for a vision statement in a breadcrumb.
 *
 * The chips narrow the tree to work in one state (or with a risk), keeping
 * each match's ancestors so the result still reads as a tree. A chip's count
 * is the number of items it would match.
 */

import React from 'react';
import {
  OUTLINE_FILTERS,
  type OutlineFilter,
  type PathStep,
} from '../../../application/outline/outline-filter';
import './outline-phone.css';

/** How many path steps fit on a phone line. */
export const VISIBLE_PATH_STEPS = 2;

export interface OutlinePhoneToolbarProps {
  readonly path: readonly PathStep[];
  readonly filter: OutlineFilter;
  readonly counts: Readonly<Record<OutlineFilter, number>>;
  readonly onSelectFilter: (filter: OutlineFilter) => void;
  readonly onJumpTo: (nodeId: string) => void;
}

export function OutlinePhoneToolbar({
  path,
  filter,
  counts,
  onSelectFilter,
  onJumpTo,
}: OutlinePhoneToolbarProps): React.ReactElement {
  const shown = path.slice(-VISIBLE_PATH_STEPS);
  const hidden = path.length - shown.length;

  return (
    <div className="pm-outline-phone-toolbar">
      <nav className="pm-outline-path" aria-label="Where you are">
        {shown.length === 0 ? (
          <span className="pm-outline-path__here">Top level</span>
        ) : (
          <ol className="pm-outline-path__list">
            {hidden > 0 && (
              <li className="pm-outline-path__more" aria-label={`${hidden} more above`}>
                …
              </li>
            )}
            {shown.map((step, index) => (
              <li key={step.id} className="pm-outline-path__step">
                {(index > 0 || hidden > 0) && (
                  <span className="pm-outline-path__sep" aria-hidden="true">/</span>
                )}
                <button
                  type="button"
                  className="pm-outline-path__link"
                  aria-current={index === shown.length - 1 ? 'location' : undefined}
                  onClick={() => onJumpTo(step.id)}
                >
                  {step.title.trim() || 'Untitled'}
                </button>
              </li>
            ))}
          </ol>
        )}
      </nav>
      <div className="pm-outline-filters" role="group" aria-label="Show items">
        {OUTLINE_FILTERS.map((option) => (
          <button
            key={option.id}
            type="button"
            className="pm-outline-filter"
            aria-pressed={filter === option.id}
            onClick={() => onSelectFilter(option.id)}
          >
            <span className="pm-outline-filter__pill">
              {option.label}
              <span className="pm-outline-filter__count">{counts[option.id]}</span>
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}
