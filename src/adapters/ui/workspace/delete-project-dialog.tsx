import { useEffect, useRef, useState } from 'react';
import { isDeleteConfirmationValid } from '../../../domain/project/delete-confirmation.policy';
import { focusableWithin, useShellMode } from '../shell/responsive';
import './delete-project-dialog.css';

export interface DeleteProjectDialogProps {
  projectName: string;
  onConfirm: () => void;
  onCancel: () => void;
}

export function DeleteProjectDialog({
  projectName,
  onConfirm,
  onCancel,
}: DeleteProjectDialogProps): React.ReactElement {
  const [typedName, setTypedName] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  /** The control that opened the dialog; focus returns there on close. */
  const triggerFocusRef = useRef<HTMLElement | null>(null);
  // Below 768px the dialog is a full-width panel covering the app, so Tab
  // stays inside it. Desktop keeps its current (non-trapping) behaviour.
  const isPhonePanel = useShellMode() === 'phone';

  useEffect(() => {
    const trigger = document.activeElement;
    triggerFocusRef.current =
      trigger instanceof HTMLElement && trigger !== document.body ? trigger : null;
    inputRef.current?.focus();
    return () => {
      const element = triggerFocusRef.current;
      triggerFocusRef.current = null;
      if (element?.isConnected) element.focus({ preventScroll: true });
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

  const valid = isDeleteConfirmationValid(typedName, projectName);

  const handleKeyDown = (e: React.KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onCancel();
    }
  };

  return (
    <div
      className="pm-delete-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby="pm-delete-dialog-title"
      onKeyDown={handleKeyDown}
      onClick={onCancel}
    >
      <div ref={panelRef} className="pm-delete-dialog-inner pm-phone-panel" onClick={(e) => e.stopPropagation()}>
        <h3 id="pm-delete-dialog-title" className="pm-delete-dialog-title pm-phone-panel__header">
          Delete project “{projectName}”?
        </h3>
        <div className="pm-delete-dialog-body pm-phone-panel__body">
          <p className="pm-delete-dialog-copy">
            This permanently deletes the project, all of its nodes, phases, findings, and settings.
            There is no undo. Type the project name to confirm.
          </p>
          <input
            ref={inputRef}
            className="pm-delete-dialog-input"
            value={typedName}
            onChange={(e) => setTypedName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && valid) {
                e.preventDefault();
                onConfirm();
              }
            }}
            aria-label="Type project name to confirm deletion"
            placeholder="Type the project name to confirm"
          />
        </div>
        <div className="pm-delete-dialog-actions pm-phone-panel__footer">
          <button
            type="button"
            className="pm-delete-dialog-cancel"
            onClick={onCancel}
          >
            Cancel
          </button>
          <button
            type="button"
            className="pm-delete-dialog-confirm"
            disabled={!valid}
            onClick={onConfirm}
          >
            Delete project
          </button>
        </div>
      </div>
    </div>
  );
}
