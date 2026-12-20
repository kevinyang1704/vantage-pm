/**
 * Export a summary DocumentProjection to PowerPoint (FP-6752346b). Builds the projection via
 * the pure `projectExportDocument` builder, requests bytes from ExportWorkerClient and returns a typed
 * Result; never throws past this boundary. The injected clock supplies `generatedAt` (FR-55, AD-12).
 * Slice 3a covers `ForecastSummary`; Slice 3b (FP-f56aecbb) adds the `Overview` scope variant.
 */

import type { ForecastSummaryScope, OverviewScope, ViewScope } from '../../contracts/view-scope';
import type { Phase } from '../../domain/phase/phase.entity';
import type { Node } from '../../domain/tree/node.entity';
import { projectExportDocument } from './project-document';
import { ExportWorkerClient } from '../../adapters/export-worker/export-worker.client';
import { PPTX_MIME } from '../../adapters/export-worker/summary-pptx.renderer';
import { createUuidV7 } from '../../../spikes/phase-0-durability/src/command-receipt';

export type AppResult<T, E = string> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; error: E }>;

/** Summary scopes export tables/callouts rather than narrative sections. */
export type SummaryExportScope = ForecastSummaryScope | OverviewScope;

export interface ExportSummaryPptxUseCaseInput {
  readonly scope: SummaryExportScope; // resolved summary scope
  readonly phases: readonly Phase[];
  readonly nodes: readonly Node[];
  readonly projectName: string;
  readonly projectId: string;
  readonly projectRevision: number;
  readonly generatedAt: string; // injected clock, ISO instant
  readonly locale: string;
  readonly client?: ExportWorkerClient;
}

export function buildSummaryPptxFilename(projectName: string, scopeKind?: ViewScope['kind']): string {
  const slug = projectName.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'project';
  const suffix = scopeKind === 'Overview' ? 'overview' : scopeKind === 'ForecastSummary' ? 'forecast' : 'summary';
  return `${slug}-${suffix}.pptx`;
}

export async function exportSummaryPptx(
  input: ExportSummaryPptxUseCaseInput,
): Promise<AppResult<{ bytes: ArrayBuffer; filename: string; mimeType: string }>> {
  // A client constructed here eagerly spawns a Worker, so it is terminated here; a caller-supplied
  // `input.client` stays owned by the caller.
  let ownedClient: ExportWorkerClient | null = null;
  try {
    const filename = buildSummaryPptxFilename(input.projectName, input.scope.kind);
    const projection = projectExportDocument({
      projectId: input.projectId, projectRevision: input.projectRevision, projectName: input.projectName,
      nodes: input.nodes, phases: input.phases, scope: input.scope,
      generatedAt: input.generatedAt, locale: input.locale });
    const client = input.client ?? (ownedClient = new ExportWorkerClient());
    const response = await client.request({
      type: 'ExportSummaryPptx', requestId: createUuidV7(), format: 'pptx', projection,
      projectId: input.projectId, projectRevision: input.projectRevision, filename, mimeType: PPTX_MIME,
    });
    if (response.type === 'ExportSummaryPptxResult') {
      return Object.freeze({ ok: true as const,
        value: Object.freeze({ bytes: response.bytes as ArrayBuffer, filename, mimeType: PPTX_MIME }) });
    }
    return Object.freeze({ ok: false as const, error: 'Unexpected worker response type.' });
  } catch (err) {
    return Object.freeze({ ok: false as const, error: err instanceof Error ? err.message : String(err) });
  } finally {
    ownedClient?.terminate(); // no-op when no client was constructed
  }
}
