/**
 * OutlinePhoneSheet — the phone Outline's item detail sheet.
 *
 * A compact phone row carries only a title, a status cue and one figure; this
 * bottom sheet holds everything else for the selected item: its title, type,
 * status, points, dates and release, its open finding, the structural moves a
 * phone has no keys for (move, indent, outdent), and creation (add a child,
 * add below). It is the phone counterpart of the desktop row's inline chips
 * and of the former phone row-actions menu, in one place.
 *
 * Type and status are native selects, so the phone's own picker opens. Type is
 * always optional ("No type" is the first choice): creating an item never
 * waits on a type choice. Points, release, dates and the brief open the same
 * editors the desktop row opens.
 *
 * Modal while open: focus moves into the sheet, Tab stays inside it, Escape
 * or a tap on the scrim closes it, and the owner returns focus to the row.
 * Authoring controls carry `data-authoring` so a view-only shared project
 * hides them (outline-phone.css), the same contract the row menu used.
 */

import React, { useEffect, useRef } from 'react';
import type { OutlineNodeReadModel } from '../../../application/outline/outline-read-model';
import type { DeliveryStatus, NodeType } from '../../../domain/tree/node.entity';
import type { StructuralGesture } from '../../../domain/tree/move-node.policy';
import type { CoherenceFinding } from '../../../contracts/analysis-protocol';
import { NODE_TYPE_OPTIONS, formatNodeTypeLabel } from '../../../domain/tree/node-type.policy';
import {
  DELIVERY_STATUS_OPTIONS,
  deliveryStatusLabel,
  deliveryStatusModifier,
  findingSeverityLabel,
} from '../vocabulary';
import { focusableWithin } from '../shell/responsive';
import './outline-phone.css';

export interface OutlinePhoneSheetProps {
  readonly node: OutlineNodeReadModel;
  /** Title of the item's parent, or null for a top-level item. */
  readonly parentTitle: string | null;
  readonly finding: CoherenceFinding | null;
  /** A refused structural move, said in words ("Already at the top level"). */
  readonly constraintMessage: string | null;
  /** Move focus to the title on open (a freshly created, untitled item). */
  readonly focusTitleOnOpen: boolean;
  /** Read-only surfaces pass false: no moves and no creation. */
  readonly canAuthor: boolean;
  readonly onClose: () => void;
  readonly onTitleChange: (nodeId: string, title: string) => void;
  readonly onTitleCommit: (nodeId: string, title: string) => void;
  readonly onSetNodeType: (nodeId: string, nodeType: NodeType | null) => void;
  readonly onSetDeliveryStatus: (nodeId: string, status: DeliveryStatus) => void;
  readonly onOpenPlanning: (nodeId: string) => void;
  readonly onOpenSchedule: (nodeId: string) => void;
  readonly onOpenBrief: (nodeId: string) => void;
  readonly onStructuralAction: (nodeId: string, gesture: StructuralGesture) => void;
  readonly onAddChild: (nodeId: string) => void;
  readonly onAddBelow: (nodeId: string) => void;
  readonly onDismissFinding?: (finding: CoherenceFinding) => void;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * "2026-10-19" → "Oct 19" (joined by a no-break space, so a narrow cell
 * wraps a span between dates, never inside one). Anything else is shown as
 * authored.
 */
export function formatSheetDate(isoDate: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) return isoDate;
  const month = MONTHS[Number(match[2]) - 1];
  return month ? `${month} ${Number(match[3])}` : isoDate;
}

/** The item's span in words, preferring authored dates over derived ones. */
export function sheetDateSpan(node: Pick<
  OutlineNodeReadModel,
  'startDate' | 'endDate' | 'durationDays' | 'derivedStartDate' | 'derivedEndDate'
>): string | null {
  const start = node.startDate ?? (node.endDate ? null : node.derivedStartDate);
  const end = node.endDate ?? (node.startDate ? null : node.derivedEndDate);
  if (start && end) return `${formatSheetDate(start)} → ${formatSheetDate(end)}`;
  if (start) return `From ${formatSheetDate(start)}`;
  if (end) return `Until ${formatSheetDate(end)}`;
  if (node.durationDays) return `${node.durationDays} days`;
  return null;
}

function SelectChevron(): React.ReactElement {
  return (
    <svg className="pm-outline-sheet__chevron" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" focusable="false">
      <path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function OutlinePhoneSheet({
  node,
  parentTitle,
  finding,
  constraintMessage,
  focusTitleOnOpen,
  canAuthor,
  onClose,
  onTitleChange,
  onTitleCommit,
  onSetNodeType,
  onSetDeliveryStatus,
  onOpenPlanning,
  onOpenSchedule,
  onOpenBrief,
  onStructuralAction,
  onAddChild,
  onAddBelow,
  onDismissFinding,
}: OutlinePhoneSheetProps): React.ReactElement {
  const dialogRef = useRef<HTMLElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);

  // Initial focus, once per item: the title for a new item (the user is about
  // to name it), otherwise the sheet itself so the keyboard does not pop up.
  useEffect(() => {
    if (focusTitleOnOpen && titleRef.current) {
      titleRef.current.focus({ preventScroll: true });
      titleRef.current.select();
    } else {
      dialogRef.current?.focus({ preventScroll: true });
    }
    // Re-run only when a different item is shown.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [node.id]);

  const handleKeyDown = (e: React.KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key !== 'Tab') return;
    const focusable = focusableWithin(dialogRef.current);
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!first || !last) return;
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === dialogRef.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const typeLabel = node.nodeType ? formatNodeTypeLabel(node.nodeType) : 'Item';
  const kind = parentTitle === null ? `${typeLabel} at the top level` : `${typeLabel} in ${parentTitle.trim() || 'Untitled'}`;
  const titleForLabel = node.title.trim() || 'untitled item';
  const dates = sheetDateSpan(node);
  const hasBrief = node.bodyText !== null && node.bodyText.trim().length > 0;
  const openQuestions = node.openQuestions.filter((q) => q.status === 'OPEN').length;
  const briefValue = openQuestions > 0
    ? `${openQuestions} open question${openQuestions === 1 ? '' : 's'}`
    : hasBrief ? 'Written' : 'None yet';

  return (
    <div className="pm-outline-sheet-layer">
      <div className="pm-outline-sheet__scrim" aria-hidden="true" onClick={onClose} />
      <section
        ref={dialogRef}
        className="pm-outline-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={`Details for ${titleForLabel}`}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
      >
        <span className="pm-outline-sheet__handle" aria-hidden="true" />
        <div className="pm-outline-sheet__head">
          <div className="pm-outline-sheet__heading">
            <p className="pm-outline-sheet__kind">{kind}</p>
            <input
              ref={titleRef}
              className="pm-outline-sheet__title"
              value={node.title}
              placeholder="Name this item"
              aria-label="Title"
              onChange={(e) => onTitleChange(node.id, e.target.value)}
              onBlur={(e) => onTitleCommit(node.id, e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  e.currentTarget.blur();
                }
              }}
            />
          </div>
          <button
            type="button"
            className="pm-outline-sheet__close"
            aria-label="Close details"
            onClick={onClose}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
              <path d="m4 4 8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
          </button>
        </div>

        {finding && (
          <div className="pm-outline-sheet__finding">
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" focusable="false" className="pm-outline-sheet__finding-flag">
              <path d="M2.5 11V1.5h6.5l-1.5 2.5 1.5 2.5H2.5" fill="currentColor" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
            </svg>
            <p className="pm-outline-sheet__finding-text">
              <strong>{findingSeverityLabel(finding.kind)}: {finding.title}.</strong> {finding.narrative}
            </p>
            {onDismissFinding && (
              <button
                type="button"
                className="pm-outline-sheet__finding-dismiss"
                onClick={() => onDismissFinding(finding)}
              >
                Dismiss
              </button>
            )}
          </div>
        )}

        <div className="pm-outline-sheet__fields">
          <div className="pm-outline-sheet__field">
            <span className="pm-outline-sheet__field-label" aria-hidden="true">Type</span>
            <span className="pm-outline-sheet__field-value" aria-hidden="true">
              {node.nodeType ? formatNodeTypeLabel(node.nodeType) : 'No type'}
              <SelectChevron />
            </span>
            <select
              className="pm-outline-sheet__select"
              aria-label="Type"
              value={node.nodeType ?? ''}
              onChange={(e) => onSetNodeType(node.id, e.target.value === '' ? null : (e.target.value as NodeType))}
            >
              <option value="">No type</option>
              {NODE_TYPE_OPTIONS.map((t) => (
                <option key={t} value={t}>{formatNodeTypeLabel(t)}</option>
              ))}
            </select>
          </div>
          <div className="pm-outline-sheet__field">
            <span className="pm-outline-sheet__field-label" aria-hidden="true">Status</span>
            <span className="pm-outline-sheet__field-value" aria-hidden="true">
              <span
                className={`pm-outline-crow__dot pm-outline-crow__dot--${deliveryStatusModifier(node.deliveryStatus)}`}
              />
              {deliveryStatusLabel(node.deliveryStatus)}
              <SelectChevron />
            </span>
            <select
              className="pm-outline-sheet__select"
              aria-label="Status"
              value={node.deliveryStatus}
              onChange={(e) => onSetDeliveryStatus(node.id, e.target.value as DeliveryStatus)}
            >
              {DELIVERY_STATUS_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
          </div>
          <button type="button" className="pm-outline-sheet__field" onClick={() => onOpenPlanning(node.id)}>
            <span className="pm-outline-sheet__field-label">Points</span>
            <span className={`pm-outline-sheet__field-text ${node.effortPoints === null ? '' : 'pm-outline-sheet__field-text--figure'}`}>
              {node.effortPoints === null ? 'Not set' : node.effortPoints}
            </span>
          </button>
          <button type="button" className="pm-outline-sheet__field" onClick={() => onOpenSchedule(node.id)}>
            <span className="pm-outline-sheet__field-label">Dates</span>
            <span className={`pm-outline-sheet__field-text pm-outline-sheet__field-text--wrap ${dates ? 'pm-outline-sheet__field-text--figure' : ''}`}>
              {dates ?? 'Not set'}
            </span>
          </button>
          <button type="button" className="pm-outline-sheet__field" onClick={() => onOpenPlanning(node.id)}>
            <span className="pm-outline-sheet__field-label">Release</span>
            <span className="pm-outline-sheet__field-text">{node.effectivePhaseName ?? 'Not set'}</span>
          </button>
          <button type="button" className="pm-outline-sheet__field" onClick={() => onOpenBrief(node.id)}>
            <span className="pm-outline-sheet__field-label">Brief</span>
            <span className="pm-outline-sheet__field-text">{briefValue}</span>
          </button>
        </div>

        {constraintMessage && (
          <p className="pm-outline-sheet__constraint" role="status">{constraintMessage}</p>
        )}

        {canAuthor && (
          <>
            <div className="pm-outline-sheet__moves" role="group" aria-label={`Move ${titleForLabel}`}>
              {(
                [
                  ['MoveUp', 'Move up'],
                  ['MoveDown', 'Move down'],
                  ['Outdent', 'Outdent'],
                  ['Indent', 'Indent'],
                ] as const
              ).map(([gesture, label]) => (
                <button
                  key={gesture}
                  type="button"
                  className="pm-outline-sheet__action"
                  data-authoring="true"
                  onClick={() => onStructuralAction(node.id, gesture)}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="pm-outline-sheet__create">
              <button
                type="button"
                className="pm-outline-sheet__action"
                data-authoring="true"
                onClick={() => onAddChild(node.id)}
              >
                Add child
              </button>
              <button
                type="button"
                className="pm-outline-sheet__action pm-outline-sheet__action--primary"
                data-authoring="true"
                onClick={() => onAddBelow(node.id)}
              >
                Add below
              </button>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
