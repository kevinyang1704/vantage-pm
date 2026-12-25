/**
 * Idea Pad sidecar table (browser SQLite).
 *
 * Kept out of `PRODUCT_SCHEMA_DDL` on purpose: tables listed there are part of
 * the authored project and are captured by collaboration snapshots. Mirrors
 * `crates/pmapp-core/src/db/idea_pad.rs`.
 */

import type { Database } from '@sqlite.org/sqlite-wasm';
import { assertIdeaPadJson, type IdeaPadRecord, type IdeaPadSaveResult } from '../../contracts/idea-pad';
import { assertWritableSchema } from './schema';

export const IDEA_PAD_DDL = `CREATE TABLE IF NOT EXISTS idea_pads(project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,revision INTEGER NOT NULL,document_json TEXT NOT NULL);`;

export function initializeIdeaPadSchema(db: Database): void {
  db.exec(IDEA_PAD_DDL);
}

function rows(db: Database, sql: string, projectId: string): Record<string, unknown>[] {
  return db.exec({ sql, bind: [projectId], rowMode: 'object', returnValue: 'resultRows' }) as unknown as Record<string, unknown>[];
}

export function queryIdeaPadDb(db: Database, projectId: string): IdeaPadRecord {
  const row = rows(db, 'SELECT revision, document_json FROM idea_pads WHERE project_id = ?', projectId)[0];
  return Object.freeze(
    row
      ? { revision: Number(row.revision), documentJson: String(row.document_json) }
      : { revision: 0, documentJson: null },
  );
}

/** Saves only over the revision the caller last read, so two windows cannot silently overwrite each other. */
export function saveIdeaPadDb(
  db: Database,
  projectId: string,
  baseRevision: number,
  documentJson: string,
): IdeaPadSaveResult {
  assertIdeaPadJson(documentJson);
  db.exec('BEGIN IMMEDIATE');
  try {
    assertWritableSchema(db);
    if (rows(db, 'SELECT 1 AS found FROM projects WHERE id = ?', projectId).length === 0) {
      throw new Error('PROJECT_NOT_FOUND');
    }
    const current = queryIdeaPadDb(db, projectId);
    if (current.revision !== baseRevision) {
      db.exec('ROLLBACK');
      return Object.freeze({ kind: 'Stale', current });
    }
    const revision = baseRevision + 1;
    db.exec({
      sql: `INSERT INTO idea_pads(project_id, revision, document_json) VALUES(?, ?, ?)
            ON CONFLICT(project_id) DO UPDATE SET revision = excluded.revision, document_json = excluded.document_json`,
      bind: [projectId, revision, documentJson],
    });
    db.exec('COMMIT');
    return Object.freeze({ kind: 'Saved', revision });
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* keep the original error */ }
    throw error;
  }
}
