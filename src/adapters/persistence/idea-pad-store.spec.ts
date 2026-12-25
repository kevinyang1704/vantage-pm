/** The Idea Pad sidecar table, and the one path from it into the plan. */

import { describe, expect, it } from 'vitest';
import { createUuidV7 } from '../../../spikes/phase-0-durability/src/command-receipt';
import { buildFeatureCommands } from '../../application/idea-pad/feature-commands';
import { IDEA_PAD_MAX_JSON_LENGTH } from '../../contracts/idea-pad';
import { createCreateProjectCommand } from '../../contracts/repository-commands';
import { createCreateProjectCommand as createDomainCreateProject } from '../../domain/project/create-project.command';
import { getDatabase, initWorkerDatabase, queryIdeaPad, queryPortableSnapshot, queryProjectNodes, queryProjects, resetWorkerDatabase, saveIdeaPad } from './repository.worker';

async function project(): Promise<string> {
  const handler = await initWorkerDatabase();
  const projectId = createUuidV7();
  handler.apply(createCreateProjectCommand(createDomainCreateProject({ commandId: createUuidV7(), projectId, name: 'Ideas' })));
  return projectId;
}

const revisionOf = (projectId: string): number | undefined => queryProjects().find((p) => p.id === projectId)?.revision;

describe('Idea Pad storage', () => {
  it('saves over the revision last read without touching the plan or its exports', async () => {
    const projectId = await project();
    const planRevision = revisionOf(projectId);
    expect(queryIdeaPad(projectId)).toEqual({ revision: 0, documentJson: null });
    expect(saveIdeaPad(projectId, 0, '{"note":"secret idea"}')).toEqual({ kind: 'Saved', revision: 1 });
    expect(queryIdeaPad(projectId)).toEqual({ revision: 1, documentJson: '{"note":"secret idea"}' });
    expect(revisionOf(projectId)).toBe(planRevision);
    expect(JSON.stringify(queryPortableSnapshot(projectId), (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v))).not.toContain('secret idea');
  });

  it('returns the newer pad instead of overwriting it', async () => {
    const projectId = await project();
    saveIdeaPad(projectId, 0, '{"v":1}');
    expect(saveIdeaPad(projectId, 0, '{"v":2}')).toEqual({ kind: 'Stale', current: { revision: 1, documentJson: '{"v":1}' } });
    expect(queryIdeaPad(projectId).documentJson).toBe('{"v":1}');
  });

  it('refuses broken or oversized documents and unknown projects', async () => {
    const projectId = await project();
    expect(() => saveIdeaPad(projectId, 0, '{')).toThrow('IDEA_PAD_INVALID');
    expect(() => saveIdeaPad(projectId, 0, `"${'x'.repeat(IDEA_PAD_MAX_JSON_LENGTH)}"`)).toThrow('IDEA_PAD_TOO_LARGE');
    expect(() => saveIdeaPad(createUuidV7(), 0, '{}')).toThrow('PROJECT_NOT_FOUND');
    // The refused writes left no transaction open.
    expect(saveIdeaPad(projectId, 0, '{}').kind).toBe('Saved');
  });

  it('goes with its project, and with a reset', async () => {
    const [kept, deleted] = [await project(), await project()];
    [kept, deleted].forEach((id) => saveIdeaPad(id, 0, '{}'));
    getDatabase()!.exec({ sql: 'DELETE FROM projects WHERE id = ?', bind: [deleted] });
    expect(queryIdeaPad(deleted).revision).toBe(0);
    expect(queryIdeaPad(kept).revision).toBe(1);
    resetWorkerDatabase();
    expect(queryIdeaPad(kept).revision).toBe(0);
  });
});

describe('adding an idea group to the plan', () => {
  it('creates the feature with its brief, criteria and questions in one batch', async () => {
    const projectId = await project();
    const handler = await initWorkerDatabase();
    const add = (parentId: string | null, title: string): string => {
      const model = queryProjectNodes(projectId);
      const { featureId, commands } = buildFeatureCommands({
        projectId,
        baseRevision: model.projectRevision,
        nodes: model.nodes as unknown as Parameters<typeof buildFeatureCommands>[0]['nodes'],
        parentId,
        draft: { title, ideas: ['Share a link', 'Show who paid'], criteria: ['Order ships\nwhen paid', 'Everyone is told'], questions: ['Who chases?'] },
        createId: () => createUuidV7(),
        nowISO: '2026-12-25T00:00:00.000Z',
      });
      const results = handler.applyBatch(commands);
      expect(results.map((r) => r.type)).toEqual(commands.map(() => 'ProductCommandApplied'));
      return featureId;
    };
    const first = add(null, 'Split the bill');
    const second = add(null, 'Tips');

    const { nodes } = queryProjectNodes(projectId);
    const feature = nodes.find((n) => n.id === first)!;
    expect(feature).toMatchObject({ title: 'Split the bill', nodeType: 'Feature', parentId: null, bodyText: '- Share a link\n- Show who paid' });
    expect(feature.openQuestions?.map((q) => q.questionText)).toEqual(['Who chases?']);
    expect(nodes.filter((n) => n.parentId === first).sort((a, b) => Number(a.position - b.position)).map((n) => [n.nodeType, n.title])).toEqual([
      ['AcceptanceCriterion', 'Order ships when paid'],
      ['AcceptanceCriterion', 'Everyone is told'],
    ]);
    expect(nodes.find((n) => n.id === second)!.position > feature.position).toBe(true);
  });
});
