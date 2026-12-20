import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ViewStateCoalescer } from './view-state-coalescer';
import type { InteractionStatePort, PutViewStateResult } from './interaction-state.port';
import { createViewStateSnapshot, type ViewId, type ViewStatePatch } from '../../contracts/view-state';

const PROJ_ID = '019ffe00-0000-7000-8000-000000000001';

describe('ViewStateCoalescer (Story 2.5)', () => {
  let mockPort: InteractionStatePort;
  let putViewStateMock: (
    projectId: string,
    viewId: ViewId,
    baseRevision: number,
    patch: ViewStatePatch,
  ) => Promise<PutViewStateResult>;

  beforeEach(() => {
    vi.useFakeTimers();
    putViewStateMock = vi.fn(
      async (
        projectId: string,
        viewId: ViewId,
        baseRevision: number,
        patch: ViewStatePatch,
      ): Promise<PutViewStateResult> => {
        return {
          kind: 'Applied',
          snapshot: createViewStateSnapshot({
            projectId,
            viewId,
            viewStateRevision: baseRevision + 1,
            fields: {
              collapsedNodeIds: patch.collapsedNodeIds ?? [],
              zoomRootId: patch.zoomRootId ?? null,
              panX: patch.panX ?? 0,
              panY: patch.panY ?? 0,
              scale: patch.scale ?? 1,
            },
          }),
        };
      },
    );

    mockPort = {
      getViewState: vi.fn(async (pId, vId) =>
        createViewStateSnapshot({ projectId: pId, viewId: vId, viewStateRevision: 1 }),
      ),
      putViewState: (p, v, b, pa) => putViewStateMock(p, v, b, pa),
    };
  });

  it('coalesces rapid patches after idle delay', async () => {
    const coalescer = new ViewStateCoalescer(mockPort, 250);
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'outline', viewStateRevision: 1 }),
    );

    coalescer.submitPatch(PROJ_ID, 'outline', { zoomRootId: '019ffe00-0001-7000-8000-000000000001' });
    coalescer.submitPatch(PROJ_ID, 'outline', { collapsedNodeIds: ['019ffe00-0002-7000-8000-000000000002'] });

    await vi.advanceTimersByTimeAsync(250);
    expect(putViewStateMock).toHaveBeenCalledTimes(1);
  });

  it('returns optimistically merged fields via getSnapshot while patches are pending', () => {
    const coalescer = new ViewStateCoalescer(mockPort, 250);
    coalescer.setSnapshot(
      createViewStateSnapshot({
        projectId: PROJ_ID,
        viewId: 'gantt',
        viewStateRevision: 1,
        fields: {
          granularity: 'month',
          dateWindowStart: '2026-01-01',
          dateWindowEnd: '2026-12-31',
        },
      }),
    );

    expect(coalescer.getSnapshot(PROJ_ID, 'gantt')?.fields.granularity).toBe('month');

    coalescer.submitPatch(PROJ_ID, 'gantt', { granularity: 'quarter' });

    const snapshot = coalescer.getSnapshot(PROJ_ID, 'gantt');
    expect(snapshot?.fields.granularity).toBe('quarter');
    expect(snapshot?.fields.dateWindowStart).toBe('2026-01-01');
    expect(snapshot?.fields.dateWindowEnd).toBe('2026-12-31');
  });

  it('coalesces visual viewport pan/zoom patches and reads them back optimistically (Epic 10, E10-AR9)', async () => {
    vi.useFakeTimers();
    const coalescer = new ViewStateCoalescer(mockPort, 250);
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'visual', viewStateRevision: 1 }),
    );

    coalescer.submitPatch(PROJ_ID, 'visual', { panX: 40, panY: -20, scale: 1.25 });
    coalescer.submitPatch(PROJ_ID, 'visual', { panX: 90, panY: -40, scale: 1.5 });
    await vi.advanceTimersByTimeAsync(250);

    expect(putViewStateMock).toHaveBeenCalledTimes(1);
    const patch = (putViewStateMock as unknown as { mock: { calls: unknown[][] } }).mock.calls[0][3] as ViewStatePatch;
    expect(patch.panX).toBe(90);
    expect(patch.panY).toBe(-40);
    expect(patch.scale).toBe(1.5);

    coalescer.submitPatch(PROJ_ID, 'visual', { panX: 120, panY: -60, scale: 1.75 });
    const snapshot = coalescer.getSnapshot(PROJ_ID, 'visual');
    expect(snapshot?.fields.panX).toBe(120);
    expect(snapshot?.fields.panY).toBe(-60);
    expect(snapshot?.fields.scale).toBe(1.75);
  });
});

const failed = (code: string): PutViewStateResult =>
  Object.freeze({ kind: 'Failed' as const, code, cause: 'transient', snapshot: null });

describe('ViewStateCoalescer transient failure retention (Story 25.3 AC 25.3-1/-3)', () => {
  it('retains a transiently-failed patch and retries it to convergence', async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const port: InteractionStatePort = {
      getViewState: vi.fn(async (pId, vId) =>
        createViewStateSnapshot({ projectId: pId, viewId: vId, viewStateRevision: 1 }),
      ),
      putViewState: vi.fn(async (projectId, viewId, baseRevision) => {
        attempts += 1;
        if (attempts === 1) return failed('FAILED');
        return {
          kind: 'Applied' as const,
          snapshot: createViewStateSnapshot({
            projectId,
            viewId,
            viewStateRevision: baseRevision + 1,
            fields: { zoomRootId: '019ffe00-0001-7000-8000-0000000000aa' },
          }),
        };
      }),
    };
    const coalescer = new ViewStateCoalescer(port, 250);
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'outline', viewStateRevision: 1 }),
    );

    coalescer.submitPatch(PROJ_ID, 'outline', { zoomRootId: '019ffe00-0001-7000-8000-0000000000aa' });
    await vi.advanceTimersByTimeAsync(250);
    await vi.advanceTimersByTimeAsync(250);
    expect(attempts).toBeGreaterThanOrEqual(2);
    expect(coalescer.getSnapshot(PROJ_ID, 'outline')?.fields.zoomRootId).toBe(
      '019ffe00-0001-7000-8000-0000000000aa',
    );
    vi.useRealTimers();
  });

  it('does not retain a terminal newer-schema refusal', async () => {
    vi.useFakeTimers();
    const port: InteractionStatePort = {
      getViewState: vi.fn(async (pId, vId) =>
        createViewStateSnapshot({ projectId: pId, viewId: vId, viewStateRevision: 1 }),
      ),
      putViewState: vi.fn(async () => failed('UNSUPPORTED_NEWER_SCHEMA')),
    };
    const coalescer = new ViewStateCoalescer(port, 250);
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'outline', viewStateRevision: 1 }),
    );

    coalescer.submitPatch(PROJ_ID, 'outline', { zoomRootId: '019ffe00-0001-7000-8000-0000000000bb' });
    await vi.advanceTimersByTimeAsync(250);
    expect((port.putViewState as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect((port.putViewState as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
    vi.useRealTimers();
  });

  it('retains a second StaleBase instead of dropping the edit', async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const port: InteractionStatePort = {
      getViewState: vi.fn(async (pId, vId) =>
        createViewStateSnapshot({ projectId: pId, viewId: vId, viewStateRevision: 5 }),
      ),
      putViewState: vi.fn(async (projectId, viewId) => {
        attempts += 1;
        if (attempts <= 2) {
          return {
            kind: 'StaleBase' as const,
            snapshot: createViewStateSnapshot({ projectId, viewId, viewStateRevision: 5 + attempts }),
          };
        }
        return {
          kind: 'Applied' as const,
          snapshot: createViewStateSnapshot({
            projectId,
            viewId,
            viewStateRevision: 9,
            fields: { zoomRootId: '019ffe00-0001-7000-8000-0000000000cc' },
          }),
        };
      }),
    };
    const coalescer = new ViewStateCoalescer(port, 250);
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'outline', viewStateRevision: 4 }),
    );

    coalescer.submitPatch(PROJ_ID, 'outline', { zoomRootId: '019ffe00-0001-7000-8000-0000000000cc' });
    await vi.advanceTimersByTimeAsync(250);
    await vi.advanceTimersByTimeAsync(250);
    expect(attempts).toBeGreaterThanOrEqual(3);
    expect(coalescer.getSnapshot(PROJ_ID, 'outline')?.fields.zoomRootId).toBe(
      '019ffe00-0001-7000-8000-0000000000cc',
    );
    vi.useRealTimers();
  });

  it('retains the patch when the port rejects (not just returns Failed)', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const port: InteractionStatePort = {
      getViewState: vi.fn(async (pId, vId) =>
        createViewStateSnapshot({ projectId: pId, viewId: vId, viewStateRevision: 1 }),
      ),
      putViewState: vi.fn(async () => {
        calls += 1;
        throw new Error('boom');
      }),
    };
    const coalescer = new ViewStateCoalescer(port, 100, 1);
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'visual', viewStateRevision: 1 }),
    );

    coalescer.submitPatch(PROJ_ID, 'visual', { panX: 5 });
    // Must not reject out of flush: the throwing port is modelled as a transient
    // failure and retained for a bounded retry.
    await expect(coalescer.flush(PROJ_ID, 'visual')).resolves.toBeTruthy();
    expect(calls).toBeGreaterThanOrEqual(1);
    expect(coalescer.getSnapshot(PROJ_ID, 'visual')?.fields.panX).toBe(5);
    vi.useRealTimers();
  });

  it('does not reset the retry budget for a submit that lands while a flush is in flight', async () => {
    vi.useFakeTimers();
    let resolvePut: ((r: PutViewStateResult) => void) | null = null;
    let calls = 0;
    const port: InteractionStatePort = {
      getViewState: vi.fn(async (pId, vId) =>
        createViewStateSnapshot({ projectId: pId, viewId: vId, viewStateRevision: 1 }),
      ),
      putViewState: vi.fn(
        () =>
          new Promise<PutViewStateResult>((resolve) => {
            calls += 1;
            resolvePut = resolve;
          }),
      ),
    };
    const coalescer = new ViewStateCoalescer(port, 100, 1);
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'visual', viewStateRevision: 1 }),
    );

    // Attempt 1 fails → budget consumed (maxRetries=1); one retry armed.
    coalescer.submitPatch(PROJ_ID, 'visual', { panX: 1 });
    await vi.advanceTimersByTimeAsync(100);
    resolvePut!(failed('FAILED'));
    await vi.advanceTimersByTimeAsync(0);

    // Attempt 2 starts and stays in flight; a submit lands mid-flight.
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(2);
    coalescer.submitPatch(PROJ_ID, 'visual', { panX: 2 });

    // Fail attempt 2, then settle all timers. The mid-flight submit must not
    // have reset the budget, so exactly one further attempt is allowed (the
    // submit's own debounce), never an unbounded chain.
    resolvePut!(failed('FAILED'));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toBeLessThanOrEqual(3);
    vi.useRealTimers();
  });
});

const appliedFor = (
  projectId: string,
  viewId: ViewId,
  baseRevision: number,
  patch: ViewStatePatch,
): PutViewStateResult => ({
  kind: 'Applied' as const,
  snapshot: createViewStateSnapshot({
    projectId,
    viewId,
    viewStateRevision: baseRevision + 1,
    fields: {
      dateWindowStart: patch.dateWindowStart ?? null,
      dateWindowEnd: patch.dateWindowEnd ?? null,
      granularity: patch.granularity ?? null,
    },
  }),
});

/** A port whose writes stay pending until the test resolves them by index. */
function deferredPort(): {
  port: InteractionStatePort;
  calls: ViewStatePatch[];
  resolve: (index: number, result: PutViewStateResult) => void;
} {
  const resolvers: ((result: PutViewStateResult) => void)[] = [];
  const calls: ViewStatePatch[] = [];
  const port: InteractionStatePort = {
    getViewState: vi.fn(async (pId, vId) =>
      createViewStateSnapshot({ projectId: pId, viewId: vId, viewStateRevision: 1 }),
    ),
    putViewState: vi.fn((projectId: string, viewId: ViewId, baseRevision: number, patch: ViewStatePatch) => {
      calls.push(patch);
      return new Promise<PutViewStateResult>((resolveResult) => {
        resolvers.push((result) => resolveResult(result));
      });
    }),
  };
  return {
    port,
    calls,
    resolve: (index, result) => resolvers[index](result),
  };
}

const flushMicrotasks = (): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('ViewStateCoalescer.flushAndSettle (BF-c080cec2)', () => {
  it('flushes a pending patch and waits for its deferred write to land', async () => {
    const { port, calls, resolve } = deferredPort();
    const coalescer = new ViewStateCoalescer(port, 10_000);
    coalescer.setSnapshot(
      createViewStateSnapshot({
        projectId: PROJ_ID,
        viewId: 'gantt',
        viewStateRevision: 1,
        fields: { granularity: 'month' },
      }),
    );

    coalescer.submitPatch(PROJ_ID, 'gantt', {
      dateWindowStart: '2026-06-10',
      dateWindowEnd: '2026-07-15',
    });

    let settledWith: unknown = 'unsettled';
    const settled = coalescer.flushAndSettle(PROJ_ID, 'gantt').then((r) => {
      settledWith = r;
      return r;
    });

    // The write the flush submitted is still awaiting the port.
    await flushMicrotasks();
    expect(calls).toHaveLength(1);
    expect(settledWith).toBe('unsettled');

    resolve(0, appliedFor(PROJ_ID, 'gantt', 1, calls[0]));
    await flushMicrotasks();

    await expect(settled).resolves.toEqual({ ok: true });
    expect(coalescer.getSnapshot(PROJ_ID, 'gantt')?.fields.dateWindowStart).toBe('2026-06-10');
  });

  it('joins an already-in-flight write instead of resolving early', async () => {
    const { port, calls, resolve } = deferredPort();
    const coalescer = new ViewStateCoalescer(port, 10_000);
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'gantt', viewStateRevision: 1 }),
    );

    // A debounced flush already drained `pendingPatches` and is awaiting the port.
    coalescer.submitPatch(PROJ_ID, 'gantt', { granularity: 'quarter' });
    const inFlight = coalescer.flush(PROJ_ID, 'gantt');
    await flushMicrotasks();
    expect(calls).toHaveLength(1);

    let settledWith: unknown = 'unsettled';
    const settled = coalescer.flushAndSettle(PROJ_ID, 'gantt').then((r) => {
      settledWith = r;
      return r;
    });
    await flushMicrotasks();
    expect(settledWith).toBe('unsettled');

    resolve(0, appliedFor(PROJ_ID, 'gantt', 1, calls[0]));
    await inFlight;
    await flushMicrotasks();

    await expect(settled).resolves.toEqual({ ok: true });
  });

  it('reports a failure for a pending write that fails', async () => {
    const coalescer = new ViewStateCoalescer(
      {
        getViewState: vi.fn(async (pId, vId) =>
          createViewStateSnapshot({ projectId: pId, viewId: vId, viewStateRevision: 1 }),
        ),
        putViewState: vi.fn(async () => failed('FAILED')),
      },
      10,
      0,
    );
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'gantt', viewStateRevision: 1 }),
    );

    coalescer.submitPatch(PROJ_ID, 'gantt', { granularity: 'week' });
    const result = await coalescer.flushAndSettle(PROJ_ID, 'gantt');

    expect(result.ok).toBe(false);
    expect(result).toEqual({ ok: false, cause: 'transient' });
  });

  it('reports a failure for a write that was already in flight when it failed', async () => {
    const { port, calls, resolve } = deferredPort();
    const coalescer = new ViewStateCoalescer(port, 10_000, 0);
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'gantt', viewStateRevision: 1 }),
    );

    coalescer.submitPatch(PROJ_ID, 'gantt', { granularity: 'week' });
    const inFlight = coalescer.flush(PROJ_ID, 'gantt');
    await flushMicrotasks();
    resolve(0, failed('FAILED'));
    await inFlight;
    expect(calls).toHaveLength(1);

    // The failed edit is retained for retry, so the settle must not read as clean:
    // it re-attempts the write (never resolving on the stale first result).
    const settledWith: unknown[] = [];
    const settled = coalescer.flushAndSettle(PROJ_ID, 'gantt').then((r) => {
      settledWith.push(r);
      return r;
    });
    await flushMicrotasks();
    expect(calls).toHaveLength(2);
    expect(settledWith).toHaveLength(0);

    resolve(1, failed('FAILED'));
    const result = await settled;
    expect(result).toEqual({ ok: false, cause: 'transient' });
    // Still retained for a bounded retry, never reported as persisted.
    expect(coalescer.getSnapshot(PROJ_ID, 'gantt')?.fields.granularity).toBe('week');
  });

  it('reports a failure when the port rejects', async () => {
    const coalescer = new ViewStateCoalescer(
      {
        getViewState: vi.fn(async (pId, vId) =>
          createViewStateSnapshot({ projectId: pId, viewId: vId, viewStateRevision: 1 }),
        ),
        putViewState: vi.fn(async () => {
          throw new Error('boom');
        }),
      },
      10,
      0,
    );
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'gantt', viewStateRevision: 1 }),
    );

    coalescer.submitPatch(PROJ_ID, 'gantt', { dateWindowStart: '2026-06-10' });
    const result = await coalescer.flushAndSettle(PROJ_ID, 'gantt');

    expect(result).toEqual({ ok: false, cause: 'boom' });
  });

  it('reports a conflict when a second StaleBase leaves the edits queued', async () => {
    const coalescer = new ViewStateCoalescer(
      {
        getViewState: vi.fn(async (pId, vId) =>
          createViewStateSnapshot({ projectId: pId, viewId: vId, viewStateRevision: 5 }),
        ),
        putViewState: vi.fn(async (projectId, viewId) => ({
          kind: 'StaleBase' as const,
          snapshot: createViewStateSnapshot({ projectId, viewId, viewStateRevision: 6 }),
        })),
      },
      10,
      0,
    );
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'gantt', viewStateRevision: 5 }),
    );

    coalescer.submitPatch(PROJ_ID, 'gantt', { granularity: 'quarter' });
    const result = await coalescer.flushAndSettle(PROJ_ID, 'gantt');

    expect(result).toEqual({ ok: false, cause: 'View state write conflicted with a newer revision.' });
  });

  it('reports a terminal newer-schema refusal as a failure', async () => {
    const coalescer = new ViewStateCoalescer(
      {
        getViewState: vi.fn(async (pId, vId) =>
          createViewStateSnapshot({ projectId: pId, viewId: vId, viewStateRevision: 1 }),
        ),
        putViewState: vi.fn(async () => failed('UNSUPPORTED_NEWER_SCHEMA')),
      },
      10,
      0,
    );
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'gantt', viewStateRevision: 1 }),
    );

    coalescer.submitPatch(PROJ_ID, 'gantt', { granularity: 'quarter' });
    const result = await coalescer.flushAndSettle(PROJ_ID, 'gantt');

    expect(result.ok).toBe(false);
    expect(result).toEqual({ ok: false, cause: 'transient' });
  });

  it('joins an already-in-flight write that fails while settling', async () => {
    const { port, calls, resolve } = deferredPort();
    const coalescer = new ViewStateCoalescer(port, 10_000, 0);
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'gantt', viewStateRevision: 1 }),
    );

    coalescer.submitPatch(PROJ_ID, 'gantt', { granularity: 'week' });
    const inFlight = coalescer.flush(PROJ_ID, 'gantt');
    await flushMicrotasks();
    expect(calls).toHaveLength(1);

    // The settle joins the write the caller already started.
    const settled = coalescer.flushAndSettle(PROJ_ID, 'gantt');
    await flushMicrotasks();
    resolve(0, failed('FAILED'));

    await expect(settled).resolves.toEqual({ ok: false, cause: 'transient' });
    await inFlight;
    // Joining must not re-attempt: exactly one port call, and the edit is kept.
    expect(calls).toHaveLength(1);
    expect(coalescer.getSnapshot(PROJ_ID, 'gantt')?.fields.granularity).toBe('week');
  });

  it('retains a terminal newer-schema failure completed before settling', async () => {
    const putViewState = vi.fn(async () => failed('UNSUPPORTED_NEWER_SCHEMA'));
    const coalescer = new ViewStateCoalescer(
      {
        getViewState: vi.fn(async (pId, vId) =>
          createViewStateSnapshot({ projectId: pId, viewId: vId, viewStateRevision: 1 }),
        ),
        putViewState,
      },
      10_000,
      0,
    );
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'gantt', viewStateRevision: 1 }),
    );

    coalescer.submitPatch(PROJ_ID, 'gantt', {
      dateWindowStart: '2026-06-10',
      dateWindowEnd: '2026-07-15',
    });
    // The debounced background Fit flush is refused terminally: the refusal is
    // never retried, so its promise is gone and no patch stays queued.
    await coalescer.flush(PROJ_ID, 'gantt');
    expect(putViewState).toHaveBeenCalledTimes(1);

    // Nothing is pending or in flight, yet the bounds never persisted, so the
    // retained refusal must still block the export.
    await expect(coalescer.flushAndSettle(PROJ_ID, 'gantt')).resolves.toEqual({
      ok: false,
      cause: 'transient',
    });
    expect(putViewState).toHaveBeenCalledTimes(1);
  });

  it('retains an older terminal failure while a newer disjoint patch applies', async () => {
    const { port, calls, resolve } = deferredPort();
    const coalescer = new ViewStateCoalescer(port, 10_000, 0);
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'gantt', viewStateRevision: 1 }),
    );

    coalescer.submitPatch(PROJ_ID, 'gantt', {
      dateWindowStart: '2026-06-10',
      dateWindowEnd: '2026-07-15',
    });
    const background = coalescer.flush(PROJ_ID, 'gantt');
    await flushMicrotasks();
    expect(calls).toHaveLength(1);

    // A newer, disjoint field arrives while the older write is still out.
    coalescer.submitPatch(PROJ_ID, 'gantt', { collapsedNodeIds: ['node-2'] });

    const settled = coalescer.flushAndSettle(PROJ_ID, 'gantt');
    await flushMicrotasks();
    expect(calls).toHaveLength(2);

    resolve(0, failed('UNSUPPORTED_NEWER_SCHEMA'));
    await flushMicrotasks();
    resolve(1, appliedFor(PROJ_ID, 'gantt', 2, calls[1]));

    // The newer write landed, but the older bounds never did.
    await expect(settled).resolves.toEqual({ ok: false, cause: 'transient' });
    await background;
    expect(calls).toHaveLength(2);
  });

  it('drains a queued superseding write after its own flush is refused terminally', async () => {
    const { port, calls, resolve } = deferredPort();
    const coalescer = new ViewStateCoalescer(port, 10_000, 0);
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'gantt', viewStateRevision: 1 }),
    );

    coalescer.submitPatch(PROJ_ID, 'gantt', { granularity: 'week' });
    let settledWith: unknown = 'unsettled';
    const settled = coalescer.flushAndSettle(PROJ_ID, 'gantt').then((r) => {
      settledWith = r;
      return r;
    });
    await flushMicrotasks();
    expect(calls).toHaveLength(1);

    // A newer submit covering the same field lands before that write is answered.
    coalescer.submitPatch(PROJ_ID, 'gantt', { granularity: 'month' });
    resolve(0, failed('UNSUPPORTED_NEWER_SCHEMA'));
    await flushMicrotasks();

    // A terminal refusal never retains its patch, so what is still queued belongs
    // to the newer submit: it must be drained, not reported as a failure.
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({ granularity: 'month' });
    expect(settledWith).toBe('unsettled');

    resolve(1, appliedFor(PROJ_ID, 'gantt', 1, calls[1]));
    await expect(settled).resolves.toEqual({ ok: true });
  });

  it('drains a queued superseding write after a joined in-flight write is refused terminally', async () => {
    const { port, calls, resolve } = deferredPort();
    const coalescer = new ViewStateCoalescer(port, 10_000, 0);
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'gantt', viewStateRevision: 1 }),
    );

    coalescer.submitPatch(PROJ_ID, 'gantt', { granularity: 'week' });
    const background = coalescer.flush(PROJ_ID, 'gantt');
    await flushMicrotasks();
    expect(calls).toHaveLength(1);

    // Nothing is pending, so the settle joins the write already in flight.
    let settledWith: unknown = 'unsettled';
    const settled = coalescer.flushAndSettle(PROJ_ID, 'gantt').then((r) => {
      settledWith = r;
      return r;
    });
    await flushMicrotasks();

    coalescer.submitPatch(PROJ_ID, 'gantt', { granularity: 'month' });
    resolve(0, failed('UNSUPPORTED_NEWER_SCHEMA'));
    await background;
    await flushMicrotasks();

    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({ granularity: 'month' });
    expect(settledWith).toBe('unsettled');

    resolve(1, appliedFor(PROJ_ID, 'gantt', 1, calls[1]));
    await expect(settled).resolves.toEqual({ ok: true });
  });

  it('still reports the refusal when the superseding write is also refused', async () => {
    const { port, calls, resolve } = deferredPort();
    const coalescer = new ViewStateCoalescer(port, 10_000, 0);
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'gantt', viewStateRevision: 1 }),
    );

    coalescer.submitPatch(PROJ_ID, 'gantt', { granularity: 'week' });
    const settled = coalescer.flushAndSettle(PROJ_ID, 'gantt');
    await flushMicrotasks();
    expect(calls).toHaveLength(1);

    coalescer.submitPatch(PROJ_ID, 'gantt', { granularity: 'month' });
    resolve(0, failed('UNSUPPORTED_NEWER_SCHEMA'));
    await flushMicrotasks();
    expect(calls).toHaveLength(2);
    resolve(1, failed('UNSUPPORTED_NEWER_SCHEMA'));

    // The superseding write never persisted either, so the refusal still blocks.
    await expect(settled).resolves.toEqual({ ok: false, cause: 'transient' });
    expect(calls).toHaveLength(2);
  });

  it('reports a transient failure of the superseding write', async () => {
    const { port, calls, resolve } = deferredPort();
    const coalescer = new ViewStateCoalescer(port, 10_000, 0);
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'gantt', viewStateRevision: 1 }),
    );

    coalescer.submitPatch(PROJ_ID, 'gantt', { granularity: 'week' });
    const settled = coalescer.flushAndSettle(PROJ_ID, 'gantt');
    await flushMicrotasks();
    expect(calls).toHaveLength(1);

    coalescer.submitPatch(PROJ_ID, 'gantt', { granularity: 'month' });
    resolve(0, failed('UNSUPPORTED_NEWER_SCHEMA'));
    await flushMicrotasks();
    expect(calls).toHaveLength(2);
    resolve(1, failed('FAILED'));

    await expect(settled).resolves.toEqual({ ok: false, cause: 'transient' });
    expect(calls).toHaveLength(2);
    expect(coalescer.getSnapshot(PROJ_ID, 'gantt')?.fields.granularity).toBe('month');
  });

  it('clears a retained terminal failure once a superseding write applies', async () => {
    const { port, calls, resolve } = deferredPort();
    const coalescer = new ViewStateCoalescer(port, 10_000, 0);
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'gantt', viewStateRevision: 1 }),
    );

    coalescer.submitPatch(PROJ_ID, 'gantt', { granularity: 'week' });
    const background = coalescer.flush(PROJ_ID, 'gantt');
    await flushMicrotasks();
    resolve(0, failed('UNSUPPORTED_NEWER_SCHEMA'));
    await background;
    await expect(coalescer.flushAndSettle(PROJ_ID, 'gantt')).resolves.toEqual({
      ok: false,
      cause: 'transient',
    });

    // A later write of the same field lands, so the refusal is superseded.
    coalescer.submitPatch(PROJ_ID, 'gantt', { granularity: 'month' });
    const retry = coalescer.flush(PROJ_ID, 'gantt');
    await flushMicrotasks();
    expect(calls).toHaveLength(2);
    resolve(1, appliedFor(PROJ_ID, 'gantt', 2, calls[1]));
    await retry;

    await expect(coalescer.flushAndSettle(PROJ_ID, 'gantt')).resolves.toEqual({ ok: true });
  });

  it('clears a retained terminal failure on discardState', async () => {
    const coalescer = new ViewStateCoalescer(
      {
        getViewState: vi.fn(async (pId, vId) =>
          createViewStateSnapshot({ projectId: pId, viewId: vId, viewStateRevision: 1 }),
        ),
        putViewState: vi.fn(async () => failed('UNSUPPORTED_NEWER_SCHEMA')),
      },
      10_000,
      0,
    );
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'gantt', viewStateRevision: 1 }),
    );

    coalescer.submitPatch(PROJ_ID, 'gantt', { granularity: 'week' });
    await coalescer.flush(PROJ_ID, 'gantt');
    await expect(coalescer.flushAndSettle(PROJ_ID, 'gantt')).resolves.toEqual({
      ok: false,
      cause: 'transient',
    });

    // A store swap/restore drops every cached edit, including the refusal.
    coalescer.discardState();
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'gantt', viewStateRevision: 9 }),
    );
    await expect(coalescer.flushAndSettle(PROJ_ID, 'gantt')).resolves.toEqual({ ok: true });
  });

  it('reports suspension when suspend() races the last awaited write', async () => {
    const { port, calls, resolve } = deferredPort();
    const coalescer = new ViewStateCoalescer(port, 10_000, 0);
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'gantt', viewStateRevision: 1 }),
    );

    coalescer.submitPatch(PROJ_ID, 'gantt', { granularity: 'week' });
    const inFlight = coalescer.flush(PROJ_ID, 'gantt');
    await flushMicrotasks();
    expect(calls).toHaveLength(1);

    const settled = coalescer.flushAndSettle(PROJ_ID, 'gantt');
    await flushMicrotasks();

    // Restore starts suspending while the settle still awaits the write.
    const suspending = coalescer.suspend();
    resolve(0, appliedFor(PROJ_ID, 'gantt', 1, calls[0]));
    await inFlight;
    await suspending;

    await expect(settled).resolves.toEqual({
      ok: false,
      cause: 'View state persistence is temporarily suspended.',
    });
  });

  it('reports a failure while persistence is suspended', async () => {
    const coalescer = new ViewStateCoalescer(
      {
        getViewState: vi.fn(async (pId, vId) =>
          createViewStateSnapshot({ projectId: pId, viewId: vId, viewStateRevision: 1 }),
        ),
        putViewState: vi.fn(async () => failed('FAILED')),
      },
      10,
    );
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'gantt', viewStateRevision: 1 }),
    );
    await coalescer.suspend();

    const result = await coalescer.flushAndSettle(PROJ_ID, 'gantt');

    expect(result.ok).toBe(false);
    expect(result).toEqual({ ok: false, cause: 'View state persistence is temporarily suspended.' });
  });
});

/** A port whose writes the test settles by call index, recording each base revision. */
function recordedDeferredPort(): {
  port: InteractionStatePort;
  calls: { baseRevision: number; patch: ViewStatePatch }[];
  resolve: (index: number, result: PutViewStateResult) => void;
  reject: (index: number, err: unknown) => void;
} {
  const pending: {
    resolve: (result: PutViewStateResult) => void;
    reject: (err: unknown) => void;
  }[] = [];
  const calls: { baseRevision: number; patch: ViewStatePatch }[] = [];
  const port: InteractionStatePort = {
    getViewState: vi.fn(async (pId, vId) =>
      createViewStateSnapshot({ projectId: pId, viewId: vId, viewStateRevision: 1 }),
    ),
    putViewState: vi.fn(
      (projectId: string, viewId: ViewId, baseRevision: number, patch: ViewStatePatch) => {
        calls.push({ baseRevision, patch });
        return new Promise<PutViewStateResult>((resolveResult, rejectResult) => {
          pending.push({ resolve: resolveResult, reject: rejectResult });
        });
      },
    ),
  };
  return {
    port,
    calls,
    resolve: (index, result) => pending[index].resolve(result),
    reject: (index, err) => pending[index].reject(err),
  };
}

const visualSnapshot = (
  revision: number,
  fields: ViewStatePatch = {},
): PutViewStateResult => ({
  kind: 'Applied' as const,
  snapshot: createViewStateSnapshot({
    projectId: PROJ_ID,
    viewId: 'visual',
    viewStateRevision: revision,
    fields,
  }),
});

const visualStaleBase = (revision: number, fields: ViewStatePatch = {}): PutViewStateResult => ({
  kind: 'StaleBase' as const,
  snapshot: createViewStateSnapshot({
    projectId: PROJ_ID,
    viewId: 'visual',
    viewStateRevision: revision,
    fields,
  }),
});

describe('ViewStateCoalescer out-of-order stale-base rebase (BF-1cbe14e6)', () => {
  it('skips the immediate rebase when a newer flush superseded every field', async () => {
    const { port, calls, resolve } = recordedDeferredPort();
    const coalescer = new ViewStateCoalescer(port, 10_000);
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'visual', viewStateRevision: 1 }),
    );

    coalescer.submitPatch(PROJ_ID, 'visual', { scale: 2 });
    const older = coalescer.flush(PROJ_ID, 'visual');
    await flushMicrotasks();
    coalescer.submitPatch(PROJ_ID, 'visual', { scale: 3 });
    const newer = coalescer.flush(PROJ_ID, 'visual');
    await flushMicrotasks();
    expect(calls).toHaveLength(2);

    // The newer write commits first, then the older one is told its base is stale.
    resolve(1, visualSnapshot(2, { scale: 3 }));
    await newer;
    resolve(0, visualStaleBase(2, { scale: 3 }));
    await older;
    await flushMicrotasks();

    // Nothing the older flush sent is still unsuperseded, so it must not rebase.
    expect(calls).toHaveLength(2);
    expect(coalescer.getSnapshot(PROJ_ID, 'visual')?.fields.scale).toBe(3);
    expect(coalescer.getSnapshot(PROJ_ID, 'visual')?.viewStateRevision).toBe(2);

    await expect(coalescer.flushAndSettle(PROJ_ID, 'visual')).resolves.toEqual({ ok: true });
    expect(calls).toHaveLength(2);
  });

  it('rebases only the unsuperseded fields on partial overlap', async () => {
    const { port, calls, resolve } = recordedDeferredPort();
    const coalescer = new ViewStateCoalescer(port, 10_000);
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'visual', viewStateRevision: 1 }),
    );

    coalescer.submitPatch(PROJ_ID, 'visual', { panX: 10, panY: 20 });
    const older = coalescer.flush(PROJ_ID, 'visual');
    await flushMicrotasks();
    coalescer.submitPatch(PROJ_ID, 'visual', { panX: 99 });
    const newer = coalescer.flush(PROJ_ID, 'visual');
    await flushMicrotasks();
    expect(calls).toHaveLength(2);

    resolve(1, visualSnapshot(2, { panX: 99, panY: 0 }));
    await newer;
    resolve(0, visualStaleBase(2, { panX: 99, panY: 0 }));
    await flushMicrotasks();

    expect(calls).toHaveLength(3);
    expect(calls[2].baseRevision).toBe(2);
    expect(calls[2].patch).toEqual({ panY: 20 });

    resolve(2, visualSnapshot(3, { panX: 99, panY: 20 }));
    await older;

    const snapshot = coalescer.getSnapshot(PROJ_ID, 'visual');
    expect(snapshot?.fields.panX).toBe(99);
    expect(snapshot?.fields.panY).toBe(20);
    expect(snapshot?.viewStateRevision).toBe(3);
  });

  it('rebases onto an already-adopted newer revision when StaleBase carries an older snapshot', async () => {
    const { port, calls, resolve } = recordedDeferredPort();
    const coalescer = new ViewStateCoalescer(port, 10_000);
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'visual', viewStateRevision: 1 }),
    );

    coalescer.submitPatch(PROJ_ID, 'visual', { panX: 10, panY: 20 });
    const older = coalescer.flush(PROJ_ID, 'visual');
    await flushMicrotasks();
    coalescer.submitPatch(PROJ_ID, 'visual', { panX: 99 });
    const newer = coalescer.flush(PROJ_ID, 'visual');
    await flushMicrotasks();

    resolve(1, visualSnapshot(3, { panX: 99, panY: 0 }));
    await newer;
    // The stale base reports an older revision than the one already adopted.
    resolve(0, visualStaleBase(2, { panX: 0, panY: 0 }));
    await flushMicrotasks();

    expect(calls).toHaveLength(3);
    expect(calls[2].baseRevision).toBe(3);
    expect(calls[2].patch).toEqual({ panY: 20 });

    resolve(2, visualSnapshot(4, { panX: 99, panY: 20 }));
    await older;

    const snapshot = coalescer.getSnapshot(PROJ_ID, 'visual');
    expect(snapshot?.fields.panX).toBe(99);
    expect(snapshot?.fields.panY).toBe(20);
    expect(snapshot?.viewStateRevision).toBe(4);
  });

  it('retains only unsuperseded fields when the partial rebase fails transiently', async () => {
    const { port, calls, resolve } = recordedDeferredPort();
    const coalescer = new ViewStateCoalescer(port, 10_000);
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'visual', viewStateRevision: 1 }),
    );

    coalescer.submitPatch(PROJ_ID, 'visual', { panX: 10, panY: 20 });
    const older = coalescer.flush(PROJ_ID, 'visual');
    await flushMicrotasks();
    coalescer.submitPatch(PROJ_ID, 'visual', { panX: 99 });
    const newer = coalescer.flush(PROJ_ID, 'visual');
    await flushMicrotasks();

    resolve(1, visualSnapshot(2, { panX: 99, panY: 0 }));
    await newer;
    resolve(0, visualStaleBase(2, { panX: 99, panY: 0 }));
    await flushMicrotasks();
    expect(calls).toHaveLength(3);
    expect(calls[2].patch).toEqual({ panY: 20 });

    resolve(2, failed('FAILED'));
    const outcome = await older;
    expect(outcome).toMatchObject({ kind: 'Failed', code: 'FAILED' });

    // The superseded panX never comes back, and the unsuperseded panY is kept.
    expect(coalescer.getSnapshot(PROJ_ID, 'visual')?.fields.panX).toBe(99);
    expect(coalescer.getSnapshot(PROJ_ID, 'visual')?.fields.panY).toBe(20);

    let settledWith: unknown = 'unsettled';
    const settled = coalescer.flushAndSettle(PROJ_ID, 'visual').then((r) => {
      settledWith = r;
      return r;
    });
    await flushMicrotasks();
    expect(settledWith).toBe('unsettled');
    expect(calls).toHaveLength(4);
    expect(calls[3].patch).toEqual({ panY: 20 });
    expect(calls[3].baseRevision).toBe(2);

    resolve(3, visualSnapshot(3, { panX: 99, panY: 20 }));
    await expect(settled).resolves.toEqual({ ok: true });
    expect(coalescer.getSnapshot(PROJ_ID, 'visual')?.fields.panX).toBe(99);
    expect(coalescer.getSnapshot(PROJ_ID, 'visual')?.fields.panY).toBe(20);
  });

  it('retains only unsuperseded fields when the partial rebase rejects', async () => {
    const { port, calls, resolve, reject } = recordedDeferredPort();
    const coalescer = new ViewStateCoalescer(port, 10_000);
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'visual', viewStateRevision: 1 }),
    );

    coalescer.submitPatch(PROJ_ID, 'visual', { panX: 10, panY: 20 });
    const older = coalescer.flush(PROJ_ID, 'visual');
    await flushMicrotasks();
    coalescer.submitPatch(PROJ_ID, 'visual', { panX: 99 });
    const newer = coalescer.flush(PROJ_ID, 'visual');
    await flushMicrotasks();

    resolve(1, visualSnapshot(2, { panX: 99, panY: 0 }));
    await newer;
    resolve(0, visualStaleBase(2, { panX: 99, panY: 0 }));
    await flushMicrotasks();
    expect(calls).toHaveLength(3);

    reject(2, new Error('port down'));
    const outcome = await older;
    expect(outcome).toMatchObject({ kind: 'Failed', code: 'FAILED' });

    expect(coalescer.getSnapshot(PROJ_ID, 'visual')?.fields.panX).toBe(99);
    expect(coalescer.getSnapshot(PROJ_ID, 'visual')?.fields.panY).toBe(20);

    const settled = coalescer.flushAndSettle(PROJ_ID, 'visual');
    await flushMicrotasks();
    expect(calls).toHaveLength(4);
    expect(calls[3].patch).toEqual({ panY: 20 });
    expect(calls[3].baseRevision).toBe(2);

    resolve(3, visualSnapshot(3, { panX: 99, panY: 20 }));
    await expect(settled).resolves.toEqual({ ok: true });
  });

  it('drains a queued superseding submit after a skipped rebase started by flushAndSettle', async () => {
    const { port, calls, resolve } = recordedDeferredPort();
    const coalescer = new ViewStateCoalescer(port, 10_000);
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'visual', viewStateRevision: 1 }),
    );

    coalescer.submitPatch(PROJ_ID, 'visual', { panX: 10 });
    let settledWith: unknown = 'unsettled';
    const settled = coalescer.flushAndSettle(PROJ_ID, 'visual').then((r) => {
      settledWith = r;
      return r;
    });
    await flushMicrotasks();
    expect(calls).toHaveLength(1);

    // A superseding edit lands while the older write is still out.
    coalescer.submitPatch(PROJ_ID, 'visual', { panX: 99 });
    resolve(0, visualStaleBase(2));
    await flushMicrotasks();

    // The older flush skipped its empty rebase; the settle drains the newer edit.
    expect(settledWith).toBe('unsettled');
    expect(calls).toHaveLength(2);
    expect(calls[1].patch).toEqual({ panX: 99 });
    expect(calls[1].baseRevision).toBe(2);

    resolve(1, visualSnapshot(3, { panX: 99 }));
    await expect(settled).resolves.toEqual({ ok: true });
    expect(coalescer.getSnapshot(PROJ_ID, 'visual')?.fields.panX).toBe(99);
  });

  it('drains a queued superseding submit after a skipped rebase joined from a background flush', async () => {
    const { port, calls, resolve } = recordedDeferredPort();
    const coalescer = new ViewStateCoalescer(port, 10_000);
    coalescer.setSnapshot(
      createViewStateSnapshot({ projectId: PROJ_ID, viewId: 'visual', viewStateRevision: 1 }),
    );

    coalescer.submitPatch(PROJ_ID, 'visual', { panX: 10 });
    const background = coalescer.flush(PROJ_ID, 'visual');
    await flushMicrotasks();
    expect(calls).toHaveLength(1);

    let settledWith: unknown = 'unsettled';
    const settled = coalescer.flushAndSettle(PROJ_ID, 'visual').then((r) => {
      settledWith = r;
      return r;
    });
    await flushMicrotasks();
    coalescer.submitPatch(PROJ_ID, 'visual', { panX: 99 });

    resolve(0, visualStaleBase(2));
    await flushMicrotasks();
    await background;

    expect(settledWith).toBe('unsettled');
    expect(calls).toHaveLength(2);
    expect(calls[1].patch).toEqual({ panX: 99 });
    expect(calls[1].baseRevision).toBe(2);

    resolve(1, visualSnapshot(3, { panX: 99 }));
    await expect(settled).resolves.toEqual({ ok: true });
    expect(coalescer.getSnapshot(PROJ_ID, 'visual')?.fields.panX).toBe(99);
  });
});
