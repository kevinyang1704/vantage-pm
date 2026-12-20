/** Portfolio Overview export flow (ViewScope 'Overview'): pure orchestration, no I/O, clock or DOM. */

import type { FindingDismissal } from '../../contracts/analysis-protocol';
import type { DocxExportOptions } from '../../contracts/document';
import type { ExportFormat } from '../../contracts/export-protocol';
import type { OverviewScope } from '../../contracts/view-scope';
import { outlineToDomainNodes, type OutlineReadModel } from '../outline/outline-read-model';
import type { ExportFailure, PublishResult } from '../../contracts/export-publish';
import { formatExportFailure } from '../../adapters/ui/export-feedback';
import { checkExportScopeFresh, type GeneratedPackage } from './publish-export';
import { formatExportScopeSentence } from './format-export-scope-sentence';
import { resolveOverviewExportScope, summarizeDocxExportCounts } from './project-document';
import { EXPORT_MIME_TYPES } from '../../adapters/platform/save-generated-file';
import type { exportDocumentDocx } from './export-document-docx.use-case';
import type { exportSummaryPptx } from './export-summary-pptx.use-case';

export interface OverviewProjectRef {
  readonly id: string;
  readonly name: string;
  readonly revision: number;
}

export type OverviewSettleOutcome = Readonly<{ ok: true } | { ok: false; reason: 'SaveNotSettled' | 'QueueNotSettled' }>;
export type OverviewSnapshotFailureReason = 'Superseded' | 'SaveNotSettled' | 'QueueNotSettled' | 'ReadFailed' | 'ProjectMissing' | 'SnapshotInvalidated';
export type OverviewSnapshotResult =
  | Readonly<{ ok: true; project: OverviewProjectRef; model: OutlineReadModel; dismissals: readonly FindingDismissal[] }>
  | Readonly<{ ok: false; reason: OverviewSnapshotFailureReason }>;

export interface CaptureSettledOverviewSnapshotInput {
  readonly projectId: string;
  /** Drains pending saves and the command queue for this project. */
  readonly settle: (projectId: string) => Promise<OverviewSettleOutcome>;
  readonly isSettledNow: () => boolean;
  /** False once superseded (newer preview, dismissed modal, switched project). */
  readonly isStillActive: () => boolean;
  readonly queryProjects: () => Promise<readonly OverviewProjectRef[]>;
  readonly queryProjectNodes: (projectId: string) => Promise<OutlineReadModel>;
  readonly queryDismissals: (projectId: string) => Promise<readonly FindingDismissal[]>;
  /** Preview re-reads once; confirm never silently retries. */
  readonly maxAttempts?: number;
}

// `queryProjects()` proves existence: a deleted project fabricates an empty revision-0 node read.
const findOverviewProject = async (
  queryProjects: () => Promise<readonly OverviewProjectRef[]>, projectId: string,
): Promise<OverviewProjectRef | undefined> => (await queryProjects()).find((p) => p.id === projectId);

/** Capture a settled, revision-stable Overview snapshot. */
export async function captureSettledOverviewSnapshot(input: CaptureSettledOverviewSnapshotInput): Promise<OverviewSnapshotResult> {
  const maxAttempts = Math.max(1, input.maxAttempts ?? 2);
  const fail = (reason: OverviewSnapshotFailureReason) => Object.freeze({ ok: false as const, reason });
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (!input.isStillActive()) return fail('Superseded');
    const settled = await input.settle(input.projectId);
    // A superseded read reports nothing: the user is looking at something else by now.
    if (!input.isStillActive()) return fail('Superseded');
    if (!settled.ok) return fail(settled.reason);

    let preProject: OverviewProjectRef | undefined;
    let postProject: OverviewProjectRef | undefined;
    let model: OutlineReadModel;
    let dismissals: readonly FindingDismissal[];
    try {
      preProject = await findOverviewProject(input.queryProjects, input.projectId);
      if (!input.isStillActive()) return fail('Superseded');
      if (!preProject) return fail('ProjectMissing');
      [model, dismissals] = await Promise.all([input.queryProjectNodes(input.projectId), input.queryDismissals(input.projectId)]);
      if (!input.isStillActive()) return fail('Superseded');
      postProject = await findOverviewProject(input.queryProjects, input.projectId);
      if (!input.isStillActive()) return fail('Superseded');
      if (!postProject) return fail('ProjectMissing');
    } catch {
      return fail(input.isStillActive() ? 'ReadFailed' : 'Superseded');
    }
    // A command that completed during the read bumped the revision without
    // leaving anything pending, so settlement alone cannot catch it.
    const stable =
      input.isSettledNow() &&
      preProject.revision === model.projectRevision &&
      postProject.revision === model.projectRevision &&
      preProject.name === postProject.name;
    if (!stable) {
      if (attempt < maxAttempts) continue;
      return fail('SnapshotInvalidated');
    }
    return Object.freeze({ ok: true as const, project: postProject, model, dismissals });
  }
  return fail('SnapshotInvalidated');
}

/** The preview the modal shows; `previewId` guards confirmation currency. */
export interface OverviewExportPreview {
  readonly previewId: number;
  readonly sentence: string;
  readonly scope: OverviewScope;
  readonly format: ExportFormat;
  readonly docxCounts: ReturnType<typeof summarizeDocxExportCounts>;
}

export interface OverviewExportControllerPorts {
  readonly getSelectedProjectId: () => string | null;
  readonly getViewMode: () => 'workspace' | 'project';
  readonly settle: (projectId: string) => Promise<OverviewSettleOutcome>;
  readonly isSettledNow: (projectId: string) => boolean;
  readonly queryProjects: () => Promise<readonly OverviewProjectRef[]>;
  readonly queryProjectNodes: (projectId: string) => Promise<OutlineReadModel>;
  readonly queryDismissals: (projectId: string) => Promise<readonly FindingDismissal[]>;
  readonly onOpenPreview: (preview: OverviewExportPreview) => void;
  readonly onClosePreview: () => void;
  readonly onConfirmBusyChange: (busy: boolean) => void;
  readonly onStatusMessage: (message: string) => void;
  readonly exportDocumentDocx: typeof exportDocumentDocx;
  readonly exportSummaryPptx: typeof exportSummaryPptx;
  readonly publishExport: (pkg: GeneratedPackage) => Promise<PublishResult>;
  /** Injected clock (FR-55); defaults to the wall clock. */
  readonly now?: () => string;
  readonly locale?: string;
}

export interface OverviewExportController {
  openPreview: (projectId: string) => Promise<void>;
  closePreview: () => void;
  confirmPreview: (preview: OverviewExportPreview, format: ExportFormat, docxOptions: DocxExportOptions) => Promise<void>;
}

const SNAPSHOT_BLOCK_MESSAGES: Readonly<Record<OverviewSnapshotFailureReason, string>> = Object.freeze({
  Superseded: 'Export blocked: a newer export request replaced this one.',
  SaveNotSettled: 'Export blocked: a brief is still saving. Try the export again in a moment.',
  QueueNotSettled: 'Export blocked: the command queue is not settled.',
  ReadFailed: 'Export blocked: the project could not be read.',
  ProjectMissing: 'Export blocked: the project no longer exists.',
  SnapshotInvalidated: 'Export blocked: the project changed while preparing the export.',
});

const PENDING_EDITS_BLOCK_MESSAGE = 'Export blocked: pending edits started before export finished.';

function formatFailure(failure: ExportFailure): string {
  const feedback = formatExportFailure(failure);
  return `${feedback.cause} ${feedback.resultingState}`;
}

function buildOverviewScope(project: OverviewProjectRef, model: OutlineReadModel, dismissals: readonly FindingDismissal[]): OverviewScope {
  return resolveOverviewExportScope({
    projectId: project.id, projectName: project.name, projectRevision: model.projectRevision,
    nodes: outlineToDomainNodes(model), phases: model.phases ?? [], unlockEdges: model.unlockEdges ?? [],
    dismissals,
  });
}

export function createOverviewExportController(ports: OverviewExportControllerPorts): OverviewExportController {
  let previewRequestToken = 0;
  let activePreviewId = 0;
  let confirmInFlight = false;
  const now = ports.now ?? (() => new Date().toISOString());
  const locale = ports.locale ?? 'en-US';
  const openQuestionsByNode = (model: OutlineReadModel) => new Map(model.nodes.map((n) => [n.id, n.openQuestions]));
  const capture = (projectId: string, isStillActive: () => boolean, maxAttempts: number) =>
    captureSettledOverviewSnapshot({
      projectId, settle: ports.settle, isSettledNow: () => ports.isSettledNow(projectId),
      isStillActive, queryProjects: ports.queryProjects, queryProjectNodes: ports.queryProjectNodes,
      queryDismissals: ports.queryDismissals, maxAttempts,
    });

  async function openPreview(projectId: string): Promise<void> {
    previewRequestToken += 1;
    const token = previewRequestToken;
    const isStillActive = (): boolean =>
      token === previewRequestToken &&
      ports.getSelectedProjectId() === projectId &&
      ports.getViewMode() === 'workspace';
    const snapshot = await capture(projectId, isStillActive, 2);
    // A newer request (or a project switch) owns the modal now.
    if (!isStillActive()) return;
    if (!snapshot.ok) {
      if (snapshot.reason !== 'Superseded') ports.onStatusMessage(SNAPSHOT_BLOCK_MESSAGES[snapshot.reason]);
      return;
    }
    const { project, model, dismissals } = snapshot;
    const scope = buildOverviewScope(project, model, dismissals);
    activePreviewId += 1;
    ports.onOpenPreview({
      previewId: activePreviewId, sentence: formatExportScopeSentence(scope, model.nodes),
      scope, format: 'docx',
      docxCounts: summarizeDocxExportCounts({
        scope, nodes: outlineToDomainNodes(model), phases: model.phases ?? [],
        openQuestionsByNode: openQuestionsByNode(model),
      }),
    });
  }

  function closePreview(): void {
    // Bumping both ids invalidates an in-flight preview and any pending confirm.
    previewRequestToken += 1;
    activePreviewId += 1;
    confirmInFlight = false;
    ports.onConfirmBusyChange(false);
    ports.onClosePreview();
  }

  async function confirmPreview(preview: OverviewExportPreview, format: ExportFormat, docxOptions: DocxExportOptions): Promise<void> {
    // Synchronous guard: a second click before the first awaits must not start a second export.
    if (confirmInFlight || preview.previewId !== activePreviewId) return;
    confirmInFlight = true;
    ports.onConfirmBusyChange(true);
    try {
      const projectId = preview.scope.projectId;
      const isPreviewStillLive = (): boolean =>
        activePreviewId === preview.previewId &&
        ports.getSelectedProjectId() === projectId &&
        ports.getViewMode() === 'workspace';
      // A superseded confirmation stays silent and never closes the newer preview.
      const blockAndClose = (message: string): void => {
        if (!isPreviewStillLive()) return;
        ports.onStatusMessage(message);
        closePreview();
      };
      // maxAttempts: 1 — a save or command that starts or finishes mid-read blocks
      // rather than silently exporting a different revision than was previewed.
      const snapshot = await capture(projectId, isPreviewStillLive, 1);
      if (!isPreviewStillLive()) return;
      if (!snapshot.ok) {
        // Superseded: the user already dismissed this export — say and publish nothing.
        if (snapshot.reason !== 'Superseded') blockAndClose(SNAPSHOT_BLOCK_MESSAGES[snapshot.reason]);
        return;
      }
      const staleCheck = checkExportScopeFresh(preview.scope.projectRevision, snapshot.model.projectRevision);
      if (staleCheck && !staleCheck.ok && staleCheck.failure.kind === 'ScopeStale') return blockAndClose(formatFailure(staleCheck.failure));
      const { project, model, dismissals } = snapshot;
      const scope = buildOverviewScope(project, model, dismissals);
      const nodes = outlineToDomainNodes(model);
      const phases = model.phases ?? [];
      // PowerPoint renders the same rollup projection; Word adds authored narrative.
      const gen = format === 'pptx'
        ? await ports.exportSummaryPptx({
            scope, phases, nodes, projectName: project.name, projectId: project.id,
            projectRevision: model.projectRevision, generatedAt: now(), locale,
          })
        : await ports.exportDocumentDocx({
            scope, phases, nodes, projectName: project.name, projectId: project.id,
            projectRevision: model.projectRevision, generatedAt: now(), locale,
            openQuestionsByNode: openQuestionsByNode(model), options: docxOptions,
          });
      if (!isPreviewStillLive()) return;
      if (!gen.ok) return blockAndClose(`Export failed: ${gen.error}`);
      // A command may commit a newer revision (or delete the project) and drain the
      // queue while rendering, so re-read the project instead of trusting settlement.
      if (!ports.isSettledNow(projectId)) return blockAndClose(PENDING_EDITS_BLOCK_MESSAGE);
      let postRenderProject: OverviewProjectRef | undefined;
      try {
        postRenderProject = await findOverviewProject(ports.queryProjects, projectId);
      } catch {
        return blockAndClose(SNAPSHOT_BLOCK_MESSAGES.ReadFailed);
      }
      // Publish synchronously from the verified state: no await before `publishExport`.
      if (!isPreviewStillLive()) return;
      if (!ports.isSettledNow(projectId)) return blockAndClose(PENDING_EDITS_BLOCK_MESSAGE);
      if (!postRenderProject) return blockAndClose(SNAPSHOT_BLOCK_MESSAGES.ProjectMissing);
      const postRenderStale = checkExportScopeFresh(model.projectRevision, postRenderProject.revision);
      if (postRenderStale && !postRenderStale.ok && postRenderStale.failure.kind === 'ScopeStale') return blockAndClose(formatFailure(postRenderStale.failure));
      if (postRenderProject.name !== project.name) return blockAndClose(SNAPSHOT_BLOCK_MESSAGES.SnapshotInvalidated);
      const docPkg: GeneratedPackage = {
        bytes: new Uint8Array(gen.value.bytes), filename: gen.value.filename,
        mimeType: gen.value.mimeType || EXPORT_MIME_TYPES[format], sourceProjectRevision: model.projectRevision,
      };
      // `saveGeneratedFile` can reject rather than resolve (e.g. a failed Blob/object URL),
      // so a rejected publication must report through the same live-preview guard.
      let published: PublishResult;
      try {
        published = await ports.publishExport(docPkg);
      } catch (err) {
        return blockAndClose(formatFailure({
          kind: 'PublicationFailed', detail: err instanceof Error ? err.message : String(err),
        }));
      }
      // A late publish completion must never overwrite newer feedback or close a newer preview.
      if (!isPreviewStillLive()) return;
      ports.onStatusMessage(published.ok ? `Exported ${published.filename}.` : formatFailure(published.failure));
      closePreview();
    } finally {
      // Only the confirmation owning the current preview may clear the lock.
      if (activePreviewId === preview.previewId) {
        confirmInFlight = false;
        ports.onConfirmBusyChange(false);
      }
    }
  }

  return Object.freeze({ openPreview, closePreview, confirmPreview });
}
