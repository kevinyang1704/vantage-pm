/**
 * Duplicate-subtree `idMap` regression suite (BF-aed7ea8e).
 *
 * `handleDuplicateSubtree` used to send `idMap: {}`, so both persistence
 * handlers fell back to the source id for every descendant row and SQLite
 * failed with `UNIQUE constraint failed: nodes.id`. These tests drive the
 * production command builder end-to-end through SQLite-WASM: the duplicated
 * root and every descendant must be persisted under freshly minted UUIDv7s
 * with remapped `parent_id` links, leaving the source subtree untouched.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import sqlite3InitModule, { type Database } from '@sqlite.org/sqlite-wasm';
import { prepareProductDatabase } from '../../adapters/persistence/repository.worker';
import { positionForAppend } from '../../domain/tree/sibling-position.policy';
import { UUID_V7_LOWERCASE } from '../../../spikes/phase-0-durability/src/command-receipt';
import { buildDuplicateSubtreeWireCommand } from './duplicate-subtree';

let sqlite: Awaited<ReturnType<typeof sqlite3InitModule>>;
beforeAll(async () => {
  sqlite = await sqlite3InitModule();
});

const PROJECT_ID = '019ffe00-0000-7000-8000-0000000000a1';
const ROOT_SIBLING = '019ffe00-0000-7000-8000-0000000000b0';
const ROOT_SIBLING_CHILD = '019ffe00-0000-7000-8000-0000000000b6';
const SOURCE_ROOT = '019ffe00-0000-7000-8000-0000000000b1';
const CHILD_A = '019ffe00-0000-7000-8000-0000000000b2';
const CHILD_B = '019ffe00-0000-7000-8000-0000000000b3';
const GRANDCHILD = '019ffe00-0000-7000-8000-0000000000b4';
const LATER_ROOT_SIBLING = '019ffe00-0000-7000-8000-0000000000b7';

type SeedNode = { readonly id: string; readonly parentId: string | null; readonly position: bigint; readonly title: string };

/** Root sibling (with a child), the duplicate source, its children and a later sibling. */
const SEED_NODES: readonly SeedNode[] = Object.freeze([
  { id: ROOT_SIBLING, parentId: null, position: 1000n, title: 'Root sibling' },
  { id: ROOT_SIBLING_CHILD, parentId: ROOT_SIBLING, position: 1000n, title: 'Root sibling child' },
  { id: SOURCE_ROOT, parentId: null, position: 2000n, title: 'Parent root' },
  { id: CHILD_A, parentId: SOURCE_ROOT, position: 1000n, title: 'Child A' },
  { id: CHILD_B, parentId: SOURCE_ROOT, position: 2000n, title: 'Child B' },
  { id: GRANDCHILD, parentId: CHILD_A, position: 1000n, title: 'Grandchild' },
  { id: LATER_ROOT_SIBLING, parentId: null, position: 3000n, title: 'Later root sibling' },
]);

const SEED_SQL = [
  `INSERT INTO projects(id,name,revision) VALUES('${PROJECT_ID}','Duplicate project',1);`,
  `INSERT INTO nodes(id,project_id,parent_id,title,position,node_type) VALUES ${SEED_NODES.map(
    (n) =>
      `('${n.id}','${PROJECT_ID}',${n.parentId === null ? 'NULL' : `'${n.parentId}'`},'${n.title}',${n.position.toString()},'Feature')`,
  ).join(',')};`,
].join('\n');

function selectRows(db: Database, sql: string, bind: readonly (string | number | null)[]): Record<string, unknown>[] {
  return db.exec({
    sql,
    bind: [...bind],
    rowMode: 'object',
    returnValue: 'resultRows',
  }) as unknown as Record<string, unknown>[];
}

function seed(): { db: Database; handler: ReturnType<typeof prepareProductDatabase> } {
  const db = new sqlite.oo1.DB(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  const handler = prepareProductDatabase(db);
  db.exec(SEED_SQL);
  return { db, handler };
}

/** Outline-read-model-shaped projection of the seeded rows. */
function outlineNodes(): readonly { readonly id: string; readonly parentId: string | null; readonly position: bigint }[] {
  return SEED_NODES.map((n) => ({ id: n.id, parentId: n.parentId, position: n.position }));
}

function persistedNodes(db: Database): Record<string, unknown>[] {
  return selectRows(
    db,
    `SELECT id, parent_id AS parentId, title, position FROM nodes WHERE project_id = ? ORDER BY id`,
    [PROJECT_ID],
  );
}

/** Deterministic, valid lowercase UUIDv7 for a non-negative integer. */
function uuidV7For(index: number): string {
  return `019ffe00-0000-7000-8000-${index.toString(16).padStart(12, '0')}`;
}

/**
 * Chain ids live in a payload space disjoint from the seeded nodes, so no
 * synthesized descendant can collide with `SOURCE_ROOT` (payload 0xb1, which
 * is below the chain length).
 */
function chainIdFor(index: number): string {
  return `019ffa00-0000-7000-8000-${index.toString(16).padStart(12, '0')}`;
}

describe('buildDuplicateSubtreeWireCommand (BF-aed7ea8e)', () => {
  it('persists a duplicated parent with children and grandchildren under fresh UUIDv7 ids', () => {
    const { db, handler } = seed();
    try {
      const before = persistedNodes(db);
      const cmd = buildDuplicateSubtreeWireCommand({
        projectId: PROJECT_ID,
        baseRevision: 1,
        sourceNodeId: SOURCE_ROOT,
        nodes: outlineNodes(),
      });

      const result = handler.apply(cmd);
      if (result.type !== 'ProductCommandApplied') {
        throw new Error(`expected applied, got ${result.type}: ${JSON.stringify(result)}`);
      }
      expect(result.type).toBe('ProductCommandApplied');

      // The id map is immutable and pinned root-first.
      expect(Object.isFrozen(cmd.idMap)).toBe(true);
      expect(cmd.idMap[SOURCE_ROOT]).toBe(cmd.newRootId);

      // Direct children plus grandchild are remapped; ancestors, siblings and
      // the whole unrelated root sibling subtree are excluded.
      expect(Object.keys(cmd.idMap).sort()).toEqual([SOURCE_ROOT, CHILD_A, CHILD_B, GRANDCHILD].sort());
      const descendants = [CHILD_A, CHILD_B, GRANDCHILD];
      const minted = [cmd.newRootId, ...descendants.map((id) => cmd.idMap[id])];
      for (const id of minted) expect(id).toMatch(UUID_V7_LOWERCASE);
      expect(new Set(minted).size).toBe(minted.length);
      for (const id of minted) expect(SEED_NODES.map((n) => n.id)).not.toContain(id);
      expect(cmd.idMap[ROOT_SIBLING]).toBeUndefined();
      expect(cmd.idMap[ROOT_SIBLING_CHILD]).toBeUndefined();
      expect(cmd.idMap[LATER_ROOT_SIBLING]).toBeUndefined();

      // The duplicated root sits between the source root and its next sibling.
      expect(cmd.newPosition).toBe('2500');

      const after = persistedNodes(db);
      const byId = new Map(after.map((row) => [String(row.id), row]));

      const duplicatedRoot = byId.get(cmd.newRootId);
      expect(duplicatedRoot).toBeDefined();
      expect(duplicatedRoot?.parentId).toBeNull();
      expect(String(duplicatedRoot?.position)).toBe('2500');
      expect(duplicatedRoot?.title).toBe('Parent root');

      // Direct children re-parent onto the duplicated root; the grandchild
      // re-parents onto its duplicated child, not the original one.
      for (const childId of [CHILD_A, CHILD_B]) {
        const duplicatedChild = byId.get(cmd.idMap[childId]);
        expect(duplicatedChild).toBeDefined();
        expect(duplicatedChild?.parentId).toBe(cmd.newRootId);
      }
      const duplicatedGrandchild = byId.get(cmd.idMap[GRANDCHILD]);
      expect(duplicatedGrandchild).toBeDefined();
      expect(duplicatedGrandchild?.parentId).toBe(cmd.idMap[CHILD_A]);

      // Source rows survive untouched with their original ids and parent links.
      for (const node of SEED_NODES) {
        const row = byId.get(node.id);
        expect(row).toBeDefined();
        expect(row?.parentId).toBe(node.parentId);
        expect(String(row?.position)).toBe(node.position.toString());
        expect(row?.title).toBe(node.title);
      }
      expect(after).toHaveLength(before.length + 4);
    } finally {
      db.close();
    }
  });

  it('duplicates a leaf node into a single sibling row', () => {
    const { db, handler } = seed();
    try {
      const cmd = buildDuplicateSubtreeWireCommand({
        projectId: PROJECT_ID,
        baseRevision: 1,
        sourceNodeId: ROOT_SIBLING_CHILD,
        nodes: outlineNodes(),
      });

      expect(handler.apply(cmd).type).toBe('ProductCommandApplied');
      expect(Object.keys(cmd.idMap)).toEqual([ROOT_SIBLING_CHILD]);
      expect(cmd.idMap[ROOT_SIBLING_CHILD]).toBe(cmd.newRootId);
      expect(cmd.newRootId).toMatch(UUID_V7_LOWERCASE);

      const siblings = selectRows(
        db,
        `SELECT id, parent_id AS parentId, position FROM nodes WHERE project_id = ? AND parent_id = ? ORDER BY position`,
        [PROJECT_ID, ROOT_SIBLING],
      );
      expect(siblings).toHaveLength(2);
      expect(siblings.map((row) => String(row.id))).toContain(cmd.newRootId);
      expect(String(siblings[1].position)).toBe(cmd.newPosition);
    } finally {
      db.close();
    }
  });

  it('places the copy between the source and its next sibling, appending after the last sibling', () => {
    const middle = buildDuplicateSubtreeWireCommand({
      projectId: PROJECT_ID,
      baseRevision: 1,
      sourceNodeId: SOURCE_ROOT,
      nodes: outlineNodes(),
    });
    // Source root at 2000 sits before the later root sibling at 3000.
    expect(middle.newPosition).toBe('2500');

    const last = buildDuplicateSubtreeWireCommand({
      projectId: PROJECT_ID,
      baseRevision: 1,
      sourceNodeId: LATER_ROOT_SIBLING,
      nodes: outlineNodes(),
    });
    expect(last.newPosition).toBe(positionForAppend(3000n).toString());

    // No integer gap remains between 1000 and 1001 → append fallback.
    const adjacent = buildDuplicateSubtreeWireCommand({
      projectId: PROJECT_ID,
      baseRevision: 1,
      sourceNodeId: SOURCE_ROOT,
      nodes: [
        { id: SOURCE_ROOT, parentId: null, position: 1000n },
        { id: LATER_ROOT_SIBLING, parentId: null, position: 1001n },
      ],
    });
    expect(adjacent.newPosition).toBe(positionForAppend(1000n).toString());

    // Nested siblings use the same rule inside their own parent.
    const nested = buildDuplicateSubtreeWireCommand({
      projectId: PROJECT_ID,
      baseRevision: 1,
      sourceNodeId: CHILD_A,
      nodes: outlineNodes(),
    });
    expect(nested.newPosition).toBe('1500');
  });

  it('terminates on malformed parent cycles and mints each descendant exactly once', () => {
    const selfReferencing = buildDuplicateSubtreeWireCommand({
      projectId: PROJECT_ID,
      baseRevision: 1,
      sourceNodeId: SOURCE_ROOT,
      nodes: [
        { id: SOURCE_ROOT, parentId: null, position: 1000n },
        { id: CHILD_A, parentId: SOURCE_ROOT, position: 1000n },
        // Malformed: a second row for the source hangs off its own descendant.
        { id: SOURCE_ROOT, parentId: CHILD_A, position: 2000n },
        { id: CHILD_B, parentId: SOURCE_ROOT, position: 2000n },
        // Malformed: a duplicate descendant id under a different parent.
        { id: CHILD_B, parentId: CHILD_A, position: 3000n },
      ],
    });

    expect(selfReferencing.idMap[SOURCE_ROOT]).toBe(selfReferencing.newRootId);
    expect(Object.keys(selfReferencing.idMap).sort()).toEqual([SOURCE_ROOT, CHILD_A, CHILD_B].sort());
    expect(new Set(Object.values(selfReferencing.idMap)).size).toBe(3);
  });

  it('walks a 20,000-deep descendant chain without exhausting the call stack', () => {
    const DEPTH = 20_000;
    const nodes: { readonly id: string; readonly parentId: string | null; readonly position: bigint }[] = [
      { id: SOURCE_ROOT, parentId: null, position: 1000n },
    ];
    let parentId = SOURCE_ROOT;
    for (let i = 1; i <= DEPTH; i += 1) {
      const id = chainIdFor(i);
      nodes.push({ id, parentId, position: 1000n });
      parentId = id;
    }

    let mintedCount = 0;
    const cmd = buildDuplicateSubtreeWireCommand({
      projectId: PROJECT_ID,
      baseRevision: 1,
      sourceNodeId: SOURCE_ROOT,
      nodes,
      createId: () => {
        mintedCount += 1;
        return uuidV7For(1_000_000 + mintedCount);
      },
    });

    expect(cmd.idMap[SOURCE_ROOT]).toBe(cmd.newRootId);
    expect(Object.keys(cmd.idMap)).toHaveLength(DEPTH + 1);
    expect(new Set(Object.values(cmd.idMap)).size).toBe(DEPTH + 1);
    expect(cmd.idMap[chainIdFor(DEPTH)]).toBe(uuidV7For(1_000_000 + DEPTH + 1));
    // newRootId + one id per descendant + the commandId.
    expect(mintedCount).toBe(DEPTH + 2);
    expect(Object.isFrozen(cmd)).toBe(true);
    expect(Object.isFrozen(cmd.idMap)).toBe(true);
  });
});
