import { useEffect, useRef } from 'react';
import type { PmappInspection } from '../../platform/tauri-backup';
import '../collaboration/local-file-dialog.css';

export type PmappRestoreDialogProps = Readonly<{
  mode: 'confirm' | 'reload-failed'; fileName: string; inspection: PmappInspection; error: string | null; busy: boolean;
  onConfirm: () => void; onCancel: () => void; onRetryReload: () => void; onReloadWindow: () => void;
}>;
const B = 'pm-local-file-dialog__button';
const FOCUSABLE = 'button:not(:disabled), [tabindex="0"]';
const focusDialog = (dialog: HTMLElement | null): void => { (dialog?.querySelector<HTMLElement>(FOCUSABLE) ?? dialog)?.focus(); };
export type PmappDialogKeyEvent = Readonly<{ key: string; shiftKey?: boolean; preventDefault: () => void; stopPropagation: () => void }>;

/** Contains Tab/Shift+Tab in the dialog; Escape cancels only when `canCancel`; all-disabled keeps focus on the dialog. */
export function handlePmappDialogKeyDown(event: PmappDialogKeyEvent, dialog: HTMLElement | null, canCancel: boolean, onCancel: () => void, activeElement?: Element | null): void {
  event.stopPropagation();
  if (event.key === 'Escape') { event.preventDefault(); if (canCancel) onCancel(); return; }
  if (event.key !== 'Tab') return;
  const focusable = dialog ? Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE)) : [];
  if (focusable.length === 0) { event.preventDefault(); dialog?.focus(); return; }
  const first = focusable[0], last = focusable[focusable.length - 1];
  const active = activeElement ?? (typeof document === 'undefined' ? null : document.activeElement);
  const outside = !active || active === dialog || !dialog?.contains(active);
  if (event.shiftKey) {
    if (outside || active === first) { event.preventDefault(); last.focus(); }
    return;
  }
  if (outside || active === last) { event.preventDefault(); first.focus(); }
}

export function PmappRestoreDialogView(p: PmappRestoreDialogProps): React.ReactElement {
  const confirm = p.mode === 'confirm';
  const { projectCount, schemaVersion, currentSchemaVersion, exportedAt, integrityVerified } = p.inspection;
  const exported = new Date(exportedAt);
  return (
    <div className="pm-local-file-backdrop">
      <div className="pm-local-file-dialog" role="dialog" aria-modal="true" aria-labelledby="pmapp-restore-title" aria-busy={p.busy} tabIndex={-1}
        onKeyDown={(event) => handlePmappDialogKeyDown(event, event.currentTarget, confirm && !p.busy, p.onCancel)}>
        <header className="pm-local-file-dialog__header">
          <h2 id="pmapp-restore-title">{confirm ? 'Restore backup archive?' : 'Backup restored — reload required'}</h2>
        </header>
        <div className="pm-local-file-dialog__body">
          <p className="pm-local-file-dialog__filename">{p.fileName}</p>
          <p className="pm-local-file-dialog__copy">{confirm
            ? 'Confirming replaces your active local database with this backup. A safety copy of your current data is taken first.'
            : 'The backup archive was already restored to your local database. Editing stays paused until the app reloads it.'}</p>
          {confirm ? (
            <dl className="pm-local-file-dialog__modes">
              <dt>Projects</dt><dd data-testid="pmapp-restore-project-count">{`${projectCount} project${projectCount === 1 ? '' : 's'}`}</dd>
              <dt>Schema version</dt><dd data-testid="pmapp-restore-schema-version">{`v${schemaVersion} — `}{schemaVersion < currentSchemaVersion
                ? `compatible; it will be upgraded to v${currentSchemaVersion}`
                : 'matches this app'}</dd>
              <dt>Exported</dt><dd data-testid="pmapp-restore-exported-at"><time dateTime={exportedAt}>{Number.isNaN(exported.getTime())
                ? exportedAt : exported.toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC')}</time></dd>
              <dt>Integrity</dt><dd data-testid="pmapp-restore-integrity">{integrityVerified ? 'Verified' : 'Not verified'}</dd>
            </dl>
          ) : null}
          {p.error ? <p role="alert" className="pm-local-file-dialog__error" data-testid="pmapp-restore-error">{p.error}</p> : null}
        </div>
        <div className="pm-local-file-dialog__footer">
          <div className="pm-local-file-dialog__actions">{confirm ? (<>
            <button type="button" className={B} disabled={p.busy} onClick={p.onCancel} data-testid="pmapp-restore-cancel">Cancel</button>
            <button type="button" className={`${B} ${B}--primary`} disabled={p.busy} onClick={p.onConfirm} data-testid="pmapp-restore-confirm">
              {p.busy ? 'Restoring…' : 'Replace local database'}</button>
          </>) : (<>
            <button type="button" className={B} disabled={p.busy} onClick={p.onReloadWindow} data-testid="pmapp-restore-reload-window">Reload window</button>
            <button type="button" className={`${B} ${B}--primary`} disabled={p.busy} onClick={p.onRetryReload} data-testid="pmapp-restore-retry-reload">Retry reload</button>
          </>)}</div>
        </div>
      </div>
    </div>
  );
}

export function PmappRestoreDialog(props: PmappRestoreDialogProps): React.ReactElement {
  const rootRef = useRef<HTMLDivElement>(null);
  const latestRef = useRef({ mode: props.mode, busy: props.busy, onCancel: props.onCancel });
  latestRef.current = { mode: props.mode, busy: props.busy, onCancel: props.onCancel };
  const dialogOf = () => rootRef.current?.querySelector<HTMLElement>('[role="dialog"]') ?? null;
  useEffect(() => {
    const invoker = document.activeElement;
    focusDialog(dialogOf());
    const inside = (dialog: HTMLElement | null, target: EventTarget | null) => !!dialog && target instanceof Node && dialog.contains(target);
    const onKeyDown = (event: KeyboardEvent) => {
      const dialog = dialogOf();
      if (inside(dialog, event.target)) return;
      event.preventDefault(); event.stopImmediatePropagation();
      const { mode, busy, onCancel } = latestRef.current;
      if (event.key === 'Escape' && mode === 'confirm' && !busy) onCancel(); else focusDialog(dialog);
    };
    const onFocusIn = (event: FocusEvent) => { const dialog = dialogOf(); if (!inside(dialog, event.target)) focusDialog(dialog); };
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('focusin', onFocusIn, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('focusin', onFocusIn, true);
      if (invoker instanceof HTMLElement && invoker.isConnected) invoker.focus();
    };
  }, []);
  useEffect(() => { const dialog = dialogOf(); if (dialog && !dialog.contains(document.activeElement)) focusDialog(dialog); }, [props.mode, props.busy]);
  return <div ref={rootRef}>{PmappRestoreDialogView(props)}</div>;
}
