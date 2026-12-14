//! Backup/restore command surface (E9-FR8, E9-FR9, E9-AR5, E9-AR6).
//!
//! Commands accept only validated candidate paths returned by the native
//! dialog plugin; the webview never passes arbitrary paths. Results are
//! sanitized unions; progress is advisory and body-free.

use std::path::{Path, PathBuf};

use tauri::{AppHandle, Manager, State};

use crate::backup;
use crate::db::runtime::RepositoryRuntime;
use crate::protocol::errors::RepositoryError;

/// Resolves the app-managed backup directory (created only once a restore passes pre-flight).
fn backup_dir(app: &AppHandle) -> Result<PathBuf, RepositoryError> {
    let app_data = app.path().app_data_dir().map_err(|_| RepositoryError::Internal)?;
    Ok(app_data.join("backups"))
}

/// Resolves the live database path for the current runtime.
fn db_path(app: &AppHandle) -> Result<PathBuf, RepositoryError> {
    let app_data = app.path().app_data_dir().map_err(|_| RepositoryError::Internal)?;
    let development = cfg!(debug_assertions);
    Ok(crate::state::state::resolve_db_path(&app_data, development))
}

/// `repository_export_package` — generates a consistent snapshot and packages
/// it as a `.pmapp` file at the given destination (chosen via the native save
/// dialog on the webview side).
#[tauri::command]
pub async fn repository_export_package(
    app: AppHandle,
    state: State<'_, RepositoryRuntime>,
    project_id: String,
    dest_path: String,
) -> Result<serde_json::Value, RepositoryError> {
    // Quiesce briefly for a consistent snapshot.
    let runtime = state.inner().clone();
    let _ = runtime.pause_intake().await;

    let dest = PathBuf::from(&dest_path);
    let db = db_path(&app)?;

    // Snapshot to a temp sibling of the destination, then package it.
    let tmp_snapshot = dest.with_extension("sqlite.tmp");
    backup::snapshot_to(&db, &tmp_snapshot)?;
    backup::package_pmapp(&tmp_snapshot, &dest, &project_id, crate::db::schema::CURRENT_SCHEMA_VERSION)?;
    let _ = std::fs::remove_file(&tmp_snapshot);

    let _ = runtime.resume_intake().await;
    Ok(serde_json::json!({
        "projectId": project_id,
        "destPath": dest_path,
        "exportedAt": chrono::Utc::now().to_rfc3339(),
        "verified": true,
    }))
}

fn inspect_pmapp_request(path: &str) -> Result<backup::PmappInspection, RepositoryError> {
    if path.trim().is_empty() {
        return Err(RepositoryError::InvalidRequest);
    }
    backup::inspect_candidate(Path::new(path))
}

fn restore_package_request(path: &str, expected_confirmation_digest: &str) -> Result<PathBuf, RepositoryError> {
    if path.trim().is_empty() || !backup::is_valid_sha256_hex(expected_confirmation_digest) {
        return Err(RepositoryError::InvalidRequest);
    }
    Ok(PathBuf::from(path))
}

/// Runs a read-only helper on a blocking worker thread so archive I/O, ZIP
/// inflation, and SQLite verification never block Tauri's main (UI) thread.
async fn run_blocking_inspect<T, F>(work: F) -> Result<T, RepositoryError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, RepositoryError> + Send + 'static,
{
    tokio::task::spawn_blocking(work).await.map_err(|_| RepositoryError::Internal)?
}

/// `inspect_pmapp` — read-only pre-flight; takes no `RepositoryRuntime` by design.
#[tauri::command]
pub async fn inspect_pmapp(path: String) -> Result<backup::PmappInspection, RepositoryError> {
    run_blocking_inspect(move || inspect_pmapp_request(&path)).await
}

/// `repository_validate_package` — candidate validation pipeline for a
/// `.pmapp` file chosen via the native open dialog.
#[tauri::command]
pub fn repository_validate_package(path: String) -> Result<serde_json::Value, RepositoryError> {
    let inspection = inspect_pmapp_request(&path)?;
    Ok(serde_json::json!({
        "valid": true,
        "projectId": inspection.project_id,
    }))
}

/// `repository_restore_package` — restore of the archive whose inspected digest the user confirmed.
#[tauri::command]
pub async fn repository_restore_package(
    app: AppHandle,
    state: State<'_, RepositoryRuntime>,
    path: String,
    expected_confirmation_digest: String,
) -> Result<serde_json::Value, RepositoryError> {
    let package = restore_package_request(&path, &expected_confirmation_digest)?;
    let runtime = state.inner().clone();
    let db = db_path(&app)?;
    let dir = backup_dir(&app)?;
    backup::restore_package(&runtime, &package, &db, &dir, &expected_confirmation_digest).await?;
    Ok(serde_json::json!({
        "restored": true,
        "at": chrono::Utc::now().to_rfc3339(),
    }))
}

/// `repository_read_import_candidate` — reads a portable `.pmapp.json`
/// candidate for browser→desktop migration (E9-FR13). Validates the size
/// limit and reads via a narrow purpose-built command; the webview never
/// receives arbitrary filesystem read capabilities.
#[tauri::command]
pub fn repository_read_import_candidate(path: String) -> Result<String, RepositoryError> {
    use std::io::Read;
    let p = PathBuf::from(&path);
    let meta = std::fs::metadata(&p).map_err(|_| RepositoryError::InvalidRequest)?;
    if meta.len() > backup::MAX_CANDIDATE_SIZE_BYTES {
        return Err(RepositoryError::InvalidRequest);
    }
    let mut file = std::fs::File::open(&p).map_err(|_| RepositoryError::InvalidRequest)?;
    let mut content = String::new();
    file.read_to_string(&mut content).map_err(|_| RepositoryError::InvalidRequest)?;
    Ok(content)
}

/// Maximum export file size (50 MiB) to guard against unbounded writes.
pub const MAX_EXPORT_SIZE_BYTES: u64 = 50 * 1024 * 1024;

/// `save_office_export` — writes generated DOCX or PPTX bytes to a destination
/// path selected by the user via the native save dialog (E12-FR1, E12-FR2, E12-AR2).
/// Validates extension (.docx or .pptx) and writes the complete byte buffer.
#[tauri::command]
pub fn save_office_export(path: String, bytes: Vec<u8>) -> Result<serde_json::Value, RepositoryError> {
    if bytes.is_empty() || bytes.len() as u64 > MAX_EXPORT_SIZE_BYTES {
        return Err(RepositoryError::InvalidRequest);
    }
    let p = PathBuf::from(&path);
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_lowercase());

    match ext.as_deref() {
        Some("docx") | Some("pptx") => {}
        _ => return Err(RepositoryError::InvalidRequest),
    }

    if let Some(parent) = p.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            std::fs::create_dir_all(parent).map_err(|_| RepositoryError::Internal)?;
        }
    }

    std::fs::write(&p, &bytes).map_err(|_| RepositoryError::Internal)?;

    Ok(serde_json::json!({
        "saved": true,
        "path": path,
        "bytesWritten": bytes.len(),
    }))
}

/// `save_portable_project` — writes a portable `*.pmapp.json` envelope through
/// the native save boundary (E13-FR6, E13 Task 5). The `.pmapp.json` suffix is
/// an indivisible artifact class; mismatched extensions and unsafe paths are
/// rejected. The complete byte buffer is written to a sibling temporary file
/// and atomically promoted on success.
#[tauri::command]
pub fn save_portable_project(path: String, bytes: Vec<u8>) -> Result<serde_json::Value, RepositoryError> {
    if bytes.is_empty() || bytes.len() as u64 > MAX_EXPORT_SIZE_BYTES {
        return Err(RepositoryError::InvalidRequest);
    }
    let p = PathBuf::from(&path);
    let file_name = p
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default()
        .to_lowercase();
    // Exact indivisible suffix: `*.pmapp.json` (never a bare `.json`).
    if !file_name.ends_with(".pmapp.json") || file_name.len() <= ".pmapp.json".len() {
        return Err(RepositoryError::InvalidRequest);
    }

    if let Some(parent) = p.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            std::fs::create_dir_all(parent).map_err(|_| RepositoryError::Internal)?;
        }
    }

    // Write to a sibling temp file, then atomically promote.
    let tmp = p.with_extension("pmapp.json.tmp");
    std::fs::write(&tmp, &bytes).map_err(|_| RepositoryError::Internal)?;
    std::fs::rename(&tmp, &p).map_err(|_| {
        let _ = std::fs::remove_file(&tmp);
        RepositoryError::Internal
    })?;

    Ok(serde_json::json!({
        "saved": true,
        "path": path,
        "bytesWritten": bytes.len(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::handler;
    use crate::db::schema::{CURRENT_SCHEMA_VERSION, PMAPP_APPLICATION_ID};
    use rusqlite::Connection;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pmapp-backup-command-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn valid_package(dir: &Path) -> PathBuf {
        let source = dir.join("source.sqlite");
        {
            let conn = Connection::open(&source).unwrap();
            conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
            handler::initialize_schema(&conn).unwrap();
            conn.pragma_update(None, "application_id", PMAPP_APPLICATION_ID).unwrap();
            conn.pragma_update(None, "user_version", CURRENT_SCHEMA_VERSION).unwrap();
            conn.execute("INSERT INTO projects(id, name, revision) VALUES('0198d000-0000-7000-8000-000000000001', 'Command', 1)", [])
                .unwrap();
        }
        let package = dir.join("command.pmapp");
        backup::package_pmapp(&source, &package, "0198d000-0000-7000-8000-000000000001", CURRENT_SCHEMA_VERSION).unwrap();
        package
    }

    /// The restore command requires an explicit, well-formed confirmation
    /// digest. `expectedConfirmationDigest` is a non-optional argument, so an
    /// omitted field fails IPC deserialization; this test pins the digest
    /// contract the deserializer hands to the command.
    #[test]
    fn restore_command_requires_a_well_formed_confirmation_digest() {
        let dir = temp_dir("restore-contract");
        let package = valid_package(&dir);
        let path = package.to_str().unwrap();

        for digest in ["", " ", "not-a-digest", &"A".repeat(64), &"g".repeat(64), &"a".repeat(63), &"a".repeat(65)] {
            assert_eq!(
                restore_package_request(path, digest).unwrap_err(),
                RepositoryError::InvalidRequest,
                "digest {digest:?} must be refused before the runtime is touched"
            );
        }

        // A genuine approval passes request validation and names the archive.
        let inspection = inspect_pmapp_request(path).unwrap();
        assert!(inspection.integrity_verified);
        assert_eq!(
            restore_package_request(path, &inspection.confirmation_digest).unwrap(),
            package
        );

        // A malformed archive path is still refused after digest validation.
        let garbage = dir.join("garbage.pmapp");
        std::fs::write(&garbage, b"not a zip").unwrap();
        assert_eq!(
            inspect_pmapp_request(garbage.to_str().unwrap()).unwrap_err(),
            RepositoryError::InvalidRequest
        );
        assert_eq!(inspect_pmapp_request("").unwrap_err(), RepositoryError::InvalidRequest);
        assert_eq!(
            restore_package_request("", &inspection.confirmation_digest).unwrap_err(),
            RepositoryError::InvalidRequest
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The desktop pre-flight must not run on the UI thread, and the command
    /// must hand back a fully verified inspection for a genuine archive.
    #[tokio::test]
    async fn inspect_pmapp_command_returns_verified_inspection_and_offloads_via_spawn_blocking() {
        // Tokio's default test runtime is single-threaded, so any other thread
        // id proves the work left the caller (UI) thread.
        let caller_thread = std::thread::current().id();
        let worker_thread = run_blocking_inspect(|| Ok(std::thread::current().id())).await.unwrap();
        assert_ne!(worker_thread, caller_thread, "inspection work must not run on the caller thread");

        let dir = temp_dir("inspect-command");
        let package = valid_package(&dir);
        let inspection = inspect_pmapp(package.to_str().unwrap().to_string()).await.unwrap();
        assert!(inspection.integrity_verified);
        assert_eq!(inspection.project_count, 1);
        assert_eq!(inspection.schema_version, CURRENT_SCHEMA_VERSION);
        assert_eq!(inspection.current_schema_version, CURRENT_SCHEMA_VERSION);
        assert_eq!(inspection.project_id, "0198d000-0000-7000-8000-000000000001");

        assert_eq!(inspect_pmapp(String::new()).await.unwrap_err(), RepositoryError::InvalidRequest);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
