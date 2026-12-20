import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToString } from 'react-dom/server';

vi.mock('../persistence/tauri-repository.client', () => ({ clearNativeWorkspaceSummaryCache: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import {
  commitPmappRestore,
  createPmappRestoreController,
  extractPmappPathFromFileOpenPayload,
  formatPmappRestoreError,
  inspectArchiveForRestore,
  isRecoveryRequiredError,
  isRestoreCleanupFailedError,
  retryPmappPostRestoreReload,
  tauriPmappBackupPort,
  validatePmappInspection,
  type PendingPmappRestore,
  type PmappBackupPort,
  type PmappRestoreLifecycle,
  type PmappRestoreState,
} from './tauri-backup';
import { CommandQueueOrchestrator } from '../../application/command-queue/command-queue-orchestrator';
import { PmappRestoreDialogView, handlePmappDialogKeyDown, type PmappRestoreDialogProps } from '../ui/backup/pmapp-restore-dialog';
import { formatCommandRejection } from '../ui/command-feedback';
import { invoke } from '@tauri-apps/api/core';
import { clearNativeWorkspaceSummaryCache } from '../persistence/tauri-repository.client';
import { ViewStateCoalescer } from '../../application/view-state/view-state-coalescer';
import type { InteractionStatePort, PutViewStateResult } from '../../application/view-state/interaction-state.port';
import { createViewStateSnapshot } from '../../contracts/view-state';
import type { ProductCommand, ProductCommandApplied, ProductCommandRejected } from '../../contracts/repository-commands';
import { createUuidV7, PROTOCOL_VERSION } from '../../../spikes/phase-0-durability/src/command-receipt';

const DIGEST = 'c'.repeat(64);
const RAW = Object.freeze({
  formatVersion: 1, projectId: '0198a000-0000-7000-8000-000000000002', projectCount: 3, schemaVersion: 20,
  currentSchemaVersion: 21, exportedAt: '2026-12-13T00:00:00Z', contentSha256: 'a'.repeat(64),
  confirmationDigest: DIGEST, integrityVerified: true,
});
const PENDING: PendingPmappRestore = { path: 'C:\\backups\\team.pmapp', fileName: 'team.pmapp', inspection: validatePmappInspection(RAW) };
const PROJECT_A = '0198a000-0000-7000-8000-00000000000a';
const PROJECT_B = '0198a000-0000-7000-8000-00000000000b';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function makePort(restore: PmappBackupPort['restorePmapp'] = vi.fn(async () => undefined)) {
  return { pickPmappFile: vi.fn(async () => null), inspectPmapp: vi.fn(async () => RAW), restorePmapp: vi.fn(restore) };
}

function makeLifecycle(overrides: Partial<PmappRestoreLifecycle> = {}) {
  const gate = { engaged: false, suspended: false, discarded: 0 };
  const lifecycle: PmappRestoreLifecycle = {
    hasPendingWrites: () => false,
    setMutationGate: (engaged) => { gate.engaged = engaged; },
    suspendViewState: async () => { gate.suspended = true; },
    discardViewState: () => { gate.discarded += 1; },
    resumeViewState: () => { gate.suspended = false; },
    onRestored: async () => undefined,
    ...overrides,
  };
  return { gate, lifecycle };
}

function command(projectId: string, baseRevision = 1): ProductCommand {
  return Object.freeze({ type: 'SetNodeTitle', protocolVersion: PROTOCOL_VERSION, commandId: createUuidV7(),
    projectId, baseRevision, expectedRevision: baseRevision + 1,
    nodeId: '0198a000-0000-7000-8000-000000000003', title: 'Synthetic title' });
}
function applied(cmd: ProductCommand): ProductCommandApplied {
  return Object.freeze({ type: 'ProductCommandApplied', protocolVersion: PROTOCOL_VERSION,
    commandId: cmd.commandId, projectId: cmd.projectId, baseRevision: cmd.baseRevision,
    targetRevision: cmd.expectedRevision, outcome: 'VfsCommitAccepted', disposition: 'NewCommit' });
}
const snapshot = (revision: number) => createViewStateSnapshot({ projectId: PROJECT_A, viewId: 'outline', viewStateRevision: revision });

describe('validatePmappInspection', () => {
  it('accepts a verified inspection and freezes it', () => {
    const inspection = validatePmappInspection(RAW);
    expect(inspection).toEqual(RAW);
    expect(Object.isFrozen(inspection)).toBe(true);
  });

  it.each([
    ['formatVersion', 0], ['projectCount', -1], ['projectCount', 1.5], ['schemaVersion', 0], ['schemaVersion', 22],
    ['exportedAt', ' '], ['exportedAt', 'not-a-timestamp'], ['exportedAt', '2026-12-13 00:00:00'],
    ['contentSha256', 'A'.repeat(64)], ['confirmationDigest', 'c'.repeat(63)],
    ['integrityVerified', false], ['projectId', ''],
  ])('rejects %s = %j', (field, value) => {
    expect(() => validatePmappInspection({ ...RAW, [field]: value })).toThrow();
  });
});

describe('formatPmappRestoreError', () => {
  it('maps native codes to sanitized copy without leaking details', () => {
    const recovery = { code: 'RESTORE_RECOVERY_REQUIRED', message: 'C:\\Users\\secret\\pmapp.sqlite locked' };
    const copy = formatPmappRestoreError(recovery);
    expect(copy).toMatch(/needs recovery/);
    expect(copy).not.toContain('secret');
    expect(isRecoveryRequiredError(recovery)).toBe(true);
    expect(formatPmappRestoreError({ code: 'INTEGRITY_FAILED' })).toMatch(/integrity checks/);
    expect(formatPmappRestoreError({ code: 'INVALID_REQUEST' })).toMatch(/not a valid/);
    expect(formatPmappRestoreError(new Error('/home/user/x.sqlite'))).toBe('The backup could not be restored. Your local data is unchanged.');
    expect(isRecoveryRequiredError({ code: 'INTEGRITY_FAILED' })).toBe(false);
  });

  it('reports a cleanup failure after a successful restore without leaking details', () => {
    const cleanup = { code: 'RESTORE_CLEANUP_FAILED', message: 'C:\\Users\\secret\\pmapp.sqlite.prior' };
    const copy = formatPmappRestoreError(cleanup);
    expect(copy).toMatch(/was restored/);
    expect(copy).toMatch(/previous local backup file could not be removed/);
    expect(copy).not.toMatch(/unchanged/);
    expect(copy).not.toContain('secret');
    expect(copy).not.toContain('.sqlite');
    expect(copy).not.toContain('\\');
    expect(isRestoreCleanupFailedError(cleanup)).toBe(true);
    expect(isRestoreCleanupFailedError({ code: 'INTERNAL' })).toBe(false);
    expect(isRecoveryRequiredError(cleanup)).toBe(false);
    expect(isRestoreCleanupFailedError(new Error('boom'))).toBe(false);
  });
});

describe('tauriPmappBackupPort.restorePmapp', () => {
  const mockedInvoke = vi.mocked(invoke);
  beforeEach(() => {
    mockedInvoke.mockReset();
    vi.mocked(clearNativeWorkspaceSummaryCache).mockReset();
  });

  it('clears the workspace summary cache when only the previous copy could not be removed', async () => {
    const cleanup = { code: 'RESTORE_CLEANUP_FAILED', message: 'internal detail' };
    mockedInvoke.mockRejectedValueOnce(cleanup);
    await expect(tauriPmappBackupPort.restorePmapp(PENDING.path, DIGEST)).rejects.toEqual(cleanup);
    expect(mockedInvoke).toHaveBeenCalledWith('repository_restore_package', {
      path: PENDING.path, expectedConfirmationDigest: DIGEST,
    });
    expect(clearNativeWorkspaceSummaryCache).toHaveBeenCalledOnce();
  });

  it('keeps the cached workspace summary when the restore did not happen', async () => {
    const refused = { code: 'INTEGRITY_FAILED', message: 'internal detail' };
    mockedInvoke.mockRejectedValueOnce(refused);
    await expect(tauriPmappBackupPort.restorePmapp(PENDING.path, DIGEST)).rejects.toEqual(refused);
    expect(clearNativeWorkspaceSummaryCache).not.toHaveBeenCalled();
  });
});

describe('extractPmappPathFromFileOpenPayload', () => {
  it('handles file-open intents and single-instance args, ignoring portable JSON', () => {
    expect(extractPmappPathFromFileOpenPayload({ path: '/tmp/a.PMAPP' })).toBe('/tmp/a.PMAPP');
    expect(extractPmappPathFromFileOpenPayload({ args: ['vantage.exe', 'C:\\b.pmapp.json', 'C:\\b.pmapp'] })).toBe('C:\\b.pmapp');
    expect(extractPmappPathFromFileOpenPayload({ path: '/tmp/a.pmapp.json' })).toBeNull();
    expect(extractPmappPathFromFileOpenPayload({ args: ['vantage.exe'] })).toBeNull();
    expect(extractPmappPathFromFileOpenPayload(null)).toBeNull();
  });
});

describe('inspectArchiveForRestore', () => {
  it('returns validated metadata and the file name', async () => {
    const port = makePort();
    const result = await inspectArchiveForRestore(PENDING.path, port);
    expect(result).toEqual({ ok: true, path: PENDING.path, fileName: 'team.pmapp', inspection: PENDING.inspection });
    expect(port.restorePmapp).not.toHaveBeenCalled();
  });

  it('surfaces a pre-flight rejection without restoring', async () => {
    const port = { ...makePort(), inspectPmapp: vi.fn(async () => { throw { code: 'INTEGRITY_FAILED' }; }) };
    const result = await inspectArchiveForRestore(PENDING.path, port);
    expect(result).toEqual({ ok: false, message: formatPmappRestoreError({ code: 'INTEGRITY_FAILED' }) });
    const malformed = { ...makePort(), inspectPmapp: vi.fn(async () => ({ ...RAW, integrityVerified: false })) };
    expect((await inspectArchiveForRestore(PENDING.path, malformed)).ok).toBe(false);
    expect(port.restorePmapp).not.toHaveBeenCalled();
    expect(malformed.restorePmapp).not.toHaveBeenCalled();
  });
});

describe('commitPmappRestore', () => {
  it('forwards the inspected confirmation digest and releases the gate after reload', async () => {
    const port = makePort();
    const { gate, lifecycle } = makeLifecycle();
    expect(await commitPmappRestore(PENDING, port, lifecycle)).toEqual({ kind: 'ok' });
    expect(port.restorePmapp).toHaveBeenCalledWith(PENDING.path, DIGEST);
    expect(gate).toMatchObject({ engaged: false, suspended: false });
  });

  it('blocks without restoring while a body save is pending', async () => {
    const pendingBodySaves = new Map([['p:n', {}]]);
    const port = makePort();
    const { gate, lifecycle } = makeLifecycle({ hasPendingWrites: () => pendingBodySaves.size > 0 });
    expect((await commitPmappRestore(PENDING, port, lifecycle)).kind).toBe('blocked-pending-writes');
    expect(port.restorePmapp).not.toHaveBeenCalled();
    expect(gate.engaged).toBe(false);
  });

  it('blocks while another project has an unsettled command queue', async () => {
    const block = deferred<void>();
    const queue = new CommandQueueOrchestrator(async (cmd) => { await block.promise; return applied(cmd); });
    const edit = queue.dispatchCommand(command(PROJECT_B));
    const port = makePort();
    const { lifecycle } = makeLifecycle({ hasPendingWrites: () => !queue.areAllQueuesSettled() });
    expect((await commitPmappRestore(PENDING, port, lifecycle)).kind).toBe('blocked-pending-writes');
    expect(port.restorePmapp).not.toHaveBeenCalled();
    block.resolve();
    await edit;
    expect(queue.areAllQueuesSettled()).toBe(true);
  });

  it('cancels scheduled view-state timers and drains in-flight writes before restoring', async () => {
    vi.useFakeTimers();
    try {
      const write = deferred<PutViewStateResult>();
      const put = vi.fn(() => write.promise);
      const port: InteractionStatePort = { getViewState: vi.fn(), putViewState: put };
      const coalescer = new ViewStateCoalescer(port, 250);
      coalescer.setSnapshot(snapshot(1));
      coalescer.submitPatch(PROJECT_A, 'outline', { scale: 2 });
      void coalescer.flush(PROJECT_A, 'outline');
      coalescer.submitPatch(PROJECT_A, 'outline', { scale: 3 });
      const order: string[] = [];
      const backup = makePort(async () => { order.push('restore'); });
      const { lifecycle } = makeLifecycle({
        suspendViewState: () => coalescer.suspend(),
        discardViewState: () => coalescer.discardState(),
        resumeViewState: () => coalescer.resume(),
      });
      const commit = commitPmappRestore(PENDING, backup, lifecycle);
      await vi.advanceTimersByTimeAsync(1000);
      expect(backup.restorePmapp).not.toHaveBeenCalled();
      order.push('drained');
      write.resolve({ kind: 'Applied', snapshot: snapshot(2) });
      expect((await commit).kind).toBe('ok');
      expect(order).toEqual(['drained', 'restore']);
      expect(put).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits for an older overlapping same-key flush and suppresses its stale-base rebase', async () => {
    const first = deferred<PutViewStateResult>();
    const second = deferred<PutViewStateResult>();
    const put = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const coalescer = new ViewStateCoalescer({ getViewState: vi.fn(), putViewState: put }, 250);
    coalescer.setSnapshot(snapshot(1));
    coalescer.submitPatch(PROJECT_A, 'outline', { scale: 2 });
    const older = coalescer.flush(PROJECT_A, 'outline');
    coalescer.submitPatch(PROJECT_A, 'outline', { scale: 3 });
    const newer = coalescer.flush(PROJECT_A, 'outline');
    second.resolve({ kind: 'Applied', snapshot: snapshot(2) });
    await newer;

    const backup = makePort();
    const { lifecycle } = makeLifecycle({
      suspendViewState: () => coalescer.suspend(),
      discardViewState: () => coalescer.discardState(),
      resumeViewState: () => coalescer.resume(),
    });
    let settled = false;
    const commit = commitPmappRestore(PENDING, backup, lifecycle).then((outcome) => { settled = true; return outcome; });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    expect(backup.restorePmapp).not.toHaveBeenCalled();

    first.resolve({ kind: 'StaleBase', snapshot: snapshot(5) });
    await older;
    expect((await commit).kind).toBe('ok');
    expect(backup.restorePmapp).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledTimes(2);
    expect(coalescer.getSnapshot(PROJECT_A, 'outline')).toBeUndefined();
  });

  it('never replays a superseded flush over the newer committed edit after a native refusal', async () => {
    vi.useFakeTimers();
    try {
      const first = deferred<PutViewStateResult>();
      const second = deferred<PutViewStateResult>();
      const put = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
      const coalescer = new ViewStateCoalescer({ getViewState: vi.fn(), putViewState: put }, 250);
      coalescer.setSnapshot(snapshot(1));
      coalescer.submitPatch(PROJECT_A, 'outline', { scale: 2 });
      const older = coalescer.flush(PROJECT_A, 'outline');
      coalescer.submitPatch(PROJECT_A, 'outline', { scale: 3 });
      const newer = coalescer.flush(PROJECT_A, 'outline');
      second.resolve({
        kind: 'Applied',
        snapshot: createViewStateSnapshot({ projectId: PROJECT_A, viewId: 'outline', viewStateRevision: 2, fields: { scale: 3 } }),
      });
      await newer;

      const backup = makePort(async () => { throw { code: 'INVALID_REQUEST' }; });
      const { gate, lifecycle } = makeLifecycle({
        suspendViewState: () => coalescer.suspend(),
        discardViewState: () => coalescer.discardState(),
        resumeViewState: () => coalescer.resume(),
      });
      let settled = false;
      const commit = commitPmappRestore(PENDING, backup, lifecycle).then((outcome) => { settled = true; return outcome; });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);

      // The older flush comes back stale with the newer, already-committed snapshot.
      first.resolve({
        kind: 'StaleBase',
        snapshot: createViewStateSnapshot({ projectId: PROJECT_A, viewId: 'outline', viewStateRevision: 2, fields: { scale: 3 } }),
      });
      await older;
      const outcome = await commit;
      expect(outcome).toMatchObject({ kind: 'restore-failed', invalidateConfirmation: true });
      expect(gate).toMatchObject({ engaged: false, suspended: false });
      expect(coalescer.getSnapshot(PROJECT_A, 'outline')?.fields.scale).toBe(3);

      // Resuming must not resurrect the superseded `scale: 2` over the committed value.
      await vi.advanceTimersByTimeAsync(1000);
      expect(put).toHaveBeenCalledTimes(2);
      expect(coalescer.getSnapshot(PROJECT_A, 'outline')?.fields.scale).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('still replays a non-superseded field of the older flush after a native refusal', async () => {
    vi.useFakeTimers();
    try {
      const first = deferred<PutViewStateResult>();
      const second = deferred<PutViewStateResult>();
      const retry = deferred<PutViewStateResult>();
      const put = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockReturnValueOnce(retry.promise);
      const coalescer = new ViewStateCoalescer({ getViewState: vi.fn(), putViewState: put }, 250);
      coalescer.setSnapshot(snapshot(1));
      // `panX` is submitted by the older edit only; `scale` is superseded by the newer.
      coalescer.submitPatch(PROJECT_A, 'outline', { scale: 2, panX: 10 });
      const older = coalescer.flush(PROJECT_A, 'outline');
      coalescer.submitPatch(PROJECT_A, 'outline', { scale: 3 });
      const newer = coalescer.flush(PROJECT_A, 'outline');
      second.resolve({
        kind: 'Applied',
        snapshot: createViewStateSnapshot({ projectId: PROJECT_A, viewId: 'outline', viewStateRevision: 2, fields: { scale: 3 } }),
      });
      await newer;

      const backup = makePort(async () => { throw { code: 'INVALID_REQUEST' }; });
      const { lifecycle } = makeLifecycle({
        suspendViewState: () => coalescer.suspend(),
        discardViewState: () => coalescer.discardState(),
        resumeViewState: () => coalescer.resume(),
      });
      const commit = commitPmappRestore(PENDING, backup, lifecycle);
      await vi.advanceTimersByTimeAsync(0);
      first.resolve({
        kind: 'StaleBase',
        snapshot: createViewStateSnapshot({ projectId: PROJECT_A, viewId: 'outline', viewStateRevision: 2, fields: { scale: 3 } }),
      });
      await older;
      expect((await commit).kind).toBe('restore-failed');
      // Only the field the newer edit never touched survives the refusal.
      expect(coalescer.getSnapshot(PROJECT_A, 'outline')?.fields).toMatchObject({ scale: 3, panX: 10 });

      await vi.advanceTimersByTimeAsync(1000);
      expect(put).toHaveBeenCalledTimes(3);
      expect(put.mock.calls[2]?.[3]).toEqual({ panX: 10 });
      retry.resolve({
        kind: 'Applied',
        snapshot: createViewStateSnapshot({ projectId: PROJECT_A, viewId: 'outline', viewStateRevision: 3, fields: { scale: 3, panX: 10 } }),
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(coalescer.getSnapshot(PROJECT_A, 'outline')?.fields).toMatchObject({ scale: 3, panX: 10 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the gate held and retries only the reload after a failed revision adoption', async () => {
    const block = deferred<void>();
    const queue = new CommandQueueOrchestrator(async (cmd) => { await block.promise; return applied(cmd); });
    const port = makePort();
    const { gate, lifecycle } = makeLifecycle({
      onRestored: async () => {
        if (!queue.resetRevisionsAfterRestore([{ id: PROJECT_A, revision: 7 }])) throw new Error('adoption failed');
      },
    });
    const outcome = commitPmappRestore(PENDING, port, lifecycle);
    const stuck = queue.dispatchCommand(command(PROJECT_B)); // in flight when the reload runs
    expect((await outcome).kind).toBe('reload-failed');
    expect(gate).toMatchObject({ engaged: true, suspended: true });
    expect((await retryPmappPostRestoreReload(lifecycle)).kind).toBe('reload-failed');
    expect(gate.engaged).toBe(true);

    block.resolve();
    await stuck;
    expect(await retryPmappPostRestoreReload(lifecycle)).toEqual({ kind: 'ok' });
    expect(gate).toMatchObject({ engaged: false, suspended: false });
    expect(port.restorePmapp).toHaveBeenCalledTimes(1);
  });

  it('keeps the gate held with sanitized copy when native recovery is required', async () => {
    const port = makePort(async () => { throw { code: 'RESTORE_RECOVERY_REQUIRED', message: 'internal detail' }; });
    const { gate, lifecycle } = makeLifecycle();
    const outcome = await commitPmappRestore(PENDING, port, lifecycle);
    expect(outcome).toEqual({
      kind: 'restore-failed', recoveryRequired: true, invalidateConfirmation: true,
      message: formatPmappRestoreError({ code: 'RESTORE_RECOVERY_REQUIRED' }),
    });
    expect(gate.engaged).toBe(true);
  });

  it('releases the gate after an ordinary native refusal', async () => {
    const port = makePort(async () => { throw { code: 'INTEGRITY_FAILED' }; });
    const { gate, lifecycle } = makeLifecycle();
    expect(await commitPmappRestore(PENDING, port, lifecycle)).toMatchObject({ kind: 'restore-failed', recoveryRequired: false });
    expect(gate).toMatchObject({ engaged: false, suspended: false });
  });

  it('invalidates the confirmation only for stale or corrupted archives', async () => {
    for (const [code, invalidateConfirmation] of [
      ['INVALID_REQUEST', true], ['INTEGRITY_FAILED', true], ['STORAGE_FULL', false],
    ] as const) {
      const port = makePort(async () => { throw { code }; });
      const { lifecycle } = makeLifecycle();
      expect(await commitPmappRestore(PENDING, port, lifecycle)).toMatchObject({
        kind: 'restore-failed', recoveryRequired: false, invalidateConfirmation,
      });
    }
    const recovery = makePort(async () => { throw { code: 'RESTORE_RECOVERY_REQUIRED' }; });
    expect(await commitPmappRestore(PENDING, recovery, makeLifecycle().lifecycle))
      .toMatchObject({ kind: 'restore-failed', recoveryRequired: true, invalidateConfirmation: true });
  });

  it('keeps a queued view-state edit and its snapshot when the restore is refused', async () => {
    vi.useFakeTimers();
    try {
      const put = vi.fn(async (): Promise<PutViewStateResult> => ({ kind: 'Applied', snapshot: snapshot(2) }));
      const coalescer = new ViewStateCoalescer({ getViewState: vi.fn(), putViewState: put }, 250);
      coalescer.setSnapshot(snapshot(1));
      coalescer.submitPatch(PROJECT_A, 'outline', { scale: 2 });

      const port = makePort(async () => { throw { code: 'INVALID_REQUEST' }; });
      const { lifecycle } = makeLifecycle({
        suspendViewState: () => coalescer.suspend(),
        discardViewState: () => coalescer.discardState(),
        resumeViewState: () => coalescer.resume(),
      });
      expect(await commitPmappRestore(PENDING, port, lifecycle)).toMatchObject({ kind: 'restore-failed' });
      // The refused restore left the database unchanged: the edit is still queued ...
      expect(put).not.toHaveBeenCalled();
      expect(coalescer.getSnapshot(PROJECT_A, 'outline')?.fields.scale).toBe(2);

      // ... and resuming persists it against that unchanged database.
      await vi.advanceTimersByTimeAsync(1000);
      expect(put).toHaveBeenCalledTimes(1);
      expect(put).toHaveBeenCalledWith(PROJECT_A, 'outline', 1, { scale: 2 });
      expect(coalescer.getSnapshot(PROJECT_A, 'outline')).toEqual(snapshot(2));
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats a cleanup failure as an applied restore with a sanitized warning', async () => {
    const port = makePort(async () => { throw { code: 'RESTORE_CLEANUP_FAILED', message: 'C:\\secret\\pmapp.sqlite.prior' }; });
    const discard = vi.fn();
    const onRestored = vi.fn(async () => undefined);
    const { gate, lifecycle } = makeLifecycle({ discardViewState: discard, onRestored });
    const outcome = await commitPmappRestore(PENDING, port, lifecycle);
    expect(outcome).toEqual({ kind: 'ok', warning: 'The previous local backup file could not be removed.' });
    expect(discard).toHaveBeenCalledOnce();
    expect(onRestored).toHaveBeenCalledOnce();
    expect(gate).toMatchObject({ engaged: false, suspended: false });
    expect(port.restorePmapp).toHaveBeenCalledOnce();
  });

  it('keeps the cleanup warning when the post-restore reload must be retried', async () => {
    const port = makePort(async () => { throw { code: 'RESTORE_CLEANUP_FAILED' }; });
    let attempt = 0;
    const { lifecycle } = makeLifecycle({
      onRestored: async () => {
        attempt += 1;
        if (attempt === 1) throw new Error('reload failed');
      },
    });
    expect(await commitPmappRestore(PENDING, port, lifecycle)).toEqual({
      kind: 'reload-failed', message: expect.stringContaining('could not reload it'),
      warning: 'The previous local backup file could not be removed.',
    });
    expect(await retryPmappPostRestoreReload(lifecycle, 'The previous local backup file could not be removed.'))
      .toEqual({ kind: 'ok', warning: 'The previous local backup file could not be removed.' });
  });

  it('discards pre-restore view state only after the swap succeeds', async () => {
    const put = vi.fn(async (): Promise<PutViewStateResult> => ({ kind: 'Applied', snapshot: snapshot(2) }));
    const coalescer = new ViewStateCoalescer({ getViewState: vi.fn(), putViewState: put }, 250);
    coalescer.setSnapshot(snapshot(1));
    coalescer.submitPatch(PROJECT_A, 'outline', { scale: 2 });
    const discard = vi.fn(() => coalescer.discardState());
    const resume = vi.fn(() => coalescer.resume());
    const { lifecycle } = makeLifecycle({
      suspendViewState: () => coalescer.suspend(), discardViewState: discard, resumeViewState: resume,
    });
    expect(await commitPmappRestore(PENDING, makePort(), lifecycle)).toEqual({ kind: 'ok' });
    expect(discard).toHaveBeenCalledOnce();
    expect(coalescer.getSnapshot(PROJECT_A, 'outline')).toBeUndefined();
    expect(put).not.toHaveBeenCalled();
  });
});

// ── createPmappRestoreController (FP-7f91860f restore gate) ────────────────

const OTHER_RAW = Object.freeze({ ...RAW, projectCount: 5, exportedAt: '2027-01-02T03:04:05Z', confirmationDigest: 'd'.repeat(64) });
type ControllerOptions = Readonly<{
  restore?: PmappBackupPort['restorePmapp'];
  pick?: PmappBackupPort['pickPmappFile'];
  inspect?: PmappBackupPort['inspectPmapp'];
  onRestored?: PmappRestoreLifecycle['onRestored'];
}>;

function makeController(options: ControllerOptions = {}) {
  const port = {
    pickPmappFile: vi.fn(options.pick ?? (async () => PENDING.path)),
    inspectPmapp: vi.fn(options.inspect ?? (async () => RAW)),
    restorePmapp: vi.fn(options.restore ?? (async () => undefined)),
  };
  const { gate, lifecycle } = makeLifecycle(options.onRestored ? { onRestored: options.onRestored } : {});
  const box = { state: { kind: 'idle' } as PmappRestoreState };
  const transitions: string[] = [];
  const status: string[] = [];
  const recovered: string[] = [];
  const controller = createPmappRestoreController({
    port, lifecycle: () => lifecycle, isMutationGated: () => gate.engaged,
    onStateChange: (next) => { box.state = next; transitions.push(next.kind); },
    onStatusMessage: (message) => status.push(message),
    onRecoveryRequired: (message) => recovered.push(message),
  });
  return { controller, port, gate, box, transitions, status, recovered };
}

async function inspected(options: ControllerOptions = {}) {
  const harness = makeController(options);
  await harness.controller.inspectPath(PENDING.path);
  expect(harness.box.state).toMatchObject({ kind: 'confirming' });
  return harness;
}

describe('createPmappRestoreController', () => {
  it('ignores overlapping inspections while the native picker is open', async () => {
    const picker = deferred<string | null>();
    const harness = makeController({ pick: () => picker.promise });
    const first = harness.controller.pickAndInspect();
    const second = harness.controller.pickAndInspect();
    await harness.controller.inspectPath(PENDING.path);
    expect(harness.port.pickPmappFile).toHaveBeenCalledOnce();
    expect(harness.port.inspectPmapp).not.toHaveBeenCalled();

    picker.resolve(PENDING.path);
    await Promise.all([first, second]);
    expect(harness.port.inspectPmapp).toHaveBeenCalledOnce();
    expect(harness.box.state).toMatchObject({ kind: 'confirming', pending: { fileName: 'team.pmapp' } });
  });

  it('reports a picker failure and stays idle', async () => {
    const harness = makeController({ pick: async () => { throw new Error('no dialog'); } });
    await harness.controller.pickAndInspect();
    expect(harness.box.state).toEqual({ kind: 'idle' });
    expect(harness.status).toEqual(['The backup file picker could not be opened.']);
  });

  it('returns to idle with a message when the archive is refused', async () => {
    const harness = makeController({ inspect: async () => { throw { code: 'INTEGRITY_FAILED' }; } });
    await harness.controller.inspectPath(PENDING.path);
    expect(harness.box.state).toEqual({ kind: 'idle' });
    expect(harness.status).toEqual([`Backup not restored: ${formatPmappRestoreError({ code: 'INTEGRITY_FAILED' })}`]);
  });

  it('restores on confirmation and reports the restored file', async () => {
    const harness = await inspected();
    await harness.controller.confirm();
    expect(harness.port.restorePmapp).toHaveBeenCalledWith(PENDING.path, DIGEST);
    expect(harness.box.state).toEqual({ kind: 'idle' });
    expect(harness.status).toEqual(['Backup “team.pmapp” restored.']);
    expect(harness.gate).toMatchObject({ engaged: false, suspended: false, discarded: 1 });
    // Nothing is committed from an idle controller.
    await harness.controller.confirm();
    expect(harness.port.restorePmapp).toHaveBeenCalledOnce();
  });

  it('keeps the modal open with sanitized copy on a non-invalidating refusal', async () => {
    const harness = makeController({ restore: async () => { throw { code: 'STORAGE_FULL' }; } });
    await harness.controller.inspectPath(PENDING.path);
    await harness.controller.confirm();
    expect(harness.box.state).toMatchObject({ kind: 'confirming', error: formatPmappRestoreError({ code: 'STORAGE_FULL' }) });
    expect(harness.gate.engaged).toBe(false);
  });

  it('closes on a recovery-required swap failure and ignores every later request', async () => {
    const harness = await inspected({ restore: async () => { throw { code: 'RESTORE_RECOVERY_REQUIRED' }; } });
    await harness.controller.confirm();
    const cause = formatPmappRestoreError({ code: 'RESTORE_RECOVERY_REQUIRED' });
    expect(harness.recovered).toEqual([cause]);
    expect(harness.box.state).toEqual({ kind: 'idle' });
    // The gate stays engaged for the rest of the session.
    expect(harness.gate.engaged).toBe(true);

    await harness.controller.pickAndInspect();
    expect(harness.port.pickPmappFile).not.toHaveBeenCalled();
    await harness.controller.inspectPath(PENDING.path);
    expect(harness.port.inspectPmapp).toHaveBeenCalledOnce();
    await harness.controller.confirm();
    expect(harness.port.restorePmapp).toHaveBeenCalledOnce();
    expect(harness.box.state).toEqual({ kind: 'idle' });
  });

  it('invalidates a stale confirmation when the archive was replaced before commit', async () => {
    let replaced = false;
    const harness = makeController({
      inspect: async () => (replaced ? OTHER_RAW : RAW),
      restore: async () => { if (replaced) throw { code: 'INVALID_REQUEST' }; },
    });
    await harness.controller.inspectPath(PENDING.path);
    expect(harness.box.state).toMatchObject({ kind: 'confirming', pending: { inspection: { confirmationDigest: DIGEST } } });

    replaced = true;
    await harness.controller.confirm();
    // The stale confirmation is gone, so digest-bound metadata is never re-shown.
    expect(harness.box.state).toEqual({ kind: 'idle' });
    expect(harness.status).toEqual([`Backup not restored: ${formatPmappRestoreError({ code: 'INVALID_REQUEST' })}`]);
    expect(harness.gate).toMatchObject({ engaged: false, suspended: false, discarded: 0 });

    // Re-inspecting surfaces the replacement archive and needs its own approval.
    await harness.controller.inspectPath(PENDING.path);
    expect(harness.box.state).toMatchObject({
      kind: 'confirming', pending: { inspection: { projectCount: 5, confirmationDigest: 'd'.repeat(64) } },
    });
    expect(harness.transitions.at(-1)).toBe('confirming');
    await harness.controller.confirm();
    expect(harness.port.restorePmapp).toHaveBeenLastCalledWith(PENDING.path, 'd'.repeat(64));
    expect(harness.box.state).toEqual({ kind: 'idle' });
  });

  it('retries only the reload after a swapped store failed to reload', async () => {
    const reload = deferred<void>();
    let attempt = 0;
    const harness = await inspected({
      onRestored: async () => {
        attempt += 1;
        if (attempt === 1) throw new Error('reload failed');
        await reload.promise;
      },
    });
    await harness.controller.confirm();
    expect(harness.box.state).toMatchObject({ kind: 'reload-failed' });
    expect(harness.port.restorePmapp).toHaveBeenCalledOnce();
    expect(harness.gate.engaged).toBe(true);

    const retrying = harness.controller.retryReload();
    await vi.waitFor(() => expect(attempt).toBe(2));
    expect(harness.box.state).toMatchObject({ kind: 'reload-failed' });
    reload.resolve();
    await retrying;
    expect(harness.box.state).toEqual({ kind: 'idle' });
    expect(harness.status).toEqual(['Backup “team.pmapp” restored.']);
    expect(harness.gate).toMatchObject({ engaged: false, suspended: false });
    expect(harness.transitions.at(-2)).toBe('reload-failed');
    expect(harness.port.restorePmapp).toHaveBeenCalledOnce();
  });

  it('surfaces the restored filename and the cleanup warning after a cleanup failure', async () => {
    const harness = await inspected({ restore: async () => { throw { code: 'RESTORE_CLEANUP_FAILED' }; } });
    await harness.controller.confirm();
    expect(harness.box.state).toEqual({ kind: 'idle' });
    expect(harness.status).toEqual([
      'Backup “team.pmapp” restored. The previous local backup file could not be removed.',
    ]);
    expect(harness.gate).toMatchObject({ engaged: false, suspended: false });
    expect(harness.port.restorePmapp).toHaveBeenCalledOnce();
  });

  it('preserves the cleanup warning across a reload retry', async () => {
    let attempt = 0;
    const harness = await inspected({
      restore: async () => { throw { code: 'RESTORE_CLEANUP_FAILED' }; },
      onRestored: async () => {
        attempt += 1;
        if (attempt === 1) throw new Error('reload failed');
      },
    });
    await harness.controller.confirm();
    expect(harness.box.state).toMatchObject({
      kind: 'reload-failed', warning: 'The previous local backup file could not be removed.',
    });
    expect(harness.status).toEqual([]);
    expect(harness.gate.engaged).toBe(true);

    await harness.controller.retryReload();
    expect(harness.box.state).toEqual({ kind: 'idle' });
    expect(harness.status).toEqual([
      'Backup “team.pmapp” restored. The previous local backup file could not be removed.',
    ]);
    expect(harness.gate).toMatchObject({ engaged: false, suspended: false });
    expect(harness.port.restorePmapp).toHaveBeenCalledOnce();
  });
});

// ── PmappRestoreDialogView (moved from pmapp-restore-dialog.spec.ts) ────────

const inspection = validatePmappInspection({
  formatVersion: 1, projectId: '0198a000-0000-7000-8000-000000000002', projectCount: 3, schemaVersion: 21,
  currentSchemaVersion: 21, exportedAt: '2026-12-13T08:30:00.000Z', contentSha256: 'a'.repeat(64),
  confirmationDigest: 'b'.repeat(64), integrityVerified: true,
});

type Props = Record<string, unknown> & { children?: ReactNode };

function props(overrides: Partial<PmappRestoreDialogProps> = {}): PmappRestoreDialogProps {
  return {
    mode: 'confirm', fileName: 'team.pmapp', inspection, error: null, busy: false,
    onConfirm: vi.fn(), onCancel: vi.fn(), onRetryReload: vi.fn(), onReloadWindow: vi.fn(), ...overrides,
  };
}

function find(node: ReactNode, predicate: (p: Props) => boolean): ReactElement<Props> | null {
  if (Array.isArray(node)) {
    for (const child of node) { const hit = find(child, predicate); if (hit) return hit; }
    return null;
  }
  if (!isValidElement<Props>(node)) return null;
  if (predicate(node.props)) return node;
  return find(node.props.children, predicate);
}
const byTestId = (tree: ReactElement, id: string) => find(tree, (p) => p['data-testid'] === id);
const dialogOf = (tree: ReactElement) => find(tree, (p) => p.role === 'dialog')!;
const escape = () => ({ key: 'Escape', preventDefault: vi.fn(), stopPropagation: vi.fn() });
const text = (tree: ReactElement, id: string) => renderToString(byTestId(tree, id)!).replace(/<[^>]+>|<!-- -->/g, '');

describe('PmappRestoreDialogView — confirmation', () => {
  it('renders project count, schema version, UTC export time and verified integrity', () => {
    const tree = PmappRestoreDialogView(props());
    const html = renderToString(tree);
    expect(html).toContain('Restore backup archive?');
    expect(html).toContain('team.pmapp');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(text(tree, 'pmapp-restore-project-count')).toBe('3 projects');
    expect(text(tree, 'pmapp-restore-schema-version')).toBe('v21 — matches this app');
    expect(renderToString(byTestId(tree, 'pmapp-restore-exported-at')!)).toContain('<time dateTime="2026-12-13T08:30:00.000Z">2026-12-13 08:30:00 UTC</time>');
    expect(text(tree, 'pmapp-restore-integrity')).toBe('Verified');
    expect(byTestId(tree, 'pmapp-restore-error')).toBeNull();
  });

  it('explains a compatible older-schema upgrade', () => {
    const tree = PmappRestoreDialogView(props({ inspection: { ...inspection, schemaVersion: 20, projectCount: 1 } }));
    expect(text(tree, 'pmapp-restore-schema-version')).toBe('v20 — compatible; it will be upgraded to v21');
    expect(text(tree, 'pmapp-restore-project-count')).toBe('1 project');
  });

  it('renders sanitized errors inline as an alert', () => {
    const message = formatPmappRestoreError({ code: 'RESTORE_RECOVERY_REQUIRED' });
    const tree = PmappRestoreDialogView(props({ error: message }));
    const alert = byTestId(tree, 'pmapp-restore-error')!;
    expect(alert.props.role).toBe('alert');
    expect(text(tree, 'pmapp-restore-error')).toBe(message);
  });

  it('confirms, cancels and closes on Escape when idle', () => {
    const p = props();
    const tree = PmappRestoreDialogView(p);
    (byTestId(tree, 'pmapp-restore-confirm')!.props.onClick as () => void)();
    (byTestId(tree, 'pmapp-restore-cancel')!.props.onClick as () => void)();
    (dialogOf(tree).props.onKeyDown as (e: unknown) => void)(escape());
    expect(p.onConfirm).toHaveBeenCalledOnce();
    expect(p.onCancel).toHaveBeenCalledTimes(2);
  });

  it('disables both actions and ignores Escape while restoring', () => {
    const p = props({ busy: true });
    const tree = PmappRestoreDialogView(p);
    expect(byTestId(tree, 'pmapp-restore-confirm')!.props.disabled).toBe(true);
    expect(byTestId(tree, 'pmapp-restore-cancel')!.props.disabled).toBe(true);
    (dialogOf(tree).props.onKeyDown as (e: unknown) => void)(escape());
    expect(p.onCancel).not.toHaveBeenCalled();
  });
});

describe('PmappRestoreDialogView — reload-failed recovery', () => {
  it('offers only non-destructive reload actions and ignores Escape', () => {
    const p = props({ mode: 'reload-failed', error: 'The backup was restored, but the app could not reload it.' });
    const tree = PmappRestoreDialogView(p);
    const html = renderToString(tree);
    expect(html).toContain('Backup restored — reload required');
    expect(html).toContain('already restored');
    expect(byTestId(tree, 'pmapp-restore-confirm')).toBeNull();
    expect(byTestId(tree, 'pmapp-restore-cancel')).toBeNull();
    expect(byTestId(tree, 'pmapp-restore-project-count')).toBeNull();
    expect(byTestId(tree, 'pmapp-restore-error')!.props.role).toBe('alert');
    (byTestId(tree, 'pmapp-restore-retry-reload')!.props.onClick as () => void)();
    (byTestId(tree, 'pmapp-restore-reload-window')!.props.onClick as () => void)();
    (dialogOf(tree).props.onKeyDown as (e: unknown) => void)(escape());
    expect(p.onRetryReload).toHaveBeenCalledOnce();
    expect(p.onReloadWindow).toHaveBeenCalledOnce();
    expect(p.onCancel).not.toHaveBeenCalled();
    expect(p.onConfirm).not.toHaveBeenCalled();
  });
});

// ── Restore gate regression suites (FP-7f91860f) ──────────────────────────────

function rejection(cmd: ProductCommand, code: ProductCommandRejected['code']): ProductCommandRejected {
  return Object.freeze({ type: 'ProductCommandRejected', protocolVersion: PROTOCOL_VERSION, commandId: cmd.commandId, projectId: cmd.projectId, code });
}
const storageNotReady = (cmd: ProductCommand) => ({
  type: 'CommandDispatched', commandId: cmd.commandId, projectId: cmd.projectId, result: rejection(cmd, 'STORAGE_NOT_READY'),
});

describe('STORAGE_NOT_READY copy', () => {
  it('explains the restore in progress and that the edit was not applied', () => {
    const feedback = formatCommandRejection(rejection(command(PROJECT_A), 'STORAGE_NOT_READY'));
    expect(feedback).toEqual({ cause: 'A backup restore is in progress.', resultingState: 'The edit was not applied; try again when the restore finishes.' });
  });
});

describe('CommandQueueOrchestrator restore admission gate', () => {
  it('refuses an ordinary edit before admission and preserves an existing failed head', async () => {
    const gate = { engaged: false };
    const dispatch = vi.fn(async (cmd: ProductCommand) => rejection(cmd, 'REVISION_CONFLICT'));
    const queue = new CommandQueueOrchestrator(dispatch, undefined, () => gate.engaged);
    const failed = command(PROJECT_A);
    await queue.dispatchCommand(failed);
    const failedCause = queue.queueBlockingCause(PROJECT_A);
    expect(failedCause).not.toBeNull();
    expect(queue.isQueueSettled(PROJECT_A)).toBe(false);

    gate.engaged = true;
    const gated = command(PROJECT_A, 2);
    expect(await queue.dispatchCommand(gated)).toEqual(storageNotReady(gated));
    queue.retryCommand(PROJECT_A);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(queue.queueBlockingCause(PROJECT_A)).toBe(failedCause);
    expect(queue.isQueueSettled(PROJECT_A)).toBe(false);
  });

  it('refuses ordinary and grouped edits during the post-swap reload, then accepts them', async () => {
    const dispatch = vi.fn(async (cmd: ProductCommand) => applied(cmd));
    const batchDispatch = vi.fn(async (cmds: readonly ProductCommand[]) => cmds.map(applied));
    const reload = deferred<void>();
    const reached = deferred<void>();
    const port = makePort();
    let queue!: CommandQueueOrchestrator;
    const { gate, lifecycle } = makeLifecycle({
      onRestored: async () => {
        expect(queue.resetRevisionsAfterRestore([{ id: PROJECT_A, revision: 7 }])).toBe(true);
        reached.resolve();
        await reload.promise;
      },
    });
    queue = new CommandQueueOrchestrator(dispatch, batchDispatch, () => gate.engaged);
    const commit = commitPmappRestore(PENDING, port, lifecycle);
    await reached.promise;
    expect(gate.engaged).toBe(true);
    const [first, second] = [command(PROJECT_A, 7), command(PROJECT_A, 8)];
    expect(await queue.dispatchBatch([first, second])).toEqual([storageNotReady(first)]);
    const single = command(PROJECT_A, 7);
    expect(await queue.dispatchCommand(single)).toEqual(storageNotReady(single));
    expect(batchDispatch).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(queue.areAllQueuesSettled()).toBe(true);

    reload.resolve();
    expect(await commit).toEqual({ kind: 'ok' });
    const edit = command(PROJECT_A, 7);
    expect(await queue.dispatchCommand(edit)).toMatchObject({ type: 'CommandDispatched', result: { type: 'ProductCommandApplied' } });
    const grouped = await queue.dispatchBatch([command(PROJECT_A, 8), command(PROJECT_A, 9)]);
    expect(grouped.map((outcome) => outcome.result.type)).toEqual(['ProductCommandApplied', 'ProductCommandApplied']);
    expect(queue.areAllQueuesSettled()).toBe(true);
  });

  it('returns a typed batch-dispatcher backstop refusal without poisoning the project', async () => {
    const gate = { engaged: true };
    const batchDispatch = vi.fn(async (cmds: readonly ProductCommand[]) => gate.engaged
      ? [Object.freeze({ type: 'ProductCommandRejected' as const, protocolVersion: PROTOCOL_VERSION, commandId: cmds[0].commandId, projectId: cmds[0].projectId, code: 'STORAGE_NOT_READY' as const })]
      : cmds.map(applied));
    const queue = new CommandQueueOrchestrator(async (cmd) => applied(cmd), batchDispatch);
    const outcome = await queue.dispatchBatch([command(PROJECT_A), command(PROJECT_A, 2)]);
    expect(outcome).toHaveLength(1);
    expect(outcome[0].result).toMatchObject({ type: 'ProductCommandRejected', code: 'STORAGE_NOT_READY' });
    expect(queue.isQueueSettled(PROJECT_A)).toBe(true);
    expect(queue.queueBlockingCause(PROJECT_A)).toBeNull();

    gate.engaged = false;
    const grouped = await queue.dispatchBatch([command(PROJECT_A), command(PROJECT_A, 2)]);
    expect(grouped.map((result) => result.result.type)).toEqual(['ProductCommandApplied', 'ProductCommandApplied']);
    expect(await queue.dispatchCommand(command(PROJECT_A, 3))).toMatchObject({ result: { type: 'ProductCommandApplied' } });
  });
});

describe('handlePmappDialogKeyDown focus containment', () => {
  type Fake = { focus: ReturnType<typeof vi.fn> };
  function fakeDialog(enabled: number) {
    const buttons: Fake[] = Array.from({ length: enabled }, () => ({ focus: vi.fn() }));
    const dialog = {
      focus: vi.fn(),
      querySelectorAll: () => buttons,
      contains: (node: unknown) => node === dialog || buttons.includes(node as Fake),
    };
    return { dialog, buttons, el: dialog as unknown as HTMLElement, at: (i: number) => buttons[i] as unknown as Element };
  }
  const key = (k: string, shiftKey = false) => ({ key: k, shiftKey, preventDefault: vi.fn(), stopPropagation: vi.fn() });

  for (const mode of ['confirm', 'reload-failed'] as const) {
    const canCancelIdle = mode === 'confirm';
    it(`${mode}: idle Tab/Shift+Tab wrap between the two actions and pull outside focus back`, () => {
      const { buttons, el, at } = fakeDialog(2);
      const cancel = vi.fn();
      const tabFromLast = key('Tab');
      handlePmappDialogKeyDown(tabFromLast, el, canCancelIdle, cancel, at(1));
      expect(tabFromLast.preventDefault).toHaveBeenCalled();
      expect(buttons[0].focus).toHaveBeenCalledOnce();
      const shiftFromFirst = key('Tab', true);
      handlePmappDialogKeyDown(shiftFromFirst, el, canCancelIdle, cancel, at(0));
      expect(buttons[1].focus).toHaveBeenCalledOnce();
      const tabFromFirst = key('Tab');
      handlePmappDialogKeyDown(tabFromFirst, el, canCancelIdle, cancel, at(0));
      expect(tabFromFirst.preventDefault).not.toHaveBeenCalled();
      handlePmappDialogKeyDown(key('Tab'), el, canCancelIdle, cancel, { } as Element);
      expect(buttons[0].focus).toHaveBeenCalledTimes(2);
      handlePmappDialogKeyDown(key('Tab', true), el, canCancelIdle, cancel, el);
      expect(buttons[1].focus).toHaveBeenCalledTimes(2);
      const esc = key('Escape');
      handlePmappDialogKeyDown(esc, el, canCancelIdle, cancel, at(0));
      expect(esc.preventDefault).toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledTimes(canCancelIdle ? 1 : 0);
    });

    it(`${mode}: busy with every control disabled keeps focus on the dialog and never cancels`, () => {
      const { dialog, el } = fakeDialog(0);
      const cancel = vi.fn();
      for (const event of [key('Tab'), key('Tab', true)]) {
        handlePmappDialogKeyDown(event, el, false, cancel, el);
        expect(event.preventDefault).toHaveBeenCalled();
        expect(event.stopPropagation).toHaveBeenCalled();
      }
      expect(dialog.focus).toHaveBeenCalledTimes(2);
      handlePmappDialogKeyDown(key('Escape'), el, false, cancel, el);
      expect(cancel).not.toHaveBeenCalled();
    });
  }
});

/** Minimal stateful React-hook harness: re-run `render()` to observe state set since the last render. */
function createHookRuntime() {
  const states: unknown[] = [];
  const refs: { current: unknown }[] = [];
  const effects: { deps?: readonly unknown[]; cleanup?: void | (() => void) }[] = [];
  let si = 0, ri = 0, ei = 0;
  let pending: (() => void)[] = [];
  const changed = (a?: readonly unknown[], b?: readonly unknown[]) => !a || !b || a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]));
  const react = {
    useState: (init: unknown) => {
      const i = si++;
      if (!(i in states)) states[i] = typeof init === 'function' ? (init as () => unknown)() : init;
      return [states[i], (next: unknown) => { states[i] = typeof next === 'function' ? (next as (v: unknown) => unknown)(states[i]) : next; }];
    },
    useRef: (init: unknown) => (refs[ri++] ??= { current: init }),
    useMemo: (fn: () => unknown) => fn(),
    useEffect: (fn: () => void | (() => void), deps?: readonly unknown[]) => {
      const i = ei++;
      const slot = effects[i];
      if (slot && !changed(slot.deps, deps)) return;
      pending.push(() => { slot?.cleanup?.(); effects[i] = { deps, cleanup: fn() }; });
    },
  };
  function render<P, R>(hook: (props: P) => R, props: P): R {
    si = ri = ei = 0; pending = [];
    const out = hook(props);
    for (const run of pending) run();
    return out;
  }
  return { react, render };
}

describe('useLocalFileCollaboration restore gating', () => {
  const PORTABLE = Object.freeze({ projectId: PROJECT_B, projectName: 'Shared plan', projectRevision: 3 });
  const persistence = {
    applyLocalFileMerge: vi.fn(), batchImportPortable: vi.fn(), isNativeBridge: vi.fn(() => true),
    queryPortableSnapshot: vi.fn(async () => PORTABLE), readLocalFileRecovery: vi.fn(async (): Promise<unknown> => null),
    readLocalFileState: vi.fn(async () => null), restoreLocalFileMerge: vi.fn(), writeLocalFileState: vi.fn(async () => undefined),
  };
  const saveGeneratedFile = vi.fn();

  afterEach(() => {
    for (const path of ['react', '../persistence/repository-worker.client', './save-generated-file', './browser-portable-file-picker',
      './tauri-portable-file-picker', '../../application/portable-file/local-merge', '../../application/portable-file/import-project']) vi.doUnmock(path);
    vi.resetModules();
    vi.clearAllMocks();
  });

  async function mount() {
    vi.resetModules();
    const runtime = createHookRuntime();
    vi.doMock('react', () => runtime.react);
    vi.doMock('../persistence/repository-worker.client', () => persistence);
    vi.doMock('./save-generated-file', () => ({ saveGeneratedFile }));
    vi.doMock('./browser-portable-file-picker', () => ({ createBrowserPortableFilePicker: vi.fn() }));
    vi.doMock('./tauri-portable-file-picker', () => ({ tauriPortableFilePicker: { openFilePicker: async () => 'C:\\shared.json', readFile: async () => '{}' } }));
    vi.doMock('../../application/portable-file/local-merge', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../../application/portable-file/local-merge')>()),
      parseLocalFile: () => ({ snapshot: PORTABLE }),
      createLocalFileState: () => ({}),
      createShareBundle: () => ({ json: '{}', state: {} }),
    }));
    vi.doMock('../../application/portable-file/import-project', () => ({ remapPortableSnapshot: (snapshot: unknown) => snapshot }));
    const { useLocalFileCollaboration } = await import('../../app/use-local-file-collaboration');
    const restored = { current: async (): Promise<void> => undefined };
    const { gate, lifecycle } = makeLifecycle({ hasPendingWrites: () => hook().hasPendingMutation(), onRestored: () => restored.current() });
    const queue = new CommandQueueOrchestrator(async (cmd) => applied(cmd));
    const ports = {
      selectedProjectId: PROJECT_B, orchestrator: () => queue, onChanged: vi.fn(async () => undefined),
      onStatus: vi.fn(), onIncompatibleStorage: vi.fn(), isMutationGated: () => gate.engaged,
    };
    const hook = () => runtime.render(useLocalFileCollaboration, ports);
    return { hook, gate, lifecycle, ports, restored };
  }

  it('keeps a standalone import pending across confirmation and blocks the restore', async () => {
    const { hook, gate, lifecycle } = await mount();
    await hook().pick();
    expect(hook().session).not.toBeNull();
    const imported = deferred<{ ok: true; projectId: string; revision: number }>();
    persistence.batchImportPortable.mockImplementation(() => imported.promise);
    const approving = hook().approve();
    expect(hook().hasPendingMutation()).toBe(true);
    const port = makePort();
    expect((await commitPmappRestore(PENDING, port, lifecycle)).kind).toBe('blocked-pending-writes');
    expect(port.restorePmapp).not.toHaveBeenCalled();
    expect(gate.engaged).toBe(false);

    imported.resolve({ ok: true, projectId: PROJECT_B, revision: 3 });
    await approving;
    expect(hook().hasPendingMutation()).toBe(false);
    expect(await commitPmappRestore(PENDING, port, lifecycle)).toEqual({ kind: 'ok' });
    expect(port.restorePmapp).toHaveBeenCalledOnce();
  });

  it('refuses a standalone import while the post-swap reload holds the gate', async () => {
    const { hook, gate, lifecycle, restored } = await mount();
    await hook().pick();
    const reached = deferred<void>();
    const reload = deferred<void>();
    restored.current = async () => { reached.resolve(); await reload.promise; };
    const commit = commitPmappRestore(PENDING, makePort(), lifecycle);
    await reached.promise;
    expect(gate.engaged).toBe(true);
    await hook().approve();
    expect(persistence.batchImportPortable).not.toHaveBeenCalled();
    expect(hook().hasPendingMutation()).toBe(false);
    expect(hook().error).toBe('A backup restore is in progress. Try again when it finishes.');
    reload.resolve();
    expect(await commit).toEqual({ kind: 'ok' });
  });

  it('share() clears the pending mutation before the save dialog opens', async () => {
    const { hook, lifecycle } = await mount();
    const written = deferred<undefined>();
    const saved = deferred<unknown>();
    persistence.writeLocalFileState.mockImplementation(() => written.promise);
    saveGeneratedFile.mockImplementation(() => saved.promise);
    const sharing = hook().share();
    await vi.waitFor(() => expect(persistence.writeLocalFileState).toHaveBeenCalledOnce());
    expect(hook().hasPendingMutation()).toBe(true);
    written.resolve(undefined);
    await vi.waitFor(() => expect(saveGeneratedFile).toHaveBeenCalledOnce());
    expect(hook().hasPendingMutation()).toBe(false);
    expect(await commitPmappRestore(PENDING, makePort(), lifecycle)).toEqual({ kind: 'ok' });
    saved.resolve({ ok: false, failure: { kind: 'SelectionCancelled' } });
    await sharing;
  });

  it('reset() drops pre-restore session and recovery state so approve()/recover() cannot apply it', async () => {
    const { hook, lifecycle, restored } = await mount();
    persistence.readLocalFileRecovery.mockResolvedValue({ projectId: PROJECT_B });
    await hook().openRecovery();
    await hook().pick();
    expect(hook().recovering).not.toBeNull();
    expect(hook().session).not.toBeNull();
    restored.current = async () => { hook().reset(); };
    expect(await commitPmappRestore(PENDING, makePort(), lifecycle)).toEqual({ kind: 'ok' });
    expect(hook().recovering).toBeNull();
    expect(hook().session).toBeNull();
    expect(hook().review).toBeNull();
    await hook().recover();
    await hook().approve();
    expect(persistence.restoreLocalFileMerge).not.toHaveBeenCalled();
    expect(persistence.applyLocalFileMerge).not.toHaveBeenCalled();
    expect(persistence.batchImportPortable).not.toHaveBeenCalled();
  });
});
