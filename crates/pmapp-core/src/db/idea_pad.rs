//! Idea Pad sidecar: one scratch document per project, stored beside the plan
//! and outside `PRODUCT_SCHEMA_DDL`, so it never joins collaboration snapshots.
//! Mirrors `src/adapters/persistence/idea-pad-store.ts`.
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Serialize;

use crate::protocol::RepositoryError;

pub const DDL: &str = "CREATE TABLE IF NOT EXISTS idea_pads(project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,revision INTEGER NOT NULL,document_json TEXT NOT NULL);";

/// Same limit as `IDEA_PAD_MAX_JSON_LENGTH`, counted in UTF-16 units like JavaScript.
const MAX_JSON_LENGTH: usize = 2_000_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeaPadRecord {
    pub revision: i64,
    pub document_json: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind")]
pub enum IdeaPadSaveResult {
    Saved { revision: i64 },
    Stale { current: IdeaPadRecord },
}

fn storage(_: rusqlite::Error) -> RepositoryError {
    RepositoryError::Internal
}

pub fn query(conn: &Connection, project_id: &str) -> Result<IdeaPadRecord, RepositoryError> {
    let row = conn
        .query_row(
            "SELECT revision, document_json FROM idea_pads WHERE project_id = ?1",
            [project_id],
            |r| Ok(IdeaPadRecord { revision: r.get(0)?, document_json: Some(r.get(1)?) }),
        )
        .optional()
        .map_err(storage)?;
    Ok(row.unwrap_or(IdeaPadRecord { revision: 0, document_json: None }))
}

/// Saves only over the revision the caller last read.
pub fn save(
    conn: &mut Connection,
    project_id: &str,
    base_revision: i64,
    document_json: &str,
) -> Result<IdeaPadSaveResult, RepositoryError> {
    if document_json.encode_utf16().count() > MAX_JSON_LENGTH
        || serde_json::from_str::<serde::de::IgnoredAny>(document_json).is_err()
    {
        return Err(RepositoryError::InvalidRequest);
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(storage)?;
    let project_exists = tx
        .prepare("SELECT 1 FROM projects WHERE id = ?1")
        .and_then(|mut statement| statement.exists([project_id]))
        .map_err(storage)?;
    if !project_exists {
        return Err(RepositoryError::InvalidRequest);
    }
    let current = query(&tx, project_id)?;
    if current.revision != base_revision {
        return Ok(IdeaPadSaveResult::Stale { current });
    }
    let revision = base_revision + 1;
    tx.execute(
        "INSERT INTO idea_pads(project_id, revision, document_json) VALUES(?1, ?2, ?3)
         ON CONFLICT(project_id) DO UPDATE SET revision = excluded.revision, document_json = excluded.document_json",
        params![project_id, revision, document_json],
    )
    .map_err(storage)?;
    tx.commit().map_err(storage)?;
    Ok(IdeaPadSaveResult::Saved { revision })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        crate::db::handler::initialize_schema(&conn).unwrap();
        conn.execute("INSERT INTO projects(id, name, revision) VALUES('p1', 'One', 7)", []).unwrap();
        conn
    }

    #[test]
    fn saves_over_the_revision_last_read_and_leaves_the_plan_revision_alone() {
        let mut conn = store();
        assert_eq!(query(&conn, "p1").unwrap(), IdeaPadRecord { revision: 0, document_json: None });
        assert_eq!(save(&mut conn, "p1", 0, "{\"a\":1}").unwrap(), IdeaPadSaveResult::Saved { revision: 1 });
        assert_eq!(save(&mut conn, "p1", 1, "{\"a\":2}").unwrap(), IdeaPadSaveResult::Saved { revision: 2 });
        let stored = IdeaPadRecord { revision: 2, document_json: Some("{\"a\":2}".into()) };
        assert_eq!(query(&conn, "p1").unwrap(), stored);

        // A second window that read revision 1 gets the newer pad back instead of overwriting it.
        assert_eq!(save(&mut conn, "p1", 1, "{}").unwrap(), IdeaPadSaveResult::Stale { current: stored.clone() });
        assert_eq!(query(&conn, "p1").unwrap(), stored);
        let plan: i64 = conn.query_row("SELECT revision FROM projects WHERE id = 'p1'", [], |r| r.get(0)).unwrap();
        assert_eq!(plan, 7);
    }

    #[test]
    fn refuses_bad_json_and_unknown_projects_and_goes_with_its_project() {
        let mut conn = store();
        assert_eq!(save(&mut conn, "p1", 0, "{"), Err(RepositoryError::InvalidRequest));
        assert_eq!(save(&mut conn, "missing", 0, "{}"), Err(RepositoryError::InvalidRequest));
        save(&mut conn, "p1", 0, "{}").unwrap();
        conn.execute("DELETE FROM projects WHERE id = 'p1'", []).unwrap();
        assert_eq!(query(&conn, "p1").unwrap().revision, 0);
    }

    #[test]
    fn wire_shape_matches_the_typescript_contract() {
        let stale = IdeaPadSaveResult::Stale { current: IdeaPadRecord { revision: 3, document_json: Some("{}".into()) } };
        assert_eq!(
            serde_json::to_value(&stale).unwrap(),
            serde_json::json!({ "kind": "Stale", "current": { "revision": 3, "documentJson": "{}" } })
        );
        assert_eq!(serde_json::to_value(IdeaPadSaveResult::Saved { revision: 1 }).unwrap(), serde_json::json!({ "kind": "Saved", "revision": 1 }));
    }
}
