/**
 * Export Worker Client (Story 8.3 Task 4, Story 8.4 Task 4, Story 8.5 Task 5, Epic 12 Story 12.2).
 *
 * Main-thread adapter with "latest request wins" supersession: a stale
 * generation result arriving after a newer export request was issued is
 * silently discarded before it ever reaches the save step (AC2 — no stale/
 * superseded generation is published). Each request gets its own response,
 * correlated by requestId.
 *
 * Story 12.2: Bounded and actionable worker failures:
 * - Listens on `onerror` and `onmessageerror` to reject pending requests with clear detail
 *   and terminate the failed worker.
 * - Enforces a bounded 10-second timeout (NFR-7 / E12-NFR2). If the worker produces no response
 *   before the timeout expires, the pending request rejects with a timeout error and the worker
 *   is terminated.
 * - Stale responses arriving after a newer request are discarded.
 * - Preserves synchronous fallback in environments without Worker (e.g., Vitest).
 *
 * FP-6752346b: one request is active at a time; a newer request rejects the displaced one
 * (clearing its timer) without terminating the worker, replies are correlated by requestId, and
 * a synchronous `postMessage` throw runs the same cleanup so the client stays reusable.
 */

import { renderGanttPptx } from './gantt-pptx.renderer';
import { renderSummaryPptx } from './summary-pptx.renderer';
import { renderDocx } from './document-docx.renderer';
import { buildGanttPptxSlidePlans } from '../../application/gantt/gantt-pptx.projection';
import type { ExportWorkerRequest, ExportWorkerResponse } from '../../contracts/export-protocol';

export type ExportResultCallback = (res: Extract<ExportWorkerResponse, { type: 'ExportGanttPptxResult' | 'ExportSummaryPptxResult' | 'ExportDocxResult' }>) => void;
export type ExportFailureCallback = (res: Extract<ExportWorkerResponse, { type: 'ExportWorkerFailed' }>) => void;

export const DEFAULT_EXPORT_TIMEOUT_MS = 10_000;
export const EXPORT_REQUEST_SUPERSEDED_MESSAGE = 'Export request superseded by a newer request.';

/** Key used by the latest-request-wins filter. Exported for unit testing. */
export function exportRequestKey(projectId: string, projectRevision: number, kind: string): string {
  return `${projectId}:${kind}:${projectRevision}`;
}

/**
 * Latest-request-wins filter: a result whose key does not match the most recent
 * request is stale and must be silently discarded. Pure, unit-testable.
 */
export function isExportResultCurrent(
  latestRequestKey: string | null,
  result: { projectId: string; projectRevision: number; format: string },
): boolean {
  return exportRequestKey(result.projectId, result.projectRevision, result.format) === latestRequestKey;
}

export interface ExportWorkerClientOptions {
  readonly timeoutMs?: number;
  readonly workerFactory?: () => Worker;
}

/** Bookkeeping for the single in-flight request; `settleSuperseded` rejects it without killing the worker. */
interface ActiveRequest {
  timer: ReturnType<typeof setTimeout> | null;
  readonly settleSuperseded: () => void;
}

export class ExportWorkerClient {
  #worker: Worker | null = null;
  #latestRequestKey: string | null = null;
  #timeoutMs: number;
  #workerFactory: (() => Worker) | null = null;
  #activeRequest: ActiveRequest | null = null;
  #fallbackCallback: ((msg: ExportWorkerResponse) => void) | null = null;

  constructor(options?: ExportWorkerClientOptions) {
    this.#timeoutMs = options?.timeoutMs ?? DEFAULT_EXPORT_TIMEOUT_MS;
    if (options?.workerFactory) {
      this.#workerFactory = options.workerFactory;
    }
    this.#ensureWorker();
  }

  #clearTimer(req: ActiveRequest | null): void {
    if (req === null || req.timer === null) return;
    clearTimeout(req.timer);
    req.timer = null;
  }

  #ensureWorker(): Worker | null {
    if (this.#worker) return this.#worker;
    if (this.#workerFactory) {
      try {
        this.#worker = this.#workerFactory();
        return this.#worker;
      } catch {
        this.#worker = null;
        return null;
      }
    }
    if (typeof window !== 'undefined' && typeof Worker !== 'undefined') {
      try {
        this.#worker = new Worker(
          new URL('./export.worker.ts', import.meta.url),
          { type: 'module' },
        );
        return this.#worker;
      } catch {
        this.#worker = null; // fall back to synchronous render
        return null;
      }
    }
    return null;
  }

  onMessage(callback: (msg: ExportWorkerResponse) => void): void {
    if (this.#worker) {
      this.#worker.onmessage = (e: MessageEvent<ExportWorkerResponse>) => callback(e.data);
    } else {
      this.#fallbackCallback = callback;
    }
  }

  /**
   * Request a generation. Returns a Promise<ExportWorkerResponse> correlated by
   * requestId. Stale results (older key) are discarded via isExportResultCurrent.
   */
  request(req: ExportWorkerRequest, timeoutOverrideMs?: number): Promise<ExportWorkerResponse> {
    // Supersede the in-flight request: clear its timer, reject it, and keep the worker alive.
    const previous = this.#activeRequest;
    if (previous !== null) {
      this.#activeRequest = null;
      this.#clearTimer(previous);
      previous.settleSuperseded();
    }

    const key = exportRequestKey(req.projectId, req.projectRevision, req.format);
    this.#latestRequestKey = key;
    const timeoutMs = timeoutOverrideMs ?? this.#timeoutMs;

    return new Promise<ExportWorkerResponse>((resolve, reject) => {
      let settled = false;
      const entry: ActiveRequest = {
        timer: null,
        settleSuperseded: () => { if (!settled) { settled = true; reject(new Error(EXPORT_REQUEST_SUPERSEDED_MESSAGE)); } },
      };
      // Only the still-active request may clear shared state.
      const isActive = (): boolean => this.#activeRequest === entry;
      const cleanup = (): void => {
        this.#clearTimer(entry);
        if (isActive()) this.#activeRequest = null;
      };

      const handleSuccess = (msg: ExportWorkerResponse) => {
        if (settled) return;
        // Correlate by requestId first: a late reply for a superseded request never settles this one.
        if (msg.requestId !== req.requestId) return;
        if (msg.type === 'ExportWorkerFailed') {
          settled = true;
          cleanup();
          reject(new Error(msg.reason));
          return;
        }
        if (!isExportResultCurrent(this.#latestRequestKey, msg)) return; // stale — discard
        settled = true;
        cleanup();
        resolve(msg);
      };

      const handleFailure = (err: Error) => {
        if (settled) return;
        // A superseded request's timer must never terminate a newer request's worker.
        if (!isActive()) { settled = true; reject(err); return; }
        settled = true;
        cleanup();
        this.terminate();
        reject(err);
      };

      this.#activeRequest = entry;
      entry.timer = setTimeout(() => {
        handleFailure(new Error(`Export generation timed out after ${timeoutMs}ms.`));
      }, timeoutMs);

      const worker = this.#ensureWorker();
      if (worker) {
        worker.onmessage = (e: MessageEvent<ExportWorkerResponse>) => handleSuccess(e.data);
        worker.onerror = (e: ErrorEvent) => {
          handleFailure(new Error(e.message || 'Export worker encountered an unhandled error.'));
        };
        worker.onmessageerror = () => {
          handleFailure(new Error('Export worker failed to deserialize message payload.'));
        };
        try {
          worker.postMessage(req);
        } catch (err) {
          // Synchronous dispatch failure: clear the timer and release the worker.
          handleFailure(err instanceof Error ? err : new Error(String(err)));
        }
      } else {
        // Synchronous fallback path (Vitest / no-Worker env)
        void (async () => {
          try {
            if (req.type === 'ExportGanttPptx') {
              const plans = buildGanttPptxSlidePlans(req.planInput);
              const bytes = await renderGanttPptx(plans);
              const resp: ExportWorkerResponse = {
                type: 'ExportGanttPptxResult',
                requestId: req.requestId,
                format: 'pptx',
                projectId: req.projectId,
                projectRevision: req.projectRevision,
                bytes,
              };
              handleSuccess(resp);
            } else if (req.type === 'ExportSummaryPptx') {
              const bytes = await renderSummaryPptx(req.projection);
              const resp: ExportWorkerResponse = { type: 'ExportSummaryPptxResult', requestId: req.requestId, format: 'pptx',
                projectId: req.projectId, projectRevision: req.projectRevision, bytes };
              handleSuccess(resp);
            } else {
              const bytes = await renderDocx(req.projection, {
                generatedAtISO: req.projection.generatedAt,
                metadataRows: req.metadataRows,
                dependencyLines: req.dependencyLines,
              });
              const resp: ExportWorkerResponse = {
                type: 'ExportDocxResult',
                requestId: req.requestId,
                format: 'docx',
                projectId: req.projectId,
                projectRevision: req.projectRevision,
                bytes,
              };
              handleSuccess(resp);
            }
          } catch (err) {
            handleFailure(err instanceof Error ? err : new Error(String(err)));
          }
        })();
      }
    });
  }

  terminate(): void {
    this.#clearTimer(this.#activeRequest);
    this.#activeRequest = null;
    this.#worker?.terminate();
    this.#worker = null;
  }
}
