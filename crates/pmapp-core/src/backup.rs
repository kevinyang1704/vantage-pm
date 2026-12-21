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
use std::path::Path;

use crate::protocol::errors::RepositoryError;

/// Generates a consistent snapshot of `source_path` into `dest_path` using
/// the SQLite Online Backup API, then verifies the destination with full
/// integrity checks. Writes to a `.tmp` sibling and promotes with an atomic
/// rename on success. Never raw-copies an open database.
pub fn snapshot_to(source_path: &Path, dest_path: &Path) -> Result<(), RepositoryError> {
    let tmp_path = dest_path.with_extension("sqlite.tmp");

    {
        let source = Connection::open_with_flags(
            source_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|_| RepositoryError::Internal)?;

        let mut dest = Connection::open_with_flags(
            &tmp_path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
        )
        .map_err(|_| RepositoryError::StorageFull)?;

        let backup = rusqlite::backup::Backup::new(&source, &mut dest)
            .map_err(|_| RepositoryError::Internal)?;
        backup.run_to_completion(100, std::time::Duration::from_millis(10), None)
            .map_err(|_| RepositoryError::Internal)?;
    }

    // Verify the generated snapshot before promotion.
    verify_snapshot(&tmp_path)?;

    // Atomic promote: the prior known-good copy remains until success.
    if dest_path.exists() {
        fs::remove_file(dest_path).map_err(|_| RepositoryError::Internal)?;
    }
    fs::rename(&tmp_path, dest_path).map_err(|_| RepositoryError::Internal)?;
    Ok(())
}

pub fn verify_snapshot(path: &Path) -> Result<(), RepositoryError> {
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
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

    use windows_sys::Win32::Foundation::{ERROR_INVALID_FUNCTION, ERROR_NOT_SUPPORTED};
    use windows_sys::Win32::Storage::FileSystem::{
        FileDispositionInfo, FileIdInfo, GetFileInformationByHandle, GetFileInformationByHandleEx,
        MoveFileExW, SetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, DELETE,
        FILE_DISPOSITION_INFO, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_GENERIC_WRITE, FILE_ID_INFO, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ,
        FILE_SHARE_WRITE,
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
    pub(super) fn delete_by_handle(file: &fs::File) -> std::io::Result<()> {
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
        // The name goes away once this last handle closes.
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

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
}
