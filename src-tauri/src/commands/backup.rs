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
    export_package_inner(state.inner().clone(), project_id, dest_path, || db_path(&app)).await
}

/// Pauses repository intake for the lifetime of the guard and restores it on
/// every exit path — success, `?` early return, or panic (E9-FR8).
///
/// `Drop` is synchronous while `RepositoryRuntime::resume_intake` is async, so
/// the guard enqueues `ResumeIntake` synchronously via
/// `RepositoryRuntime::try_resume_intake`. That keeps the resume strictly
/// ahead of any command submitted after the guard drops; only when the actor
/// queue is momentarily full does it fall back to spawning the async await.
struct IntakePauseGuard {
    runtime: Option<RepositoryRuntime>,
}

impl IntakePauseGuard {
    /// Pauses intake. The guard is inert when the pause itself fails, so a
    /// caller that never paused cannot resume something else.
    async fn pause(runtime: RepositoryRuntime) -> Self {
        if runtime.pause_intake().await.is_ok() {
            Self {
                runtime: Some(runtime),
            }
        } else {
            Self { runtime: None }
        }
    }

    /// Restores intake and awaits completion, disarming `Drop` only after
    /// `resume_intake()` returns so cancelling mid-await still falls back to
    /// `Drop`.
    async fn resume(mut self) {
        if let Some(runtime) = self.runtime.as_ref() {
            let _ = runtime.resume_intake().await;
        }
        self.runtime = None;
    }
}

impl Drop for IntakePauseGuard {
    fn drop(&mut self) {
        if let Some(runtime) = self.runtime.take() {
            if !runtime.try_resume_intake() {
                if let Ok(handle) = tokio::runtime::Handle::try_current() {
                    handle.spawn(async move {
                        let _ = runtime.resume_intake().await;
                    });
                }
            }
        }
    }
}

/// Synchronous export work: snapshot the live database to a temp sibling of
/// the destination and package it as a `.pmapp` file.
///
/// Kept free of `await` so `export_package_inner` can await
/// `guard.resume().await` on the `Ok` **and** the `Err` path instead of relying
/// on the guard's synchronous `Drop` fallback.
fn run_export_work<F>(
    project_id: &str,
    dest_path: &str,
    resolve_db: F,
) -> Result<serde_json::Value, RepositoryError>
where
    F: FnOnce() -> Result<PathBuf, RepositoryError>,
{
    let dest = PathBuf::from(dest_path);
    let db = resolve_db()?;

    // Snapshot to a temp sibling of the destination, then package it.
    let tmp_snapshot = dest.with_extension("sqlite.tmp");
    backup::snapshot_to(&db, &tmp_snapshot)?;
    let packaged = backup::package_pmapp(
        &tmp_snapshot,
        &dest,
        project_id,
        crate::db::schema::CURRENT_SCHEMA_VERSION,
    );
    // Best effort: drop the temp snapshot on the packaging error path too, but
    // never let a failed unlink mask the primary packaging error.
    let _ = std::fs::remove_file(&tmp_snapshot);
    packaged?;

    Ok(serde_json::json!({
        "projectId": project_id,
        "destPath": dest_path,
        "exportedAt": chrono::Utc::now().to_rfc3339(),
        "verified": true,
    }))
}

/// Export body with the database path resolved lazily, so the failure branches
/// (`db_path`, `snapshot_to`, `package_pmapp`) are reachable from tests.
async fn export_package_inner<F>(
    runtime: RepositoryRuntime,
    project_id: String,
    dest_path: String,
    resolve_db: F,
) -> Result<serde_json::Value, RepositoryError>
where
    F: FnOnce() -> Result<PathBuf, RepositoryError>,
{
    // Quiesce briefly for a consistent snapshot. `run_export_work` is fully
    // synchronous, so both the `Ok` and the `Err` path reach the awaited
    // `guard.resume().await` below before returning and callers always observe
    // intake already restored. `IntakePauseGuard::drop` stays armed as the
    // best-effort safety net for panics and cancellation once the guard has
    // been acquired.
    let guard = IntakePauseGuard::pause(runtime).await;
    let result = run_export_work(&project_id, &dest_path, resolve_db);
    guard.resume().await;
    result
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
    use crate::protocol::commands::{CreateProjectCommand, ProductCommand, ProductCommandResult, PROTOCOL_VERSION};
    use crate::protocol::RepositoryError;
    use std::path::Path;

    const PROJECT_ID: &str = "018f3a80-0000-7000-8000-0000000000b1";

    use crate::db::handler;
    use crate::db::schema::{CURRENT_SCHEMA_VERSION, PMAPP_APPLICATION_ID};
    use rusqlite::Connection;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pmapp-backup-command-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Opens the real actor runtime on a temp database so the export path
    /// exercises the same `snapshot_to` / `package_pmapp` code as production.
    async fn open_runtime(dir: &Path) -> (RepositoryRuntime, PathBuf) {
        let db = dir.join("pmapp.sqlite");
        let runtime = RepositoryRuntime::new(db.clone());
        runtime.open().await.unwrap();
        (runtime, db)
    }

    fn create_project_cmd(command_id: &str) -> ProductCommand {
        ProductCommand::CreateProject(CreateProjectCommand {
            type_name: String::new(),
            protocol_version: PROTOCOL_VERSION.to_string(),
            command_id: command_id.to_string(),
            project_id: PROJECT_ID.to_string(),
            base_revision: 0,
            expected_revision: 1,
            actor_id: None,
            name: "After Export".to_string(),
        })
    }

    /// The regression: after any export exit path the actor must accept the
    /// very next command instead of answering `ShuttingDown` forever.
    async fn assert_intake_resumed(runtime: &RepositoryRuntime, command_id: &str) {
        let result = runtime.apply(create_project_cmd(command_id)).await;
        assert!(
            matches!(result, Ok(ProductCommandResult::ProductCommandApplied(_))),
            "intake must be resumed after export, got {result:?}"
        );
        assert!(!runtime.is_intake_paused(), "intake_paused must be cleared after export");
    }

    #[tokio::test]
    async fn export_resumes_intake_when_db_path_fails() {
        let dir = temp_dir("db-path-fails");
        let (runtime, _db) = open_runtime(&dir).await;
        let paused = runtime.clone();
        let check = runtime.clone();
        let dest = dir.join("never.pmapp");

        let result = export_package_inner(
            runtime,
            PROJECT_ID.to_string(),
            dest.to_string_lossy().to_string(),
            move || {
                assert!(paused.is_intake_paused(), "export must pause intake before resolving the db path");
                Err(RepositoryError::Internal)
            },
        )
        .await;

        assert_eq!(result.unwrap_err(), RepositoryError::Internal);
        assert!(
            !check.is_intake_paused(),
            "the db-path error return must await the resume before returning"
        );
        assert_intake_resumed(&check, "018f3a80-0000-7000-8000-0000000000c1").await;
    }

    #[tokio::test]
    async fn export_resumes_intake_when_snapshot_to_fails() {
        let dir = temp_dir("snapshot-fails");
        let (runtime, _db) = open_runtime(&dir).await;
        let paused = runtime.clone();
        let check = runtime.clone();
        let dest = dir.join("never.pmapp");
        let missing = dir.join("missing.sqlite");

        let result = export_package_inner(
            runtime,
            PROJECT_ID.to_string(),
            dest.to_string_lossy().to_string(),
            move || {
                assert!(paused.is_intake_paused(), "export must pause intake before the snapshot");
                Ok(missing)
            },
        )
        .await;

        assert_eq!(result.unwrap_err(), RepositoryError::Internal);
        assert!(
            !check.is_intake_paused(),
            "the snapshot error return must await the resume before returning"
        );
        assert_intake_resumed(&check, "018f3a80-0000-7000-8000-0000000000c2").await;
    }

    #[tokio::test]
    async fn export_resumes_intake_when_package_pmapp_fails() {
        let dir = temp_dir("package-fails");
        let (runtime, db) = open_runtime(&dir).await;
        let paused = runtime.clone();
        let check = runtime.clone();
        // A directory where the package file must be written: `snapshot_to`
        // still succeeds on the sibling `.sqlite.tmp` path while
        // `fs::File::create` fails, portably and without permission tricks.
        let dest = dir.join("export.pmapp");
        std::fs::create_dir_all(&dest).unwrap();

        let result = export_package_inner(
            runtime,
            PROJECT_ID.to_string(),
            dest.to_string_lossy().to_string(),
            move || {
                assert!(paused.is_intake_paused(), "export must pause intake before packaging");
                Ok(db)
            },
        )
        .await;

        assert_eq!(result.unwrap_err(), RepositoryError::StorageFull);
        assert!(
            !check.is_intake_paused(),
            "the packaging error return must await the resume before returning"
        );
        assert!(
            !dest.with_extension("sqlite.tmp").exists(),
            "the temp snapshot must be removed when packaging fails"
        );
        assert_intake_resumed(&check, "018f3a80-0000-7000-8000-0000000000c3").await;
    }

    #[tokio::test]
    async fn export_resumes_intake_on_panic() {
        let dir = temp_dir("panics");
        let (runtime, _db) = open_runtime(&dir).await;
        let paused = runtime.clone();
        let check = runtime.clone();
        let dest = dir.join("never.pmapp");

        let join = tokio::spawn(export_package_inner(
            runtime,
            PROJECT_ID.to_string(),
            dest.to_string_lossy().to_string(),
            move || -> Result<PathBuf, RepositoryError> {
                assert!(paused.is_intake_paused(), "export must pause intake before the panic");
                panic!("simulated failure while intake is paused");
            },
        ));

        let err = join.await.expect_err("the export task must unwind");
        assert!(err.is_panic(), "expected a panic, got {err:?}");
        assert_intake_resumed(&check, "018f3a80-0000-7000-8000-0000000000c4").await;
    }

    #[tokio::test]
    async fn export_resumes_intake_on_success() {
        let dir = temp_dir("success");
        let (runtime, db) = open_runtime(&dir).await;
        let paused = runtime.clone();
        let check = runtime.clone();
        let dest = dir.join("valid.pmapp");

        let result = export_package_inner(
            runtime,
            PROJECT_ID.to_string(),
            dest.to_string_lossy().to_string(),
            move || {
                assert!(paused.is_intake_paused(), "export must pause intake before the snapshot");
                Ok(db)
            },
        )
        .await;

        let json = result.expect("a healthy export must succeed");
        assert_eq!(json["verified"], true);
        assert!(dest.exists(), "the package must be written");
        assert!(!check.is_intake_paused(), "the success path must resume intake before returning");
        assert_intake_resumed(&check, "018f3a80-0000-7000-8000-0000000000c5").await;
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
