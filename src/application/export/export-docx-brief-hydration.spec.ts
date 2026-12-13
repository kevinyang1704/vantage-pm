/**
 * BF-a6189eaf: authored node briefs reach the Word exports.
 *
 * The app maps its outline read model to domain nodes before every export.
 * That mapper used to hard-code `bodyText: null`, so the Project Word Document
 * and the Feature 1-Pager rendered no briefs at all. These specs drive the same
 * path the app takes (read model → `outlineToDomainNodes` → projection → real
 * DOCX renderer) and read the generated `word/document.xml`.
 *
 * They also cover `settleBeforeCapture`, which the export handlers use so a
 * brief save still in flight is applied before the export snapshot is read.
 */

import { describe, it, expect } from 'vitest';
import JSZip from 'jszip';
import {
  createOutlineReadModel,
  outlineToDomainNodes,
  type OutlineReadModel,
} from '../outline/outline-read-model';
import { resolveOutlineExportScope } from '../outline/resolve-outline-export-scope';
import { projectDocument } from '../document/document.projection';
import { projectFeatureOnePager } from './project-document';
import { renderDocx } from '../../adapters/export-worker/document-docx.renderer';
import type { DocumentProjection } from '../../contracts/document';
import { projectPendingSaves, settleBeforeCapture } from './export-save-settlement';

const PROJECT_ID = '019ffe10-0000-7000-8000-000000000001';
const THEME_ID = '019ffe10-0000-7000-8000-000000000010';
const FEATURE_ID = '019ffe10-0000-7000-8000-000000000011';
const AC_ID = '019ffe10-0000-7000-8000-000000000012';

const THEME_BRIEF = 'Grow weekly planners across every team';
const FEATURE_BRIEF = 'Planners lose context when switching between boards';
const AC_BRIEF = 'Verified by reopening the saved file';

function buildModel(briefs: { theme?: string | null; feature?: string | null; ac?: string | null } = {}): OutlineReadModel {
  return createOutlineReadModel(PROJECT_ID, 7, [
    { id: THEME_ID, parentId: null, title: 'Planning Theme', position: 0n, nodeType: 'Theme', bodyText: briefs.theme === undefined ? THEME_BRIEF : briefs.theme },
    { id: FEATURE_ID, parentId: THEME_ID, title: 'Board Context', position: 0n, nodeType: 'Feature', bodyText: briefs.feature === undefined ? FEATURE_BRIEF : briefs.feature },
    { id: AC_ID, parentId: FEATURE_ID, title: 'Context survives reload', position: 0n, nodeType: 'AcceptanceCriterion', bodyText: briefs.ac === undefined ? AC_BRIEF : briefs.ac },
  ]);
}

async function documentXml(projection: DocumentProjection): Promise<string> {
  const bytes = await renderDocx(projection, { generatedAtISO: '2026-12-12T00:00:00Z' });
  const zip = await JSZip.loadAsync(bytes);
  const xml = await zip.file('word/document.xml')?.async('string');
  if (xml === undefined) throw new Error('word/document.xml missing from the package');
  return xml;
}

function projectWordProjection(model: OutlineReadModel): DocumentProjection {
  return projectDocument({
    projectId: PROJECT_ID,
    projectRevision: model.projectRevision,
    projectName: 'Brief Project',
    nodes: outlineToDomainNodes(model),
    phases: [],
    scope: resolveOutlineExportScope(model, null, new Set()),
    generatedAt: '2026-12-12T00:00:00Z',
    locale: 'en-US',
  });
}

function onePagerProjection(model: OutlineReadModel): DocumentProjection {
  const built = projectFeatureOnePager({
    projectId: PROJECT_ID,
    projectRevision: model.projectRevision,
    projectName: 'Brief Project',
    featureNodeId: FEATURE_ID,
    nodes: outlineToDomainNodes(model),
    phases: [],
    unlockEdges: [],
    generatedAt: '2026-12-12T00:00:00Z',
    locale: 'en-US',
  });
  if (!('projection' in built)) throw new Error(built.error);
  return built.projection;
}

describe('outlineToDomainNodes (BF-a6189eaf)', () => {
  it('carries every authored brief through verbatim, and null stays null', () => {
    const model = buildModel({ theme: null });
    const nodes = outlineToDomainNodes(model);
    expect(nodes.map((n) => n.bodyText)).toEqual([null, FEATURE_BRIEF, AC_BRIEF]);
    expect(nodes.every((n) => n.projectId === PROJECT_ID)).toBe(true);
    expect(Object.isFrozen(nodes)).toBe(true);
    expect(nodes.every((n) => Object.isFrozen(n))).toBe(true);
  });

  it('keeps every other domain field from the read model', () => {
    const [theme, feature] = outlineToDomainNodes(buildModel());
    expect(theme).toMatchObject({ id: THEME_ID, parentId: null, title: 'Planning Theme', nodeType: 'Theme', position: 0n });
    expect(feature).toMatchObject({ id: FEATURE_ID, parentId: THEME_ID, deliveryStatus: 'not_started', completed: false });
  });
});

describe('Word exports include node briefs (BF-a6189eaf)', () => {
  it('Project Word Document renders the Theme and Feature briefs', async () => {
    const xml = await documentXml(projectWordProjection(buildModel()));
    expect(xml).toContain(THEME_BRIEF);
    expect(xml).toContain(FEATURE_BRIEF);
    // The outline export scope omits AcceptanceCriterion rows (Story 16.3);
    // projectDocument folds the in-scope Feature's direct criteria back in.
    expect(xml).toContain(AC_BRIEF);
  });

  it('includeBriefs: false drops every brief but keeps the criterion title', async () => {
    const model = buildModel();
    const xml = await documentXml(projectDocument({
      projectId: PROJECT_ID,
      projectRevision: model.projectRevision,
      projectName: 'Brief Project',
      nodes: outlineToDomainNodes(model),
      phases: [],
      scope: resolveOutlineExportScope(model, null, new Set()),
      generatedAt: '2026-12-12T00:00:00Z',
      locale: 'en-US',
      options: { includeBriefs: false },
    }));
    expect(xml).not.toContain(THEME_BRIEF);
    expect(xml).not.toContain(FEATURE_BRIEF);
    expect(xml).not.toContain(AC_BRIEF);
    expect(xml).toContain('Context survives reload');
  });

  it('includeOpenQuestions: false drops the open-questions callout but keeps briefs', async () => {
    const model = buildModel();
    const openQuestionsByNode = new Map([[FEATURE_ID, [Object.freeze({
      id: '019ffe10-0000-7000-8000-000000000020',
      projectId: PROJECT_ID,
      nodeId: FEATURE_ID,
      questionText: 'Which board first?',
      status: 'OPEN' as const,
      decisionText: null,
      position: 0n,
      resolvedAtISO: null,
      createdAtISO: '2026-12-12T00:00:00Z',
    })]]]);
    const render = (includeOpenQuestions: boolean) => documentXml(projectDocument({
      projectId: PROJECT_ID,
      projectRevision: model.projectRevision,
      projectName: 'Brief Project',
      nodes: outlineToDomainNodes(model),
      phases: [],
      scope: resolveOutlineExportScope(model, null, new Set()),
      generatedAt: '2026-12-12T00:00:00Z',
      locale: 'en-US',
      openQuestionsByNode,
      options: { includeOpenQuestions },
    }));
    expect(await render(true)).toContain('Open Questions &amp; Decisions');
    const xml = await render(false);
    expect(xml).not.toContain('Open Questions &amp; Decisions');
    expect(xml).not.toContain('Which board first?');
    expect(xml).toContain(THEME_BRIEF);
    expect(xml).toContain(FEATURE_BRIEF);
  });

  it('Feature 1-Pager renders the Feature brief and its acceptance-criterion brief', async () => {
    const xml = await documentXml(onePagerProjection(buildModel()));
    expect(xml).toContain(FEATURE_BRIEF);
    expect(xml).toContain(AC_BRIEF);
  });

  it('a cleared brief disappears from both exports', async () => {
    const model = buildModel({ feature: null });
    const projectXml = await documentXml(projectWordProjection(model));
    const onePagerXml = await documentXml(onePagerProjection(model));
    expect(projectXml).not.toContain(FEATURE_BRIEF);
    expect(onePagerXml).not.toContain(FEATURE_BRIEF);
    expect(projectXml).toContain(THEME_BRIEF);
  });
});

describe('settleBeforeCapture (BF-a6189eaf)', () => {
  function deferred(): { promise: Promise<void>; resolve: () => void; reject: (e: Error) => void } {
    let resolve!: () => void;
    let reject!: (e: Error) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  it('captures straight away when nothing is pending', async () => {
    let captures = 0;
    const result = await settleBeforeCapture({
      pendingSaves: new Map(),
      isQueueSettled: () => true,
      waitPoll: () => Promise.reject(new Error('should not poll')),
      maxPolls: 3,
      capture: () => ++captures,
    });
    expect(result).toEqual({ ok: true, value: 1 });
  });

  it('waits for an in-flight brief save, then captures the model it applied', async () => {
    const pending = new Map<string, { completion: Promise<void> }>();
    let model = 'brief v1';
    const save = deferred();
    pending.set('p:n', { completion: save.promise });
    void save.promise.then(() => {
      model = 'brief v2';
      pending.delete('p:n');
    });

    const result = settleBeforeCapture({
      pendingSaves: pending,
      isQueueSettled: () => true,
      waitPoll: () => Promise.resolve(),
      maxPolls: 100,
      capture: () => model,
    });
    save.resolve();
    await expect(result).resolves.toEqual({ ok: true, value: 'brief v2' });
  });

  it('drains a save that starts while it waits on an earlier one', async () => {
    const pending = new Map<string, { completion: Promise<void> }>();
    let model = 'brief v1';
    const first = deferred();
    const second = deferred();
    pending.set('p:a', { completion: first.promise });
    void first.promise.then(() => {
      pending.delete('p:a');
      // A chained save registers in the same turn the first one finishes.
      pending.set('p:b', { completion: second.promise });
      void second.promise.then(() => {
        model = 'brief v3';
        pending.delete('p:b');
      });
    });

    const result = settleBeforeCapture({
      pendingSaves: pending,
      isQueueSettled: () => true,
      waitPoll: () => Promise.resolve(),
      maxPolls: 100,
      capture: () => model,
    });
    first.resolve();
    await Promise.resolve();
    second.resolve();
    await expect(result).resolves.toEqual({ ok: true, value: 'brief v3' });
  });

  it('a rejected save does not abort the export', async () => {
    const pending = new Map<string, { completion: Promise<void> }>();
    const save = deferred();
    pending.set('p:n', { completion: save.promise });
    save.promise.catch(() => pending.delete('p:n'));

    const result = settleBeforeCapture({
      pendingSaves: pending,
      isQueueSettled: () => true,
      waitPoll: () => Promise.resolve(),
      maxPolls: 100,
      capture: () => 'unchanged',
    });
    save.reject(new Error('refused'));
    await expect(result).resolves.toEqual({ ok: true, value: 'unchanged' });
  });

  it('re-checks the saves after waiting on the queue', async () => {
    const pending = new Map<string, { completion: Promise<void> }>();
    let model = 'brief v1';
    let settled = false;
    const save = deferred();
    let polls = 0;
    const result = settleBeforeCapture({
      pendingSaves: pending,
      isQueueSettled: () => settled,
      waitPoll: async () => {
        polls += 1;
        if (settled) return;
        // While the queue drains, a brief save starts.
        settled = true;
        pending.set('p:n', { completion: save.promise });
        void save.promise.then(() => {
          model = 'brief v2';
          pending.delete('p:n');
        });
        queueMicrotask(() => save.resolve());
      },
      maxPolls: 3,
      capture: () => model,
    });
    await expect(result).resolves.toEqual({ ok: true, value: 'brief v2' });
    expect(polls).toBeGreaterThanOrEqual(1);
  });

  it('blocks without capturing when a brief save never settles', async () => {
    const pending = new Map<string, { completion: Promise<void> }>();
    pending.set('p:n', { completion: new Promise<void>(() => {}) });
    let polls = 0;
    let captured = false;
    const result = await settleBeforeCapture({
      pendingSaves: pending,
      isQueueSettled: () => true,
      waitPoll: async () => {
        polls += 1;
      },
      maxPolls: 5,
      capture: () => {
        captured = true;
        return 'never';
      },
    });
    expect(result).toEqual({ ok: false, reason: 'SaveNotSettled' });
    expect(polls).toBe(5);
    expect(captured).toBe(false);
  });

  it("ignores another project's stuck save and sees this project's saves live", async () => {
    const registry = new Map<string, { completion: Promise<void> }>();
    registry.set('other-project:n1', { completion: new Promise<void>(() => {}) });
    const view = projectPendingSaves(registry, 'this-project');
    expect(view.size).toBe(0);

    const result = await settleBeforeCapture({
      pendingSaves: view,
      isQueueSettled: () => true,
      waitPoll: () => Promise.reject(new Error('should not wait on another project')),
      maxPolls: 3,
      capture: () => 'this project captured',
    });
    expect(result).toEqual({ ok: true, value: 'this project captured' });

    // A save registered after the view was made is still seen.
    const save = deferred();
    registry.set('this-project:n2', { completion: save.promise });
    expect(view.size).toBe(1);
    expect([...view.values()].map((s) => s.completion)).toEqual([save.promise]);
    // A project id that is a prefix of another is not confused with it.
    expect(projectPendingSaves(registry, 'this').size).toBe(0);
  });

  it('gives up without capturing once the queue polls run out', async () => {
    let polls = 0;
    let captured = false;
    const result = await settleBeforeCapture({
      pendingSaves: new Map(),
      isQueueSettled: () => false,
      waitPoll: async () => {
        polls += 1;
      },
      maxPolls: 4,
      capture: () => {
        captured = true;
        return 'never';
      },
    });
    expect(result).toEqual({ ok: false, reason: 'QueueNotSettled' });
    expect(polls).toBe(4);
    expect(captured).toBe(false);
  });
});
