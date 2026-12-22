/**
 * CoherenceReviewPanel — Exhaustive Coherence Review Surface (Story 4.7).
 *
 * Presents an exhaustive list of all open findings grouped A (Orphan),
 * B (Sequencing/Cycles), C (Imbalance), with click-to-focus navigation and inline dismiss.
 *
 * Mobile browser release: the panel opts into the shared phone-panel contract
 * (`../phone-panel.css`). Above 768px it stays the in-flow docked 360px aside —
 * not modal, focus untouched. Below 768px it is a full-width panel that covers
 * the app, so Escape dismisses it, Tab stays inside it and focus returns to the
 * control that opened it.
 */

import React, { useEffect, useRef } from 'react';
import type { CoherenceFinding, UnlockCycleFinding } from '../../../contracts/analysis-protocol';
import type { GroupedCoherenceReview } from '../../../application/review/coherence-review.projection';
import { riskCountPhrase } from '../vocabulary';
import { focusableWithin, useShellMode } from '../shell/responsive';
import './coherence-review-panel.css';

/** One node in an `UnlockCycle` finding's loop-closing path (A -> B -> C -> A). */
export interface CyclePathStep {
  readonly index: number;
  readonly nodeId: string;
  readonly title: string;
  readonly isLoopClosing: boolean;
}

/**
 * Ordered cycle-path steps for an `UnlockCycle` finding.
 *
 * `detectUnlockCycles` emits a loop-closing path (the first node repeats at the
 * end), so the final step is the one that closes the loop. A finding with an
 * empty path has no readable cycle to show, so it yields no steps and the list
 * is omitted entirely.
 */
export function buildCyclePathSteps(
  finding: Pick<UnlockCycleFinding, 'pathNodeIds' | 'pathNodeTitles'>,
): readonly CyclePathStep[] {
  const { pathNodeIds, pathNodeTitles } = finding;
  if (pathNodeIds.length === 0) return Object.freeze([]);
  const firstNodeId = pathNodeIds[0];
  return Object.freeze(
    pathNodeIds.map((nodeId, index) =>
      Object.freeze({
        index,
        nodeId,
        title: pathNodeTitles[index]?.trim() || '(Untitled)',
        isLoopClosing: index > 0 && index === pathNodeIds.length - 1 && nodeId === firstNodeId,
      }),
    ),
  );
}

/**
 * The ordered, clickable path of an `UnlockCycle` finding. Each step is a
 * native button so it is reachable by Tab and activated by Enter or Space; the
 * separator arrows live inside the `<li>` so the `<ol>` holds list items only.
 */
export const CyclePathSteps: React.FC<{
  finding: UnlockCycleFinding;
  onFocusNode: (nodeId: string) => void;
}> = ({ finding, onFocusNode }) => {
  const steps = buildCyclePathSteps(finding);
  if (steps.length === 0) return null;
  return (
    <ol className="pm-coherence-panel__cycle-path" aria-label="Cycle path">
      {steps.map((step) => (
        <li key={`${finding.id}-step-${step.index}`} className="pm-coherence-panel__cycle-step">
          <button
            type="button"
            className="pm-coherence-panel__cycle-step-btn"
            data-node-id={step.nodeId}
            onClick={() => onFocusNode(step.nodeId)}
          >
            {step.title}
          </button>
          {step.index < steps.length - 1 && (
            <span className="pm-coherence-panel__cycle-arrow" aria-hidden="true">
              →
            </span>
          )}
        </li>
      ))}
    </ol>
  );
};

export interface CoherenceReviewPanelProps {
  isOpen: boolean;
  review: GroupedCoherenceReview;
  onClose: () => void;
  onFocusNode: (nodeId: string) => void;
  onDismissFinding: (finding: CoherenceFinding) => void;
}

export const CoherenceReviewPanel: React.FC<CoherenceReviewPanelProps> = ({
  isOpen,
  review,
  onClose,
  onFocusNode,
  onDismissFinding,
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

  return (
    <aside
      ref={panelRef}
      className="pm-coherence-panel pm-phone-panel"
      // Mounted inside the shell's <main>: a named region, not a nested
      // complementary landmark (axe landmark-complementary-is-top-level).
      role="region"
      aria-label="Coherence Review Panel"
    >
      <div className="pm-coherence-panel__header pm-phone-panel__header">
        <div className="pm-coherence-panel__title-wrap">
          <h2 className="pm-coherence-panel__title">
            Coherence review
          </h2>
          <span className="pm-coherence-panel__badge">
            {riskCountPhrase(review.totalOpenCount)}
          </span>
        </div>
        <button
          type="button"
          className="pm-coherence-panel__close-btn pm-phone-panel__close"
          onClick={onClose}
          aria-label="Close review panel"
        >
          ✕
        </button>
      </div>

      <div className="pm-coherence-panel__body pm-phone-panel__body">
        {review.totalOpenCount === 0 ? (
          <div className="pm-coherence-panel__empty">
            <span className="pm-coherence-panel__empty-icon">✓</span>
            <p className="pm-coherence-panel__empty-text">{riskCountPhrase(0)}</p>
            <p className="pm-coherence-panel__empty-sub">
              Your vision tree, schedules, and dependencies are coherent.
            </p>
          </div>
        ) : (
          <div className="pm-coherence-panel__groups">
            {/* Group A: Orphaned Work */}
            {review.groupAOrphans.length > 0 && (
              <section className="pm-coherence-panel__group">
                <h3 className="pm-coherence-panel__group-title">
                  <span className="pm-coherence-panel__group-tag">A</span> Orphaned Features ({review.groupAOrphans.length})
                </h3>
                <ul className="pm-coherence-panel__list">
                  {review.groupAOrphans.map((finding) => (
                    <li key={finding.id} className="pm-coherence-panel__item">
                      <div className="pm-coherence-panel__item-main">
                        <button
                          type="button"
                          className="pm-coherence-panel__node-link"
                          onClick={() => onFocusNode(finding.targetNodeId)}
                        >
                          {finding.title}
                        </button>
                        <p className="pm-coherence-panel__narrative">{finding.narrative}</p>
                        {finding.actionableEditPrompt && (
                          <p className="pm-coherence-panel__action-hint">
                            {finding.actionableEditPrompt}
                          </p>
                        )}
                      </div>
                      <button
                        type="button"
                        className="pm-coherence-panel__dismiss-btn"
                        onClick={() => onDismissFinding(finding)}
                        title="Dismiss this advisory"
                      >
                        Dismiss
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {/* Group B: Sequencing & Cycles */}
            {review.groupBSequencingAndCycles.length > 0 && (
              <section className="pm-coherence-panel__group">
                <h3 className="pm-coherence-panel__group-title">
                  <span className="pm-coherence-panel__group-tag">B</span> Sequencing & Cycles ({review.groupBSequencingAndCycles.length})
                </h3>
                <ul className="pm-coherence-panel__list">
                  {review.groupBSequencingAndCycles.map((finding) => (
                    <li key={finding.id} className="pm-coherence-panel__item">
                      <div className="pm-coherence-panel__item-main">
                        <button
                          type="button"
                          className="pm-coherence-panel__node-link"
                          onClick={() => onFocusNode(finding.targetNodeId)}
                        >
                          {finding.title}
                        </button>
                        <p className="pm-coherence-panel__narrative">{finding.narrative}</p>
                        {finding.kind === 'UnlockCycle' && finding.pathNodeIds.length > 0 && (
                          <CyclePathSteps finding={finding} onFocusNode={onFocusNode} />
                        )}
                        {finding.actionableEditPrompt && (
                          <p className="pm-coherence-panel__action-hint">
                            {finding.actionableEditPrompt}
                          </p>
                        )}
                      </div>
                      <button
                        type="button"
                        className="pm-coherence-panel__dismiss-btn"
                        onClick={() => onDismissFinding(finding)}
                        title="Dismiss this advisory"
                      >
                        Dismiss
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {/* Group C: Strategic Imbalances */}
            {review.groupCImbalances.length > 0 && (
              <section className="pm-coherence-panel__group">
                <h3 className="pm-coherence-panel__group-title">
                  <span className="pm-coherence-panel__group-tag">C</span> Strategic Imbalances ({review.groupCImbalances.length})
                </h3>
                <ul className="pm-coherence-panel__list">
                  {review.groupCImbalances.map((finding) => (
                    <li key={finding.id} className="pm-coherence-panel__item">
                      <div className="pm-coherence-panel__item-main">
                        <button
                          type="button"
                          className="pm-coherence-panel__node-link"
                          onClick={() => onFocusNode(finding.targetNodeId)}
                        >
                          {finding.themeName}
                        </button>
                        <p className="pm-coherence-panel__narrative">{finding.narrative}</p>
                        <div className="pm-coherence-panel__shares">
                          <span>Weight: <strong>{finding.strategicWeightShare}%</strong></span>
                          <span>Effort: <strong>{finding.effortShare}%</strong></span>
                          <span>Coverage: <strong>{finding.coveragePercentage}%</strong></span>
                        </div>
                      </div>
                      <button
                        type="button"
                        className="pm-coherence-panel__dismiss-btn"
                        onClick={() => onDismissFinding(finding)}
                        title="Dismiss this advisory"
                      >
                        Dismiss
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        )}
      </div>
    </aside>
  );
};
