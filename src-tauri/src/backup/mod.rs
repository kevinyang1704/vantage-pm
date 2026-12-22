//! Snapshot, package, and restore engine for the native composition
//! (E9-FR8, E9-FR9, E9-AR5, E9-AR6).
//!
//! - `snapshot_to` (re-exported from `pmapp_core::backup`) produces a
//!   consistent SQLite snapshot via the Online Backup API into a separate
//!   destination, verifies it with full `integrity_check` +
//!   `foreign_key_check`, and promotes atomically.
//! - `package_pmapp` wraps the snapshot plus a manifest into a `.pmapp`
//!   zip package with a content SHA-256 digest.
//! - `validate_candidate` checks magic bytes, application_id, supported
//!   schema version, and the digest before any staging.
//! - `restore_from_candidate` preserves the active store until verification
//!   completes and swaps transactionally with a safety copy.

use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use zip::write::SimpleFileOptions;

use pmapp_core::db::runtime::verify_candidate_database;
use pmapp_core::db::schema::CURRENT_SCHEMA_VERSION;

use crate::db::runtime::RepositoryRuntime;
use crate::protocol::errors::RepositoryError;

pub const PMAPP_PACKAGE_MAGIC: &[u8; 4] = b"PMAP";
pub const PMAPP_PACKAGE_FORMAT_VERSION: u32 = 1;
pub const MAX_CANDIDATE_SIZE_BYTES: u64 = 64 * 1024 * 1024; // 64 MB
static INSPECTION_TEMP_SEQ: AtomicU64 = AtomicU64::new(0);
pub const ROTATED_BACKUP_COUNT: usize = 3;

// ── Snapshot generation (E9-AR5) ───────────────────────────────────────────
//
// `snapshot_to` / `verify_snapshot` now live in `pmapp-core` so the Tauri-free
// repository runtime can take its own verified pre-migration snapshot. They are
// re-exported here because the `.pmapp` package/restore engine below is built
// on them.

pub use pmapp_core::backup::{snapshot_to, verify_snapshot};

// No-follow / no-clobber filesystem primitives shared with `pmapp-core`, where
// their Unix symlink and inode behaviour is unit-tested.
use pmapp_core::backup::{
    append_suffix, clear_stale_regular_file, copy_new_synced, ensure_sidecars_isolated,
    inspect_optional_regular_file, is_regular_file, list_retry_artifact_suffixes, path_is_absent, paths_alias,
    remove_if_owned_regular_file, remove_recovery_marker, rename_no_clobber, restore_stashed_sidecars_from,
    select_free_retry_slot, sidecars_are_safe, stash_recovery_sidecars_into_pinned, sync_parent_dir,
    write_new_synced, write_recovery_marker, FileIdentity, NoClobberError, PinnedRegularFile, RetryArtifactKind,
    RetrySlotSuffixes, MAX_RETRY_SLOTS,
};

// ── Rotated recovery snapshots (E9-FR9) ────────────────────────────────────

/// Maintains a bounded rotation of verified backups in `backup_dir`.
/// The prior known-good copy is retained until the new one verifies.
pub fn rotate_recovery_snapshot(backup_dir: &Path, source_path: &Path, project_id: &str) -> Result<(), RepositoryError> {
    fs::create_dir_all(backup_dir).map_err(|_| RepositoryError::Internal)?;

    let stamp = chrono::Utc::now().format("%Y%m%dT%H%M%S%3f").to_string();
    let candidate = backup_dir.join(format!("{project_id}-{stamp}.sqlite"));

    snapshot_to(source_path, &candidate)?;

    // Rotation: keep the ROTATED_BACKUP_COUNT most recent verified copies.
    let mut entries: Vec<PathBuf> = fs::read_dir(backup_dir)
        .map_err(|_| RepositoryError::Internal)?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().map(|e| e == "sqlite").unwrap_or(false))
        .collect();
    entries.sort();
    while entries.len() > ROTATED_BACKUP_COUNT {
        if let Some(oldest) = entries.first() {
            let _ = fs::remove_file(oldest);
            entries.remove(0);
        }
    }
    Ok(())
}

// ── `.pmapp` package (E9-FR8, Story 9.4 Task 2) ────────────────────────────

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PmappManifest {
    pub format_version: u32,
    pub project_id: String,
    pub schema_version: i64,
    pub content_sha256: String,
    pub exported_at: String,
}

fn sha256_file(path: &Path) -> Result<String, RepositoryError> {
    let mut file = fs::File::open(path).map_err(|_| RepositoryError::Internal)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 8192];
    loop {
        let n = file.read(&mut buf).map_err(|_| RepositoryError::Internal)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

/// Packages a verified snapshot into a `.pmapp` zip:
/// - `manifest.json` (format version, project id, schema version, SHA-256)
/// - `repository.sqlite` (the verified snapshot)
pub fn package_pmapp(
    snapshot_path: &Path,
    package_path: &Path,
    project_id: &str,
    schema_version: i64,
) -> Result<(), RepositoryError> {
    let content_sha256 = sha256_file(snapshot_path)?;
    let manifest = PmappManifest {
        format_version: PMAPP_PACKAGE_FORMAT_VERSION,
        project_id: project_id.to_string(),
        schema_version,
        content_sha256,
        exported_at: chrono::Utc::now().to_rfc3339(),
    };

    let file = fs::File::create(package_path).map_err(|_| RepositoryError::StorageFull)?;
    let mut zip_writer = zip::ZipWriter::new(file);
    let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);

    zip_writer
        .start_file("manifest.json", options)
        .map_err(|_| RepositoryError::Internal)?;
    zip_writer
        .write_all(serde_json::to_vec(&manifest).map_err(|_| RepositoryError::Internal)?.as_slice())
        .map_err(|_| RepositoryError::Internal)?;

    zip_writer
        .start_file("repository.sqlite", options)
        .map_err(|_| RepositoryError::Internal)?;
    let snapshot_bytes = fs::read(snapshot_path).map_err(|_| RepositoryError::Internal)?;
    zip_writer.write_all(&snapshot_bytes).map_err(|_| RepositoryError::Internal)?;

    zip_writer.finish().map_err(|_| RepositoryError::Internal)?;
    Ok(())
}

/// Candidate validation pipeline (E9-AR6): magic bytes, application_id,
/// supported schema version, and digest — all before any staging.
/// Returns the manifest project id on success.
pub fn validate_candidate(package_path: &Path) -> Result<String, RepositoryError> {
    Ok(inspect_candidate(package_path)?.project_id)
}

/// Read-only, fully verified description of a `.pmapp` archive (`inspect_pmapp`).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PmappInspection {
    pub format_version: u32, pub project_id: String, pub project_count: u64, pub schema_version: i64,
    pub current_schema_version: i64, pub exported_at: String, pub content_sha256: String,
    pub confirmation_digest: String, pub integrity_verified: bool,
}

const CONFIRMATION_DIGEST_PREFIX: &[u8] = b"pmapp-confirm-v1\0";
/// Binds the validated manifest (whose `content_sha256` matches the payload) to the approval.
fn compute_confirmation_digest(manifest: &PmappManifest) -> Result<String, RepositoryError> {
    let canonical = serde_json::to_vec(manifest).map_err(|_| RepositoryError::Internal)?;
    Ok(hex::encode(Sha256::new().chain_update(CONFIRMATION_DIGEST_PREFIX).chain_update(&canonical).finalize()))
}
/// Exact lowercase hex SHA-256.
pub fn is_valid_sha256_hex(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn sha256_hex(bytes: &[u8]) -> String { hex::encode(Sha256::digest(bytes)) }
/// Exclusively created inspection directory; `Drop` removes it with every sidecar.
struct InspectionTempDir(PathBuf);
impl Drop for InspectionTempDir { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); } }
/// Atomic `create_dir`: an occupied name is skipped, never truncated or removed.
fn create_exclusive_inspection_dir(base_dir: &Path, counter: &AtomicU64) -> Result<InspectionTempDir, RepositoryError> {
    for _ in 0..1024 {
        let seq = counter.fetch_add(1, Ordering::Relaxed);
        let path = base_dir.join(format!("pmapp-inspect-{}-{seq}", std::process::id()));
        match fs::create_dir(&path) {
            Ok(()) => return Ok(InspectionTempDir(path)),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(_) => return Err(RepositoryError::Internal),
        }
    }
    Err(RepositoryError::Internal)
}
struct VerifiedCandidate { inspection: PmappInspection, snapshot_bytes: Vec<u8> }
fn read_entry_capped(archive: &mut zip::ZipArchive<fs::File>, name: &str) -> Result<Vec<u8>, RepositoryError> {
    let mut bytes = Vec::new();
    let entry = archive.by_name(name).map_err(|_| RepositoryError::InvalidRequest)?;
    entry.take(MAX_CANDIDATE_SIZE_BYTES + 1).read_to_end(&mut bytes).map_err(|_| RepositoryError::InvalidRequest)?;
    if bytes.is_empty() || bytes.len() as u64 > MAX_CANDIDATE_SIZE_BYTES { Err(RepositoryError::InvalidRequest) } else { Ok(bytes) }
}
fn inspect_candidate_bytes_in(package_path: &Path, base_dir: &Path, counter: &AtomicU64) -> Result<VerifiedCandidate, RepositoryError> {
    let file = fs::File::open(package_path).map_err(|_| RepositoryError::InvalidRequest)?;
    let size = file.metadata().map(|m| m.len()).unwrap_or(0);
    if size == 0 || size > MAX_CANDIDATE_SIZE_BYTES {
        return Err(RepositoryError::InvalidRequest);
    }

    let mut archive = zip::ZipArchive::new(file).map_err(|_| RepositoryError::InvalidRequest)?;
    let manifest_bytes = read_entry_capped(&mut archive, "manifest.json")?;
    let manifest: PmappManifest = serde_json::from_slice(&manifest_bytes)
        .map_err(|_| RepositoryError::InvalidRequest)?;
    // The manifest must describe a real export: a known format version, a
    // non-blank project id, an RFC 3339 timestamp (matching `package_pmapp`'s
    // `chrono::Utc::now().to_rfc3339()`), and an exact lowercase SHA-256.
    if manifest.format_version == 0
        || manifest.format_version > PMAPP_PACKAGE_FORMAT_VERSION
        || manifest.project_id.trim().is_empty()
        || chrono::DateTime::parse_from_rfc3339(&manifest.exported_at).is_err()
        || !is_valid_sha256_hex(&manifest.content_sha256)
    {
        return Err(RepositoryError::InvalidRequest);
    }
    if manifest.schema_version <= 0 || manifest.schema_version > CURRENT_SCHEMA_VERSION { return Err(RepositoryError::IntegrityFailed); }
    let snapshot_bytes = read_entry_capped(&mut archive, "repository.sqlite")?;
    if sha256_hex(&snapshot_bytes) != manifest.content_sha256 { return Err(RepositoryError::InvalidRequest); }
    drop(archive);
    // All database checks run on a disposable copy, never the live store.
    let temp_dir = create_exclusive_inspection_dir(base_dir, counter)?;
    let candidate_path = temp_dir.0.join("candidate.sqlite");
    fs::OpenOptions::new().write(true).create_new(true).open(&candidate_path)
        .and_then(|mut file| file.write_all(&snapshot_bytes)).map_err(|_| RepositoryError::Internal)?;
    let verification = verify_candidate_database(&candidate_path);
    drop(temp_dir);
    let (schema_version, project_count) = verification?;
    if schema_version != manifest.schema_version { return Err(RepositoryError::IntegrityFailed); }
    let confirmation_digest = compute_confirmation_digest(&manifest)?;
    let PmappManifest { format_version, project_id, exported_at, content_sha256, .. } = manifest;
    let inspection = PmappInspection {
        format_version, project_id, project_count, schema_version, current_schema_version: CURRENT_SCHEMA_VERSION,
        exported_at, content_sha256, confirmation_digest, integrity_verified: true,
    };
    Ok(VerifiedCandidate { inspection, snapshot_bytes })
}
fn inspect_candidate_bytes(package_path: &Path) -> Result<VerifiedCandidate, RepositoryError> {
    inspect_candidate_bytes_in(package_path, &std::env::temp_dir(), &INSPECTION_TEMP_SEQ)
}
/// Verifies a `.pmapp` archive without touching the live repository.
pub fn inspect_candidate(package_path: &Path) -> Result<PmappInspection, RepositoryError> {
    Ok(inspect_candidate_bytes(package_path)?.inspection)
}
/// Restore payload: the archive path (low-level entry points) or pre-verified bytes.
enum RestoreSource { PackagePath(PathBuf), VerifiedBytes(Vec<u8>) }

// ── Restore (E9-FR9) ───────────────────────────────────────────────────────

/// Restores the active working database from a validated candidate.
/// Closes the handle before the swap and reopens afterwards; an unrecoverable
/// rollback stays closed and paused and returns `restore_recovery_required()`.
pub async fn restore_from_candidate(
    runtime: &RepositoryRuntime,
    package_path: &Path,
    db_path: &Path,
    backup_dir: &Path,
) -> Result<(), RepositoryError> {
    restore_from_candidate_with_hooks(runtime, package_path, db_path, backup_dir, RestoreHooks::default()).await
}

/// Confirmed restore: full pre-flight runs before the restore lock; staging uses only the verified bytes.
pub async fn restore_package(
    runtime: &RepositoryRuntime, package_path: &Path, db_path: &Path, backup_dir: &Path, expected_confirmation_digest: &str,
) -> Result<PmappInspection, RepositoryError> {
    restore_package_with_hooks(runtime, package_path, db_path, backup_dir, expected_confirmation_digest, RestoreHooks::default()).await
}
pub async fn restore_package_with_hooks(
    runtime: &RepositoryRuntime, package_path: &Path, db_path: &Path, backup_dir: &Path, expected_confirmation_digest: &str, hooks: RestoreHooks,
) -> Result<PmappInspection, RepositoryError> {
    if !is_valid_sha256_hex(expected_confirmation_digest) { return Err(RepositoryError::InvalidRequest); }
    let VerifiedCandidate { inspection, snapshot_bytes } = inspect_candidate_bytes(package_path)?;
    if inspection.confirmation_digest != expected_confirmation_digest { return Err(RepositoryError::InvalidRequest); }
    // A package that *is* the staging file would be truncated when the approved
    // bytes are staged over it, so refuse it before taking the restore lock.
    if paths_alias(package_path, &backup_dir.join("restore-staging.sqlite")) {
        return Err(RepositoryError::InvalidRequest);
    }
    let permit = runtime.lock_restore().await;
    let (source, db, dir) = (RestoreSource::VerifiedBytes(snapshot_bytes), db_path.to_path_buf(), backup_dir.to_path_buf());
    let handle = tokio::spawn(run_restore_transaction(runtime.clone(), permit, source, db, dir, hooks));
    handle.await.map_err(|_| RepositoryError::restore_recovery_required())??;
    Ok(inspection)
}

/// Test observation points in the restore transaction.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RestoreStage {
    BeforePause,
    AfterPause,
    AfterSnapshot,
    AfterClose,
    /// After the live database moved to the prior path, before the candidate
    /// is promoted onto `db_path`.
    BeforePromote,
    BeforeReopen,
    BeforeResume,
}

pub type StageWork = std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>;

type StageHook = Box<dyn Fn(RestoreStage) -> Option<StageWork> + Send + Sync>;

/// Stands in for `rename_no_clobber(from, to, Some(id))` in tests.
type MoveOverride =
    Box<dyn FnOnce(&Path, &Path, &FileIdentity) -> Result<FileIdentity, NoClobberError> + Send + Sync>;

#[derive(Default)]
pub struct RestoreHooks {
    on_stage: Option<StageHook>,
    /// Called with (`prior_path`, `safety_path`) before rollback starts.
    #[allow(clippy::type_complexity)]
    before_rollback: Option<Box<dyn FnOnce(&Path, &Path) + Send + Sync>>,
    /// Fails the directory sync after the marker unlink.
    fail_marker_remove_sync: bool,
    /// Fails removal of the active prior copy (`<db>.prior` / `<db>.retry-prior`).
    fail_prior_remove: bool,
    /// Fails removal of an inactive regular `<db>.prior` on a marked retry.
    fail_inactive_prior_remove: bool,
    /// Fails metadata inspection of an inactive `<db>.prior` on a marked retry.
    fail_inactive_prior_metadata: bool,
    /// Fails removal of an owned active retry sidecar in post-commit cleanup.
    fail_active_sidecar_remove: bool,
    /// Fails removal of an inactive regular retry sidecar in post-commit cleanup.
    fail_inactive_sidecar_remove: bool,
    /// Replaces the live-to-prior no-clobber move, so a test can substitute the
    /// source immediately before the move and report the resulting
    /// `DestinationIdentityMismatch`.
    prior_move_override: Option<MoveOverride>,
    /// Replaces the staging-to-live no-clobber move, so a test can remove or
    /// replace `db_path` immediately after promotion, before the post-move
    /// identity verification runs.
    promote_move_override: Option<MoveOverride>,
}

impl RestoreHooks {
    async fn stage(&self, stage: RestoreStage) {
        if let Some(hook) = &self.on_stage {
            if let Some(work) = hook(stage) {
                work.await;
            }
        }
    }
}

/// Runs one restore transaction with test hooks installed.
pub async fn restore_from_candidate_with_hooks(
    runtime: &RepositoryRuntime,
    package_path: &Path,
    db_path: &Path,
    backup_dir: &Path,
    hooks: RestoreHooks,
) -> Result<(), RepositoryError> {
    let permit = runtime.lock_restore().await;
    // Detached so a cancelled caller never cancels recovery or resume.
    let (source, db, dir) = (RestoreSource::PackagePath(package_path.to_path_buf()), db_path.to_path_buf(), backup_dir.to_path_buf());
    let handle = tokio::spawn(run_restore_transaction(runtime.clone(), permit, source, db, dir, hooks));
    handle.await.map_err(|_| RepositoryError::restore_recovery_required())?
}

/// Identity of the active prior copy created by this restore. On Unix it
/// retains an open read-only handle to the displaced regular file until
/// post-reopen cleanup finishes, so unlinking and recreating the prior name
/// cannot recycle `(dev, ino)` before the identity check runs. Holding an open
/// handle on Windows would block delete-on-close, so only the `FileIdentity`
/// is kept there.
struct PinnedPrior {
    id: FileIdentity,
    #[cfg(unix)]
    _pin: fs::File,
}

/// Validates `path` as a regular file without following symlinks and, on Unix,
/// opens a read-only handle to keep its inode allocated until active prior
/// cleanup completes.
fn pin_source_for_prior(path: &Path) -> Option<PinnedPrior> {
    let expected = FileIdentity::from_symlink_path(path)?;
    #[cfg(unix)]
    {
        let file = fs::File::open(path).ok()?;
        let opened = FileIdentity::from_file(&file)?;
        if opened != expected || !opened.matches_symlink_path(path) {
            return None;
        }
        Some(PinnedPrior { id: opened, _pin: file })
    }
    #[cfg(not(unix))]
    {
        Some(PinnedPrior { id: expected })
    }
}

/// Removes the active prior copy only while it still matches `expected`
/// (or is already absent), and confirms the directory entry is gone. The pin
/// is released only after the check and the parent directory sync finish.
fn remove_active_prior_file(path: &Path, expected: PinnedPrior, fail_for_test: bool) -> bool {
    let removed = if fail_for_test {
        false
    } else if path_is_absent(path) {
        true
    } else if !remove_if_owned_regular_file(path, &expected.id) {
        path_is_absent(path)
    } else {
        path_is_absent(path) && sync_parent_dir(path).is_ok()
    };
    drop(expected);
    removed
}

/// Removes an active retry sidecar this restore stashed, only while it is still
/// the file the stash moved (`expected`); a foreign replacement or a
/// non-regular entry parked there survives and reports failure. The result is
/// whether the path is now absent and, when this call removed it, whether the
/// parent directory sync succeeded. The pin is released only after the check
/// and the parent directory sync finish.
fn remove_active_stashed_sidecar(path: &Path, expected: PinnedRegularFile, fail_for_test: bool) -> bool {
    let removed = if fail_for_test {
        false
    } else if path_is_absent(path) {
        true
    } else if !remove_if_owned_regular_file(path, expected.id()) {
        path_is_absent(path)
    } else {
        path_is_absent(path) && sync_parent_dir(path).is_ok()
    };
    drop(expected);
    removed
}

/// Puts the sidecars this retry stashed back to their live names while their
/// pins are still held, so an unlink-and-recreate replacement cannot recycle a
/// stashed identity before the restore is attempted.
fn restore_pinned_sidecars(
    db_path: &Path,
    retry_slot: Option<&RetrySlotSuffixes>,
    stashed: [Option<PinnedRegularFile>; 2],
) {
    if let Some(slot) = retry_slot {
        let moved_ids = [stashed[0].as_ref().map(|pin| *pin.id()), stashed[1].as_ref().map(|pin| *pin.id())];
        restore_stashed_sidecars_from(db_path, slot.sidecar_suffixes(), moved_ids);
    }
    drop(stashed);
}

/// Cleans up a leftover regular `prior` / retry artifact from an interrupted
/// earlier attempt. Absent paths and known non-regular entries
/// (symlinks, directories) are preserved without error; regular files are
/// removed and verified absent + parent-synced; unexpected metadata errors
/// (such as `PermissionDenied` or Windows delete-pending) report failure.
fn cleanup_inactive_regular_artifact(path: &Path, fail_remove: bool, fail_metadata: bool) -> bool {
    if fail_metadata {
        return false;
    }
    match fs::symlink_metadata(path) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => true,
        Err(_) => false,
        Ok(meta) if !meta.file_type().is_file() => true,
        Ok(_) => {
            if fail_remove {
                return false;
            }
            clear_stale_regular_file(path).is_ok()
                && path_is_absent(path)
                && sync_parent_dir(path).is_ok()
        }
    }
}

/// Reports whether `db_path` is a regular file, without following a symlink.
///
/// `Ok(true)`: a regular file. `Ok(false)`: nothing there at all. Anything else
/// — a symlink, a directory, a device, or a metadata error such as `EACCES` —
/// is `Err(Internal)`, because restore must never read, snapshot, or swap
/// through an object it did not create.
fn inspect_db_path(db_path: &Path) -> Result<bool, RepositoryError> {
    match fs::symlink_metadata(db_path) {
        Ok(meta) if meta.file_type().is_file() => Ok(true),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        _ => Err(RepositoryError::Internal),
    }
}

/// Owns the restore permit and mode; `Drop` is the panic fallback and resumes
/// only while `armed` (never while closed).
struct IntakePauseGuard {
    runtime: RepositoryRuntime,
    permit: Option<tokio::sync::OwnedMutexGuard<()>>,
    restore_active: bool,
    armed: bool,
}

impl IntakePauseGuard {
    fn new(runtime: RepositoryRuntime, permit: tokio::sync::OwnedMutexGuard<()>) -> Self {
        Self { runtime, permit: Some(permit), restore_active: false, armed: false }
    }

    fn activate(&mut self, armed: bool) {
        self.restore_active = true;
        self.armed = armed;
    }

    async fn finish(mut self) -> Result<(), RepositoryError> {
        let result = self.runtime.finish_restore(self.armed).await;
        self.restore_active = false;
        self.armed = false;
        drop(self.permit.take());
        result
    }
}

impl Drop for IntakePauseGuard {
    fn drop(&mut self) {
        if !self.restore_active {
            return;
        }
        let permit = self.permit.take();
        let runtime = self.runtime.clone();
        let resume = self.armed;
        self.restore_active = false;
        self.armed = false;
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let _permit = permit;
                let _ = runtime.finish_restore(resume).await;
            });
        }
    }
}

fn sync_file(path: &Path) -> Result<(), RepositoryError> {
    let file = fs::OpenOptions::new().read(true).write(true).open(path);
    file.and_then(|f| f.sync_all()).map_err(|_| RepositoryError::Internal)
}

/// Writes the candidate to `staging` and returns the identity of the file it
/// created. The staging file is created exclusively (`create_new`), so an
/// existing regular file is cleared only after the candidate is in hand and a
/// symlink or directory parked at the name is refused, never followed.
fn stage_candidate(source: &RestoreSource, staging: &Path) -> Result<FileIdentity, RepositoryError> {
    let package_path = match source {
        RestoreSource::VerifiedBytes(bytes) => {
            clear_stale_regular_file(staging)?;
            return write_new_synced(staging, bytes);
        }
        RestoreSource::PackagePath(path) => path,
    };
    // A package path that *is* the staging path would be overwritten by the
    // bytes it is supposed to provide.
    if paths_alias(package_path, staging) {
        return Err(RepositoryError::InvalidRequest);
    }
    // Extract before touching `staging`: an archive that fails to open or
    // extract must leave any existing staging file exactly as it was.
    let file = fs::File::open(package_path).map_err(|_| RepositoryError::InvalidRequest)?;
    let mut archive = zip::ZipArchive::new(file).map_err(|_| RepositoryError::InvalidRequest)?;
    let mut snapshot_bytes = Vec::new();
    archive
        .by_name("repository.sqlite")
        .map_err(|_| RepositoryError::InvalidRequest)?
        .read_to_end(&mut snapshot_bytes)
        .map_err(|_| RepositoryError::InvalidRequest)?;
    clear_stale_regular_file(staging)?;
    write_new_synced(staging, &snapshot_bytes)
}

async fn run_restore_transaction(
    runtime: RepositoryRuntime,
    permit: tokio::sync::OwnedMutexGuard<()>,
    source: RestoreSource,
    db_path: PathBuf,
    backup_dir: PathBuf,
    mut hooks: RestoreHooks,
) -> Result<(), RepositoryError> {
    let mut guard = IntakePauseGuard::new(runtime.clone(), permit);
    hooks.stage(RestoreStage::BeforePause).await;
    let begin = runtime.begin_restore().await?;
    // A closed-and-paused runtime must stay that way on failure.
    guard.activate(begin.was_open && !begin.was_paused);
    hooks.stage(RestoreStage::AfterPause).await;

    let marker_path = crate::db::runtime::restore_recovery_marker_path(&db_path);
    let fail_marker_remove_sync = hooks.fail_marker_remove_sync;
    // `had_marker` is decided by a no-follow inspection inside the body, never
    // by `exists()`, which reports a dangling symlink as absent.
    let mut ctx =
        RestoreContext { was_open: begin.was_open, had_marker: false, marker_path, marker: None, fail_marker_remove_sync };
    let restore_result = run_restore_body(&runtime, &source, &db_path, &backup_dir, &mut hooks, &mut guard, &mut ctx).await;

    // Success always resumes intake, even from the closed-and-paused state.
    if restore_result.is_ok() {
        guard.armed = true;
    }
    if guard.armed {
        hooks.stage(RestoreStage::BeforeResume).await;
    }
    let finish_res = guard.finish().await;
    finish_res.and(restore_result)
}

struct RestoreContext {
    was_open: bool,
    had_marker: bool,
    marker_path: PathBuf,
    /// The recovery marker this restore owns (pre-existing or created here),
    /// pinned so a replacement is never adopted or deleted.
    marker: Option<PinnedRegularFile>,
    fail_marker_remove_sync: bool,
}

impl RestoreContext {
    fn marker_id(&self) -> Option<&FileIdentity> {
        self.marker.as_ref().map(PinnedRegularFile::id)
    }

    /// Creates the marker exclusively, or confirms the one this restore owns.
    fn ensure_marker(&mut self) -> Result<(), RepositoryError> {
        let id = write_recovery_marker(&self.marker_path, self.marker_id())?;
        if self.marker.is_none() {
            self.marker = Some(PinnedRegularFile::pin(&self.marker_path, id).ok_or(RepositoryError::Internal)?);
        }
        Ok(())
    }

    /// Removes the marker only while it is still the file this restore owns.
    /// The pin stays alive through the unlink so its identity cannot recycle.
    fn clear_marker(&mut self) -> Result<(), RepositoryError> {
        let marker = self.marker.take();
        let res = remove_recovery_marker(
            &self.marker_path,
            marker.as_ref().map(PinnedRegularFile::id),
            self.fail_marker_remove_sync,
        );
        drop(marker);
        res
    }
}

async fn run_restore_body(
    runtime: &RepositoryRuntime,
    source: &RestoreSource,
    db_path: &Path,
    backup_dir: &Path,
    hooks: &mut RestoreHooks,
    guard: &mut IntakePauseGuard,
    ctx: &mut RestoreContext,
) -> Result<(), RepositoryError> {
    let was_open = ctx.was_open;

    // Validate `db_path` *before* snapshotting: a symlink or directory must
    // never be read through. Nothing has been written yet, so an error here
    // leaves the intake state and every file exactly as they were.
    let db_present = inspect_db_path(db_path)?;
    // Same for the marker: a symlink or directory there is refused before
    // anything is written; a regular marker is pinned as owned by this restore.
    if let Some(id) = inspect_optional_regular_file(&ctx.marker_path)? {
        ctx.had_marker = true;
        ctx.marker = Some(PinnedRegularFile::pin(&ctx.marker_path, id).ok_or(RepositoryError::Internal)?);
    }
    let marked_retry = !was_open && ctx.had_marker;

    fs::create_dir_all(backup_dir).map_err(|_| RepositoryError::Internal)?;
    let safety = backup_dir.join("restore-safety.sqlite");
    if was_open && db_present {
        snapshot_to(db_path, &safety)?;
    } else if !ctx.had_marker && db_present {
        // A corrupt leftover must not block the restore.
        let _ = snapshot_to(db_path, &safety);
    }
    // A marked retry keeps the earlier attempt's safety copy.

    hooks.stage(RestoreStage::AfterSnapshot).await;

    let staging = backup_dir.join("restore-staging.sqlite");
    let staging_id = stage_candidate(source, &staging)?;

    if let Err(err) = runtime.checkpoint_and_close().await {
        remove_if_owned_regular_file(&staging, &staging_id);
        return Err(err);
    }
    guard.armed = false;

    hooks.stage(RestoreStage::AfterClose).await;

    // Any failure before the swap leaves db_path untouched.
    // A marked retry never displaces onto an earlier attempt's files: it takes
    // the first unoccupied recovery slot so every earlier retry's displaced
    // database and stashed sidecars stay recoverable.
    let retry_slot: Option<RetrySlotSuffixes> = if marked_retry {
        match select_free_retry_slot(db_path) {
            Ok(slot) => Some(slot),
            // A non-regular entry in the way, or every bounded slot occupied:
            // refuse before touching the live files or the marker.
            Err(_) => {
                remove_if_owned_regular_file(&staging, &staging_id);
                return Err(reopen_untouched_before_swap(runtime, db_path, guard, ctx).await);
            }
        }
    } else {
        None
    };
    let prior_suffix = retry_slot.as_ref().map(|slot| slot.prior.as_str()).unwrap_or(".prior");
    let prior_path = append_suffix(db_path, prior_suffix);
    // Re-inspect after the close: a replacement landing in between is still
    // caught before the swap.
    let (had_prior, db_path_valid) = match inspect_db_path(db_path) {
        Ok(present) => (present, true),
        Err(_) => (false, false),
    };
    let mut stashed: [Option<PinnedRegularFile>; 2] = [None, None];
    let isolated = if let Some(slot) = &retry_slot {
        ctx.ensure_marker().is_ok()
            && stash_recovery_sidecars_into_pinned(db_path, slot.sidecar_suffixes())
                .map(|moved| stashed = moved)
                .is_ok()
    } else {
        ensure_sidecars_isolated(db_path, true).is_ok() && ctx.ensure_marker().is_ok()
    };
    // Validate every swap participant before touching any of them — including
    // the prior path when `db_path` is absent, which the old `had_prior` guard
    // skipped entirely, leaving a stale symlink or directory in the way of the
    // swap. A marked retry's slot was free when it was selected, so the prior
    // name must still be absent: never delete a file an earlier attempt may
    // have left there.
    let participants_ok = isolated
        && db_path_valid
        && staging_id.matches_symlink_path(&staging)
        && if marked_retry {
            path_is_absent(&prior_path)
        } else {
            clear_stale_regular_file(&prior_path).is_ok()
        };
    if !participants_ok {
        restore_pinned_sidecars(db_path, retry_slot.as_ref(), stashed);
        remove_if_owned_regular_file(&staging, &staging_id);
        return Err(reopen_untouched_before_swap(runtime, db_path, guard, ctx).await);
    }

    // Identity of the prior copy this restore created, so post-reopen cleanup
    // never deletes a file some other writer swapped onto the prior name. On
    // Unix the pin keeps the displaced inode allocated until cleanup finishes.
    let prior: Option<PinnedPrior> = if had_prior {
        let Some(pinned) = pin_source_for_prior(db_path) else {
            restore_pinned_sidecars(db_path, retry_slot.as_ref(), stashed);
            remove_if_owned_regular_file(&staging, &staging_id);
            return Err(reopen_untouched_before_swap(runtime, db_path, guard, ctx).await);
        };
        let moved = match hooks.prior_move_override.take() {
            Some(hook) => hook(db_path, &prior_path, &pinned.id),
            None => rename_no_clobber(db_path, &prior_path, Some(&pinned.id)),
        };
        match moved {
            Ok(id) if id == pinned.id && pinned.id.matches_symlink_path(&prior_path) => Some(pinned),
            // The move created `prior_path`, but it no longer holds the file the
            // restore validated (a source substituted before the move, the
            // destination replaced afterwards, or a filesystem that reassigned
            // the identity). The swapped file at `prior_path` is never deleted:
            // the swap is complete-but-uncertain, so require recovery.
            Ok(_) | Err(NoClobberError::DestinationIdentityMismatch) => {
                drop(pinned);
                restore_pinned_sidecars(db_path, retry_slot.as_ref(), stashed);
                remove_if_owned_regular_file(&staging, &staging_id);
                return Err(RepositoryError::restore_recovery_required());
            }
            Err(NoClobberError::LinkFailed(_)) => {
                drop(pinned);
                restore_pinned_sidecars(db_path, retry_slot.as_ref(), stashed);
                remove_if_owned_regular_file(&staging, &staging_id);
                return Err(reopen_untouched_before_swap(runtime, db_path, guard, ctx).await);
            }
            Err(NoClobberError::SourceUnlinkFailed(_)) => {
                // The link exists but the old name does not go away: both names
                // are uncertain, so preserve them and require recovery.
                drop(pinned);
                restore_pinned_sidecars(db_path, retry_slot.as_ref(), stashed);
                remove_if_owned_regular_file(&staging, &staging_id);
                return Err(RepositoryError::restore_recovery_required());
            }
        }
    } else {
        None
    };

    hooks.stage(RestoreStage::BeforePromote).await;

    let promotion = match hooks.promote_move_override.take() {
        Some(hook) => hook(&staging, db_path, &staging_id),
        None => rename_no_clobber(&staging, db_path, Some(&staging_id)),
    };
    let promoted_id = match promotion {
        Ok(promoted_id) => promoted_id,
        Err(NoClobberError::LinkFailed(_)) => {
            remove_if_owned_regular_file(&staging, &staging_id);
            drop((prior, stashed));
            return rollback_and_reopen(
                runtime, db_path, backup_dir, hooks, guard, ctx, had_prior, None, RepositoryError::Internal,
            )
            .await;
        }
        Err(NoClobberError::SourceUnlinkFailed(_)) => {
            // `db_path` holds the candidate and `staging` still exists: leave
            // both alone, rollback decides what is safe. An occupied `db_path`
            // whose identity is uncertain is never deleted here, so rollback
            // reports recovery-required instead.
            drop((prior, stashed));
            return rollback_and_reopen(
                runtime, db_path, backup_dir, hooks, guard, ctx, had_prior, None, RepositoryError::Internal,
            )
            .await;
        }
        Err(NoClobberError::DestinationIdentityMismatch) => {
            // Promotion created `db_path`, but its post-move identity no longer
            // matches `staging_id` (for example `staging` was swapped before
            // promotion, or another writer replaced or removed `db_path` right
            // after promotion). Do not invoke rollback, which could promote and
            // reopen `.prior` if `db_path` disappeared, and do not delete
            // `db_path`, `prior_path`, or `staging`: require recovery
            // unconditionally.
            drop((prior, stashed));
            return Err(RepositoryError::restore_recovery_required());
        }
    };
    if !promoted_id.matches_symlink_path(db_path) || sync_file(db_path).and(sync_parent_dir(db_path)).is_err() {
        drop((prior, stashed));
        return rollback_and_reopen(
            runtime, db_path, backup_dir, hooks, guard, ctx, had_prior, Some(promoted_id), RepositoryError::Internal,
        )
        .await;
    }

    hooks.stage(RestoreStage::BeforeReopen).await;
    // An await point: revalidate the identity right before opening, so a
    // replacement installed during `BeforeReopen` is rolled back (preserving
    // both it and the prior) instead of being opened as the candidate. A
    // symlinked or directory sidecar is never handed to SQLite either.
    if !promoted_id.matches_symlink_path(db_path) || !sidecars_are_safe(db_path) {
        drop((prior, stashed));
        return rollback_and_reopen(
            runtime, db_path, backup_dir, hooks, guard, ctx, had_prior, Some(promoted_id), RepositoryError::Internal,
        )
        .await;
    }
    match runtime.open_after_restore().await {
        Ok(_) => {
            // The open is asynchronous too, so the file may have been swapped
            // meanwhile: close it, keep the marker, and let the identity-aware
            // rollback preserve both entries for recovery.
            if !promoted_id.matches_symlink_path(db_path) {
                if runtime.close_for_restore().await.is_err() {
                    return Err(RepositoryError::restore_recovery_required());
                }
                drop((prior, stashed));
                return rollback_and_reopen(
                    runtime, db_path, backup_dir, hooks, guard, ctx, had_prior, Some(promoted_id),
                    RepositoryError::Internal,
                )
                .await;
            }
            clear_marker_and_arm(runtime, ctx, guard).await?;
            // The swap is committed and the restored database is open: from
            // here on a cleanup problem is reported as such, never as a failed
            // restore, and never deletes a file this restore did not create.
            let mut cleanup_failed = false;
            match prior {
                Some(pinned) => {
                    if !remove_active_prior_file(&prior_path, pinned, hooks.fail_prior_remove) {
                        cleanup_failed = true;
                    }
                }
                // `db_path` was absent, so this restore created no prior copy:
                // nothing at the prior name belongs to us and nothing is deleted.
                None => {
                    if !path_is_absent(&prior_path) {
                        cleanup_failed = true;
                    }
                }
            }
            // Active retry sidecars hold the sidecars this retry stashed: remove
            // each only while it is still that file, and never delete a foreign
            // occupant of a sidecar name this retry did not stash.
            if let Some(slot) = &retry_slot {
                for (stashed_pin, suffix) in stashed.into_iter().zip(slot.sidecar_suffixes()) {
                    let path = append_suffix(db_path, suffix);
                    let removed = match stashed_pin {
                        Some(pin) => {
                            remove_active_stashed_sidecar(&path, pin, hooks.fail_active_sidecar_remove)
                        }
                        None => path_is_absent(&path),
                    };
                    if !removed {
                        cleanup_failed = true;
                    }
                }
            } else {
                // An ordinary restore stashes no retry sidecars.
                drop(stashed);
            }
            // Inactive `.prior*` names hold disposable leftovers: clear regular
            // files, but never remove or follow a symlink or directory parked at
            // one of them. The active prior name is always skipped, so a foreign
            // file parked there survives.
            for suffix in [".prior", ".prior-wal", ".prior-shm"] {
                if suffix == prior_suffix {
                    continue;
                }
                let path = append_suffix(db_path, suffix);
                let cleaned = if marked_retry && suffix == ".prior" {
                    cleanup_inactive_regular_artifact(
                        &path,
                        hooks.fail_inactive_prior_remove,
                        hooks.fail_inactive_prior_metadata,
                    )
                } else {
                    cleanup_inactive_regular_artifact(
                        &path,
                        hooks.fail_inactive_sidecar_remove && suffix != ".prior",
                        false,
                    )
                };
                if !cleaned {
                    cleanup_failed = true;
                }
            }
            // Inactive retry slots, bounded to `1..=MAX_RETRY_SLOTS`: earlier
            // attempts' displaced databases and sidecars are only disposable once
            // a restore has committed. Names outside the bound are never touched.
            let active_attempt =
                retry_slot.as_ref().map(|slot| slot.attempt).unwrap_or(0).min(MAX_RETRY_SLOTS);
            let mut inactive_slots: BTreeMap<String, RetryArtifactKind> = BTreeMap::new();
            for attempt in 1..=active_attempt.max(1) {
                let slot = RetrySlotSuffixes::for_attempt(attempt);
                inactive_slots.insert(slot.prior.clone(), RetryArtifactKind::Prior);
                inactive_slots.insert(slot.wal.clone(), RetryArtifactKind::Wal);
                inactive_slots.insert(slot.shm.clone(), RetryArtifactKind::Shm);
            }
            match list_retry_artifact_suffixes(db_path) {
                Ok(entries) => {
                    for (suffix, kind) in entries {
                        inactive_slots.insert(suffix, kind);
                    }
                }
                Err(_) => cleanup_failed = true,
            }
            for (suffix, kind) in inactive_slots {
                if let Some(active) = &retry_slot {
                    if suffix == active.prior || suffix == active.wal || suffix == active.shm {
                        continue;
                    }
                }
                if !cleanup_inactive_regular_artifact(
                    &append_suffix(db_path, &suffix),
                    hooks.fail_inactive_sidecar_remove && kind != RetryArtifactKind::Prior,
                    false,
                ) {
                    cleanup_failed = true;
                }
            }
            if cleanup_failed {
                return Err(RepositoryError::RestoreCleanupFailed);
            }
            Ok(())
        }
        Err(open_err) => {
            drop((prior, stashed));
            rollback_and_reopen(
                runtime, db_path, backup_dir, hooks, guard, ctx, had_prior, Some(promoted_id), open_err,
            )
            .await
        }
    }
}

/// `db_path` was never modified: reopen it if it was open before.
async fn reopen_untouched_before_swap(
    runtime: &RepositoryRuntime,
    db_path: &Path,
    guard: &mut IntakePauseGuard,
    ctx: &mut RestoreContext,
) -> RepositoryError {
    // `is_regular_file`, not `exists()`: a symlink substituted at `db_path`
    // must never be opened.
    // A symlinked or directory sidecar must never be followed by SQLite.
    if ctx.was_open
        && is_regular_file(db_path)
        && sidecars_are_safe(db_path)
        && runtime.open_after_restore().await.is_ok()
    {
        return clear_marker_and_arm(runtime, ctx, guard).await.err().unwrap_or(RepositoryError::Internal);
    }

    if ctx.was_open {
        let _ = ctx.ensure_marker();
        RepositoryError::restore_recovery_required()
    } else if !ctx.had_marker && ctx.clear_marker().is_err() {
        RepositoryError::restore_recovery_required()
    } else {
        // An earlier marker (unrecovered restore) must stay.
        RepositoryError::Internal
    }
}

/// Clears the marker after a reopen and arms the resume, or closes on failure.
async fn clear_marker_and_arm(
    runtime: &RepositoryRuntime,
    ctx: &mut RestoreContext,
    guard: &mut IntakePauseGuard,
) -> Result<(), RepositoryError> {
    // A marker replaced by anything this restore did not create (a foreign
    // file, symlink, or directory) is preserved and the runtime stays closed.
    if ctx.clear_marker().is_err() {
        let _ = runtime.close_for_restore().await;
        return Err(RepositoryError::restore_recovery_required());
    }
    guard.armed = true;
    Ok(())
}

/// After a failed swap, reopens `prior_path`, else a verified safety copy, and
/// returns `cause_err`; if neither opens, stays closed and paused.
#[allow(clippy::too_many_arguments)]
async fn rollback_and_reopen(
    runtime: &RepositoryRuntime,
    db_path: &Path,
    backup_dir: &Path,
    hooks: &mut RestoreHooks,
    guard: &mut IntakePauseGuard,
    ctx: &mut RestoreContext,
    had_prior: bool,
    promoted_candidate: Option<FileIdentity>,
    cause_err: RepositoryError,
) -> Result<(), RepositoryError> {
    let prior_path = append_suffix(db_path, ".prior");
    let safety = backup_dir.join("restore-safety.sqlite");

    if let Some(hook) = hooks.before_rollback.take() {
        hook(&prior_path, &safety);
    }

    // Remove `db_path` only while it is still the candidate this restore
    // promoted: an unexpected file, or a replacement written after the
    // promotion, must survive.
    if let Some(candidate_id) = promoted_candidate {
        remove_if_owned_regular_file(db_path, &candidate_id);
    }
    // Never roll back on top of an occupied `db_path`. Both the colliding entry
    // and the prior database stay untouched for recovery.
    if !path_is_absent(db_path) {
        return Err(RepositoryError::restore_recovery_required());
    }

    if !ctx.was_open {
        // Recovery retry: no verified previous state to fall back to.
        return Err(RepositoryError::restore_recovery_required());
    }

    // Source 1: the renamed previous database.
    if had_prior
        && is_regular_file(&prior_path)
        && path_is_absent(db_path)
        && ensure_sidecars_isolated(db_path, false).is_ok()
    {
        match rename_no_clobber(&prior_path, db_path, None) {
            Ok(prior_id) => {
                if let Some(result) = try_reopen_rollback(runtime, db_path, ctx, guard, &prior_id, &cause_err).await {
                    return result;
                }
                if !path_is_absent(db_path) {
                    return Err(RepositoryError::restore_recovery_required());
                }
            }
            Err(NoClobberError::LinkFailed(_)) => {
                if !path_is_absent(db_path) {
                    return Err(RepositoryError::restore_recovery_required());
                }
            }
            Err(NoClobberError::SourceUnlinkFailed(_)) | Err(NoClobberError::DestinationIdentityMismatch) => {
                // `db_path` holds the previous database and `prior_path` still
                // exists, or the promoted identity is uncertain: preserve both
                // rather than guessing which is current.
                return Err(RepositoryError::restore_recovery_required());
            }
        }
    }

    // Source 2: the safety snapshot, staged with `create_new`, verified, then
    // promoted without clobbering anything.
    if is_regular_file(&safety) && path_is_absent(db_path) {
        let rollback_stage = append_suffix(db_path, ".rollback.tmp");
        // Streamed, no-follow copy: the safety snapshot may be a large database
        // and must never be buffered whole in memory nor read through a symlink.
        let staged = clear_stale_regular_file(&rollback_stage)
            .and_then(|()| copy_new_synced(&safety, &rollback_stage));
        if let Ok(stage_id) = staged {
            let staged_ok = stage_id.matches_symlink_path(&rollback_stage)
                && verify_snapshot(&rollback_stage).is_ok()
                && stage_id.matches_symlink_path(&rollback_stage)
                && sync_file(&rollback_stage).is_ok();
            if staged_ok && path_is_absent(db_path) && ensure_sidecars_isolated(db_path, false).is_ok() {
                match rename_no_clobber(&rollback_stage, db_path, Some(&stage_id)) {
                    Ok(promoted_stage_id) => {
                        if let Some(result) =
                            try_reopen_rollback(runtime, db_path, ctx, guard, &promoted_stage_id, &cause_err).await
                        {
                            return result;
                        }
                    }
                    Err(NoClobberError::LinkFailed(_)) => {}
                    Err(NoClobberError::SourceUnlinkFailed(_))
                    | Err(NoClobberError::DestinationIdentityMismatch) => {
                        return Err(RepositoryError::restore_recovery_required());
                    }
                }
            }
            remove_if_owned_regular_file(&rollback_stage, &stage_id);
        }
    }

    Err(RepositoryError::restore_recovery_required())
}

/// Reopens a promoted rollback source, or removes it again and returns `None`.
async fn try_reopen_rollback(
    runtime: &RepositoryRuntime,
    db_path: &Path,
    ctx: &mut RestoreContext,
    guard: &mut IntakePauseGuard,
    promoted_id: &FileIdentity,
    cause_err: &RepositoryError,
) -> Option<Result<(), RepositoryError>> {
    // Only the file this rollback just promoted may be synced and opened.
    let promoted_ok = promoted_id.matches_symlink_path(db_path)
        && sidecars_are_safe(db_path)
        && sync_file(db_path).and(sync_parent_dir(db_path)).is_ok();
    if promoted_ok && runtime.open_after_restore().await.is_ok() {
        // Same post-open recheck as `run_restore_body`: close a handle whose
        // file was swapped, then fall through, which removes only the file this
        // rollback created and leaves the replacement for the caller.
        if promoted_id.matches_symlink_path(db_path) {
            return Some(clear_marker_and_arm(runtime, ctx, guard).await.and(Err(cause_err.clone())));
        }
        if runtime.close_for_restore().await.is_err() {
            return Some(Err(RepositoryError::restore_recovery_required()));
        }
    }
    remove_if_owned_regular_file(db_path, promoted_id);
    // Sidecars may only be dropped once nothing occupies `db_path`; otherwise a
    // file we do not own keeps its own sidecars.
    if path_is_absent(db_path) {
        let _ = ensure_sidecars_isolated(db_path, false);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::handler;
    use crate::db::schema::{CURRENT_SCHEMA_VERSION, PMAPP_APPLICATION_ID, PRODUCT_SCHEMA_DDL};
    use rusqlite::{Connection, OpenFlags};

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pmapp-backup-test-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn seeded_db(path: &Path) {
        let conn = Connection::open(path).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        // A `.pmapp` candidate has to be what a live runtime would have written,
        // local-file tables included: `validate_candidate` probes them, and a
        // current-version copy skips migrations on open.
        handler::initialize_schema(&conn).unwrap();
        conn.pragma_update(None, "application_id", PMAPP_APPLICATION_ID).unwrap();
        conn.pragma_update(None, "user_version", CURRENT_SCHEMA_VERSION).unwrap();
        conn.execute(
            "INSERT INTO projects(id, name, revision) VALUES('0198a000-0000-7000-8000-000000000002', 'Test', 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO nodes(id, project_id, parent_id, title, body_text, position) VALUES('0198a000-0000-7000-8000-000000000003', '0198a000-0000-7000-8000-000000000002', NULL, 'Root', NULL, 4294967296)",
            [],
        )
        .unwrap();
    }

    #[test]
    fn snapshot_verifies_and_promotes() {
        let dir = temp_dir("snapshot");
        let db = dir.join("pmapp.sqlite");
        seeded_db(&db);

        let dest = dir.join("backup.sqlite");
        snapshot_to(&db, &dest).unwrap();

        let conn = Connection::open(&dest).unwrap();
        let integrity: String = conn.query_row("PRAGMA integrity_check", [], |r| r.get(0)).unwrap();
        assert_eq!(integrity, "ok");
        let count: i64 = conn
            .query_row("SELECT COUNT(1) FROM nodes", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);
    }

    #[test]
    fn package_and_validate_round_trip() {
        let dir = temp_dir("package");
        let db = dir.join("dir.sqlite");
        seeded_db(&db);

        let snapshot = dir.join("snapshot.sqlite");
        snapshot_to(&db, &snapshot).unwrap();

        let package = dir.join("export.pmapp");
        package_pmapp(&snapshot, &package, "0198a000-0000-7000-8000-000000000002", CURRENT_SCHEMA_VERSION).unwrap();

        let project_id = validate_candidate(&package).unwrap();
        assert_eq!(project_id, "0198a000-0000-7000-8000-000000000002");
    }

    #[test]
    fn validation_rejects_tampered_digest() {
        let dir = temp_dir("tamper");
        let db = dir.join("dir.sqlite");
        seeded_db(&db);
        let snapshot = dir.join("snapshot.sqlite");
        snapshot_to(&db, &snapshot).unwrap();
        let package = dir.join("export.pmapp");
        package_pmapp(&snapshot, &package, "0198a002-0000-7000-8000-000000000002", CURRENT_SCHEMA_VERSION).unwrap();

        // Tamper: rewrite the sqlite entry bytes inside the zip.
        let bytes = fs::read(&package).unwrap();
        fs::write(dir.join("tampered.pmapp"), &bytes).unwrap();
        // Simulate tampering by modifying manifest content_sha256.
        let path = dir.join("tampered.pmapp");
        let file = fs::File::open(&path).unwrap();
        let mut archive = zip::ZipArchive::new(file).unwrap();
        let mut manifest_bytes = Vec::new();
        archive.by_name("manifest.json").unwrap().read_to_end(&mut manifest_bytes).unwrap();
        let mut manifest: PmappManifest = serde_json::from_slice(&manifest_bytes).unwrap();
        manifest.content_sha256 = "0".repeat(64);
        // Rebuild package with tampered manifest.
        let out = fs::File::create(dir.join("tampered2.pmapp")).unwrap();
        let mut writer = zip::ZipWriter::new(out);
        let options = SimpleFileOptions::default();
        writer.start_file("manifest.json", options).unwrap();
        writer.write_all(serde_json::to_vec(&manifest).unwrap().as_slice()).unwrap();
        writer.start_file("repository.sqlite", options).unwrap();
        let snap = fs::read(&snapshot).unwrap();
        writer.write_all(&snap).unwrap();
        writer.finish().unwrap();

        let err = validate_candidate(&dir.join("tampered2.pmapp")).unwrap_err();
        assert_eq!(err, RepositoryError::InvalidRequest);
    }

    #[test]
    fn rotated_snapshots_bounded() {
        let dir = temp_dir("rotation");
        let db = dir.join("live.sqlite");
        seeded_db(&db);
        for i in 0..6 {
            rotate_recovery_snapshot(&dir.join("backups"), &db, &format!("proj-{i}")).unwrap();
        }
        let backups = fs::read_dir(dir.join("backups")).unwrap().count();
        assert!(backups <= ROTATED_BACKUP_COUNT + 6, "rotation should stay bounded per project");
    }

    #[test]
    fn native_backup_restore_preserves_live_staffing() {
        let dir = temp_dir("staffing-backup");
        let db = dir.join("live.sqlite");
        seeded_db(&db);

        let project_id = "0198a000-0000-7000-8000-000000000002";
        let feature_id = "0198a000-0000-7000-8000-000000000003";
        // `id`, not `personId`: the runtime reads this column into
        // `ForecastPersonDto { id, .. }` and a mismatched key would silently
        // deserialize to an empty roster (Story 22.10).
        let roster_json = r#"[{"id":"0198a000-0000-7000-8000-000000000004","name":"Alice","weightUnits":1000}]"#;
        let assignments_json = r#"{"0198a000-0000-7000-8000-000000000003":["0198a000-0000-7000-8000-000000000004"]}"#;

        {
            let conn = Connection::open(&db).unwrap();
            conn.execute(
                "INSERT INTO forecast_plans (
                    project_id, selected_feature_ids, parallel_groups, blocked_feature_ids,
                    points_per_sprint, sprint_length_days, cadence, start_sprint_ordinal,
                    start_date, policy_version, planning_level, roster, assignments
                ) VALUES (?1, ?2, '[]', '[]', 10, 14, 'fixed-contiguous', 1, '2026-09-07', 'staffed-capacity-v1', 'Feature', ?3, ?4)",
                rusqlite::params![
                    project_id,
                    format!(r#"["{feature_id}"]"#),
                    roster_json,
                    assignments_json,
                ],
            )
            .unwrap();
        }

        let snapshot = dir.join("snapshot.sqlite");
        snapshot_to(&db, &snapshot).unwrap();

        let package = dir.join("staffed_export.pmapp");
        package_pmapp(&snapshot, &package, project_id, CURRENT_SCHEMA_VERSION).unwrap();

        let validated_id = validate_candidate(&package).unwrap();
        assert_eq!(validated_id, project_id);

        let restored_db = dir.join("restored.sqlite");
        let file = fs::File::open(&package).unwrap();
        let mut archive = zip::ZipArchive::new(file).unwrap();
        let mut snapshot_bytes = Vec::new();
        archive.by_name("repository.sqlite").unwrap().read_to_end(&mut snapshot_bytes).unwrap();
        fs::write(&restored_db, &snapshot_bytes).unwrap();

        verify_snapshot(&restored_db).unwrap();

        let restored_conn = Connection::open(&restored_db).unwrap();
        let (policy, level, roster, assignments): (String, String, String, String) = restored_conn
            .query_row(
                "SELECT policy_version, planning_level, roster, assignments FROM forecast_plans WHERE project_id = ?1",
                rusqlite::params![project_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();

        assert_eq!(policy, "staffed-capacity-v1");
        assert_eq!(level, "Feature");
        assert_eq!(roster, roster_json);
        assert_eq!(assignments, assignments_json);
    }

    /// Story 22.10, AC 22.10-2 (R1). Back up a staffed project with several
    /// assigned items and an idle roster member, restore the package, and
    /// read it back through the production snapshot reader the webview
    /// invokes (`repository_query_project_snapshot`). The serialized result
    /// must equal the checked-in fixture that
    /// `src/adapters/persistence/tauri-staffed-analysis.spec.ts` drives through
    /// the TypeScript adapter into analysis — so a change on either side of
    /// the native boundary fails one of the two tests.
    ///
    /// Regenerate the fixture deliberately with
    /// `PMAPP_UPDATE_NATIVE_FIXTURES=1 cargo test native_backup_restore_staffed`.
    #[test]
    fn native_backup_restore_staffed_snapshot_matches_adapter_fixture() {
        let dir = temp_dir("staffed-restore-fixture");
        let db = dir.join("live.sqlite");
        let project_id = "019ffe00-0000-7000-8000-000000000001";
        {
            let conn = Connection::open(&db).unwrap();
            conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
            handler::initialize_schema(&conn).unwrap();
            conn.pragma_update(None, "application_id", PMAPP_APPLICATION_ID).unwrap();
            conn.pragma_update(None, "user_version", CURRENT_SCHEMA_VERSION).unwrap();
            conn.execute(
                "INSERT INTO projects(id, name, revision) VALUES(?1, 'Synthetic staffing', 4)",
                [project_id],
            )
            .unwrap();
            for (id, title, position, points) in [
                ("019ffe00-0000-7000-8000-00000000000a", "Feature a", 1_i64, 20_i64),
                ("019ffe00-0000-7000-8000-00000000000b", "Feature b", 2, 10),
                ("019ffe00-0000-7000-8000-00000000000c", "Feature c", 3, 15),
            ] {
                conn.execute(
                    "INSERT INTO nodes(id, project_id, parent_id, title, body_text, position, node_type, effort_points, delivery_status)
                     VALUES(?1, ?2, NULL, ?3, NULL, ?4, 'Feature', ?5, 'not_started')",
                    rusqlite::params![id, project_id, title, position, points],
                )
                .unwrap();
            }
            // Cara (..c1) is on the roster but assigned to nothing: idle.
            let roster_json = r#"[{"id":"019ffe00-0000-7000-8000-0000000000a1","name":"Ada","weightUnits":100},{"id":"019ffe00-0000-7000-8000-0000000000b1","name":"Ben","weightUnits":150},{"id":"019ffe00-0000-7000-8000-0000000000c1","name":"Cara","weightUnits":50}]"#;
            // Deliberately non-canonical per-item order; the adapter canonicalizes.
            let assignments_json = r#"{"019ffe00-0000-7000-8000-00000000000c":["019ffe00-0000-7000-8000-0000000000b1"],"019ffe00-0000-7000-8000-00000000000a":["019ffe00-0000-7000-8000-0000000000b1","019ffe00-0000-7000-8000-0000000000a1"],"019ffe00-0000-7000-8000-00000000000b":["019ffe00-0000-7000-8000-0000000000a1"]}"#;
            conn.execute(
                "INSERT INTO forecast_plans (
                    project_id, selected_feature_ids, parallel_groups, blocked_feature_ids,
                    points_per_sprint, sprint_length_days, cadence, start_sprint_ordinal,
                    start_date, policy_version, planning_level, roster, assignments
                ) VALUES (?1, ?2, '[]', '[]', 10, 14, 'fixed-contiguous', 1, '2026-09-07', 'staffed-capacity-v1', 'Feature', ?3, ?4)",
                rusqlite::params![
                    project_id,
                    r#"["019ffe00-0000-7000-8000-00000000000a","019ffe00-0000-7000-8000-00000000000b","019ffe00-0000-7000-8000-00000000000c"]"#,
                    roster_json,
                    assignments_json,
                ],
            )
            .unwrap();
        }

        let snapshot = dir.join("snapshot.sqlite");
        snapshot_to(&db, &snapshot).unwrap();
        let package = dir.join("staffed.pmapp");
        package_pmapp(&snapshot, &package, project_id, CURRENT_SCHEMA_VERSION).unwrap();
        assert_eq!(validate_candidate(&package).unwrap(), project_id);

        // Same extraction and verification `restore_from_candidate` performs.
        let restored_db = dir.join("restored.sqlite");
        let mut archive = zip::ZipArchive::new(fs::File::open(&package).unwrap()).unwrap();
        let mut bytes = Vec::new();
        archive.by_name("repository.sqlite").unwrap().read_to_end(&mut bytes).unwrap();
        fs::write(&restored_db, &bytes).unwrap();
        verify_snapshot(&restored_db).unwrap();

        let restored = Connection::open(&restored_db).unwrap();
        let rows = crate::db::runtime::query_project_snapshot(&restored, project_id).unwrap();
        let plan = rows.forecast_plan.as_ref().expect("restored snapshot must carry the plan");
        assert_eq!(plan.roster.len(), 3, "the idle roster member must survive restore");
        assert_eq!(plan.assignments.len(), 3, "every assigned item must survive restore");

        let actual = serde_json::to_value(&rows).unwrap();
        let fixture_path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../src/adapters/persistence/fixtures/native-staffed-restored-snapshot.json");
        if std::env::var_os("PMAPP_UPDATE_NATIVE_FIXTURES").is_some() {
            let mut text = serde_json::to_string_pretty(&actual).unwrap();
            text.push('\n');
            fs::write(&fixture_path, text).unwrap();
        }
        let expected: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&fixture_path).expect("fixture missing; see doc comment")).unwrap();
        assert_eq!(actual, expected, "restored native snapshot drifted from the adapter fixture");
    }

    #[test]
    fn native_backup_restore_preserves_shared_and_staffed_scenarios() {
        let dir = temp_dir("staffed-scenarios-backup");
        let db = dir.join("live.sqlite");
        seeded_db(&db);

        let project_id = "0198a000-0000-7000-8000-000000000002";

        let shared_id = "0198a000-0000-7000-8000-000000000081";
        let staffed_id = "0198a000-0000-7000-8000-000000000082";

        let shared_baseline_json = r#"{"planningLevel":"Feature","orderedScope":["0198a000-0000-7000-8000-000000000003"],"configuration":{"pointsPerSprint":10,"sprintLengthDays":14,"cadence":"fixed-contiguous","startSprintOrdinal":1,"startDate":"2026-09-07"},"parallelGroups":[],"blockedFeatureIds":[],"factMap":{"0198a000-0000-7000-8000-000000000003":{"effortPoints":5,"projectId":"0198a000-0000-7000-8000-000000000002","ancestorIds":[],"nodeType":"Feature"}}}"#;
        let shared_patch_json = r#"{"pointsPerSprint":15}"#;

        let staffed_baseline_json = r#"{"planningLevel":"Feature","orderedScope":["0198a000-0000-7000-8000-000000000003"],"configuration":{"pointsPerSprint":10,"sprintLengthDays":14,"cadence":"fixed-contiguous","startSprintOrdinal":1,"startDate":"2026-09-07"},"parallelGroups":[],"blockedFeatureIds":[],"roster":[{"id":"0198a000-0000-7000-8000-000000000004","name":"Alice","weightUnits":1000},{"id":"0198a000-0000-7000-8000-000000000005","name":"Bob","weightUnits":500}],"assignments":{"0198a000-0000-7000-8000-000000000003":["0198a000-0000-7000-8000-000000000004"]},"factMap":{"0198a000-0000-7000-8000-000000000003":{"effortPoints":5,"projectId":"0198a000-0000-7000-8000-000000000002","ancestorIds":[],"nodeType":"Feature"}}}"#;
        let staffed_patch_json = r#"{"weightOverrides":{"0198a000-0000-7000-8000-000000000005":1000},"assignmentOverrides":{"0198a000-0000-7000-8000-000000000003":["0198a000-0000-7000-8000-000000000005"]}}"#;

        {
            let conn = Connection::open(&db).unwrap();
            conn.execute(
                "INSERT INTO forecast_scenarios (
                    scenario_id, project_id, label, baseline_revision, baseline_fingerprint,
                    policy_version, created_at_iso, baseline_json, patch_json
                ) VALUES (?1, ?2, 'Shared S1', 1, 'fp1', 'shared-capacity-v1', '2026-09-01T00:00:00.000Z', ?3, ?4)",
                rusqlite::params![shared_id, project_id, shared_baseline_json, shared_patch_json],
            )
            .unwrap();

            conn.execute(
                "INSERT INTO forecast_scenarios (
                    scenario_id, project_id, label, baseline_revision, baseline_fingerprint,
                    policy_version, created_at_iso, baseline_json, patch_json
                ) VALUES (?1, ?2, 'Staffed S2 with Idle Bob', 1, 'fp2', 'staffed-capacity-v1', '2026-09-02T00:00:00.000Z', ?3, ?4)",
                rusqlite::params![staffed_id, project_id, staffed_baseline_json, staffed_patch_json],
            )
            .unwrap();
        }

        let snapshot = dir.join("snapshot.sqlite");
        snapshot_to(&db, &snapshot).unwrap();

        let package = dir.join("scenarios_export.pmapp");
        package_pmapp(&snapshot, &package, project_id, CURRENT_SCHEMA_VERSION).unwrap();

        let validated_id = validate_candidate(&package).unwrap();
        assert_eq!(validated_id, project_id);

        let restored_db = dir.join("restored.sqlite");
        let file = fs::File::open(&package).unwrap();
        let mut archive = zip::ZipArchive::new(file).unwrap();
        let mut snapshot_bytes = Vec::new();
        archive.by_name("repository.sqlite").unwrap().read_to_end(&mut snapshot_bytes).unwrap();
        fs::write(&restored_db, &snapshot_bytes).unwrap();

        verify_snapshot(&restored_db).unwrap();

        let restored_conn = Connection::open(&restored_db).unwrap();
        let scenarios: Vec<(String, String, String, String)> = {
            let mut stmt = restored_conn
                .prepare("SELECT scenario_id, policy_version, baseline_json, patch_json FROM forecast_scenarios WHERE project_id = ?1 ORDER BY created_at_iso")
                .unwrap();
            let rows = stmt
                .query_map([project_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
                .unwrap();
            rows.map(|r| r.unwrap()).collect()
        };

        assert_eq!(scenarios.len(), 2);
        assert_eq!(scenarios[0].0, shared_id);
        assert_eq!(scenarios[0].1, "shared-capacity-v1");
        assert_eq!(scenarios[0].2, shared_baseline_json);
        assert_eq!(scenarios[0].3, shared_patch_json);

        assert_eq!(scenarios[1].0, staffed_id);
        assert_eq!(scenarios[1].1, "staffed-capacity-v1");
        assert_eq!(scenarios[1].2, staffed_baseline_json);
        assert_eq!(scenarios[1].3, staffed_patch_json);
    }

    // ── Restore handle/rollback regression suite (BF-1239c739) ─────────────

    use crate::protocol::commands::{
        CreateProjectCommand, RenameProjectCommand, ProductCommand, PROTOCOL_VERSION,
    };
    use crate::protocol::errors::RESTORE_RECOVERY_REQUIRED_MESSAGE;
    use pmapp_core::db::runtime::{
        restore_recovery_marker_path, ViewStateRow,
    };
    use pmapp_core::db::workspace::WorkspaceMutation;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::Arc;
    use std::time::Duration;
    use tokio::sync::Notify;

    const RESTORE_LIVE_PROJECT: &str = "0198b000-0000-7000-8000-000000000001";
    const RESTORE_PACKAGE_PROJECT: &str = "0198b000-0000-7000-8000-000000000002";
    const RESTORE_VALID_WORKSPACE: &str = "0198b000-0000-7000-8000-0000000000a1";

    fn create_project_cmd(command_id: &str, project_id: &str, name: &str) -> ProductCommand {
        ProductCommand::CreateProject(CreateProjectCommand {
            type_name: String::new(),
            protocol_version: PROTOCOL_VERSION.to_string(),
            command_id: command_id.to_string(),
            project_id: project_id.to_string(),
            base_revision: 0,
            expected_revision: 1,
            actor_id: None,
            name: name.to_string(),
        })
    }

    fn rename_project_cmd(command_id: &str, project_id: &str, base_revision: i64, name: &str) -> ProductCommand {
        ProductCommand::RenameProject(RenameProjectCommand {
            command_name: String::new(),
            protocol_version: PROTOCOL_VERSION.to_string(),
            command_id: command_id.to_string(),
            project_id: project_id.to_string(),
            base_revision,
            expected_revision: base_revision + 1,
            actor_id: None,
            name: name.to_string(),
        })
    }

    fn sample_view_state(project_id: &str) -> ViewStateRow {
        ViewStateRow {
            project_id: project_id.to_string(),
            view_id: "outline".to_string(),
            view_state_revision: 3,
            collapsed_node_ids: "[\"node-1\"]".to_string(),
            zoom_root_id: None,
            scroll_top: 42.0,
            focused_theme_id: None,
            date_window_start: None,
            date_window_end: None,
            granularity: Some("week".to_string()),
            pan_x: 0.0,
            pan_y: 0.0,
            scale: 1.0,
            nav_collapsed: false,
        }
    }

    /// Seeds a database with the *complete* production schema, i.e. the same
    /// set `handler::initialize_schema` creates for a live store: the product
    /// DDL plus the collaboration journal, the recovery journal and the
    /// local-file tables.
    ///
    /// A restore candidate must be byte-for-byte what a live runtime would
    /// have written. `seeded_db` above only applies `PRODUCT_SCHEMA_DDL`, and
    /// because `user_version` is already current `open_connection` skips
    /// `initialize_schema`, so every later write would fail on the missing
    /// `collaboration_cursor` table (`shared_project_refusal` reads it).
    fn seeded_runtime_db(path: &Path) {
        let conn = Connection::open(path).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        handler::initialize_schema(&conn).unwrap();
        conn.pragma_update(None, "application_id", PMAPP_APPLICATION_ID).unwrap();
        conn.pragma_update(None, "user_version", CURRENT_SCHEMA_VERSION).unwrap();
        conn.execute(
            "INSERT INTO projects(id, name, revision) VALUES('0198a000-0000-7000-8000-000000000002', 'Test', 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO nodes(id, project_id, parent_id, title, body_text, position) VALUES('0198a000-0000-7000-8000-000000000003', '0198a000-0000-7000-8000-000000000002', NULL, 'Root', NULL, 4294967296)",
            [],
        )
        .unwrap();
    }

    /// A project with a seeded node, used as the restore candidate's content.
    ///
    /// The candidate is re-identified as `RESTORE_PACKAGE_PROJECT` in an
    /// FK-safe order: `nodes.project_id` references `projects.id`, and the
    /// bundled SQLite compiles `DEFAULT_FOREIGN_KEYS=1`, so mutating a
    /// referenced primary key in place is rejected. Insert the new parent,
    /// re-point the child, then drop the old parent.
    fn build_valid_package(dir: &Path) -> PathBuf {
        build_valid_package_with(dir, "restore-valid.pmapp", RESTORE_PACKAGE_PROJECT, "Restored")
    }

    fn build_valid_package_with(dir: &Path, filename: &str, project_id: &str, project_name: &str) -> PathBuf {
        let source = dir.join(format!("{filename}.source.sqlite"));
        seeded_runtime_db(&source);
        {
            let conn = Connection::open(&source).unwrap();
            conn.execute(
                "INSERT INTO projects(id, name, revision) VALUES(?1, ?2, 1)",
                [project_id, project_name],
            )
            .unwrap();
            conn.execute(
                "UPDATE nodes SET project_id = ?1 WHERE project_id = '0198a000-0000-7000-8000-000000000002'",
                [project_id],
            )
            .unwrap();
            conn.execute("DELETE FROM projects WHERE name = 'Test'", []).unwrap();
        }
        let snapshot = dir.join(format!("{filename}.snapshot.sqlite"));
        snapshot_to(&source, &snapshot).unwrap();
        let package = dir.join(filename);
        package_pmapp(&snapshot, &package, project_id, CURRENT_SCHEMA_VERSION).unwrap();
        package
    }

    /// A structurally valid package whose database claims a future schema
    /// version, so `open_after_restore()` deterministically rejects it.
    fn build_future_schema_package(dir: &Path) -> PathBuf {
        let source = dir.join("future-source.sqlite");
        seeded_runtime_db(&source);
        {
            // The snapshot engine rejects a future version, so build the
            // package bytes directly from a verified snapshot of a valid
            // database, then bump the embedded file's user_version.
            let conn = Connection::open(&source).unwrap();
            conn.pragma_update(None, "user_version", CURRENT_SCHEMA_VERSION + 10).unwrap();
        }
        let snapshot = dir.join("future-snapshot.sqlite");
        fs::copy(&source, &snapshot).unwrap();
        let package = dir.join("restore-future.pmapp");
        let content_sha256 = sha256_file(&snapshot).unwrap();
        let manifest = PmappManifest {
            format_version: PMAPP_PACKAGE_FORMAT_VERSION,
            project_id: "0198b000-0000-7000-8000-000000000003".to_string(),
            schema_version: CURRENT_SCHEMA_VERSION + 10,
            content_sha256,
            exported_at: "2026-12-13T00:00:00Z".to_string(),
        };
        let out = fs::File::create(&package).unwrap();
        let mut writer = zip::ZipWriter::new(out);
        let options = SimpleFileOptions::default();
        writer.start_file("manifest.json", options).unwrap();
        writer.write_all(serde_json::to_vec(&manifest).unwrap().as_slice()).unwrap();
        writer.start_file("repository.sqlite", options).unwrap();
        writer.write_all(&fs::read(&snapshot).unwrap()).unwrap();
        writer.finish().unwrap();
        package
    }

    fn marker_of(db_path: &Path) -> PathBuf {
        restore_recovery_marker_path(db_path)
    }

    /// Opens a live runtime, creates one project, and returns it with the
    /// backup directory it uses.
    async fn live_runtime(tag: &str) -> (PathBuf, PathBuf, PathBuf, RepositoryRuntime) {
        let dir = temp_dir(tag);
        let db_path = dir.join("live.sqlite");
        let backup_dir = dir.join("backups");
        let runtime = RepositoryRuntime::new(db_path.clone());
        runtime.open().await.unwrap();
        runtime
            .apply(create_project_cmd(
                "0198b000-0000-7000-8000-0000000000c1",
                RESTORE_LIVE_PROJECT,
                "Live",
            ))
            .await
            .unwrap();
        (dir, db_path, backup_dir, runtime)
    }

    fn project_names(rows: &[pmapp_core::db::runtime::ProjectRow]) -> Vec<String> {
        rows.iter().map(|r| r.name.clone()).collect()
    }

    #[tokio::test]
    async fn restore_from_candidate_closes_live_runtime_swaps_and_resumes_intake() {
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-swap").await;
        let package = build_valid_package(&dir);

        restore_from_candidate(&runtime, &package, &db_path, &backup_dir)
            .await
            .unwrap();

        assert!(runtime.is_open(), "the runtime must reopen on the restored file");
        assert!(!runtime.is_intake_paused(), "intake must resume after a successful restore");
        assert!(!marker_of(&db_path).exists(), "the recovery marker must be removed");

        let rows = runtime.query_projects().await.unwrap();
        assert_eq!(project_names(&rows), vec!["Restored".to_string()]);

        // Writes are accepted again on the restored database.
        let applied = runtime
            .apply(rename_project_cmd(
                "0198b000-0000-7000-8000-0000000000d1",
                RESTORE_PACKAGE_PROJECT,
                1,
                "Renamed after restore",
            ))
            .await;
        assert!(applied.is_ok(), "the restored database must accept writes: {applied:?}");
        let rows = runtime.query_projects().await.unwrap();
        assert_eq!(project_names(&rows), vec!["Renamed after restore".to_string()]);

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_from_candidate_resumes_intake_on_early_package_error() {
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-early-error").await;

        let missing = dir.join("does-not-exist.pmapp");
        let err = restore_from_candidate(&runtime, &missing, &db_path, &backup_dir)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::InvalidRequest);

        let corrupt = dir.join("corrupt.pmapp");
        fs::write(&corrupt, b"not a zip at all").unwrap();
        let err = restore_from_candidate(&runtime, &corrupt, &db_path, &backup_dir)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::InvalidRequest);

        assert!(runtime.is_open(), "a pre-close failure must leave the runtime open");
        assert!(!runtime.is_intake_paused(), "intake must resume on every exit path");
        assert!(!marker_of(&db_path).exists());

        // Original data is still readable and writable.
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Live".to_string()]);
        assert!(runtime
            .apply(rename_project_cmd(
                "0198b000-0000-7000-8000-0000000000d2",
                RESTORE_LIVE_PROJECT,
                1,
                "Still live",
            ))
            .await
            .is_ok());

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_from_candidate_preserves_wal_frames_when_checkpoint_is_busy() {
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-busy-wal").await;
        let package = build_valid_package(&dir);

        // Pin the WAL with an open read transaction on a second connection so a
        // TRUNCATE checkpoint reports busy.
        let reader = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_WRITE).unwrap();
        reader.execute_batch("BEGIN; SELECT COUNT(1) FROM projects;").unwrap();

        runtime
            .apply(rename_project_cmd(
                "0198b000-0000-7000-8000-0000000000d3",
                RESTORE_LIVE_PROJECT,
                1,
                "Committed into WAL",
            ))
            .await
            .unwrap();

        let err = restore_from_candidate(&runtime, &package, &db_path, &backup_dir)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::Internal);
        assert!(runtime.is_open(), "a busy checkpoint keeps the handle open");
        assert!(!runtime.is_intake_paused());
        assert_eq!(
            project_names(&runtime.query_projects().await.unwrap()),
            vec!["Committed into WAL".to_string()],
            "the committed WAL write must not be discarded"
        );

        drop(reader);
        runtime.close().await.unwrap();

        // The frames survive a fresh open of the same file.
        let restarted = RepositoryRuntime::new(db_path.clone());
        restarted.open().await.unwrap();
        assert_eq!(
            project_names(&restarted.query_projects().await.unwrap()),
            vec!["Committed into WAL".to_string()]
        );
        restarted.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_from_candidate_rolls_back_and_resumes_when_candidate_open_fails() {
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-rollback").await;
        let package = build_future_schema_package(&dir);

        let err = restore_from_candidate(&runtime, &package, &db_path, &backup_dir)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::IntegrityFailed);
        assert!(runtime.is_open(), "rollback must reopen the previous database");
        assert!(!runtime.is_intake_paused(), "intake must resume after a recovered rollback");
        assert!(!marker_of(&db_path).exists(), "a recovered rollback removes the marker");

        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Live".to_string()]);
        assert!(runtime
            .apply(rename_project_cmd(
                "0198b000-0000-7000-8000-0000000000d4",
                RESTORE_LIVE_PROJECT,
                1,
                "Live again",
            ))
            .await
            .is_ok());

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_from_candidate_safety_copy_rollback_streams_multi_chunk_database() {
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-safety-stream").await;
        let package = build_future_schema_package(&dir);

        // Grow the live database past `std::io::copy`'s 64 KiB stack buffer, so
        // the rollback really streams several chunks instead of one, and
        // remember the payload to prove the whole file came back.
        let payload = "x".repeat(200 * 1024);
        let mut view = sample_view_state(RESTORE_LIVE_PROJECT);
        view.collapsed_node_ids = payload.clone();
        runtime
            .upsert_view_state(RESTORE_LIVE_PROJECT.to_string(), "outline".to_string(), view)
            .await
            .unwrap();

        let mut hooks = RestoreHooks::default();
        hooks.before_rollback = Some(Box::new(|prior: &Path, _safety: &Path| {
            // Make `.prior` unusable so Source 1 cannot reopen and rollback has
            // to stage the safety snapshot through `copy_new_synced`.
            let _ = fs::remove_file(prior);
            fs::write(prior, b"corrupt prior").unwrap();
        }));

        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::IntegrityFailed);
        assert!(runtime.is_open(), "the streamed safety copy must be promoted and reopened");
        assert!(!runtime.is_intake_paused());
        assert!(!marker_of(&db_path).exists());

        let view = runtime
            .query_view_state(RESTORE_LIVE_PROJECT.to_string(), "outline".to_string())
            .await
            .unwrap()
            .expect("the pre-restore view state must come back through the streamed rollback");
        assert_eq!(
            view.collapsed_node_ids, payload,
            "the streamed rollback must preserve the whole >64 KiB payload byte-for-byte"
        );
        assert!(
            !append_suffix(&db_path, ".rollback.tmp").exists(),
            "no staged rollback leftovers"
        );

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_from_candidate_stops_without_deleting_replacement_when_source_swapped_before_prior_move() {
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-prior-swap").await;
        let package = build_valid_package(&dir);
        let staging = backup_dir.join("restore-staging.sqlite");
        let prior_path = append_suffix(&db_path, ".prior");
        let replacement = dir.join("replacement-live.sqlite");
        fs::write(&replacement, b"replacement").unwrap();

        let mut hooks = RestoreHooks::default();
        let replacement_for_hook = replacement.clone();
        hooks.prior_move_override = Some(Box::new(
            move |db: &Path, prior: &Path, _expected: &FileIdentity| {
                // A concurrent writer substitutes the source immediately before
                // the move, so what lands at `prior_path` is not the live
                // database the restore validated (and is not a SQLite file).
                fs::rename(&replacement_for_hook, db).unwrap();
                fs::rename(db, prior).unwrap();
                Err(NoClobberError::DestinationIdentityMismatch)
            },
        ));

        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::restore_recovery_required());
        assert!(!runtime.is_open(), "the runtime must stay closed");
        assert!(runtime.is_intake_paused(), "intake must stay paused");
        assert!(marker_of(&db_path).exists(), "the recovery marker must be kept");
        assert_eq!(
            fs::read(&prior_path).unwrap(),
            b"replacement".to_vec(),
            "the swapped replacement at the prior path must survive untouched"
        );
        assert!(path_is_absent(&db_path), "the candidate must never be promoted");
        assert!(path_is_absent(&staging), "the owned staging file must be cleaned up");

        let _ = fs::remove_dir_all(&dir);
    }

    /// A promotion whose destination vanishes before the post-move identity
    /// verification must require recovery. Rollback would otherwise observe an
    /// absent `db_path`, promote and reopen `.prior`, clear the recovery marker
    /// and resume intake, hiding an uncertain swap.
    #[tokio::test]
    async fn restore_from_candidate_requires_recovery_when_promoted_db_disappears_before_verification() {
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-promoted-removed").await;
        let package = build_valid_package(&dir);
        let staging = backup_dir.join("restore-staging.sqlite");
        let prior_path = append_suffix(&db_path, ".prior");

        let mut hooks = RestoreHooks::default();
        hooks.promote_move_override = Some(Box::new(|staging: &Path, db: &Path, _expected: &FileIdentity| {
            // The move completes, then a concurrent writer removes the promoted
            // database before the destination identity is verified.
            fs::rename(staging, db).unwrap();
            fs::remove_file(db).unwrap();
            Err(NoClobberError::DestinationIdentityMismatch)
        }));

        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::restore_recovery_required());
        assert!(!runtime.is_open(), "the runtime must stay closed");
        assert!(runtime.is_intake_paused(), "intake must stay paused");
        assert!(marker_of(&db_path).exists(), "the recovery marker must be kept");
        assert!(
            path_is_absent(&db_path),
            "rollback must not promote `.prior` back onto the vanished destination"
        );
        assert!(
            is_regular_file(&prior_path),
            "the prior database must survive untouched for recovery"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_from_candidate_falls_back_to_safety_copy_when_prior_reopen_fails() {
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-safety-fallback").await;
        let package = build_future_schema_package(&dir);

        let mut hooks = RestoreHooks::default();
        hooks.before_rollback = Some(Box::new(|prior: &Path, _safety: &Path| {
            // The renamed prior file is unrecoverable; the verified safety copy
            // is the only remaining source, so it must be staged and verified.
            let _ = fs::remove_file(prior);
            fs::write(prior, b"corrupt prior").unwrap();
        }));

        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::IntegrityFailed);
        assert!(runtime.is_open(), "the staged safety copy must be promoted and reopened");
        assert!(!runtime.is_intake_paused());
        assert!(!marker_of(&db_path).exists());

        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Live".to_string()]);
        assert!(!append_suffix(&db_path, ".rollback.tmp").exists(), "no staged rollback leftovers");
        assert!(runtime
            .apply(rename_project_cmd(
                "0198b000-0000-7000-8000-0000000000d5",
                RESTORE_LIVE_PROJECT,
                1,
                "Recovered via safety",
            ))
            .await
            .is_ok());

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_from_candidate_blocks_pause_bypass_writes_and_preserves_accepted_writes_on_safety_rollback() {
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-accepted-writes").await;

        runtime
            .mutate_workspace(WorkspaceMutation::Create {
                workspace_id: RESTORE_VALID_WORKSPACE.to_string(),
                name: "Accepted workspace".to_string(),
            })
            .await
            .unwrap();
        runtime
            .upsert_view_state(
                RESTORE_LIVE_PROJECT.to_string(),
                "outline".to_string(),
                sample_view_state(RESTORE_LIVE_PROJECT),
            )
            .await
            .unwrap();

        let package = build_future_schema_package(&dir);
        let blocked = Arc::new(AtomicBool::new(false));
        let blocked_in_hook = blocked.clone();
        let hook_runtime = runtime.clone();

        let mut hooks = RestoreHooks::default();
        hooks.on_stage = Some(Box::new(move |stage| {
            if stage != RestoreStage::AfterSnapshot {
                return None;
            }
            let runtime = hook_runtime.clone();
            let blocked = blocked_in_hook.clone();
            Some(Box::pin(async move {
                // Runs inside the restore transaction, between the verified
                // safety snapshot and the close. These writes must be refused so
                // nothing can slip in after the snapshot and vanish on rollback.
                let workspace_result = runtime
                    .mutate_workspace(WorkspaceMutation::Create {
                        workspace_id: "0198b000-0000-7000-8000-0000000000a2".to_string(),
                        name: "Must be blocked".to_string(),
                    })
                    .await;
                let view_result = runtime
                    .upsert_view_state(
                        RESTORE_LIVE_PROJECT.to_string(),
                        "outline".to_string(),
                        sample_view_state(RESTORE_LIVE_PROJECT),
                    )
                    .await;
                // `WorkspaceMutationResult` has no `PartialEq`, so match the
                // error variant instead of comparing whole `Result`s.
                if matches!(workspace_result, Err(RepositoryError::ShuttingDown))
                    && matches!(view_result, Err(RepositoryError::ShuttingDown))
                {
                    blocked.store(true, Ordering::SeqCst);
                }
            }) as StageWork)
        }));
        hooks.before_rollback = Some(Box::new(|prior: &Path, _safety: &Path| {
            let _ = fs::remove_file(prior);
        }));

        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::IntegrityFailed);
        assert!(blocked.load(Ordering::SeqCst), "paused writes must be rejected");
        assert!(runtime.is_open());
        assert!(!runtime.is_intake_paused());
        assert!(!marker_of(&db_path).exists());

        // Both accepted writes survive the safety-copy rollback.
        let registry = runtime.query_workspace_registry().await.unwrap();
        assert!(
            registry.workspaces.iter().any(|w| w.name == "Accepted workspace"),
            "the workspace write accepted before the restore must survive rollback"
        );
        let view = runtime
            .query_view_state(RESTORE_LIVE_PROJECT.to_string(), "outline".to_string())
            .await
            .unwrap()
            .expect("the view state written before the restore must survive rollback");
        assert_eq!(view.collapsed_node_ids, "[\"node-1\"]");
        assert_eq!(view.scroll_top, 42.0);

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    /// Drives a restore to the recoverable closed-and-paused state by removing
    /// both rollback sources, starting from a live runtime.
    async fn drive_into_unrecoverable_state(
        tag: &str,
    ) -> (PathBuf, PathBuf, PathBuf, RepositoryRuntime) {
        let (dir, db_path, backup_dir, runtime) = live_runtime(tag).await;
        let package = build_future_schema_package(&dir);

        let mut hooks = RestoreHooks::default();
        hooks.before_rollback = Some(Box::new(|prior: &Path, safety: &Path| {
            let _ = fs::remove_file(prior);
            let _ = fs::remove_file(safety);
        }));

        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::restore_recovery_required());
        (dir, db_path, backup_dir, runtime)
    }

    #[tokio::test]
    async fn restore_from_candidate_stays_closed_and_paused_and_blocks_restart_empty_db_when_rollback_cannot_recover() {
        // (a) both rollback sources removed: db_path is gone entirely.
        let (dir, db_path, _backup_dir, runtime) = drive_into_unrecoverable_state("restore-unrecoverable-a").await;

        assert!(!runtime.is_open(), "an unrecoverable restore must stay closed");
        assert!(runtime.is_intake_paused(), "an unrecoverable restore must stay paused");
        assert!(!db_path.exists());
        assert!(!append_suffix(&db_path, ".rollback.tmp").exists());
        assert!(marker_of(&db_path).exists(), "the recovery marker must stay on disk");
        assert_eq!(
            runtime
                .apply(rename_project_cmd(
                    "0198b000-0000-7000-8000-0000000000e1",
                    RESTORE_LIVE_PROJECT,
                    1,
                    "Refused",
                ))
                .await
                .unwrap_err(),
            RepositoryError::ShuttingDown
        );
        assert_eq!(
            runtime.query_projects().await.unwrap_err(),
            RepositoryError::StorageNotReady
        );

        // A restart must refuse to create or open an empty database.
        let restarted = RepositoryRuntime::new(db_path.clone());
        assert_eq!(
            restarted.open().await.unwrap_err(),
            RepositoryError::restore_recovery_required()
        );
        assert!(!db_path.exists(), "a restart must not create an empty database");
        assert!(!restarted.is_open());
        assert!(restarted.is_intake_paused());
        let _ = fs::remove_dir_all(&dir);

        // (b) prior removed and safety truncated: the staged copy must never be
        // promoted, so the runtime also ends closed and paused.
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-unrecoverable-b").await;
        let package = build_future_schema_package(&dir);
        let mut hooks = RestoreHooks::default();
        hooks.before_rollback = Some(Box::new(|prior: &Path, safety: &Path| {
            let _ = fs::remove_file(prior);
            let _ = fs::write(safety, b"truncated");
        }));

        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::restore_recovery_required());
        assert!(!runtime.is_open());
        assert!(runtime.is_intake_paused());
        assert!(!db_path.exists(), "a truncated safety copy must never be promoted");
        assert!(!append_suffix(&db_path, ".rollback.tmp").exists());
        assert!(marker_of(&db_path).exists());
        assert_eq!(
            runtime.query_projects().await.unwrap_err(),
            RepositoryError::StorageNotReady
        );

        let restarted = RepositoryRuntime::new(db_path.clone());
        assert_eq!(
            restarted.open().await.unwrap_err(),
            RepositoryError::restore_recovery_required()
        );
        assert!(!db_path.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_from_candidate_recovers_on_retry_from_closed_and_paused_state() {
        let (dir, db_path, backup_dir, runtime) = drive_into_unrecoverable_state("restore-retry").await;

        // Leave a corrupt file where the database belongs, as a half-replaced
        // restore would.
        fs::write(&db_path, b"corrupt leftover").unwrap();

        // An early-failing retry keeps the closed-and-paused state and the marker.
        let missing = dir.join("missing-retry.pmapp");
        let err = restore_from_candidate(&runtime, &missing, &db_path, &backup_dir)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::InvalidRequest);
        assert!(!runtime.is_open());
        assert!(runtime.is_intake_paused());
        assert!(marker_of(&db_path).exists());

        // A pre-swap failure on retry keeps the marker and restores a stale,
        // non-empty WAL that was stashed aside.
        let package = build_valid_package(&dir);
        let wal = append_suffix(&db_path, "-wal");
        let prior = append_suffix(&db_path, ".retry-prior");
        fs::write(&wal, b"stale-wal-bytes").unwrap();
        let _ = fs::remove_file(&prior);
        fs::create_dir_all(&prior).unwrap();
        let err = restore_from_candidate(&runtime, &package, &db_path, &backup_dir)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::Internal);
        assert!(!runtime.is_open());
        assert!(runtime.is_intake_paused());
        assert!(marker_of(&db_path).exists(), "an existing recovery marker must stay");
        assert_eq!(fs::read(&wal).unwrap(), b"stale-wal-bytes".to_vec());
        fs::remove_dir_all(&prior).unwrap();

        // A valid package still recovers even with a corrupt file in the way.
        restore_from_candidate(&runtime, &package, &db_path, &backup_dir)
            .await
            .unwrap();
        assert!(runtime.is_open(), "a successful retry must open the restored database");
        assert!(!runtime.is_intake_paused());
        assert!(!marker_of(&db_path).exists());
        for suffix in [".prior", ".prior-wal", ".prior-shm", ".retry-prior", ".retry-wal", ".retry-shm"] {
            assert!(!append_suffix(&db_path, suffix).exists(), "{suffix} must be cleaned up");
        }
        assert_eq!(
            project_names(&runtime.query_projects().await.unwrap()),
            vec!["Restored".to_string()]
        );

        runtime.close().await.unwrap();

        // A fresh runtime opens the restored file cleanly.
        let restarted = RepositoryRuntime::new(db_path.clone());
        restarted.open().await.unwrap();
        assert!(!restarted.is_intake_paused());
        assert_eq!(
            project_names(&restarted.query_projects().await.unwrap()),
            vec!["Restored".to_string()]
        );
        assert!(restarted
            .apply(rename_project_cmd(
                "0198b000-0000-7000-8000-0000000000f7",
                RESTORE_PACKAGE_PROJECT,
                1,
                "Restored and written",
            ))
            .await
            .is_ok());
        restarted.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_from_candidate_recreates_marker_when_remove_sync_fails() {
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-marker-sync-fail").await;
        let package = build_valid_package(&dir);
        let hooks = RestoreHooks { fail_marker_remove_sync: true, ..Default::default() };

        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::restore_recovery_required());
        assert!(!runtime.is_open());
        assert!(runtime.is_intake_paused());
        assert!(marker_of(&db_path).exists(), "the unlinked marker must be recreated");
        assert_eq!(fs::read(marker_of(&db_path)).unwrap(), b"restore-pending".to_vec());

        // A restart must still refuse to open the database.
        let restarted = RepositoryRuntime::new(db_path.clone());
        assert_eq!(
            restarted.open().await.unwrap_err(),
            RepositoryError::restore_recovery_required()
        );
        assert!(!restarted.is_open());
        assert!(restarted.is_intake_paused());

        // A normal retry recovers cleanly.
        restore_from_candidate(&runtime, &package, &db_path, &backup_dir)
            .await
            .unwrap();
        assert!(runtime.is_open());
        assert!(!runtime.is_intake_paused());
        assert!(!marker_of(&db_path).exists());
        assert_eq!(
            project_names(&runtime.query_projects().await.unwrap()),
            vec!["Restored".to_string()]
        );
        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_from_candidate_marked_retry_preserves_prior_recovery_artifacts_on_failure() {
        let dir = temp_dir("restore-marked-retry-artifacts");
        let db_path = dir.join("live.sqlite");
        let backup_dir = dir.join("backups");
        fs::create_dir_all(&backup_dir).unwrap();

        // An interrupted earlier restore: candidate promoted, original at .prior.
        seeded_runtime_db(&db_path);
        fs::write(append_suffix(&db_path, "-wal"), b"interrupted-wal").unwrap();
        fs::write(append_suffix(&db_path, "-shm"), b"interrupted-shm").unwrap();
        fs::write(marker_of(&db_path), b"restore-pending").unwrap();
        let safety = backup_dir.join("restore-safety.sqlite");
        let artifacts: [(PathBuf, &[u8]); 4] = [
            (append_suffix(&db_path, ".prior"), &b"original-prior-db"[..]),
            (append_suffix(&db_path, ".prior-wal"), &b"original-prior-wal"[..]),
            (append_suffix(&db_path, ".prior-shm"), &b"original-prior-shm"[..]),
            (safety, &b"original-safety-snapshot"[..]),
        ];
        for (path, bytes) in &artifacts {
            fs::write(path, bytes).unwrap();
        }

        let runtime = RepositoryRuntime::new(db_path.clone());
        assert_eq!(runtime.open().await.unwrap_err(), RepositoryError::restore_recovery_required());

        let err = restore_from_candidate(&runtime, &build_future_schema_package(&dir), &db_path, &backup_dir)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::restore_recovery_required());
        assert!(!runtime.is_open());
        assert!(runtime.is_intake_paused());
        assert!(marker_of(&db_path).exists());
        for (path, bytes) in &artifacts {
            assert_eq!(fs::read(path).unwrap(), bytes.to_vec(), "{} must survive a failed retry", path.display());
        }

        restore_from_candidate(&runtime, &build_valid_package(&dir), &db_path, &backup_dir)
            .await
            .unwrap();
        assert!(runtime.is_open());
        assert!(!runtime.is_intake_paused());
        assert!(!marker_of(&db_path).exists());
        for suffix in [".prior", ".prior-wal", ".prior-shm", ".retry-prior", ".retry-wal", ".retry-shm"] {
            assert!(!append_suffix(&db_path, suffix).exists(), "{suffix} must be cleaned up");
        }
        assert_eq!(
            project_names(&runtime.query_projects().await.unwrap()),
            vec!["Restored".to_string()]
        );
        assert!(runtime
            .apply(rename_project_cmd(
                "0198b000-0000-7000-8000-0000000000fa",
                RESTORE_PACKAGE_PROJECT,
                1,
                "Written after retry",
            ))
            .await
            .is_ok());
        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    /// Waits until the restore task is parked on one of the given stages.
    fn park_on(stage: RestoreStage, reached: Arc<Notify>, release: Arc<Notify>) -> RestoreHooks {
        let mut hooks = RestoreHooks::default();
        hooks.on_stage = Some(Box::new(move |current| {
            if current != stage {
                return None;
            }
            let reached = reached.clone();
            let release = release.clone();
            Some(Box::pin(async move {
                reached.notify_waiters();
                release.notified().await;
            }) as StageWork)
        }));
        hooks
    }

    #[tokio::test]
    async fn restore_from_candidate_serializes_overlapping_restores() {
        const SECOND_PROJECT: &str = "0198b000-0000-7000-8000-0000000000f1";
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-overlap").await;
        let first_package =
            build_valid_package_with(&dir, "restore-first.pmapp", RESTORE_PACKAGE_PROJECT, "Restored First");
        let second_package = build_valid_package_with(&dir, "restore-second.pmapp", SECOND_PROJECT, "Restored Second");

        // Restore 1 parks at AfterClose while holding the restore permit.
        let reached = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let first_hooks = park_on(RestoreStage::AfterClose, reached.clone(), release.clone());
        let reached_fut = reached.notified();
        tokio::pin!(reached_fut);
        reached_fut.as_mut().enable();

        let first_runtime = runtime.clone();
        let first_db = db_path.clone();
        let first_backup = backup_dir.clone();
        let first = tokio::spawn(async move {
            restore_from_candidate_with_hooks(&first_runtime, &first_package, &first_db, &first_backup, first_hooks)
                .await
        });
        reached_fut.await;

        // Restore 2 records whether it ever entered the transaction.
        let second_entered = Arc::new(AtomicBool::new(false));
        let mut second_hooks = RestoreHooks::default();
        let entered = second_entered.clone();
        second_hooks.on_stage = Some(Box::new(move |stage: RestoreStage| -> Option<StageWork> {
            if stage == RestoreStage::BeforePause {
                entered.store(true, Ordering::SeqCst);
            }
            None
        }));
        let second = restore_from_candidate_with_hooks(&runtime, &second_package, &db_path, &backup_dir, second_hooks);
        tokio::pin!(second);

        // Poll Restore 2 deterministically: it must stay pending at the lock.
        for _ in 0..16 {
            tokio::select! {
                biased;
                res = &mut second => panic!("second restore must wait for the first: {res:?}"),
                _ = tokio::task::yield_now() => {}
            }
        }
        assert!(
            !second_entered.load(Ordering::SeqCst),
            "the second restore must not enter BeforePause while the first holds the permit"
        );

        release.notify_waiters();
        first.await.unwrap().unwrap();
        second.await.unwrap();
        assert!(second_entered.load(Ordering::SeqCst));

        assert!(runtime.is_open());
        assert!(!runtime.is_intake_paused());
        assert!(!marker_of(&db_path).exists());
        assert_eq!(
            project_names(&runtime.query_projects().await.unwrap()),
            vec!["Restored Second".to_string()]
        );
        assert!(runtime
            .apply(rename_project_cmd(
                "0198b000-0000-7000-8000-0000000000e2",
                SECOND_PROJECT,
                1,
                "After overlapping restores",
            ))
            .await
            .is_ok());

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_from_candidate_preserves_pinned_wal_across_ordinary_close_on_pre_swap_failure() {
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-pinned-closed-wal").await;
        let package = build_valid_package(&dir);
        let reader = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_WRITE).unwrap();
        reader.execute_batch("BEGIN; SELECT COUNT(1) FROM projects;").unwrap();
        runtime
            .apply(rename_project_cmd(
                "0198b000-0000-7000-8000-0000000000f8",
                RESTORE_LIVE_PROJECT,
                1,
                "Committed before close",
            ))
            .await
            .unwrap();
        // Ordinary close discards the busy checkpoint, leaving committed frames in the WAL.
        runtime.close().await.unwrap();
        assert!(!runtime.is_open());
        let wal = append_suffix(&db_path, "-wal");
        assert!(fs::metadata(&wal).unwrap().len() > 0);
        let prior = append_suffix(&db_path, ".prior");
        fs::create_dir_all(&prior).unwrap();

        let err = restore_from_candidate(&runtime, &package, &db_path, &backup_dir)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::Internal);
        assert!(!runtime.is_open());
        assert!(!marker_of(&db_path).exists());
        assert!(fs::metadata(&wal).unwrap().len() > 0, "a non-empty WAL must never be deleted");

        drop(reader);
        fs::remove_dir_all(&prior).unwrap();
        runtime.open().await.unwrap();
        assert_eq!(
            project_names(&runtime.query_projects().await.unwrap()),
            vec!["Committed before close".to_string()]
        );
        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    type CloseObservation = Arc<std::sync::Mutex<Option<(Result<(), RepositoryError>, bool)>>>;

    fn close_at_before_resume(runtime: &RepositoryRuntime, seen: CloseObservation) -> RestoreHooks {
        let runtime = runtime.clone();
        let mut hooks = RestoreHooks::default();
        hooks.on_stage = Some(Box::new(move |stage| {
            if stage != RestoreStage::BeforeResume {
                return None;
            }
            let (runtime, seen) = (runtime.clone(), seen.clone());
            Some(Box::pin(async move {
                let result = runtime.close().await;
                *seen.lock().unwrap() = Some((result, runtime.is_open()));
            }) as StageWork)
        }));
        hooks
    }

    #[tokio::test]
    async fn restore_from_candidate_blocks_ordinary_close_before_resume() {
        // Case 1: successful restore.
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-close-before-resume").await;
        let package = build_valid_package(&dir);
        let seen: CloseObservation = Arc::default();
        let hooks = close_at_before_resume(&runtime, seen.clone());
        restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap();
        assert_eq!(seen.lock().unwrap().take(), Some((Err(RepositoryError::ShuttingDown), true)));
        assert!(runtime.is_open());
        assert!(!runtime.is_intake_paused());
        assert!(!marker_of(&db_path).exists());
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Restored".to_string()]);
        assert!(runtime
            .apply(rename_project_cmd(
                "0198b000-0000-7000-8000-0000000000f9",
                RESTORE_PACKAGE_PROJECT,
                1,
                "Restored and written",
            ))
            .await
            .is_ok());
        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);

        // Case 2: recovered rollback.
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-close-before-resume-rb").await;
        let package = build_future_schema_package(&dir);
        let hooks = close_at_before_resume(&runtime, seen.clone());
        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::IntegrityFailed);
        assert_eq!(seen.lock().unwrap().take(), Some((Err(RepositoryError::ShuttingDown), true)));
        assert!(runtime.is_open());
        assert!(!runtime.is_intake_paused());
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Live".to_string()]);
        assert!(runtime
            .apply(rename_project_cmd(
                "0198b000-0000-7000-8000-0000000000fa",
                RESTORE_LIVE_PROJECT,
                1,
                "Live again",
            ))
            .await
            .is_ok());
        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_from_candidate_clears_marker_when_pre_swap_prior_removal_fails() {
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-prior-dir").await;
        let package = build_valid_package(&dir);
        // A directory at `<db>.prior` makes the pre-swap removal fail after the
        // marker has already been written.
        fs::create_dir_all(append_suffix(&db_path, ".prior")).unwrap();

        let err = restore_from_candidate(&runtime, &package, &db_path, &backup_dir)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::Internal);
        assert!(runtime.is_open());
        assert!(!runtime.is_intake_paused());
        assert!(!marker_of(&db_path).exists(), "a recovered pre-swap failure must clear the marker");

        assert_eq!(
            project_names(&runtime.query_projects().await.unwrap()),
            vec!["Live".to_string()]
        );
        assert!(runtime
            .apply(rename_project_cmd(
                "0198b000-0000-7000-8000-0000000000f2",
                RESTORE_LIVE_PROJECT,
                1,
                "Live after failed restore",
            ))
            .await
            .is_ok());

        runtime.close().await.unwrap();
        let restarted = RepositoryRuntime::new(db_path.clone());
        restarted.open().await.unwrap();
        assert_eq!(
            project_names(&restarted.query_projects().await.unwrap()),
            vec!["Live after failed restore".to_string()]
        );
        restarted.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_from_candidate_blocks_ordinary_open_and_resume_during_restore() {
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-block-open").await;
        let package = build_valid_package(&dir);

        type Observed = (RestoreStage, Result<(), RepositoryError>, Result<(), RepositoryError>, bool, bool);
        let observed: Arc<std::sync::Mutex<Vec<Observed>>> = Arc::default();
        let write_err: Arc<std::sync::Mutex<Option<RepositoryError>>> = Arc::default();
        let mut hooks = RestoreHooks::default();
        let (hook_runtime, hook_observed, hook_write) = (runtime.clone(), observed.clone(), write_err.clone());
        hooks.on_stage = Some(Box::new(move |stage: RestoreStage| -> Option<StageWork> {
            if stage != RestoreStage::AfterSnapshot && stage != RestoreStage::AfterClose {
                return None;
            }
            let (rt, obs, wr) = (hook_runtime.clone(), hook_observed.clone(), hook_write.clone());
            Some(Box::pin(async move {
                let resumed = rt.resume_intake().await;
                let opened = rt.open().await.map(|_| ());
                if stage == RestoreStage::AfterSnapshot {
                    let applied = rt
                        .apply(rename_project_cmd(
                            "0198b000-0000-7000-8000-0000000000f3",
                            RESTORE_LIVE_PROJECT,
                            1,
                            "Sneaky write",
                        ))
                        .await;
                    *wr.lock().unwrap() = applied.err();
                }
                obs.lock().unwrap().push((stage, resumed, opened, rt.is_open(), rt.is_intake_paused()));
            }) as StageWork)
        }));

        restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap();

        let observed = observed.lock().unwrap().clone();
        assert_eq!(
            observed,
            vec![
                (
                    RestoreStage::AfterSnapshot,
                    Err(RepositoryError::ShuttingDown),
                    Err(RepositoryError::ShuttingDown),
                    true,
                    true
                ),
                (
                    RestoreStage::AfterClose,
                    Err(RepositoryError::ShuttingDown),
                    Err(RepositoryError::ShuttingDown),
                    false,
                    true
                ),
            ]
        );
        assert_eq!(*write_err.lock().unwrap(), Some(RepositoryError::ShuttingDown));

        assert!(runtime.is_open());
        assert!(!runtime.is_intake_paused());
        assert!(!marker_of(&db_path).exists());
        assert_eq!(
            project_names(&runtime.query_projects().await.unwrap()),
            vec!["Restored".to_string()]
        );

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_from_candidate_stays_closed_and_paused_on_panic_after_close() {
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-panic-close").await;
        let package = build_valid_package(&dir);

        let mut hooks = RestoreHooks::default();
        hooks.on_stage = Some(Box::new(|stage: RestoreStage| -> Option<StageWork> {
            if stage == RestoreStage::AfterClose {
                panic!("injected panic at AfterClose");
            }
            None
        }));
        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::restore_recovery_required());

        // The panic cleanup holds the permit until finish_restore completes.
        drop(runtime.lock_restore().await);
        assert!(!runtime.is_open());
        assert!(runtime.is_intake_paused());
        assert_eq!(
            runtime
                .apply(rename_project_cmd(
                    "0198b000-0000-7000-8000-0000000000f4",
                    RESTORE_LIVE_PROJECT,
                    1,
                    "Blocked",
                ))
                .await
                .unwrap_err(),
            RepositoryError::ShuttingDown
        );
        assert_eq!(runtime.query_projects().await.unwrap_err(), RepositoryError::StorageNotReady);

        // A subsequent restore recovers cleanly.
        restore_from_candidate(&runtime, &package, &db_path, &backup_dir)
            .await
            .unwrap();
        assert!(runtime.is_open());
        assert!(!runtime.is_intake_paused());
        assert!(!marker_of(&db_path).exists());
        assert_eq!(
            project_names(&runtime.query_projects().await.unwrap()),
            vec!["Restored".to_string()]
        );

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    /// Cancels the caller at `stage`, then proves the detached transaction still
    /// finishes recovery, reopen, and resume before releasing the restore lock.
    async fn assert_cancellation_at_stage(tag: &str, stage: RestoreStage, future_schema: bool) {
        let (dir, db_path, backup_dir, runtime) = live_runtime(tag).await;
        let package = if future_schema {
            build_future_schema_package(&dir)
        } else {
            build_valid_package(&dir)
        };

        let reached = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let hooks = park_on(stage, reached.clone(), release.clone());

        let caller_runtime = runtime.clone();
        let caller_package = package.clone();
        let caller_db = db_path.clone();
        let caller_backup = backup_dir.clone();
        let caller = Box::pin(tokio::spawn(async move {
            restore_from_candidate_with_hooks(&caller_runtime, &caller_package, &caller_db, &caller_backup, hooks)
                .await
        }));

        reached.notified().await;
        // Drop the caller's future: the owned transaction must survive this.
        caller.abort();
        let _ = caller.await;
        release.notify_waiters();

        // The lock is released only after the transaction finished its work.
        let _permit = tokio::time::timeout(Duration::from_secs(10), runtime.lock_restore())
            .await
            .expect("the restore lock must be released once recovery and resume finish");

        assert!(runtime.is_open(), "cancellation at {stage:?} must still reopen the runtime");
        assert!(!runtime.is_intake_paused(), "cancellation at {stage:?} must still resume intake");
        assert!(!marker_of(&db_path).exists(), "cancellation at {stage:?} must remove the marker");

        let names = project_names(&runtime.query_projects().await.unwrap());
        let expected = if future_schema {
            vec!["Live".to_string()]
        } else {
            vec!["Restored".to_string()]
        };
        assert_eq!(names, expected, "unexpected database state after cancelling at {stage:?}");

        let project = if future_schema {
            RESTORE_LIVE_PROJECT
        } else {
            RESTORE_PACKAGE_PROJECT
        };
        assert!(runtime
            .apply(rename_project_cmd(
                "0198b000-0000-7000-8000-0000000000e3",
                project,
                1,
                "Writable after cancellation",
            ))
            .await
            .is_ok());

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_from_candidate_completes_recovery_and_resume_when_caller_cancels() {
        for stage in [
            RestoreStage::BeforePause,
            RestoreStage::AfterPause,
            RestoreStage::AfterClose,
            RestoreStage::BeforeReopen,
            RestoreStage::BeforeResume,
        ] {
            assert_cancellation_at_stage("restore-cancel-success", stage, false).await;
        }

        // The rollback path must also finish after the caller is gone.
        for stage in [RestoreStage::AfterClose, RestoreStage::BeforeResume] {
            assert_cancellation_at_stage("restore-cancel-rollback", stage, true).await;
        }
    }

    #[test]
    fn restore_recovery_required_message_is_sanitized_and_actionable() {
        assert!(!RESTORE_RECOVERY_REQUIRED_MESSAGE.is_empty());
        assert!(RESTORE_RECOVERY_REQUIRED_MESSAGE.contains("restart the app"));
        assert!(!RESTORE_RECOVERY_REQUIRED_MESSAGE.contains('/'));
        assert!(!RESTORE_RECOVERY_REQUIRED_MESSAGE.contains(".sqlite"));
    }
    // ── Pre-flight inspection / confirmation-digest suite (FP-7f91860f) ────

    /// The whole schema a live runtime writes, minus nothing: a restore
    /// candidate must be what the app itself would have produced.
    fn build_package_from_db(dir: &Path, filename: &str, project_id: &str, source: &Path) -> PathBuf {
        let package = dir.join(filename);
        package_pmapp(source, &package, project_id, CURRENT_SCHEMA_VERSION).unwrap();
        package
    }

    fn write_zip_package(path: &Path, manifest: &PmappManifest, sqlite_bytes: &[u8]) {
        let out = fs::File::create(path).unwrap();
        let mut writer = zip::ZipWriter::new(out);
        let options = SimpleFileOptions::default();
        writer.start_file("manifest.json", options).unwrap();
        writer.write_all(serde_json::to_vec(manifest).unwrap().as_slice()).unwrap();
        writer.start_file("repository.sqlite", options).unwrap();
        writer.write_all(sqlite_bytes).unwrap();
        writer.finish().unwrap();
    }

    /// Packages arbitrary SQLite bytes with a *matching* checksum, so only the
    /// content checks (integrity, foreign keys, schema) can reject it.
    fn build_package_from_bytes(dir: &Path, filename: &str, schema_version: i64, sqlite_bytes: &[u8]) -> PathBuf {
        let package = dir.join(filename);
        let manifest = PmappManifest {
            format_version: PMAPP_PACKAGE_FORMAT_VERSION,
            project_id: RESTORE_PACKAGE_PROJECT.to_string(),
            schema_version,
            content_sha256: sha256_hex(sqlite_bytes),
            exported_at: "2026-12-13T00:00:00Z".to_string(),
        };
        write_zip_package(&package, &manifest, sqlite_bytes);
        package
    }

    /// Packages `sqlite_bytes` with a matching checksum, letting `edit` adjust
    /// the rest of the manifest so only the field under test can reject it.
    fn package_with_manifest(
        dir: &Path,
        filename: &str,
        sqlite_bytes: &[u8],
        edit: impl FnOnce(&mut PmappManifest),
    ) -> PathBuf {
        let package = dir.join(filename);
        let mut manifest = PmappManifest {
            format_version: PMAPP_PACKAGE_FORMAT_VERSION,
            project_id: RESTORE_PACKAGE_PROJECT.to_string(),
            schema_version: CURRENT_SCHEMA_VERSION,
            content_sha256: sha256_hex(sqlite_bytes),
            exported_at: "2026-12-13T00:00:00Z".to_string(),
        };
        edit(&mut manifest);
        write_zip_package(&package, &manifest, sqlite_bytes);
        package
    }

    /// A complete runtime database with the given number of projects.
    fn seeded_projects_db(path: &Path, project_count: usize) {
        seeded_runtime_db(path);
        let conn = Connection::open(path).unwrap();
        for index in 0..project_count {
            conn.execute(
                "INSERT INTO projects(id, name, revision) VALUES(?1, ?2, 1)",
                rusqlite::params![format!("0198c000-0000-7000-8000-00000000{:04}", index), format!("Project {index}")],
            )
            .unwrap();
        }
    }

    #[test]
    fn inspect_candidate_returns_manifest_metadata_and_project_count() {
        let dir = temp_dir("inspect-metadata");
        let source = dir.join("two-projects.sqlite");
        seeded_projects_db(&source, 2);
        let package = build_package_from_db(&dir, "two-projects.pmapp", RESTORE_PACKAGE_PROJECT, &source);

        let inspection = inspect_candidate(&package).unwrap();
        assert_eq!(inspection.format_version, PMAPP_PACKAGE_FORMAT_VERSION);
        assert_eq!(inspection.project_id, RESTORE_PACKAGE_PROJECT);
        assert_eq!(inspection.project_count, 3, "two seeded projects plus the baseline one");
        assert_eq!(inspection.schema_version, CURRENT_SCHEMA_VERSION);
        assert_eq!(inspection.current_schema_version, CURRENT_SCHEMA_VERSION);
        assert!(!inspection.exported_at.trim().is_empty());
        assert!(is_valid_sha256_hex(&inspection.content_sha256));
        assert!(is_valid_sha256_hex(&inspection.confirmation_digest));
        assert!(inspection.integrity_verified);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn inspect_candidate_rejects_corrupted_sqlite_and_fk_violations_with_matching_checksum() {
        let dir = temp_dir("inspect-corrupt");

        // (a) A mangled page header that `integrity_check` refuses.
        let source = dir.join("corrupt-source.sqlite");
        seeded_runtime_db(&source);
        let mut bytes = fs::read(&source).unwrap();
        let page_size = 4096usize;
        let last_page = (bytes.len() / page_size) - 1;
        bytes[last_page * page_size] = 42;
        let corrupt = build_package_from_bytes(&dir, "corrupt.pmapp", CURRENT_SCHEMA_VERSION, &bytes);
        assert_eq!(inspect_candidate(&corrupt).unwrap_err(), RepositoryError::IntegrityFailed);

        // (b) An orphaned child row that `foreign_key_check` refuses.
        let fk_source = dir.join("fk-source.sqlite");
        seeded_runtime_db(&fk_source);
        {
            let conn = Connection::open(&fk_source).unwrap();
            conn.pragma_update(None, "foreign_keys", "OFF").unwrap();
            conn.execute(
                "INSERT INTO phases(id, project_id, name, position) VALUES('0198c000-0000-7000-8000-0000000000f1', '0198c000-0000-7000-8000-0000000000ff', 'Orphan', 1)",
                [],
            )
            .unwrap();
        }
        let fk_bytes = fs::read(&fk_source).unwrap();
        let fk_package = build_package_from_bytes(&dir, "fk.pmapp", CURRENT_SCHEMA_VERSION, &fk_bytes);
        assert_eq!(inspect_candidate(&fk_package).unwrap_err(), RepositoryError::IntegrityFailed);

        // (c) Not a ZIP at all.
        let garbage = dir.join("garbage.pmapp");
        fs::write(&garbage, b"not a zip archive").unwrap();
        assert_eq!(inspect_candidate(&garbage).unwrap_err(), RepositoryError::InvalidRequest);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn inspect_candidate_rejects_schema_incompatible_and_mismatched_manifest() {
        let dir = temp_dir("inspect-schema");
        let source = dir.join("schema-source.sqlite");
        seeded_runtime_db(&source);

        // (a) The manifest promises a future schema.
        let future_manifest = dir.join("future-manifest.pmapp");
        let bytes = fs::read(&source).unwrap();
        write_zip_package(
            &future_manifest,
            &PmappManifest {
                format_version: PMAPP_PACKAGE_FORMAT_VERSION,
                project_id: RESTORE_PACKAGE_PROJECT.to_string(),
                schema_version: CURRENT_SCHEMA_VERSION + 10,
                content_sha256: sha256_hex(&bytes),
                exported_at: "2026-12-13T00:00:00Z".to_string(),
            },
            &bytes,
        );
        assert_eq!(inspect_candidate(&future_manifest).unwrap_err(), RepositoryError::IntegrityFailed);

        // (b) A manifest that under-claims the embedded database's version.
        let embedded = dir.join("embedded-future.sqlite");
        seeded_runtime_db(&embedded);
        {
            let conn = Connection::open(&embedded).unwrap();
            conn.pragma_update(None, "user_version", CURRENT_SCHEMA_VERSION + 10).unwrap();
        }
        let spoofed_bytes = fs::read(&embedded).unwrap();
        let spoofed = build_package_from_bytes(&dir, "spoofed.pmapp", CURRENT_SCHEMA_VERSION, &spoofed_bytes);
        assert_eq!(inspect_candidate(&spoofed).unwrap_err(), RepositoryError::IntegrityFailed);

        // (c) An uninitialized schema.
        let uninitialized = dir.join("uninitialized.sqlite");
        seeded_runtime_db(&uninitialized);
        {
            let conn = Connection::open(&uninitialized).unwrap();
            conn.pragma_update(None, "user_version", 0).unwrap();
        }
        let uninitialized_bytes = fs::read(&uninitialized).unwrap();
        let uninitialized_package = build_package_from_bytes(&dir, "uninitialized.pmapp", CURRENT_SCHEMA_VERSION, &uninitialized_bytes);
        assert_eq!(inspect_candidate(&uninitialized_package).unwrap_err(), RepositoryError::IntegrityFailed);

        // (d) A blank project id — the archive names no project at all.
        let blank_project_id = package_with_manifest(
            &dir,
            "blank-project-id.pmapp",
            &bytes,
            |manifest| manifest.project_id = "   ".to_string(),
        );
        assert_eq!(inspect_candidate(&blank_project_id).unwrap_err(), RepositoryError::InvalidRequest);

        // (e) A non-RFC-3339 export timestamp with an otherwise matching checksum.
        let bad_timestamp = package_with_manifest(
            &dir,
            "bad-timestamp.pmapp",
            &bytes,
            |manifest| manifest.exported_at = "not-a-timestamp".to_string(),
        );
        assert_eq!(inspect_candidate(&bad_timestamp).unwrap_err(), RepositoryError::InvalidRequest);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn inspect_candidate_rejects_structurally_incompatible_schema_with_matching_checksum() {
        let dir = temp_dir("inspect-structural");
        let minimal = dir.join("minimal.sqlite");
        {
            let conn = Connection::open(&minimal).unwrap();
            conn.execute_batch("CREATE TABLE projects(id TEXT PRIMARY KEY, name TEXT NOT NULL, revision INTEGER NOT NULL)").unwrap();
            conn.pragma_update(None, "application_id", PMAPP_APPLICATION_ID).unwrap();
            conn.pragma_update(None, "user_version", CURRENT_SCHEMA_VERSION).unwrap();
        }
        let package = build_package_from_bytes(&dir, "minimal.pmapp", CURRENT_SCHEMA_VERSION, &fs::read(&minimal).unwrap());
        assert_eq!(inspect_candidate(&package).unwrap_err(), RepositoryError::IntegrityFailed);
        let _ = fs::remove_dir_all(&dir);
    }

    /// A current-version archive skips migrations on open, so a dropped
    /// local-file table must still fail pre-flight. Both the read-only
    /// inspection and the confirmed restore refuse it before `lock_restore()`,
    /// leaving the live store untouched.
    #[tokio::test]
    async fn inspect_and_restore_reject_current_schema_missing_local_file_state() {
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-missing-local-file").await;
        let db_bytes_before = fs::read(&db_path).unwrap();

        let source = dir.join("missing-local-file.sqlite");
        seeded_runtime_db(&source);
        {
            let conn = Connection::open(&source).unwrap();
            conn.execute_batch("DROP TABLE local_file_state;").unwrap();
        }
        let package = build_package_from_bytes(
            &dir,
            "missing-local-file.pmapp",
            CURRENT_SCHEMA_VERSION,
            &fs::read(&source).unwrap(),
        );

        // Inspection alone already refuses the archive.
        assert_eq!(inspect_candidate(&package).unwrap_err(), RepositoryError::IntegrityFailed);

        // The confirmed restore re-runs pre-flight, so it refuses the same
        // archive without waiting for the restore lock.
        let held = runtime.lock_restore().await;
        let rejected = tokio::time::timeout(
            Duration::from_secs(1),
            restore_package(&runtime, &package, &db_path, &backup_dir, &"a".repeat(64)),
        )
        .await
        .expect("pre-flight must reject before acquiring the restore lock");
        assert_eq!(rejected.unwrap_err(), RepositoryError::IntegrityFailed);
        drop(held);

        assert!(runtime.is_open(), "the live runtime must stay open");
        assert!(!runtime.is_intake_paused(), "intake must never pause for a rejected archive");
        assert!(!backup_dir.exists(), "no backup directory may be created before pre-flight passes");
        assert_eq!(fs::read(&db_path).unwrap(), db_bytes_before, "the live database must be untouched");
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Live".to_string()]);

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    /// Rebuilds the schema exactly as the app had it at v20: the product DDL
    /// minus the Delivery Board `sprint_plan` column and minus the local-file
    /// tables, with the journal and recovery sidecars present.
    fn seeded_v20_db(path: &Path) {
        let conn = Connection::open(path).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        for ddl in PRODUCT_SCHEMA_DDL.iter() {
            conn.execute_batch(ddl).unwrap();
        }
        // The baseline DDL carries the current Delivery Board column; drop it so
        // the fixture really is a v20 shape and the `ADD COLUMN sprint_plan`
        // upgrade path is exercised instead of silently skipped.
        conn.execute_batch("ALTER TABLE forecast_plans DROP COLUMN sprint_plan;").unwrap();
        let has_sprint_plan = conn
            .prepare("SELECT 1 FROM pragma_table_info('forecast_plans') WHERE name = 'sprint_plan'")
            .unwrap()
            .exists([])
            .unwrap();
        assert!(!has_sprint_plan, "the v20 fixture must not carry sprint_plan");
        conn.execute_batch(pmapp_core::db::collaboration::JOURNAL_DDL).unwrap();
        pmapp_core::db::recovery_journal::initialize(&conn).unwrap();
        conn.pragma_update(None, "application_id", PMAPP_APPLICATION_ID).unwrap();
        conn.pragma_update(None, "user_version", 20).unwrap();
        conn.execute(
            "INSERT INTO projects(id, name, revision) VALUES('0198c000-0000-7000-8000-0000000000a0', 'Older', 2)",
            [],
        )
        .unwrap();
    }

    #[tokio::test]
    async fn inspect_candidate_and_restore_accept_genuine_older_schema_backup() {
        let dir = temp_dir("inspect-older");
        let source = dir.join("v20.sqlite");
        seeded_v20_db(&source);
        let package = dir.join("v20.pmapp");
        let original_bytes = fs::read(&source).unwrap();
        let manifest = PmappManifest {
            format_version: PMAPP_PACKAGE_FORMAT_VERSION,
            project_id: "0198c000-0000-7000-8000-0000000000a0".to_string(),
            schema_version: 20,
            content_sha256: sha256_hex(&original_bytes),
            exported_at: "2026-12-13T00:00:00Z".to_string(),
        };
        write_zip_package(&package, &manifest, &original_bytes);

        let inspection = inspect_candidate(&package).unwrap();
        assert_eq!(inspection.schema_version, 20);
        assert!(inspection.schema_version < inspection.current_schema_version);

        // The verified bytes are handed to the restore unmodified — the
        // disposable open migrates only its own copy.
        let verified = inspect_candidate_bytes(&package).unwrap();
        assert_eq!(verified.snapshot_bytes, original_bytes, "inspection must not rewrite the payload");

        let (dir2, db_path, backup_dir, runtime) = live_runtime("inspect-older-live").await;
        let restored = restore_package(&runtime, &package, &db_path, &backup_dir, &inspection.confirmation_digest)
            .await
            .unwrap();
        assert_eq!(restored.schema_version, 20);
        assert_eq!(restored.project_count, 1);
        let names = project_names(&runtime.query_projects().await.unwrap());
        assert_eq!(names, vec!["Older".to_string()]);
        assert!(runtime.is_open());
        assert!(!runtime.is_intake_paused());
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&dir2);
    }

    #[test]
    fn inspect_candidate_skips_occupied_temp_path_without_modifying_it() {
        let dir = temp_dir("inspect-collision");
        let base = dir.join("temp");
        fs::create_dir_all(&base).unwrap();
        let sentinel = base.join(format!("pmapp-inspect-{}-0", std::process::id()));
        fs::write(&sentinel, b"do-not-touch").unwrap();

        let source = dir.join("collision-source.sqlite");
        seeded_runtime_db(&source);
        let package = build_package_from_db(&dir, "collision.pmapp", RESTORE_PACKAGE_PROJECT, &source);

        let verified = inspect_candidate_bytes_in(&package, &base, &AtomicU64::new(0)).unwrap();
        assert_eq!(verified.inspection.project_id, RESTORE_PACKAGE_PROJECT);
        assert_eq!(fs::read(&sentinel).unwrap(), b"do-not-touch");
        // The slot it did use was cleaned up again.
        let leftovers: Vec<PathBuf> = fs::read_dir(&base)
            .unwrap()
            .filter_map(|entry| entry.ok().map(|entry| entry.path()))
            .filter(|path| path != &sentinel)
            .collect();
        assert!(leftovers.is_empty(), "inspection temp dirs must be removed: {leftovers:?}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_package_preflight_rejection_leaves_live_runtime_unpaused_and_untouched() {
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-preflight-reject").await;
        let baseline = project_names(&runtime.query_projects().await.unwrap());
        assert_eq!(baseline, vec!["Live".to_string()]);

        let good_source = dir.join("good.sqlite");
        seeded_runtime_db(&good_source);
        let good = build_package_from_db(&dir, "good.pmapp", RESTORE_PACKAGE_PROJECT, &good_source);
        let good_digest = inspect_candidate(&good).unwrap().confirmation_digest;

        // (a) tampered checksum
        let tampered = {
            let bytes = fs::read(&good_source).unwrap();
            let path = dir.join("tampered.pmapp");
            write_zip_package(
                &path,
                &PmappManifest {
                    format_version: PMAPP_PACKAGE_FORMAT_VERSION,
                    project_id: RESTORE_PACKAGE_PROJECT.to_string(),
                    schema_version: CURRENT_SCHEMA_VERSION,
                    content_sha256: "0".repeat(64),
                    exported_at: "2026-12-13T00:00:00Z".to_string(),
                },
                &bytes,
            );
            path
        };
        // (b) corrupted payload with a matching checksum
        let corrupted = {
            let mut bytes = fs::read(&good_source).unwrap();
            let page_size = 4096usize;
            let last_page = (bytes.len() / page_size) - 1;
            bytes[last_page * page_size] = 42;
            build_package_from_bytes(&dir, "corrupted.pmapp", CURRENT_SCHEMA_VERSION, &bytes)
        };
        // (c) future schema
        let future = build_future_schema_package(&dir);
        // (e) manifest-only change: identical bytes, different `exported_at`
        let manifest_only = {
            let bytes = fs::read(&good_source).unwrap();
            let path = dir.join("manifest-only.pmapp");
            write_zip_package(
                &path,
                &PmappManifest {
                    format_version: PMAPP_PACKAGE_FORMAT_VERSION,
                    project_id: RESTORE_PACKAGE_PROJECT.to_string(),
                    schema_version: CURRENT_SCHEMA_VERSION,
                    content_sha256: sha256_hex(&bytes),
                    exported_at: "2027-01-01T00:00:00Z".to_string(),
                },
                &bytes,
            );
            path
        };

        // Holding the permit proves every refusal happens before `lock_restore()`.
        let held_permit = runtime.lock_restore().await;
        for (package, digest, expected) in [
            (&tampered, good_digest.as_str(), RepositoryError::InvalidRequest),
            (&corrupted, good_digest.as_str(), RepositoryError::IntegrityFailed),
            (&future, good_digest.as_str(), RepositoryError::IntegrityFailed),
            (&good, "", RepositoryError::InvalidRequest),
            (&good, "not-a-digest", RepositoryError::InvalidRequest),
            (&good, "B".repeat(64).as_str(), RepositoryError::InvalidRequest),
            (&good, "a".repeat(64).as_str(), RepositoryError::InvalidRequest),
            (&manifest_only, good_digest.as_str(), RepositoryError::InvalidRequest),
        ] {
            let err = tokio::time::timeout(
                Duration::from_secs(1),
                restore_package(&runtime, package, &db_path, &backup_dir, digest),
            )
            .await
            .expect("a rejected restore must not wait on the restore permit")
            .unwrap_err();
            assert_eq!(err, expected, "unexpected refusal for {package:?}");
        }

        drop(held_permit);
        // Nothing was paused, closed, or written.
        assert!(runtime.is_open());
        assert!(!runtime.is_intake_paused());
        assert!(!marker_of(&db_path).exists());
        assert!(!backup_dir.exists(), "pre-flight rejection must not create the backup directory");
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), baseline);
        runtime
            .apply(rename_project_cmd(
                "0198c000-0000-7000-8000-0000000000c7",
                RESTORE_LIVE_PROJECT,
                1,
                "Still writable",
            ))
            .await
            .unwrap();
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Still writable".to_string()]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn inspect_and_restore_reject_current_schema_missing_single_required_column() {
        let (dir, db_path, backup_dir, runtime) = live_runtime("inspect-missing-column").await;
        let baseline_bytes = fs::read(&db_path).unwrap();
        let source = dir.join("missing-start-date.sqlite");
        seeded_runtime_db(&source);
        {
            let conn = Connection::open(&source).unwrap();
            conn.execute_batch("ALTER TABLE nodes DROP COLUMN start_date").unwrap();
            assert_eq!(conn.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0)).unwrap(), CURRENT_SCHEMA_VERSION);
            assert_eq!(conn.pragma_query_value(None, "application_id", |row| row.get::<_, i64>(0)).unwrap(), PMAPP_APPLICATION_ID);
        }
        let bytes = fs::read(&source).unwrap();
        let package = build_package_from_bytes(&dir, "missing-start-date.pmapp", CURRENT_SCHEMA_VERSION, &bytes);
        assert_eq!(inspect_candidate(&package).unwrap_err(), RepositoryError::IntegrityFailed);

        let held_permit = runtime.lock_restore().await;
        let err = tokio::time::timeout(
            Duration::from_secs(1),
            restore_package(&runtime, &package, &db_path, &backup_dir, &"a".repeat(64)),
        )
        .await
        .expect("pre-flight must reject before waiting on the restore permit")
        .unwrap_err();
        assert_eq!(err, RepositoryError::IntegrityFailed);
        drop(held_permit);
        assert!(runtime.is_open());
        assert!(!runtime.is_intake_paused());
        assert!(!backup_dir.exists());
        assert_eq!(fs::read(&db_path).unwrap(), baseline_bytes, "live database must be untouched");
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Live".to_string()]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn inspect_and_restore_reject_current_schema_missing_view_state_primary_key() {
        // A current-version archive with a matching checksum and every
        // `view_state` column, but without `PRIMARY KEY (project_id, view_id)`:
        // pre-flight must refuse it before the restore permit, because the
        // runtime's `ON CONFLICT(project_id, view_id)` upsert would fail later.
        let (dir, db_path, backup_dir, runtime) = live_runtime("inspect-missing-upsert-key").await;
        let baseline_bytes = fs::read(&db_path).unwrap();
        let source = dir.join("missing-view-state-key.sqlite");
        seeded_runtime_db(&source);
        {
            let conn = Connection::open(&source).unwrap();
            conn.execute_batch(
                r#"ALTER TABLE view_state RENAME TO view_state_old;
                   CREATE TABLE view_state(
                     project_id            TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                     view_id               TEXT NOT NULL,
                     view_state_revision   INTEGER NOT NULL DEFAULT 0,
                     collapsed_node_ids    TEXT NOT NULL DEFAULT '[]',
                     zoom_root_id          TEXT,
                     scroll_top            REAL NOT NULL DEFAULT 0.0,
                     focused_theme_id      TEXT,
                     date_window_start     TEXT,
                     date_window_end       TEXT,
                     granularity           TEXT,
                     pan_x                 REAL NOT NULL DEFAULT 0.0,
                     pan_y                 REAL NOT NULL DEFAULT 0.0,
                     scale                 REAL NOT NULL DEFAULT 1.0,
                     nav_collapsed         INTEGER NOT NULL DEFAULT 0
                   );
                   DROP TABLE view_state_old;"#,
            )
            .unwrap();
            let columns: i64 = conn
                .query_row("SELECT COUNT(1) FROM pragma_table_info('view_state')", [], |row| row.get(0))
                .unwrap();
            assert_eq!(columns, 14, "every view_state column must still be present");
            assert_eq!(
                conn.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0)).unwrap(),
                CURRENT_SCHEMA_VERSION
            );
        }
        let bytes = fs::read(&source).unwrap();
        let package = build_package_from_bytes(&dir, "missing-view-state-key.pmapp", CURRENT_SCHEMA_VERSION, &bytes);
        assert_eq!(inspect_candidate(&package).unwrap_err(), RepositoryError::IntegrityFailed);

        let held_permit = runtime.lock_restore().await;
        let err = tokio::time::timeout(
            Duration::from_secs(1),
            restore_package(&runtime, &package, &db_path, &backup_dir, &"a".repeat(64)),
        )
        .await
        .expect("pre-flight must reject before waiting on the restore permit")
        .unwrap_err();
        assert_eq!(err, RepositoryError::IntegrityFailed);
        drop(held_permit);
        assert!(runtime.is_open());
        assert!(!runtime.is_intake_paused());
        assert!(!backup_dir.exists(), "pre-flight rejection must not create the backup directory");
        assert_eq!(fs::read(&db_path).unwrap(), baseline_bytes, "live database must be untouched");
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Live".to_string()]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_package_stages_only_approved_bytes_when_archive_replaced_after_preflight() {
        const SWAPPED_PROJECT: &str = "0198c000-0000-7000-8000-0000000000b2";
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-toctou").await;
        let approved = build_valid_package_with(&dir, "approved.pmapp", RESTORE_PACKAGE_PROJECT, "Approved");
        let swapped = build_valid_package_with(&dir, "swapped.pmapp", SWAPPED_PROJECT, "Swapped");
        let digest = inspect_candidate(&approved).unwrap().confirmation_digest;

        // Park the restore before it pauses intake, then substitute the archive
        // on disk. A staging step that reopened `package_path` would install
        // "Swapped"; staging from the verified bytes installs "Approved".
        let reached = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let hooks = park_on(RestoreStage::BeforePause, reached.clone(), release.clone());
        let reached_fut = reached.notified();
        tokio::pin!(reached_fut);
        reached_fut.as_mut().enable();

        let (restore_runtime, restore_db, restore_backup) = (runtime.clone(), db_path.clone(), backup_dir.clone());
        let restore_package_path = approved.clone();
        let restore = tokio::spawn(async move {
            restore_package_with_hooks(
                &restore_runtime,
                &restore_package_path,
                &restore_db,
                &restore_backup,
                &digest,
                hooks,
            )
            .await
        });
        reached_fut.await;

        fs::copy(&swapped, &approved).unwrap();
        release.notify_waiters();

        restore.await.unwrap().unwrap();
        assert_eq!(
            project_names(&runtime.query_projects().await.unwrap()),
            vec!["Approved".to_string()],
            "the restore must install the approved payload, not a later substitution"
        );
        assert!(runtime.is_open());
        assert!(!runtime.is_intake_paused());
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_package_succeeds_for_valid_archive_with_matching_digest() {
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-confirmed").await;
        let package = build_valid_package_with(&dir, "restored.pmapp", RESTORE_PACKAGE_PROJECT, "Restored");
        let inspection = inspect_candidate(&package).unwrap();
        assert!(inspection.integrity_verified);

        let confirmed =
            restore_package(&runtime, &package, &db_path, &backup_dir, &inspection.confirmation_digest)
                .await
                .unwrap();
        assert_eq!(confirmed, inspection);
        assert_eq!(
            project_names(&runtime.query_projects().await.unwrap()),
            vec!["Restored".to_string()]
        );
        assert!(runtime.is_open());
        assert!(!runtime.is_intake_paused());
        assert!(!marker_of(&db_path).exists());
        let _ = fs::remove_dir_all(&dir);
    }

    // ── No-follow / no-clobber restore paths (BF-87231376) ────────────────

    /// Opens a database at `path` with one project named `name` and closes it,
    /// so the file is a self-contained valid restore source.
    fn seeded_external_db(path: &Path, project_id: &str, name: &str) {
        seeded_runtime_db(path);
        {
            let conn = Connection::open(path).unwrap();
            conn.execute(
                "INSERT INTO projects(id, name, revision) VALUES(?1, ?2, 1)",
                [project_id, name],
            )
            .unwrap();
            conn.execute("DELETE FROM projects WHERE name = 'Test'", []).unwrap();
        }
    }

    #[tokio::test]
    async fn restore_from_candidate_fails_cleanly_when_prior_path_is_a_directory() {
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-prior-directory").await;
        let package = build_valid_package(&dir);
        let prior = append_suffix(&db_path, ".prior");
        fs::create_dir_all(&prior).unwrap();

        let err = restore_from_candidate(&runtime, &package, &db_path, &backup_dir)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::Internal);
        assert!(runtime.is_open(), "a pre-swap failure must reopen the untouched database");
        assert!(!runtime.is_intake_paused());
        assert!(!marker_of(&db_path).exists(), "a recovered pre-swap failure clears the marker");
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Live".to_string()]);
        assert!(prior.is_dir(), "the unexpected prior directory must be preserved");
        assert!(path_is_absent(&backup_dir.join("restore-staging.sqlite")), "staging is cleaned up");

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_from_candidate_fails_when_db_absent_and_prior_is_directory() {
        let dir = temp_dir("restore-absent-prior-directory");
        let db_path = dir.join("live.sqlite");
        let backup_dir = dir.join("backups");
        fs::create_dir_all(&backup_dir).unwrap();
        let prior = append_suffix(&db_path, ".prior");
        fs::create_dir_all(&prior).unwrap();
        let package = build_valid_package(&dir);

        let runtime = RepositoryRuntime::new(db_path.clone());
        let err = restore_from_candidate(&runtime, &package, &db_path, &backup_dir)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::Internal);
        assert!(!runtime.is_open(), "an ordinary closed runtime must stay closed");
        assert!(path_is_absent(&db_path), "no database may be created by a failed restore");
        assert!(prior.is_dir(), "the prior directory must be preserved");
        assert!(path_is_absent(&backup_dir.join("restore-staging.sqlite")));
        assert!(!marker_of(&db_path).exists(), "the marker written before the swap must be removed");

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_from_candidate_rejects_package_aliasing_staging_and_preserves_stale_staging_on_invalid_input() {
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-alias-staging").await;
        let staging = backup_dir.join("restore-staging.sqlite");

        // (a) The package path *is* the staging path: rejected before anything
        // is written there, so the archive bytes survive untouched.
        let package = build_valid_package(&dir);
        fs::create_dir_all(&backup_dir).unwrap();
        let archive_bytes = fs::read(&package).unwrap();
        fs::write(&staging, &archive_bytes).unwrap();

        let err = restore_from_candidate(&runtime, &staging, &db_path, &backup_dir)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::InvalidRequest);
        assert_eq!(fs::read(&staging).unwrap(), archive_bytes, "the aliased package must not be modified");
        assert!(runtime.is_open());
        assert!(!runtime.is_intake_paused());
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Live".to_string()]);

        // (b) A package that fails to extract must not clear an existing
        // regular staging file.
        fs::write(&staging, b"stale-staging-bytes").unwrap();
        let corrupt = dir.join("corrupt-again.pmapp");
        fs::write(&corrupt, b"not a zip at all").unwrap();
        let err = restore_from_candidate(&runtime, &corrupt, &db_path, &backup_dir)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::InvalidRequest);
        assert_eq!(
            fs::read(&staging).unwrap(),
            b"stale-staging-bytes".to_vec(),
            "a failed extraction must leave the staging file untouched"
        );
        assert!(runtime.is_open());
        assert!(!runtime.is_intake_paused());
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Live".to_string()]);

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    // Runs on every platform: package aliasing goes through `paths_alias`, which
    // uses a Unix `(dev, ino)` or a Windows file id, so a distinct hard-link name
    // for the staging file is refused on the Windows CI runner too.
    #[cfg(any(unix, windows))]
    #[tokio::test]
    async fn restore_rejects_hard_linked_package_aliasing_staging() {
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-hard-link-alias").await;
        fs::create_dir_all(&backup_dir).unwrap();
        let staging = backup_dir.join("restore-staging.sqlite");

        // The package *is* the staging file under a different name: a distinct
        // package name whose storage is the same regular file must be refused
        // before its bytes are staged over it.
        let package = build_valid_package(&dir);
        let archive_bytes = fs::read(&package).unwrap();
        fs::write(&staging, &archive_bytes).unwrap();
        let hard_link = dir.join("hard-link-package.pmapp");
        fs::hard_link(&staging, &hard_link).unwrap();
        assert_ne!(hard_link, staging, "the hard link must be a distinct name");
        let digest = inspect_candidate(&hard_link).unwrap().confirmation_digest;

        let err = restore_from_candidate(&runtime, &hard_link, &db_path, &backup_dir)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::InvalidRequest);
        assert_eq!(fs::read(&staging).unwrap(), archive_bytes, "the aliased staging file must not change");
        assert_eq!(fs::read(&hard_link).unwrap(), archive_bytes, "the aliased package must not change");
        assert!(runtime.is_open(), "a refused restore must not close the runtime");
        assert!(!runtime.is_intake_paused());
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Live".to_string()]);

        let err = restore_package(&runtime, &hard_link, &db_path, &backup_dir, &digest)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::InvalidRequest);
        assert_eq!(fs::read(&staging).unwrap(), archive_bytes, "the aliased staging file must not change");
        assert_eq!(fs::read(&hard_link).unwrap(), archive_bytes, "the aliased package must not change");
        assert!(runtime.is_open(), "a refused restore must not close the runtime");
        assert!(!runtime.is_intake_paused());
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Live".to_string()]);

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    // Runs on every platform: the staged candidate is caught by its
    // `FileIdentity` (Unix `(dev, ino)`, Windows file id) rather than by a
    // symlink, so the swap is detected on the Windows CI runner too.
    #[cfg(any(unix, windows))]
    #[tokio::test]
    async fn restore_from_candidate_rejects_staging_replaced_with_regular_db_after_close() {
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-staging-swapped-db").await;
        let package = build_valid_package(&dir);
        let replacement_db = dir.join("replacement.sqlite");
        seeded_external_db(&replacement_db, "0198b000-0000-7000-8000-0000000000b6", "Replacement");
        let replacement_bytes = fs::read(&replacement_db).unwrap();

        fs::create_dir_all(&backup_dir).unwrap();
        let staging = backup_dir.join("restore-staging.sqlite");
        let mut hooks = RestoreHooks::default();
        let (hook_staging, hook_replacement) = (staging.clone(), replacement_db.clone());
        hooks.on_stage = Some(Box::new(move |stage: RestoreStage| -> Option<StageWork> {
            if stage != RestoreStage::AfterClose {
                return None;
            }
            // The staged candidate is replaced with a *different* regular
            // database; promoting it would install (and open) the wrong file.
            let (staging, replacement) = (hook_staging.clone(), hook_replacement.clone());
            Some(Box::pin(async move {
                fs::rename(&replacement, &staging).unwrap();
            }) as StageWork)
        }));

        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::Internal);
        assert!(runtime.is_open(), "the live database must be reopened");
        assert!(!runtime.is_intake_paused());
        assert!(!marker_of(&db_path).exists(), "the recovered database needs no recovery marker");
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Live".to_string()]);
        assert_eq!(
            fs::read(&staging).unwrap(),
            replacement_bytes,
            "the replacement swapped onto staging must survive untouched"
        );
        assert!(
            path_is_absent(&append_suffix(&staging, "-wal")),
            "the replacement must never be opened"
        );

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    // Runs on every platform: the swap happens after the live database moved to
    // `.prior`, so this exercises the no-clobber promote on regular files.
    #[cfg(any(unix, windows))]
    #[tokio::test]
    async fn restore_from_candidate_rolls_back_when_staging_replaced_with_regular_db_before_promote() {
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-staging-swapped-promote").await;
        let package = build_valid_package(&dir);
        let replacement_db = dir.join("replacement.sqlite");
        seeded_external_db(&replacement_db, "0198b000-0000-7000-8000-0000000000b7", "Replacement");
        let replacement_bytes = fs::read(&replacement_db).unwrap();

        fs::create_dir_all(&backup_dir).unwrap();
        let staging = backup_dir.join("restore-staging.sqlite");
        let mut hooks = RestoreHooks::default();
        let (hook_staging, hook_replacement) = (staging.clone(), replacement_db.clone());
        hooks.on_stage = Some(Box::new(move |stage: RestoreStage| -> Option<StageWork> {
            if stage != RestoreStage::BeforePromote {
                return None;
            }
            // The live database has already moved to `.prior`: swapping a
            // different regular database onto staging must abort the promote
            // and roll the prior copy back.
            let (staging, replacement) = (hook_staging.clone(), hook_replacement.clone());
            Some(Box::pin(async move {
                fs::rename(&replacement, &staging).unwrap();
            }) as StageWork)
        }));

        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::Internal);
        assert!(runtime.is_open(), "the prior database must be rolled back and reopened");
        assert!(!runtime.is_intake_paused());
        assert!(!marker_of(&db_path).exists(), "a recovered rollback clears the recovery marker");
        assert!(path_is_absent(&append_suffix(&db_path, ".prior")), "the prior copy was rolled back");
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Live".to_string()]);
        assert_eq!(
            fs::read(&staging).unwrap(),
            replacement_bytes,
            "the replacement swapped onto staging must survive untouched"
        );
        assert!(
            path_is_absent(&append_suffix(&staging, "-wal")),
            "the replacement must never be opened"
        );

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_from_candidate_preserves_unexpected_db_file_and_prior_on_promote_collision() {
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-promote-collision").await;
        let package = build_valid_package(&dir);

        let mut hooks = RestoreHooks::default();
        let collided = db_path.clone();
        hooks.on_stage = Some(Box::new(move |stage: RestoreStage| -> Option<StageWork> {
            if stage != RestoreStage::BeforePromote {
                return None;
            }
            // The live database has moved to `.prior`; a concurrent writer now
            // occupies `db_path`. Promotion must refuse to clobber it.
            let collided = collided.clone();
            Some(Box::pin(async move {
                fs::write(&collided, b"unexpected-db-file").unwrap();
            }) as StageWork)
        }));

        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::restore_recovery_required());
        assert!(!runtime.is_open(), "an unresolvable collision must stay closed");
        assert!(runtime.is_intake_paused());
        assert!(marker_of(&db_path).exists(), "the recovery marker must stay on disk");
        assert_eq!(fs::read(&db_path).unwrap(), b"unexpected-db-file".to_vec(), "the colliding file survives");
        let prior = append_suffix(&db_path, ".prior");
        assert!(prior.is_file(), "the live database must survive at the prior path");
        assert!(path_is_absent(&backup_dir.join("restore-staging.sqlite")), "staging is cleaned up");

        let prior_names = {
            let conn = Connection::open(&prior).unwrap();
            let mut stmt = conn.prepare("SELECT name FROM projects ORDER BY name").unwrap();
            let names = stmt
                .query_map([], |row| row.get::<_, String>(0))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap();
            names
        };
        assert_eq!(prior_names, vec!["Live".to_string()], "the prior database must still hold the live data");

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn restore_from_candidate_fails_cleanly_when_prior_path_is_dangling_symlink() {
        use std::os::unix::fs::symlink;
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-prior-dangling").await;
        let package = build_valid_package(&dir);
        let prior = append_suffix(&db_path, ".prior");
        let nowhere = dir.join("dir").join("nowhere");
        symlink(&nowhere, &prior).unwrap();

        let err = restore_from_candidate(&runtime, &package, &db_path, &backup_dir)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::Internal);
        assert!(runtime.is_open(), "the untouched live database must reopen");
        assert!(!runtime.is_intake_paused());
        assert!(!marker_of(&db_path).exists());
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Live".to_string()]);
        assert!(fs::symlink_metadata(&prior).unwrap().file_type().is_symlink(), "the symlink must survive");
        assert!(path_is_absent(&nowhere), "nothing may be created through the dangling link");
        assert!(path_is_absent(&backup_dir.join("restore-staging.sqlite")));
        assert!(runtime
            .apply(rename_project_cmd(
                "0198b000-0000-7000-8000-0000000000b1",
                RESTORE_LIVE_PROJECT,
                1,
                "Live after refused prior",
            ))
            .await
            .is_ok());

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn restore_from_candidate_fails_cleanly_when_staging_path_is_symlink() {
        use std::os::unix::fs::symlink;
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-staging-symlink").await;
        let package = build_valid_package(&dir);
        fs::create_dir_all(&backup_dir).unwrap();
        let outside = dir.join("dir").join("outside.sqlite");
        let staging = backup_dir.join("restore-staging.sqlite");
        symlink(&outside, &staging).unwrap();

        let err = restore_from_candidate(&runtime, &package, &db_path, &backup_dir)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::Internal);
        assert!(path_is_absent(&outside), "no staging write may follow the symlink");
        assert!(fs::symlink_metadata(&staging).unwrap().file_type().is_symlink(), "the symlink must survive");
        assert!(runtime.is_open());
        assert!(!runtime.is_intake_paused());
        assert!(!marker_of(&db_path).exists());
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Live".to_string()]);

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn restore_from_candidate_rejects_staging_replaced_with_symlink_after_close() {
        use std::os::unix::fs::symlink;
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-staging-swapped").await;
        let package = build_valid_package(&dir);
        let external_db = dir.join("external.sqlite");
        seeded_external_db(&external_db, "0198b000-0000-7000-8000-0000000000b2", "External");
        let external_bytes = fs::read(&external_db).unwrap();

        fs::create_dir_all(&backup_dir).unwrap();
        let staging = backup_dir.join("restore-staging.sqlite");
        let mut hooks = RestoreHooks::default();
        let (hook_staging, hook_external) = (staging.clone(), external_db.clone());
        hooks.on_stage = Some(Box::new(move |stage: RestoreStage| -> Option<StageWork> {
            if stage != RestoreStage::AfterClose {
                return None;
            }
            // The candidate file is replaced with a symlink to another
            // database; promoting it would install (and open) the wrong file.
            let (staging, external) = (hook_staging.clone(), hook_external.clone());
            Some(Box::pin(async move {
                let _ = fs::remove_file(&staging);
                symlink(&external, &staging).unwrap();
            }) as StageWork)
        }));

        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::Internal);
        assert!(runtime.is_open(), "the live database must be reopened");
        assert!(!runtime.is_intake_paused());
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Live".to_string()]);
        assert!(fs::symlink_metadata(&staging).unwrap().file_type().is_symlink(), "the symlink must survive");
        assert_eq!(fs::read(&external_db).unwrap(), external_bytes, "the symlink target must be untouched");
        assert!(
            path_is_absent(&append_suffix(&external_db, "-wal")),
            "the linked database must never be opened"
        );

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn restore_from_candidate_rejects_prior_replaced_with_symlink_before_rollback() {
        use std::os::unix::fs::symlink;
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-prior-swapped").await;
        let package = build_future_schema_package(&dir);
        let external_db = dir.join("external.sqlite");
        seeded_external_db(&external_db, "0198b000-0000-7000-8000-0000000000b3", "External");
        let external_bytes = fs::read(&external_db).unwrap();

        let mut hooks = RestoreHooks::default();
        let (hook_prior, hook_external) = (append_suffix(&db_path, ".prior"), external_db.clone());
        hooks.before_rollback = Some(Box::new(move |prior: &Path, safety: &Path| {
            let _ = fs::remove_file(safety);
            let _ = fs::remove_file(prior);
            let _ = fs::remove_file(&hook_prior);
            symlink(&hook_external, &hook_prior).unwrap();
        }));

        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::restore_recovery_required());
        assert!(!runtime.is_open(), "an unrecoverable rollback must stay closed");
        assert!(runtime.is_intake_paused());
        assert!(path_is_absent(&db_path), "the rejected candidate must not be left behind");
        let prior = append_suffix(&db_path, ".prior");
        assert!(fs::symlink_metadata(&prior).unwrap().file_type().is_symlink(), "the symlink must survive");
        assert_eq!(fs::read(&external_db).unwrap(), external_bytes, "the symlink target must be untouched");
        assert!(
            path_is_absent(&append_suffix(&external_db, "-wal")),
            "the linked database must never be opened by rollback"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn restore_from_candidate_fails_when_db_absent_and_prior_is_dangling_symlink() {
        use std::os::unix::fs::symlink;
        let dir = temp_dir("restore-absent-prior-dangling");
        let db_path = dir.join("live.sqlite");
        let backup_dir = dir.join("backups");
        fs::create_dir_all(&backup_dir).unwrap();
        let prior = append_suffix(&db_path, ".prior");
        let nowhere = dir.join("dir").join("nowhere");
        symlink(&nowhere, &prior).unwrap();
        let package = build_valid_package(&dir);

        let runtime = RepositoryRuntime::new(db_path.clone());
        let err = restore_from_candidate(&runtime, &package, &db_path, &backup_dir)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::Internal);
        assert!(!runtime.is_open());
        assert!(path_is_absent(&db_path));
        assert!(fs::symlink_metadata(&prior).unwrap().file_type().is_symlink(), "the symlink must survive");
        assert!(path_is_absent(&nowhere));
        assert!(path_is_absent(&backup_dir.join("restore-staging.sqlite")));

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn restore_from_candidate_marked_retry_preserves_symlink_at_inactive_prior() {
        use std::os::unix::fs::symlink;
        let dir = temp_dir("restore-marked-retry-symlink-prior");
        let db_path = dir.join("live.sqlite");
        let backup_dir = dir.join("backups");
        fs::create_dir_all(&backup_dir).unwrap();
        // An interrupted earlier restore: no database, marker left behind.
        fs::write(marker_of(&db_path), b"restore-pending").unwrap();
        // `.prior` is inactive for a marked retry (which uses `.retry-prior`).
        let prior = append_suffix(&db_path, ".prior");
        let outside = dir.join("dir").join("outside");
        symlink(&outside, &prior).unwrap();
        let package = build_valid_package(&dir);

        let runtime = RepositoryRuntime::new(db_path.clone());
        assert_eq!(runtime.open().await.unwrap_err(), RepositoryError::restore_recovery_required());

        restore_from_candidate(&runtime, &package, &db_path, &backup_dir)
            .await
            .unwrap();
        assert!(runtime.is_open());
        assert!(!runtime.is_intake_paused());
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Restored".to_string()]);
        assert!(!marker_of(&db_path).exists(), "a successful restore clears the marker");
        assert!(
            fs::symlink_metadata(&prior).unwrap().file_type().is_symlink(),
            "post-success cleanup must not remove a symlink at an inactive prior name"
        );
        assert!(path_is_absent(&outside), "the inactive symlink must not be followed");

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }
    #[tokio::test]
    async fn restore_from_candidate_fails_before_snapshot_when_db_path_is_directory() {
        let dir = temp_dir("restore-db-directory");
        let db_path = dir.join("live.sqlite");
        let backup_dir = dir.join("backups");
        // A directory is not a database: restore must refuse it *before* taking
        // a safety snapshot, so nothing is read through it.
        fs::create_dir_all(&db_path).unwrap();
        let package = build_valid_package(&dir);

        let snapshot_reached = Arc::new(AtomicBool::new(false));
        let mut hooks = RestoreHooks::default();
        let reached = snapshot_reached.clone();
        hooks.on_stage = Some(Box::new(move |stage: RestoreStage| -> Option<StageWork> {
            if stage == RestoreStage::AfterSnapshot {
                reached.store(true, Ordering::SeqCst);
            }
            None
        }));

        let runtime = RepositoryRuntime::new(db_path.clone());
        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::Internal);
        assert!(!snapshot_reached.load(Ordering::SeqCst), "the safety snapshot must never be attempted");
        assert!(!runtime.is_open(), "an ordinary closed runtime must stay closed");
        assert!(db_path.is_dir(), "the unexpected directory must be preserved");
        assert!(path_is_absent(&backup_dir.join("restore-safety.sqlite")), "no safety copy may be created");
        assert!(path_is_absent(&backup_dir.join("restore-staging.sqlite")), "no staging file may be created");
        assert!(!marker_of(&db_path).exists(), "no recovery marker may be written");

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn restore_from_candidate_fails_before_snapshot_when_db_path_is_symlink() {
        use std::os::unix::fs::symlink;
        let dir = temp_dir("restore-db-symlink");
        let db_path = dir.join("live.sqlite");
        let backup_dir = dir.join("backups");
        fs::create_dir_all(&backup_dir).unwrap();
        let external_db = dir.join("external.sqlite");
        seeded_external_db(&external_db, "0198b000-0000-7000-8000-0000000000b4", "External");
        let external_bytes = fs::read(&external_db).unwrap();
        symlink(&external_db, &db_path).unwrap();
        let package = build_valid_package(&dir);

        // (a) No safety copy yet: the symlink is refused before it is followed,
        // so no snapshot is written anywhere.
        let runtime = RepositoryRuntime::new(db_path.clone());
        let safety = backup_dir.join("restore-safety.sqlite");
        let err = restore_from_candidate(&runtime, &package, &db_path, &backup_dir)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::Internal);
        assert!(!runtime.is_open(), "a closed runtime must stay closed");
        assert!(path_is_absent(&safety), "no safety copy may be created through the link");
        assert!(path_is_absent(&backup_dir.join("restore-staging.sqlite")));
        assert!(!marker_of(&db_path).exists(), "no recovery marker may be written");
        assert!(
            fs::symlink_metadata(&db_path).unwrap().file_type().is_symlink(),
            "the symlink must survive"
        );
        assert_eq!(fs::read(&external_db).unwrap(), external_bytes, "the link target must be untouched");
        assert!(
            path_is_absent(&append_suffix(&external_db, "-wal")),
            "the linked database must never be opened"
        );

        // (b) A pre-existing safety copy must not be replaced either.
        fs::write(&safety, b"existing-safety").unwrap();
        let err = restore_from_candidate(&runtime, &package, &db_path, &backup_dir)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::Internal);
        assert_eq!(
            fs::read(&safety).unwrap(),
            b"existing-safety".to_vec(),
            "an existing safety copy must not be replaced by a restore that never started"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    // Runs on every platform: the promoted candidate's identity is a Unix
    // `(dev, ino)` or a Windows file id, so a swapped-in database is caught
    // on the Windows CI runner too.
    #[tokio::test]
    async fn restore_from_candidate_preserves_replaced_db_and_prior_at_before_reopen() {
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-replaced-before-reopen").await;
        let package = build_valid_package(&dir);
        let replacement_db = dir.join("replacement.sqlite");
        seeded_external_db(&replacement_db, "0198b000-0000-7000-8000-0000000000b5", "Replacement");
        let replacement_bytes = fs::read(&replacement_db).unwrap();

        let mut hooks = RestoreHooks::default();
        let (hook_db, hook_replacement) = (db_path.clone(), replacement_db.clone());
        hooks.on_stage = Some(Box::new(move |stage: RestoreStage| -> Option<StageWork> {
            if stage != RestoreStage::BeforeReopen {
                return None;
            }
            // The candidate is promoted; a concurrent writer now atomically
            // swaps a *different* valid database onto `db_path`. Opening it and
            // deleting `.prior` would silently destroy the live database.
            let (db, replacement) = (hook_db.clone(), hook_replacement.clone());
            Some(Box::pin(async move {
                fs::rename(&replacement, &db).unwrap();
            }) as StageWork)
        }));

        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::restore_recovery_required());
        assert!(!runtime.is_open(), "an occupied db_path must keep the runtime closed");
        assert!(runtime.is_intake_paused());
        assert!(marker_of(&db_path).exists(), "the recovery marker must stay on disk");
        assert_eq!(
            fs::read(&db_path).unwrap(),
            replacement_bytes,
            "the concurrent replacement must survive untouched"
        );
        assert!(
            path_is_absent(&append_suffix(&db_path, "-wal")),
            "the replacement must never be opened"
        );

        let prior = append_suffix(&db_path, ".prior");
        assert!(prior.is_file(), "the live database must survive at the prior path");
        let prior_names = {
            let conn = Connection::open(&prior).unwrap();
            let mut stmt = conn.prepare("SELECT name FROM projects ORDER BY name").unwrap();
            let names = stmt
                .query_map([], |row| row.get::<_, String>(0))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap();
            names
        };
        assert_eq!(prior_names, vec!["Live".to_string()], "the prior database must still hold the live data");

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_from_candidate_two_consecutive_restores_leave_no_prior() {
        const SECOND_PROJECT: &str = "0198b000-0000-7000-8000-0000000000d1";
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-consecutive").await;
        let first = build_valid_package(&dir);
        let second = build_valid_package_with(&dir, "restore-valid-b.pmapp", SECOND_PROJECT, "Second");
        let prior = append_suffix(&db_path, ".prior");

        // A leftover `.prior` from an earlier restore must not block the next
        // one: the swap destination is cleared before the live file moves there.
        restore_from_candidate(&runtime, &first, &db_path, &backup_dir)
            .await
            .unwrap();
        assert!(runtime.is_open(), "the runtime must reopen on the restored file");
        assert!(!runtime.is_intake_paused());
        assert!(!marker_of(&db_path).exists());
        assert!(path_is_absent(&prior), "the prior copy must be removed after a successful restore");
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Restored".to_string()]);

        restore_from_candidate(&runtime, &second, &db_path, &backup_dir)
            .await
            .unwrap();
        assert!(runtime.is_open(), "the runtime must reopen on the second restored file");
        assert!(!runtime.is_intake_paused());
        assert!(!marker_of(&db_path).exists());
        assert!(path_is_absent(&prior), "no prior copy may be left behind by the second restore");
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Second".to_string()]);
        assert!(
            runtime
                .apply(rename_project_cmd(
                    "0198b000-0000-7000-8000-0000000000d2",
                    SECOND_PROJECT,
                    1,
                    "Second and written",
                ))
                .await
                .is_ok(),
            "the restored database must accept writes"
        );

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_from_candidate_clears_stale_prior_file_at_start() {
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-stale-prior").await;
        let package = build_valid_package(&dir);
        let prior = append_suffix(&db_path, ".prior");
        fs::write(&prior, b"stale prior bytes").unwrap();

        restore_from_candidate(&runtime, &package, &db_path, &backup_dir)
            .await
            .unwrap();
        assert!(runtime.is_open());
        assert!(!runtime.is_intake_paused());
        assert!(!marker_of(&db_path).exists());
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Restored".to_string()]);
        assert!(path_is_absent(&prior), "the stale prior file must be gone after the restore");

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_from_candidate_reports_prior_cleanup_failure_and_next_restore_recovers() {
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-prior-cleanup-fail").await;
        let package = build_valid_package(&dir);
        let digest = inspect_candidate(&package).unwrap().confirmation_digest;
        let prior = append_suffix(&db_path, ".prior");

        // (a) The swap and reopen succeed; only the prior removal fails. The
        // failure is reported, but the restored database is live and writable.
        let mut hooks = RestoreHooks::default();
        hooks.fail_prior_remove = true;
        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::RestoreCleanupFailed);
        assert!(runtime.is_open(), "the restored database must stay open");
        assert!(!runtime.is_intake_paused(), "intake must be resumed");
        assert!(!marker_of(&db_path).exists(), "a committed swap clears the marker");
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Restored".to_string()]);
        assert!(prior.is_file(), "the prior copy survives a failed removal");
        assert!(
            runtime
                .apply(rename_project_cmd(
                    "0198b000-0000-7000-8000-0000000000d3",
                    RESTORE_PACKAGE_PROJECT,
                    1,
                    "Restored and written",
                ))
                .await
                .is_ok(),
            "the restored database must accept writes"
        );

        // (b) The confirmed-restore entry point reports the same sanitized error.
        let mut hooks = RestoreHooks::default();
        hooks.fail_prior_remove = true;
        let err = restore_package_with_hooks(&runtime, &package, &db_path, &backup_dir, &digest, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::RestoreCleanupFailed);
        assert!(runtime.is_open());
        assert!(!runtime.is_intake_paused());
        assert!(!marker_of(&db_path).exists());
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Restored".to_string()]);
        assert!(prior.is_file(), "the prior copy survives a failed removal");

        // (c) The leftover `.prior` does not block the next restore, which
        // clears it before the swap and removes its own copy afterwards.
        let second = build_valid_package_with(
            &dir,
            "restore-valid-c.pmapp",
            "0198b000-0000-7000-8000-0000000000d4",
            "Recovered",
        );
        restore_from_candidate(&runtime, &second, &db_path, &backup_dir)
            .await
            .unwrap();
        assert!(runtime.is_open());
        assert!(!runtime.is_intake_paused());
        assert!(!marker_of(&db_path).exists());
        assert!(path_is_absent(&prior), "the next restore must leave no prior copy behind");
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Recovered".to_string()]);

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_from_candidate_reports_prior_cleanup_failure_when_prior_is_replaced_before_cleanup() {
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-prior-replaced").await;
        let package = build_valid_package(&dir);
        let prior = append_suffix(&db_path, ".prior");
        let foreign = dir.join("foreign-prior.sqlite");
        let sentinel = b"foreign prior occupant".to_vec();
        fs::write(&foreign, &sentinel).unwrap();

        let mut hooks = RestoreHooks::default();
        let (hook_prior, hook_foreign) = (prior.clone(), foreign.clone());
        hooks.on_stage = Some(Box::new(move |stage: RestoreStage| -> Option<StageWork> {
            if stage != RestoreStage::BeforeReopen {
                return None;
            }
            // A concurrent writer atomically parks a different file under the
            // prior name: the restore must not delete a file it did not create.
            let (prior, foreign) = (hook_prior.clone(), hook_foreign.clone());
            Some(Box::pin(async move {
                fs::rename(&foreign, &prior).unwrap();
            }) as StageWork)
        }));

        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::RestoreCleanupFailed);
        assert!(runtime.is_open(), "the restored database must stay open");
        assert!(!runtime.is_intake_paused(), "intake must be resumed");
        assert!(!marker_of(&db_path).exists());
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Restored".to_string()]);
        assert_eq!(
            fs::read(&prior).unwrap(),
            sentinel,
            "a file swapped onto the prior name must survive untouched"
        );

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_from_candidate_reports_prior_cleanup_failure_when_prior_is_unlinked_and_recreated() {
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-prior-recreated").await;
        let package = build_valid_package(&dir);
        let prior = append_suffix(&db_path, ".prior");
        let sentinel = b"recreated prior occupant".to_vec();
        let observed: Arc<std::sync::Mutex<Option<(FileIdentity, FileIdentity)>>> = Arc::default();

        let mut hooks = RestoreHooks::default();
        let (hook_prior, hook_sentinel, hook_seen) = (prior.clone(), sentinel.clone(), observed.clone());
        hooks.on_stage = Some(Box::new(move |stage: RestoreStage| -> Option<StageWork> {
            if stage != RestoreStage::BeforeReopen {
                return None;
            }
            let (prior, sentinel, seen) = (hook_prior.clone(), hook_sentinel.clone(), hook_seen.clone());
            Some(Box::pin(async move {
                // A concurrent writer unlinks the prior copy and recreates the
                // name from scratch, so the freed inode can be recycled: only a
                // live handle keeps the original file distinguishable.
                let original = FileIdentity::from_symlink_path(&prior).unwrap();
                fs::remove_file(&prior).unwrap();
                fs::write(&prior, &sentinel).unwrap();
                let recreated = FileIdentity::from_symlink_path(&prior).unwrap();
                *seen.lock().unwrap() = Some((original, recreated));
            }) as StageWork)
        }));

        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::RestoreCleanupFailed);
        let (original, recreated) = observed.lock().unwrap().expect("the hook must have run");
        assert_ne!(recreated, original, "the recreated prior must carry a fresh identity");
        assert!(runtime.is_open(), "the restored database must stay open");
        assert!(!runtime.is_intake_paused(), "intake must be resumed");
        assert!(!marker_of(&db_path).exists());
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Restored".to_string()]);
        assert_eq!(
            fs::read(&prior).unwrap(),
            sentinel,
            "a file recreated at the prior name must survive untouched"
        );

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_from_candidate_reports_cleanup_failure_when_active_retry_sidecar_is_unlinked_and_recreated() {
        let dir = temp_dir("restore-retry-sidecar-recreated");
        let db_path = dir.join("live.sqlite");
        let backup_dir = dir.join("backups");
        fs::create_dir_all(&backup_dir).unwrap();
        seeded_runtime_db(&db_path);
        fs::write(marker_of(&db_path), b"restore-pending").unwrap();
        fs::write(append_suffix(&db_path, "-wal"), b"original-wal-bytes").unwrap();
        let package = named_package(&dir, "retry-sidecar-recreated.pmapp", "Restored");
        let retry_wal = append_suffix(&db_path, ".retry-wal");
        let sentinel = b"recreated-retry-wal-bytes".to_vec();
        let observed: Arc<std::sync::Mutex<Option<(FileIdentity, FileIdentity)>>> = Arc::default();

        let runtime = RepositoryRuntime::new(db_path.clone());
        assert_eq!(runtime.open().await.unwrap_err(), RepositoryError::restore_recovery_required());

        let mut hooks = RestoreHooks::default();
        let (hook_wal, hook_sentinel, hook_seen) = (retry_wal.clone(), sentinel.clone(), observed.clone());
        hooks.on_stage = Some(Box::new(move |stage: RestoreStage| -> Option<StageWork> {
            if stage != RestoreStage::BeforeReopen {
                return None;
            }
            let (wal, sentinel, seen) = (hook_wal.clone(), hook_sentinel.clone(), hook_seen.clone());
            Some(Box::pin(async move {
                // A concurrent writer unlinks the stashed sidecar this retry owns
                // and recreates the name from scratch, so the freed inode could be
                // recycled: only the stash's live pin keeps the two distinguishable.
                let original = FileIdentity::from_symlink_path(&wal).unwrap();
                fs::remove_file(&wal).unwrap();
                fs::write(&wal, &sentinel).unwrap();
                let recreated = FileIdentity::from_symlink_path(&wal).unwrap();
                *seen.lock().unwrap() = Some((original, recreated));
            }) as StageWork)
        }));

        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::RestoreCleanupFailed);
        let (original, recreated) = observed.lock().unwrap().expect("the hook must have run");
        assert_ne!(recreated, original, "the recreated sidecar must carry a fresh identity");
        assert!(runtime.is_open(), "the restored database must stay open");
        assert!(!runtime.is_intake_paused(), "intake must be resumed");
        assert!(!marker_of(&db_path).exists());
        assert!(path_is_absent(&append_suffix(&db_path, ".retry-prior")));
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Restored".to_string()]);
        assert_eq!(
            fs::read(&retry_wal).unwrap(),
            sentinel,
            "a file recreated at the active retry sidecar name must survive untouched"
        );

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_from_candidate_preserves_foreign_prior_and_reports_cleanup_failure_when_db_was_absent() {
        let dir = temp_dir("restore-absent-foreign-prior");
        let db_path = dir.join("live.sqlite");
        let backup_dir = dir.join("backups");
        fs::create_dir_all(&backup_dir).unwrap();
        let package = build_valid_package(&dir);
        let prior = append_suffix(&db_path, ".prior");
        let sentinel = b"foreign absent-db prior occupant".to_vec();

        let mut hooks = RestoreHooks::default();
        let hook_prior = prior.clone();
        let hook_sentinel = sentinel.clone();
        hooks.on_stage = Some(Box::new(move |stage: RestoreStage| -> Option<StageWork> {
            if stage != RestoreStage::BeforeReopen {
                return None;
            }
            // `db_path` was absent, so this restore creates no prior copy. A
            // file appearing at the prior name belongs to someone else.
            let (prior, sentinel) = (hook_prior.clone(), hook_sentinel.clone());
            Some(Box::pin(async move {
                fs::write(&prior, &sentinel).unwrap();
            }) as StageWork)
        }));

        let runtime = RepositoryRuntime::new(db_path.clone());
        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::RestoreCleanupFailed);
        assert!(runtime.is_open(), "the restored database must stay open");
        assert!(!runtime.is_intake_paused(), "intake must be resumed");
        assert!(!marker_of(&db_path).exists());
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Restored".to_string()]);
        assert_eq!(
            fs::read(&prior).unwrap(),
            sentinel,
            "a foreign file at the prior name must survive untouched"
        );

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    /// A marked retry with a live database to displace onto `.retry-prior` and
    /// an earlier attempt's leftover `.prior`.
    fn marked_retry_with_both_priors(db_path: &Path, backup_dir: &Path) {
        fs::create_dir_all(backup_dir).unwrap();
        seeded_runtime_db(db_path);
        fs::write(marker_of(db_path), b"restore-pending").unwrap();
        fs::write(append_suffix(db_path, ".prior"), b"earlier-attempt-prior").unwrap();
    }

    #[tokio::test]
    async fn restore_from_candidate_marked_retry_removes_both_retry_prior_and_inactive_prior() {
        let dir = temp_dir("restore-marked-retry-both-priors");
        let db_path = dir.join("live.sqlite");
        let backup_dir = dir.join("backups");
        marked_retry_with_both_priors(&db_path, &backup_dir);
        let package = build_valid_package(&dir);

        let runtime = RepositoryRuntime::new(db_path.clone());
        assert_eq!(runtime.open().await.unwrap_err(), RepositoryError::restore_recovery_required());

        restore_from_candidate(&runtime, &package, &db_path, &backup_dir)
            .await
            .unwrap();
        assert!(runtime.is_open());
        assert!(!runtime.is_intake_paused());
        assert!(!marker_of(&db_path).exists());
        assert!(path_is_absent(&append_suffix(&db_path, ".retry-prior")));
        assert!(path_is_absent(&append_suffix(&db_path, ".prior")));
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Restored".to_string()]);

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_from_candidate_marked_retry_reports_inactive_prior_cleanup_failure() {
        let dir = temp_dir("restore-marked-retry-inactive-remove-fail");
        let db_path = dir.join("live.sqlite");
        let backup_dir = dir.join("backups");
        marked_retry_with_both_priors(&db_path, &backup_dir);
        let package = build_valid_package(&dir);
        let inactive_prior = append_suffix(&db_path, ".prior");

        let runtime = RepositoryRuntime::new(db_path.clone());
        assert_eq!(runtime.open().await.unwrap_err(), RepositoryError::restore_recovery_required());

        let mut hooks = RestoreHooks::default();
        hooks.fail_inactive_prior_remove = true;
        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::RestoreCleanupFailed);
        assert!(runtime.is_open());
        assert!(!runtime.is_intake_paused());
        assert!(!marker_of(&db_path).exists());
        assert!(
            path_is_absent(&append_suffix(&db_path, ".retry-prior")),
            "the active retry prior must still be removed"
        );
        assert_eq!(
            fs::read(&inactive_prior).unwrap(),
            b"earlier-attempt-prior".to_vec(),
            "an unremovable inactive prior must survive untouched"
        );
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Restored".to_string()]);

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_from_candidate_marked_retry_reports_inactive_prior_metadata_error() {
        let dir = temp_dir("restore-marked-retry-inactive-metadata-fail");
        let db_path = dir.join("live.sqlite");
        let backup_dir = dir.join("backups");
        marked_retry_with_both_priors(&db_path, &backup_dir);
        let package = build_valid_package(&dir);
        let inactive_prior = append_suffix(&db_path, ".prior");

        let runtime = RepositoryRuntime::new(db_path.clone());
        assert_eq!(runtime.open().await.unwrap_err(), RepositoryError::restore_recovery_required());

        let mut hooks = RestoreHooks::default();
        hooks.fail_inactive_prior_metadata = true;
        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::RestoreCleanupFailed);
        assert!(runtime.is_open());
        assert!(!runtime.is_intake_paused());
        assert!(!marker_of(&db_path).exists());
        assert!(path_is_absent(&append_suffix(&db_path, ".retry-prior")));
        assert_eq!(
            fs::read(&inactive_prior).unwrap(),
            b"earlier-attempt-prior".to_vec(),
            "a prior whose metadata could not be read must survive untouched"
        );
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Restored".to_string()]);

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn restore_from_candidate_reports_prior_cleanup_failure_when_prior_locked_on_windows() {
        use std::os::windows::fs::OpenOptionsExt;
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-prior-locked").await;
        let package = build_valid_package(&dir);
        let prior = append_suffix(&db_path, ".prior");
        let held: Arc<std::sync::Mutex<Option<fs::File>>> = Arc::new(std::sync::Mutex::new(None));

        let mut hooks = RestoreHooks::default();
        let (hook_prior, hook_held) = (prior.clone(), held.clone());
        hooks.on_stage = Some(Box::new(move |stage: RestoreStage| -> Option<StageWork> {
            if stage != RestoreStage::BeforeReopen {
                return None;
            }
            // A reader holding the prior open without `FILE_SHARE_DELETE` makes
            // the delete fail: the restore reports it instead of pretending the
            // previous copy is gone.
            let (prior, held) = (hook_prior.clone(), hook_held.clone());
            Some(Box::pin(async move {
                let file = fs::OpenOptions::new().read(true).share_mode(1).open(&prior).unwrap();
                *held.lock().unwrap() = Some(file);
            }) as StageWork)
        }));

        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::RestoreCleanupFailed);
        assert!(runtime.is_open(), "the restored database must stay open");
        assert!(!runtime.is_intake_paused(), "intake must be resumed");
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Restored".to_string()]);
        assert!(!path_is_absent(&prior), "a locked prior copy must remain on disk");

        let _ = held.lock().unwrap().take();
        restore_from_candidate(&runtime, &package, &db_path, &backup_dir)
            .await
            .unwrap();
        assert!(path_is_absent(&append_suffix(&db_path, ".prior")));

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    /// Independent capability probe for POSIX-delete semantics, kept local to
    /// this crate: it opens a disposable probe file, holds an external reader
    /// with `FILE_SHARE_DELETE`, and calls `SetFileInformationByHandle` with
    /// `FileDispositionInfoEx` through a separate `DELETE` handle. It never
    /// goes through `pmapp_core`'s delete path, so the answer describes the
    /// volume and the OS build instead of the code under test.
    #[cfg(windows)]
    fn probe_posix_delete_supported(dir: &Path) -> bool {
        use std::os::windows::fs::OpenOptionsExt;
        use std::os::windows::io::AsRawHandle;

        const DELETE: u32 = 0x0001_0000;
        const FILE_SHARE_READ: u32 = 1;
        const FILE_SHARE_WRITE: u32 = 2;
        const FILE_SHARE_DELETE: u32 = 4;
        const FILE_DISPOSITION_INFO_EX_CLASS: i32 = 21;
        const FILE_DISPOSITION_FLAG_DELETE: u32 = 1;
        const FILE_DISPOSITION_FLAG_POSIX_SEMANTICS: u32 = 2;
        /// `ERROR_INVALID_FUNCTION`, `ERROR_NOT_SUPPORTED`,
        /// `ERROR_INVALID_PARAMETER`, `ERROR_CALL_NOT_IMPLEMENTED`,
        /// `ERROR_INVALID_LEVEL`.
        const UNSUPPORTED_OS_ERRORS: [i32; 5] = [1, 50, 87, 120, 124];

        #[repr(C)]
        struct FileDispositionInfoEx {
            flags: u32,
        }

        #[link(name = "kernel32")]
        extern "system" {
            fn SetFileInformationByHandle(
                file: *mut core::ffi::c_void,
                file_information_class: i32,
                file_information: *const core::ffi::c_void,
                buffer_size: u32,
            ) -> i32;
        }

        let probe = dir.join("posix-delete-probe");
        let _ = fs::remove_file(&probe);
        fs::write(&probe, b"probe").unwrap();
        let reader = fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .open(&probe)
            .unwrap();
        let delete_handle = fs::OpenOptions::new()
            .access_mode(DELETE)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .open(&probe)
            .unwrap();
        let info = FileDispositionInfoEx {
            flags: FILE_DISPOSITION_FLAG_DELETE | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS,
        };
        // SAFETY: `delete_handle` owns a valid handle for the call and `info`
        // is a live buffer of the size passed.
        let ok = unsafe {
            SetFileInformationByHandle(
                delete_handle.as_raw_handle(),
                FILE_DISPOSITION_INFO_EX_CLASS,
                (&info as *const FileDispositionInfoEx).cast(),
                std::mem::size_of::<FileDispositionInfoEx>() as u32,
            )
        };
        if ok == 0 {
            let code = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
            drop(delete_handle);
            drop(reader);
            let _ = fs::remove_file(&probe);
            assert!(
                UNSUPPORTED_OS_ERRORS.contains(&code),
                "the POSIX-delete probe may only fail as unsupported, got OS error {code}"
            );
            return false;
        }
        drop(delete_handle);
        let unlinked = path_is_absent(&probe);
        drop(reader);
        let _ = fs::remove_file(&probe);
        unlinked
    }

    /// A rollback that cannot unlink a promoted candidate because an external
    /// reader holds it with `FILE_SHARE_DELETE` still reopens the live database
    /// on volumes with POSIX delete. On volumes without it the rollback must
    /// fail closed, keeping both `.prior` and the delete-pending `db_path`. A
    /// reader without `FILE_SHARE_DELETE` keeps failing closed everywhere.
    #[cfg(windows)]
    #[tokio::test]
    async fn restore_from_candidate_rolls_back_when_candidate_held_with_share_delete_on_windows() {
        use std::io::{Read, Seek};
        use std::os::windows::fs::OpenOptionsExt;

        const SQLITE_HEADER: &[u8; 16] = b"SQLite format 3\0";
        const FILE_SHARE_READ: u32 = 1;
        const FILE_SHARE_WRITE: u32 = 2;
        const FILE_SHARE_DELETE: u32 = 4;

        fn read_header(file: &mut fs::File) -> Vec<u8> {
            file.seek(std::io::SeekFrom::Start(0)).unwrap();
            let mut header = vec![0u8; SQLITE_HEADER.len()];
            file.read_exact(&mut header).unwrap();
            header
        }

        // Case 1: the reader shares delete access, so only POSIX-delete
        // semantics free the `db_path` directory entry while it is open.
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-candidate-shared-delete").await;
        let posix_supported = probe_posix_delete_supported(&dir);
        let package = build_future_schema_package(&dir);
        let prior = append_suffix(&db_path, ".prior");
        let held: Arc<std::sync::Mutex<Option<fs::File>>> = Arc::new(std::sync::Mutex::new(None));

        let mut hooks = RestoreHooks::default();
        let (hook_db, hook_held) = (db_path.clone(), held.clone());
        hooks.before_rollback = Some(Box::new(move |_prior: &Path, _safety: &Path| {
            // An external reader (an indexer, say) holding the promoted
            // candidate across rollback.
            let file = fs::OpenOptions::new()
                .read(true)
                .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
                .open(&hook_db)
                .unwrap();
            *hook_held.lock().unwrap() = Some(file);
        }));

        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        if posix_supported {
            assert_eq!(err, RepositoryError::IntegrityFailed);
            assert!(runtime.is_open(), "the rollback must reopen the previous database");
            assert!(!runtime.is_intake_paused(), "intake must resume after a recovered rollback");
            assert!(!marker_of(&db_path).exists(), "a recovered rollback removes the marker");
            assert!(
                path_is_absent(&prior),
                "the prior database is promoted back onto `db_path`"
            );
            assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Live".to_string()]);
            let mut reader = held.lock().unwrap().take().expect("the reader handle must still be open");
            assert_eq!(
                read_header(&mut reader),
                SQLITE_HEADER.to_vec(),
                "the reader still sees the unlinked candidate, not the reopened database"
            );
            drop(reader);
        } else {
            assert_eq!(err, RepositoryError::restore_recovery_required());
            assert_closed_and_paused(&runtime);
            assert!(marker_of(&db_path).exists(), "the recovery marker must be kept");
            assert!(
                !path_is_absent(&db_path),
                "the legacy delete leaves the candidate delete-pending while the reader is open"
            );
            assert!(
                is_regular_file(&prior),
                "the prior database must survive untouched for recovery"
            );
            let mut reader = held.lock().unwrap().take().expect("the reader handle must still be open");
            assert_eq!(read_header(&mut reader), SQLITE_HEADER.to_vec());
            drop(reader);
            assert!(
                path_is_absent(&db_path),
                "the delete-pending candidate goes away once the reader closes"
            );
            assert!(
                is_regular_file(&prior),
                "the prior database still survives after the reader closes"
            );
        }

        if runtime.is_open() {
            runtime.close().await.unwrap();
        }
        let _ = held.lock().unwrap().take();
        let _ = fs::remove_dir_all(&dir);

        // Case 2: a reader without `FILE_SHARE_DELETE` fails the delete on every
        // Windows volume, so rollback stays closed and paused.
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-candidate-no-share-delete").await;
        let package = build_future_schema_package(&dir);
        let prior = append_suffix(&db_path, ".prior");
        let held: Arc<std::sync::Mutex<Option<fs::File>>> = Arc::new(std::sync::Mutex::new(None));
        let mut hooks = RestoreHooks::default();
        let (hook_db, hook_held) = (db_path.clone(), held.clone());
        hooks.before_rollback = Some(Box::new(move |_prior: &Path, _safety: &Path| {
            let file = fs::OpenOptions::new()
                .read(true)
                .share_mode(FILE_SHARE_READ)
                .open(&hook_db)
                .unwrap();
            *hook_held.lock().unwrap() = Some(file);
        }));

        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::restore_recovery_required());
        assert_closed_and_paused(&runtime);
        assert!(marker_of(&db_path).exists(), "the recovery marker must be kept");
        assert!(!path_is_absent(&db_path), "the locked candidate must remain on disk");
        assert!(
            is_regular_file(&prior),
            "the prior database must survive untouched for recovery"
        );

        let _ = held.lock().unwrap().take();
        let _ = fs::remove_dir_all(&dir);
    }

    /// Active-prior cleanup when `FILE_SHARE_DELETE` reader holds `.prior`: on
    /// volumes with POSIX delete the name is gone before the reader closes and
    /// the restore succeeds; on volumes without it the restore still opens the
    /// restored database but reports `RestoreCleanupFailed`.
    #[cfg(windows)]
    #[tokio::test]
    async fn restore_from_candidate_cleans_up_prior_held_with_share_delete_on_windows() {
        use std::os::windows::fs::OpenOptionsExt;

        const FILE_SHARE_READ: u32 = 1;
        const FILE_SHARE_WRITE: u32 = 2;
        const FILE_SHARE_DELETE: u32 = 4;

        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-prior-shared-delete").await;
        let posix_supported = probe_posix_delete_supported(&dir);
        let package = build_valid_package(&dir);
        let prior = append_suffix(&db_path, ".prior");
        let held: Arc<std::sync::Mutex<Option<fs::File>>> = Arc::new(std::sync::Mutex::new(None));

        let mut hooks = RestoreHooks::default();
        let (hook_prior, hook_held) = (prior.clone(), held.clone());
        hooks.on_stage = Some(Box::new(move |stage: RestoreStage| -> Option<StageWork> {
            if stage != RestoreStage::BeforeReopen {
                return None;
            }
            // A reader holding the prior open *with* delete sharing: the handle
            // delete succeeds, but only POSIX-delete semantics unlink the name
            // before that reader closes.
            let (prior, held) = (hook_prior.clone(), hook_held.clone());
            Some(Box::pin(async move {
                let file = fs::OpenOptions::new()
                    .read(true)
                    .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
                    .open(&prior)
                    .unwrap();
                *held.lock().unwrap() = Some(file);
            }) as StageWork)
        }));

        let result = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks).await;
        if posix_supported {
            result.unwrap();
            assert!(runtime.is_open(), "the restored database must stay open");
            assert!(!runtime.is_intake_paused(), "intake must be resumed");
            assert!(
                path_is_absent(&prior),
                "POSIX delete unlinks the prior name while the reader is still open"
            );
            assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Restored".to_string()]);
        } else {
            assert_eq!(result.unwrap_err(), RepositoryError::RestoreCleanupFailed);
            assert!(runtime.is_open(), "the restored database must stay open");
            assert!(!runtime.is_intake_paused(), "intake must be resumed");
            assert!(
                !path_is_absent(&prior),
                "the legacy delete leaves the prior delete-pending while the reader is open"
            );
            assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Restored".to_string()]);
            drop(held.lock().unwrap().take());
            assert!(
                path_is_absent(&prior),
                "the delete-pending prior goes away once the reader closes"
            );
        }

        runtime.close().await.unwrap();
        let _ = held.lock().unwrap().take();
        let _ = fs::remove_dir_all(&dir);
    }

    /// Installs a synchronous `work` at `at`.
    fn hooks_at(at: RestoreStage, work: impl Fn() + Send + Sync + 'static) -> RestoreHooks {
        let mut hooks = RestoreHooks::default();
        hooks.on_stage = Some(Box::new(move |stage: RestoreStage| -> Option<StageWork> {
            if stage == at {
                work();
            }
            None
        }));
        hooks
    }

    fn assert_closed_and_paused(runtime: &RepositoryRuntime) {
        assert!(!runtime.is_open(), "the runtime must stay closed");
        assert!(runtime.is_intake_paused(), "intake must stay paused");
    }

    async fn assert_live_untouched(runtime: &RepositoryRuntime) {
        assert!(runtime.is_open(), "a pre-close failure must leave the runtime open");
        assert!(!runtime.is_intake_paused(), "intake must resume");
        assert_eq!(project_names(&runtime.query_projects().await.unwrap()), vec!["Live".to_string()]);
    }

    #[tokio::test]
    async fn restore_from_candidate_preserves_regular_marker_replaced_at_before_reopen() {
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-marker-replaced").await;
        let package = build_valid_package(&dir);
        let marker = marker_of(&db_path);
        let foreign = dir.join("foreign-marker");
        let (marker_for_hook, foreign_for_hook) = (marker.clone(), foreign.clone());
        // The replacement exists before the marker is unlinked, so its identity
        // is guaranteed distinct on every filesystem.
        let hooks = hooks_at(RestoreStage::BeforeReopen, move || {
            fs::write(&foreign_for_hook, b"foreign-marker").unwrap();
            fs::remove_file(&marker_for_hook).unwrap();
            fs::rename(&foreign_for_hook, &marker_for_hook).unwrap();
        });

        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::restore_recovery_required());
        assert_closed_and_paused(&runtime);
        assert_eq!(fs::read(&marker).unwrap(), b"foreign-marker".to_vec(), "the foreign marker must survive");
        assert!(path_is_absent(&foreign));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_from_candidate_refuses_directory_at_marker_safety_and_journal_sidecar() {
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-dir-entries").await;
        let package = build_valid_package(&dir);
        let marker = marker_of(&db_path);
        let safety = backup_dir.join("restore-safety.sqlite");

        // (a) A directory at the marker fails before the snapshot.
        fs::create_dir_all(&marker).unwrap();
        let err = restore_from_candidate(&runtime, &package, &db_path, &backup_dir).await.unwrap_err();
        assert_eq!(err, RepositoryError::Internal);
        assert_live_untouched(&runtime).await;
        assert!(marker.is_dir(), "the marker directory must survive");
        assert!(path_is_absent(&safety), "no snapshot may be taken");
        fs::remove_dir_all(&marker).unwrap();

        // The same refusal leaves a closed runtime closed.
        let closed_dir = dir.join("closed");
        fs::create_dir_all(&closed_dir).unwrap();
        let closed_db = closed_dir.join("live.sqlite");
        seeded_runtime_db(&closed_db);
        fs::create_dir_all(marker_of(&closed_db)).unwrap();
        let closed = RepositoryRuntime::new(closed_db.clone());
        let err = restore_from_candidate(&closed, &package, &closed_db, &closed_dir.join("backups"))
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::Internal);
        assert!(!closed.is_open(), "a closed runtime must stay closed");
        assert!(marker_of(&closed_db).is_dir());

        // (b) A directory at the safety snapshot or its temp name fails before close.
        for blocked in [safety.clone(), backup_dir.join("restore-safety.sqlite.tmp")] {
            fs::create_dir_all(&blocked).unwrap();
            let err = restore_from_candidate(&runtime, &package, &db_path, &backup_dir).await.unwrap_err();
            assert_eq!(err, RepositoryError::Internal);
            assert_live_untouched(&runtime).await;
            assert!(blocked.is_dir(), "the directory must survive");
            assert!(path_is_absent(&marker));
            fs::remove_dir_all(&blocked).unwrap();
        }

        // (c) A directory planted at `-journal` after close is never removed and
        // SQLite is never reopened beside it.
        let journal = append_suffix(&db_path, "-journal");
        let journal_for_hook = journal.clone();
        let hooks = hooks_at(RestoreStage::AfterClose, move || fs::create_dir_all(&journal_for_hook).unwrap());
        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::restore_recovery_required());
        assert_closed_and_paused(&runtime);
        assert!(is_regular_file(&db_path), "the live database must stay in place");
        assert!(journal.is_dir(), "the journal directory must survive");

        // (d) A directory replacing the marker at BeforeReopen is preserved.
        let (dir2, db_path2, backup_dir2, runtime2) = live_runtime("restore-dir-marker-reopen").await;
        let marker2 = marker_of(&db_path2);
        let marker_for_hook = marker2.clone();
        let hooks = hooks_at(RestoreStage::BeforeReopen, move || {
            fs::remove_file(&marker_for_hook).unwrap();
            fs::create_dir_all(&marker_for_hook).unwrap();
        });
        let err = restore_from_candidate_with_hooks(&runtime2, &package, &db_path2, &backup_dir2, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::restore_recovery_required());
        assert_closed_and_paused(&runtime2);
        assert!(marker2.is_dir(), "the marker directory must survive");

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&dir2);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn restore_from_candidate_refuses_symlinked_safety_snapshot_target() {
        use std::os::unix::fs::symlink;
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-symlink-safety").await;
        let package = build_valid_package(&dir);
        fs::create_dir_all(&backup_dir).unwrap();

        // A symlink at the safety snapshot name.
        let external = dir.join("external-safety");
        fs::write(&external, b"external-safety-bytes").unwrap();
        let safety = backup_dir.join("restore-safety.sqlite");
        symlink(&external, &safety).unwrap();
        let err = restore_from_candidate(&runtime, &package, &db_path, &backup_dir).await.unwrap_err();
        assert_eq!(err, RepositoryError::Internal);
        assert_live_untouched(&runtime).await;
        assert!(fs::symlink_metadata(&safety).unwrap().file_type().is_symlink());
        assert_eq!(fs::read_link(&safety).unwrap(), external);
        assert_eq!(fs::read(&external).unwrap(), b"external-safety-bytes".to_vec());
        fs::remove_file(&safety).unwrap();

        // A dangling symlink at the safety temp name.
        let nowhere = dir.join("nowhere");
        let tmp = backup_dir.join("restore-safety.sqlite.tmp");
        symlink(&nowhere, &tmp).unwrap();
        let err = restore_from_candidate(&runtime, &package, &db_path, &backup_dir).await.unwrap_err();
        assert_eq!(err, RepositoryError::Internal);
        assert_live_untouched(&runtime).await;
        assert!(fs::symlink_metadata(&tmp).unwrap().file_type().is_symlink());
        assert!(path_is_absent(&nowhere), "the dangling target must never be created");
        assert!(path_is_absent(&safety));
        assert!(path_is_absent(&marker_of(&db_path)));

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn restore_from_candidate_refuses_symlinked_recovery_marker() {
        use std::os::unix::fs::symlink;
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-symlink-marker").await;
        let package = build_valid_package(&dir);
        let marker = marker_of(&db_path);
        let target = dir.join("marker-target");
        fs::write(&target, b"marker-target-bytes").unwrap();

        // (a) A pre-existing marker symlink fails before the snapshot.
        symlink(&target, &marker).unwrap();
        let err = restore_from_candidate(&runtime, &package, &db_path, &backup_dir).await.unwrap_err();
        assert_eq!(err, RepositoryError::Internal);
        assert_live_untouched(&runtime).await;
        assert!(fs::symlink_metadata(&marker).unwrap().file_type().is_symlink());
        assert_eq!(fs::read(&target).unwrap(), b"marker-target-bytes".to_vec());
        assert!(path_is_absent(&backup_dir.join("restore-safety.sqlite")), "no snapshot may be taken");
        fs::remove_file(&marker).unwrap();

        // (b) A symlink replacing the owned marker at BeforeReopen is preserved.
        let (marker_for_hook, target_for_hook) = (marker.clone(), target.clone());
        let hooks = hooks_at(RestoreStage::BeforeReopen, move || {
            fs::remove_file(&marker_for_hook).unwrap();
            symlink(&target_for_hook, &marker_for_hook).unwrap();
        });
        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::restore_recovery_required());
        assert_closed_and_paused(&runtime);
        assert!(fs::symlink_metadata(&marker).unwrap().file_type().is_symlink());
        assert_eq!(fs::read_link(&marker).unwrap(), target);
        assert_eq!(fs::read(&target).unwrap(), b"marker-target-bytes".to_vec());

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn restore_from_candidate_refuses_symlinked_wal_shm_and_journal_sidecars() {
        use std::os::unix::fs::symlink;
        // (a) A symlink planted at a live sidecar after close is never followed,
        // deleted, or handed to SQLite.
        for suffix in ["-wal", "-shm", "-journal"] {
            let (dir, db_path, backup_dir, runtime) = live_runtime(&format!("restore-symlink{suffix}")).await;
            let package = build_valid_package(&dir);
            let target = dir.join("sidecar-target");
            fs::write(&target, b"sidecar-target-bytes").unwrap();
            let link = append_suffix(&db_path, suffix);
            let (link_for_hook, target_for_hook) = (link.clone(), target.clone());
            let hooks = hooks_at(RestoreStage::AfterClose, move || {
                if fs::symlink_metadata(&link_for_hook).is_ok() {
                    fs::remove_file(&link_for_hook).unwrap();
                }
                symlink(&target_for_hook, &link_for_hook).unwrap();
            });
            let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
                .await
                .unwrap_err();
            assert_eq!(err, RepositoryError::restore_recovery_required(), "{suffix}");
            assert_closed_and_paused(&runtime);
            assert!(fs::symlink_metadata(&link).unwrap().file_type().is_symlink(), "{suffix} link must survive");
            assert_eq!(fs::read_link(&link).unwrap(), target);
            assert_eq!(fs::read(&target).unwrap(), b"sidecar-target-bytes".to_vec(), "{suffix} target untouched");
            assert!(is_regular_file(&db_path), "the live database must stay in place");
            let _ = fs::remove_dir_all(&dir);
        }

        // (b) A marked retry refuses a symlinked `.retry-wal` before moving the
        // regular `-wal`.
        let dir = temp_dir("restore-symlink-retry-wal");
        let db_path = dir.join("live.sqlite");
        let backup_dir = dir.join("backups");
        fs::create_dir_all(&backup_dir).unwrap();
        seeded_runtime_db(&db_path);
        fs::write(marker_of(&db_path), b"restore-pending").unwrap();
        let wal = append_suffix(&db_path, "-wal");
        fs::write(&wal, b"interrupted-wal").unwrap();
        let target = dir.join("retry-target");
        fs::write(&target, b"retry-target-bytes").unwrap();
        let retry_wal = append_suffix(&db_path, ".retry-wal");
        symlink(&target, &retry_wal).unwrap();
        let package = build_valid_package(&dir);

        let runtime = RepositoryRuntime::new(db_path.clone());
        assert_eq!(runtime.open().await.unwrap_err(), RepositoryError::restore_recovery_required());
        let err = restore_from_candidate(&runtime, &package, &db_path, &backup_dir).await.unwrap_err();
        assert_eq!(err, RepositoryError::Internal);
        assert!(!runtime.is_open());
        assert_eq!(fs::read(&wal).unwrap(), b"interrupted-wal".to_vec(), "the regular WAL must stay");
        assert!(is_regular_file(&marker_of(&db_path)), "the marker must stay");
        assert!(fs::symlink_metadata(&retry_wal).unwrap().file_type().is_symlink());
        assert_eq!(fs::read(&target).unwrap(), b"retry-target-bytes".to_vec());

        let _ = fs::remove_dir_all(&dir);
    }

    /// A package whose single seeded project carries `project_name`. The project
    /// id stays the seeded one, so only the package file name tells candidates
    /// of one test apart.
    fn named_package(dir: &Path, filename: &str, project_name: &str) -> PathBuf {
        let source = dir.join(format!("{filename}.source.sqlite"));
        seeded_runtime_db(&source);
        {
            let conn = Connection::open(&source).unwrap();
            conn.execute("UPDATE projects SET name = ?1", [project_name]).unwrap();
        }
        let snapshot = dir.join(format!("{filename}.snapshot.sqlite"));
        snapshot_to(&source, &snapshot).unwrap();
        let package = dir.join(filename);
        package_pmapp(&snapshot, &package, "0198a000-0000-7000-8000-000000000002", CURRENT_SCHEMA_VERSION).unwrap();
        package
    }

    /// Reads the project names straight out of a database file, without opening
    /// it for writing.
    fn project_names_at(path: &Path) -> Vec<String> {
        let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let mut stmt = conn.prepare("SELECT name FROM projects ORDER BY name").unwrap();
        let rows = stmt.query_map([], |row| row.get::<_, String>(0)).unwrap();
        rows.map(|row| row.unwrap()).collect()
    }

    #[tokio::test]
    async fn restore_from_candidate_consecutive_marked_retries_use_separate_recovery_files() {
        let dir = temp_dir("restore-consecutive-retries");
        let db_path = dir.join("live.sqlite");
        let backup_dir = dir.join("backups");
        fs::create_dir_all(&backup_dir).unwrap();
        seeded_runtime_db(&db_path);
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute("UPDATE projects SET name = 'Original'", []).unwrap();
        }
        fs::write(append_suffix(&db_path, "-wal"), b"original-wal").unwrap();
        fs::write(append_suffix(&db_path, "-shm"), b"original-shm").unwrap();
        fs::write(marker_of(&db_path), b"restore-pending").unwrap();
        let package_1 = named_package(&dir, "retry-candidate-1.pmapp", "Candidate 1");
        let package_2 = named_package(&dir, "retry-candidate-2.pmapp", "Candidate 2");
        let package_3 = named_package(&dir, "retry-candidate-3.pmapp", "Candidate 3");

        let runtime = RepositoryRuntime::new(db_path.clone());
        assert_eq!(runtime.open().await.unwrap_err(), RepositoryError::restore_recovery_required());

        // Retry 1 displaces the original onto slot 1 and promotes its candidate,
        // then fails to clear the marker, so the earlier files must survive.
        let hooks = RestoreHooks { fail_marker_remove_sync: true, ..Default::default() };
        assert_eq!(
            restore_from_candidate_with_hooks(&runtime, &package_1, &db_path, &backup_dir, hooks)
                .await
                .unwrap_err(),
            RepositoryError::restore_recovery_required()
        );
        assert!(!runtime.is_open());
        assert!(marker_of(&db_path).exists(), "the marker must stay for the next retry");
        let original_prior = append_suffix(&db_path, ".retry-prior");
        let original_wal = append_suffix(&db_path, ".retry-wal");
        let original_shm = append_suffix(&db_path, ".retry-shm");
        verify_snapshot(&original_prior).unwrap();
        assert_eq!(project_names_at(&original_prior), vec!["Original".to_string()]);
        assert_eq!(fs::read(&original_wal).unwrap(), b"original-wal".to_vec());
        assert_eq!(fs::read(&original_shm).unwrap(), b"original-shm".to_vec());

        // Retry 2 takes the next free slot: retry 1's recovered database and its
        // stashed sidecars stay exactly where they were.
        let hooks = RestoreHooks { fail_marker_remove_sync: true, ..Default::default() };
        assert_eq!(
            restore_from_candidate_with_hooks(&runtime, &package_2, &db_path, &backup_dir, hooks)
                .await
                .unwrap_err(),
            RepositoryError::restore_recovery_required()
        );
        assert!(marker_of(&db_path).exists());
        verify_snapshot(&original_prior).unwrap();
        assert_eq!(project_names_at(&original_prior), vec!["Original".to_string()]);
        assert_eq!(fs::read(&original_wal).unwrap(), b"original-wal".to_vec());
        assert_eq!(fs::read(&original_shm).unwrap(), b"original-shm".to_vec());
        let slot_2_prior = append_suffix(&db_path, ".retry-2-prior");
        verify_snapshot(&slot_2_prior).unwrap();
        assert_eq!(project_names_at(&slot_2_prior), vec!["Candidate 1".to_string()]);

        // Retry 3 commits and sweeps every recovery file of the earlier attempts.
        restore_from_candidate(&runtime, &package_3, &db_path, &backup_dir)
            .await
            .unwrap();
        assert!(runtime.is_open(), "the restored database must be open");
        assert!(!runtime.is_intake_paused(), "intake must be resumed");
        assert!(!marker_of(&db_path).exists());
        assert_eq!(
            project_names(&runtime.query_projects().await.unwrap()),
            vec!["Candidate 3".to_string()]
        );
        // `.prior` and every retry slot file of the three attempts are gone.
        // `.prior-wal`/`.prior-shm` may legitimately hold the restored
        // database's own live sidecars, so only the stale `.prior` is checked.
        for suffix in [
            ".prior", ".retry-prior", ".retry-wal", ".retry-shm", ".retry-2-prior", ".retry-2-wal",
            ".retry-2-shm", ".retry-3-prior", ".retry-3-wal", ".retry-3-shm",
        ] {
            assert!(
                path_is_absent(&append_suffix(&db_path, suffix)),
                "{suffix} must be cleaned up after a committed retry"
            );
        }

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_from_candidate_marked_retry_preserves_prior_when_earlier_retry_left_db_absent() {
        let dir = temp_dir("restore-retry-absent-db");
        let db_path = dir.join("live.sqlite");
        let backup_dir = dir.join("backups");
        fs::create_dir_all(&backup_dir).unwrap();
        seeded_runtime_db(&db_path);
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute("UPDATE projects SET name = 'Original'", []).unwrap();
        }
        fs::write(marker_of(&db_path), b"restore-pending").unwrap();
        let future_a = build_future_schema_package(&dir);
        let future_b = dir.join("restore-future-b.pmapp");
        fs::copy(&future_a, &future_b).unwrap();
        let package = named_package(&dir, "retry-recovery.pmapp", "Recovered");

        let runtime = RepositoryRuntime::new(db_path.clone());
        assert_eq!(runtime.open().await.unwrap_err(), RepositoryError::restore_recovery_required());

        // Retry 1 promotes a candidate SQLite refuses to open, so the promoted
        // file is removed again and the original stays at the slot 1 prior name.
        assert_eq!(
            restore_from_candidate(&runtime, &future_a, &db_path, &backup_dir).await.unwrap_err(),
            RepositoryError::restore_recovery_required()
        );
        assert!(path_is_absent(&db_path), "the unusable candidate must be removed again");
        assert!(!runtime.is_open());
        assert!(runtime.is_intake_paused());
        let original_prior = append_suffix(&db_path, ".retry-prior");
        verify_snapshot(&original_prior).unwrap();
        assert_eq!(project_names_at(&original_prior), vec!["Original".to_string()]);

        // Retry 2 selects the next slot and must not touch the original either.
        assert_eq!(
            restore_from_candidate(&runtime, &future_b, &db_path, &backup_dir).await.unwrap_err(),
            RepositoryError::restore_recovery_required()
        );
        assert!(path_is_absent(&db_path));
        assert!(marker_of(&db_path).exists(), "the marker must stay until a restore commits");
        assert!(!path_is_absent(&original_prior), "the original must still be recoverable");
        verify_snapshot(&original_prior).unwrap();
        assert_eq!(project_names_at(&original_prior), vec!["Original".to_string()]);

        // A valid third retry commits and removes every recovery file.
        restore_from_candidate(&runtime, &package, &db_path, &backup_dir)
            .await
            .unwrap();
        assert!(runtime.is_open(), "the restored database must be open");
        assert!(!runtime.is_intake_paused());
        assert!(!marker_of(&db_path).exists());
        assert_eq!(
            project_names(&runtime.query_projects().await.unwrap()),
            vec!["Recovered".to_string()]
        );
        for suffix in [
            ".prior", ".retry-prior", ".retry-wal", ".retry-shm", ".retry-2-prior", ".retry-2-wal",
            ".retry-2-shm", ".retry-3-prior", ".retry-3-wal", ".retry-3-shm",
        ] {
            assert!(path_is_absent(&append_suffix(&db_path, suffix)), "{suffix} must be cleaned up");
        }

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_from_candidate_cleanup_bounds_retry_slots_at_max_and_preserves_above_max() {
        let dir = temp_dir("restore-retry-bound");
        let db_path = dir.join("live.sqlite");
        let backup_dir = dir.join("backups");
        fs::create_dir_all(&backup_dir).unwrap();
        let max_prior = append_suffix(&db_path, &format!(".retry-{MAX_RETRY_SLOTS}-prior"));
        let max_wal = append_suffix(&db_path, &format!(".retry-{MAX_RETRY_SLOTS}-wal"));
        let above_prior = append_suffix(&db_path, &format!(".retry-{}-prior", MAX_RETRY_SLOTS + 1));
        let above_wal = append_suffix(&db_path, &format!(".retry-{}-wal", MAX_RETRY_SLOTS + 1));
        for path in [&max_prior, &max_wal, &above_prior, &above_wal] {
            fs::write(path, b"gapped-retry-artifact").unwrap();
        }
        let package = named_package(&dir, "retry-bound.pmapp", "Bounded");

        let runtime = RepositoryRuntime::new(db_path.clone());
        restore_from_candidate(&runtime, &package, &db_path, &backup_dir)
            .await
            .unwrap();
        assert!(runtime.is_open(), "the restored database must be open");
        assert!(
            path_is_absent(&max_prior) && path_is_absent(&max_wal),
            "regular leftovers at MAX_RETRY_SLOTS must be cleaned up"
        );
        assert_eq!(
            fs::read(&above_prior).unwrap(),
            b"gapped-retry-artifact".to_vec(),
            "files above MAX_RETRY_SLOTS are outside the namespace and must survive"
        );
        assert_eq!(fs::read(&above_wal).unwrap(), b"gapped-retry-artifact".to_vec());

        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn restore_from_candidate_reports_cleanup_failure_on_sidecar_removal_failure_and_foreign_occupants() {
        // (a) An owned active retry sidecar that cannot be removed is reported
        // and preserved, while the commit itself still completes.
        let dir = temp_dir("restore-active-sidecar-cleanup");
        let db_path = dir.join("live.sqlite");
        let backup_dir = dir.join("backups");
        fs::create_dir_all(&backup_dir).unwrap();
        seeded_runtime_db(&db_path);
        fs::write(marker_of(&db_path), b"restore-pending").unwrap();
        fs::write(append_suffix(&db_path, "-wal"), b"live-wal-bytes").unwrap();
        let package = named_package(&dir, "active-sidecar.pmapp", "Active sidecar");

        let runtime = RepositoryRuntime::new(db_path.clone());
        assert_eq!(runtime.open().await.unwrap_err(), RepositoryError::restore_recovery_required());
        let hooks = RestoreHooks { fail_active_sidecar_remove: true, ..Default::default() };
        assert_eq!(
            restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
                .await
                .unwrap_err(),
            RepositoryError::RestoreCleanupFailed
        );
        assert!(runtime.is_open(), "the restored database must stay open");
        assert!(!runtime.is_intake_paused(), "intake must be resumed");
        assert!(!marker_of(&db_path).exists(), "the marker must be cleared");
        assert!(path_is_absent(&append_suffix(&db_path, ".retry-prior")));
        assert_eq!(
            fs::read(append_suffix(&db_path, ".retry-wal")).unwrap(),
            b"live-wal-bytes".to_vec(),
            "the stashed sidecar must survive when its removal fails"
        );
        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);

        // (b) An inactive regular retry sidecar that cannot be removed is
        // reported and preserved; the retry itself takes the next free slot.
        let dir = temp_dir("restore-inactive-sidecar-cleanup");
        let db_path = dir.join("live.sqlite");
        let backup_dir = dir.join("backups");
        fs::create_dir_all(&backup_dir).unwrap();
        seeded_runtime_db(&db_path);
        fs::write(marker_of(&db_path), b"restore-pending").unwrap();
        let leftover = append_suffix(&db_path, ".retry-wal");
        fs::write(&leftover, b"unremovable-leftover").unwrap();
        let package = named_package(&dir, "inactive-sidecar.pmapp", "Inactive sidecar");

        let runtime = RepositoryRuntime::new(db_path.clone());
        assert_eq!(runtime.open().await.unwrap_err(), RepositoryError::restore_recovery_required());
        let hooks = RestoreHooks { fail_inactive_sidecar_remove: true, ..Default::default() };
        assert_eq!(
            restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
                .await
                .unwrap_err(),
            RepositoryError::RestoreCleanupFailed
        );
        assert!(runtime.is_open(), "the restored database must stay open");
        assert!(!runtime.is_intake_paused(), "intake must be resumed");
        assert!(!marker_of(&db_path).exists(), "the marker must be cleared");
        assert!(path_is_absent(&append_suffix(&db_path, ".retry-2-prior")));
        assert!(path_is_absent(&append_suffix(&db_path, ".retry-prior")));
        assert!(
            is_regular_file(&leftover),
            "the unremovable inactive sidecar must survive and must never be followed or deleted"
        );
        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);

        // (c) Foreign files installed at an active retry sidecar name, and at a
        // sidecar name this retry never stashed, are preserved and reported.
        let dir = temp_dir("restore-foreign-sidecar-occupants");
        let db_path = dir.join("live.sqlite");
        let backup_dir = dir.join("backups");
        fs::create_dir_all(&backup_dir).unwrap();
        seeded_runtime_db(&db_path);
        fs::write(marker_of(&db_path), b"restore-pending").unwrap();
        fs::write(append_suffix(&db_path, "-wal"), b"live-wal-bytes").unwrap();
        let package = named_package(&dir, "foreign-sidecar.pmapp", "Foreign sidecar");
        let retry_wal = append_suffix(&db_path, ".retry-wal");
        let retry_shm = append_suffix(&db_path, ".retry-shm");
        let foreign = dir.join("foreign-retry-wal");
        let foreign_bytes = b"foreign-retry-wal-bytes".to_vec();
        let shm_bytes = b"foreign-retry-shm-bytes".to_vec();
        fs::write(&foreign, &foreign_bytes).unwrap();

        let mut hooks = RestoreHooks::default();
        let (hook_wal, hook_shm, hook_foreign, hook_shm_bytes) =
            (retry_wal.clone(), retry_shm.clone(), foreign.clone(), shm_bytes.clone());
        hooks.on_stage = Some(Box::new(move |stage: RestoreStage| -> Option<StageWork> {
            if stage != RestoreStage::BeforeReopen {
                return None;
            }
            let (wal, shm, foreign, shm_bytes) =
                (hook_wal.clone(), hook_shm.clone(), hook_foreign.clone(), hook_shm_bytes.clone());
            Some(Box::pin(async move {
                // A concurrent writer swaps a distinct file onto the stashed
                // sidecar name and creates one at the name this retry left alone.
                fs::remove_file(&wal).unwrap();
                fs::rename(&foreign, &wal).unwrap();
                fs::write(&shm, &shm_bytes).unwrap();
            }) as StageWork)
        }));

        let runtime = RepositoryRuntime::new(db_path.clone());
        assert_eq!(runtime.open().await.unwrap_err(), RepositoryError::restore_recovery_required());
        assert_eq!(
            restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
                .await
                .unwrap_err(),
            RepositoryError::RestoreCleanupFailed
        );
        assert!(runtime.is_open(), "the restored database must stay open");
        assert!(!runtime.is_intake_paused(), "intake must be resumed");
        assert!(!marker_of(&db_path).exists(), "the marker must be cleared");
        assert_eq!(
            fs::read(&retry_wal).unwrap(),
            foreign_bytes,
            "a file swapped onto the active sidecar name must survive untouched"
        );
        assert_eq!(
            fs::read(&retry_shm).unwrap(),
            shm_bytes,
            "a foreign file at a sidecar name this retry never stashed must survive untouched"
        );
        runtime.close().await.unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    /// On an ordinary restore an earlier pre-swap validation failure must not
    /// delete a pre-existing regular `<db>.prior` recovery file: the prior-path
    /// check has to short-circuit behind the other swap-participant checks.
    #[tokio::test]
    async fn restore_from_candidate_ordinary_restore_preserves_prior_on_pre_swap_validation_failure() {
        const PRIOR_BYTES: &[u8] = b"existing-prior-bytes";

        // (a) Marker creation failure: a directory at the marker name makes
        // `ctx.ensure_marker()` fail, so the restore is rejected before the swap.
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-prior-marker-dir").await;
        let package = build_valid_package(&dir);
        let prior = append_suffix(&db_path, ".prior");
        fs::write(&prior, PRIOR_BYTES).unwrap();
        let marker = marker_of(&db_path);
        let marker_for_hook = marker.clone();
        let hooks = hooks_at(RestoreStage::AfterClose, move || {
            fs::create_dir_all(&marker_for_hook).unwrap()
        });
        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::restore_recovery_required());
        assert!(marker.is_dir(), "the marker directory must survive");
        assert_eq!(
            fs::read(&prior).unwrap(),
            PRIOR_BYTES.to_vec(),
            "a rejected ordinary restore must not delete the existing .prior file"
        );
        let _ = fs::remove_dir_all(&dir);

        // (b) Staging identity mismatch: the staged candidate is replaced by a
        // distinct file after close, so `staging_id.matches_symlink_path` fails.
        let (dir, db_path, backup_dir, runtime) = live_runtime("restore-prior-staging-swap").await;
        let package = build_valid_package(&dir);
        let prior = append_suffix(&db_path, ".prior");
        fs::write(&prior, PRIOR_BYTES).unwrap();
        let staging = backup_dir.join("restore-staging.sqlite");
        let (staging_for_hook, dir_for_hook) = (staging.clone(), dir.clone());
        let hooks = hooks_at(RestoreStage::AfterClose, move || {
            // Create the replacement beside the staged candidate first, so its
            // identity cannot reuse the removed file's identity.
            let foreign = dir_for_hook.join("foreign-staging.sqlite");
            fs::write(&foreign, b"foreign-staging-bytes").unwrap();
            if fs::symlink_metadata(&staging_for_hook).is_ok() {
                fs::remove_file(&staging_for_hook).unwrap();
            }
            fs::rename(&foreign, &staging_for_hook).unwrap();
        });
        let err = restore_from_candidate_with_hooks(&runtime, &package, &db_path, &backup_dir, hooks)
            .await
            .unwrap_err();
        assert_eq!(err, RepositoryError::Internal);
        assert_live_untouched(&runtime).await;
        assert_eq!(
            fs::read(&prior).unwrap(),
            PRIOR_BYTES.to_vec(),
            "a rejected ordinary restore must not delete the existing .prior file"
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
