/**
 * Duplicate-subtree parity suite (FP-2d022c35).
 *
 * Drives the shared `fixtures/duplicate-subtree-parity.json` fixture — the same
 * one the native `pmapp-core` handler tests consume — through SQLite-WASM so
 * both runtimes are proven to copy planning attributes, order equal-`(depth,
 * position)` descendants deterministically, and emit identical `SubtreeDuplicated`
 * ChangeSets and `nodes` rows.
 */
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import sqlite3InitModule, { type Database } from '@sqlite.org/sqlite-wasm';
import { prepareProductDatabase } from './repository.worker';
import { UndoEngine } from '../../application/undo/undo-engine';
import { CommandQueueOrchestrator } from '../../application/command-queue/command-queue-orchestrator';
import { validateConfirmedHistoryEntry, recoveryPayloadDigest } from '../../contracts/collaboration-recovery.validation';
import type { RecoveryFootprints } from '../../contracts/collaboration-recovery';
import type {
  DeleteSubtreeWireCommand,
  DuplicateSubtreeWireCommand,
  ProductCommand,
  ProductCommandResult,
} from '../../contracts/repository-commands';
import type { ChangeSet, NodeSnapshot } from '../../contracts/change-set';

type Fixture = {
  protocolVersion: '1.0.0';
  projectId: string;
  phaseId: string;
  visionNodeId: string;
  sourceSubtreeRootId: string;
  standaloneNodeId: string;
  legacySubtreeRootId: string;
  legacyChildNodeId: string;
  seedSql: string;
  subtreeDuplicateCommand: DuplicateSubtreeWireCommand;
  expectedSubtreeChangeSet: ChangeSet;
  expectedSubtreeRows: Record<string, unknown>[];
  undoDeleteCommand: DeleteSubtreeWireCommand;
  redoDuplicateCommand: DuplicateSubtreeWireCommand;
  expectedRedoChangeSet: ChangeSet;
  singleNodeDuplicateCommand: DuplicateSubtreeWireCommand;
  expectedSingleNodeChangeSet: ChangeSet;
  expectedSingleNodeRows: Record<string, unknown>[];
  legacySubtreeDuplicateCommand: DuplicateSubtreeWireCommand;
  expectedLegacySubtreeChangeSet: ChangeSet;
  expectedLegacySubtreeRows: Record<string, unknown>[];
};

const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/duplicate-subtree-parity.json', import.meta.url), 'utf8'),
) as Fixture;

let sqlite: Awaited<ReturnType<typeof sqlite3InitModule>>;
beforeAll(async () => {
  sqlite = await sqlite3InitModule();
});

function selectRows(db: Database, sql: string, bind: readonly (string | number | null)[]): Record<string, unknown>[] {
  return db.exec({
    sql,
    bind: [...bind],
    rowMode: 'object',
    returnValue: 'resultRows',
  }) as unknown as Record<string, unknown>[];
}

/** Loads the fixture's seed rows at project revision 1. */
function seed(): { db: Database; handler: ReturnType<typeof prepareProductDatabase> } {
  const db = new sqlite.oo1.DB(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  const handler = prepareProductDatabase(db);
  db.exec(fixture.seedSql);
  return { db, handler };
}

/** Asserts every replayed/committed SubtreeDuplicated object is frozen. */
function expectFrozenChangeSet(changeSet: ChangeSet): void {
  expect(Object.isFrozen(changeSet)).toBe(true);
  expect(Object.isFrozen(changeSet.changes)).toBe(true);
  for (const change of changeSet.changes) {
    expect(Object.isFrozen(change)).toBe(true);
    if (change.type !== 'SubtreeDuplicated') continue;
    expect(Object.isFrozen(change.nodes)).toBe(true);
    for (const node of change.nodes) expect(Object.isFrozen(node)).toBe(true);
  }
}

function appliedChangeSet(result: ProductCommandResult): ChangeSet {
  if (result.type !== 'ProductCommandApplied') throw new Error(`expected applied: ${result.code}`);
  if (!result.changeSet) throw new Error('expected changeSet');
  return result.changeSet;
}

/** Sorted key sets prove TS emits exactly the native wire keys. */
function sortedKeys(value: unknown): string[] {
  return Object.keys(value as Record<string, unknown>).sort();
}

function expectWireKeys(changeSet: ChangeSet, expected: ChangeSet): void {
  for (const change of expected.changes) {
    if (change.type !== 'SubtreeDuplicated') continue;
    const actual = changeSet.changes.find((candidate) => candidate.type === 'SubtreeDuplicated');
    if (!actual || actual.type !== 'SubtreeDuplicated') throw new Error('missing SubtreeDuplicated change');
    expect(actual.nodes.map(sortedKeys)).toEqual(change.nodes.map(sortedKeys));
  }
}

function duplicatedRows(db: Database, rootIds: readonly string[]): Record<string, unknown>[] {
  const placeholders = rootIds.map(() => '?').join(', ');
  return selectRows(
    db,
    `SELECT id, project_id AS projectId, parent_id AS parentId, title, body_text AS bodyText,
            position, node_type AS nodeType, start_date AS startDate, end_date AS endDate,
            duration_days AS durationDays, schedule_source_mode AS scheduleSourceMode,
            completed, effort_points AS effortPoints, effort_points_done AS effortPointsDone,
            strategic_weight AS strategicWeight, phase_id AS phaseId, delivery_status AS deliveryStatus
     FROM nodes WHERE id IN (${placeholders}) ORDER BY id`,
    rootIds,
  );
}

const unavailableFootprint: RecoveryFootprints = {
  availability: 'unavailable',
  reason: 'LEGACY_METADATA_UNAVAILABLE',
  knownTargets: [],
};

async function confirmedHistoryEntry(
  command: ProductCommand,
  result: ProductCommandResult,
  serverRevision: number,
) {
  return {
    command,
    result,
    payloadDigest: await recoveryPayloadDigest(command),
    actorId: null,
    wireIdentityAvailability: 'original' as const,
    protocolVersion: '1.0.0' as const,
    serverRevision,
    receiptRevisionAvailability: 'authoritative' as const,
    recordedAtIso: null,
    label: null,
    commandFootprint: unavailableFootprint,
    effectFootprint: unavailableFootprint,
    deletionMetadata: 'not-applicable' as const,
  };
}

describe('duplicate subtree planning-attribute parity', () => {
  it('matches shared parity fixture rows, deterministic ordering, and ChangeSet wire keys across subtree, single-node, and legacy-value duplications', () => {
    const { db, handler } = seed();
    try {
      // 1 -> 2: multi-level, multi-branch subtree duplication.
      const subtree = handler.apply(fixture.subtreeDuplicateCommand);
      const subtreeChangeSet = appliedChangeSet(subtree);
      expect(JSON.parse(JSON.stringify(subtreeChangeSet))).toEqual(fixture.expectedSubtreeChangeSet);
      expectWireKeys(subtreeChangeSet, fixture.expectedSubtreeChangeSet);
      expectFrozenChangeSet(subtreeChangeSet);
      const subtreeChange = subtreeChangeSet.changes[0];
      if (subtreeChange.type !== 'SubtreeDuplicated') throw new Error('expected SubtreeDuplicated');
      // Both depth-2 descendants share (depth 2, position 1000); the id
      // tie-breaker orders the smaller id (branch B's child) first.
      expect(subtreeChange.nodes.map((node: NodeSnapshot) => node.nodeId)).toEqual(
        fixture.expectedSubtreeChangeSet.changes[0].type === 'SubtreeDuplicated'
          ? fixture.expectedSubtreeChangeSet.changes[0].nodes.map((node) => node.nodeId)
          : [],
      );
      const subtreeRootIds = fixture.expectedSubtreeRows.map((row) => String(row.id));
      expect(duplicatedRows(db, subtreeRootIds)).toEqual(fixture.expectedSubtreeRows);

      // 2 -> 3: undo the duplication.
      expect(handler.apply(fixture.undoDeleteCommand).type).toBe('ProductCommandApplied');
      expect(duplicatedRows(db, subtreeRootIds)).toEqual([]);

      // 3 -> 4: redo re-creates identical rows and snapshots.
      const redo = handler.apply(fixture.redoDuplicateCommand);
      const redoChangeSet = appliedChangeSet(redo);
      expect(JSON.parse(JSON.stringify(redoChangeSet))).toEqual(fixture.expectedRedoChangeSet);
      expectFrozenChangeSet(redoChangeSet);
      expect(duplicatedRows(db, subtreeRootIds)).toEqual(fixture.expectedSubtreeRows);

      // 4 -> 5: standalone single-node duplication.
      const single = handler.apply(fixture.singleNodeDuplicateCommand);
      const singleChangeSet = appliedChangeSet(single);
      expect(JSON.parse(JSON.stringify(singleChangeSet))).toEqual(fixture.expectedSingleNodeChangeSet);
      expectWireKeys(singleChangeSet, fixture.expectedSingleNodeChangeSet);
      expectFrozenChangeSet(singleChangeSet);
      expect(duplicatedRows(db, fixture.expectedSingleNodeRows.map((row) => String(row.id)))).toEqual(
        fixture.expectedSingleNodeRows,
      );

      // 5 -> 6: legacy values persist verbatim while the wire snapshot omits
      // the non-canonical enum fields.
      const legacy = handler.apply(fixture.legacySubtreeDuplicateCommand);
      const legacyChangeSet = appliedChangeSet(legacy);
      expect(JSON.parse(JSON.stringify(legacyChangeSet))).toEqual(fixture.expectedLegacySubtreeChangeSet);
      expectWireKeys(legacyChangeSet, fixture.expectedLegacySubtreeChangeSet);
      expectFrozenChangeSet(legacyChangeSet);
      expect(duplicatedRows(db, fixture.expectedLegacySubtreeRows.map((row) => String(row.id)))).toEqual(
        fixture.expectedLegacySubtreeRows,
      );
    } finally {
      db.close();
    }
  });

  it('round-trips Undo (DeleteSubtree) and Redo (DuplicateSubtree) via UndoEngine with identical rows and SubtreeDuplicated ChangeSets', async () => {
    const { db, handler } = seed();
    try {
      const engine = new UndoEngine(new CommandQueueOrchestrator(async (command) => handler.apply(command)));

      const applied = handler.apply(fixture.subtreeDuplicateCommand);
      const changeSet = appliedChangeSet(applied);
      engine.recordAppliedCommand(fixture.subtreeDuplicateCommand, changeSet);

      const duplicatedIds = fixture.expectedSubtreeRows.map((row) => String(row.id));
      expect(duplicatedRows(db, duplicatedIds)).toEqual(fixture.expectedSubtreeRows);

      // Undo removes the duplicated subtree and leaves the source untouched.
      const undone = await engine.undo(fixture.projectId, 2);
      if (!undone || undone.type !== 'ProductCommandApplied') throw new Error('expected undo applied');
      expect(undone.changeSet?.changes[0].type).toBe('SubtreeDeleted');
      expect(duplicatedRows(db, duplicatedIds)).toEqual([]);
      const sourceRows = selectRows(
        db,
        `SELECT id FROM nodes WHERE id IN (?, ?, ?, ?, ?) ORDER BY id`,
        [
          fixture.sourceSubtreeRootId,
          '019ffe00-0000-7000-8000-0000000000b2',
          '019ffe00-0000-7000-8000-0000000000b3',
          '019ffe00-0000-7000-8000-0000000000b4',
          '019ffe00-0000-7000-8000-0000000000b9',
        ],
      );
      expect(sourceRows).toHaveLength(5);

      // Redo re-creates identical rows and an identical SubtreeDuplicated change.
      const redone = await engine.redo(fixture.projectId, 3);
      if (!redone || redone.type !== 'ProductCommandApplied') throw new Error('expected redo applied');
      const redoneChangeSet = appliedChangeSet(redone);
      expectFrozenChangeSet(redoneChangeSet);
      const redoneChange = redoneChangeSet.changes[0];
      if (redoneChange.type !== 'SubtreeDuplicated') throw new Error('expected SubtreeDuplicated');
      const expectedChange = fixture.expectedSubtreeChangeSet.changes[0];
      if (expectedChange.type !== 'SubtreeDuplicated') throw new Error('expected SubtreeDuplicated');
      expect(JSON.parse(JSON.stringify(redoneChange.nodes))).toEqual(
        JSON.parse(JSON.stringify(expectedChange.nodes)),
      );
      expect(duplicatedRows(db, duplicatedIds)).toEqual(fixture.expectedSubtreeRows);
    } finally {
      db.close();
    }
  });

  it('produces recovery-envelope-valid confirmed history entries (including legacy-value sources) and frozen idempotent receipt replays', async () => {
    const { db, handler } = seed();
    try {
      const first = handler.apply(fixture.subtreeDuplicateCommand);
      const firstChangeSet = appliedChangeSet(first);
      expect(JSON.parse(JSON.stringify(firstChangeSet))).toEqual(fixture.expectedSubtreeChangeSet);
      expectFrozenChangeSet(firstChangeSet);

      // Idempotent replay of the same commandId rehydrates the stored result.
      const replay = handler.apply(fixture.subtreeDuplicateCommand);
      if (replay.type !== 'ProductCommandApplied') throw new Error('expected applied replay');
      expect(replay.disposition).toBe('StoredResultReturned');
      expect(JSON.parse(JSON.stringify(replay.changeSet))).toEqual(fixture.expectedSubtreeChangeSet);
      expect(Object.isFrozen(replay)).toBe(true);
      expectFrozenChangeSet(replay.changeSet!);

      // Confirm the canonical duplication is a valid confirmed history entry.
      const canonicalEntry = await confirmedHistoryEntry(fixture.subtreeDuplicateCommand, first, 2);
      await expect(
        validateConfirmedHistoryEntry(canonicalEntry, fixture.projectId),
      ).resolves.toBeTruthy();

      expect(handler.apply(fixture.undoDeleteCommand).type).toBe('ProductCommandApplied');
      expect(handler.apply(fixture.redoDuplicateCommand).type).toBe('ProductCommandApplied');
      expect(handler.apply(fixture.singleNodeDuplicateCommand).type).toBe('ProductCommandApplied');

      // Legacy-value source duplication: wire omits non-canonical enum fields.
      const legacy = handler.apply(fixture.legacySubtreeDuplicateCommand);
      const legacyChangeSet = appliedChangeSet(legacy);
      expect(JSON.parse(JSON.stringify(legacyChangeSet))).toEqual(fixture.expectedLegacySubtreeChangeSet);
      expectFrozenChangeSet(legacyChangeSet);

      const legacyReplay = handler.apply(fixture.legacySubtreeDuplicateCommand);
      if (legacyReplay.type !== 'ProductCommandApplied') throw new Error('expected applied replay');
      expect(legacyReplay.disposition).toBe('StoredResultReturned');
      expect(JSON.parse(JSON.stringify(legacyReplay.changeSet))).toEqual(
        fixture.expectedLegacySubtreeChangeSet,
      );
      expectFrozenChangeSet(legacyReplay.changeSet!);

      const legacyEntry = await confirmedHistoryEntry(fixture.legacySubtreeDuplicateCommand, legacy, 6);
      await expect(
        validateConfirmedHistoryEntry(legacyEntry, fixture.projectId),
      ).resolves.toBeTruthy();
    } finally {
      db.close();
    }
  });
});
