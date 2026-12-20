/** Desktop `.pmapp` restore: inspect, confirm, then swap and reload under a mutation gate. */
import { clearNativeWorkspaceSummaryCache } from '../persistence/tauri-repository.client';

export type PmappInspection = Readonly<{ formatVersion: number; projectId: string; projectCount: number; schemaVersion: number; currentSchemaVersion: number;
  exportedAt: string; contentSha256: string; confirmationDigest: string; integrityVerified: true; }>;
export type PmappBackupPort = Readonly<{ pickPmappFile: () => Promise<string | null>; inspectPmapp: (path: string) => Promise<unknown>;
  restorePmapp: (path: string, expectedConfirmationDigest: string) => Promise<void>; }>;
export type PendingPmappRestore = Readonly<{ path: string; fileName: string; inspection: PmappInspection }>;
export type PmappRestoreState =
  | Readonly<{ kind: 'idle' }> | Readonly<{ kind: 'inspecting' }>
  | Readonly<{ kind: 'confirming' | 'restoring'; pending: PendingPmappRestore; error: string | null }>
  | Readonly<{ kind: 'reload-failed'; pending: PendingPmappRestore; error: string; warning?: string }>;
export type PmappRestoreLifecycle = Readonly<{ hasPendingWrites: () => boolean; setMutationGate: (engaged: boolean) => void; suspendViewState: () => Promise<void>;
  discardViewState: () => void; resumeViewState: () => void; onRestored: () => Promise<void>; }>;
const HEX64 = /^[0-9a-f]{64}$/;
/** RFC 3339 date-time, the shape `package_pmapp` writes via `Utc::now().to_rfc3339()`. */
const RFC3339 = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/;
const PENDING_WRITES = 'Finish saving your current edits, then restore the backup again.';
const PICKER_FAILED = 'The backup file picker could not be opened.';
const NOT_RESTORED = 'Backup not restored: ';
/** Sanitized: no filesystem paths or filenames. */
const RESTORE_CLEANUP_WARNING = 'The previous local backup file could not be removed.';
const restoreMessage = (fileName: string, warning?: string): string =>
  (warning ? `Backup “${fileName}” restored. ${warning}` : `Backup “${fileName}” restored.`);
const COPY: Readonly<Record<string, string>> = {
  INVALID_REQUEST: 'This file is not a valid Vantage backup archive.',
  INTEGRITY_FAILED: 'This backup archive failed its integrity checks or uses an incompatible format. Your local data is unchanged.',
  RESTORE_CLEANUP_FAILED: 'The backup was restored, but the previous local backup file could not be removed.',
  RESTORE_RECOVERY_REQUIRED: 'The backup could not be restored and your local data needs recovery. Close and reopen the app before making changes.',
  STORAGE_FULL: 'There is not enough disk space to restore this backup. Your local data is unchanged.',
  SHUTTING_DOWN: 'The app is closing. Reopen it and try the restore again.',
};
export const basenameOf = (path: string): string => path.split(/[\\/]/).pop() ?? path;
export const isPmappArchivePath = (path: string): boolean => path.toLowerCase().endsWith('.pmapp');
const codeOf = (error: unknown): string | null => (error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : null);
export const isRecoveryRequiredError = (error: unknown): boolean => codeOf(error) === 'RESTORE_RECOVERY_REQUIRED';
/** The swap and reopen succeeded, but the previous local copy could not be removed. */
export const isRestoreCleanupFailedError = (error: unknown): boolean => codeOf(error) === 'RESTORE_CLEANUP_FAILED';
export const formatPmappRestoreError = (error: unknown): string =>
  COPY[codeOf(error) ?? ''] ?? 'The backup could not be restored. Your local data is unchanged.';
export function validatePmappInspection(raw: unknown): PmappInspection {
  const r = (raw ?? {}) as Record<string, unknown>;
  const int = (v: unknown, min: number): v is number => Number.isSafeInteger(v) && (v as number) >= min;
  const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
  const time = (v: unknown): v is string => typeof v === 'string' && RFC3339.test(v) && !Number.isNaN(Date.parse(v));
  const hex = (v: unknown): v is string => typeof v === 'string' && HEX64.test(v);
  if (!int(r.formatVersion, 1) || !text(r.projectId) || !int(r.projectCount, 0) || !int(r.currentSchemaVersion, 1) || !int(r.schemaVersion, 1)
    || r.schemaVersion > r.currentSchemaVersion || !time(r.exportedAt) || !hex(r.contentSha256) || !hex(r.confirmationDigest)
    || r.integrityVerified !== true) {
    throw new Error('Invalid backup inspection.');
  }
  return Object.freeze({
    formatVersion: r.formatVersion, projectId: r.projectId, projectCount: r.projectCount, schemaVersion: r.schemaVersion,
    currentSchemaVersion: r.currentSchemaVersion, exportedAt: r.exportedAt, contentSha256: r.contentSha256,
    confirmationDigest: r.confirmationDigest, integrityVerified: true,
  } as PmappInspection);
}
/** Handles `{ path }` (file-open intent) and `{ args }` (single-instance relaunch). */
export function extractPmappPathFromFileOpenPayload(payload: unknown): string | null {
  const p = (payload ?? {}) as { path?: unknown; args?: unknown };
  const candidates = typeof p.path === 'string' ? [p.path] : Array.isArray(p.args) ? p.args : [];
  return candidates.find((c): c is string => typeof c === 'string' && isPmappArchivePath(c)) ?? null;
}
export async function inspectArchiveForRestore(path: string, port: PmappBackupPort): Promise<Readonly<{ ok: true } & PendingPmappRestore> | Readonly<{ ok: false; message: string }>> {
  try { return { ok: true, path, fileName: basenameOf(path), inspection: validatePmappInspection(await port.inspectPmapp(path)) }; }
  catch (error) { return { ok: false, message: formatPmappRestoreError(error) }; }
}
export type PmappCommitOutcome =
  | Readonly<{ kind: 'ok'; warning?: string }> | Readonly<{ kind: 'blocked-pending-writes'; message: string }>
  /** `invalidateConfirmation`: the archive no longer matches the inspected one, so approval must be re-earned. */
  | Readonly<{ kind: 'restore-failed'; message: string; recoveryRequired: boolean; invalidateConfirmation: boolean }>
  | Readonly<{ kind: 'reload-failed'; message: string; warning?: string }>;
const GENERIC_FAILURE = formatPmappRestoreError(null); // An unexpected lifecycle throw reads like any other refusal.
const failedOutcome = (): PmappCommitOutcome => ({ kind: 'restore-failed', message: GENERIC_FAILURE, recoveryRequired: false, invalidateConfirmation: false });
const release = (l: PmappRestoreLifecycle): void => { l.resumeViewState(); l.setMutationGate(false); };
const RELOAD_FAILED = 'The backup was restored, but the app could not reload it. Retry the reload or reload the window.';
/** Reload-only retry after a successful swap; never re-runs the native restore. */
export async function retryPmappPostRestoreReload(lifecycle: PmappRestoreLifecycle, warning?: string): Promise<PmappCommitOutcome> {
  const reported = warning === undefined ? {} : { warning };
  try { await lifecycle.onRestored(); } catch { return { kind: 'reload-failed', message: RELOAD_FAILED, ...reported }; }
  release(lifecycle);
  return { kind: 'ok', ...reported };
}
export async function commitPmappRestore(pending: PendingPmappRestore, port: PmappBackupPort, lifecycle: PmappRestoreLifecycle): Promise<PmappCommitOutcome> {
  if (lifecycle.hasPendingWrites()) return { kind: 'blocked-pending-writes', message: PENDING_WRITES };
  lifecycle.setMutationGate(true);
  await lifecycle.suspendViewState(); // Reversible: queued view-state edits and snapshots stay until the swap succeeds.
  if (lifecycle.hasPendingWrites()) { release(lifecycle); return { kind: 'blocked-pending-writes', message: PENDING_WRITES }; }
  let warning: string | undefined;
  try {
    await port.restorePmapp(pending.path, pending.inspection.confirmationDigest);
  } catch (error) {
    // The database was already replaced and reopened: only the previous copy
    // could not be removed. Treat it as an applied restore and report the
    // cleanup failure as a warning, never as a refusal.
    if (!isRestoreCleanupFailedError(error)) {
      const recoveryRequired = isRecoveryRequiredError(error);
      if (!recoveryRequired) release(lifecycle);
      const invalidateConfirmation = recoveryRequired || codeOf(error) === 'INVALID_REQUEST' || codeOf(error) === 'INTEGRITY_FAILED';
      return { kind: 'restore-failed', message: formatPmappRestoreError(error), recoveryRequired, invalidateConfirmation };
    }
    warning = RESTORE_CLEANUP_WARNING;
  }
  lifecycle.discardViewState(); // The swap replaced the store: pre-restore view state no longer applies.
  return retryPmappPostRestoreReload(lifecycle, warning);
}
export const tauriPmappBackupPort: PmappBackupPort = Object.freeze({
  async pickPmappFile() {
    const selected = await (await import('@tauri-apps/plugin-dialog')).open({ multiple: false, directory: false, filters: [{ name: 'Vantage Backup', extensions: ['pmapp'] }] });
    return typeof selected === 'string' ? selected : null;
  },
  async inspectPmapp(path: string) { return (await import('@tauri-apps/api/core')).invoke<unknown>('inspect_pmapp', { path }); },
  async restorePmapp(path: string, expectedConfirmationDigest: string) {
    try {
      await (await import('@tauri-apps/api/core')).invoke('repository_restore_package', { path, expectedConfirmationDigest });
    } catch (error) {
      // A cleanup failure still means the restore replaced the store, so the
      // cached workspace summary describes a database that is no longer live.
      if (!isRestoreCleanupFailedError(error)) throw error;
      clearNativeWorkspaceSummaryCache();
      throw error;
    }
    clearNativeWorkspaceSummaryCache();
  },
});
export async function subscribePmappFileOpen(onPath: (path: string) => void): Promise<() => void> {
  const { listen } = await import('@tauri-apps/api/event');
  return listen('file-open-intent', (event) => { const found = extractPmappPathFromFileOpenPayload(event.payload); if (found) onPath(found); });
}

export type PmappRestoreControllerDeps = Readonly<{
  port: PmappBackupPort; lifecycle: () => PmappRestoreLifecycle; isMutationGated: () => boolean; onRecoveryRequired: (message: string) => void;
  onStateChange: (state: PmappRestoreState) => void; onStatusMessage: (message: string) => void;
}>;
export type PmappRestoreController = Readonly<{
  getState: () => PmappRestoreState; pickAndInspect: () => Promise<void>; inspectPath: (path: string) => Promise<void>;
  confirm: () => Promise<void>; cancel: () => void; retryReload: () => Promise<void>;
}>;
/** Owns the modal's transitions synchronously (state, busy, recovery latch) so the picker, file-open intents and the palette cannot reopen confirmation while the store is gated. */
export function createPmappRestoreController(deps: PmappRestoreControllerDeps): PmappRestoreController {
  let state: PmappRestoreState = { kind: 'idle' }, busy = false, recoveryRequired = false;
  const setState = (next: PmappRestoreState): void => { state = next; deps.onStateChange(next); };
  const refuse = (message: string): void => { setState({ kind: 'idle' }); deps.onStatusMessage(`${NOT_RESTORED}${message}`); };
  /** Busy, latched, gated, or already showing a modal: only a reload retry may proceed. */
  const blocked = (): boolean => busy || recoveryRequired || deps.isMutationGated() || state.kind !== 'idle';
  /** Holds `busy` across one commit/reload call so overlapping requests are ignored. */
  const settle = async (call: () => Promise<PmappCommitOutcome>): Promise<PmappCommitOutcome> => {
    try { return await call(); } catch { return failedOutcome(); } finally { busy = false; }
  };
  /** Read-only pre-flight, then show the archive's metadata for confirmation. Caller owns `busy`. */
  const runInspect = async (path: string): Promise<void> => {
    setState({ kind: 'inspecting' });
    try {
      const found = await inspectArchiveForRestore(path, deps.port);
      if (!found.ok) refuse(found.message);
      else setState({ kind: 'confirming', error: null, pending: { path: found.path, fileName: found.fileName, inspection: found.inspection } });
    } catch { refuse(GENERIC_FAILURE); } finally { busy = false; }
  };

  return Object.freeze({
    getState: () => state,
    async pickAndInspect() {
      if (blocked()) return;
      busy = true;
      let path: string | null;
      try { path = await deps.port.pickPmappFile(); } catch { busy = false; deps.onStatusMessage(PICKER_FAILED); return; }
      if (path) await runInspect(path);
      else busy = false;
    },
    async inspectPath(path: string) {
      if (blocked()) return;
      busy = true;
      await runInspect(path);
    },
    async confirm() {
      if (busy || recoveryRequired || deps.isMutationGated() || state.kind !== 'confirming') return;
      const { pending } = state;
      busy = true;
      setState({ kind: 'restoring', pending, error: null });
      const outcome = await settle(() => commitPmappRestore(pending, deps.port, deps.lifecycle()));
      if (outcome.kind === 'ok') { setState({ kind: 'idle' }); deps.onStatusMessage(restoreMessage(pending.fileName, outcome.warning)); }
      else if (outcome.kind === 'reload-failed') setState({ kind: 'reload-failed', pending, error: outcome.message, warning: outcome.warning });
      else if (outcome.kind === 'blocked-pending-writes') setState({ kind: 'confirming', pending, error: outcome.message });
      else if (outcome.recoveryRequired) { recoveryRequired = true; setState({ kind: 'idle' }); deps.onRecoveryRequired(outcome.message); }
      // A digest-invalidating refusal drops the stale confirmation, so a replacement archive needs its own approval.
      else if (outcome.invalidateConfirmation) refuse(outcome.message);
      else setState({ kind: 'confirming', pending, error: outcome.message });
    },
    cancel() { if (!busy && !recoveryRequired && state.kind === 'confirming') setState({ kind: 'idle' }); },
    async retryReload() {
      if (busy || recoveryRequired || state.kind !== 'reload-failed') return;
      const { pending, warning } = state;
      busy = true;
      const outcome = await settle(() => retryPmappPostRestoreReload(deps.lifecycle(), warning));
      if (outcome.kind === 'ok') { setState({ kind: 'idle' }); deps.onStatusMessage(restoreMessage(pending.fileName, outcome.warning)); }
      else setState({ kind: 'reload-failed', pending, error: outcome.message, warning });
    },
  });
}
