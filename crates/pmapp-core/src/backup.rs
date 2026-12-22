//! SQLite snapshot boundary used by the core repository runtime (E9-FR9).
//!
//! `snapshot_to` produces a consistent snapshot of a live database via the
//! SQLite Online Backup API, verifies it with a full `integrity_check` +
//! `foreign_key_check`, and promotes it atomically. The desktop composition
//! re-exports this function and layers the `.pmapp` package/restore engine on
//! top of it (`pmapp_desktop_lib::backup`).
//!
//! Moved verbatim from the desktop `backup` module so the Tauri-free runtime
//! can take its own verified pre-migration snapshot without depending on the
//! desktop crate.
//!
//! The second half of this module holds the no-follow / no-clobber filesystem
//! primitives the restore swap is built on: path inspection via
//! `fs::symlink_metadata`, identity-pinned cleanup, `create_new` staging
//! writes, and a `hard_link` + source-unlink "rename" that never overwrites an
//! existing destination. They live here (rather than in the desktop crate) so
//! the Unix symlink/inode behaviour is compiled and tested on Linux without
//! desktop build dependencies.

use rusqlite::{Connection, OpenFlags};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use crate::protocol::errors::RepositoryError;

/// SQLite sidecar suffixes; each must be absent or a regular file.
pub const SQLITE_SIDECAR_SUFFIXES: [&str; 3] = ["-wal", "-shm", "-journal"];

/// Recovery retry: the live sidecar suffix and the stash name it is moved to.
pub const STASHED_SIDECARS: [(&str, &str); 2] = [("-wal", ".retry-wal"), ("-shm", ".retry-shm")];

/// Highest recovery retry slot a marked retry may allocate, and the bound
/// post-commit cleanup applies when it sweeps inactive retry artifacts.
pub const MAX_RETRY_SLOTS: u32 = 1024;

/// Which of the three recovery files of a retry slot a suffix names.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RetryArtifactKind {
    Prior,
    Wal,
    Shm,
}

/// The three recovery file suffixes of one restore retry. Attempt 1 keeps the
/// historical `.retry-prior` / `.retry-wal` / `.retry-shm` names; later
/// attempts use `.retry-<n>-prior` / `.retry-<n>-wal` / `.retry-<n>-shm` so an
/// earlier retry's displaced database and sidecars stay recoverable.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RetrySlotSuffixes {
    pub attempt: u32,
    pub prior: String,
    pub wal: String,
    pub shm: String,
}

impl RetrySlotSuffixes {
    /// Suffixes for `attempt`, numbered from 1.
    pub fn for_attempt(attempt: u32) -> Self {
        assert!(attempt >= 1, "retry slots are numbered from 1");
        if attempt == 1 {
            Self {
                attempt,
                prior: ".retry-prior".to_string(),
                wal: ".retry-wal".to_string(),
                shm: ".retry-shm".to_string(),
            }
        } else {
            Self {
                attempt,
                prior: format!(".retry-{attempt}-prior"),
                wal: format!(".retry-{attempt}-wal"),
                shm: format!(".retry-{attempt}-shm"),
            }
        }
    }

    /// The stash suffixes of the two SQLite sidecars, in [`STASHED_SIDECARS`] order.
    pub fn sidecar_suffixes(&self) -> [&str; 2] {
        [self.wal.as_str(), self.shm.as_str()]
    }
}

/// Parses the suffix a recovery retry file name carries after the database file
/// name. Attempt 1 is `.retry-{prior,wal,shm}`; attempts `2..=MAX_RETRY_SLOTS`
/// are `.retry-<n>-{prior,wal,shm}` with `<n>` canonical base-10 digits (no
/// leading zero, no sign). Everything else, including attempts above
/// [`MAX_RETRY_SLOTS`], is refused.
pub fn parse_retry_artifact_suffix(suffix: &str) -> Option<(u32, RetryArtifactKind)> {
    fn kind_of(name: &str) -> Option<RetryArtifactKind> {
        match name {
            "prior" => Some(RetryArtifactKind::Prior),
            "wal" => Some(RetryArtifactKind::Wal),
            "shm" => Some(RetryArtifactKind::Shm),
            _ => None,
        }
    }
    let rest = suffix.strip_prefix(".retry-")?;
    if let Some(kind) = kind_of(rest) {
        return Some((1, kind));
    }
    let (digits, name) = rest.rsplit_once('-')?;
    let kind = kind_of(name)?;
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) || digits.starts_with('0') {
        return None;
    }
    let attempt: u32 = digits.parse().ok()?;
    (2..=MAX_RETRY_SLOTS).contains(&attempt).then_some((attempt, kind))
}

/// Finds the lowest retry slot in `1..=max_attempts` whose three recovery paths
/// are all absent. Every path of every visited slot is inspected without
/// following symlinks: a non-regular entry (symlink, directory, device) or a
/// metadata error refuses the retry instead of being skipped over.
fn select_free_retry_slot_up_to(db_path: &Path, max_attempts: u32) -> Result<RetrySlotSuffixes, RepositoryError> {
    for attempt in 1..=max_attempts {
        let slot = RetrySlotSuffixes::for_attempt(attempt);
        let mut occupied = false;
        for suffix in [slot.prior.as_str(), slot.wal.as_str(), slot.shm.as_str()] {
            if inspect_optional_regular_file(&append_suffix(db_path, suffix))?.is_some() {
                occupied = true;
            }
        }
        if !occupied {
            return Ok(slot);
        }
    }
    Err(RepositoryError::Internal)
}

/// First unoccupied recovery retry slot within [`MAX_RETRY_SLOTS`].
pub fn select_free_retry_slot(db_path: &Path) -> Result<RetrySlotSuffixes, RepositoryError> {
    select_free_retry_slot_up_to(db_path, MAX_RETRY_SLOTS)
}

/// Lists the recovery retry artifact suffixes present next to `db_path`,
/// bounded to attempts `1..=MAX_RETRY_SLOTS`, sorted by suffix.
pub fn list_retry_artifact_suffixes(db_path: &Path) -> Result<Vec<(String, RetryArtifactKind)>, RepositoryError> {
    let parent = db_path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let db_name = db_path.file_name().ok_or(RepositoryError::Internal)?.as_encoded_bytes().to_vec();
    let mut found = Vec::new();
    for entry in fs::read_dir(parent).map_err(|_| RepositoryError::Internal)? {
        let entry = entry.map_err(|_| RepositoryError::Internal)?;
        let name = entry.file_name();
        let Some(suffix) = name.as_encoded_bytes().strip_prefix(&db_name[..]) else {
            continue;
        };
        let Ok(suffix) = std::str::from_utf8(suffix) else {
            continue;
        };
        if let Some((_, kind)) = parse_retry_artifact_suffix(suffix) {
            found.push((suffix.to_string(), kind));
        }
    }
    found.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(found)
}

/// `pmapp.sqlite` + `-wal` -> `pmapp.sqlite-wal` (whole file name).
pub fn append_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(suffix);
    PathBuf::from(name)
}

/// No-follow inspection: `Ok(None)` when absent, `Ok(Some(id))` for a regular
/// file, `Err(Internal)` for anything else (including a dangling symlink).
pub fn inspect_optional_regular_file(path: &Path) -> Result<Option<FileIdentity>, RepositoryError> {
    match fs::symlink_metadata(path) {
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
        Ok(meta) if meta.file_type().is_file() => FileIdentity::from_symlink_path(path)
            .map(Some)
            .ok_or(RepositoryError::Internal),
        _ => Err(RepositoryError::Internal),
    }
}

/// No-follow inspection of every SQLite sidecar of `db_path`: each entry pairs
/// the sidecar path with `None` (absent) or its regular-file identity.
fn inspect_sidecars(
    db_path: &Path,
) -> Result<[(PathBuf, Option<FileIdentity>); SQLITE_SIDECAR_SUFFIXES.len()], RepositoryError> {
    let mut sidecars = SQLITE_SIDECAR_SUFFIXES.map(|suffix| (append_suffix(db_path, suffix), None));
    for (path, id) in &mut sidecars {
        *id = inspect_optional_regular_file(path)?;
    }
    Ok(sidecars)
}

/// True when every SQLite sidecar of `db_path` is absent or a regular file.
pub fn sidecars_are_safe(db_path: &Path) -> bool {
    inspect_sidecars(db_path).is_ok()
}

/// True when any two entries name the same file, using only raw path equality
/// and [`FileIdentity::may_alias`] so no symlink is ever resolved.
fn no_follow_entries_alias(entries: &[(&Path, Option<FileIdentity>)]) -> bool {
    for (i, (a_path, a_id)) in entries.iter().enumerate() {
        for (b_path, b_id) in entries.iter().skip(i + 1) {
            if a_path == b_path {
                return true;
            }
            if matches!((a_id, b_id), (Some(a), Some(b)) if a.may_alias(b)) {
                return true;
            }
        }
    }
    false
}

/// A regular file pinned across an unlink window: on Unix an open `O_NOFOLLOW`
/// handle keeps the inode allocated so `(dev, ino)` cannot be recycled; on
/// Windows (where a handle would block deletion) only the identity is kept.
pub struct PinnedRegularFile {
    id: FileIdentity,
    #[cfg(unix)]
    _pin: fs::File,
}

impl PinnedRegularFile {
    /// Pins `path` only while it is still the regular file `expected`, without
    /// following symlinks.
    pub fn pin(path: &Path, expected: FileIdentity) -> Option<Self> {
        #[cfg(unix)]
        {
            let file = open_regular_for_read(path).ok()?;
            let opened = FileIdentity::from_file(&file)?;
            if opened != expected || !expected.matches_symlink_path(path) {
                return None;
            }
            Some(Self { id: opened, _pin: file })
        }
        #[cfg(not(unix))]
        {
            if !expected.matches_symlink_path(path) {
                return None;
            }
            Some(Self { id: expected })
        }
    }

    /// Identity of the pinned file.
    pub fn id(&self) -> &FileIdentity {
        &self.id
    }

    /// Like [`inspect_optional_regular_file`], but pins the file and reads its
    /// length and identity from one non-following handle.
    fn inspect_optional_with_len(path: &Path) -> Result<Option<(Self, u64)>, RepositoryError> {
        #[cfg(unix)]
        {
            let file = match open_regular_for_read(path) {
                Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
                Err(_) => return Err(RepositoryError::Internal),
                Ok(file) => file,
            };
            let len = file.metadata().map_err(|_| RepositoryError::Internal)?.len();
            let id = FileIdentity::from_file(&file).ok_or(RepositoryError::Internal)?;
            if !id.matches_symlink_path(path) {
                return Err(RepositoryError::Internal);
            }
            Ok(Some((Self { id, _pin: file }, len)))
        }
        #[cfg(windows)]
        {
            match fs::symlink_metadata(path) {
                Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
                Ok(meta) if meta.file_type().is_file() => {}
                _ => return Err(RepositoryError::Internal),
            }
            let file = windows_identity::open_for_identity(path, false, false)
                .map_err(|_| RepositoryError::Internal)?;
            let len = file.metadata().map_err(|_| RepositoryError::Internal)?.len();
            let id = FileIdentity::from_file(&file).ok_or(RepositoryError::Internal)?;
            drop(file);
            if !id.matches_symlink_path(path) {
                return Err(RepositoryError::Internal);
            }
            Ok(Some((Self { id }, len)))
        }
        #[cfg(not(any(unix, windows)))]
        {
            match fs::symlink_metadata(path) {
                Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
                _ => Err(RepositoryError::Internal),
            }
        }
    }

    /// [`Self::inspect_optional_with_len`] without the length.
    fn inspect_optional(path: &Path) -> Result<Option<Self>, RepositoryError> {
        Ok(Self::inspect_optional_with_len(path)?.map(|(pin, _)| pin))
    }

    /// Current length of the pinned file while `path` still names it.
    fn current_len_at(&self, path: &Path) -> Option<u64> {
        #[cfg(unix)]
        {
            self.id.matches_symlink_path(path).then(|| self._pin.metadata().ok().map(|m| m.len()))?
        }
        #[cfg(windows)]
        {
            let file = windows_identity::open_for_identity(path, false, false).ok()?;
            if FileIdentity::from_file(&file).as_ref() != Some(&self.id) {
                return None;
            }
            let len = file.metadata().ok().map(|m| m.len());
            drop(file);
            len
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = path;
            None
        }
    }
}

/// Generates a consistent snapshot of `source_path` into `dest_path` using
/// the SQLite Online Backup API, then verifies the destination with full
/// integrity checks. Writes to a `.sqlite.tmp` sibling and promotes it with a
/// no-clobber move on success. Never raw-copies an open database.
pub fn snapshot_to(source_path: &Path, dest_path: &Path) -> Result<(), RepositoryError> {
    snapshot_to_with(source_path, dest_path, |_| {}, false)
}

/// The point in [`snapshot_to_with`] a test callback runs at.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SnapshotStage {
    BeforeOpenSource,
    BeforeOpenDest,
    BeforeVerify,
    BeforePromote,
}

/// [`snapshot_to`] with an observation callback and an injectable parent-dir
/// sync failure.
fn snapshot_to_with<F: FnMut(SnapshotStage)>(
    source_path: &Path,
    dest_path: &Path,
    mut on_stage: F,
    fail_sync_parent: bool,
) -> Result<(), RepositoryError> {
    // No-follow pre-inspection of every participant before any alias test.
    let source_id = FileIdentity::from_symlink_path(source_path).ok_or(RepositoryError::Internal)?;
    // Source sidecars are only checked, never deleted.
    let source_sidecars = inspect_sidecars(source_path)?;

    let tmp_path = dest_path.with_extension("sqlite.tmp");
    let prior_path = append_suffix(dest_path, ".prior.tmp");
    let existing_dest_id = inspect_optional_regular_file(dest_path)?;
    let existing_tmp_id = inspect_optional_regular_file(&tmp_path)?;
    let tmp_sidecars = inspect_sidecars(&tmp_path)?;
    let existing_prior_id = if existing_dest_id.is_some() {
        inspect_optional_regular_file(&prior_path)?
    } else {
        None
    };

    // No-follow alias detection over the identities captured above.
    let mut entries: Vec<(&Path, Option<FileIdentity>)> = vec![
        (source_path, Some(source_id)),
        (dest_path, existing_dest_id),
        (&tmp_path, existing_tmp_id),
    ];
    entries.extend(
        source_sidecars
            .iter()
            .chain(&tmp_sidecars)
            .map(|(path, id)| (path.as_path(), *id)),
    );
    if existing_dest_id.is_some() {
        entries.push((&prior_path, existing_prior_id));
    }
    if no_follow_entries_alias(&entries) {
        return Err(RepositoryError::Internal);
    }

    // Clear only the stale regular temp artifacts observed above.
    if let Some(stale_tmp_id) = existing_tmp_id {
        if !remove_if_owned_regular_file(&tmp_path, &stale_tmp_id) || !path_is_absent(&tmp_path) {
            return Err(RepositoryError::Internal);
        }
    }
    for (sidecar, stale_id) in &tmp_sidecars {
        let Some(stale_id) = stale_id else { continue };
        if !remove_if_owned_regular_file(sidecar, stale_id) || !path_is_absent(sidecar) {
            return Err(RepositoryError::Internal);
        }
    }
    let tmp_id = write_new_synced(&tmp_path, &[])?;
    // Pin the staging file until cleanup or promotion finishes (see
    // [`PinnedRegularFile`]); it never closes while SQLite holds locks on it.
    let tmp_pin = PinnedRegularFile::pin(&tmp_path, tmp_id).ok_or_else(|| {
        remove_if_owned_regular_file(&tmp_path, &tmp_id);
        RepositoryError::Internal
    })?;

    // Backup + verify; failure removes only the temp file this call owns.
    let staged = (|| -> Result<(), RepositoryError> {
        if !source_id.matches_symlink_path(source_path)
            || !tmp_pin.id().matches_symlink_path(&tmp_path)
        {
            return Err(RepositoryError::Internal);
        }
        on_stage(SnapshotStage::BeforeOpenSource);
        {
            let source = Connection::open_with_flags(
                source_path,
                OpenFlags::SQLITE_OPEN_READ_ONLY
                    | OpenFlags::SQLITE_OPEN_NO_MUTEX
                    | OpenFlags::SQLITE_OPEN_NOFOLLOW,
            )
            .map_err(|_| RepositoryError::Internal)?;
            // Refuse a staging substitution before `dest` is ever opened.
            if !tmp_pin.id().matches_symlink_path(&tmp_path) {
                return Err(RepositoryError::Internal);
            }
            on_stage(SnapshotStage::BeforeOpenDest);
            // No `SQLITE_OPEN_CREATE`: a missing staging file must fail.
            let mut dest = Connection::open_with_flags(
                &tmp_path,
                OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
            )
            .map_err(|_| {
                if tmp_pin.id().matches_symlink_path(&tmp_path) {
                    RepositoryError::StorageFull
                } else {
                    RepositoryError::Internal
                }
            })?;
            // `SQLITE_OPEN_NOFOLLOW` accepts a hard link: re-check ownership
            // before SQLite writes a byte.
            if !tmp_pin.id().matches_symlink_path(&tmp_path) {
                return Err(RepositoryError::Internal);
            }
            let backup = rusqlite::backup::Backup::new(&source, &mut dest)
                .map_err(|_| RepositoryError::Internal)?;
            backup
                .run_to_completion(100, std::time::Duration::from_millis(10), None)
                .map_err(|_| RepositoryError::Internal)?;
        }
        if !tmp_pin.id().matches_symlink_path(&tmp_path) {
            return Err(RepositoryError::Internal);
        }
        on_stage(SnapshotStage::BeforeVerify);
        verify_snapshot(&tmp_path)?;
        if !tmp_pin.id().matches_symlink_path(&tmp_path) {
            return Err(RepositoryError::Internal);
        }
        Ok(())
    })();
    if let Err(err) = staged {
        remove_if_owned_regular_file(&tmp_path, tmp_pin.id());
        drop(tmp_pin);
        return Err(err);
    }

    // Recoverable no-clobber promotion: an existing regular destination is
    // displaced — never deleted — so it can be put back if promotion fails.
    if let Some(old_dest_id) = existing_dest_id {
        if let Some(stale_prior_id) = existing_prior_id {
            if !remove_if_owned_regular_file(&prior_path, &stale_prior_id)
                || !path_is_absent(&prior_path)
            {
                remove_if_owned_regular_file(&tmp_path, tmp_pin.id());
                return Err(RepositoryError::Internal);
            }
        }
        match rename_no_clobber(dest_path, &prior_path, Some(&old_dest_id)) {
            Ok(saved) if saved == old_dest_id && saved.matches_symlink_path(&prior_path) => {}
            _ => {
                // The displacement is uncertain: touch neither `dest_path` nor
                // `prior_path`, and drop only the temp file this call created.
                remove_if_owned_regular_file(&tmp_path, tmp_pin.id());
                return Err(RepositoryError::Internal);
            }
        }
    }

    on_stage(SnapshotStage::BeforePromote);
    let promoted = match rename_no_clobber(&tmp_path, dest_path, Some(tmp_pin.id())) {
        Ok(_) => {
            if fail_sync_parent || sync_parent_dir(dest_path).is_err() {
                // Durability is uncertain: retain `<dest>.prior.tmp` so the prior
                // snapshot is never destroyed.
                return Err(RepositoryError::Internal);
            }
            if let Some(old_dest_id) = existing_dest_id {
                remove_if_owned_regular_file(&prior_path, &old_dest_id);
                let _ = sync_parent_dir(dest_path);
            }
            Ok(())
        }
        Err(NoClobberError::LinkFailed(_)) => {
            remove_if_owned_regular_file(&tmp_path, tmp_pin.id());
            // Put the prior snapshot back only while `dest_path` is free.
            if let Some(old_dest_id) = existing_dest_id {
                if path_is_absent(dest_path) {
                    let _ = rename_no_clobber(&prior_path, dest_path, Some(&old_dest_id));
                    let _ = sync_parent_dir(dest_path);
                }
            }
            Err(RepositoryError::Internal)
        }
        // `dest_path` holds an entry of uncertain identity, and `prior_path`
        // (when present) holds the displaced prior snapshot: delete neither.
        Err(NoClobberError::SourceUnlinkFailed(_))
        | Err(NoClobberError::DestinationIdentityMismatch) => Err(RepositoryError::Internal),
    };
    drop(tmp_pin);
    promoted
}

/// Verifies a snapshot: the target must be a regular file whose SQLite sidecars
/// are absent or regular, opened read-only without following a symlink.
pub fn verify_snapshot(path: &Path) -> Result<(), RepositoryError> {
    verify_snapshot_with(path, || {})
}

/// [`verify_snapshot`] with a callback between the no-follow pre-inspection and
/// the SQLite open.
fn verify_snapshot_with<F: FnOnce()>(path: &Path, before_open: F) -> Result<(), RepositoryError> {
    // A symlink, directory, or non-regular sidecar is an integrity failure: the
    // entry is never opened, so its target is never read or written.
    if !is_regular_file(path) || !sidecars_are_safe(path) {
        return Err(RepositoryError::IntegrityFailed);
    }
    before_open();
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(|_| RepositoryError::IntegrityFailed)?;
    let integrity: String = conn
        .query_row("PRAGMA integrity_check", [], |r| r.get(0))
        .map_err(|_| RepositoryError::IntegrityFailed)?;
    if integrity != "ok" {
        return Err(RepositoryError::IntegrityFailed);
    }
    let fk_count: i64 = conn
        .prepare("PRAGMA foreign_key_check")
        .map_err(|_| RepositoryError::IntegrityFailed)?
        .query_map([], |_| Ok(()))
        .map_err(|_| RepositoryError::IntegrityFailed)?
        .count() as i64;
    if fk_count > 0 {
        return Err(RepositoryError::IntegrityFailed);
    }
    Ok(())
}

// ── Durable-write helpers ─────────────────────────────────────────────────

#[cfg(unix)]
/// Flushes the parent directory so a create/unlink is durable. Opening the
/// directory is not possible on Windows, where NTFS flushes metadata itself.
pub fn sync_parent_dir(path: &Path) -> Result<(), RepositoryError> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    fs::File::open(parent)
        .and_then(|dir| dir.sync_all())
        .map_err(|_| RepositoryError::Internal)
}

/// NTFS rejects unprivileged directory flushes; file `sync_all()` suffices.
#[cfg(not(unix))]
pub fn sync_parent_dir(_path: &Path) -> Result<(), RepositoryError> {
    Ok(())
}

// ── No-follow path inspection ─────────────────────────────────────────────
//
// Every helper below inspects paths with `fs::symlink_metadata`, which never
// follows a symlink and never reports "absent" for a metadata error other
// than `NotFound`. `Path::exists()` does neither, so a dangling symlink or an
// unreadable directory entry used to look like free space.

/// A 64-bit Windows file index (`BY_HANDLE_FILE_INFORMATION`) with the 32-bit
/// volume serial number that scopes it.
#[cfg(any(windows, test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Windows64Identity {
    volume: u32,
    file_index: u64,
}

/// Platform-specific file identity. The tag is significant: a 128-bit Windows
/// file id and a 64-bit file index are different representations, so
/// `PartialEq` stays strict and cross-representation matching happens only in
/// [`FileIdentity::may_alias`].
#[derive(Debug, Clone, Copy, Eq)]
enum FileIdentityKind {
    #[cfg(unix)]
    Unix { dev: u64, ino: u64 },
    #[cfg(any(windows, test))]
    Windows128 {
        volume: u64,
        file_id: u128,
        /// Optional 64-bit identity read from the same handle, used only by
        /// `FileIdentity::may_alias` to bridge asymmetric fallback.
        fallback64: Option<Windows64Identity>,
    },
    #[cfg(any(windows, test))]
    Windows64(Windows64Identity),
    #[cfg(not(any(unix, windows)))]
    #[allow(dead_code)]
    Unsupported(std::convert::Infallible),
}

impl PartialEq for FileIdentityKind {
    /// Strict tagged equality for ownership checks (`==`,
    /// `matches_symlink_path`, `remove_if_owned_regular_file`,
    /// `rename_no_clobber`): a 128-bit file id and a 64-bit file index never
    /// compare equal here.
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            #[cfg(unix)]
            (Self::Unix { dev: dev_a, ino: ino_a }, Self::Unix { dev: dev_b, ino: ino_b }) => {
                dev_a == dev_b && ino_a == ino_b
            }
            // `fallback64` is deliberately ignored: it only helps `may_alias`
            // bridge asymmetric fallback, it is not part of the identity.
            #[cfg(any(windows, test))]
            (
                Self::Windows128 { volume: volume_a, file_id: file_id_a, .. },
                Self::Windows128 { volume: volume_b, file_id: file_id_b, .. },
            ) => volume_a == volume_b && file_id_a == file_id_b,
            #[cfg(any(windows, test))]
            (Self::Windows64(id_a), Self::Windows64(id_b)) => id_a == id_b,
            #[cfg(not(any(unix, windows)))]
            (Self::Unsupported(infallible), _) => match *infallible {},
            #[allow(unreachable_patterns)]
            _ => false,
        }
    }
}

/// Identity of a regular file, pinned to the underlying file rather than its
/// name: `(dev, ino)` on Unix and `(volume serial number, file id)` on Windows.
/// Two names share an identity only when they are hard links to the same file,
/// so a file swapped in under a checked name never matches. Platforms with
/// neither a Unix inode nor a Windows file id report no identity at all.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FileIdentity {
    kind: FileIdentityKind,
}

impl FileIdentity {
    /// Identity of `path` without following symlinks: `None` unless `path`
    /// itself is a regular file (never a symlink, junction, or directory).
    pub fn from_symlink_path(path: &Path) -> Option<Self> {
        let meta = fs::symlink_metadata(path).ok()?;
        if !meta.file_type().is_file() {
            return None;
        }
        Self::query_path(path, &meta, false)
    }

    /// Identity of the regular file `path` resolves to, following symlinks.
    fn from_followed_path(path: &Path) -> Option<Self> {
        let meta = fs::metadata(path).ok()?;
        if !meta.file_type().is_file() {
            return None;
        }
        Self::query_path(path, &meta, true)
    }

    /// Identity of an already-open regular file.
    pub fn from_file(file: &fs::File) -> Option<Self> {
        let meta = file.metadata().ok()?;
        if !meta.file_type().is_file() {
            return None;
        }
        Self::query_file(file, &meta)
    }

    /// True only while `path` still names this same regular file.
    pub fn matches_symlink_path(&self, path: &Path) -> bool {
        Self::from_symlink_path(path).as_ref() == Some(self)
    }

    /// Cross-representation alias test, used only by [`paths_alias`]: strict
    /// equality first, then a bridge across asymmetric Windows fallback where
    /// one handle reported a 128-bit file id and another handle to the same
    /// file fell back to the 64-bit index. Only verified common identifiers
    /// bridge the pair — a `fallback64` captured from the same handle, or an
    /// embedded 64-bit NTFS file index scoped by the same 32-bit volume
    /// serial — so unrelated same-volume files (notably ReFS ids with no
    /// captured `fallback64`) never compare as aliases.
    pub fn may_alias(&self, other: &Self) -> bool {
        if self == other {
            return true;
        }
        #[cfg(any(windows, test))]
        if let Some(aliases) = windows_128_aliases_64(&self.kind, &other.kind) {
            return aliases;
        }
        false
    }

    #[cfg(unix)]
    fn query_path(_path: &Path, meta: &fs::Metadata, _follow: bool) -> Option<Self> {
        use std::os::unix::fs::MetadataExt;
        Some(Self { kind: FileIdentityKind::Unix { dev: meta.dev(), ino: meta.ino() } })
    }

    #[cfg(unix)]
    fn query_file(_file: &fs::File, meta: &fs::Metadata) -> Option<Self> {
        use std::os::unix::fs::MetadataExt;
        Some(Self { kind: FileIdentityKind::Unix { dev: meta.dev(), ino: meta.ino() } })
    }

    /// Windows metadata carries no file id, so the path is opened (sharing
    /// everything, without following a reparse point unless `follow`) and
    /// the id read from the handle, whose own type is checked again.
    #[cfg(windows)]
    fn query_path(path: &Path, _meta: &fs::Metadata, follow: bool) -> Option<Self> {
        let file = windows_identity::open_for_identity(path, follow, false).ok()?;
        Self::from_file(&file)
    }

    #[cfg(windows)]
    fn query_file(file: &fs::File, _meta: &fs::Metadata) -> Option<Self> {
        windows_identity::file_id(file)
    }

    /// Wraps a 64-bit Windows file index as a standalone identity, used when a
    /// handle yields no usable 128-bit file id.
    #[cfg(any(windows, test))]
    fn from_windows_64(id: Windows64Identity) -> Self {
        Self { kind: FileIdentityKind::Windows64(id) }
    }

    /// Platforms with neither a Unix inode nor a Windows file id cannot tell
    /// two regular files apart, so they fail closed and report no identity.
    #[cfg(not(any(unix, windows)))]
    fn query_path(_path: &Path, _meta: &fs::Metadata, _follow: bool) -> Option<Self> {
        None
    }

    #[cfg(not(any(unix, windows)))]
    fn query_file(_file: &fs::File, _meta: &fs::Metadata) -> Option<Self> {
        None
    }
}

/// Validates a 64-bit Windows file index, rejecting the all-zero and
/// all-ones (`FILE_INVALID_FILE_ID`) sentinels.
#[cfg(any(windows, test))]
fn windows_file_index_64_raw(volume: u32, high: u32, low: u32) -> Option<Windows64Identity> {
    let file_index = (u64::from(high) << 32) | u64::from(low);
    if file_index == 0 || file_index == u64::MAX {
        return None;
    }
    Some(Windows64Identity { volume, file_index })
}

/// Validates a 128-bit Windows file id, rejecting the all-zero and all-`0xFF`
/// (`FILE_INVALID_FILE_ID`) sentinels.
#[cfg(any(windows, test))]
fn windows_file_id_128(
    volume: u64,
    identifier: [u8; 16],
    fallback64: Option<Windows64Identity>,
) -> Option<FileIdentity> {
    let file_id = u128::from_le_bytes(identifier);
    if file_id == 0 || file_id == u128::MAX {
        return None;
    }
    Some(FileIdentity { kind: FileIdentityKind::Windows128 { volume, file_id, fallback64 } })
}

/// Bridges a `Windows128` identity and a `Windows64` identity in either order,
/// returning `None` when neither side is a cross-representation pair.
///
/// A captured `fallback64` is exact: it is read from the same handle, so it
/// matches the same file and rejects distinct files on the same or a different
/// volume. Without one, the only verified common identifier is an embedded
/// 64-bit NTFS file index scoped by the same 32-bit volume serial; a ReFS id,
/// whose upper 64 bits a 64-bit index cannot carry, has nothing comparable and
/// never aliases a `Windows64` identity, so unrelated same-volume files are not
/// equated.
#[cfg(any(windows, test))]
fn windows_128_aliases_64(left: &FileIdentityKind, right: &FileIdentityKind) -> Option<bool> {
    let (volume, file_id, fallback64, other64) = match (left, right) {
        (
            FileIdentityKind::Windows128 { volume, file_id, fallback64 },
            FileIdentityKind::Windows64(other64),
        )
        | (
            FileIdentityKind::Windows64(other64),
            FileIdentityKind::Windows128 { volume, file_id, fallback64 },
        ) => (*volume, *file_id, *fallback64, *other64),
        _ => return None,
    };
    if let Some(fallback) = fallback64 {
        return Some(fallback == other64);
    }
    // A 128-bit volume serial number only carries the 32-bit serial that the
    // 64-bit index records, so the comparison is on the low 32 bits.
    let same_volume = (volume as u32) == other64.volume;
    Some(same_volume && file_id == u128::from(other64.file_index))
}

/// Pins the parent directory of a path to a `dirfd` so the identity check and
/// the unlink cannot be redirected by swapping a parent directory, and so the
/// final component is validated on raw bytes (rejecting `.`, `..`, and trailing
/// `/` while accepting legitimate names such as `project.`).
#[cfg(unix)]
mod unix_fs {
    use std::ffi::CString;
    use std::fs;
    use std::io::ErrorKind;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::ffi::OsStrExt;
    use std::path::Path;

    use super::{FileIdentity, FileIdentityKind};

    /// Opens the parent directory of `path` and returns the `dirfd` plus the
    /// NUL-terminated final component. The component is validated on raw bytes
    /// because `Path::file_name()` silently strips trailing `.` components and
    /// never rejects `..`.
    pub(in super) fn open_parent_and_name(path: &Path) -> std::io::Result<(OwnedFd, CString)> {
        let bytes = path.as_os_str().as_bytes();
        if bytes.is_empty() || bytes.ends_with(b"/") {
            return Err(std::io::Error::from(ErrorKind::InvalidInput));
        }
        let (parent_bytes, name_bytes) = match bytes.iter().rposition(|&b| b == b'/') {
            Some(0) => (&b"/"[..], &bytes[1..]),
            Some(index) => (&bytes[..index], &bytes[index + 1..]),
            None => (&b"."[..], bytes),
        };
        if name_bytes.is_empty() || name_bytes == b"." || name_bytes == b".." {
            return Err(std::io::Error::from(ErrorKind::InvalidInput));
        }
        if parent_bytes.is_empty() {
            return Err(std::io::Error::from(ErrorKind::InvalidInput));
        }
        let parent = CString::new(parent_bytes).map_err(|_| std::io::Error::from(ErrorKind::InvalidInput))?;
        let name = CString::new(name_bytes).map_err(|_| std::io::Error::from(ErrorKind::InvalidInput))?;
        // SAFETY: `parent` is a valid NUL-terminated byte string for the call.
        let fd = unsafe {
            libc::open(
                parent.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            return Err(std::io::Error::last_os_error());
        }
        // SAFETY: `fd` is a fresh handle returned by `open`, owned here.
        Ok((unsafe { OwnedFd::from_raw_fd(fd) }, name))
    }

    /// Why a `dirfd`-pinned unlink did not remove the entry.
    pub(in super) enum OwnedUnlinkError {
        /// The parent could not be opened or the entry could not be stat'ed.
        StatFailed(std::io::Error),
        /// The entry is not a regular file, or is not the expected one.
        Mismatch,
        /// `unlinkat` itself failed.
        UnlinkFailed(std::io::Error),
    }

    /// Unlinks `path` only while it is still the regular file `expected`,
    /// checking and removing through the same pinned `dirfd`. A swapped-in
    /// regular file, a symlink, or a directory is left untouched.
    pub(in super) fn unlink_owned_in_dirfd(
        path: &Path,
        expected: &FileIdentity,
    ) -> Result<(), OwnedUnlinkError> {
        let (dirfd, name) = open_parent_and_name(path).map_err(OwnedUnlinkError::StatFailed)?;
        // SAFETY: `dirfd` is open and `name` is a valid NUL-terminated string.
        let mut stat: libc::stat = unsafe { std::mem::zeroed() };
        let rc = unsafe {
            libc::fstatat(
                dirfd.as_raw_fd(),
                name.as_ptr(),
                &mut stat,
                libc::AT_SYMLINK_NOFOLLOW,
            )
        };
        if rc != 0 {
            return Err(OwnedUnlinkError::StatFailed(std::io::Error::last_os_error()));
        }
        if (stat.st_mode & libc::S_IFMT) != libc::S_IFREG {
            return Err(OwnedUnlinkError::Mismatch);
        }
        let actual = FileIdentity {
            kind: FileIdentityKind::Unix {
                dev: stat.st_dev as u64,
                ino: stat.st_ino as u64,
            },
        };
        if actual != *expected {
            return Err(OwnedUnlinkError::Mismatch);
        }
        // SAFETY: `dirfd` and `name` are valid for the call; flags are zero.
        let rc = unsafe { libc::unlinkat(dirfd.as_raw_fd(), name.as_ptr(), 0) };
        if rc == 0 {
            Ok(())
        } else {
            Err(OwnedUnlinkError::UnlinkFailed(std::io::Error::last_os_error()))
        }
    }

    /// Moves `from` to `to` atomically without ever replacing an existing `to`
    /// (`renameat2(RENAME_NOREPLACE)` on Linux/Android, `renameatx_np`
    /// `RENAME_EXCL` on macOS). Both names are resolved through pinned parent
    /// directory handles.
    pub(in super) fn atomic_rename_no_replace(from: &Path, to: &Path) -> std::io::Result<()> {
        #[cfg(any(target_os = "linux", target_os = "android"))]
        {
            let (from_dir, from_name) = open_parent_and_name(from)?;
            let (to_dir, to_name) = open_parent_and_name(to)?;
            // SAFETY: both fds are open and both names are NUL-terminated for
            // the duration of the call.
            let rc = unsafe {
                libc::syscall(
                    libc::SYS_renameat2,
                    from_dir.as_raw_fd(),
                    from_name.as_ptr(),
                    to_dir.as_raw_fd(),
                    to_name.as_ptr(),
                    libc::RENAME_NOREPLACE as libc::c_uint,
                )
            };
            if rc == 0 {
                Ok(())
            } else {
                Err(std::io::Error::last_os_error())
            }
        }
        #[cfg(target_os = "macos")]
        {
            let (from_dir, from_name) = open_parent_and_name(from)?;
            let (to_dir, to_name) = open_parent_and_name(to)?;
            // SAFETY: both fds are open and both names are NUL-terminated for
            // the duration of the call.
            let rc = unsafe {
                libc::renameatx_np(
                    from_dir.as_raw_fd(),
                    from_name.as_ptr(),
                    to_dir.as_raw_fd(),
                    to_name.as_ptr(),
                    libc::RENAME_EXCL,
                )
            };
            if rc == 0 {
                Ok(())
            } else {
                Err(std::io::Error::last_os_error())
            }
        }
        #[cfg(not(any(target_os = "linux", target_os = "android", target_os = "macos")))]
        {
            let _ = (from, to);
            Err(std::io::Error::from(ErrorKind::Unsupported))
        }
    }

    /// Opens `path` for reading without following symlinks and without blocking
    /// on a FIFO (`O_NOFOLLOW | O_NONBLOCK`), rejecting anything that is not a
    /// regular file.
    pub(in super) fn open_regular_for_read(path: &Path) -> std::io::Result<fs::File> {
        use std::os::unix::fs::OpenOptionsExt;
        let file = fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)?;
        if !file.metadata()?.file_type().is_file() {
            return Err(std::io::Error::from(ErrorKind::InvalidInput));
        }
        Ok(file)
    }
}

/// Windows file ids and handle-based deletion. Stable `std` exposes neither
/// (`MetadataExt::file_index` is unstable), so they are read from an open
/// handle with `GetFileInformationByHandleEx`.
#[cfg(windows)]
mod windows_identity {
    use std::fs;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use std::path::Path;

    use std::io::ErrorKind;
    use std::os::windows::ffi::OsStrExt;

    use windows_sys::Win32::Foundation::{
        ERROR_CALL_NOT_IMPLEMENTED, ERROR_INVALID_FUNCTION, ERROR_INVALID_LEVEL,
        ERROR_INVALID_PARAMETER, ERROR_NOT_SUPPORTED,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        FileDispositionInfo, FileDispositionInfoEx, FileIdInfo, GetFileInformationByHandle,
        GetFileInformationByHandleEx, MoveFileExW, SetFileInformationByHandle,
        BY_HANDLE_FILE_INFORMATION, DELETE, FILE_DISPOSITION_FLAG_DELETE,
        FILE_DISPOSITION_FLAG_POSIX_SEMANTICS, FILE_DISPOSITION_INFO, FILE_DISPOSITION_INFO_EX,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_WRITE,
        FILE_ID_INFO, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
    };

    use super::{
        windows_file_id_128, windows_file_index_64_raw, FileIdentity, Windows64Identity,
    };

    /// Opens `path` for metadata only, sharing everything so no other writer
    /// is blocked. Without `follow`, a symlink or junction is opened itself
    /// (`FILE_FLAG_OPEN_REPARSE_POINT`) rather than its target. With
    /// `for_delete`, the handle also carries `DELETE` access.
    pub(super) fn open_for_identity(path: &Path, follow: bool, for_delete: bool) -> std::io::Result<fs::File> {
        let mut flags = FILE_FLAG_BACKUP_SEMANTICS;
        if !follow {
            flags |= FILE_FLAG_OPEN_REPARSE_POINT;
        }
        let mut access = FILE_READ_ATTRIBUTES;
        if for_delete {
            access |= DELETE;
        }
        fs::OpenOptions::new()
            .access_mode(access)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .custom_flags(flags)
            .open(path)
    }

    /// File identity of an open file. The 64-bit index is read first so a
    /// 128-bit id can carry it as a `fallback64` bridge; the 128-bit id is
    /// preferred when it is not a sentinel, and the 64-bit index is used alone
    /// when the file system reports no usable 128-bit id.
    pub(super) fn file_id(file: &fs::File) -> Option<FileIdentity> {
        let handle = file.as_raw_handle() as _;
        // SAFETY: `handle` is a valid open handle owned by `file` for the
        // duration of the call, and each buffer is the size passed.
        unsafe {
            let fallback64: Option<Windows64Identity> = {
                let mut info: BY_HANDLE_FILE_INFORMATION = std::mem::zeroed();
                if GetFileInformationByHandle(handle, &mut info) == 0 {
                    None
                } else {
                    windows_file_index_64_raw(
                        info.dwVolumeSerialNumber,
                        info.nFileIndexHigh,
                        info.nFileIndexLow,
                    )
                }
            };
            let mut info: FILE_ID_INFO = std::mem::zeroed();
            if GetFileInformationByHandleEx(
                handle,
                FileIdInfo,
                (&mut info as *mut FILE_ID_INFO).cast(),
                std::mem::size_of::<FILE_ID_INFO>() as u32,
            ) != 0
            {
                if let Some(id) =
                    windows_file_id_128(info.VolumeSerialNumber, info.FileId.Identifier, fallback64)
                {
                    return Some(id);
                }
            }
            fallback64.map(FileIdentity::from_windows_64)
        }
    }

    /// Creates `path` exclusively with the access rights needed to write it and
    /// later delete it through the same handle, so cleanup never unlinks a file
    /// some other writer swapped onto the name.
    pub(super) fn create_new_for_write_and_delete(path: &Path) -> std::io::Result<fs::File> {
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .access_mode(FILE_GENERIC_WRITE | FILE_READ_ATTRIBUTES | DELETE)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .open(path)
    }

    /// Marks the file behind `file` for deletion. The handle, not the name,
    /// decides what is deleted, so a file swapped in under the same name
    /// after the handle was opened is never touched.
    ///
    /// POSIX-delete semantics (`FileDispositionInfoEx` with
    /// `FILE_DISPOSITION_FLAG_DELETE | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS`)
    /// are tried first: they unlink the directory entry as soon as this handle
    /// closes, even while another handle holds the file open with
    /// `FILE_SHARE_DELETE`. The legacy `FileDispositionInfo` request is used
    /// only when the OS or the volume reports POSIX deletion unsupported, and
    /// leaves the name delete-pending until the last handle closes.
    pub(super) fn delete_by_handle(file: &fs::File) -> std::io::Result<()> {
        delete_by_handle_with(file, set_posix_delete_disposition, set_legacy_delete_disposition)
    }

    /// True only when `err` reports that the OS or the volume cannot do
    /// POSIX-style deletion at all. Every other failure — an access-denied
    /// handle, a lock that forbids the delete, a disk error — is a real delete
    /// failure that the legacy request must not mask.
    pub(super) fn is_posix_delete_unsupported(err: &std::io::Error) -> bool {
        if err.kind() == ErrorKind::Unsupported {
            return true;
        }
        matches!(
            err.raw_os_error(),
            Some(code)
                if code == ERROR_INVALID_FUNCTION as i32
                    || code == ERROR_NOT_SUPPORTED as i32
                    || code == ERROR_INVALID_PARAMETER as i32
                    || code == ERROR_CALL_NOT_IMPLEMENTED as i32
                    || code == ERROR_INVALID_LEVEL as i32
        )
    }

    /// Marks the file behind `file` for POSIX-semantics deletion, which unlinks
    /// the directory entry when this handle closes regardless of other open
    /// handles that shared delete access.
    fn set_posix_delete_disposition(file: &fs::File) -> std::io::Result<()> {
        let info = FILE_DISPOSITION_INFO_EX {
            Flags: FILE_DISPOSITION_FLAG_DELETE | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS,
        };
        // SAFETY: valid handle owned by `file`; `info` outlives the call.
        let ok = unsafe {
            SetFileInformationByHandle(
                file.as_raw_handle() as _,
                FileDispositionInfoEx,
                (&info as *const FILE_DISPOSITION_INFO_EX).cast(),
                std::mem::size_of::<FILE_DISPOSITION_INFO_EX>() as u32,
            )
        };
        if ok == 0 {
            Err(std::io::Error::last_os_error())
        } else {
            Ok(())
        }
    }

    /// Marks the file behind `file` for legacy deletion: the name stays
    /// delete-pending until the last handle to the file closes.
    pub(super) fn set_legacy_delete_disposition(file: &fs::File) -> std::io::Result<()> {
        let info = FILE_DISPOSITION_INFO { DeleteFile: true };
        // SAFETY: valid handle owned by `file`; `info` outlives the call.
        let ok = unsafe {
            SetFileInformationByHandle(
                file.as_raw_handle() as _,
                FileDispositionInfo,
                (&info as *const FILE_DISPOSITION_INFO).cast(),
                std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
            )
        };
        if ok == 0 {
            Err(std::io::Error::last_os_error())
        } else {
            Ok(())
        }
    }

    /// Deletes the file behind `file` with `try_posix`, falling back to
    /// `try_legacy` only when POSIX deletion is unsupported here. Both delete
    /// requests are injected so the policy is testable on any platform build.
    pub(super) fn delete_by_handle_with<P, L>(
        file: &fs::File,
        try_posix: P,
        try_legacy: L,
    ) -> std::io::Result<()>
    where
        P: FnOnce(&fs::File) -> std::io::Result<()>,
        L: FnOnce(&fs::File) -> std::io::Result<()>,
    {
        match try_posix(file) {
            Ok(()) => Ok(()),
            Err(err) if is_posix_delete_unsupported(&err) => try_legacy(file),
            Err(err) => Err(err),
        }
    }

    /// Wide NUL-terminated form of `path`, rejecting an empty or interior-NUL
    /// string so a truncated path can never reach the filesystem.
    fn wide_path(path: &Path) -> std::io::Result<Vec<u16>> {
        let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
        if wide.is_empty() || wide.contains(&0) {
            return Err(std::io::Error::from(ErrorKind::InvalidInput));
        }
        wide.push(0);
        Ok(wide)
    }

    /// Moves `from` to `to` without replacing an existing `to`.
    ///
    /// `MoveFileExW` with `dwFlags = 0` (neither `MOVEFILE_REPLACE_EXISTING`
    /// nor `MOVEFILE_COPY_ALLOWED`) is the kernel's atomic no-replace move, but
    /// it succeeds as a no-op for `MoveFileExW(a, a, 0)`. The destination is
    /// therefore pre-checked with `symlink_metadata`, which also refuses a
    /// case-alias collision and a dangling symlink; a concurrent creation still
    /// loses to the kernel-level `FAIL_IF_EXISTS` default.
    pub(super) fn atomic_rename_no_replace(from: &Path, to: &Path) -> std::io::Result<()> {
        match fs::symlink_metadata(to) {
            Ok(_) => return Err(std::io::Error::from(ErrorKind::AlreadyExists)),
            Err(err) if err.kind() == ErrorKind::NotFound => {}
            Err(err) => return Err(err),
        }
        let from_wide = wide_path(from)?;
        let to_wide = wide_path(to)?;
        // SAFETY: both buffers are valid NUL-terminated wide strings that
        // outlive the call, and no flags ask for a replacing or copying move.
        let moved = unsafe { MoveFileExW(from_wide.as_ptr(), to_wide.as_ptr(), 0) };
        if moved != 0 {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error())
        }
    }

    /// Unlinks `path` only while it is still the regular file `expected`,
    /// checking and deleting through one non-following handle so a replacement
    /// swapped onto the name is never touched.
    pub(super) fn unlink_owned_source(
        path: &Path,
        expected: &FileIdentity,
    ) -> std::io::Result<()> {
        let file = open_for_identity(path, false, true)?;
        if FileIdentity::from_file(&file).as_ref() != Some(expected) {
            return Err(std::io::Error::from(ErrorKind::InvalidInput));
        }
        delete_by_handle(&file)?;
        drop(file);
        Ok(())
    }

    /// Opens `path` for reading without following a reparse point and rejects
    /// anything that is not a regular file.
    pub(super) fn open_regular_for_read(path: &Path) -> std::io::Result<fs::File> {
        let file = fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        if !file.metadata()?.file_type().is_file() {
            return Err(std::io::Error::from(ErrorKind::InvalidInput));
        }
        Ok(file)
    }

    /// True when `hard_link` failed because the volume has no hard-link
    /// support rather than because the destination already exists.
    pub(super) fn is_hard_link_unsupported_raw(code: i32) -> bool {
        code == ERROR_INVALID_FUNCTION as i32 || code == ERROR_NOT_SUPPORTED as i32
    }
}

/// True when `path` itself is a regular file. Symlinks and directories are not.
pub fn is_regular_file(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|meta| meta.file_type().is_file())
        .unwrap_or(false)
}

/// True only when `path` does not exist at all: a dangling symlink or a
/// metadata error both report occupied.
pub fn path_is_absent(path: &Path) -> bool {
    matches!(fs::symlink_metadata(path), Err(err) if err.kind() == ErrorKind::NotFound)
}

/// True when the two paths name the same file: equal, resolving to the same
/// canonical path, or resolving to the same regular file.
///
/// On a supported platform with a usable identity on both sides, the identity
/// comparison covers hard links, symlinks, two symlinks pointing at distinct
/// hard links of the same regular file, and asymmetric Windows 128-bit/64-bit
/// fallback representations of one file (via [`FileIdentity::may_alias`]).
/// When either path is absent or has no usable `FileIdentity` — including on
/// platforms with neither inodes nor Windows file ids — only raw path equality
/// and `fs::canonicalize` equality apply. Never creates anything.
pub fn paths_alias(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    if let (Ok(canonical_a), Ok(canonical_b)) = (fs::canonicalize(a), fs::canonicalize(b)) {
        if canonical_a == canonical_b {
            return true;
        }
    }
    // Following symlinks on both sides resolves every alias of the same regular
    // file — hard link, symlink, or symlink to a hard link — to one identity.
    matches!(
        (FileIdentity::from_followed_path(a), FileIdentity::from_followed_path(b)),
        (Some(id_a), Some(id_b)) if id_a.may_alias(&id_b)
    )
}

/// Deletes a stale *regular* file, leaving anything else alone. A symlink,
/// directory, or metadata error is an error: restore must never follow or
/// remove an object it did not create.
pub fn clear_stale_regular_file(path: &Path) -> Result<(), RepositoryError> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(RepositoryError::Internal),
    };
    if !meta.file_type().is_file() {
        return Err(RepositoryError::Internal);
    }
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
        Err(_) => Err(RepositoryError::Internal),
    }
}

/// Unlinks `path` only while it still *is* `expected`; returns whether the
/// path is gone. A replaced file, a symlink, or a directory survives.
///
/// On Windows the check and the delete go through one handle opened without
/// following reparse points, so the file whose identity was checked is the
/// file that is deleted, with no window for a swap in between. On Unix the
/// parent directory is pinned to a `dirfd` and both `fstatat(AT_SYMLINK_NOFOLLOW)`
/// and `unlinkat` go through it, so swapping a parent directory cannot redirect
/// the check or the unlink; the final component is validated on raw bytes, so
/// `.`, `..`, and trailing `/` are refused while `project.` is accepted.
pub fn remove_if_owned_regular_file(path: &Path, expected: &FileIdentity) -> bool {
    #[cfg(windows)]
    {
        let Ok(file) = windows_identity::open_for_identity(path, false, true) else {
            return false;
        };
        if FileIdentity::from_file(&file).as_ref() != Some(expected) {
            return false;
        }
        let deleted = windows_identity::delete_by_handle(&file).is_ok();
        // POSIX delete unlinks the name as soon as this handle closes, so an
        // external reader that shared delete access cannot keep the path
        // occupied. The legacy fallback on volumes without POSIX deletion only
        // unlinks once the last handle to the file closes.
        drop(file);
        deleted
    }
    #[cfg(unix)]
    {
        match unix_fs::unlink_owned_in_dirfd(path, expected) {
            Ok(()) => true,
            // The entry is already gone, which is the state the caller wants.
            Err(unix_fs::OwnedUnlinkError::UnlinkFailed(err)) if err.kind() == ErrorKind::NotFound => {
                true
            }
            Err(_) => false,
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (path, expected);
        false
    }
}

/// Moves `from` to `to` atomically without replacing an existing `to`, using
/// the strongest primitive the platform offers. Reports
/// [`ErrorKind::Unsupported`] (or a platform "not implemented" error) when the
/// kernel or filesystem cannot do it, so callers can fall back to `hard_link`.
#[cfg(unix)]
fn atomic_rename_no_replace(from: &Path, to: &Path) -> std::io::Result<()> {
    unix_fs::atomic_rename_no_replace(from, to)
}

#[cfg(windows)]
fn atomic_rename_no_replace(from: &Path, to: &Path) -> std::io::Result<()> {
    windows_identity::atomic_rename_no_replace(from, to)
}

#[cfg(not(any(unix, windows)))]
fn atomic_rename_no_replace(_from: &Path, _to: &Path) -> std::io::Result<()> {
    Err(std::io::Error::from(ErrorKind::Unsupported))
}

/// Unlinks `path` only while it is still the regular file `expected`, without
/// ever following a symlink or touching a replacement.
#[cfg(unix)]
fn unlink_owned_source(path: &Path, expected: &FileIdentity) -> std::io::Result<()> {
    match unix_fs::unlink_owned_in_dirfd(path, expected) {
        Ok(()) => Ok(()),
        Err(unix_fs::OwnedUnlinkError::StatFailed(err)) => Err(err),
        // The name no longer holds the file that was validated: refuse.
        Err(unix_fs::OwnedUnlinkError::Mismatch) => {
            Err(std::io::Error::from(ErrorKind::InvalidInput))
        }
        Err(unix_fs::OwnedUnlinkError::UnlinkFailed(err)) => Err(err),
    }
}

#[cfg(windows)]
fn unlink_owned_source(path: &Path, expected: &FileIdentity) -> std::io::Result<()> {
    windows_identity::unlink_owned_source(path, expected)
}

#[cfg(not(any(unix, windows)))]
fn unlink_owned_source(_path: &Path, _expected: &FileIdentity) -> std::io::Result<()> {
    Err(std::io::Error::from(ErrorKind::Unsupported))
}

/// Opens `path` for reading without following symlinks and verified to be a
/// regular file, so a streamed copy never reads through a link or a device.
#[cfg(unix)]
fn open_regular_for_read(path: &Path) -> std::io::Result<fs::File> {
    unix_fs::open_regular_for_read(path)
}

#[cfg(windows)]
fn open_regular_for_read(path: &Path) -> std::io::Result<fs::File> {
    windows_identity::open_regular_for_read(path)
}

#[cfg(not(any(unix, windows)))]
fn open_regular_for_read(_path: &Path) -> std::io::Result<fs::File> {
    Err(std::io::Error::from(ErrorKind::Unsupported))
}

/// True when `fs::hard_link` failed because the volume has no hard-link
/// support (FAT/exFAT, some network shares) rather than because the
/// destination already exists.
fn is_hard_link_unsupported(err: &std::io::Error) -> bool {
    if err.kind() == ErrorKind::Unsupported {
        return true;
    }
    #[cfg(unix)]
    {
        // `||` rather than a `match` arm list: on Linux `ENOTSUP == EOPNOTSUPP`,
        // which would make one arm unreachable.
        matches!(
            err.raw_os_error(),
            Some(code)
                if code == libc::EPERM
                    || code == libc::EOPNOTSUPP
                    || code == libc::ENOTSUP
                    || code == libc::ENOSYS
        )
    }
    #[cfg(windows)]
    {
        matches!(err.raw_os_error(), Some(code) if windows_identity::is_hard_link_unsupported_raw(code))
    }
    #[cfg(not(any(unix, windows)))]
    {
        false
    }
}

/// True when the atomic no-replace move could not be used here: the platform
/// has no such syscall, or the filesystem does not implement it.
///
/// `EPERM` is deliberately not accepted: it means the move was refused for a
/// real reason (read-only target, immutable file) and falling back would hide
/// that. `EINVAL` covers the filesystem rejecting `RENAME_NOREPLACE` itself.
fn is_atomic_rename_unsupported(err: &std::io::Error) -> bool {
    if err.kind() == ErrorKind::Unsupported {
        return true;
    }
    #[cfg(unix)]
    {
        matches!(
            err.raw_os_error(),
            Some(code)
                if code == libc::ENOSYS
                    || code == libc::EINVAL
                    || code == libc::EOPNOTSUPP
                    || code == libc::ENOTSUP
        )
    }
    #[cfg(not(unix))]
    {
        false
    }
}

/// Failure of a no-clobber swap.
#[derive(Debug)]
pub enum NoClobberError {
    /// The source is not a regular file, is not the expected file, or the
    /// destination already exists (e.g. `AlreadyExists`). The destination was
    /// not created by this call.
    LinkFailed(std::io::Error),
    /// The destination link was created but the source could not be unlinked.
    /// The destination is deliberately left untouched: it may hold a
    /// concurrent replacement, so deleting it could destroy another writer's
    /// file. Both names are preserved for recovery.
    SourceUnlinkFailed(std::io::Error),
    /// The move or link created `to` (or linked `to`), but the destination no
    /// longer carries the source identity this call validated — the source was
    /// substituted between validation and the move, `to` was replaced
    /// immediately afterwards, or the filesystem reassigned the file identity
    /// across the rename. `to` is never deleted: it may hold a concurrent
    /// replacement. The caller must treat the swap as uncertain and recover.
    DestinationIdentityMismatch,
}

impl std::fmt::Display for NoClobberError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::LinkFailed(err) => write!(f, "no-clobber link failed: {err}"),
            Self::SourceUnlinkFailed(err) => write!(f, "no-clobber source unlink failed: {err}"),
            Self::DestinationIdentityMismatch => {
                write!(f, "no-clobber destination no longer matches the validated source")
            }
        }
    }
}

impl std::error::Error for NoClobberError {}

/// Validates `from` as the regular file to move: it must be a regular file
/// reachable without following a symlink and, when `expected_source` is given,
/// the very file the caller pinned. Fails with
/// [`NoClobberError::LinkFailed`] (`InvalidInput`) before touching `to`.
fn validate_no_clobber_source(
    from: &Path,
    expected_source: Option<&FileIdentity>,
) -> Result<FileIdentity, NoClobberError> {
    let source_id = FileIdentity::from_symlink_path(from)
        .ok_or_else(|| NoClobberError::LinkFailed(std::io::Error::from(ErrorKind::InvalidInput)))?;
    if let Some(expected) = expected_source {
        if &source_id != expected {
            return Err(NoClobberError::LinkFailed(std::io::Error::from(ErrorKind::InvalidInput)));
        }
    }
    Ok(source_id)
}

/// Re-validates `from` right before the move or link. A source substituted
/// after the first validation is refused before `to` is created.
fn revalidate_no_clobber_source(
    from: &Path,
    source_id: &FileIdentity,
) -> Result<(), NoClobberError> {
    if source_id.matches_symlink_path(from) {
        Ok(())
    } else {
        Err(NoClobberError::LinkFailed(std::io::Error::from(ErrorKind::InvalidInput)))
    }
}

/// Atomic-no-replace-move-first swap: the primary path on Linux/Android/macOS
/// and Windows. The kernel performs the whole move without a separate source
/// unlink step, so there is no window in which the source name can be
/// substituted. Falls back to `hard_link` + identity-verified source unlink
/// when the atomic move reports unsupported.
fn rename_no_clobber_atomic_first<M, L, R>(
    from: &Path,
    to: &Path,
    expected_source: Option<&FileIdentity>,
    move_no_replace: M,
    link_file: L,
    remove_source: R,
) -> Result<FileIdentity, NoClobberError>
where
    M: FnOnce(&Path, &Path) -> std::io::Result<()>,
    L: FnOnce(&Path, &Path) -> std::io::Result<()>,
    R: FnOnce(&Path, &FileIdentity) -> std::io::Result<()>,
{
    let source_id = validate_no_clobber_source(from, expected_source)?;
    match move_no_replace(from, to) {
        Ok(()) => {
            // `to` exists now, so a mismatch is never `LinkFailed`: the move
            // itself succeeded and only the resulting identity is in doubt.
            if !source_id.matches_symlink_path(to) {
                return Err(NoClobberError::DestinationIdentityMismatch);
            }
            Ok(source_id)
        }
        Err(move_err) if is_atomic_rename_unsupported(&move_err) => {
            revalidate_no_clobber_source(from, &source_id)?;
            match link_file(from, to) {
                Ok(()) => {}
                Err(link_err) => {
                    return Err(NoClobberError::LinkFailed(if is_hard_link_unsupported(&link_err) {
                        move_err
                    } else {
                        link_err
                    }));
                }
            }
            // Verify before unlinking: a link whose destination holds something
            // else must not cost the source its name.
            if !source_id.matches_symlink_path(to) {
                return Err(NoClobberError::DestinationIdentityMismatch);
            }
            // No compensating `remove_file(to)`: if the unlink fails, `to` may
            // already hold a concurrent replacement and the caller must not
            // destroy it.
            remove_source(from, &source_id).map_err(NoClobberError::SourceUnlinkFailed)?;
            if !source_id.matches_symlink_path(to) {
                return Err(NoClobberError::DestinationIdentityMismatch);
            }
            Ok(source_id)
        }
        Err(move_err) => Err(NoClobberError::LinkFailed(move_err)),
    }
}

/// Hard-link-first swap, kept for callers that inject `hard_link` itself
/// (`rename_no_clobber_with`). Falls back to the atomic no-replace move, which
/// needs no source unlink, when `hard_link` reports hard links unsupported.
fn rename_no_clobber_hard_link_first<L, R, M>(
    from: &Path,
    to: &Path,
    expected_source: Option<&FileIdentity>,
    link_file: L,
    remove_source: R,
    move_no_replace: M,
) -> Result<FileIdentity, NoClobberError>
where
    L: FnOnce(&Path, &Path) -> std::io::Result<()>,
    R: FnOnce(&Path) -> std::io::Result<()>,
    M: FnOnce(&Path, &Path) -> std::io::Result<()>,
{
    let source_id = validate_no_clobber_source(from, expected_source)?;
    match link_file(from, to) {
        Ok(()) => {
            // Verify before unlinking: a link whose destination holds something
            // else must not cost the source its name.
            if !source_id.matches_symlink_path(to) {
                return Err(NoClobberError::DestinationIdentityMismatch);
            }
            // No compensating `remove_file(to)`: if the unlink fails, `to` may
            // already hold a concurrent replacement and the caller must not
            // destroy it.
            remove_source(from).map_err(NoClobberError::SourceUnlinkFailed)?;
            if !source_id.matches_symlink_path(to) {
                return Err(NoClobberError::DestinationIdentityMismatch);
            }
            Ok(source_id)
        }
        Err(link_err) if is_hard_link_unsupported(&link_err) => {
            revalidate_no_clobber_source(from, &source_id)?;
            // The atomic move carries the source itself, so there is nothing to
            // unlink afterwards.
            match move_no_replace(from, to) {
                Ok(()) => {
                    if !source_id.matches_symlink_path(to) {
                        return Err(NoClobberError::DestinationIdentityMismatch);
                    }
                    Ok(source_id)
                }
                Err(move_err) => Err(NoClobberError::LinkFailed(
                    if is_atomic_rename_unsupported(&move_err) {
                        link_err
                    } else {
                        move_err
                    },
                )),
            }
        }
        Err(link_err) => Err(NoClobberError::LinkFailed(link_err)),
    }
}

/// Moves `from` to `to` without ever overwriting `to`.
///
/// `fs::rename` replaces whatever sits at the destination and would silently
/// discard a symlink, a directory, or a file created after the caller's last
/// check. Here the source is re-validated (and, when supplied, its identity is
/// compared) and the move itself is an atomic no-replace rename — no separate
/// source unlink step, so a source name substituted mid-swap can never be
/// unlinked. Volumes without hard links (FAT/exFAT, some network shares) work
/// through [`rename_no_clobber_with`]'s atomic-move fallback.
pub fn rename_no_clobber(
    from: &Path,
    to: &Path,
    expected_source: Option<&FileIdentity>,
) -> Result<FileIdentity, NoClobberError> {
    rename_no_clobber_atomic_first(
        from,
        to,
        expected_source,
        atomic_rename_no_replace,
        |from: &Path, to: &Path| fs::hard_link(from, to),
        unlink_owned_source,
    )
}

/// [`rename_no_clobber`] with the source unlink injected: `fs::hard_link` is
/// tried first and the source dropped through `remove_source`, falling back to
/// the atomic no-replace move when the volume has no hard-link support. The
/// destination identity is verified before and after the source unlink; a
/// mismatch is reported as [`NoClobberError::DestinationIdentityMismatch`] and
/// never triggers a compensating delete of `to`.
pub fn rename_no_clobber_with<F>(
    from: &Path,
    to: &Path,
    expected_source: Option<&FileIdentity>,
    remove_source: F,
) -> Result<FileIdentity, NoClobberError>
where
    F: FnOnce(&Path) -> std::io::Result<()>,
{
    rename_no_clobber_hard_link_first(
        from,
        to,
        expected_source,
        |from: &Path, to: &Path| fs::hard_link(from, to),
        remove_source,
        atomic_rename_no_replace,
    )
}

/// Creates `path` exclusively (`create_new`), writes `bytes`, flushes the file
/// and its parent directory, and returns the created file's identity.
///
/// [`write_new_synced_from_reader`] is the same contract for a streamed
/// payload.
///
/// `create_new` refuses an existing file *and* an existing symlink, so a
/// symlink planted at a staging path can never redirect the write into its
/// target. A platform that cannot identify a file is refused before anything is
/// created, and on any identity, write, or sync error the created file is
/// removed only if it is still the one this call created. On Windows that is
/// enforced with handle-based deletion, so a replacement swapped onto `path` is
/// never touched.
pub fn write_new_synced(path: &Path, bytes: &[u8]) -> Result<FileIdentity, RepositoryError> {
    write_new_synced_with(path, bytes, cfg!(any(unix, windows)), FileIdentity::from_file)
}

/// [`write_new_synced`] streaming from `reader` instead of a byte slice, so a
/// large payload (a database-sized safety snapshot) is copied in chunks rather
/// than buffered whole in memory. The destination is still created exclusively
/// and the same identity-pinned cleanup applies on a mid-stream read, write, or
/// sync error.
pub fn write_new_synced_from_reader<R: std::io::Read>(
    path: &Path,
    reader: &mut R,
) -> Result<FileIdentity, RepositoryError> {
    write_new_synced_from_reader_with(
        path,
        reader,
        cfg!(any(unix, windows)),
        FileIdentity::from_file,
    )
}

/// [`write_new_synced`] with the platform-support check and the identity probe
/// injected, so the unsupported-platform and identity-failure paths are
/// reachable in tests on every platform.
fn write_new_synced_with<F>(
    path: &Path,
    bytes: &[u8],
    supported: bool,
    identify: F,
) -> Result<FileIdentity, RepositoryError>
where
    F: FnOnce(&fs::File) -> Option<FileIdentity>,
{
    let mut slice = bytes;
    write_new_synced_from_reader_with(path, &mut slice, supported, identify)
}

/// [`write_new_synced_from_reader`] with the platform-support check and the
/// identity probe injected.
fn write_new_synced_from_reader_with<R, F>(
    path: &Path,
    reader: &mut R,
    supported: bool,
    identify: F,
) -> Result<FileIdentity, RepositoryError>
where
    R: std::io::Read,
    F: FnOnce(&fs::File) -> Option<FileIdentity>,
{
    if !supported {
        return Err(RepositoryError::Internal);
    }
    #[cfg(windows)]
    let mut file = windows_identity::create_new_for_write_and_delete(path)
        .map_err(|_| RepositoryError::Internal)?;
    #[cfg(not(windows))]
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|_| RepositoryError::Internal)?;
    // Without an identity there is nothing to pin cleanup to. On Windows the
    // freshly created handle is deleted by handle, never by name; elsewhere the
    // name is left alone rather than risk unlinking a replacement.
    let Some(id) = identify(&file) else {
        #[cfg(windows)]
        let _ = windows_identity::delete_by_handle(&file);
        drop(file);
        return Err(RepositoryError::Internal);
    };
    let written = std::io::copy(reader, &mut file).and_then(|_| file.sync_all());
    if written.is_err() {
        #[cfg(windows)]
        {
            let _ = windows_identity::delete_by_handle(&file);
            drop(file);
        }
        #[cfg(not(windows))]
        {
            drop(file);
            remove_if_owned_regular_file(path, &id);
        }
        return Err(RepositoryError::Internal);
    }
    drop(file);
    if sync_parent_dir(path).is_err() {
        remove_if_owned_regular_file(path, &id);
        return Err(RepositoryError::Internal);
    }
    Ok(id)
}

/// Copies `source` into a freshly created `dest`, streaming the bytes rather
/// than reading the whole file into memory, and returns the created file's
/// identity.
///
/// `source` is opened without following symlinks and must be a regular file, so
/// a link, a directory, or a device is refused *before* `dest` is created. On a
/// mid-copy error only the file this call created is removed, and only while it
/// is still the one it created.
pub fn copy_new_synced(source: &Path, dest: &Path) -> Result<FileIdentity, RepositoryError> {
    if !cfg!(any(unix, windows)) {
        return Err(RepositoryError::Internal);
    }
    let mut src = open_regular_for_read(source).map_err(|_| RepositoryError::Internal)?;
    write_new_synced_from_reader(dest, &mut src)
}

// ── Sidecar isolation and recovery marker ─────────────────────────────────

/// Removes the `-wal`/`-shm` of `db_path` only while each is still the regular
/// file inspected (no-follow); a non-regular `-journal` is refused. With
/// `preserve_nonempty_wal` a non-empty WAL is refused instead of discarded.
pub fn ensure_sidecars_isolated(
    db_path: &Path,
    preserve_nonempty_wal: bool,
) -> Result<(), RepositoryError> {
    ensure_sidecars_isolated_with(db_path, preserve_nonempty_wal, || {})
}

/// [`ensure_sidecars_isolated`] with a callback before either sidecar is removed.
fn ensure_sidecars_isolated_with<F: FnOnce()>(
    db_path: &Path,
    preserve_nonempty_wal: bool,
    before_remove: F,
) -> Result<(), RepositoryError> {
    let wal = append_suffix(db_path, "-wal");
    let shm = append_suffix(db_path, "-shm");
    inspect_optional_regular_file(&append_suffix(db_path, "-journal"))?;
    // Pin both sidecars before touching either; length and identity come from
    // one handle so a non-empty WAL is never mistaken for the empty one seen.
    let wal_pin = match PinnedRegularFile::inspect_optional_with_len(&wal)? {
        Some((_, len)) if preserve_nonempty_wal && len > 0 => return Err(RepositoryError::Internal),
        other => other.map(|(pin, _)| pin),
    };
    let shm_pin = PinnedRegularFile::inspect_optional(&shm)?;

    before_remove();

    // Revalidate both slots before removing either.
    let wal_ok = match &wal_pin {
        Some(pin) if preserve_nonempty_wal => pin.current_len_at(&wal) == Some(0),
        Some(pin) => pin.id().matches_symlink_path(&wal),
        None => path_is_absent(&wal),
    };
    let shm_ok = match &shm_pin {
        Some(pin) => pin.id().matches_symlink_path(&shm),
        None => path_is_absent(&shm),
    };
    if !wal_ok || !shm_ok {
        return Err(RepositoryError::Internal);
    }
    for (pin, path) in [(wal_pin, &wal), (shm_pin, &shm)] {
        if let Some(pin) = pin {
            if !remove_if_owned_regular_file(path, pin.id()) || !path_is_absent(path) {
                return Err(RepositoryError::Internal);
            }
            drop(pin);
        }
    }

    if !path_is_absent(&wal) || !path_is_absent(&shm) {
        return Err(RepositoryError::Internal);
    }
    Ok(())
}

/// Writes the restore recovery marker, or confirms the one this restore owns.
/// With `expected_existing` the marker must still be that regular file;
/// without it the marker is created exclusively, never overwriting anything.
pub fn write_recovery_marker(
    marker_path: &Path,
    expected_existing: Option<&FileIdentity>,
) -> Result<FileIdentity, RepositoryError> {
    if let Some(expected) = expected_existing {
        if !expected.matches_symlink_path(marker_path) {
            return Err(RepositoryError::Internal);
        }
        sync_parent_dir(marker_path)?;
        return Ok(*expected);
    }
    write_new_synced(marker_path, b"restore-pending")
}

/// Removes the recovery marker only while this restore owns it; with
/// `expected_id = None` it must already be absent. A failed directory sync (or `fail_sync`) puts a fresh marker back.
pub fn remove_recovery_marker(
    marker_path: &Path,
    expected_id: Option<&FileIdentity>,
    fail_sync: bool,
) -> Result<(), RepositoryError> {
    let Some(marker_id) = expected_id else {
        return if path_is_absent(marker_path) {
            Ok(())
        } else {
            Err(RepositoryError::Internal)
        };
    };
    if !remove_if_owned_regular_file(marker_path, marker_id) || !path_is_absent(marker_path) {
        return Err(RepositoryError::Internal);
    }
    if fail_sync || sync_parent_dir(marker_path).is_err() {
        let _ = write_recovery_marker(marker_path, None);
        return Err(RepositoryError::Internal);
    }
    Ok(())
}

/// Moves the live `-wal`/`-shm` aside to their `.retry-*` names on a recovery
/// retry, returning the identity of each sidecar that moved.
pub fn stash_recovery_sidecars(
    db_path: &Path,
) -> Result<[Option<FileIdentity>; 2], RepositoryError> {
    stash_recovery_sidecars_with(db_path, || {})
}

/// [`stash_recovery_sidecars`] with a callback between the passes. Pass 1 pins every entry (no-follow); Pass 2 removes an observed stash
/// destination only while still owned, then moves with no clobber. Any failure
/// restores the sidecars that already moved.
pub fn stash_recovery_sidecars_with<F: FnOnce()>(
    db_path: &Path,
    between_passes: F,
) -> Result<[Option<FileIdentity>; 2], RepositoryError> {
    stash_recovery_sidecars_core(
        db_path,
        [STASHED_SIDECARS[0].1, STASHED_SIDECARS[1].1],
        true,
        between_passes,
    )
    .map(|pins| pins.map(|pin| pin.map(|p| *p.id())))
}

/// Moves the live `-wal`/`-shm` aside to `stashed_suffixes` on a recovery retry
/// slot, refusing to overwrite or delete anything already at those names.
pub fn stash_recovery_sidecars_into(
    db_path: &Path,
    stashed_suffixes: [&str; 2],
) -> Result<[Option<FileIdentity>; 2], RepositoryError> {
    stash_recovery_sidecars_into_with(db_path, stashed_suffixes, || {})
}

/// [`stash_recovery_sidecars_into`] with a callback between the passes.
pub fn stash_recovery_sidecars_into_with<F: FnOnce()>(
    db_path: &Path,
    stashed_suffixes: [&str; 2],
    between_passes: F,
) -> Result<[Option<FileIdentity>; 2], RepositoryError> {
    stash_recovery_sidecars_core(db_path, stashed_suffixes, false, between_passes)
        .map(|pins| pins.map(|pin| pin.map(|p| *p.id())))
}

/// [`stash_recovery_sidecars_into`], but returning the pinned handles of the
/// stashed sidecars instead of bare identities. Keeping these pins alive keeps
/// each stashed sidecar's inode allocated on Unix, so an unlink-and-recreate
/// replacement cannot recycle `(dev, ino)` before rollback or cleanup runs.
pub fn stash_recovery_sidecars_into_pinned(
    db_path: &Path,
    stashed_suffixes: [&str; 2],
) -> Result<[Option<PinnedRegularFile>; 2], RepositoryError> {
    stash_recovery_sidecars_core(db_path, stashed_suffixes, false, || {})
}

/// Shared implementation of the sidecar stash. With `allow_overwrite_existing`
/// an observed regular stash destination is removed while still owned; without
/// it every destination must be absent (a regular file, symlink, directory, or
/// metadata error refuses the stash) and nothing at a destination is deleted.
fn stash_recovery_sidecars_core<F: FnOnce()>(
    db_path: &Path,
    stashed_suffixes: [&str; 2],
    allow_overwrite_existing: bool,
    between_passes: F,
) -> Result<[Option<PinnedRegularFile>; 2], RepositoryError> {
    let paths: [(PathBuf, PathBuf); 2] = [
        (
            append_suffix(db_path, STASHED_SIDECARS[0].0),
            append_suffix(db_path, stashed_suffixes[0]),
        ),
        (
            append_suffix(db_path, STASHED_SIDECARS[1].0),
            append_suffix(db_path, stashed_suffixes[1]),
        ),
    ];
    // Pass 1: no-follow validation of every entry before a single move.
    inspect_optional_regular_file(&append_suffix(db_path, "-journal"))?;
    // Pinned until Pass 2 and any rollback finish (no identity recycling).
    let mut sources: [Option<PinnedRegularFile>; 2] = [None, None];
    let mut existing_dests: [Option<PinnedRegularFile>; 2] = [None, None];
    for (i, (src, dst)) in paths.iter().enumerate() {
        sources[i] = PinnedRegularFile::inspect_optional(src)?;
        if allow_overwrite_existing {
            if sources[i].is_some() {
                existing_dests[i] = PinnedRegularFile::inspect_optional(dst)?;
            }
        } else if inspect_optional_regular_file(dst)?.is_some() {
            // A retry slot destination is never overwritten or deleted.
            return Err(RepositoryError::Internal);
        }
    }

    between_passes();

    // Pass 2: a destination absent in Pass 1 is never deleted here. Each moved
    // sidecar keeps its Pass-1 pin, so its identity cannot be recycled.
    let mut moved: [Option<PinnedRegularFile>; 2] = [None, None];
    let mut failed = false;
    for i in 0..paths.len() {
        let Some(src_pin) = &sources[i] else { continue };
        let src_id = *src_pin.id();
        let (src, dst) = &paths[i];
        if !src_id.matches_symlink_path(src) {
            failed = true;
            break;
        }
        if let Some(old_dst_pin) = &existing_dests[i] {
            if !remove_if_owned_regular_file(dst, old_dst_pin.id()) || !path_is_absent(dst) {
                failed = true;
                break;
            }
        }
        match rename_no_clobber(src, dst, Some(&src_id)) {
            Ok(id) if id == src_id && path_is_absent(src) && id.matches_symlink_path(dst) => {
                moved[i] = sources[i].take();
            }
            _ => {
                failed = true;
                break;
            }
        }
    }
    if !failed && moved.iter().any(Option::is_some) && sync_parent_dir(db_path).is_err() {
        failed = true;
    }
    if failed {
        let moved_ids = [moved[0].as_ref().map(|pin| *pin.id()), moved[1].as_ref().map(|pin| *pin.id())];
        restore_stashed_sidecars_from(db_path, stashed_suffixes, moved_ids);
        drop((moved, sources, existing_dests));
        return Err(RepositoryError::Internal);
    }
    drop((sources, existing_dests));
    Ok(moved)
}

/// Moves each stashed sidecar in `moved` back while it is still that file and
/// the live name is free.
pub fn restore_stashed_sidecars(db_path: &Path, moved: [Option<FileIdentity>; 2]) {
    restore_stashed_sidecars_from(db_path, [STASHED_SIDECARS[0].1, STASHED_SIDECARS[1].1], moved)
}

/// [`restore_stashed_sidecars`] for sidecars stashed at `stashed_suffixes`.
pub fn restore_stashed_sidecars_from(
    db_path: &Path,
    stashed_suffixes: [&str; 2],
    moved: [Option<FileIdentity>; 2],
) {
    let mut restored = false;
    for (i, ((live, _), stashed)) in STASHED_SIDECARS.iter().zip(stashed_suffixes).enumerate() {
        let Some(stashed_id) = moved[i] else { continue };
        let (live, stashed) = (append_suffix(db_path, live), append_suffix(db_path, stashed));
        if stashed_id.matches_symlink_path(&stashed) && path_is_absent(&live) {
            let _ = rename_no_clobber(&stashed, &live, Some(&stashed_id));
            restored = true;
        }
    }
    if restored {
        let _ = sync_parent_dir(db_path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pmapp-core-backup-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[cfg(unix)]
    fn symlink_to(target: &Path, link: &Path) {
        std::os::unix::fs::symlink(target, link).unwrap();
    }

    #[cfg(unix)]
    fn is_symlink(path: &Path) -> bool {
        fs::symlink_metadata(path).unwrap().file_type().is_symlink()
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn rename_no_clobber_moves_when_target_absent() {
        let dir = temp_dir("noclobber-move");
        let (a, b) = (dir.join("a"), dir.join("b"));
        fs::write(&a, b"x").unwrap();

        assert!(rename_no_clobber(&a, &b, None).is_ok());
        assert!(path_is_absent(&a), "the source name must be gone");
        assert_eq!(fs::read(&b).unwrap(), b"x".to_vec());

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn rename_no_clobber_refuses_existing_target() {
        let dir = temp_dir("noclobber-existing");
        let (a, b) = (dir.join("a"), dir.join("b"));
        fs::write(&a, b"new").unwrap();
        fs::write(&b, b"old").unwrap();

        match rename_no_clobber(&a, &b, None) {
            Err(NoClobberError::LinkFailed(err)) => {
                assert_eq!(err.kind(), ErrorKind::AlreadyExists, "an existing target must refuse the move");
            }
            other => panic!("expected LinkFailed, got {other:?}"),
        }
        assert_eq!(fs::read(&a).unwrap(), b"new".to_vec());
        assert_eq!(fs::read(&b).unwrap(), b"old".to_vec(), "the existing target must be untouched");

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn rename_no_clobber_preserves_replaced_target_when_source_unlink_fails() {
        let dir = temp_dir("noclobber-unlink-fail");
        let (a, b) = (dir.join("a"), dir.join("b"));
        fs::write(&a, b"candidate").unwrap();

        let result = rename_no_clobber_with(&a, &b, None, |_from: &Path| {
            // Simulate a concurrent writer replacing the destination, then a
            // failing source unlink. The replacement must survive.
            fs::remove_file(&b).unwrap();
            fs::write(&b, b"replacement").unwrap();
            Err(std::io::Error::from(ErrorKind::PermissionDenied))
        });

        match result {
            Err(NoClobberError::SourceUnlinkFailed(err)) => {
                assert_eq!(err.kind(), ErrorKind::PermissionDenied);
            }
            other => panic!("expected SourceUnlinkFailed, got {other:?}"),
        }
        assert_eq!(fs::read(&b).unwrap(), b"replacement".to_vec(), "no blind compensating delete");
        assert_eq!(fs::read(&a).unwrap(), b"candidate".to_vec(), "the source must be preserved");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn paths_alias_detects_same_and_unnormalized_paths() {
        let dir = temp_dir("alias-paths");
        let file = dir.join("file");
        let other = dir.join("other");
        fs::write(&file, b"x").unwrap();
        fs::write(&other, b"y").unwrap();

        assert!(paths_alias(&file, &file), "a path aliases itself");
        assert!(
            paths_alias(&dir.join(".").join("file"), &file),
            "an unnormalized path aliases the normalized one"
        );
        assert!(!paths_alias(&file, &other), "distinct files must not alias");
        assert!(!paths_alias(&dir.join("missing-a"), &dir.join("missing-b")));

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn rename_no_clobber_refuses_dangling_symlink_target() {
        let dir = temp_dir("noclobber-dangling-target");
        let (a, b) = (dir.join("a"), dir.join("b"));
        fs::write(&a, b"candidate").unwrap();
        symlink_to(&dir.join("dir").join("nowhere"), &b);

        match rename_no_clobber(&a, &b, None) {
            Err(NoClobberError::LinkFailed(_)) => {}
            other => panic!("expected LinkFailed, got {other:?}"),
        }
        assert!(is_symlink(&b), "the dangling symlink must survive");
        assert!(path_is_absent(&dir.join("dir").join("nowhere")), "nothing may be created through the link");
        assert_eq!(fs::read(&a).unwrap(), b"candidate".to_vec());

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn rename_no_clobber_refuses_symlink_source() {
        let dir = temp_dir("noclobber-symlink-source");
        let (a, b) = (dir.join("a"), dir.join("b"));
        let external = dir.join("external");
        fs::write(&external, b"external-bytes").unwrap();
        symlink_to(&external, &a);

        match rename_no_clobber(&a, &b, None) {
            Err(NoClobberError::LinkFailed(_)) => {}
            other => panic!("expected LinkFailed, got {other:?}"),
        }
        assert!(path_is_absent(&b), "no destination may be created");
        assert!(is_symlink(&a), "the symlink source must survive");
        assert_eq!(fs::read(&external).unwrap(), b"external-bytes".to_vec());

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn clear_stale_regular_file_refuses_dangling_symlink() {
        let dir = temp_dir("clear-dangling");
        let dangling = dir.join("dangling");
        symlink_to(&dir.join("dir").join("nowhere"), &dangling);

        assert_eq!(clear_stale_regular_file(&dangling).unwrap_err(), RepositoryError::Internal);
        assert!(is_symlink(&dangling), "the dangling symlink must not be removed");
        assert!(path_is_absent(&dir.join("dir").join("nowhere")));

        // A symlink to an existing file is refused as well, leaving the target.
        let target = dir.join("target");
        fs::write(&target, b"target-bytes").unwrap();
        let link = dir.join("link");
        symlink_to(&target, &link);
        assert_eq!(clear_stale_regular_file(&link).unwrap_err(), RepositoryError::Internal);
        assert!(is_symlink(&link));
        assert_eq!(fs::read(&target).unwrap(), b"target-bytes".to_vec());

        // A plain regular file is still cleared, and an absent path is a no-op.
        assert!(clear_stale_regular_file(&target).is_ok());
        assert!(path_is_absent(&target));
        assert!(clear_stale_regular_file(&target).is_ok());

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn write_new_synced_refuses_symlink() {
        let dir = temp_dir("write-new-symlink");

        let dangling = dir.join("dangling");
        symlink_to(&dir.join("dir").join("nowhere"), &dangling);
        assert_eq!(write_new_synced(&dangling, b"payload").unwrap_err(), RepositoryError::Internal);
        assert!(is_symlink(&dangling), "the dangling symlink must not be replaced");
        assert!(path_is_absent(&dir.join("dir").join("nowhere")), "nothing may be written through the link");

        let target = dir.join("target");
        fs::write(&target, b"target-bytes").unwrap();
        let link = dir.join("link");
        symlink_to(&target, &link);
        assert_eq!(write_new_synced(&link, b"payload").unwrap_err(), RepositoryError::Internal);
        assert!(is_symlink(&link));
        assert_eq!(fs::read(&target).unwrap(), b"target-bytes".to_vec(), "the link target must be untouched");

        // A fresh path is created and identified.
        let fresh = dir.join("fresh");
        let id = write_new_synced(&fresh, b"payload").unwrap();
        assert_eq!(fs::read(&fresh).unwrap(), b"payload".to_vec());
        assert!(id.matches_symlink_path(&fresh));

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn remove_if_owned_regular_file_preserves_replaced_regular_file_and_symlink() {
        let dir = temp_dir("remove-if-owned");
        let path = dir.join("owned");

        let id = write_new_synced(&path, b"ours").unwrap();
        assert!(remove_if_owned_regular_file(&path, &id), "our own file must be removed");
        assert!(path_is_absent(&path));

        // A different inode at the same name is not ours. The replacement is
        // created while our file still exists so its inode cannot be recycled.
        let id = write_new_synced(&path, b"ours").unwrap();
        let replacement = dir.join("replacement");
        fs::write(&replacement, b"replacement").unwrap();
        fs::rename(&replacement, &path).unwrap();
        assert!(!remove_if_owned_regular_file(&path, &id), "a replaced regular file must survive");
        assert_eq!(fs::read(&path).unwrap(), b"replacement".to_vec());

        // A symlink at the name is never followed or removed.
        let ours = dir.join("ours");
        let id = write_new_synced(&ours, b"ours").unwrap();
        fs::remove_file(&path).unwrap();
        symlink_to(&ours, &path);
        assert!(!remove_if_owned_regular_file(&path, &id), "a symlink must survive");
        assert!(is_symlink(&path));
        assert_eq!(fs::read(&ours).unwrap(), b"ours".to_vec());

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn paths_alias_detects_symlink_and_hard_link() {
        let dir = temp_dir("alias-links");
        let staging = dir.join("staging");
        fs::write(&staging, b"x").unwrap();

        let link = dir.join("link");
        symlink_to(&staging, &link);
        assert!(paths_alias(&link, &staging), "a symlink aliases its target");
        assert!(paths_alias(&staging, &link), "aliasing is symmetric");

        let hard = dir.join("hard");
        fs::hard_link(&staging, &hard).unwrap();
        assert!(paths_alias(&hard, &staging), "a hard link aliases the same inode");
        assert!(paths_alias(&link, &hard), "a symlink aliases a hard link to its target");
        assert!(paths_alias(&hard, &link), "aliasing is symmetric");

        // Two symlinks naming distinct hard links of the same file still alias
        // even though neither pair of canonical paths matches.
        let link_to_hard = dir.join("link-to-hard");
        symlink_to(&hard, &link_to_hard);
        assert!(paths_alias(&link, &link_to_hard), "symlinks to distinct hard links alias");
        assert!(paths_alias(&link_to_hard, &link), "aliasing is symmetric");
        assert!(!paths_alias(&link_to_hard, &dir.join("missing")), "a missing path never aliases");

        let other = dir.join("other");
        fs::write(&other, b"x").unwrap();
        assert!(!paths_alias(&other, &staging), "an equal-content copy is a different file");

        let _ = fs::remove_dir_all(&dir);
    }

    /// A package directory may be searchable (`+x`) without being readable
    /// (`+r`). Identity lookups must stay accurate there, otherwise a hard link
    /// to the same inode under another name would silently stop aliasing.
    #[cfg(unix)]
    #[test]
    fn paths_alias_detects_hard_link_through_search_only_directory() {
        use std::os::unix::fs::PermissionsExt;

        /// Restores the directory mode so `remove_dir_all` always succeeds.
        struct RestoreMode<'a>(&'a Path);
        impl Drop for RestoreMode<'_> {
            fn drop(&mut self) {
                let _ = fs::set_permissions(self.0, fs::Permissions::from_mode(0o700));
            }
        }

        let dir = temp_dir("alias-search-only");
        let search_only = dir.join("search-only");
        fs::create_dir_all(&search_only).unwrap();
        let outside = dir.join("outside");
        fs::write(&outside, b"x").unwrap();
        let linked = search_only.join("package.pmapp");
        // Linking needs write permission on the directory, so do it first.
        fs::hard_link(&outside, &linked).unwrap();

        fs::set_permissions(&search_only, fs::Permissions::from_mode(0o111)).unwrap();
        let _restore = RestoreMode(&search_only);

        // SAFETY: `geteuid` takes no arguments and has no preconditions.
        let unprivileged = unsafe { libc::geteuid() } != 0;
        if unprivileged {
            let error = fs::read_dir(&search_only)
                .expect_err("a search-only directory must not be readable");
            assert_eq!(error.kind(), ErrorKind::PermissionDenied);
        }

        assert!(
            FileIdentity::from_symlink_path(&linked).is_some(),
            "a regular file inside a search-only directory still has an identity"
        );
        assert!(paths_alias(&linked, &outside), "a hard link in a search-only directory aliases");
        assert!(paths_alias(&outside, &linked), "aliasing is symmetric");

        drop(_restore);
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn file_identity_tracks_the_file_not_the_name() {
        let dir = temp_dir("identity-swap");
        let path = dir.join("db");
        let id = write_new_synced(&path, b"ours").unwrap();
        assert!(id.matches_symlink_path(&path), "a fresh file matches its own identity");
        assert_eq!(FileIdentity::from_symlink_path(&path), Some(id));

        // A hard link is the same file under another name.
        let hard = dir.join("hard");
        fs::hard_link(&path, &hard).unwrap();
        assert!(id.matches_symlink_path(&hard), "a hard link shares the file's identity");
        fs::remove_file(&hard).unwrap();

        // An equal-content regular file swapped in under the same name is a
        // different file. The replacement is created while ours still exists
        // so its file id cannot be recycled.
        let replacement = dir.join("replacement");
        fs::write(&replacement, b"ours").unwrap();
        fs::rename(&replacement, &path).unwrap();
        assert!(!id.matches_symlink_path(&path), "a swapped-in regular file must not match");

        // A directory has no file identity.
        assert_eq!(FileIdentity::from_symlink_path(&dir), None);
        assert_eq!(FileIdentity::from_symlink_path(&dir.join("missing")), None);

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn remove_if_owned_regular_file_preserves_swapped_in_regular_file() {
        let dir = temp_dir("remove-if-owned-swap");
        let path = dir.join("owned");

        let id = write_new_synced(&path, b"ours").unwrap();
        let replacement = dir.join("replacement");
        fs::write(&replacement, b"replacement").unwrap();
        fs::rename(&replacement, &path).unwrap();
        assert!(!remove_if_owned_regular_file(&path, &id), "a swapped-in regular file must survive");
        assert_eq!(fs::read(&path).unwrap(), b"replacement".to_vec());

        // Our own file is still removed, and a missing path reports not removed.
        let ours = dir.join("ours");
        let id = write_new_synced(&ours, b"ours").unwrap();
        assert!(remove_if_owned_regular_file(&ours, &id));
        assert!(path_is_absent(&ours));
        assert!(!remove_if_owned_regular_file(&ours, &id));

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn rename_no_clobber_refuses_swapped_in_source() {
        let dir = temp_dir("noclobber-swapped-source");
        let (a, b) = (dir.join("a"), dir.join("b"));
        let expected = write_new_synced(&a, b"candidate").unwrap();
        let replacement = dir.join("replacement");
        fs::write(&replacement, b"candidate").unwrap();
        fs::rename(&replacement, &a).unwrap();

        match rename_no_clobber(&a, &b, Some(&expected)) {
            Err(NoClobberError::LinkFailed(_)) => {}
            other => panic!("expected LinkFailed, got {other:?}"),
        }
        assert!(path_is_absent(&b), "no destination may be created from a swapped-in source");
        assert!(is_regular_file(&a), "the swapped-in source must survive");

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn paths_alias_detects_hard_link() {
        let dir = temp_dir("alias-hard-link");
        let staging = dir.join("staging");
        fs::write(&staging, b"x").unwrap();
        let hard = dir.join("hard");
        fs::hard_link(&staging, &hard).unwrap();
        let other = dir.join("other");
        fs::write(&other, b"x").unwrap();

        assert!(paths_alias(&hard, &staging), "a hard link aliases the same file");
        assert!(paths_alias(&staging, &hard), "aliasing is symmetric");
        assert!(!paths_alias(&other, &staging), "an equal-content copy is a different file");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn windows_file_id_rejects_invalid_sentinels_and_distinguishes_representations() {
        // Both Windows representations reject the empty and invalid sentinels,
        // so a file system that reports only sentinels yields no identity.
        assert_eq!(windows_file_id_128(7, [0u8; 16], None), None, "the all-zero id is a sentinel");
        assert_eq!(windows_file_id_128(7, [0xffu8; 16], None), None, "FILE_INVALID_FILE_ID is a sentinel");
        assert_eq!(windows_file_index_64_raw(7, 0, 0), None, "an all-zero index is a sentinel");
        assert_eq!(
            windows_file_index_64_raw(7, u32::MAX, u32::MAX),
            None,
            "an all-ones index is a sentinel"
        );

        let raw64 = windows_file_index_64_raw(7, 0, 42).expect("a real index is valid");
        assert_eq!(raw64, Windows64Identity { volume: 7, file_index: 42 });
        let id64 = FileIdentity::from_windows_64(raw64);
        let mut ntfs_identifier = [0u8; 16];
        ntfs_identifier[..8].copy_from_slice(&42u64.to_le_bytes());
        let id128_with_fallback =
            windows_file_id_128(7, ntfs_identifier, Some(raw64)).expect("a real id is valid");
        let id128_without_fallback =
            windows_file_id_128(7, ntfs_identifier, None).expect("a real id is valid");

        // Ownership checks use strict tagged equality: the 128-bit id ignores
        // its `fallback64` bridge, but never equals a 64-bit representation.
        assert_eq!(
            id128_with_fallback, id128_without_fallback,
            "fallback64 must not affect Windows128 equality"
        );
        assert_ne!(id128_with_fallback, id64, "a 128-bit id never equals a 64-bit index");
        assert_eq!(id64, FileIdentity::from_windows_64(raw64));
        assert_ne!(id64, FileIdentity::from_windows_64(Windows64Identity { volume: 7, file_index: 43 }));
        assert_ne!(id64, FileIdentity::from_windows_64(Windows64Identity { volume: 8, file_index: 42 }));

        // Alias matching bridges the two representations symmetrically.
        assert!(id128_with_fallback.may_alias(&id64), "a captured fallback bridges the pair");
        assert!(id64.may_alias(&id128_with_fallback), "aliasing is symmetric");
        assert!(id128_without_fallback.may_alias(&id64), "an embedded NTFS id bridges the pair");
        assert!(id64.may_alias(&id128_without_fallback), "aliasing is symmetric");
        assert!(id128_without_fallback.may_alias(&id128_with_fallback), "equal ids alias");

        // A mismatching fallback is authoritative: the two handles are
        // different files, even on the same volume.
        let other64 = FileIdentity::from_windows_64(Windows64Identity { volume: 7, file_index: 99 });
        assert!(!id128_with_fallback.may_alias(&other64), "a mismatching fallback must not alias");
        assert!(!other64.may_alias(&id128_with_fallback), "aliasing is symmetric");

        // Without a fallback, a distinct 64-bit index on the same volume is a
        // different file, and a distinct volume serial is never bridged.
        let distinct_ntfs_identifier = {
            let mut identifier = [0u8; 16];
            identifier[..8].copy_from_slice(&99u64.to_le_bytes());
            identifier
        };
        let distinct_ntfs =
            windows_file_id_128(7, distinct_ntfs_identifier, None).expect("a real id is valid");
        assert!(!distinct_ntfs.may_alias(&id64), "a different NTFS file id must not alias");
        assert!(!id64.may_alias(&distinct_ntfs), "aliasing is symmetric");
        let other_volume = FileIdentity::from_windows_64(Windows64Identity { volume: 9, file_index: 42 });
        assert!(!id128_without_fallback.may_alias(&other_volume), "a different volume serial must not alias");
        assert!(!other_volume.may_alias(&id128_without_fallback), "aliasing is symmetric");

        // A ReFS id has non-zero upper bits, which the 64-bit index cannot
        // carry, so the two representations bridge only through the fallback64
        // read from the same handle: the same file aliases, distinct files on
        // the same volume do not.
        let refs_identifier = [0x11u8; 16];
        let refs_with_fallback =
            windows_file_id_128(7, refs_identifier, Some(raw64)).expect("a real id is valid");
        let refs_without_fallback =
            windows_file_id_128(7, refs_identifier, None).expect("a real id is valid");
        assert_eq!(
            refs_with_fallback, refs_without_fallback,
            "fallback64 must not affect ReFS Windows128 equality"
        );
        assert!(refs_with_fallback.may_alias(&refs_without_fallback), "equal ReFS ids alias");
        assert!(refs_with_fallback.may_alias(&id64), "a captured fallback bridges a ReFS id");
        assert!(id64.may_alias(&refs_with_fallback), "aliasing is symmetric");
        assert!(!refs_with_fallback.may_alias(&other64), "a distinct ReFS file must not alias");
        assert!(!other64.may_alias(&refs_with_fallback), "aliasing is symmetric");

        // Without a captured fallback a ReFS id shares no verified identifier
        // with any 64-bit index, so unrelated same-volume files stay distinct.
        assert!(!refs_without_fallback.may_alias(&id64), "an unbridged ReFS id must not alias");
        assert!(!id64.may_alias(&refs_without_fallback), "aliasing is symmetric");
        assert!(!refs_without_fallback.may_alias(&other64), "an unbridged ReFS id must not alias");
        assert!(!other64.may_alias(&refs_without_fallback), "aliasing is symmetric");

        // A different volume serial is never bridged.
        assert!(!refs_with_fallback.may_alias(&other_volume), "a ReFS id on another volume must not alias");
        assert!(!other_volume.may_alias(&refs_with_fallback), "aliasing is symmetric");
        assert!(!refs_without_fallback.may_alias(&other_volume), "a ReFS id on another volume must not alias");
        assert!(!other_volume.may_alias(&refs_without_fallback), "aliasing is symmetric");
    }

    #[test]
    fn write_new_synced_with_rejects_unsupported_platform_without_creating_file() {
        let dir = temp_dir("write-new-unsupported");
        let path = dir.join("file");
        let probed = std::cell::Cell::new(false);

        let result = write_new_synced_with(&path, b"payload", false, |_file| {
            probed.set(true);
            None
        });

        assert_eq!(result.unwrap_err(), RepositoryError::Internal);
        assert!(path_is_absent(&path), "nothing may be created on an unsupported platform");
        assert!(!probed.get(), "the identity probe must not run before the platform check");

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn write_new_synced_with_identity_failure_preserves_replacement() {
        let dir = temp_dir("write-new-identity-failure");

        // The created file is moved aside and a replacement takes its name
        // before identity acquisition fails: cleanup must never delete the
        // replacement.
        let swapped = dir.join("swapped");
        let hook_path = swapped.clone();
        let hook_moved = dir.join("swapped.moved-away");
        let hook_moved_target = hook_moved.clone();
        let result = write_new_synced_with(&swapped, b"payload", true, move |_file| {
            fs::rename(&hook_path, &hook_moved_target).unwrap();
            fs::write(&hook_path, b"replacement").unwrap();
            None
        });
        assert_eq!(result.unwrap_err(), RepositoryError::Internal);
        assert_eq!(
            fs::read(&swapped).unwrap(),
            b"replacement".to_vec(),
            "a replacement swapped onto the name must survive cleanup"
        );
        #[cfg(windows)]
        assert!(path_is_absent(&hook_moved), "the created handle is deleted by handle, not by name");

        // Without a swap the created file is cleaned up: on Windows through the
        // handle itself, and on Unix the name is left alone because cleanup
        // cannot be pinned to a verified identity.
        let clean = dir.join("clean");
        let result = write_new_synced_with(&clean, b"payload", true, |_file| None);
        assert_eq!(result.unwrap_err(), RepositoryError::Internal);
        #[cfg(windows)]
        assert!(path_is_absent(&clean), "the empty created file must not be left behind");
        #[cfg(not(windows))]
        assert!(
            is_regular_file(&clean),
            "without an identity the name must not be unlinked blindly"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn remove_if_owned_regular_file_unlinks_only_target_hard_link() {
        let dir = temp_dir("remove-if-owned-hard-link");
        let original = dir.join("original");
        let hard = dir.join("hard");
        let id = write_new_synced(&original, b"ours").unwrap();
        fs::hard_link(&original, &hard).unwrap();
        assert_eq!(
            FileIdentity::from_symlink_path(&hard),
            Some(id),
            "a hard link shares the original file's identity"
        );

        assert!(remove_if_owned_regular_file(&hard, &id), "the named hard link is ours to remove");
        assert!(path_is_absent(&hard), "the named hard link must be gone");
        assert_eq!(fs::read(&original).unwrap(), b"ours".to_vec(), "the original link must survive");
        assert_eq!(FileIdentity::from_symlink_path(&original), Some(id), "the file identity is unchanged");

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(not(any(unix, windows)))]
    #[test]
    fn unsupported_platform_identity_fails_closed() {
        let dir = temp_dir("unsupported-identity");
        let file = dir.join("file");
        let other = dir.join("other");
        fs::write(&file, b"x").unwrap();
        fs::write(&other, b"y").unwrap();

        // Without inodes or Windows file ids, every regular file would look
        // identical, so no identity is reported at all.
        assert_eq!(FileIdentity::from_symlink_path(&file), None);
        assert_eq!(FileIdentity::from_file(&fs::File::open(&file).unwrap()), None);

        let unsupported = dir.join("unsupported");
        assert_eq!(write_new_synced(&unsupported, b"payload").unwrap_err(), RepositoryError::Internal);
        assert!(path_is_absent(&unsupported), "a refused write must not create the file");

        assert!(paths_alias(&file, &file), "a path still aliases itself");
        assert!(paths_alias(&dir.join(".").join("file"), &file), "canonical paths still alias");
        assert!(!paths_alias(&file, &other), "path equality alone must not alias distinct files");

        let _ = fs::remove_dir_all(&dir);
    }

    /// Creates a file symlink on Windows, or `None` when the account lacks the
    /// symlink privilege (no Developer Mode, not elevated).
    #[cfg(windows)]
    fn try_symlink_file(target: &Path, link: &Path) -> Option<()> {
        match std::os::windows::fs::symlink_file(target, link) {
            Ok(()) => Some(()),
            Err(err) => {
                eprintln!("skipping Windows symlink checks: cannot create a symlink ({err})");
                None
            }
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_identity_never_follows_a_symlink() {
        let dir = temp_dir("windows-symlink");
        let target = dir.join("target");
        let id = write_new_synced(&target, b"target-bytes").unwrap();
        let link = dir.join("link");
        if try_symlink_file(&target, &link).is_none() {
            let _ = fs::remove_dir_all(&dir);
            return;
        }

        assert_eq!(FileIdentity::from_symlink_path(&link), None, "a symlink has no regular-file identity");
        assert!(!id.matches_symlink_path(&link), "a symlink to our file is not our file");
        assert!(!remove_if_owned_regular_file(&link, &id), "a symlink must survive");
        assert!(fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
        assert_eq!(fs::read(&target).unwrap(), b"target-bytes".to_vec(), "the target must be untouched");
        assert!(paths_alias(&link, &target), "a symlink aliases its target");
        assert_eq!(write_new_synced(&link, b"payload").unwrap_err(), RepositoryError::Internal);
        assert_eq!(fs::read(&target).unwrap(), b"target-bytes".to_vec(), "nothing may be written through the link");

        // A symlink to a *different* hard link of our file still aliases it,
        // which canonical paths alone cannot see.
        let hard = dir.join("hard");
        fs::hard_link(&target, &hard).unwrap();
        assert!(paths_alias(&link, &hard), "a symlink aliases a hard link to its target");
        assert!(paths_alias(&hard, &link), "aliasing is symmetric");
        let link_to_hard = dir.join("link-to-hard");
        if try_symlink_file(&hard, &link_to_hard).is_some() {
            assert!(paths_alias(&link, &link_to_hard), "symlinks to distinct hard links alias");
            assert!(paths_alias(&link_to_hard, &link), "aliasing is symmetric");
            assert_eq!(
                FileIdentity::from_symlink_path(&link_to_hard),
                None,
                "a symlink to a hard link is still not a regular-file identity"
            );
        }

        let _ = fs::remove_dir_all(&dir);
    }

    /// Independent capability probe for POSIX-delete semantics: it creates a
    /// disposable file, opens an external reader with `FILE_SHARE_DELETE`, and
    /// asks the kernel directly for `FileDispositionInfoEx` through a separate
    /// handle. It deliberately avoids `windows_identity::delete_by_handle` and
    /// `remove_if_owned_regular_file`, so the answer describes the volume and
    /// the OS build rather than the code under test.
    #[cfg(windows)]
    fn probe_posix_delete_supported(dir: &Path) -> bool {
        use std::os::windows::fs::OpenOptionsExt;
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            FileDispositionInfoEx, SetFileInformationByHandle, DELETE, FILE_DISPOSITION_FLAG_DELETE,
            FILE_DISPOSITION_FLAG_POSIX_SEMANTICS, FILE_DISPOSITION_INFO_EX, FILE_SHARE_DELETE,
            FILE_SHARE_READ, FILE_SHARE_WRITE,
        };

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
        let info = FILE_DISPOSITION_INFO_EX {
            Flags: FILE_DISPOSITION_FLAG_DELETE | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS,
        };
        // SAFETY: `delete_handle` owns a valid handle for the call, and `info`
        // is a live initialized buffer of the size passed.
        let ok = unsafe {
            SetFileInformationByHandle(
                delete_handle.as_raw_handle() as _,
                FileDispositionInfoEx,
                (&info as *const FILE_DISPOSITION_INFO_EX).cast(),
                std::mem::size_of::<FILE_DISPOSITION_INFO_EX>() as u32,
            )
        };
        if ok == 0 {
            let err = std::io::Error::last_os_error();
            drop(delete_handle);
            drop(reader);
            let _ = fs::remove_file(&probe);
            assert!(
                windows_identity::is_posix_delete_unsupported(&err),
                "the POSIX-delete probe may only fail as unsupported, got {err}"
            );
            return false;
        }
        drop(delete_handle);
        let unlinked = path_is_absent(&probe);
        drop(reader);
        let _ = fs::remove_file(&probe);
        unlinked
    }

    #[cfg(windows)]
    #[test]
    fn windows_delete_by_handle_posix_unlinks_name_while_share_delete_reader_open() {
        use std::io::Read;
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
        };

        let dir = temp_dir("windows-posix-unlink");
        let posix_supported = probe_posix_delete_supported(&dir);
        let original = b"candidate-bytes";

        for share_mode in [
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            FILE_SHARE_READ | FILE_SHARE_DELETE,
        ] {
            let path = dir.join(format!("candidate-{share_mode}"));
            let replacement = dir.join(format!("replacement-{share_mode}"));
            let id = write_new_synced(&path, original).unwrap();
            let mut reader = fs::OpenOptions::new()
                .read(true)
                .share_mode(share_mode)
                .open(&path)
                .unwrap();

            assert!(
                remove_if_owned_regular_file(&path, &id),
                "a reader with FILE_SHARE_DELETE must not stop the handle-based delete"
            );

            let mut bytes = Vec::new();
            reader.read_to_end(&mut bytes).unwrap();
            assert_eq!(
                bytes,
                original.to_vec(),
                "the open reader must still see the bytes of the deleted file"
            );

            if posix_supported {
                assert!(
                    path_is_absent(&path),
                    "POSIX delete must unlink the name while the reader handle is still open"
                );
                fs::write(&replacement, b"replacement-bytes").unwrap();
                assert!(
                    rename_no_clobber(&replacement, &path, None).is_ok(),
                    "the unlinked name must be free for a replacement"
                );
                assert_eq!(fs::read(&path).unwrap(), b"replacement-bytes".to_vec());
            } else {
                assert!(
                    !path_is_absent(&path),
                    "the legacy fallback leaves the name delete-pending until the last handle closes"
                );
                drop(reader);
                assert!(
                    path_is_absent(&path),
                    "the name goes away once the last handle to the file closes"
                );
                fs::write(&replacement, b"replacement-bytes").unwrap();
                assert!(
                    rename_no_clobber(&replacement, &path, None).is_ok(),
                    "the released name must accept a replacement"
                );
                assert_eq!(fs::read(&path).unwrap(), b"replacement-bytes".to_vec());
            }
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn windows_delete_by_handle_refuses_when_reader_lacks_share_delete() {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};

        let dir = temp_dir("windows-no-share-delete");
        let path = dir.join("candidate");
        let original = b"candidate-bytes";
        let id = write_new_synced(&path, original).unwrap();
        let reader = fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .open(&path)
            .unwrap();

        assert!(
            !remove_if_owned_regular_file(&path, &id),
            "a reader without FILE_SHARE_DELETE must refuse the handle-based delete"
        );
        assert_eq!(
            fs::read(&path).unwrap(),
            original.to_vec(),
            "a refused delete must leave the file intact"
        );
        assert_eq!(
            FileIdentity::from_symlink_path(&path),
            Some(id),
            "the refused file keeps its identity"
        );

        drop(reader);
        assert!(
            remove_if_owned_regular_file(&path, &id),
            "once the reader closes the same delete succeeds"
        );
        assert!(path_is_absent(&path));

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn windows_delete_by_handle_falls_back_to_legacy_only_on_unsupported_errors() {
        use windows_sys::Win32::Foundation::{
            ERROR_ACCESS_DENIED, ERROR_CALL_NOT_IMPLEMENTED, ERROR_INVALID_FUNCTION,
            ERROR_INVALID_LEVEL, ERROR_INVALID_PARAMETER, ERROR_NOT_SUPPORTED,
            ERROR_SHARING_VIOLATION,
        };

        let dir = temp_dir("windows-posix-fallback");

        // An unsupported POSIX delete plus a working legacy fallback: the file
        // is still deleted through the handle.
        let unsupported = [
            std::io::Error::from_raw_os_error(ERROR_INVALID_FUNCTION as i32),
            std::io::Error::from_raw_os_error(ERROR_NOT_SUPPORTED as i32),
            std::io::Error::from_raw_os_error(ERROR_INVALID_PARAMETER as i32),
            std::io::Error::from_raw_os_error(ERROR_CALL_NOT_IMPLEMENTED as i32),
            std::io::Error::from_raw_os_error(ERROR_INVALID_LEVEL as i32),
            std::io::Error::from(ErrorKind::Unsupported),
        ];
        for (index, err) in unsupported.into_iter().enumerate() {
            let path = dir.join(format!("fallback-ok-{index}"));
            write_new_synced(&path, b"payload").unwrap();
            let file = windows_identity::open_for_identity(&path, false, true).unwrap();
            assert!(
                windows_identity::delete_by_handle_with(
                    &file,
                    move |_| Err(err),
                    windows_identity::set_legacy_delete_disposition,
                )
                .is_ok(),
                "case {index}: an unsupported POSIX delete must fall back to the legacy delete"
            );
            drop(file);
            assert!(path_is_absent(&path), "case {index}: the legacy fallback must delete the file");
        }

        // An unsupported POSIX delete plus a failing legacy fallback: the legacy
        // error is propagated, never swallowed, and the file survives.
        let path = dir.join("fallback-fails");
        write_new_synced(&path, b"payload").unwrap();
        let file = windows_identity::open_for_identity(&path, false, true).unwrap();
        let err = windows_identity::delete_by_handle_with(
            &file,
            |_| Err(std::io::Error::from_raw_os_error(ERROR_NOT_SUPPORTED as i32)),
            |_| Err(std::io::Error::from_raw_os_error(ERROR_ACCESS_DENIED as i32)),
        )
        .unwrap_err();
        assert_eq!(
            err.raw_os_error(),
            Some(ERROR_ACCESS_DENIED as i32),
            "the legacy fallback error must be propagated"
        );
        drop(file);
        assert!(is_regular_file(&path), "a failed delete must leave the file in place");
        assert_eq!(fs::read(&path).unwrap(), b"payload".to_vec());

        // Every other POSIX delete error is returned directly, with no legacy
        // fallback attempt at all.
        for (index, code) in [ERROR_ACCESS_DENIED, ERROR_SHARING_VIOLATION].into_iter().enumerate() {
            let path = dir.join(format!("no-fallback-{index}"));
            write_new_synced(&path, b"payload").unwrap();
            let file = windows_identity::open_for_identity(&path, false, true).unwrap();
            let err = windows_identity::delete_by_handle_with(
                &file,
                |_| Err(std::io::Error::from_raw_os_error(code as i32)),
                |_| panic!("the legacy fallback must not run for a non-unsupported error"),
            )
            .unwrap_err();
            assert_eq!(
                err.raw_os_error(),
                Some(code as i32),
                "case {index}: the POSIX delete error must be returned unchanged"
            );
            drop(file);
            assert!(is_regular_file(&path), "case {index}: the file must survive");
        }

        let _ = fs::remove_dir_all(&dir);
    }


    // ── No-clobber swap: fallback, identity, and dirfd-pinned unlink ──────

    #[cfg(any(unix, windows))]
    fn unsupported_io_error() -> std::io::Error {
        std::io::Error::from(ErrorKind::Unsupported)
    }

    #[cfg(unix)]
    fn eperm_io_error() -> std::io::Error {
        std::io::Error::from_raw_os_error(libc::EPERM)
    }

    #[cfg(windows)]
    fn eperm_io_error() -> std::io::Error {
        std::io::Error::from_raw_os_error(
            windows_sys::Win32::Foundation::ERROR_INVALID_FUNCTION as i32,
        )
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn rename_no_clobber_with_falls_back_to_atomic_move_when_hard_link_unsupported() {
        // The volume has no hard links (FAT/exFAT, some network shares): the
        // atomic no-replace move must carry the swap, with no source unlink.
        for link_error in [unsupported_io_error, eperm_io_error] {
            let dir = temp_dir("noclobber-fallback");
            let (a, b) = (dir.join("a"), dir.join("b"));
            fs::write(&a, b"payload").unwrap();
            let mut remove_called = false;

            let result = rename_no_clobber_hard_link_first(
                &a,
                &b,
                None,
                |from: &Path, to: &Path| {
                    let _ = (from, to);
                    Err(link_error())
                },
                |_: &Path| {
                    remove_called = true;
                    Err(std::io::Error::from(ErrorKind::PermissionDenied))
                },
                |from: &Path, to: &Path| fs::rename(from, to),
            );

            let id = result.expect("the atomic move fallback must complete the swap");
            assert!(!remove_called, "the atomic move needs no source unlink");
            assert!(path_is_absent(&a), "the source name must be gone");
            assert_eq!(fs::read(&b).unwrap(), b"payload".to_vec());
            assert!(id.matches_symlink_path(&b));

            // The fallback still refuses to replace an existing target.
            let (c, d) = (dir.join("c"), dir.join("d"));
            fs::write(&c, b"new").unwrap();
            fs::write(&d, b"old").unwrap();
            let result = rename_no_clobber_hard_link_first(
                &c,
                &d,
                None,
                |_: &Path, _: &Path| Err(unsupported_io_error()),
                |_: &Path| err_unused_remove(),
                // A no-replace fallback: an existing target is refused, as the
                // real `atomic_rename_no_replace` does.
                |from: &Path, to: &Path| {
                    if path_is_absent(to) {
                        fs::rename(from, to)
                    } else {
                        Err(std::io::Error::from(ErrorKind::AlreadyExists))
                    }
                },
            );
            match result {
                Err(NoClobberError::LinkFailed(err)) => {
                    assert_eq!(err.kind(), ErrorKind::AlreadyExists);
                }
                other => panic!("expected LinkFailed(AlreadyExists), got {other:?}"),
            }
            assert_eq!(fs::read(&c).unwrap(), b"new".to_vec(), "the source must be intact");
            assert_eq!(fs::read(&d).unwrap(), b"old".to_vec(), "the target must be intact");

            let _ = fs::remove_dir_all(&dir);
        }
    }

    #[cfg(any(unix, windows))]
    fn err_unused_remove() -> std::io::Result<()> {
        panic!("remove_source must not be called when the move never happened")
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn rename_no_clobber_with_does_not_fallback_on_already_exists() {
        let dir = temp_dir("noclobber-no-fallback");
        let (a, b) = (dir.join("a"), dir.join("b"));
        fs::write(&a, b"new").unwrap();
        fs::write(&b, b"old").unwrap();
        let mut move_called = false;

        let result = rename_no_clobber_hard_link_first(
            &a,
            &b,
            None,
            |_: &Path, _: &Path| Err(std::io::Error::from(ErrorKind::AlreadyExists)),
            |_: &Path| err_unused_remove(),
            |_: &Path, _: &Path| {
                move_called = true;
                Err(unsupported_io_error())
            },
        );

        match result {
            Err(NoClobberError::LinkFailed(err)) => {
                assert_eq!(err.kind(), ErrorKind::AlreadyExists);
            }
            other => panic!("expected LinkFailed(AlreadyExists), got {other:?}"),
        }
        assert!(!move_called, "a real hard-link failure must not trigger the fallback");
        assert_eq!(fs::read(&a).unwrap(), b"new".to_vec());
        assert_eq!(fs::read(&b).unwrap(), b"old".to_vec());

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn rename_no_clobber_leaves_source_intact_when_both_primitives_unsupported() {
        let dir = temp_dir("noclobber-both-unsupported");
        let (a, b) = (dir.join("a"), dir.join("b"));
        fs::write(&a, b"payload").unwrap();

        let result = rename_no_clobber_atomic_first(
            &a,
            &b,
            None,
            |_: &Path, _: &Path| Err(unsupported_io_error()),
            |_: &Path, _: &Path| Err(unsupported_io_error()),
            |_: &Path, _: &FileIdentity| err_unused_remove(),
        );
        assert!(matches!(result, Err(NoClobberError::LinkFailed(_))), "got {result:?}");

        let result = rename_no_clobber_hard_link_first(
            &a,
            &b,
            None,
            |_: &Path, _: &Path| Err(unsupported_io_error()),
            |_: &Path| err_unused_remove(),
            |_: &Path, _: &Path| Err(unsupported_io_error()),
        );
        assert!(matches!(result, Err(NoClobberError::LinkFailed(_))), "got {result:?}");

        assert_eq!(fs::read(&a).unwrap(), b"payload".to_vec(), "the source must survive");
        assert!(path_is_absent(&b), "no destination may be created");

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(any(target_os = "linux", target_os = "android", target_os = "macos", windows))]
    #[test]
    fn atomic_rename_no_replace_native_moves_and_refuses_existing_target() {
        let dir = temp_dir("atomic-rename-native");
        let (a, b) = (dir.join("a"), dir.join("b"));
        fs::write(&a, b"payload").unwrap();

        match atomic_rename_no_replace(&a, &b) {
            Ok(()) => {}
            Err(err) if is_atomic_rename_unsupported(&err) => {
                // The host filesystem (e.g. a container overlay mount) has no
                // no-replace rename: nothing may have been moved.
                assert_eq!(fs::read(&a).unwrap(), b"payload".to_vec(), "the source must be intact");
                assert!(path_is_absent(&b), "no destination may be created");
                let _ = fs::remove_dir_all(&dir);
                return;
            }
            Err(err) => panic!("unexpected atomic rename error: {err:?}"),
        }
        assert!(path_is_absent(&a));
        assert_eq!(fs::read(&b).unwrap(), b"payload".to_vec());

        // An existing target is never replaced.
        let (c, d) = (dir.join("c"), dir.join("d"));
        fs::write(&c, b"new").unwrap();
        fs::write(&d, b"old").unwrap();
        match atomic_rename_no_replace(&c, &d) {
            Err(err) => assert_eq!(err.kind(), ErrorKind::AlreadyExists),
            Ok(()) => panic!("an existing target must be refused"),
        }
        assert_eq!(fs::read(&c).unwrap(), b"new".to_vec());
        assert_eq!(fs::read(&d).unwrap(), b"old".to_vec());

        // A self-rename is refused rather than silently succeeding.
        match atomic_rename_no_replace(&c, &c) {
            Err(err) => assert_eq!(err.kind(), ErrorKind::AlreadyExists),
            Ok(()) => panic!("a self-rename must be refused"),
        }
        assert_eq!(fs::read(&c).unwrap(), b"new".to_vec());

        #[cfg(unix)]
        {
            let dangling = dir.join("dangling");
            symlink_to(&dir.join("dir").join("nowhere"), &dangling);
            match atomic_rename_no_replace(&c, &dangling) {
                Err(err) => assert_eq!(err.kind(), ErrorKind::AlreadyExists),
                Ok(()) => panic!("a dangling symlink target must be refused"),
            }
            assert!(is_symlink(&dangling), "the symlink must survive");
            assert!(path_is_absent(&dir.join("dir").join("nowhere")));
            assert_eq!(fs::read(&c).unwrap(), b"new".to_vec());
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn rename_no_clobber_refuses_self_move() {
        let dir = temp_dir("noclobber-self");
        let a = dir.join("a");
        fs::write(&a, b"payload").unwrap();

        match rename_no_clobber(&a, &a, None) {
            Err(NoClobberError::LinkFailed(err)) => {
                assert_eq!(err.kind(), ErrorKind::AlreadyExists, "a self-move must be refused");
            }
            other => panic!("expected LinkFailed(AlreadyExists), got {other:?}"),
        }
        assert_eq!(fs::read(&a).unwrap(), b"payload".to_vec(), "the file must be intact");

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn rename_no_clobber_atomic_unsupported_falls_back_to_hard_link_and_preserves_swapped_source() {
        let dir = temp_dir("noclobber-atomic-fallback");
        let (a, b) = (dir.join("a"), dir.join("b"));
        fs::write(&a, b"payload").unwrap();

        // (a) Clean fallback: the hard link plus the identity-verified unlink
        // carries the swap when the atomic move is unavailable.
        let id = rename_no_clobber_atomic_first(
            &a,
            &b,
            None,
            |_: &Path, _: &Path| Err(unsupported_io_error()),
            |from: &Path, to: &Path| fs::hard_link(from, to),
            unlink_owned_source,
        )
        .expect("the hard-link fallback must complete the swap");
        assert!(path_is_absent(&a));
        assert_eq!(fs::read(&b).unwrap(), b"payload".to_vec());
        assert!(id.matches_symlink_path(&b));

        // (b) A source swapped after `hard_link` but before the unlink: the
        // replacement must survive instead of being deleted by name.
        let (c, d) = (dir.join("c"), dir.join("d"));
        fs::write(&c, b"payload").unwrap();
        let replacement = dir.join("replacement");
        fs::write(&replacement, b"replacement").unwrap();
        let result = rename_no_clobber_atomic_first(
            &c,
            &d,
            None,
            |_: &Path, _: &Path| Err(unsupported_io_error()),
            |from: &Path, to: &Path| {
                fs::hard_link(from, to)?;
                // The concurrent writer swaps the source name.
                fs::rename(&replacement, from)
            },
            unlink_owned_source,
        );
        assert!(
            matches!(result, Err(NoClobberError::SourceUnlinkFailed(_))),
            "got {result:?}"
        );
        assert_eq!(
            fs::read(&c).unwrap(),
            b"replacement".to_vec(),
            "the swapped-in source must survive"
        );
        assert_eq!(fs::read(&d).unwrap(), b"payload".to_vec(), "the destination keeps the payload");

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn rename_no_clobber_reports_destination_identity_mismatch_when_source_swapped_before_move() {
        // Atomic-first: the source is substituted right before the move, so the
        // file that lands at `to` is not the file that was validated.
        let dir = temp_dir("noclobber-swap-atomic");
        let (a, b) = (dir.join("a"), dir.join("b"));
        let replacement = dir.join("replacement");
        fs::write(&a, b"payload").unwrap();
        fs::write(&replacement, b"replacement").unwrap();
        let result = rename_no_clobber_atomic_first(
            &a,
            &b,
            None,
            |from: &Path, to: &Path| {
                fs::rename(&replacement, from)?;
                fs::rename(from, to)
            },
            |_: &Path, _: &Path| Ok(()),
            |_: &Path, _: &FileIdentity| err_unused_remove(),
        );
        match result {
            Err(NoClobberError::DestinationIdentityMismatch) => {}
            other => panic!("expected DestinationIdentityMismatch, got {other:?}"),
        }
        assert_eq!(
            fs::read(&b).unwrap(),
            b"replacement".to_vec(),
            "the moved replacement must be left untouched"
        );
        let _ = fs::remove_dir_all(&dir);

        // Hard-link-first: the swap lands between validation and the link, so
        // neither the linked replacement nor the source name may be destroyed.
        let dir = temp_dir("noclobber-swap-hardlink");
        let (a, b) = (dir.join("a"), dir.join("b"));
        let replacement = dir.join("replacement");
        fs::write(&a, b"payload").unwrap();
        fs::write(&replacement, b"replacement").unwrap();
        let mut remove_called = false;
        let result = rename_no_clobber_hard_link_first(
            &a,
            &b,
            None,
            |from: &Path, to: &Path| {
                fs::rename(&replacement, from)?;
                fs::hard_link(from, to)
            },
            |_: &Path| {
                remove_called = true;
                Err(std::io::Error::from(ErrorKind::PermissionDenied))
            },
            |_: &Path, _: &Path| err_unused_remove(),
        );
        match result {
            Err(NoClobberError::DestinationIdentityMismatch) => {}
            other => panic!("expected DestinationIdentityMismatch, got {other:?}"),
        }
        assert!(!remove_called, "a mismatch must stop before the source unlink");
        assert_eq!(
            fs::read(&b).unwrap(),
            b"replacement".to_vec(),
            "the linked replacement must be left untouched"
        );
        assert_eq!(
            fs::read(&a).unwrap(),
            b"replacement".to_vec(),
            "the replacement at the source name must survive"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn unix_paths_accept_trailing_periods_and_reject_trailing_slash_or_dot_components() {
        use std::ffi::OsString;
        use std::os::unix::ffi::OsStringExt;

        let dir = temp_dir("unix-paths");
        let owned = dir.join("owned");
        let id = write_new_synced(&owned, b"ours").unwrap();

        // Empty path, trailing slash, and exact `.` / `..` final components are
        // refused, leaving the owned file untouched.
        let rejected: Vec<PathBuf> = vec![
            PathBuf::from(""),
            PathBuf::from(format!("{}/", owned.display())),
            dir.join("."),
            dir.join(".."),
            dir.clone(),
            PathBuf::from(OsString::from_vec(format!("{}/.", dir.display()).into_bytes())),
            PathBuf::from(OsString::from_vec(format!("{}/..", dir.display()).into_bytes())),
        ];
        for path in &rejected {
            assert!(
                !remove_if_owned_regular_file(path, &id),
                "path {path:?} must be refused"
            );
            assert!(!matches!(
                rename_no_clobber(&owned, path, None),
                Ok(_)
            ), "path {path:?} must not be a rename destination");
        }
        assert_eq!(fs::read(&owned).unwrap(), b"ours".to_vec(), "the owned file must be untouched");
        assert!(id.matches_symlink_path(&owned));

        // Legitimate names ending in periods are accepted.
        for name in ["project.", "project.."] {
            let target = dir.join(name);
            assert!(rename_no_clobber(&owned, &target, None).is_ok(), "{name} must be movable");
            let moved_id = FileIdentity::from_symlink_path(&target).unwrap();
            assert!(remove_if_owned_regular_file(&target, &moved_id), "{name} must be removable");
            assert!(path_is_absent(&target), "{name} must be gone");
            // Put the payload back for the next round.
            write_new_synced(&owned, b"ours").unwrap();
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn copy_new_synced_streams_multi_chunk_and_refuses_symlinks_and_existing_dest() {
        let dir = temp_dir("copy-new-synced");
        let source = dir.join("source.sqlite");
        let dest = dir.join("dest.sqlite");
        // Well over the 64 KiB `std::io::copy` stack buffer, so the copy really
        // streams in several chunks.
        let payload: Vec<u8> = (0..256 * 1024u32).map(|i| (i % 251) as u8).collect();
        fs::write(&source, &payload).unwrap();

        let id = copy_new_synced(&source, &dest).unwrap();
        assert_eq!(fs::read(&dest).unwrap(), payload, "the copy must be byte-for-byte");
        assert!(id.matches_symlink_path(&dest), "the returned identity must pin the copy");

        // An existing destination is never clobbered.
        let occupied = dir.join("occupied.sqlite");
        fs::write(&occupied, b"keep me").unwrap();
        assert_eq!(copy_new_synced(&source, &occupied).unwrap_err(), RepositoryError::Internal);
        assert_eq!(fs::read(&occupied).unwrap(), b"keep me".to_vec());

        // A directory source is refused before the destination is created.
        let subdir = dir.join("subdir");
        fs::create_dir_all(&subdir).unwrap();
        let fresh = dir.join("fresh.sqlite");
        assert_eq!(copy_new_synced(&subdir, &fresh).unwrap_err(), RepositoryError::Internal);
        assert!(path_is_absent(&fresh), "nothing may be created for a directory source");

        #[cfg(unix)]
        {
            // A symlink source is refused without following it.
            let link_source = dir.join("link-source");
            symlink_to(&source, &link_source);
            assert_eq!(copy_new_synced(&link_source, &fresh).unwrap_err(), RepositoryError::Internal);
            assert!(path_is_absent(&fresh), "nothing may be created for a symlink source");

            // A symlink destination is refused, leaving the link and its target.
            let target = dir.join("link-target");
            fs::write(&target, b"target-bytes").unwrap();
            let link_dest = dir.join("link-dest");
            symlink_to(&target, &link_dest);
            assert_eq!(copy_new_synced(&source, &link_dest).unwrap_err(), RepositoryError::Internal);
            assert!(is_symlink(&link_dest), "the symlink must survive");
            assert_eq!(fs::read(&target).unwrap(), b"target-bytes".to_vec(), "nothing may be written through it");
        }

        let _ = fs::remove_dir_all(&dir);
    }

    /// A `Read` that yields one chunk, then fails, so the partial write can be
    /// inspected before cleanup.
    struct FailingReader {
        chunk: Vec<u8>,
        sent: bool,
    }

    impl std::io::Read for FailingReader {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.sent {
                return Err(std::io::Error::from(ErrorKind::BrokenPipe));
            }
            let n = self.chunk.len().min(buf.len());
            buf[..n].copy_from_slice(&self.chunk[..n]);
            self.sent = true;
            Ok(n)
        }
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn write_new_synced_from_reader_cleans_up_on_mid_stream_error_and_preserves_replacement() {
        let dir = temp_dir("write-reader-error");

        // (a) No swap: the partially written destination is removed.
        let clean = dir.join("clean");
        let mut reader = FailingReader { chunk: vec![7u8; 4096], sent: false };
        assert_eq!(
            write_new_synced_from_reader(&clean, &mut reader).unwrap_err(),
            RepositoryError::Internal
        );
        assert!(path_is_absent(&clean), "the owned partial file must be cleaned up");

        // (b) A replacement swapped onto the name before the error survives:
        // cleanup is pinned to the identity this call created.
        let swapped = dir.join("swapped");
        let replacement = dir.join("replacement");
        fs::write(&replacement, b"replacement").unwrap();
        // Yields one chunk, swaps the destination name, then fails.
        struct SwappingReader {
            chunk: Vec<u8>,
            sent: bool,
            replacement: PathBuf,
            target: PathBuf,
        }
        impl std::io::Read for SwappingReader {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                if self.sent {
                    return Err(std::io::Error::from(ErrorKind::BrokenPipe));
                }
                let n = self.chunk.len().min(buf.len());
                buf[..n].copy_from_slice(&self.chunk[..n]);
                self.sent = true;
                // A concurrent writer installs its own file under the name.
                fs::rename(&self.replacement, &self.target)?;
                Ok(n)
            }
        }
        let mut swapping = SwappingReader {
            chunk: vec![7u8; 4096],
            sent: false,
            replacement,
            target: swapped.clone(),
        };
        assert_eq!(
            write_new_synced_from_reader(&swapped, &mut swapping).unwrap_err(),
            RepositoryError::Internal
        );
        assert_eq!(
            fs::read(&swapped).unwrap(),
            b"replacement".to_vec(),
            "the concurrent replacement must survive cleanup"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// Creates a minimal, self-contained SQLite database with one row of
    /// `payload`, so a snapshot has verifiable content.
    #[cfg(any(unix, windows))]
    fn seeded_db(path: &Path, payload: &str) {
        let conn = Connection::open(path).unwrap();
        conn.execute_batch(
            "CREATE TABLE projects (id INTEGER PRIMARY KEY, name TEXT NOT NULL);",
        )
        .unwrap();
        conn.execute("INSERT INTO projects (name) VALUES (?1)", [payload]).unwrap();
    }

    /// Reads the single `projects.name` value of a database snapshot.
    #[cfg(any(unix, windows))]
    fn project_name(path: &Path) -> String {
        let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        conn.query_row("SELECT name FROM projects", [], |row| row.get::<_, String>(0)).unwrap()
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn snapshot_to_replaces_existing_regular_destination_and_preserves_on_failure() {
        let dir = temp_dir("snapshot-replace");
        let source = dir.join("live.sqlite");
        let dest = dir.join("safety.sqlite");
        let tmp = dest.with_extension("sqlite.tmp");
        let prior = append_suffix(&dest, ".prior.tmp");
        seeded_db(&source, "first");

        // (a) A fresh destination is created and verifies.
        snapshot_to(&source, &dest).unwrap();
        assert_eq!(project_name(&dest), "first");
        assert!(path_is_absent(&tmp), "no staging leftover");
        assert!(path_is_absent(&prior), "no prior leftover without a replacement");

        // (b) An existing regular destination is replaced, and `.prior.tmp` — the
        // displaced copy — is cleaned up after the promotion succeeds.
        let conn = Connection::open(&source).unwrap();
        conn.execute("UPDATE projects SET name = 'second'", []).unwrap();
        drop(conn);
        snapshot_to(&source, &dest).unwrap();
        assert_eq!(project_name(&dest), "second", "the new snapshot must be promoted");
        assert!(path_is_absent(&tmp));
        assert!(path_is_absent(&prior), "the displaced copy is removed after promotion");

        // (c) A corrupt source preserves the existing regular destination and
        // leaves no staging file behind.
        let corrupt = dir.join("corrupt.sqlite");
        fs::write(&corrupt, b"not a sqlite database").unwrap();
        assert!(snapshot_to(&corrupt, &dest).is_err());
        assert_eq!(project_name(&dest), "second", "a failed snapshot must not touch the destination");
        assert!(path_is_absent(&tmp), "the owned staging file must be cleaned up");
        assert!(path_is_absent(&prior));

        // (d) A directory at `dest_path`, `tmp_path`, or `prior_path` is refused
        // and preserved untouched.
        let dir_dest = dir.join("dir-dest.sqlite");
        fs::create_dir_all(&dir_dest).unwrap();
        assert_eq!(snapshot_to(&source, &dir_dest).unwrap_err(), RepositoryError::Internal);
        assert!(dir_dest.is_dir(), "a directory at dest_path must survive");

        let dir_tmp_dest = dir.join("dir-tmp.sqlite");
        let dir_tmp = dir_tmp_dest.with_extension("sqlite.tmp");
        fs::create_dir_all(&dir_tmp).unwrap();
        assert_eq!(snapshot_to(&source, &dir_tmp_dest).unwrap_err(), RepositoryError::Internal);
        assert!(dir_tmp.is_dir(), "a directory at tmp_path must survive");
        assert!(path_is_absent(&dir_tmp_dest), "nothing may be promoted over a directory temp");

        let dir_prior_dest = dir.join("dir-prior.sqlite");
        fs::write(&dir_prior_dest, b"existing-dest").unwrap();
        let dir_prior = append_suffix(&dir_prior_dest, ".prior.tmp");
        fs::create_dir_all(&dir_prior).unwrap();
        assert_eq!(snapshot_to(&source, &dir_prior_dest).unwrap_err(), RepositoryError::Internal);
        assert!(dir_prior.is_dir(), "a directory at prior_path must survive");
        assert_eq!(
            fs::read(&dir_prior_dest).unwrap(),
            b"existing-dest".to_vec(),
            "the prior directory must be refused before the destination is displaced"
        );

        // (e) A source that aliases the destination — same path, or a hard link —
        // is refused before anything is written.
        assert_eq!(snapshot_to(&source, &source).unwrap_err(), RepositoryError::Internal);
        assert_eq!(project_name(&source), "second", "the source must survive an aliasing snapshot");
        let hard = dir.join("hard.sqlite");
        fs::hard_link(&source, &hard).unwrap();
        assert_eq!(snapshot_to(&source, &hard).unwrap_err(), RepositoryError::Internal);
        assert!(path_is_absent(&append_suffix(&hard, ".prior.tmp")), "no displaced copy of an alias");
        assert!(path_is_absent(&hard.with_extension("sqlite.tmp")));
        assert_eq!(project_name(&source), "second");
        assert_eq!(project_name(&hard), "second");

        // A destination equal to one of the source's reserved sidecar paths —
        // `-wal`, `-shm`, or `-journal`, present or absent — or hard-linked to
        // one, is refused before anything is created, displaced, or cleared.
        for suffix in SQLITE_SIDECAR_SUFFIXES {
            let sidecar = append_suffix(&source, suffix);
            assert!(path_is_absent(&sidecar), "the {suffix} sidecar starts absent");
            assert_eq!(snapshot_to(&source, &sidecar).unwrap_err(), RepositoryError::Internal);
            assert!(path_is_absent(&sidecar), "an absent {suffix} sidecar must stay absent");
            assert!(
                path_is_absent(&sidecar.with_extension("sqlite.tmp")),
                "no staging file may appear for a {suffix} sidecar destination"
            );

            let sidecar_bytes = format!("live{suffix}-bytes").into_bytes();
            fs::write(&sidecar, &sidecar_bytes).unwrap();
            assert_eq!(snapshot_to(&source, &sidecar).unwrap_err(), RepositoryError::Internal);
            assert_eq!(
                fs::read(&sidecar).unwrap(),
                sidecar_bytes,
                "an existing {suffix} sidecar must survive byte-for-byte"
            );
            assert!(path_is_absent(&sidecar.with_extension("sqlite.tmp")));
            assert!(path_is_absent(&append_suffix(&sidecar, ".prior.tmp")));

            let hard_sidecar = dir.join(format!("hard-sidecar{suffix}.sqlite"));
            fs::hard_link(&sidecar, &hard_sidecar).unwrap();
            assert_eq!(
                snapshot_to(&source, &hard_sidecar).unwrap_err(),
                RepositoryError::Internal
            );
            assert_eq!(fs::read(&sidecar).unwrap(), sidecar_bytes);
            assert_eq!(fs::read(&hard_sidecar).unwrap(), sidecar_bytes);
            assert!(path_is_absent(&hard_sidecar.with_extension("sqlite.tmp")));
            assert!(path_is_absent(&append_suffix(&hard_sidecar, ".prior.tmp")));
            fs::remove_file(&hard_sidecar).unwrap();

            // A participating `.prior.tmp` — or a staging-sidecar slot — hard-linked
            // to the source sidecar is refused before the existing destination is
            // displaced or the staging sidecar is cleared.
            let alias_dest = dir.join(format!("alias-dest{suffix}.sqlite"));
            fs::write(&alias_dest, b"keep-dest").unwrap();
            let alias_prior = append_suffix(&alias_dest, ".prior.tmp");
            fs::hard_link(&sidecar, &alias_prior).unwrap();
            assert_eq!(snapshot_to(&source, &alias_dest).unwrap_err(), RepositoryError::Internal);
            assert_eq!(fs::read(&sidecar).unwrap(), sidecar_bytes);
            assert_eq!(fs::read(&alias_dest).unwrap(), b"keep-dest".to_vec());
            fs::remove_file(&alias_prior).unwrap();

            let alias_staging = append_suffix(&alias_dest.with_extension("sqlite.tmp"), "-wal");
            fs::hard_link(&sidecar, &alias_staging).unwrap();
            assert_eq!(snapshot_to(&source, &alias_dest).unwrap_err(), RepositoryError::Internal);
            assert_eq!(fs::read(&sidecar).unwrap(), sidecar_bytes);
            assert_eq!(fs::read(&alias_dest).unwrap(), b"keep-dest".to_vec());
            fs::remove_file(&alias_staging).unwrap();
            fs::remove_file(&alias_dest).unwrap();
            fs::remove_file(&sidecar).unwrap();
        }

        // (f) Substituting the staging file at `BeforeOpenDest` with a hard link
        // to an existing regular destination — or with a freshly created foreign
        // regular file — must not overwrite that destination: `SQLITE_OPEN_NOFOLLOW`
        // accepts a hard link, so the ownership recheck right after the open and
        // the pinned inode are what stop the backup from writing to it.
        let hard_dest = dir.join("hard-dest.sqlite");
        seeded_db(&hard_dest, "prior-untouched");
        let hard_dest_bytes = fs::read(&hard_dest).unwrap();
        let hard_dest_id = FileIdentity::from_symlink_path(&hard_dest).unwrap();
        let hard_tmp = hard_dest.with_extension("sqlite.tmp");
        let hard_dest_for_hook = hard_dest.clone();
        let hard_tmp_for_hook = hard_tmp.clone();
        let mut hook_ran = false;
        assert_eq!(
            snapshot_to_with(
                &source,
                &hard_dest,
                |stage| {
                    if stage != SnapshotStage::BeforeOpenDest {
                        return;
                    }
                    hook_ran = true;
                    fs::remove_file(&hard_tmp_for_hook).unwrap();
                    fs::hard_link(&hard_dest_for_hook, &hard_tmp_for_hook).unwrap();
                },
                false,
            )
            .unwrap_err(),
            RepositoryError::Internal
        );
        assert!(hook_ran, "the BeforeOpenDest hard-link substitution must run");
        assert_eq!(
            fs::read(&hard_dest).unwrap(),
            hard_dest_bytes,
            "the prior destination must not be written through the hard link"
        );
        assert_eq!(
            project_name(&hard_dest),
            "prior-untouched",
            "the prior destination must be untouched in place"
        );
        assert!(is_regular_file(&hard_tmp), "the substituted entry must survive");
        assert!(
            hard_dest_id.matches_symlink_path(&hard_tmp),
            "the substituted hard link is not this call's file"
        );
        assert!(
            path_is_absent(&append_suffix(&hard_dest, ".prior.tmp")),
            "nothing may be displaced on a staging substitution failure"
        );

        // A freshly written foreign regular file at the staging path must also
        // be refused: the pinned inode keeps the original staging file allocated
        // on Unix, so recycling `(dev, ino)` cannot make the new file pass the
        // ownership check.
        let recycled_dest = dir.join("recycled-dest.sqlite");
        seeded_db(&recycled_dest, "recycled-prior");
        let recycled_dest_bytes = fs::read(&recycled_dest).unwrap();
        let recycled_tmp = recycled_dest.with_extension("sqlite.tmp");
        let recycled_tmp_for_hook = recycled_tmp.clone();
        let mut hook_ran = false;
        assert_eq!(
            snapshot_to_with(
                &source,
                &recycled_dest,
                |stage| {
                    if stage != SnapshotStage::BeforeOpenDest {
                        return;
                    }
                    hook_ran = true;
                    fs::remove_file(&recycled_tmp_for_hook).unwrap();
                    fs::write(&recycled_tmp_for_hook, b"foreign-staging").unwrap();
                },
                false,
            )
            .unwrap_err(),
            RepositoryError::Internal
        );
        assert!(hook_ran, "the BeforeOpenDest foreign-file substitution must run");
        assert_eq!(
            fs::read(&recycled_dest).unwrap(),
            recycled_dest_bytes,
            "the prior destination must stay untouched"
        );
        assert_eq!(
            fs::read(&recycled_tmp).unwrap(),
            b"foreign-staging".to_vec(),
            "the foreign staging entry must be preserved untouched"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn snapshot_to_preserves_or_recovers_prior_destination_on_promotion_and_sync_errors() {
        let dir = temp_dir("snapshot-prior");
        let source = dir.join("live.sqlite");
        seeded_db(&source, "live");

        // (a) Promotion fails with `LinkFailed` while `dest_path` is absent: the
        // displaced prior snapshot is restored back to `dest_path`.
        let dest = dir.join("recover.sqlite");
        let tmp = dest.with_extension("sqlite.tmp");
        let prior = append_suffix(&dest, ".prior.tmp");
        seeded_db(&dest, "prior");
        let doomed_tmp = dir.join("doomed.sqlite.tmp");
        fs::write(&doomed_tmp, b"replacement-tmp").unwrap();
        assert_eq!(
            snapshot_to_with(
                &source,
                &dest,
                |stage| {
                    if stage != SnapshotStage::BeforePromote {
                        return;
                    }
                    // The staging file is substituted, so the promotion's
                    // source-identity check fails with `LinkFailed`.
                    fs::remove_file(&tmp).unwrap();
                    fs::rename(&doomed_tmp, &tmp).unwrap();
                },
                false,
            )
            .unwrap_err(),
            RepositoryError::Internal
        );
        assert_eq!(project_name(&dest), "prior", "the prior snapshot must be restored to dest_path");
        assert!(path_is_absent(&prior), "the displaced copy is gone once it is back in place");

        // (b) A concurrent regular file lands at `dest_path` before promotion: the
        // promotion fails with `LinkFailed`, and both the concurrent entry and the
        // prior snapshot at `<dest>.prior.tmp` survive.
        let contested = dir.join("contested.sqlite");
        seeded_db(&contested, "prior");
        let contested_tmp = contested.with_extension("sqlite.tmp");
        let contested_prior = append_suffix(&contested, ".prior.tmp");
        let concurrent = dir.join("concurrent.sqlite");
        fs::write(&concurrent, b"concurrent-entry").unwrap();
        assert_eq!(
            snapshot_to_with(
                &source,
                &contested,
                |stage| {
                    if stage != SnapshotStage::BeforePromote {
                        return;
                    }
                    fs::rename(&concurrent, &contested).unwrap();
                },
                false,
            )
            .unwrap_err(),
            RepositoryError::Internal
        );
        assert_eq!(
            fs::read(&contested).unwrap(),
            b"concurrent-entry".to_vec(),
            "the concurrent entry must survive untouched"
        );
        assert_eq!(project_name(&contested_prior), "prior", "the prior snapshot must be retained");
        assert!(path_is_absent(&contested_tmp), "the owned staging file is cleaned up");

        // (c) A failing parent-directory sync after promotion reports the error
        // and retains `<dest>.prior.tmp` beside the newly promoted snapshot.
        let unsynced = dir.join("unsynced.sqlite");
        seeded_db(&unsynced, "prior");
        let unsynced_prior = append_suffix(&unsynced, ".prior.tmp");
        assert_eq!(
            snapshot_to_with(&source, &unsynced, |_| {}, true).unwrap_err(),
            RepositoryError::Internal
        );
        assert_eq!(project_name(&unsynced), "live", "the new snapshot is promoted");
        assert_eq!(
            project_name(&unsynced_prior),
            "prior",
            "a failed sync must retain the prior snapshot"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn snapshot_to_refuses_symlink_destination_and_temp_targets() {
        let dir = temp_dir("snapshot-symlink-dest");
        let source = dir.join("live.sqlite");
        seeded_db(&source, "live");
        let source_bytes = fs::read(&source).unwrap();
        let other = dir.join("other.sqlite");
        fs::write(&other, b"other-regular").unwrap();

        // (a) `dest_path` is a symlink alias pointing at the source.
        let alias_dest = dir.join("alias-dest.sqlite");
        symlink_to(&source, &alias_dest);
        assert_eq!(snapshot_to(&source, &alias_dest).unwrap_err(), RepositoryError::Internal);
        assert!(is_symlink(&alias_dest), "the symlink alias must survive");
        assert_eq!(fs::read(&source).unwrap(), source_bytes, "the source must be untouched");
        assert!(path_is_absent(&alias_dest.with_extension("sqlite.tmp")));

        // (b) `tmp_path` is a symlink alias pointing at the source.
        let alias_tmp_dest = dir.join("alias-tmp.sqlite");
        let alias_tmp = alias_tmp_dest.with_extension("sqlite.tmp");
        symlink_to(&source, &alias_tmp);
        assert_eq!(snapshot_to(&source, &alias_tmp_dest).unwrap_err(), RepositoryError::Internal);
        assert!(is_symlink(&alias_tmp), "the temp symlink alias must survive");
        assert!(path_is_absent(&alias_tmp_dest), "nothing may be promoted");
        assert_eq!(fs::read(&source).unwrap(), source_bytes);

        // (c) `dest_path` is a dangling symlink, then a symlink to another regular
        // file: neither is followed, deleted, or replaced.
        let dangling_dest = dir.join("dangling-dest.sqlite");
        let nowhere = dir.join("nowhere.sqlite");
        symlink_to(&nowhere, &dangling_dest);
        assert_eq!(snapshot_to(&source, &dangling_dest).unwrap_err(), RepositoryError::Internal);
        assert!(is_symlink(&dangling_dest));
        assert!(path_is_absent(&nowhere), "nothing may be created through the link");

        let pointing_dest = dir.join("pointing-dest.sqlite");
        symlink_to(&other, &pointing_dest);
        assert_eq!(snapshot_to(&source, &pointing_dest).unwrap_err(), RepositoryError::Internal);
        assert!(is_symlink(&pointing_dest));
        assert_eq!(fs::read(&other).unwrap(), b"other-regular".to_vec(), "the link target must be untouched");

        // (d) `tmp_path` is a dangling symlink, then a symlink to another regular
        // file; an existing regular `dest_path` is preserved in both cases.
        let dangling_tmp_dest = dir.join("dangling-tmp.sqlite");
        seeded_db(&dangling_tmp_dest, "existing-dest");
        let dangling_tmp = dangling_tmp_dest.with_extension("sqlite.tmp");
        symlink_to(&nowhere, &dangling_tmp);
        assert_eq!(snapshot_to(&source, &dangling_tmp_dest).unwrap_err(), RepositoryError::Internal);
        assert!(is_symlink(&dangling_tmp));
        assert!(path_is_absent(&nowhere));
        assert_eq!(project_name(&dangling_tmp_dest), "existing-dest");

        let pointing_tmp_dest = dir.join("pointing-tmp.sqlite");
        seeded_db(&pointing_tmp_dest, "existing-dest");
        let pointing_tmp = pointing_tmp_dest.with_extension("sqlite.tmp");
        symlink_to(&other, &pointing_tmp);
        assert_eq!(snapshot_to(&source, &pointing_tmp_dest).unwrap_err(), RepositoryError::Internal);
        assert!(is_symlink(&pointing_tmp));
        assert_eq!(fs::read(&other).unwrap(), b"other-regular".to_vec());
        assert_eq!(project_name(&pointing_tmp_dest), "existing-dest");

        // (e) `<dest>.prior.tmp` is a symlink while an existing regular destination
        // is being replaced: the link is refused and nothing is displaced.
        let symlink_prior_dest = dir.join("symlink-prior.sqlite");
        seeded_db(&symlink_prior_dest, "existing-dest");
        let symlink_prior = append_suffix(&symlink_prior_dest, ".prior.tmp");
        symlink_to(&other, &symlink_prior);
        assert_eq!(snapshot_to(&source, &symlink_prior_dest).unwrap_err(), RepositoryError::Internal);
        assert!(is_symlink(&symlink_prior), "the prior symlink must survive");
        assert_eq!(fs::read(&other).unwrap(), b"other-regular".to_vec());
        assert_eq!(project_name(&symlink_prior_dest), "existing-dest");

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn snapshot_to_refuses_symlink_source_and_symlink_source_sidecars() {
        let dir = temp_dir("snapshot-symlink-source");
        let real_source = dir.join("real.sqlite");
        seeded_db(&real_source, "real");
        let real_bytes = fs::read(&real_source).unwrap();
        let dest = dir.join("safety.sqlite");
        let tmp = dest.with_extension("sqlite.tmp");

        // (a) A symlinked source is refused without touching its target.
        let linked_source = dir.join("linked.sqlite");
        symlink_to(&real_source, &linked_source);
        assert_eq!(snapshot_to(&linked_source, &dest).unwrap_err(), RepositoryError::Internal);
        assert!(is_symlink(&linked_source));
        assert_eq!(fs::read(&real_source).unwrap(), real_bytes, "the link target must be untouched");
        assert!(path_is_absent(&dest), "no destination may be created");
        assert!(path_is_absent(&tmp));

        // (b) Each source sidecar being a symlink refuses the snapshot, leaving
        // the link and its target untouched and both output names absent.
        let target = dir.join("sidecar-target");
        fs::write(&target, b"sidecar-target-bytes").unwrap();
        for suffix in SQLITE_SIDECAR_SUFFIXES {
            let sidecar = append_suffix(&real_source, suffix);
            symlink_to(&target, &sidecar);
            assert_eq!(
                snapshot_to(&real_source, &dest).unwrap_err(),
                RepositoryError::Internal,
                "a symlinked {suffix} must refuse the snapshot"
            );
            assert!(is_symlink(&sidecar), "the source sidecar symlink must survive");
            assert_eq!(fs::read(&target).unwrap(), b"sidecar-target-bytes".to_vec());
            assert_eq!(fs::read(&real_source).unwrap(), real_bytes);
            assert!(path_is_absent(&dest), "no destination may be created");
            assert!(path_is_absent(&tmp));
            fs::remove_file(&sidecar).unwrap();
        }

        // (c) `verify_snapshot` refuses a symlinked database and a regular
        // database with a symlinked sidecar.
        assert_eq!(verify_snapshot(&linked_source).unwrap_err(), RepositoryError::IntegrityFailed);
        for suffix in SQLITE_SIDECAR_SUFFIXES {
            let sidecar = append_suffix(&real_source, suffix);
            symlink_to(&target, &sidecar);
            assert_eq!(
                verify_snapshot(&real_source).unwrap_err(),
                RepositoryError::IntegrityFailed,
                "a symlinked {suffix} must fail verification"
            );
            assert!(is_symlink(&sidecar));
            assert_eq!(fs::read(&target).unwrap(), b"sidecar-target-bytes".to_vec());
            fs::remove_file(&sidecar).unwrap();
        }
        verify_snapshot(&real_source).unwrap();

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn snapshot_to_and_verify_snapshot_refuse_symlink_substituted_before_sqlite_open() {
        let dir = temp_dir("snapshot-nofollow");
        let source = dir.join("live.sqlite");
        seeded_db(&source, "live");

        // (a) The source is replaced with a symlink immediately before the
        // read-only open: `SQLITE_OPEN_NOFOLLOW` rejects it, the target is never
        // read, and the substituted link survives.
        let external = dir.join("external.sqlite");
        seeded_db(&external, "external");
        let external_bytes = fs::read(&external).unwrap();
        let dest = dir.join("safety.sqlite");
        let tmp = dest.with_extension("sqlite.tmp");
        let source_for_hook = source.clone();
        let external_for_hook = external.clone();
        let mut hook_ran = false;
        assert_eq!(
            snapshot_to_with(
                &source,
                &dest,
                |stage| {
                    if stage != SnapshotStage::BeforeOpenSource {
                        return;
                    }
                    hook_ran = true;
                    fs::remove_file(&source_for_hook).unwrap();
                    symlink_to(&external_for_hook, &source_for_hook);
                },
                false,
            )
            .unwrap_err(),
            RepositoryError::Internal
        );
        assert!(hook_ran, "the BeforeOpenSource substitution must run");
        assert!(is_symlink(&source), "the substituted symlink must survive");
        assert_eq!(fs::read(&external).unwrap(), external_bytes, "the target must never be read");
        assert!(path_is_absent(&dest), "no snapshot may be promoted");
        assert!(path_is_absent(&tmp), "the owned staging file must be cleaned up");
        assert!(
            path_is_absent(&append_suffix(&external, "-journal")),
            "the target must never be opened"
        );

        // (b) The staging path is replaced with a symlink immediately before the
        // read-write open: the open is rejected, the target is never written,
        // and the planted link is not this call's file, so it is preserved. A
        // fresh regular source is used because (a) left `source` a symlink.
        let source2 = dir.join("live2.sqlite");
        seeded_db(&source2, "live2");
        let dest2 = dir.join("safety2.sqlite");
        let tmp2 = dest2.with_extension("sqlite.tmp");
        let external2 = dir.join("external2.sqlite");
        seeded_db(&external2, "external2");
        let external2_bytes = fs::read(&external2).unwrap();
        let tmp2_for_hook = tmp2.clone();
        let external2_for_hook = external2.clone();
        let mut hook_ran = false;
        assert_eq!(
            snapshot_to_with(
                &source2,
                &dest2,
                |stage| {
                    if stage != SnapshotStage::BeforeOpenDest {
                        return;
                    }
                    hook_ran = true;
                    fs::remove_file(&tmp2_for_hook).unwrap();
                    symlink_to(&external2_for_hook, &tmp2_for_hook);
                },
                false,
            )
            .unwrap_err(),
            RepositoryError::Internal
        );
        assert!(hook_ran, "the BeforeOpenDest substitution must run");
        assert!(is_symlink(&tmp2), "the substituted staging link must be preserved");
        assert_eq!(fs::read_link(&tmp2).unwrap(), external2, "the planted link must keep its target");
        assert_eq!(fs::read(&external2).unwrap(), external2_bytes, "the temp target must be untouched");
        assert!(path_is_absent(&dest2), "nothing may be promoted");

        // (c) `verify_snapshot_with` refuses a path swapped for a symlink right
        // before its SQLite open, so the target is never read.
        let verified = dir.join("verified.sqlite");
        seeded_db(&verified, "verified");
        let external3 = dir.join("external3.sqlite");
        seeded_db(&external3, "external3");
        let external3_bytes = fs::read(&external3).unwrap();
        let verified_for_hook = verified.clone();
        let external3_for_hook = external3.clone();
        let mut hook_ran = false;
        assert_eq!(
            verify_snapshot_with(&verified, || {
                hook_ran = true;
                fs::remove_file(&verified_for_hook).unwrap();
                symlink_to(&external3_for_hook, &verified_for_hook);
            })
            .unwrap_err(),
            RepositoryError::IntegrityFailed
        );
        assert!(hook_ran, "the verification substitution must run");
        assert!(is_symlink(&verified), "the substituted symlink must survive");
        assert_eq!(fs::read(&external3).unwrap(), external3_bytes);
        assert!(
            path_is_absent(&append_suffix(&external3, "-wal")),
            "the target must never be opened for verification"
        );

        // (d) A sidecar planted as a symlink between the pre-inspection and the
        // verification open is caught by the no-follow open.
        let verified2 = dir.join("verified2.sqlite");
        seeded_db(&verified2, "verified2");
        let wal_target = dir.join("wal-target");
        fs::write(&wal_target, b"wal-target-bytes").unwrap();
        let verified2_for_hook = verified2.clone();
        let wal_target_for_hook = wal_target.clone();
        let mut hook_ran = false;
        assert_eq!(
            verify_snapshot_with(&verified2, || {
                hook_ran = true;
                symlink_to(&wal_target_for_hook, &append_suffix(&verified2_for_hook, "-wal"));
            })
            .unwrap_err(),
            RepositoryError::IntegrityFailed
        );
        assert!(hook_ran, "the sidecar substitution must run");
        assert_eq!(fs::read(&wal_target).unwrap(), b"wal-target-bytes".to_vec());
        assert!(is_symlink(&append_suffix(&verified2, "-wal")));

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn sidecar_and_marker_helpers_refuse_directories_and_unowned_replacements() {
        let dir = temp_dir("sidecar-marker-dirs");
        let db = dir.join("live.sqlite");
        seeded_db(&db, "live");

        // (a) `ensure_sidecars_isolated` refuses a directory at any sidecar, in
        // both WAL-preservation modes.
        for (suffix, name) in [("-wal", "wal"), ("-shm", "shm"), ("-journal", "journal")] {
            let sidecar = append_suffix(&db, suffix);
            fs::create_dir_all(&sidecar).unwrap();
            for preserve in [true, false] {
                assert_eq!(
                    ensure_sidecars_isolated(&db, preserve).unwrap_err(),
                    RepositoryError::Internal,
                    "a directory at -{name} must be refused"
                );
            }
            assert!(sidecar.is_dir(), "the directory must survive");
            assert!(!sidecars_are_safe(&db), "a sidecar directory is unsafe");
            fs::remove_dir_all(&sidecar).unwrap();
        }
        assert!(sidecars_are_safe(&db), "absent sidecars are safe");

        // A regular sidecar is removed when it is ours, so a database can be
        // opened in isolation.
        fs::write(append_suffix(&db, "-wal"), b"wal-bytes").unwrap();
        fs::write(append_suffix(&db, "-shm"), b"shm-bytes").unwrap();
        assert_eq!(
            ensure_sidecars_isolated(&db, true).unwrap_err(),
            RepositoryError::Internal,
            "a non-empty WAL must never be deleted when it is preserved"
        );
        assert_eq!(
            fs::read(append_suffix(&db, "-wal")).unwrap(),
            b"wal-bytes".to_vec(),
            "the preserved WAL must survive untouched"
        );
        assert_eq!(
            fs::read(append_suffix(&db, "-shm")).unwrap(),
            b"shm-bytes".to_vec(),
            "neither sidecar may be removed while the WAL is refused"
        );
        ensure_sidecars_isolated(&db, false).unwrap();
        assert!(path_is_absent(&append_suffix(&db, "-wal")));
        assert!(path_is_absent(&append_suffix(&db, "-shm")));

        // A WAL observed empty that becomes non-empty before removal (renamed
        // over, unlinked and recreated, or appended in place) is never deleted,
        // and neither is the SHM.
        let (wal, shm) = (append_suffix(&db, "-wal"), append_suffix(&db, "-shm"));
        let substitute = dir.join("substitute-wal");
        type WalSwap = fn(&Path, &Path);
        let swaps: [(WalSwap, &[u8]); 3] = [
            (|wal, sub| {
                fs::write(sub, b"committed-wal-frames").unwrap();
                fs::rename(sub, wal).unwrap();
            }, b"committed-wal-frames"),
            (|wal, _| {
                fs::remove_file(wal).unwrap();
                fs::write(wal, b"recreated-nonempty-wal").unwrap();
            }, b"recreated-nonempty-wal"),
            (|wal, _| fs::write(wal, b"appended-wal-frames").unwrap(), b"appended-wal-frames"),
        ];
        for (swap, expected) in swaps {
            fs::write(&wal, b"").unwrap();
            fs::write(&shm, b"shm-bytes").unwrap();
            let mut hook_ran = false;
            assert_eq!(
                ensure_sidecars_isolated_with(&db, true, || {
                    swap(&wal, &substitute);
                    hook_ran = true;
                })
                .unwrap_err(),
                RepositoryError::Internal
            );
            assert!(hook_ran);
            assert_eq!(fs::read(&wal).unwrap(), expected.to_vec(), "the non-empty WAL must survive");
            assert_eq!(fs::read(&shm).unwrap(), b"shm-bytes".to_vec(), "the SHM must survive");
        }
        fs::remove_file(&wal).unwrap();
        fs::remove_file(&shm).unwrap();

        // (b) `stash_recovery_sidecars` refuses a directory at any live or stash
        // name without moving the sibling regular sidecars.
        for (suffix, name) in [
            ("-wal", "wal"),
            ("-shm", "shm"),
            ("-journal", "journal"),
            (".retry-wal", "retry-wal"),
            (".retry-shm", "retry-shm"),
        ] {
            let blocked = append_suffix(&db, suffix);
            fs::create_dir_all(&blocked).unwrap();
            if suffix != "-wal" {
                fs::write(append_suffix(&db, "-wal"), b"wal-bytes").unwrap();
            }
            if suffix != "-shm" && suffix != "-wal" {
                fs::write(append_suffix(&db, "-shm"), b"shm-bytes").unwrap();
            }
            assert_eq!(
                stash_recovery_sidecars(&db).unwrap_err(),
                RepositoryError::Internal,
                "a directory at {name} must refuse the stash"
            );
            assert!(blocked.is_dir(), "the directory must survive");
            if suffix != "-wal" {
                assert_eq!(
                    fs::read(append_suffix(&db, "-wal")).unwrap(),
                    b"wal-bytes".to_vec(),
                    "the sibling regular sidecar must not be moved"
                );
                fs::remove_file(append_suffix(&db, "-wal")).unwrap();
            }
            if suffix != "-shm" && suffix != "-wal" {
                fs::remove_file(append_suffix(&db, "-shm")).unwrap();
            }
            fs::remove_dir_all(&blocked).unwrap();
        }

        // (c) `write_recovery_marker` refuses a directory, a newly arrived regular
        // file when none was expected, and a replaced regular file when one was.
        let marker = append_suffix(&db, ".restore-pending");
        fs::create_dir_all(&marker).unwrap();
        assert_eq!(
            write_recovery_marker(&marker, None).unwrap_err(),
            RepositoryError::Internal
        );
        assert!(marker.is_dir(), "the marker directory must survive");
        fs::remove_dir_all(&marker).unwrap();

        let created_id = write_recovery_marker(&marker, None).unwrap();
        assert_eq!(fs::read(&marker).unwrap(), b"restore-pending".to_vec());
        assert!(created_id.matches_symlink_path(&marker));
        // Re-writing the marker this restore owns is idempotent and keeps the id.
        let same_id = write_recovery_marker(&marker, Some(&created_id)).unwrap();
        assert_eq!(same_id, created_id);
        assert_eq!(fs::read(&marker).unwrap(), b"restore-pending".to_vec());

        // A foreign regular file at the marker name is never adopted. The pin and
        // the pre-created replacement guarantee a distinct identity (no inode or
        // file-index reuse).
        let pin = PinnedRegularFile::pin(&marker, created_id).unwrap();
        let foreign = dir.join("foreign-marker");
        fs::write(&foreign, b"foreign-marker").unwrap();
        fs::remove_file(&marker).unwrap();
        fs::rename(&foreign, &marker).unwrap();
        assert_eq!(
            write_recovery_marker(&marker, None).unwrap_err(),
            RepositoryError::Internal
        );
        assert_eq!(fs::read(&marker).unwrap(), b"foreign-marker".to_vec());
        assert_eq!(
            write_recovery_marker(&marker, Some(&created_id)).unwrap_err(),
            RepositoryError::Internal,
            "a replaced marker must never be adopted"
        );
        assert_eq!(fs::read(&marker).unwrap(), b"foreign-marker".to_vec());

        // (d) `remove_recovery_marker` refuses a directory, an unexpected regular
        // file when nothing is owned, and a replaced regular file when one was.
        assert_eq!(
            remove_recovery_marker(&marker, None, false).unwrap_err(),
            RepositoryError::Internal,
            "an unexpected marker must never be deleted"
        );
        assert_eq!(fs::read(&marker).unwrap(), b"foreign-marker".to_vec());
        assert_eq!(
            remove_recovery_marker(&marker, Some(&created_id), false).unwrap_err(),
            RepositoryError::Internal,
            "a replaced marker must never be deleted"
        );
        assert_eq!(fs::read(&marker).unwrap(), b"foreign-marker".to_vec());

        let dir_marker = append_suffix(&db, ".restore-pending-dir");
        fs::create_dir_all(&dir_marker).unwrap();
        assert_eq!(
            remove_recovery_marker(&dir_marker, None, false).unwrap_err(),
            RepositoryError::Internal
        );
        assert!(dir_marker.is_dir(), "the directory must survive");
        fs::remove_dir_all(&dir_marker).unwrap();

        // An owned marker is removed, and a subsequent removal sees it absent.
        drop(pin);
        fs::remove_file(&marker).unwrap();
        let owned_id = write_recovery_marker(&marker, None).unwrap();
        remove_recovery_marker(&marker, Some(&owned_id), false).unwrap();
        assert!(path_is_absent(&marker));
        remove_recovery_marker(&marker, None, false).unwrap();

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn stash_recovery_sidecars_restores_moved_sidecars_when_dest_replaced_between_passes() {
        let dir = temp_dir("stash-replaced-dest");
        // (a) A pre-existing regular `.retry-shm` is replaced by a distinct regular
        // file between the passes: the stash fails, the already-moved `-wal` is
        // restored, and the replacement is preserved untouched.
        let db_a = dir.join("a.sqlite");
        let (wal_a, shm_a) = (append_suffix(&db_a, "-wal"), append_suffix(&db_a, "-shm"));
        let (retry_wal_a, retry_shm_a) = (append_suffix(&db_a, ".retry-wal"), append_suffix(&db_a, ".retry-shm"));
        fs::write(&wal_a, b"wal-bytes").unwrap();
        fs::write(&shm_a, b"shm-bytes").unwrap();
        fs::write(&retry_shm_a, b"stale-retry-shm").unwrap();
        let replacement = dir.join("replacement-shm");
        fs::write(&replacement, b"replacement-shm-bytes").unwrap();
        let (dest_for_hook, replacement_for_hook) = (retry_shm_a.clone(), replacement.clone());
        assert_eq!(
            stash_recovery_sidecars_with(&db_a, || {
                fs::rename(&replacement_for_hook, &dest_for_hook).unwrap();
            })
            .unwrap_err(),
            RepositoryError::Internal
        );
        assert_eq!(fs::read(&wal_a).unwrap(), b"wal-bytes".to_vec(), "the moved WAL must be restored");
        assert!(path_is_absent(&retry_wal_a), "the stash name is free again");
        assert_eq!(fs::read(&shm_a).unwrap(), b"shm-bytes".to_vec(), "the SHM must stay intact");
        assert_eq!(
            fs::read(&retry_shm_a).unwrap(),
            b"replacement-shm-bytes".to_vec(),
            "the replacement stash entry must survive untouched"
        );

        // (b) A brand-new regular `.retry-shm` arrives when it was absent in Pass 1:
        // the same restore-and-preserve outcome holds.
        let db_b = dir.join("b.sqlite");
        let (wal_b, shm_b) = (append_suffix(&db_b, "-wal"), append_suffix(&db_b, "-shm"));
        let (retry_wal_b, retry_shm_b) = (append_suffix(&db_b, ".retry-wal"), append_suffix(&db_b, ".retry-shm"));
        fs::write(&wal_b, b"wal-bytes").unwrap();
        fs::write(&shm_b, b"shm-bytes").unwrap();
        let brand_new = dir.join("brand-new-shm");
        fs::write(&brand_new, b"brand-new-shm-bytes").unwrap();
        let (dest_for_hook, new_for_hook) = (retry_shm_b.clone(), brand_new.clone());
        assert_eq!(
            stash_recovery_sidecars_with(&db_b, || {
                fs::rename(&new_for_hook, &dest_for_hook).unwrap();
            })
            .unwrap_err(),
            RepositoryError::Internal
        );
        assert_eq!(fs::read(&wal_b).unwrap(), b"wal-bytes".to_vec(), "the moved WAL must be restored");
        assert!(path_is_absent(&retry_wal_b));
        assert_eq!(fs::read(&shm_b).unwrap(), b"shm-bytes".to_vec());
        assert_eq!(
            fs::read(&retry_shm_b).unwrap(),
            b"brand-new-shm-bytes".to_vec(),
            "a newly arrived stash entry must survive untouched"
        );

        // (c) A pre-existing `.retry-shm` is unlinked and recreated between the
        // passes; (d) the live `-shm` is unlinked and recreated while a stale
        // `.retry-shm` exists. The pins rule out inode reuse, so the stash fails,
        // the moved `-wal` is restored, and every replacement survives.
        for (case, recreate_live) in [("c", false), ("d", true)] {
            let db = dir.join(format!("{case}.sqlite"));
            let (wal, shm) = (append_suffix(&db, "-wal"), append_suffix(&db, "-shm"));
            let (retry_wal, retry_shm) = (append_suffix(&db, ".retry-wal"), append_suffix(&db, ".retry-shm"));
            fs::write(&wal, b"wal-bytes").unwrap();
            fs::write(&shm, b"shm-bytes").unwrap();
            fs::write(&retry_shm, b"stale-retry-shm").unwrap();
            let (target, bytes): (&Path, &[u8]) = if recreate_live {
                (&shm, b"recreated-live-shm")
            } else {
                (&retry_shm, b"recreated-retry-shm")
            };
            let mut hook_ran = false;
            assert_eq!(
                stash_recovery_sidecars_with(&db, || {
                    fs::remove_file(target).unwrap();
                    fs::write(target, bytes).unwrap();
                    hook_ran = true;
                })
                .unwrap_err(),
                RepositoryError::Internal
            );
            assert!(hook_ran);
            assert_eq!(fs::read(&wal).unwrap(), b"wal-bytes".to_vec(), "({case}) the moved WAL must be restored");
            assert!(path_is_absent(&retry_wal), "({case}) the stash name is free again");
            if recreate_live {
                assert_eq!(fs::read(&shm).unwrap(), b"recreated-live-shm".to_vec());
                assert_eq!(fs::read(&retry_shm).unwrap(), b"stale-retry-shm".to_vec());
            } else {
                assert_eq!(fs::read(&shm).unwrap(), b"shm-bytes".to_vec());
                assert_eq!(fs::read(&retry_shm).unwrap(), b"recreated-retry-shm".to_vec());
            }
        }

        // A clean stash moves both sidecars and records their identities.
        let db_clean = dir.join("clean.sqlite");
        let (wal_clean, shm_clean) = (append_suffix(&db_clean, "-wal"), append_suffix(&db_clean, "-shm"));
        fs::write(&wal_clean, b"wal-clean").unwrap();
        fs::write(&shm_clean, b"shm-clean").unwrap();
        let moved = stash_recovery_sidecars(&db_clean).unwrap();
        assert!(moved.iter().all(Option::is_some));
        assert!(path_is_absent(&wal_clean) && path_is_absent(&shm_clean));
        assert_eq!(fs::read(append_suffix(&db_clean, ".retry-wal")).unwrap(), b"wal-clean".to_vec());
        assert_eq!(fs::read(append_suffix(&db_clean, ".retry-shm")).unwrap(), b"shm-clean".to_vec());
        restore_stashed_sidecars(&db_clean, moved);
        assert_eq!(fs::read(&wal_clean).unwrap(), b"wal-clean".to_vec());
        assert_eq!(fs::read(&shm_clean).unwrap(), b"shm-clean".to_vec());

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn ensure_sidecars_isolated_refuses_symlinked_wal_shm_and_journal() {
        let dir = temp_dir("isolate-symlinked-sidecars");
        let db = dir.join("live.sqlite");
        seeded_db(&db, "live");
        let (wal, shm, journal) =
            (append_suffix(&db, "-wal"), append_suffix(&db, "-shm"), append_suffix(&db, "-journal"));
        let empty_target = dir.join("empty-target");
        fs::write(&empty_target, b"").unwrap();
        let full_target = dir.join("full-target");
        fs::write(&full_target, b"full-target-bytes").unwrap();
        let nowhere = dir.join("nowhere");

        let refuses = |link: &Path| {
            for preserve in [true, false] {
                assert_eq!(
                    ensure_sidecars_isolated(&db, preserve).unwrap_err(),
                    RepositoryError::Internal,
                    "a symlink at {} must be refused (preserve = {preserve})",
                    link.display()
                );
                assert!(is_symlink(link), "the symlink must survive");
            }
            assert!(!sidecars_are_safe(&db), "a symlinked sidecar is unsafe");
        };

        // Dangling `-wal` symlink: refused, and its target is never created.
        symlink_to(&nowhere, &wal);
        refuses(&wal);
        assert!(path_is_absent(&nowhere), "the dangling target must never be created");
        fs::remove_file(&wal).unwrap();

        // `-wal` symlink to an empty and to a non-empty target.
        for target in [&empty_target, &full_target] {
            let before = fs::read(target).unwrap();
            symlink_to(target, &wal);
            refuses(&wal);
            assert_eq!(fs::read(target).unwrap(), before, "the target must be untouched");
            fs::remove_file(&wal).unwrap();
        }

        // `-shm` symlink beside a regular `-wal`: the regular WAL is not removed.
        fs::write(&wal, b"").unwrap();
        symlink_to(&full_target, &shm);
        refuses(&shm);
        assert!(is_regular_file(&wal), "the sibling regular WAL must survive");
        assert_eq!(fs::read(&full_target).unwrap(), b"full-target-bytes".to_vec());
        fs::remove_file(&shm).unwrap();

        // `-journal` symlink beside regular `-wal` and `-shm`: neither is removed.
        fs::write(&shm, b"shm-bytes").unwrap();
        symlink_to(&full_target, &journal);
        refuses(&journal);
        assert!(is_regular_file(&wal), "the sibling regular WAL must survive");
        assert_eq!(fs::read(&shm).unwrap(), b"shm-bytes".to_vec(), "the sibling SHM must survive");
        assert_eq!(fs::read(&full_target).unwrap(), b"full-target-bytes".to_vec());
        fs::remove_file(&journal).unwrap();

        assert!(sidecars_are_safe(&db), "regular sidecars are safe");
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn stash_and_restore_sidecars_refuse_symlinks_and_do_not_clobber() {
        let dir = temp_dir("stash-symlinked-sidecars");
        let db = dir.join("live.sqlite");
        let (wal, shm) = (append_suffix(&db, "-wal"), append_suffix(&db, "-shm"));
        let (retry_wal, retry_shm) = (append_suffix(&db, ".retry-wal"), append_suffix(&db, ".retry-shm"));
        let target = dir.join("target");
        fs::write(&target, b"target-bytes").unwrap();

        // A symlink at any live or stash name refuses the stash before anything
        // moves, and the sibling regular sidecars stay where they are.
        for suffix in ["-wal", "-shm", "-journal", ".retry-wal", ".retry-shm"] {
            let link = append_suffix(&db, suffix);
            symlink_to(&target, &link);
            if suffix != "-wal" {
                fs::write(&wal, b"wal-bytes").unwrap();
            }
            if suffix != "-shm" {
                fs::write(&shm, b"shm-bytes").unwrap();
            }
            assert_eq!(
                stash_recovery_sidecars(&db).unwrap_err(),
                RepositoryError::Internal,
                "a symlink at {suffix} must refuse the stash"
            );
            assert!(is_symlink(&link), "the symlink at {suffix} must survive");
            assert_eq!(fs::read(&target).unwrap(), b"target-bytes".to_vec());
            if suffix != "-wal" {
                assert_eq!(fs::read(&wal).unwrap(), b"wal-bytes".to_vec(), "the WAL must not move");
                fs::remove_file(&wal).unwrap();
            }
            if suffix != "-shm" {
                assert_eq!(fs::read(&shm).unwrap(), b"shm-bytes".to_vec(), "the SHM must not move");
                fs::remove_file(&shm).unwrap();
            }
            for stash in [&retry_wal, &retry_shm] {
                if stash != &link {
                    assert!(path_is_absent(stash), "nothing may be stashed");
                }
            }
            fs::remove_file(&link).unwrap();
        }

        // A dangling symlink planted at the live `-wal` after a valid stash is
        // never clobbered: `.retry-wal` stays intact while `-shm` is restored.
        fs::write(&wal, b"wal-bytes").unwrap();
        fs::write(&shm, b"shm-bytes").unwrap();
        let moved = stash_recovery_sidecars(&db).unwrap();
        assert!(moved.iter().all(Option::is_some));
        let nowhere = dir.join("nowhere");
        symlink_to(&nowhere, &wal);
        restore_stashed_sidecars(&db, moved);
        assert!(is_symlink(&wal), "the planted symlink must not be clobbered");
        assert!(path_is_absent(&nowhere), "the dangling target must never be created");
        assert_eq!(fs::read(&retry_wal).unwrap(), b"wal-bytes".to_vec(), "the stash must stay intact");
        assert_eq!(fs::read(&shm).unwrap(), b"shm-bytes".to_vec(), "the SHM must be restored");
        assert!(path_is_absent(&retry_shm));
        fs::remove_file(&wal).unwrap();
        fs::remove_file(&retry_wal).unwrap();
        fs::remove_file(&shm).unwrap();

        // A `.retry-wal` replaced with a symlink after the stash is never promoted.
        fs::write(&wal, b"wal-bytes").unwrap();
        let moved = stash_recovery_sidecars(&db).unwrap();
        assert!(moved[0].is_some() && moved[1].is_none());
        fs::remove_file(&retry_wal).unwrap();
        symlink_to(&target, &retry_wal);
        restore_stashed_sidecars(&db, moved);
        assert!(path_is_absent(&wal), "a symlinked stash entry must never be promoted");
        assert!(is_symlink(&retry_wal), "the symlinked stash entry must survive");
        assert_eq!(fs::read(&target).unwrap(), b"target-bytes".to_vec());

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn recovery_marker_helpers_refuse_symlinks_and_preserve_regular_marker() {
        let dir = temp_dir("marker-symlinks");
        let marker = dir.join("live.sqlite.restore-pending");
        let other = dir.join("other");
        fs::write(&other, b"other").unwrap();
        let other_id = FileIdentity::from_symlink_path(&other).unwrap();

        // Dangling and pointing symlinks are refused by every helper; nothing is
        // created, overwritten, or deleted.
        let nowhere = dir.join("nowhere");
        let target = dir.join("target");
        fs::write(&target, b"target-bytes").unwrap();
        for link_target in [&nowhere, &target] {
            symlink_to(link_target, &marker);
            assert_eq!(write_recovery_marker(&marker, None).unwrap_err(), RepositoryError::Internal);
            assert_eq!(
                write_recovery_marker(&marker, Some(&other_id)).unwrap_err(),
                RepositoryError::Internal
            );
            assert_eq!(remove_recovery_marker(&marker, None, false).unwrap_err(), RepositoryError::Internal);
            assert_eq!(
                remove_recovery_marker(&marker, Some(&other_id), false).unwrap_err(),
                RepositoryError::Internal
            );
            assert!(is_symlink(&marker), "the marker symlink must survive");
            assert_eq!(&fs::read_link(&marker).unwrap(), link_target);
            fs::remove_file(&marker).unwrap();
        }
        assert!(path_is_absent(&nowhere), "the dangling target must never be created");
        assert_eq!(fs::read(&target).unwrap(), b"target-bytes".to_vec(), "the target must be untouched");

        // A regular marker is created, confirmed by identity, and removed when owned.
        let id = write_recovery_marker(&marker, None).unwrap();
        assert_eq!(fs::read(&marker).unwrap(), b"restore-pending".to_vec());
        assert_eq!(write_recovery_marker(&marker, Some(&id)).unwrap(), id);
        assert!(id.matches_symlink_path(&marker), "a repeated write keeps the same file");
        remove_recovery_marker(&marker, Some(&id), false).unwrap();
        assert!(path_is_absent(&marker));

        // A failed directory sync after the unlink recreates the marker exclusively.
        let id = write_recovery_marker(&marker, None).unwrap();
        assert_eq!(remove_recovery_marker(&marker, Some(&id), true).unwrap_err(), RepositoryError::Internal);
        assert!(is_regular_file(&marker), "the marker must be put back");
        assert_eq!(fs::read(&marker).unwrap(), b"restore-pending".to_vec());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn retry_slot_suffix_parsing_and_selection_advances_across_regular_files_and_refuses_non_regular() {
        // Attempt 1 keeps the historical names; later attempts are numbered.
        let slot_1 = RetrySlotSuffixes::for_attempt(1);
        assert_eq!(
            (slot_1.prior.as_str(), slot_1.wal.as_str(), slot_1.shm.as_str()),
            (".retry-prior", ".retry-wal", ".retry-shm")
        );
        assert_eq!(slot_1.sidecar_suffixes(), [".retry-wal", ".retry-shm"]);
        let slot_2 = RetrySlotSuffixes::for_attempt(2);
        assert_eq!(
            (slot_2.prior.as_str(), slot_2.wal.as_str(), slot_2.shm.as_str()),
            (".retry-2-prior", ".retry-2-wal", ".retry-2-shm")
        );
        assert_eq!(slot_2.sidecar_suffixes(), [".retry-2-wal", ".retry-2-shm"]);
        let slot_3 = RetrySlotSuffixes::for_attempt(3);
        assert_eq!(
            (slot_3.prior.as_str(), slot_3.wal.as_str(), slot_3.shm.as_str()),
            (".retry-3-prior", ".retry-3-wal", ".retry-3-shm")
        );
        assert_eq!(slot_3.attempt, 3);

        // Suffix parsing accepts exactly attempts 1..=MAX_RETRY_SLOTS.
        for kind in [RetryArtifactKind::Prior, RetryArtifactKind::Wal, RetryArtifactKind::Shm] {
            let name = match kind {
                RetryArtifactKind::Prior => "prior",
                RetryArtifactKind::Wal => "wal",
                RetryArtifactKind::Shm => "shm",
            };
            assert_eq!(parse_retry_artifact_suffix(&format!(".retry-{name}")), Some((1, kind)));
            assert_eq!(parse_retry_artifact_suffix(&format!(".retry-2-{name}")), Some((2, kind)));
            assert_eq!(
                parse_retry_artifact_suffix(&format!(".retry-{MAX_RETRY_SLOTS}-{name}")),
                Some((MAX_RETRY_SLOTS, kind))
            );
            for rejected in [
                format!(".retry-0-{name}"),
                format!(".retry-1-{name}"),
                format!(".retry-02-{name}"),
                format!(".retry-+2-{name}"),
                format!(".retry-{}-{name}", MAX_RETRY_SLOTS + 1),
            ] {
                assert_eq!(parse_retry_artifact_suffix(&rejected), None, "{rejected} must be refused");
            }
        }
        for suffix in ["", ".retry", ".retry-", ".retry-prior-wal", "-wal", ".prior", ".retry-2-"] {
            assert_eq!(parse_retry_artifact_suffix(suffix), None, "{suffix} must be refused");
        }

        let dir = temp_dir("retry-slot-select");
        let db = dir.join("pmapp.sqlite");
        fs::write(&db, b"db").unwrap();
        let slot_path = |attempt: u32, kind: RetryArtifactKind| {
            let slot = RetrySlotSuffixes::for_attempt(attempt);
            let suffix = match kind {
                RetryArtifactKind::Prior => slot.prior,
                RetryArtifactKind::Wal => slot.wal,
                RetryArtifactKind::Shm => slot.shm,
            };
            append_suffix(&db, &suffix)
        };

        // An empty namespace yields slot 1, and any occupied name advances to 2.
        assert_eq!(select_free_retry_slot(&db).unwrap(), RetrySlotSuffixes::for_attempt(1));
        for kind in [RetryArtifactKind::Prior, RetryArtifactKind::Wal, RetryArtifactKind::Shm] {
            let occupied = slot_path(1, kind);
            fs::write(&occupied, b"occupied").unwrap();
            assert_eq!(
                select_free_retry_slot(&db).unwrap(),
                RetrySlotSuffixes::for_attempt(2),
                "a regular {:?} in slot 1 must advance the selection",
                kind
            );
            assert_eq!(fs::read(&occupied).unwrap(), b"occupied".to_vec(), "the occupant must survive");
            fs::remove_file(&occupied).unwrap();
        }

        // Slot 2 occupied while slot 1 is free still selects slot 1.
        let slot_2_prior = slot_path(2, RetryArtifactKind::Prior);
        fs::write(&slot_2_prior, b"slot-2").unwrap();
        assert_eq!(select_free_retry_slot(&db).unwrap(), RetrySlotSuffixes::for_attempt(1));
        fs::remove_file(&slot_2_prior).unwrap();

        // A directory - or on Unix a symlink - anywhere in a visited slot refuses
        // the retry instead of being skipped, even with regular siblings. Slot 2
        // is only inspected once slot 1 is occupied by regular files.
        let occupy_slot_1 = || {
            for kind in [RetryArtifactKind::Prior, RetryArtifactKind::Wal, RetryArtifactKind::Shm] {
                fs::write(slot_path(1, kind), b"slot-1").unwrap();
            }
        };
        let release_slot_1 = || {
            for kind in [RetryArtifactKind::Prior, RetryArtifactKind::Wal, RetryArtifactKind::Shm] {
                fs::remove_file(slot_path(1, kind)).unwrap();
            }
        };
        for attempt in [1u32, 2u32] {
            for kind in [RetryArtifactKind::Prior, RetryArtifactKind::Wal, RetryArtifactKind::Shm] {
                if attempt > 1 {
                    occupy_slot_1();
                }
                let blocked = slot_path(attempt, kind);
                fs::create_dir_all(&blocked).unwrap();
                let sibling = slot_path(attempt, RetryArtifactKind::Prior);
                let sibling_regular = kind != RetryArtifactKind::Prior;
                if sibling_regular {
                    fs::write(&sibling, b"sibling").unwrap();
                }
                assert_eq!(
                    select_free_retry_slot(&db).unwrap_err(),
                    RepositoryError::Internal,
                    "a directory at slot {attempt} {kind:?} must refuse the selection"
                );
                assert!(blocked.is_dir(), "the directory must survive");
                if sibling_regular {
                    assert_eq!(fs::read(&sibling).unwrap(), b"sibling".to_vec());
                    fs::remove_file(&sibling).unwrap();
                }
                fs::remove_dir_all(&blocked).unwrap();
                if attempt > 1 {
                    assert!(select_free_retry_slot(&db).is_ok(), "slot 1 alone stays usable");
                    release_slot_1();
                }
            }
        }
        #[cfg(unix)]
        for attempt in [1u32, 2u32] {
            if attempt > 1 {
                occupy_slot_1();
            }
            let target = dir.join(format!("retry-target-{attempt}"));
            fs::write(&target, b"target").unwrap();
            let blocked = slot_path(attempt, RetryArtifactKind::Wal);
            symlink_to(&target, &blocked);
            assert_eq!(
                select_free_retry_slot(&db).unwrap_err(),
                RepositoryError::Internal,
                "a symlink at slot {attempt} must refuse the selection"
            );
            assert!(is_symlink(&blocked), "the symlink must survive");
            assert_eq!(fs::read(&target).unwrap(), b"target".to_vec());
            fs::remove_file(&blocked).unwrap();
            fs::remove_file(&target).unwrap();
            if attempt > 1 {
                release_slot_1();
            }
        }

        // Every slot occupied by regular files exhausts the bounded namespace.
        let full = temp_dir("retry-slot-full");
        let full_db = full.join("pmapp.sqlite");
        fs::write(&full_db, b"db").unwrap();
        for attempt in 1..=3u32 {
            let slot = RetrySlotSuffixes::for_attempt(attempt);
            fs::write(append_suffix(&full_db, &slot.prior), b"prior").unwrap();
        }
        assert_eq!(
            select_free_retry_slot_up_to(&full_db, 3).unwrap_err(),
            RepositoryError::Internal
        );
        assert_eq!(
            select_free_retry_slot_up_to(&full_db, 4).unwrap(),
            RetrySlotSuffixes::for_attempt(4)
        );
        assert!(select_free_retry_slot(&full_db).is_ok(), "the bounded search still finds slot 4");
        let _ = fs::remove_dir_all(&full);

        // Listing is bounded to `MAX_RETRY_SLOTS` and sorted by suffix.
        let listing = temp_dir("retry-slot-list");
        let listed_db = listing.join("pmapp.sqlite");
        fs::write(&listed_db, b"db").unwrap();
        fs::write(append_suffix(&listed_db, ".retry-prior"), b"a").unwrap();
        fs::write(append_suffix(&listed_db, &format!(".retry-{MAX_RETRY_SLOTS}-wal")), b"b").unwrap();
        fs::write(append_suffix(&listed_db, &format!(".retry-{}-prior", MAX_RETRY_SLOTS + 1)), b"c").unwrap();
        fs::write(append_suffix(&listed_db, ".retry-0-prior"), b"d").unwrap();
        fs::write(append_suffix(&listed_db, ".retry-2-something"), b"e").unwrap();
        fs::write(listing.join("unrelated.txt"), b"f").unwrap();
        fs::write(append_suffix(&listed_db, "-wal"), b"g").unwrap();
        assert_eq!(
            list_retry_artifact_suffixes(&listed_db).unwrap(),
            vec![
                (format!(".retry-{MAX_RETRY_SLOTS}-wal"), RetryArtifactKind::Wal),
                (".retry-prior".to_string(), RetryArtifactKind::Prior),
            ]
        );

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&listing);
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn stash_recovery_sidecars_into_never_overwrites_existing_and_restores_on_mid_pass_arrival() {
        let dir = temp_dir("stash-into");
        // (a) A free slot's suffixes receive `-wal`/`-shm` and restore them.
        let db = dir.join("a.sqlite");
        fs::write(&db, b"db").unwrap();
        fs::write(append_suffix(&db, "-wal"), b"wal-bytes").unwrap();
        fs::write(append_suffix(&db, "-shm"), b"shm-bytes").unwrap();
        let stashed_suffixes = [".retry-2-wal", ".retry-2-shm"];
        let moved = stash_recovery_sidecars_into(&db, stashed_suffixes).unwrap();
        assert!(moved[0].is_some() && moved[1].is_some());
        assert!(path_is_absent(&append_suffix(&db, "-wal")));
        assert!(path_is_absent(&append_suffix(&db, "-shm")));
        assert_eq!(fs::read(append_suffix(&db, ".retry-2-wal")).unwrap(), b"wal-bytes".to_vec());
        assert_eq!(fs::read(append_suffix(&db, ".retry-2-shm")).unwrap(), b"shm-bytes".to_vec());
        restore_stashed_sidecars_from(&db, stashed_suffixes, moved);
        assert_eq!(fs::read(append_suffix(&db, "-wal")).unwrap(), b"wal-bytes".to_vec());
        assert_eq!(fs::read(append_suffix(&db, "-shm")).unwrap(), b"shm-bytes".to_vec());
        assert!(path_is_absent(&append_suffix(&db, ".retry-2-wal")));
        assert!(path_is_absent(&append_suffix(&db, ".retry-2-shm")));

        // (b) A regular file already at either destination refuses the stash and
        // is never deleted, leaving the live sidecars in place.
        for blocked_suffix in stashed_suffixes {
            let blocked = append_suffix(&db, blocked_suffix);
            fs::write(&blocked, b"existing-retry-file").unwrap();
            assert_eq!(
                stash_recovery_sidecars_into(&db, stashed_suffixes).unwrap_err(),
                RepositoryError::Internal,
                "an existing {blocked_suffix} must refuse the stash"
            );
            assert_eq!(fs::read(&blocked).unwrap(), b"existing-retry-file".to_vec());
            assert_eq!(fs::read(append_suffix(&db, "-wal")).unwrap(), b"wal-bytes".to_vec());
            assert_eq!(fs::read(append_suffix(&db, "-shm")).unwrap(), b"shm-bytes".to_vec());
            fs::remove_file(&blocked).unwrap();
        }

        // (c) A destination that appears between Pass 1 and Pass 2 is preserved:
        // the `-wal` that already moved is restored and the arriving `.retry-2-shm`
        // is left untouched.
        let arriving = append_suffix(&db, ".retry-2-shm");
        let arriving_for_hook = arriving.clone();
        assert_eq!(
            stash_recovery_sidecars_into_with(&db, stashed_suffixes, || {
                fs::write(&arriving_for_hook, b"arriving-retry-shm").unwrap();
            })
            .unwrap_err(),
            RepositoryError::Internal
        );
        assert_eq!(fs::read(&arriving).unwrap(), b"arriving-retry-shm".to_vec());
        assert_eq!(fs::read(append_suffix(&db, "-wal")).unwrap(), b"wal-bytes".to_vec());
        assert_eq!(fs::read(append_suffix(&db, "-shm")).unwrap(), b"shm-bytes".to_vec());
        assert!(path_is_absent(&append_suffix(&db, ".retry-2-wal")));

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn stash_recovery_sidecars_into_pinned_prevents_inode_reuse_until_pin_dropped() {
        let dir = temp_dir("stash-into-pinned");
        let db = dir.join("a.sqlite");
        fs::write(&db, b"db").unwrap();
        fs::write(append_suffix(&db, "-wal"), b"wal-bytes").unwrap();
        fs::write(append_suffix(&db, "-shm"), b"shm-bytes").unwrap();

        let pins = stash_recovery_sidecars_into_pinned(&db, [".retry-wal", ".retry-shm"]).unwrap();
        assert!(pins[0].is_some() && pins[1].is_some(), "both sidecars are stashed and pinned");
        let retry_wal = append_suffix(&db, ".retry-wal");
        let retry_shm = append_suffix(&db, ".retry-shm");

        // A concurrent writer unlinks the active stashed sidecar and creates a
        // replacement from scratch. The held pin keeps the original inode
        // allocated, so the replacement cannot recycle `(dev, ino)`.
        fs::remove_file(&retry_wal).unwrap();
        fs::write(&retry_wal, b"recreated-wal-bytes").unwrap();
        let recreated = FileIdentity::from_symlink_path(&retry_wal).unwrap();
        assert_ne!(
            recreated,
            *pins[0].as_ref().unwrap().id(),
            "the recreated file must not reuse the pinned identity"
        );
        assert!(
            !remove_if_owned_regular_file(&retry_wal, pins[0].as_ref().unwrap().id()),
            "the foreign replacement must never match the pinned identity"
        );
        assert_eq!(fs::read(&retry_wal).unwrap(), b"recreated-wal-bytes".to_vec());

        // An untouched pinned sidecar is still removable by its own identity.
        assert!(remove_if_owned_regular_file(&retry_shm, pins[1].as_ref().unwrap().id()));
        assert!(path_is_absent(&retry_shm));
        drop(pins);

        let _ = fs::remove_dir_all(&dir);
    }
}
