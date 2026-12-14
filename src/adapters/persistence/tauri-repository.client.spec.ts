/**
 * Native view-state IPC contract (bugfix BF-4eb18dcc).
 *
 * The Rust `ViewStateRow` (`crates/pmapp-core/src/db/runtime.rs`) serializes
 * `panX`, `panY` and `scale` as required `f64` fields, and
 * `repository_upsert_view_state` deserializes that exact shape. The TypeScript
 * `NativeViewStateRow` used to omit all three, so reading a snapshot silently
 * dropped the Visual Tree viewport and every upsert failed serde
 * deserialization on the Rust side. These tests pin the three fields on both
 * directions of the IPC boundary.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke, type InvokeArgs } from '@tauri-apps/api/core';
import { createUuidV7 } from '../../../spikes/phase-0-durability/src/command-receipt';
import type { NativeViewStateRow } from './native-read-model';
import { queryNativeViewState, updateNativeViewState } from './tauri-repository.client';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));

const mockedInvoke = vi.mocked(invoke);

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** `invoke` also accepts binary payloads; the view-state commands only pass records. */
const isInvokeRecord = (args: InvokeArgs): args is Record<string, unknown> =>
  isPlainRecord(args) && !ArrayBuffer.isView(args) && !(args instanceof ArrayBuffer);

/** Routes mocked `invoke` calls per command and fails loudly on anything else. */
function mockNativeCommands(handlers: Readonly<Record<string, () => unknown>>): void {
  mockedInvoke.mockImplementation(async (command: string, args?: InvokeArgs): Promise<unknown> => {
    const handler = handlers[command];
    if (!handler) {
      throw new Error(`Unexpected native command: ${command}`);
    }
    expect(args === undefined || isInvokeRecord(args)).toBe(true);
    return handler();
  });
}

function nativeViewStateRow(
  projectId: string,
  overrides: Partial<Omit<NativeViewStateRow, 'projectId' | 'viewId'>> = {},
): NativeViewStateRow {
  return {
    projectId,
    viewId: 'visual',
    viewStateRevision: 1,
    collapsedNodeIds: '[]',
    zoomRootId: null,
    scrollTop: 0,
    focusedThemeId: null,
    dateWindowStart: null,
    dateWindowEnd: null,
    granularity: null,
    panX: 0,
    panY: 0,
    scale: 1,
    navCollapsed: false,
    ...overrides,
  };
}

function upsertPayload(): Readonly<{
  projectId: unknown;
  viewId: unknown;
  row: Record<string, unknown>;
}> {
  const call = mockedInvoke.mock.calls.find(([command]) => command === 'repository_upsert_view_state');
  expect(call).toBeDefined();
  const args = call?.[1];
  if (args === undefined || !isInvokeRecord(args)) {
    throw new Error('Expected repository_upsert_view_state to receive an argument record');
  }
  const row = args['row'];
  if (!isPlainRecord(row)) {
    throw new Error('Expected repository_upsert_view_state to receive a row object');
  }
  return { projectId: args['projectId'], viewId: args['viewId'], row };
}

describe('tauri-repository.client view-state IPC', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('maps persisted panX, panY and scale into the ViewStateSnapshot', async () => {
    const projectId = createUuidV7();
    mockNativeCommands({
      repository_query_view_state: () =>
        nativeViewStateRow(projectId, {
          viewStateRevision: 4,
          collapsedNodeIds: '["n-1"]',
          navCollapsed: true,
          panX: -142.5,
          panY: 88.25,
          scale: 1.75,
        }),
    });

    const snapshot = await queryNativeViewState(projectId, 'visual');

    expect(mockedInvoke).toHaveBeenCalledWith('repository_query_view_state', { projectId, viewId: 'visual' });
    expect(snapshot.fields.panX).toBe(-142.5);
    expect(snapshot.fields.panY).toBe(88.25);
    expect(snapshot.fields.scale).toBe(1.75);
    expect(snapshot.viewStateRevision).toBe(4);
  });

  it('returns default viewport values when no row exists', async () => {
    const projectId = createUuidV7();
    mockNativeCommands({ repository_query_view_state: () => null });

    const snapshot = await queryNativeViewState(projectId, 'visual');

    expect(snapshot.viewStateRevision).toBe(0);
    expect(snapshot.fields.panX).toBe(0);
    expect(snapshot.fields.panY).toBe(0);
    expect(snapshot.fields.scale).toBe(1);
  });

  it('serializes panX, panY and scale on repository_upsert_view_state from a null row', async () => {
    const projectId = createUuidV7();
    mockNativeCommands({
      repository_query_view_state: () => null,
      repository_upsert_view_state: () => null,
    });

    const result = await updateNativeViewState(projectId, 'visual', 0, {
      panX: -64,
      panY: 120.5,
      scale: 0.75,
    });

    const payload = upsertPayload();
    expect(payload.projectId).toBe(projectId);
    expect(payload.viewId).toBe('visual');
    expect(payload.row['panX']).toBe(-64);
    expect(payload.row['panY']).toBe(120.5);
    expect(payload.row['scale']).toBe(0.75);
    expect(payload.row['viewStateRevision']).toBe(1);

    expect(result.kind).toBe('Applied');
    expect(result.snapshot.fields.panX).toBe(-64);
    expect(result.snapshot.fields.panY).toBe(120.5);
    expect(result.snapshot.fields.scale).toBe(0.75);
  });

  it('preserves existing panX, panY and scale when patching an unrelated field', async () => {
    const projectId = createUuidV7();
    mockNativeCommands({
      repository_query_view_state: () =>
        nativeViewStateRow(projectId, {
          viewStateRevision: 2,
          panX: 310,
          panY: -45,
          scale: 1.5,
          navCollapsed: false,
        }),
      repository_upsert_view_state: () => null,
    });

    await updateNativeViewState(projectId, 'visual', 2, { navCollapsed: true });

    const payload = upsertPayload();
    expect(payload.row['panX']).toBe(310);
    expect(payload.row['panY']).toBe(-45);
    expect(payload.row['scale']).toBe(1.5);
    expect(payload.row['navCollapsed']).toBe(true);
    expect(payload.row['viewStateRevision']).toBe(3);
  });

  it('returns StaleBase with current viewport values without invoking upsert', async () => {
    const projectId = createUuidV7();
    mockNativeCommands({
      repository_query_view_state: () =>
        nativeViewStateRow(projectId, {
          viewStateRevision: 5,
          panX: 12,
          panY: 34,
          scale: 2,
        }),
    });

    const result = await updateNativeViewState(projectId, 'visual', 3, { panX: 999 });

    expect(result.kind).toBe('StaleBase');
    expect(result.snapshot.fields.panX).toBe(12);
    expect(result.snapshot.fields.panY).toBe(34);
    expect(result.snapshot.fields.scale).toBe(2);
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    expect(mockedInvoke).not.toHaveBeenCalledWith('repository_upsert_view_state', expect.anything());
  });
});
