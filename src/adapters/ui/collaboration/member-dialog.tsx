/**
 * MemberDialog — a member's view of a shared project (Story 27.6, AC 27.6-5).
 * Shows their role and lets them leave. Leaving makes this device's copy
 * read-only; the member may then delete it from the workspace. Behind the
 * collaboration flag; loaded only in the lazy collaboration chunk.
 *
 * Below the 768px breakpoint the dialog opts into the shared phone-panel
 * contract (`../phone-panel.css`): full-width panel, pinned header and footer,
 * focus contained while it covers the app and returned to its trigger on close.
 */

import { useEffect, useRef, useState } from 'react';
import { focusableWithin, useShellMode } from '../shell/responsive';
import './share-dialog.css';

export interface MemberDialogProps {
  readonly projectName: string;
  readonly role: 'editor' | 'viewer';
  readonly busy: boolean;
  readonly message: string | null;
  readonly onLeave: () => void;
  readonly onClose: () => void;
}

export function MemberDialog(props: MemberDialogProps): React.ReactElement {
  const [confirming, setConfirming] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  // Below 768px the dialog is a full-width panel covering the app, so Tab
  // stays inside it. Desktop keeps its current (non-trapping) behaviour.
  const isPhonePanel = useShellMode() === 'phone';

  useEffect(() => {
    // Remember the control that opened the dialog so closing returns focus to
    // it, then land on the close action (the dialog's first control).
    const trigger = document.activeElement;
    const previous = trigger instanceof HTMLElement && trigger !== document.body ? trigger : null;
    closeRef.current?.focus();
    return () => {
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    if (!isPhonePanel) return;
    const onKeyDown = (event: KeyboardEvent): void => {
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
  }, [isPhonePanel]);

  return (
    <div className="pm-share-dialog" role="dialog" aria-modal="true" aria-labelledby="pm-member-title"
      onKeyDown={(e) => { if (e.key === 'Escape' && !props.busy) { e.preventDefault(); props.onClose(); } }}>
      <div ref={panelRef} className="pm-share-dialog__inner pm-phone-panel">
        <div className="pm-share-dialog__header pm-phone-panel__header">
          <h2 id="pm-member-title" className="pm-share-dialog__title">“{props.projectName}” is shared with you</h2>
          <button ref={closeRef} type="button" className="pm-share-dialog__close" aria-label="Close" onClick={props.onClose} disabled={props.busy}>✕</button>
        </div>
        <p className="pm-share-dialog__meta">You are {props.role === 'editor' ? 'an Editor' : 'a Viewer'}. Only an owner can invite people or change roles.</p>
        {props.message ? <p className="pm-share-dialog__meta" role="status" aria-live="polite">{props.message}</p> : null}
        <div className="pm-share-dialog__footer pm-phone-panel__footer">
          {confirming ? (
            <>
              <span className="pm-share-dialog__hint">Leave? This copy stays on this device but becomes read-only.</span>
              <button type="button" className="pm-share-dialog__button pm-share-dialog__button--danger" disabled={props.busy} onClick={props.onLeave}>Leave project</button>
              <button type="button" className="pm-share-dialog__button pm-share-dialog__button--ghost" disabled={props.busy} onClick={() => setConfirming(false)}>Cancel</button>
            </>
          ) : (
            <button type="button" className="pm-share-dialog__button pm-share-dialog__button--danger" onClick={() => setConfirming(true)}>Leave this project</button>
          )}
        </div>
      </div>
    </div>
  );
}
