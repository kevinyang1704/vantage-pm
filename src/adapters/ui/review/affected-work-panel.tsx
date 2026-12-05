/**
 * AffectedWorkPanel — Downstream Affected Work Review (Story 4.8).
 *
 * Displays all downstream affected consequences caused by upstream date changes.
 * Allows click-to-focus navigation and explicit per-reason acknowledgement.
 *
 * Mobile browser release: the panel opts into the shared phone-panel contract
 * (`../phone-panel.css`). Above 768px it stays the in-flow docked 360px aside —
 * not modal, focus untouched. Below 768px it is a full-width panel that covers
 * the app, so Escape dismisses it, Tab stays inside it and focus returns to the
 * control that opened it.
 */

import React, { useEffect, useRef } from 'react';
import type { AffectedReason } from '../../../contracts/analysis-protocol';
import { focusableWithin, useShellMode } from '../shell/responsive';
import './affected-work-panel.css';

export interface AffectedWorkPanelProps {
  isOpen: boolean;
  reasons: readonly AffectedReason[];
  onClose: () => void;
  onFocusNode: (nodeId: string) => void;
  onAcknowledgeReason: (reasonId: string) => void;
}

export const AffectedWorkPanel: React.FC<AffectedWorkPanelProps> = ({
  isOpen,
  reasons,
  onClose,
  onFocusNode,
  onAcknowledgeReason,
}) => {
  const panelRef = useRef<HTMLElement | null>(null);
  /** The control that opened the panel; focus returns there on close. */
  const triggerFocusRef = useRef<HTMLElement | null>(null);
  // Below 768px the panel covers the app, so it is a modal surface (focus
  // returned to its trigger, Tab contained). Above 768px it is a docked aside
  // and the rest of the app stays reachable, so the keyboard is left alone.
  const isPhonePanel = useShellMode() === 'phone';

  useEffect(() => {
    if (!isOpen || !isPhonePanel) return;
    const trigger = document.activeElement;
    triggerFocusRef.current =
      trigger instanceof HTMLElement && trigger !== document.body ? trigger : null;
    return () => {
      const element = triggerFocusRef.current;
      triggerFocusRef.current = null;
      if (element?.isConnected) element.focus({ preventScroll: true });
    };
  }, [isOpen, isPhonePanel]);

  // Phone only: Escape dismisses the full-width panel and Tab stays inside it.
  // Bubble phase plus `defaultPrevented` keeps a control's own key handling
  // authoritative.
  useEffect(() => {
    if (!isOpen || !isPhonePanel) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== 'Tab' || event.defaultPrevented) return;
      const panel = panelRef.current;
      const focusable = focusableWithin(panel);
      if (!panel || focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (!(active instanceof Node) || !panel.contains(active)) {
        event.preventDefault();
        first.focus();
        return;
      }
      if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
        return;
      }
      if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, isPhonePanel, onClose]);

  if (!isOpen) return null;

  const openReasons = reasons.filter((r) => !r.acknowledgedAt);

  return (
    <aside
      ref={panelRef}
      className="pm-affected-panel pm-phone-panel"
      role="complementary"
      aria-label="Affected Work Panel"
    >
      <div className="pm-affected-panel__header pm-phone-panel__header">
        <div className="pm-affected-panel__title-wrap">
          <h2 className="pm-affected-panel__title">
            Downstream consequences
          </h2>
          <span className="pm-affected-panel__badge">
            {openReasons.length} affected {openReasons.length === 1 ? 'item' : 'items'}
          </span>
        </div>
        <button
          type="button"
          className="pm-affected-panel__close-btn pm-phone-panel__close"
          onClick={onClose}
          aria-label="Close affected work panel"
        >
          ✕
        </button>
      </div>

      <div className="pm-affected-panel__body pm-phone-panel__body">
        {openReasons.length === 0 ? (
          <div className="pm-affected-panel__empty">
            <span className="pm-affected-panel__empty-icon">✓</span>
            <p className="pm-affected-panel__empty-text">no pending date consequences</p>
            <p className="pm-affected-panel__empty-sub">
              All downstream dependencies have been reviewed or acknowledged.
            </p>
          </div>
        ) : (
          <ul className="pm-affected-panel__list">
            {openReasons.map((reason) => (
              <li key={reason.id} className="pm-affected-panel__item">
                <div className="pm-affected-panel__item-header">
                  <button
                    type="button"
                    className="pm-affected-panel__node-link"
                    onClick={() => onFocusNode(reason.affectedNodeId)}
                  >
                    Affected Node
                  </button>
                  <span className={`pm-affected-panel__shift-pill ${reason.deltaDays > 0 ? 'pm-affected-panel__shift-pill--delay' : 'pm-affected-panel__shift-pill--advance'}`}>
                    {reason.deltaDays > 0 ? `+${reason.deltaDays}d` : `${reason.deltaDays}d`}
                  </span>
                </div>

                <p className="pm-affected-panel__detail">
                  Caused by date change on prerequisite <strong>&ldquo;{reason.causalNodeTitle}&rdquo;</strong>.
                </p>
                <p className="pm-affected-panel__summary">{reason.causalDateSummary}</p>

                <div className="pm-affected-panel__actions">
                  <button
                    type="button"
                    className="pm-affected-panel__btn pm-affected-panel__btn--secondary"
                    onClick={() => onFocusNode(reason.affectedNodeId)}
                  >
                    Go to Node
                  </button>
                  <button
                    type="button"
                    className="pm-affected-panel__btn pm-affected-panel__btn--primary"
                    onClick={() => onAcknowledgeReason(reason.id)}
                  >
                    Acknowledge
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </aside>
  );
};
