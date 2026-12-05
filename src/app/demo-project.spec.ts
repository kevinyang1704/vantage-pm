import { describe, expect, it } from 'vitest';
import { createDemoProject } from './demo-project';
import { importProject } from '../application/portable-file/import-project';

describe('fictional demo project copies', () => {
  it('validates the complete fixture and remaps every reference for independent copies', async () => {
    const a = await createDemoProject();
    const b = await createDemoProject();
    expect(a.projectName).toBe('Alpha Stock Trading App - Demo Project');
    expect(a.nodes).toHaveLength(78);
    expect(a.unlockEdges).toHaveLength(21);
    expect(a.openQuestions).toHaveLength(5);
    expect(a.phases).toHaveLength(3);
    const ids = (p: typeof a) => [p.projectId, ...p.nodes.map(n => n.id), ...p.phases.map(n => n.id), ...p.unlockEdges.map(n => n.id), ...p.openQuestions.map(n => n.id), ...(p.forecastPlan?.roster ?? []).map(n => n.id)];
    const original = new Set(ids(a));
    expect(ids(b).every(id => !original.has(id))).toBe(true);
    for (const snapshot of [a, b]) {
      const envelope = { schemaVersion: 10, exportedAt: '2026-10-31T12:00:00.000Z', project: { id: snapshot.projectId, name: snapshot.projectName }, ...Object.fromEntries(Object.entries(snapshot).filter(([key]) => !['projectId', 'projectName', 'projectRevision'].includes(key))) };
      expect(importProject(JSON.stringify(envelope), () => false).ok).toBe(true);
      const nodes = new Set(snapshot.nodes.map(n => n.id));
      expect(snapshot.unlockEdges.every(e => nodes.has(e.sourceNodeId) && nodes.has(e.targetNodeId))).toBe(true);
      expect(snapshot.nodes.every(n => n.parentId === null || nodes.has(n.parentId))).toBe(true);
      expect(snapshot.forecastPlan?.sprintPlan?.placements.every(p => nodes.has(p.itemId))).toBe(true);
    }
  });

  it('places the sample work from the current sprint on, however old the fixture is', async () => {
    const onStart = await createDemoProject('2026-11-02');
    const later = await createDemoProject('2026-12-01'); // 29 days later: two sprints on
    const first = (p: typeof onStart) => Math.min(...(p.forecastPlan?.sprintPlan?.placements ?? []).map(x => x.sprint));
    expect(first(onStart)).toBe(1);
    expect(first(later)).toBe(3);
    expect(later.forecastPlan?.sprintPlan?.placements).toHaveLength(19);
  });
});
