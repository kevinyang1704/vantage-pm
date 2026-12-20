/**
 * Portfolio Overview export flow (ViewScope 'Overview').
 *
 * The overview export reads its snapshot from the repository instead of the
 * in-memory outline model, so every read can be overtaken by a save, a command
 * or a project switch. These specs drive the real orchestration with deferred
 * ports and prove nothing stale is previewed and nothing blocked, failed or
 * dismissed is ever published.
 */

import { describe, it, expect } from 'vitest';
import JSZip from 'jszip';
import { createOutlineReadModel, outlineToDomainNodes, type OutlineReadModel } from '../outline/outline-read-model';
import type { PublishResult } from '../../contracts/export-publish';
import { EXPORT_MIME_TYPES } from '../../adapters/platform/save-generated-file';
import { validatePptx } from '../../../tests/support/oracles/office-package.oracle';
import { projectWorkspaceProjectRow } from '../workspace/workspace-overview.projection';
import { exportSummaryPptx } from './export-summary-pptx.use-case';
import type { OverviewScope } from '../../contracts/view-scope';
import type { GeneratedPackage } from './publish-export';
import {
  captureSettledOverviewSnapshot,
  createOverviewExportController,
  type OverviewExportControllerPorts,
  type OverviewExportPreview,
  type OverviewProjectRef,
} from './overview-export-flow';

const PROJECT_A = '019ffe40-0000-7000-8000-000000000001';
const PROJECT_B = '019ffe40-0000-7000-8000-000000000002';
const THEME_ID = '019ffe40-0000-7000-8000-000000000010';
const FEATURE_ID = '019ffe40-0000-7000-8000-000000000011';

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function model(projectId: string, revision: number): OutlineReadModel {
  return createOutlineReadModel(projectId, revision, [
    {
      id: THEME_ID,
      parentId: null,
      title: 'Theme One',
      position: 0n,
      nodeType: 'Theme',
      startDate: '2026-01-01',
      endDate: '2026-06-30',
    },
    {
      id: FEATURE_ID,
      parentId: THEME_ID,
      title: 'Feature One',
      position: 0n,
      nodeType: 'Feature',
      effortPoints: 5,
      deliveryStatus: 'in_progress',
    },
  ]);
}

/** Per-project node-read gate: `entered` waits for the read, `release` unblocks it. */
interface NodeReadGate {
  entered: (projectId: string) => Promise<void>;
  release: (projectId: string) => void;
}

type ExportOutcome =
  | { ok: true; value: { bytes: ArrayBuffer; filename: string; mimeType: string } }
  | { ok: false; error: string };

/** Export gate: `entered` waits for the render, `resolve` settles it with any outcome. */
interface ExportGate {
  entered: () => Promise<void>;
  resolve: (outcome: ExportOutcome) => void;
}

/** Publish gate: `entered` waits for the publication, `resolve`/`reject` settles it. */
interface PublishGate {
  entered: () => Promise<void>;
  resolve: (result: PublishResult) => void;
  reject: (error: unknown) => void;
}

interface Fixture {
  ports: OverviewExportControllerPorts;
  previews: OverviewExportPreview[];
  statuses: string[];
  published: GeneratedPackage[];
  busy: () => boolean[];
  closeCount: () => number;
  openPreview: (projectId: string) => Promise<void>;
  confirm: (format?: 'docx' | 'pptx') => Promise<void>;
  closePreview: () => void;
  setProjects: (projects: readonly OverviewProjectRef[]) => void;
  setRevision: (revision: number) => void;
  revision: () => number;
  setSettledNow: (settled: boolean) => void;
  setSettleOutcome: (outcome: { ok: true } | { ok: false; reason: 'SaveNotSettled' | 'QueueNotSettled' }) => void;
  setSelectedProject: (projectId: string | null) => void;
  setExportFailure: (error: string | null) => void;
  setReadError: (error: Error | null) => void;
  setProjectsReadError: (error: Error | null) => void;
  onNodeRead: (hook: ((projectId: string) => void) | null) => void;
  gateNodeReads: (projectIds?: readonly string[]) => NodeReadGate;
  deferExport: () => () => void;
  gateExport: () => ExportGate;
  gatePublish: () => PublishGate;
  exportCalls: () => number;
  docxExportCalls: () => number;
  pptxExportCalls: () => number;
  setPublishRejection: (error: Error | null) => void;
}

function fixture(): Fixture {
  let projects: readonly OverviewProjectRef[] = [
    { id: PROJECT_A, name: 'Project A', revision: 3 },
    { id: PROJECT_B, name: 'Project B', revision: 1 },
  ];
  let settledNow = true;
  let settleOutcome: { ok: true } | { ok: false; reason: 'SaveNotSettled' | 'QueueNotSettled' } = { ok: true };
  let selectedProjectId: string | null = PROJECT_A;
  let exportFailure: string | null = null;
  let readError: Error | null = null;
  let projectsReadError: Error | null = null;
  let nodeReadHook: ((projectId: string) => void) | null = null;
  const gates = new Map<string, { entered: ReturnType<typeof deferred<boolean>>; released: ReturnType<typeof deferred<boolean>> }>();
  let exportGate: { entered: ReturnType<typeof deferred<boolean>>; outcome: ReturnType<typeof deferred<ExportOutcome>> } | null = null;
  let publishGate: { entered: ReturnType<typeof deferred<boolean>>; outcome: ReturnType<typeof deferred<PublishResult>> } | null = null;
  let exportCalls = 0;
  let docxExportCalls = 0;
  let pptxExportCalls = 0;
  let publishRejection: Error | null = null;

  const previews: OverviewExportPreview[] = [];
  const statuses: string[] = [];
  const published: GeneratedPackage[] = [];
  let closedCount = 0;
  const busy: boolean[] = [];

  const revisionOf = (projectId: string): number => projects.find((p) => p.id === projectId)?.revision ?? 0;

  // The fake store: a project only exists while it is listed, exactly like
  // `queryProjects()` over the real repository. A deleted project still resolves
  // an empty revision-0 model, which is why existence is proved by `queryProjects`.
  const ports: OverviewExportControllerPorts = {
    getSelectedProjectId: () => selectedProjectId,
    getViewMode: () => 'workspace',
    settle: async () => settleOutcome,
    isSettledNow: () => settledNow,
    queryProjects: async () => {
      if (projectsReadError) throw projectsReadError;
      return projects.map((p) => ({ ...p }));
    },
    queryProjectNodes: async (projectId) => {
      const gate = gates.get(projectId);
      if (gate) {
        gate.entered.resolve(true);
        await gate.released.promise;
        gates.delete(projectId);
      }
      nodeReadHook?.(projectId);
      if (readError) throw readError;
      return model(projectId, revisionOf(projectId));
    },
    queryDismissals: async () => [],
    onOpenPreview: (preview) => {
      previews.push(preview);
    },
    onClosePreview: () => {
      closedCount += 1;
    },
    onConfirmBusyChange: (value) => {
      busy.push(value);
    },
    onStatusMessage: (message) => {
      statuses.push(message);
    },
    exportDocumentDocx: async () => {
      exportCalls += 1;
      docxExportCalls += 1;
      if (exportFailure !== null) return { ok: false as const, error: exportFailure };
      const gate = exportGate;
      if (gate) {
        exportGate = null;
        gate.entered.resolve(true);
        return gate.outcome.promise;
      }
      return { ok: true as const, value: { bytes: new ArrayBuffer(8), filename: 'project-a-overview.docx', mimeType: 'x' } };
    },
    exportSummaryPptx: async () => {
      exportCalls += 1;
      pptxExportCalls += 1;
      if (exportFailure !== null) return { ok: false as const, error: exportFailure };
      const gate = exportGate;
      if (gate) {
        exportGate = null;
        gate.entered.resolve(true);
        return gate.outcome.promise;
      }
      return {
        ok: true as const,
        value: {
          bytes: new ArrayBuffer(8),
          filename: 'project-a-overview.pptx',
          mimeType: EXPORT_MIME_TYPES.pptx,
        },
      };
    },
    publishExport: async (pkg): Promise<PublishResult> => {
      published.push(pkg);
      const gate = publishGate;
      if (gate) {
        // One-shot: a replacement preview may register its own gate while this
        // publication is still pending.
        publishGate = null;
        gate.entered.resolve(true);
        return gate.outcome.promise;
      }
      // Some platform paths reject instead of resolving to a typed failure.
      if (publishRejection !== null) throw publishRejection;
      return { ok: true, filename: pkg.filename, savedVia: 'DownloadFallback' };
    },
    now: () => '2026-12-13T00:00:00.000Z',
  };
  const controller = createOverviewExportController(ports);

  return {
    ports,
    previews,
    statuses,
    published,
    busy: () => busy,
    closeCount: () => closedCount,
    openPreview: (projectId) => controller.openPreview(projectId),
    confirm: (format = 'docx') =>
      controller.confirmPreview(previews[previews.length - 1], format, {
        includeBriefs: true,
        includeOpenQuestions: true,
      }),
    closePreview: () => controller.closePreview(),
    setProjects: (next) => {
      projects = next;
    },
    setRevision: (next) => {
      projects = projects.map((p) => (p.id === PROJECT_A ? { ...p, revision: next } : p));
    },
    revision: () => revisionOf(PROJECT_A),
    setSettledNow: (next) => {
      settledNow = next;
    },
    setSettleOutcome: (next) => {
      settleOutcome = next;
    },
    setSelectedProject: (next) => {
      selectedProjectId = next;
    },
    setExportFailure: (error) => {
      exportFailure = error;
    },
    setReadError: (error) => {
      readError = error;
    },
    setProjectsReadError: (error) => {
      projectsReadError = error;
    },
    onNodeRead: (hook) => {
      nodeReadHook = hook;
    },
    gateNodeReads: (projectIds = [PROJECT_A, PROJECT_B]) => {
      const pending = projectIds.map((projectId) => {
        const gate = { entered: deferred<boolean>(), released: deferred<boolean>() };
        gates.set(projectId, gate);
        return gate;
      });
      void pending;
      return {
        entered: async (projectId) => {
          await gates.get(projectId)!.entered.promise;
        },
        release: (projectId) => gates.get(projectId)!.released.resolve(true),
      };
    },
    deferExport: () => {
      const pending = { entered: deferred<boolean>(), outcome: deferred<ExportOutcome>() };
      exportGate = pending;
      return () => pending.outcome.resolve({ ok: true, value: { bytes: new ArrayBuffer(8), filename: 'x.docx', mimeType: 'x' } });
    },
    gateExport: () => {
      const pending = { entered: deferred<boolean>(), outcome: deferred<ExportOutcome>() };
      exportGate = pending;
      return {
        entered: async () => {
          await pending.entered.promise;
        },
        resolve: (outcome) => pending.outcome.resolve(outcome),
      };
    },
    gatePublish: () => {
      const pending = { entered: deferred<boolean>(), outcome: deferred<PublishResult>() };
      publishGate = pending;
      return {
        entered: async () => {
          await pending.entered.promise;
        },
        resolve: (result) => pending.outcome.resolve(result),
        reject: (error) => pending.outcome.reject(error),
      };
    },
    exportCalls: () => exportCalls,
    docxExportCalls: () => docxExportCalls,
    pptxExportCalls: () => pptxExportCalls,
    setPublishRejection: (error) => {
      publishRejection = error;
    },
  };
}

describe('captureSettledOverviewSnapshot', () => {
  it('re-reads once and blocks with SnapshotInvalidated when every attempt is unstable', async () => {
    let revision = 1;
    let reads = 0;
    const result = await captureSettledOverviewSnapshot({
      projectId: PROJECT_A,
      settle: async () => ({ ok: true }),
      isSettledNow: () => true,
      isStillActive: () => true,
      queryProjects: async () => [{ id: PROJECT_A, name: 'Project A', revision }],
      queryProjectNodes: async () => {
        reads += 1;
        // A command completes while this read is in flight: the model is stamped
        // with the revision that moved, so pre/model/post never agree.
        const stamped = revision;
        revision += 1;
        return model(PROJECT_A, stamped);
      },
      queryDismissals: async () => [],
      maxAttempts: 2,
    });
    expect(result).toEqual({ ok: false, reason: 'SnapshotInvalidated' });
    expect(reads).toBe(2);
  });

  it('succeeds on the retry when the second read is stable', async () => {
    let revision = 1;
    let reads = 0;
    const result = await captureSettledOverviewSnapshot({
      projectId: PROJECT_A,
      settle: async () => ({ ok: true }),
      isSettledNow: () => true,
      isStillActive: () => true,
      queryProjects: async () => [{ id: PROJECT_A, name: 'Project A', revision }],
      queryProjectNodes: async () => {
        reads += 1;
        const stamped = revision;
        if (reads === 1) {
          // The command completes while this read is in flight.
          revision = 2;
        }
        return model(PROJECT_A, stamped);
      },
      queryDismissals: async () => [],
      maxAttempts: 2,
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.model.projectRevision).toBe(2);
    expect(reads).toBe(2);
  });

  it('blocks a deleted project even though the node read fabricates revision 0', async () => {
    const result = await captureSettledOverviewSnapshot({
      projectId: PROJECT_A,
      settle: async () => ({ ok: true }),
      isSettledNow: () => true,
      isStillActive: () => true,
      queryProjects: async () => [],
      queryProjectNodes: async () => model(PROJECT_A, 0),
      queryDismissals: async () => [],
    });
    expect(result).toEqual({ ok: false, reason: 'ProjectMissing' });
  });

  it('proceeds for a legitimate empty revision-0 project that is listed', async () => {
    const result = await captureSettledOverviewSnapshot({
      projectId: PROJECT_A,
      settle: async () => ({ ok: true }),
      isSettledNow: () => true,
      isStillActive: () => true,
      queryProjects: async () => [{ id: PROJECT_A, name: 'Empty', revision: 0 }],
      queryProjectNodes: async () => createOutlineReadModel(PROJECT_A, 0, []),
      queryDismissals: async () => [],
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.model.projectRevision).toBe(0);
      expect(result.project.name).toBe('Empty');
    }
  });

  it('reports ReadFailed when a read throws', async () => {
    const result = await captureSettledOverviewSnapshot({
      projectId: PROJECT_A,
      settle: async () => ({ ok: true }),
      isSettledNow: () => true,
      isStillActive: () => true,
      queryProjects: async () => [{ id: PROJECT_A, name: 'Project A', revision: 1 }],
      queryProjectNodes: async () => {
        throw new Error('disk gone');
      },
      queryDismissals: async () => [],
    });
    expect(result).toEqual({ ok: false, reason: 'ReadFailed' });
  });
});

describe('createOverviewExportController — preview', () => {
  it('opens a preview with the formatted Overview scope sentence', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    expect(fx.previews).toHaveLength(1);
    expect(fx.previews[0].scope.kind).toBe('Overview');
    expect(fx.previews[0].format).toBe('docx');
    expect(fx.previews[0].sentence).toBe('Overview: Project A · 1 theme · 1 feature');
    expect(fx.previews[0].docxCounts).toEqual({
      sectionCount: 0,
      sectionBriefCount: 0,
      criterionBriefCount: 0,
      briefItemCount: 0,
      itemsWithCriteriaCount: 0,
      acceptanceCriteriaCount: 0,
      openQuestionItemCount: 0,
      openQuestionCount: 0,
    });
    expect(fx.statuses).toEqual([]);
  });

  it('detects a command completing mid-read and re-reads the settled newer revision', async () => {
    const fx = fixture();
    const gate = fx.gateNodeReads();
    const opening = fx.openPreview(PROJECT_A);
    await gate.entered(PROJECT_A);
    // The command completes while the node read is pending: the revision moves
    // and the queue is settled again.
    fx.setRevision(4);
    gate.release(PROJECT_A);
    await opening;

    expect(fx.previews).toHaveLength(1);
    expect(fx.previews[0].scope.projectRevision).toBe(4);
    expect(fx.statuses).toEqual([]);
  });

  it('blocks with SnapshotInvalidated when the retry is still unstable', async () => {
    const fx = fixture();
    // Every read is overtaken by a command: neither attempt has matching
    // pre/model/post revisions, so no preview may open.
    fx.onNodeRead(() => fx.setRevision(fx.revision() + 1));
    await fx.openPreview(PROJECT_A);
    expect(fx.previews).toHaveLength(0);
    expect(fx.statuses).toEqual(['Export blocked: the project changed while preparing the export.']);
  });

  it('ignores a superseded out-of-order preview after a shelf-project switch', async () => {
    const fx = fixture();
    const gate = fx.gateNodeReads();
    const openingA = fx.openPreview(PROJECT_A);
    await gate.entered(PROJECT_A);

    // The user selects project B from the shelf and previews it.
    fx.setSelectedProject(PROJECT_B);
    const openingB = fx.openPreview(PROJECT_B);
    await gate.entered(PROJECT_B);

    // B resolves first, A resolves last.
    gate.release(PROJECT_B);
    await openingB;
    gate.release(PROJECT_A);
    await openingA;

    expect(fx.previews).toHaveLength(1);
    expect(fx.previews[0].scope.projectId).toBe(PROJECT_B);
    expect(fx.statuses).toEqual([]);
  });

  it('reports settlement failures and the missing project without opening a preview', async () => {
    const fx = fixture();
    fx.setSettleOutcome({ ok: false, reason: 'SaveNotSettled' });
    await fx.openPreview(PROJECT_A);
    expect(fx.previews).toHaveLength(0);
    expect(fx.statuses).toEqual(['Export blocked: a brief is still saving. Try the export again in a moment.']);

    fx.setSettleOutcome({ ok: false, reason: 'QueueNotSettled' });
    await fx.openPreview(PROJECT_A);
    expect(fx.statuses[1]).toBe('Export blocked: the command queue is not settled.');

    fx.setSettleOutcome({ ok: true });
    fx.setProjects([{ id: PROJECT_B, name: 'Project B', revision: 1 }]);
    await fx.openPreview(PROJECT_A);
    expect(fx.statuses[2]).toBe('Export blocked: the project no longer exists.');
    expect(fx.previews).toHaveLength(0);
  });

  it('previews and exports a legitimate empty revision-0 project', async () => {
    const fx = fixture();
    fx.setProjects([{ id: PROJECT_A, name: 'Empty', revision: 0 }]);
    await fx.openPreview(PROJECT_A);
    expect(fx.previews).toHaveLength(1);
    expect(fx.previews[0].scope.projectRevision).toBe(0);

    await fx.confirm();
    expect(fx.published).toHaveLength(1);
    expect(fx.published[0].sourceProjectRevision).toBe(0);
  });
});

describe('createOverviewExportController — confirm', () => {
  it('publishes once on the happy path and closes the preview', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    await fx.confirm();
    expect(fx.exportCalls()).toBe(1);
    expect(fx.published).toHaveLength(1);
    expect(fx.published[0].sourceProjectRevision).toBe(3);
    expect(fx.statuses).toEqual(['Exported project-a-overview.docx.']);
    // busy true on entry, false on exit.
    expect(fx.busy()).toEqual([true, false]);
  });

  it('blocks a save that starts while the confirm read is pending', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    const gate = fx.gateNodeReads();
    const confirming = fx.confirm();
    await gate.entered(PROJECT_A);
    // A brief save starts during the confirm read.
    fx.setSettledNow(false);
    gate.release(PROJECT_A);
    await confirming;
    expect(fx.published).toHaveLength(0);
    expect(fx.statuses).toEqual(['Export blocked: the project changed while preparing the export.']);
  });

  it('never retries on confirm, so a mid-read revision change blocks instead of re-reading', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    const gate = fx.gateNodeReads();
    const confirming = fx.confirm();
    await gate.entered(PROJECT_A);
    // The command completes while the read is pending, leaving a mismatch.
    fx.setRevision(4);
    gate.release(PROJECT_A);
    await confirming;
    // The previewed revision is 3 while the model is stamped 4 → blocked.
    expect(fx.published).toHaveLength(0);
    expect(fx.statuses).toEqual(['Export blocked: the project changed while preparing the export.']);
  });

  it('blocks a save that starts while the render is pending', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    const release = fx.deferExport();
    const confirming = fx.confirm();
    // Let the confirm read settle, then start a save during the render.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    fx.setSettledNow(false);
    release();
    await confirming;
    expect(fx.published).toHaveLength(0);
    expect(fx.statuses).toEqual(['Export blocked: pending edits started before export finished.']);
  });

  it('blocks a stale revision between preview and confirm with the ScopeStale message', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    fx.setRevision(9);
    await fx.confirm();
    expect(fx.published).toHaveLength(0);
    expect(fx.statuses[0]).toContain('The project changed (revision 3 → 9)');
  });

  // FP-f56aecbb (Slice 3b) intentionally replaces Slice 3a's "blocks PowerPoint"
  // guard: an Overview preview confirmed as PowerPoint now publishes a deck.
  it('publishes an Overview PowerPoint deck on the happy path without calling the Word exporter', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    await fx.confirm('pptx');

    expect(fx.pptxExportCalls()).toBe(1);
    expect(fx.docxExportCalls()).toBe(0);
    expect(fx.published).toHaveLength(1);
    expect(fx.published[0].filename).toBe('project-a-overview.pptx');
    expect(fx.published[0].mimeType).toBe(EXPORT_MIME_TYPES.pptx);
    expect(fx.published[0].sourceProjectRevision).toBe(3);
    expect(fx.statuses).toEqual(['Exported project-a-overview.pptx.']);
    expect(fx.busy()).toEqual([true, false]);
  });

  it('falls back to the PPTX mime type when the exporter reports an empty one', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    const gate = fx.gateExport();
    const confirming = fx.confirm('pptx');
    await gate.entered();
    gate.resolve({ ok: true, value: { bytes: new ArrayBuffer(8), filename: 'project-a-overview.pptx', mimeType: '' } });
    await confirming;

    expect(fx.published).toHaveLength(1);
    expect(fx.published[0].mimeType).toBe(EXPORT_MIME_TYPES.pptx);
    expect(fx.published[0].filename).toBe('project-a-overview.pptx');
  });

  it('blocks a failed Overview PowerPoint render without publishing', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    fx.setExportFailure('renderer exploded');
    await fx.confirm('pptx');
    expect(fx.published).toHaveLength(0);
    expect(fx.statuses).toEqual(['Export failed: renderer exploded']);
  });

  it('reports a rejected publication while the Overview PowerPoint preview is live', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    fx.setPublishRejection(new Error('object URL unavailable'));
    // A rejected publication must not reject the confirmation promise.
    await fx.confirm('pptx');

    expect(fx.published).toHaveLength(1);
    expect(fx.statuses).toHaveLength(1);
    expect(fx.statuses[0]).toContain('The generated document could not be saved: object URL unavailable');
    expect(fx.closeCount()).toBe(1);
    expect(fx.busy()).toEqual([true, false]);
  });

  it('suppresses a rejected publication for a dismissed preview and leaves the replacement untouched', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    const gateA = fx.gatePublish();
    const confirmingA = fx.confirm('pptx');
    await gateA.entered();

    // The user dismisses A and reopens a replacement preview for the same project.
    fx.closePreview();
    await fx.openPreview(PROJECT_A);
    const closedBefore = fx.closeCount();
    gateA.reject(new Error('object URL unavailable'));
    await confirmingA;

    expect(fx.statuses).toEqual([]);
    expect(fx.closeCount()).toBe(closedBefore);
    // The replacement preview still publishes and reports its own feedback.
    await fx.confirm('pptx');
    expect(fx.published).toHaveLength(2);
    expect(fx.statuses).toEqual(['Exported project-a-overview.pptx.']);
    expect(fx.closeCount()).toBe(closedBefore + 1);
  });

  it('keeps an in-flight replacement confirmation busy and locked when a dismissed publication rejects late', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    const gateA = fx.gatePublish();
    const confirmingA = fx.confirm('pptx');
    await gateA.entered();

    fx.closePreview();
    await fx.openPreview(PROJECT_A);
    const gateB = fx.gatePublish();
    const confirmingB = fx.confirm('docx');
    await gateB.entered();
    const busyBefore = [...fx.busy()];
    const closedBefore = fx.closeCount();
    const exportsBefore = fx.exportCalls();

    gateA.reject(new Error('object URL unavailable'));
    await confirmingA;
    expect(fx.statuses).toEqual([]);
    expect(fx.closeCount()).toBe(closedBefore);
    expect(fx.busy()).toEqual(busyBefore);
    // B is still confirming, so a duplicate confirm remains a no-op.
    await fx.confirm('docx');
    expect(fx.exportCalls()).toBe(exportsBefore);

    gateB.resolve({ ok: true, filename: 'fresh-b.docx', savedVia: 'DownloadFallback' });
    await confirmingB;
    expect(fx.statuses).toEqual(['Exported fresh-b.docx.']);
    expect(fx.closeCount()).toBe(closedBefore + 1);
  });

  it('refuses a stale Overview PowerPoint preview before rendering', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    fx.setRevision(9);
    await fx.confirm('pptx');
    expect(fx.pptxExportCalls()).toBe(0);
    expect(fx.published).toHaveLength(0);
    expect(fx.statuses[0]).toContain('The project changed (revision 3 → 9)');
  });

  it('refuses an Overview PowerPoint render overtaken by a newer revision', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    const gate = fx.gateExport();
    const confirming = fx.confirm('pptx');
    await gate.entered();
    fx.setRevision(4);
    gate.resolve({ ok: true, value: { bytes: new ArrayBuffer(8), filename: 'stale.pptx', mimeType: EXPORT_MIME_TYPES.pptx } });
    await confirming;
    expect(fx.published).toHaveLength(0);
    expect(fx.statuses).toHaveLength(1);
    expect(fx.statuses[0]).toContain('The project changed (revision 3 → 4)');
  });

  it('publishes nothing when the Overview PowerPoint preview is dismissed mid-render', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    const release = fx.deferExport();
    const confirming = fx.confirm('pptx');
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    fx.closePreview();
    release();
    await confirming;
    expect(fx.published).toHaveLength(0);
  });

  it('suppresses a late rejected Overview PowerPoint publication after dismissal', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    const gate = fx.gatePublish();
    const confirming = fx.confirm('pptx');
    await gate.entered();
    fx.closePreview();
    const closedBefore = fx.closeCount();
    gate.reject(new Error('object URL unavailable'));
    await confirming;
    expect(fx.statuses).toEqual([]);
    expect(fx.closeCount()).toBe(closedBefore);
  });

  it('blocks a project deleted between preview and confirm', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    fx.setProjects([{ id: PROJECT_B, name: 'Project B', revision: 1 }]);
    await fx.confirm();
    expect(fx.published).toHaveLength(0);
    expect(fx.statuses).toEqual(['Export blocked: the project no longer exists.']);
  });

  it('blocks a failed render', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    expect(fx.ports).toBeTruthy();
    fx.setExportFailure('worker crashed');
    await fx.confirm();
    expect(fx.published).toHaveLength(0);
    expect(fx.statuses[fx.statuses.length - 1]).toBe('Export failed: worker crashed');
  });

  it('ignores a duplicate confirm while the first is still in flight', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    const gate = fx.gateNodeReads();
    const first = fx.confirm();
    const second = fx.confirm();
    await gate.entered(PROJECT_A);
    gate.release(PROJECT_A);
    await Promise.all([first, second]);
    expect(fx.exportCalls()).toBe(1);
    expect(fx.published).toHaveLength(1);
  });

  it('publishes nothing when the preview is closed during a pending confirm read', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    const gate = fx.gateNodeReads();
    const confirming = fx.confirm();
    await gate.entered(PROJECT_A);
    // The user hits Cancel/Escape while the confirm read is in flight.
    fx.closePreview();
    gate.release(PROJECT_A);
    await confirming;
    expect(fx.published).toHaveLength(0);
    expect(fx.exportCalls()).toBe(0);
  });

  it('publishes nothing when the preview is closed during the render', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    const release = fx.deferExport();
    const confirming = fx.confirm();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    fx.closePreview();
    release();
    await confirming;
    expect(fx.published).toHaveLength(0);
  });

  it('blocks a command that completes during the render even though the queue settles again', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    const gate = fx.gateExport();
    const confirming = fx.confirm();
    await gate.entered();
    // Revision 4 commits and drains while revision 3 is still rendering: the
    // queue is settled again, so only a fresh project read can catch this.
    fx.setRevision(4);
    gate.resolve({ ok: true, value: { bytes: new ArrayBuffer(8), filename: 'stale.docx', mimeType: 'x' } });
    await confirming;
    expect(fx.published).toHaveLength(0);
    expect(fx.statuses).toHaveLength(1);
    expect(fx.statuses[0]).toContain('The project changed (revision 3 → 4)');
  });

  it('blocks when the project is deleted while the render is pending', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    const gate = fx.gateExport();
    const confirming = fx.confirm();
    await gate.entered();
    fx.setProjects([{ id: PROJECT_B, name: 'Project B', revision: 1 }]);
    gate.resolve({ ok: true, value: { bytes: new ArrayBuffer(8), filename: 'deleted.docx', mimeType: 'x' } });
    await confirming;
    expect(fx.published).toHaveLength(0);
    expect(fx.statuses).toEqual(['Export blocked: the project no longer exists.']);
  });

  it('blocks when the project list cannot be re-read after the render', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    const gate = fx.gateExport();
    const confirming = fx.confirm();
    await gate.entered();
    fx.setProjectsReadError(new Error('storage offline'));
    gate.resolve({ ok: true, value: { bytes: new ArrayBuffer(8), filename: 'unread.docx', mimeType: 'x' } });
    await confirming;
    expect(fx.published).toHaveLength(0);
    expect(fx.statuses).toEqual(['Export blocked: the project could not be read.']);
  });

  it('keeps a newer preview untouched when a dismissed render fails late', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    const gate = fx.gateExport();
    const confirmingA = fx.confirm();
    await gate.entered();
    // The user dismisses A and previews B while A's render is still pending.
    fx.closePreview();
    fx.setSelectedProject(PROJECT_B);
    await fx.openPreview(PROJECT_B);
    const closedBefore = fx.closeCount();
    gate.resolve({ ok: false, error: 'worker crashed' });
    await confirmingA;
    // A stays silent and leaves B's modal and confirmation lock alone.
    expect(fx.statuses).toEqual([]);
    expect(fx.closeCount()).toBe(closedBefore);
    await fx.confirm();
    expect(fx.published).toHaveLength(1);
    expect(fx.published[0].sourceProjectRevision).toBe(1);
  });

  it('keeps a newer preview untouched when a dismissed confirm read fails late', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    const gate = fx.gateNodeReads([PROJECT_A]);
    const confirmingA = fx.confirm();
    await gate.entered(PROJECT_A);
    // The user dismisses A and previews B while A's confirm read is still pending.
    fx.closePreview();
    fx.setSelectedProject(PROJECT_B);
    await fx.openPreview(PROJECT_B);
    const closedBefore = fx.closeCount();
    fx.setReadError(new Error('disk gone'));
    gate.release(PROJECT_A);
    await confirmingA;
    expect(fx.statuses).toEqual([]);
    expect(fx.closeCount()).toBe(closedBefore);
    fx.setReadError(null);
    await fx.confirm();
    expect(fx.published).toHaveLength(1);
    expect(fx.published[0].sourceProjectRevision).toBe(1);
  });

  it('suppresses stale publication success feedback and leaves a same-project replacement preview open when dismissed mid-publish', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    const gateA = fx.gatePublish();
    const confirmingA = fx.confirm();
    await gateA.entered();
    // The user dismisses A and reopens a replacement preview for the same project,
    // so only the preview id separates the two confirmations.
    fx.closePreview();
    await fx.openPreview(PROJECT_A);
    const closedBefore = fx.closeCount();
    gateA.resolve({ ok: true, filename: 'stale-a.docx', savedVia: 'DownloadFallback' });
    await confirmingA;
    expect(fx.statuses).toEqual([]);
    expect(fx.closeCount()).toBe(closedBefore);
    // The replacement preview still publishes and reports its own feedback.
    await fx.confirm();
    expect(fx.published).toHaveLength(2);
    expect(fx.published[1].sourceProjectRevision).toBe(3);
    expect(fx.statuses).toEqual(['Exported project-a-overview.docx.']);
    expect(fx.closeCount()).toBe(closedBefore + 1);
  });

  it('keeps an in-flight replacement confirmation locked and busy when a dismissed publication completes late', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    const gateA = fx.gatePublish();
    const confirmingA = fx.confirm();
    await gateA.entered();
    fx.closePreview();
    await fx.openPreview(PROJECT_A);
    const gateB = fx.gatePublish();
    const confirmingB = fx.confirm();
    await gateB.entered();
    const busyBefore = [...fx.busy()];
    expect(busyBefore).toEqual([true, false, true]);
    const closedBefore = fx.closeCount();
    const exportsBefore = fx.exportCalls();
    expect(exportsBefore).toBe(2);
    gateA.resolve({ ok: true, filename: 'stale-a.docx', savedVia: 'DownloadFallback' });
    await confirmingA;
    expect(fx.statuses).toEqual([]);
    expect(fx.closeCount()).toBe(closedBefore);
    expect(fx.busy()).toEqual(busyBefore);
    // B is still confirming: a duplicate confirm must remain a no-op.
    await fx.confirm();
    expect(fx.exportCalls()).toBe(exportsBefore);
    expect(fx.published).toHaveLength(2);
    gateB.resolve({ ok: true, filename: 'fresh-b.docx', savedVia: 'DownloadFallback' });
    await confirmingB;
    expect(fx.statuses).toEqual(['Exported fresh-b.docx.']);
    expect(fx.closeCount()).toBe(closedBefore + 1);
    expect(fx.busy()).toEqual([true, false, true, false]);
  });

  it('does not overwrite newer preview feedback when a dismissed publication fails late', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    const gate = fx.gatePublish();
    const confirmingA = fx.confirm();
    await gate.entered();
    // A is dismissed and a replacement preview on another project completes first.
    fx.closePreview();
    fx.setSelectedProject(PROJECT_B);
    await fx.openPreview(PROJECT_B);
    await fx.confirm();
    expect(fx.statuses).toEqual(['Exported project-a-overview.docx.']);
    const closedBefore = fx.closeCount();
    gate.resolve({ ok: false, failure: { kind: 'PublicationFailed', detail: 'disk full' } });
    await confirmingA;
    expect(fx.statuses).toHaveLength(1);
    expect(fx.statuses).toEqual(['Exported project-a-overview.docx.']);
    expect(fx.closeCount()).toBe(closedBefore);
  });

  it('suppresses stale publication feedback when the selected project changes mid-publish without closing', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    const gate = fx.gatePublish();
    const confirming = fx.confirm();
    await gate.entered();
    // The project switch happens without a modal close.
    fx.setSelectedProject(PROJECT_B);
    gate.resolve({ ok: true, filename: 'stale-a.docx', savedVia: 'DownloadFallback' });
    await confirming;
    expect(fx.statuses).toEqual([]);
    expect(fx.closeCount()).toBe(0);
    // The finally block still clears the confirmation lock for the owning preview.
    expect(fx.busy()).toEqual([true, false]);
  });
});

describe('createOverviewExportController — settlement failures', () => {
  it('maps every snapshot refusal to an Export blocked message and closes', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    fx.setSettleOutcome({ ok: false, reason: 'SaveNotSettled' });
    await fx.confirm();
    expect(fx.statuses).toEqual(['Export blocked: a brief is still saving. Try the export again in a moment.']);

    fx.setSettleOutcome({ ok: true });
    await fx.openPreview(PROJECT_A);
    fx.setSettleOutcome({ ok: false, reason: 'QueueNotSettled' });
    await fx.confirm();
    expect(fx.statuses[1]).toBe('Export blocked: the command queue is not settled.');

    fx.setSettleOutcome({ ok: true });
    await fx.openPreview(PROJECT_A);
    fx.setReadError(new Error('read failed'));
    await fx.confirm();
    expect(fx.statuses[2]).toBe('Export blocked: the project could not be read.');
    expect(fx.published).toHaveLength(0);
  });
});

describe('OverviewScope immutability', () => {
  it('freezes the scope the preview carries', async () => {
    const fx = fixture();
    await fx.openPreview(PROJECT_A);
    const scope = fx.previews[0].scope as OverviewScope;
    expect(Object.isFrozen(scope)).toBe(true);
    expect(Object.isFrozen(scope.orderedNodeIds)).toBe(true);
    expect(Object.isFrozen(scope.project)).toBe(true);
  });
});

describe('createOverviewExportController — Overview PowerPoint parity', () => {
  /** Slide XML text runs, decoded, so assertions speak in rendered words. */
  async function deckText(bytes: ArrayBuffer): Promise<string> {
    const zip = await JSZip.loadAsync(bytes);
    const parts = Object.keys(zip.files)
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
      .sort((a, b) => Number(a.replace(/\D/g, '')) - Number(b.replace(/\D/g, '')));
    const texts: string[] = [];
    for (const part of parts) {
      const xml = await zip.file(part)!.async('string');
      const pattern = /<a:t>([^<]*)<\/a:t>/g;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(xml)) !== null) {
        texts.push(
          match[1]
            .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
            .replace(/&apos;/g, "'").replace(/&amp;/g, '&'),
        );
      }
    }
    return texts.join('\n');
  }

  /** The production wiring: only the export port is real, everything else is the fake store. */
  function parityFixture(): { fx: ReturnType<typeof fixture>; readModel: OutlineReadModel; published: GeneratedPackage[] } {
    const fx = fixture();
    const readModel = model(PROJECT_A, 3);
    const ports: OverviewExportControllerPorts = {
      ...fx.ports,
      queryProjectNodes: async () => readModel,
      exportSummaryPptx,
    };
    const controller = createOverviewExportController(ports);
    return {
      fx: {
        ...fx,
        openPreview: (projectId) => controller.openPreview(projectId),
        confirm: (format = 'docx') =>
          controller.confirmPreview(fx.previews[fx.previews.length - 1], format, {
            includeBriefs: true, includeOpenQuestions: true,
          }),
        closePreview: () => controller.closePreview(),
      },
      readModel,
      published: fx.published,
    };
  }

  it('publishes a real Overview .pptx whose slides match the on-screen rollup row', async () => {
    const { fx, readModel } = parityFixture();
    await fx.openPreview(PROJECT_A);
    await fx.confirm('pptx');

    expect(fx.published).toHaveLength(1);
    const pkg = fx.published[0];
    expect(pkg.filename).toBe('project-a-overview.pptx');
    expect(pkg.mimeType).toBe(EXPORT_MIME_TYPES.pptx);
    expect(pkg.sourceProjectRevision).toBe(3);
    expect(fx.statuses).toEqual(['Exported project-a-overview.pptx.']);

    const bytes = pkg.bytes.buffer.slice(
      pkg.bytes.byteOffset, pkg.bytes.byteOffset + pkg.bytes.byteLength,
    ) as ArrayBuffer;
    expect((await validatePptx(bytes)).valid).toBe(true);

    // The on-screen authority for the exact same settled snapshot.
    const row = projectWorkspaceProjectRow({
      projectId: PROJECT_A, projectName: 'Project A', projectRevision: 3,
      nodes: outlineToDomainNodes(readModel), phases: [], unlockEdges: [], dismissals: [],
    });
    const text = await deckText(bytes);
    expect(text).toContain('Project A');
    expect(text).toContain('Portfolio Overview Summary');
    expect(text).toContain('Project Rollup');
    expect(text).toContain('Theme Rollup');
    expect(text).toContain(String(row.featureCount));
    expect(text).toContain(`${row.statusCounts.inProgress} In progress`);
    expect(text).toContain(`${row.points.done} of ${row.points.total}`);
    for (const theme of row.themes) {
      expect(text).toContain(theme.themeName);
    }
    expect(text).toContain('2026-01-01 → 2026-06-30');
  });
});
