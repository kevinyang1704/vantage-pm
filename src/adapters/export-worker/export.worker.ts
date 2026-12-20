/**
 * Dedicated Export Web Worker (Story 8.3 Task 4, Story 8.4 Task 4, AD-12).
 *
 * Stateless per request: each request carries a complete, already-resolved plan
 * or projection, so there is no worker-owned state that can desync — no
 * snapshot/delta/resync machinery needed. One message is posted per request,
 * only after the complete byte buffer is assembled — never a partial/progress
 * message carrying incomplete bytes (the "no partial file" guarantee).
 *
 * The listener factory is exported so the message contract (including the
 * response `postMessage` error boundary) can be exercised directly under
 * Vitest, where no real Worker exists.
 */

import { renderGanttPptx } from './gantt-pptx.renderer';
import { renderSummaryPptx } from './summary-pptx.renderer';
import { renderDocx } from './document-docx.renderer';
import { buildGanttPptxSlidePlans } from '../../application/gantt/gantt-pptx.projection';
import type {
  ExportWorkerRequest,
  ExportWorkerResponse,
} from '../../contracts/export-protocol';

export function createExportWorkerMessageHandler(
  postMessage: (resp: ExportWorkerResponse) => void,
): (event: MessageEvent<ExportWorkerRequest>) => Promise<void> {
  return async (event: MessageEvent<ExportWorkerRequest>): Promise<void> => {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;

    try {
      if (msg.type === 'ExportGanttPptx') {
        const plans = buildGanttPptxSlidePlans(msg.planInput);
        const bytes = await renderGanttPptx(plans);
        const resp: ExportWorkerResponse = {
          type: 'ExportGanttPptxResult',
          requestId: msg.requestId,
          format: 'pptx',
          projectId: msg.projectId,
          projectRevision: msg.projectRevision,
          bytes,
        };
        // Kept inside the try: a postMessage throw (clone/allocation failure)
        // must still surface as an ExportWorkerFailed for the same request.
        postMessage(resp);
      } else if (msg.type === 'ExportSummaryPptx') {
        const bytes = await renderSummaryPptx(msg.projection);
        const resp: ExportWorkerResponse = {
          type: 'ExportSummaryPptxResult',
          requestId: msg.requestId,
          format: 'pptx',
          projectId: msg.projectId,
          projectRevision: msg.projectRevision,
          bytes,
        };
        postMessage(resp);
      } else if (msg.type === 'ExportDocx') {
        const bytes = await renderDocx(msg.projection, {
          generatedAtISO: msg.projection.generatedAt,
          metadataRows: msg.metadataRows,
          dependencyLines: msg.dependencyLines,
        });
        const resp: ExportWorkerResponse = {
          type: 'ExportDocxResult',
          requestId: msg.requestId,
          format: 'docx',
          projectId: msg.projectId,
          projectRevision: msg.projectRevision,
          bytes,
        };
        postMessage(resp);
      }
    } catch (err) {
      const resp: ExportWorkerResponse = {
        type: 'ExportWorkerFailed',
        requestId: msg.requestId,
        format: msg.format,
        projectId: msg.projectId,
        projectRevision: msg.projectRevision,
        reason: err instanceof Error ? err.message : String(err),
      };
      postMessage(resp);
    }
  };
}

if (typeof self !== 'undefined') {
  self.onmessage = createExportWorkerMessageHandler((resp) => self.postMessage(resp));
}
