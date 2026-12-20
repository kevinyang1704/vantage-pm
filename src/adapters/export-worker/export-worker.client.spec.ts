import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  exportRequestKey,
  isExportResultCurrent,
  ExportWorkerClient,
  DEFAULT_EXPORT_TIMEOUT_MS,
} from './export-worker.client';
import type { ExportWorkerRequest } from '../../contracts/export-protocol';
import { EXPORT_REQUEST_SUPERSEDED_MESSAGE as SUPERSEDED } from './export-worker.client';

class FakeWorker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  postedMessages: any[] = [];
  terminated = false;

  postMessage(msg: any) {
    this.postedMessages.push(msg);
  }

  terminate() {
    this.terminated = true;
  }
}

describe('export-worker client (Story 8.3/8.4/8.5 & Epic 12 Story 12.2)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('builds a stable request key', () => {
    expect(exportRequestKey('p1', 3, 'pptx')).toBe('p1:pptx:3');
    expect(exportRequestKey('p1', 3, 'pptx')).toBe(exportRequestKey('p1', 3, 'pptx'));
  });

  it('accepts a current result and discards a stale one', () => {
    const current = { projectId: 'p1', projectRevision: 3, format: 'pptx' };
    const stale = { projectId: 'p1', projectRevision: 2, format: 'pptx' };

    expect(isExportResultCurrent('p1:pptx:3', current)).toBe(true);
    expect(isExportResultCurrent('p1:pptx:3', stale)).toBe(false);
  });

  it('discards a stale result and delivers the current one', () => {
    const latest = 'p1:pptx:3';
    const staleResp = { projectId: 'p1', projectRevision: 2, format: 'pptx' };
    const currentResp = { projectId: 'p1', projectRevision: 3, format: 'pptx' };

    // The pure filter is the mechanism by which the client discards stale results.
    expect(isExportResultCurrent(latest, staleResp)).toBe(false);
    expect(isExportResultCurrent(latest, currentResp)).toBe(true);
  });

  it('rejects and terminates worker when worker emits onerror (Story 12.2 AC2)', async () => {
    let fakeWorkerInstance: FakeWorker | null = null;
    const client = new ExportWorkerClient({
      workerFactory: () => {
        fakeWorkerInstance = new FakeWorker();
        return fakeWorkerInstance as unknown as Worker;
      },
    });

    const sampleReq: ExportWorkerRequest = {
      type: 'ExportDocx',
      requestId: 'req-1',
      format: 'docx',
      projectId: 'p1',
      projectRevision: 1,
      filename: 'sample.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      projection: {
        projectId: 'p1',
        projectRevision: 1,
        projectName: 'Sample',
        generatedAt: '2026-08-24T00:00:00Z',
        locale: 'en-US',
        sections: [],
        exclusions: {
          totalProjectNodes: 0,
          includedNodeCount: 0,
          undatedCount: 0,
          collapsedCount: 0,
          outOfWindowCount: 0,
        },
        style: {
          headingFontFamily: 'Calibri',
          bodyFontFamily: 'Calibri',
          baseFontSizePt: 11,
          headingLevelFontSizesPt: { 1: 20, 2: 16, 3: 14, 4: 12, 5: 11, 6: 11 },
        },
      },
    };

    const promise = client.request(sampleReq);
    expect(fakeWorkerInstance).not.toBeNull();

    // Trigger error on the worker
    fakeWorkerInstance!.onerror?.({ message: 'Out of memory during export' } as ErrorEvent);

    await expect(promise).rejects.toThrow('Out of memory during export');
    expect(fakeWorkerInstance!.terminated).toBe(true);
  });

  it('rejects and terminates worker on messageerror (Story 12.2 AC2)', async () => {
    let fakeWorkerInstance: FakeWorker | null = null;
    const client = new ExportWorkerClient({
      workerFactory: () => {
        fakeWorkerInstance = new FakeWorker();
        return fakeWorkerInstance as unknown as Worker;
      },
    });

    const sampleReq: ExportWorkerRequest = {
      type: 'ExportDocx',
      requestId: 'req-2',
      format: 'docx',
      projectId: 'p1',
      projectRevision: 1,
      filename: 'sample.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      projection: {
        projectId: 'p1',
        projectRevision: 1,
        projectName: 'Sample',
        generatedAt: '2026-08-24T00:00:00Z',
        locale: 'en-US',
        sections: [],
        exclusions: {
          totalProjectNodes: 0,
          includedNodeCount: 0,
          undatedCount: 0,
          collapsedCount: 0,
          outOfWindowCount: 0,
        },
        style: {
          headingFontFamily: 'Calibri',
          bodyFontFamily: 'Calibri',
          baseFontSizePt: 11,
          headingLevelFontSizesPt: { 1: 20, 2: 16, 3: 14, 4: 12, 5: 11, 6: 11 },
        },
      },
    };

    const promise = client.request(sampleReq);
    fakeWorkerInstance!.onmessageerror?.();

    await expect(promise).rejects.toThrow('Export worker failed to deserialize message payload.');
    expect(fakeWorkerInstance!.terminated).toBe(true);
  });

  it('rejects with bounded timeout and terminates worker when timeout expires (Story 12.2 AC3)', async () => {
    let fakeWorkerInstance: FakeWorker | null = null;
    const client = new ExportWorkerClient({
      timeoutMs: 5000,
      workerFactory: () => {
        fakeWorkerInstance = new FakeWorker();
        return fakeWorkerInstance as unknown as Worker;
      },
    });

    const sampleReq: ExportWorkerRequest = {
      type: 'ExportDocx',
      requestId: 'req-3',
      format: 'docx',
      projectId: 'p1',
      projectRevision: 1,
      filename: 'sample.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      projection: {
        projectId: 'p1',
        projectRevision: 1,
        projectName: 'Sample',
        generatedAt: '2026-08-24T00:00:00Z',
        locale: 'en-US',
        sections: [],
        exclusions: {
          totalProjectNodes: 0,
          includedNodeCount: 0,
          undatedCount: 0,
          collapsedCount: 0,
          outOfWindowCount: 0,
        },
        style: {
          headingFontFamily: 'Calibri',
          bodyFontFamily: 'Calibri',
          baseFontSizePt: 11,
          headingLevelFontSizesPt: { 1: 20, 2: 16, 3: 14, 4: 12, 5: 11, 6: 11 },
        },
      },
    };

    const promise = client.request(sampleReq);

    // Advance time past 5000ms
    vi.advanceTimersByTime(5001);

    await expect(promise).rejects.toThrow('Export generation timed out after 5000ms.');
    expect(fakeWorkerInstance!.terminated).toBe(true);
  });

  it('allows subsequent request to instantiate a fresh worker after termination (Story 12.2 AC3)', async () => {
    let workerCount = 0;
    const workers: FakeWorker[] = [];
    const client = new ExportWorkerClient({
      timeoutMs: 1000,
      workerFactory: () => {
        const fw = new FakeWorker();
        workers.push(fw);
        workerCount++;
        return fw as unknown as Worker;
      },
    });

    const sampleProjection = {
      projectId: 'p1',
      projectRevision: 1,
      projectName: 'Sample',
      generatedAt: '2026-08-24T00:00:00Z',
      locale: 'en-US',
      sections: [],
      exclusions: {
        totalProjectNodes: 0,
        includedNodeCount: 0,
        undatedCount: 0,
        collapsedCount: 0,
        outOfWindowCount: 0,
      },
      style: {
        headingFontFamily: 'Calibri',
        bodyFontFamily: 'Calibri',
        baseFontSizePt: 11,
        headingLevelFontSizesPt: { 1: 20, 2: 16, 3: 14, 4: 12, 5: 11, 6: 11 },
      },
    };

    const sampleReq1: ExportWorkerRequest = {
      type: 'ExportDocx',
      requestId: 'req-1',
      format: 'docx',
      projectId: 'p1',
      projectRevision: 1,
      filename: 'sample.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      projection: sampleProjection,
    };

    const p1 = client.request(sampleReq1);
    vi.advanceTimersByTime(1001);
    await expect(p1).rejects.toThrow('timed out');
    expect(workers[0].terminated).toBe(true);

    // Next request creates a new worker
    const sampleReq2: ExportWorkerRequest = {
      type: 'ExportDocx',
      requestId: 'req-2',
      format: 'docx',
      projectId: 'p1',
      projectRevision: 2,
      filename: 'sample.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      projection: { ...sampleProjection, projectRevision: 2 },
    };

    const p2 = client.request(sampleReq2);
    expect(workers.length).toBe(2);
    expect(workers[1].terminated).toBe(false);

    // Fulfill p2 normally
    workers[1].onmessage?.({
      data: {
        type: 'ExportDocxResult',
        requestId: 'req-2',
        format: 'docx',
        projectId: 'p1',
        projectRevision: 2,
        bytes: new ArrayBuffer(8),
      },
    } as MessageEvent);

    const result = await p2;
    expect(result.type).toBe('ExportDocxResult');
  });

  it('rejects with reason when ExportWorkerFailed message is returned', async () => {
    let fakeWorkerInstance: FakeWorker | null = null;
    const client = new ExportWorkerClient({
      workerFactory: () => {
        fakeWorkerInstance = new FakeWorker();
        return fakeWorkerInstance as unknown as Worker;
      },
    });

    const sampleReq: ExportWorkerRequest = {
      type: 'ExportDocx',
      requestId: 'req-4',
      format: 'docx',
      projectId: 'p1',
      projectRevision: 1,
      filename: 'sample.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      projection: {
        projectId: 'p1',
        projectRevision: 1,
        projectName: 'Sample',
        generatedAt: '2026-08-24T00:00:00Z',
        locale: 'en-US',
        sections: [],
        exclusions: {
          totalProjectNodes: 0,
          includedNodeCount: 0,
          undatedCount: 0,
          collapsedCount: 0,
          outOfWindowCount: 0,
        },
        style: {
          headingFontFamily: 'Calibri',
          bodyFontFamily: 'Calibri',
          baseFontSizePt: 11,
          headingLevelFontSizesPt: { 1: 20, 2: 16, 3: 14, 4: 12, 5: 11, 6: 11 },
        },
      },
    };

    const promise = client.request(sampleReq);
    fakeWorkerInstance!.onmessage?.({
      data: {
        type: 'ExportWorkerFailed',
        requestId: 'req-4',
        format: 'docx',
        projectId: 'p1',
        projectRevision: 1,
        reason: 'Invalid document structure',
      },
    } as MessageEvent);

    await expect(promise).rejects.toThrow('Invalid document structure');
  });
});

/* ── ExportSummaryPptx + request correlation (FP-6752346b) ────────────────── */

const SUMMARY_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

function summaryProjection() {
  return {
    projectId: 'p1',
    projectRevision: 1,
    projectName: 'Sample',
    generatedAt: '2026-08-24T00:00:00Z',
    locale: 'en-US',
    sections: [],
    exclusions: {
      totalProjectNodes: 0,
      includedNodeCount: 0,
      undatedCount: 0,
      collapsedCount: 0,
      outOfWindowCount: 0,
    },
    style: {
      headingFontFamily: 'Calibri',
      bodyFontFamily: 'Calibri',
      baseFontSizePt: 11,
      headingLevelFontSizesPt: { 1: 20, 2: 16, 3: 14, 4: 12, 5: 11, 6: 11 },
    },
    summaryTables: [
      { title: 'Delivery Status', columns: ['Status', 'Count'], rows: [['Delivered', '2']] },
    ],
  };
}

function summaryRequest(requestId: string, projectRevision = 1): ExportWorkerRequest {
  return {
    type: 'ExportSummaryPptx',
    requestId,
    format: 'pptx',
    projection: summaryProjection(),
    projectId: 'p1',
    projectRevision,
    filename: 'sample-summary.pptx',
    mimeType: SUMMARY_MIME,
  };
}

function ganttRequest(requestId: string, projectRevision = 1): ExportWorkerRequest {
  return {
    type: 'ExportGanttPptx',
    requestId,
    format: 'pptx',
    projectId: 'p1',
    projectRevision,
    filename: 'sample-gantt.pptx',
    mimeType: SUMMARY_MIME,
    planInput: {
      scope: {
        kind: 'GanttVisible',
        projectId: 'p1',
        projectRevision,
        orderedNodeIds: [],
        excluded: [],
        window: {
          dateWindowStart: '2026-01-01',
          dateWindowEnd: '2026-01-31',
          granularity: 'month',
        },
        collapsedNodeIds: [],
        undatedNodeIds: [],
      } as never,
      phases: [],
      nodes: [],
      unlockEdges: [],
      projectName: 'Sample',
      generatedAt: '2026-08-24T00:00:00Z',
    },
  };
}

function summaryResultBytes(): ArrayBuffer {
  return new ArrayBuffer(8);
}

describe('export-worker client — ExportSummaryPptx (FP-6752346b)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('routes ExportSummaryPptx through a Worker and resolves its result', async () => {
    let worker: FakeWorker | null = null;
    const client = new ExportWorkerClient({
      workerFactory: () => {
        worker = new FakeWorker();
        return worker as unknown as Worker;
      },
    });

    const promise = client.request(summaryRequest('sum-1'));
    expect(worker!.postedMessages).toHaveLength(1);
    expect(worker!.postedMessages[0].type).toBe('ExportSummaryPptx');

    worker!.onmessage?.({
      data: {
        type: 'ExportSummaryPptxResult',
        requestId: 'sum-1',
        format: 'pptx',
        projectId: 'p1',
        projectRevision: 1,
        bytes: summaryResultBytes(),
      },
    } as MessageEvent);

    const result = await promise;
    expect(result.type).toBe('ExportSummaryPptxResult');
    expect(worker!.terminated).toBe(false);
  });

  it('renders a valid pptx on the synchronous no-Worker fallback path', async () => {
    // pptxgenjs/JSZip scheduling needs real timers, and this path never posts to
    // a worker, so the timeout bookkeeping is not under test here.
    vi.useRealTimers();
    const client = new ExportWorkerClient();
    const result = await client.request(summaryRequest('sum-fallback'));
    if (result.type !== 'ExportSummaryPptxResult') {
      throw new Error(`expected ExportSummaryPptxResult, received ${result.type}`);
    }
    const { validatePptx } = await import('../../../tests/support/oracles/office-package.oracle');
    expect((await validatePptx(result.bytes)).valid).toBe(true);
  });

  it('supersedes a Gantt request and ignores its late failure and deadline', async () => {
    let worker: FakeWorker | null = null;
    const client = new ExportWorkerClient({
      timeoutMs: 1000,
      workerFactory: () => {
        worker = new FakeWorker();
        return worker as unknown as Worker;
      },
    });

    // The superseded request carries its own (shorter) deadline so advancing past
    // it is unambiguous: the surviving request is still inside its budget.
    const gantt = client.request(ganttRequest('gantt-1'), 400);
    const summary = client.request(summaryRequest('sum-2'));
    await expect(gantt).rejects.toThrow(SUPERSEDED);

    // A late failure belonging to the superseded request is discarded.
    worker!.onmessage?.({
      data: {
        type: 'ExportWorkerFailed',
        requestId: 'gantt-1',
        format: 'pptx',
        projectId: 'p1',
        projectRevision: 1,
        reason: 'stale failure',
      },
    } as MessageEvent);
    expect(worker!.terminated).toBe(false);

    // Advancing past the superseded request's deadline must not kill the worker.
    vi.advanceTimersByTime(600);
    expect(worker!.terminated).toBe(false);

    worker!.onmessage?.({
      data: {
        type: 'ExportSummaryPptxResult',
        requestId: 'sum-2',
        format: 'pptx',
        projectId: 'p1',
        projectRevision: 1,
        bytes: summaryResultBytes(),
      },
    } as MessageEvent);

    const result = await summary;
    expect(result.type).toBe('ExportSummaryPptxResult');
    if (result.type !== 'ExportSummaryPptxResult') return;
    expect(result.requestId).toBe('sum-2');
  });

  it('resolves two overlapping summary requests by requestId despite out-of-order replies', async () => {
    let worker: FakeWorker | null = null;
    const client = new ExportWorkerClient({
      workerFactory: () => {
        worker = new FakeWorker();
        return worker as unknown as Worker;
      },
    });

    const first = client.request(summaryRequest('sum-a', 5));
    const second = client.request(summaryRequest('sum-b', 5));
    await expect(first).rejects.toThrow(SUPERSEDED);

    // Stale reply first (same project/revision/format, different requestId).
    worker!.onmessage?.({
      data: {
        type: 'ExportSummaryPptxResult',
        requestId: 'sum-a',
        format: 'pptx',
        projectId: 'p1',
        projectRevision: 5,
        bytes: new ArrayBuffer(4),
      },
    } as MessageEvent);

    worker!.onmessage?.({
      data: {
        type: 'ExportSummaryPptxResult',
        requestId: 'sum-b',
        format: 'pptx',
        projectId: 'p1',
        projectRevision: 5,
        bytes: summaryResultBytes(),
      },
    } as MessageEvent);

    const result = await second;
    if (result.type !== 'ExportSummaryPptxResult') throw new Error('expected summary result');
    expect(result.requestId).toBe('sum-b');
  });

  it('cleans up after a synchronous postMessage throw and stays reusable', async () => {
    const workers: FakeWorker[] = [];
    let failNext = true;
    const client = new ExportWorkerClient({
      timeoutMs: 1000,
      workerFactory: () => {
        const fw = new FakeWorker();
        const originalPost = fw.postMessage.bind(fw);
        fw.postMessage = (msg: any) => {
          if (failNext) {
            failNext = false;
            throw new Error('payload is not cloneable');
          }
          originalPost(msg);
        };
        workers.push(fw);
        return fw as unknown as Worker;
      },
    });

    const failing = client.request(summaryRequest('sum-throw', 1), 400);
    await expect(failing).rejects.toThrow('payload is not cloneable');
    expect(workers[0].terminated).toBe(true);

    // The client spawns a fresh worker and is unaffected by the old deadline.
    const second = client.request(summaryRequest('sum-ok', 2));
    expect(workers).toHaveLength(2);
    vi.advanceTimersByTime(600);
    expect(workers[1].terminated).toBe(false);

    workers[1].onmessage?.({
      data: {
        type: 'ExportSummaryPptxResult',
        requestId: 'sum-ok',
        format: 'pptx',
        projectId: 'p1',
        projectRevision: 2,
        bytes: summaryResultBytes(),
      },
    } as MessageEvent);

    const result = await second;
    expect(result.type).toBe('ExportSummaryPptxResult');
  });
});
