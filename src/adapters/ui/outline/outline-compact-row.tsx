/**
 * OutlineCompactRow — the phone Outline's one-line tree row.
 *
 * Below the phone breakpoint every row is one 44px line: a disclosure (for a
 * parent) or a status dot (for a work item), the title, a risk flag and one
 * figure. Everything else about the item — its fields, structural moves and
 * creation — lives in the detail sheet the row opens (outline-phone-sheet),
 * so a long plan scans like a list instead of a wall of chips.
 *
 * The row stays a real `treeitem` with level, position and expansion state,
 * and it keeps the outline's roving focus: arrow keys, Tab/Shift+Tab and the
 * other structural keys still reach the outline's key handler unchanged.
 * Only Enter and Space are taken here, to open the sheet, because creating a
 * sibling from a row the user cannot see the title of is not a phone action.
 */

import React, { forwardRef } from 'react';
import type { VisibleOutlineRow } from '../../../application/outline/outline-visible.projection';
import { deliveryStatusLabel, deliveryStatusModifier } from '../vocabulary';
import './outline-phone.css';

export interface OutlineCompactRowProps {
  readonly row: VisibleOutlineRow;
  /** The row holds the outline's roving focus (tint + tab stop). */
  readonly isSelected: boolean;
  /** Own points, or the points rolled up from beneath; null shows nothing. */
  readonly figure: number | null;
  /** Visible severity of the finding on this node ("Risk" / "Blocker"), if any. */
  readonly findingLabel: string | null;
  readonly onSelect: (nodeId: string) => void;
  readonly onOpen: (nodeId: string) => void;
  readonly onToggleExpand: (nodeId: string) => void;
  readonly onRowKeyDown: (e: React.KeyboardEvent, nodeId: string) => void;
}

/** "13 pt" — the one figure a compact row has room for. */
export function formatCompactFigure(points: number | null): string | null {
  return points === null ? null : `${points} pt`;
}

export const OutlineCompactRow = forwardRef<HTMLDivElement, OutlineCompactRowProps>(
  function OutlineCompactRow(
    { row, isSelected, figure, findingLabel, onSelect, onOpen, onToggleExpand, onRowKeyDown },
    ref,
  ) {
    const title = row.title.trim() === '' ? 'Untitled' : row.title;
    const figureText = formatCompactFigure(figure);
    const status = deliveryStatusLabel(row.deliveryStatus);

    // The treeitem's accessible name carries what the dot and flag show, so a
    // screen reader hears the same row a sighted user scans.
    const label = [
      title,
      row.hasChildren ? null : status,
      findingLabel,
      figure === null ? null : `${figure} points`,
    ]
      .filter((part): part is string => part !== null)
      .join(', ');

    const handleKeyDown = (e: React.KeyboardEvent): void => {
      if (e.target !== e.currentTarget) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        e.stopPropagation();
        onOpen(row.nodeId);
        return;
      }
      onRowKeyDown(e, row.nodeId);
    };

    const classes = [
      'pm-outline-crow',
      isSelected ? 'pm-outline-crow--selected' : '',
      row.deliveryStatus === 'delivered' ? 'pm-outline-crow--delivered' : '',
      row.hasChildren ? 'pm-outline-crow--parent' : '',
      row.depth === 0 ? 'pm-outline-crow--root' : '',
    ]
      .filter(Boolean)
      .join(' ');

    return (
      <div
        ref={ref}
        className={classes}
        style={{ '--outline-depth': row.depth } as React.CSSProperties}
        role="treeitem"
        aria-label={label}
        aria-level={row.depth + 1}
        aria-posinset={row.posInSet}
        aria-setsize={row.setSize}
        aria-expanded={row.hasChildren ? row.isExpanded : undefined}
        aria-selected={isSelected}
        aria-haspopup="dialog"
        tabIndex={isSelected ? 0 : -1}
        data-node-id={row.nodeId}
        data-node-type={row.nodeType ?? undefined}
        onFocus={(e) => {
          if (e.target === e.currentTarget) onSelect(row.nodeId);
        }}
        onClick={() => {
          onSelect(row.nodeId);
          onOpen(row.nodeId);
        }}
        onKeyDown={handleKeyDown}
      >
        {row.hasChildren ? (
          <button
            type="button"
            className="pm-outline-crow__toggle"
            aria-label={`${row.isExpanded ? 'Collapse' : 'Expand'} ${title}`}
            aria-expanded={row.isExpanded}
            tabIndex={-1}
            onKeyDown={(e) => {
              // Keep Enter / Space on the control: the row would open the sheet.
              if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
            }}
            onClick={(e) => {
              e.stopPropagation();
              onToggleExpand(row.nodeId);
            }}
          >
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" focusable="false">
              <path
                d="M3 4.5 6 7.5 9 4.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        ) : (
          <span className="pm-outline-crow__slot" aria-hidden="true">
            <span
              className={`pm-outline-crow__dot pm-outline-crow__dot--${deliveryStatusModifier(row.deliveryStatus)}`}
            />
          </span>
        )}
        <span className="pm-outline-crow__title" aria-hidden="true">
          {title}
        </span>
        {findingLabel !== null && (
          <svg
            className="pm-outline-crow__flag"
            width="12"
            height="12"
            viewBox="0 0 12 12"
            aria-hidden="true"
            focusable="false"
          >
            <path
              d="M2.5 11V1.5h6.5l-1.5 2.5 1.5 2.5H2.5"
              fill="currentColor"
              stroke="currentColor"
              strokeWidth="1.2"
              strokeLinejoin="round"
            />
          </svg>
        )}
        {figureText !== null && (
          <span className="pm-outline-crow__figure" aria-hidden="true">
            {figureText}
          </span>
        )}
      </div>
    );
  },
);
