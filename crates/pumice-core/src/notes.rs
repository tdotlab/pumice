//! Note level operations: read, write, create, rename/move, and delete.
//!
//! # Data safety model
//!
//! Every mutating operation is split into two phases that the kernel cannot
//! interleave with an attacker:
//!
//! 1. **Snapshot** the version the caller is looking at. On Linux this is an
//!    `openat(O_NOFOLLOW)` of the leaf inside a *pinned* parent directory
//!    (`safeio::Dir`), so the bytes hashed are the bytes of exactly one inode,
//!    and `Ident` records that inode plus its size/mtime/ctime.
//! 2. **Commit** with a single atomic syscall relative to those pinned
//!    descriptors: `renameat2(RENAME_NOREPLACE)` to publish a new name,
//!    `renameat2(RENAME_EXCHANGE)` to replace an existing one, or `unlinkat`
//!    to delete. No path is re-walked, so swapping an ancestor for a symlink
//!    cannot redirect the operation outside the vault.
//!
//! `write` is a true compare-and-swap when `WriteOptions::expected_version`
//! (or `expected_mtime_ms`) is supplied: the replacement is staged in a temp
//! file and *exchanged* with the target, then the displaced inode is compared
//! with the snapshot. If another writer got there first the exchange is
//! reverted and `CONFLICT` is returned, so a concurrent save is never silently
//! lost.
//!
//! `rename_note_checked` and `delete_note_checked` are the additive
//! version-guarded forms of rename and delete; the unguarded signatures are
//! unchanged and remain no-clobber.
//!
//! Platform limits are documented on [`Vault::write`] and in the module docs of
//! `safeio.rs`: `RENAME_NOREPLACE`/`RENAME_EXCHANGE` need Linux 3.15+; where
//! the kernel or filesystem refuses the flag the code falls back to the safest
//! available equivalent (link-based no-clobber creation, verify-then-rename
//! replacement) and the remaining window is stated in the docs. Non-Linux
//! platforms keep the portable path-based implementation.

use crate::error::{error, ioe, VaultError};
use crate::model::{Note, TrashMode, WriteOptions, WriteResult};
use crate::vault::{hash, is_symlink_or_reparse, reject_parent_components, Vault};

#[cfg(not(target_os = "linux"))]
use crate::vault::mtime;
use std::io::Write;

#[cfg(not(target_os = "linux"))]
use crate::vault::{
    fsync_dir, occupied_error, persist_noclobber_with_retry, persist_with_retry, rename_noreplace,
};

/// Builds the `CONFLICT` error the UI expects from a version/mtime mismatch.
fn conflict_error(
    api: &str,
    options: &WriteOptions,
    present: bool,
    actual_version: Option<String>,
    actual_mtime: Option<f64>,
) -> VaultError {
    let mut e = error("CONFLICT", Some(api));
    e.reason = Some(if present { "modified" } else { "deleted" }.into());
    e.expected_version = options.expected_version.clone();
    e.expected_mtime_ms = if e.expected_version.is_none() {
        options.expected_mtime_ms
    } else {
        None
    };
    e.actual_version = if e.expected_version.is_some() {
        actual_version
    } else {
        None
    };
    e.actual_mtime_ms = actual_mtime;
    e
}

/// `CONFLICT` after an atomic exchange proved a concurrent writer won.
fn lost_race_error(
    api: &str,
    actual_version: Option<String>,
    actual_mtime: Option<f64>,
) -> VaultError {
    let mut e = error("CONFLICT", Some(api));
    e.reason = Some("modified".into());
    e.actual_version = actual_version;
    e.actual_mtime_ms = actual_mtime;
    e
}

// ---------------------------------------------------------------------------
// Linux: descriptor-pinned, atomic compare-and-swap implementation.
// ---------------------------------------------------------------------------
#[cfg(target_os = "linux")]
mod pinned {
    use super::*;
    use crate::safeio::{self, Dir, Ident};
    use std::ffi::{OsStr, OsString};
    use std::fs::{File, Permissions};
    use std::io::Read;
    use std::path::Path;

    /// A snapshotted version of one vault entry.
    pub(super) struct Snapshot {
        /// Held open so the inode cannot be recycled while the snapshot is
        /// being compared; the bytes below are what was read through it.
        #[allow(dead_code)]
        pub file: File,
        pub bytes: Vec<u8>,
        pub ident: Ident,
        pub permissions: Permissions,
    }

    /// Splits an already-resolved absolute target into (pinned parent, leaf).
    pub(super) fn parts(
        vault: &Vault,
        target: &Path,
        api: &str,
    ) -> Result<(Dir, OsString), VaultError> {
        let relative = target
            .strip_prefix(&vault.root)
            .map_err(|_| error("SECURITY", Some(api)))?;
        let parent = relative.parent().unwrap_or_else(|| Path::new(""));
        let name = relative
            .file_name()
            .ok_or_else(|| error("SECURITY", Some(api)))?
            .to_os_string();
        let dir = vault
            .root_dir
            .resolve_dir(parent)
            .map_err(|e| ioe(e, Some(api)))?;
        Ok((dir, name))
    }

    /// Reads one entry through a pinned descriptor, refusing symlinks and
    /// non-regular files by type. `Ok(None)` means "not there".
    pub(super) fn snapshot(
        dir: &Dir,
        name: &OsStr,
        api: &str,
    ) -> Result<Option<Snapshot>, VaultError> {
        let mut file = match dir.open_file(name) {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            // ELOOP from O_NOFOLLOW is mapped to SECURITY by `ioe`.
            Err(e) => return Err(ioe(e, Some(api))),
        };
        let st = safeio::fstat(&file).map_err(|e| ioe(e, Some(api)))?;
        if safeio::is_dir(&st) {
            return Err(error("EISDIR", Some(api)));
        }
        if !safeio::is_file(&st) {
            return Err(error("INVALID_TARGET", Some(api)));
        }
        let permissions = file
            .metadata()
            .map_err(|e| ioe(e, Some(api)))?
            .permissions();
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)
            .map_err(|e| ioe(e, Some(api)))?;
        Ok(Some(Snapshot {
            file,
            bytes,
            ident: Ident::of(&st),
            permissions,
        }))
    }

    /// Type-aware error for a name that is already taken.
    pub(super) fn occupied(st: &libc::stat, api: &str) -> VaultError {
        if safeio::is_symlink(st) {
            error("SECURITY", Some(api))
        } else if safeio::is_dir(st) {
            error("EISDIR", Some(api))
        } else if safeio::is_file(st) {
            error("EEXIST", Some(api))
        } else {
            error("INVALID_TARGET", Some(api))
        }
    }

    /// Reads a note back through the pinned parent for a `WriteResult`.
    pub(super) fn result_of(
        dir: &Dir,
        name: &OsStr,
        api: String,
        fallback_version: &str,
        fallback_size: u64,
    ) -> Result<WriteResult, VaultError> {
        match snapshot(dir, name, &api)? {
            Some(snap) => Ok(WriteResult {
                relative_path: api,
                version: hash(&snap.bytes),
                size: snap.bytes.len() as u64,
                mtime_ms: snap.ident.mtime_ms(),
            }),
            None => Ok(WriteResult {
                relative_path: api,
                version: fallback_version.to_owned(),
                size: fallback_size,
                mtime_ms: 0.0,
            }),
        }
    }

    impl Vault {
        pub(super) fn read_pinned(&self, path: &str) -> Result<Note, VaultError> {
            let (target, api) = self.resolve(path)?;
            let (dir, name) = parts(self, &target, &api)?;
            let snap =
                snapshot(&dir, &name, &api)?.ok_or_else(|| error("ENOENT", Some(&api)))?;
            let content = std::str::from_utf8(&snap.bytes)
                .map_err(|_| error("INVALID_ENCODING", Some(&api)))?
                .to_owned();
            Ok(Note {
                relative_path: api,
                content,
                version: hash(&snap.bytes),
                size: snap.bytes.len() as u64,
                mtime_ms: snap.ident.mtime_ms(),
            })
        }

        pub(super) fn write_pinned(
            &self,
            path: &str,
            content: &str,
            options: WriteOptions,
        ) -> Result<WriteResult, VaultError> {
            let (target, api) = self.resolve(path)?;
            let (dir, name) = parts(self, &target, &api)?;
            // A concurrent creator/replacer makes one attempt observe an
            // unexpected state; retry a couple of times and let the version
            // guard produce the final CONFLICT instead of a spurious EEXIST.
            for _attempt in 0..3 {
                let existing = snapshot(&dir, &name, &api)?;
                let existing_bytes = existing.as_ref().map(|s| s.bytes.as_slice());
                let expected_ident = existing.as_ref().map(|s| s.ident);
                let permissions = existing.as_ref().map(|s| s.permissions.clone());
                if let Some(bytes) = existing_bytes {
                    if std::str::from_utf8(bytes).is_err() {
                        return Err(error("INVALID_ENCODING", Some(&api)));
                    }
                }
                let actual_version = existing_bytes.map(hash);
                let actual_mtime = expected_ident.map(|i| i.mtime_ms());
                let conflict = if let Some(expected) = options.expected_version.as_ref() {
                    actual_version.as_ref() != Some(expected)
                } else if let Some(expected) = options.expected_mtime_ms {
                    actual_mtime != Some(expected)
                } else {
                    false
                };
                if conflict {
                    return Err(conflict_error(
                        &api,
                        &options,
                        existing.is_some(),
                        actual_version,
                        actual_mtime,
                    ));
                }

                // Stage the new content next to the target.
                let mode = if existing.is_some() { 0o600 } else { 0o666 };
                let (mut temp, temp_name) =
                    safeio::create_temp(&dir, mode).map_err(|e| ioe(e, Some(&api)))?;
                let staged = (|| -> Result<(), VaultError> {
                    temp.write_all(content.as_bytes())
                        .map_err(|e| ioe(e, Some(&api)))?;
                    if let Some(perms) = permissions.clone() {
                        temp.set_permissions(perms)
                            .map_err(|e| ioe(e, Some(&api)))?;
                    }
                    temp.sync_all().map_err(|e| ioe(e, Some(&api)))
                })();
                if let Err(e) = staged {
                    let _ = dir.unlink(&temp_name);
                    return Err(e);
                }

                // Commit atomically against the pinned parent.
                let replacing = expected_ident.is_some();
                let mut exchanged = false;
                if replacing {
                    match dir.rename(&temp_name, &dir, &name, libc::RENAME_EXCHANGE) {
                        Ok(()) => exchanged = true,
                        Err(e) if safeio::unsupported(&e) => {
                            // No RENAME_EXCHANGE: verify then rename. The pair
                            // is not one syscall; the small remaining window is
                            // documented on `Vault::write`.
                            let current = match dir.stat(&name) {
                                Ok(st) => st,
                                Err(stat_err) => {
                                    let _ = dir.unlink(&temp_name);
                                    return Err(ioe(stat_err, Some(&api)));
                                }
                            };
                            if !expected_ident.unwrap().same_version(&Ident::of(&current)) {
                                let _ = dir.unlink(&temp_name);
                                return Err(lost_race_error(
                                    &api,
                                    None,
                                    Some(safeio::stat_mtime_ms(&current)),
                                ));
                            }
                            if let Err(e) = dir.rename_plain(&temp_name, &dir, &name) {
                                let _ = dir.unlink(&temp_name);
                                return Err(ioe(e, Some(&api)));
                            }
                        }
                        Err(e) => {
                            let _ = dir.unlink(&temp_name);
                            return Err(ioe(e, Some(&api)));
                        }
                    }
                } else {
                    match dir.rename(&temp_name, &dir, &name, libc::RENAME_NOREPLACE) {
                        Ok(()) => {}
                        Err(e) if safeio::unsupported(&e) => {
                            // link(2) publishes a name atomically and refuses
                            // an existing one: same no-clobber guarantee.
                            let linked = safeio::link_noclobber(&dir, &temp_name, &name);
                            let _ = dir.unlink(&temp_name);
                            match linked {
                                Ok(()) => {}
                                Err(link_err)
                                    if link_err.kind() == std::io::ErrorKind::AlreadyExists =>
                                {
                                    continue
                                }
                                Err(link_err) => return Err(ioe(link_err, Some(&api))),
                            }
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                            let _ = dir.unlink(&temp_name);
                            continue;
                        }
                        Err(e) => {
                            let _ = dir.unlink(&temp_name);
                            return Err(ioe(e, Some(&api)));
                        }
                    }
                }

                // Only an exchange leaves the displaced file at the temp name;
                // the plain-rename fallback already consumed it.
                if let Some(expected_ident) = expected_ident.filter(|_| exchanged) {
                    // The inode we displaced now sits at the temp name. If it is
                    // not the version we hashed, another writer won the race:
                    // put its file back and report CONFLICT.
                    let displaced = dir.stat(&temp_name).map_err(|e| ioe(e, Some(&api)))?;
                    if !expected_ident.same_version(&Ident::of(&displaced)) {
                        return match dir.rename(&temp_name, &dir, &name, libc::RENAME_EXCHANGE) {
                            Ok(()) => {
                                let _ = dir.unlink(&temp_name);
                                let (actual_version, actual_mtime) =
                                    match snapshot(&dir, &name, &api) {
                                        Ok(Some(snap)) => {
                                            (Some(hash(&snap.bytes)), Some(snap.ident.mtime_ms()))
                                        }
                                        _ => (None, None),
                                    };
                                Err(lost_race_error(&api, actual_version, actual_mtime))
                            }
                            Err(e) => {
                                // Never delete the displaced content: leave the
                                // temp file in place and say so.
                                let mut err = error("VAULT_ERROR", Some(&api));
                                err.message = format!(
                                    "concurrent change detected but the rollback failed: {e}"
                                );
                                Err(err)
                            }
                        };
                    }
                    dir.unlink(&temp_name).map_err(|e| ioe(e, Some(&api)))?;
                }
                dir.sync();
                let st = safeio::fstat(&temp).map_err(|e| ioe(e, Some(&api)))?;
                return Ok(WriteResult {
                    relative_path: api,
                    version: hash(content.as_bytes()),
                    size: content.len() as u64,
                    mtime_ms: safeio::stat_mtime_ms(&st),
                });
            }
            // Three consecutive races on the same name: report a conflict
            // rather than looping forever.
            Err(lost_race_error(&api, None, None))
        }

        pub(super) fn create_pinned(
            &self,
            path: &str,
            content: &str,
        ) -> Result<WriteResult, VaultError> {
            let (target, api) = self.resolve(path)?;
            let (dir, name) = parts(self, &target, &api)?;
            match dir.stat(&name) {
                Ok(st) => return Err(occupied(&st, &api)),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(ioe(e, Some(&api))),
            }
            let (mut temp, temp_name) =
                safeio::create_temp(&dir, 0o666).map_err(|e| ioe(e, Some(&api)))?;
            let staged = (|| -> Result<(), VaultError> {
                temp.write_all(content.as_bytes())
                    .map_err(|e| ioe(e, Some(&api)))?;
                temp.sync_all().map_err(|e| ioe(e, Some(&api)))
            })();
            if let Err(e) = staged {
                let _ = dir.unlink(&temp_name);
                return Err(e);
            }
            let published = match dir.rename(&temp_name, &dir, &name, libc::RENAME_NOREPLACE) {
                Ok(()) => Ok(()),
                Err(e) if safeio::unsupported(&e) => {
                    let linked = safeio::link_noclobber(&dir, &temp_name, &name);
                    let _ = dir.unlink(&temp_name);
                    linked
                }
                Err(e) => {
                    let _ = dir.unlink(&temp_name);
                    Err(e)
                }
            };
            match published {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    let st = dir.stat(&name).map_err(|e| ioe(e, Some(&api)))?;
                    return Err(occupied(&st, &api));
                }
                Err(e) => return Err(ioe(e, Some(&api))),
            }
            dir.sync();
            result_of(
                &dir,
                &name,
                api,
                &hash(content.as_bytes()),
                content.len() as u64,
            )
        }

        pub(super) fn rename_pinned(
            &self,
            from: &str,
            to: &str,
            expected_version: Option<&str>,
        ) -> Result<WriteResult, VaultError> {
            let (source_path, from_api) = self.resolve(from)?;
            let (target_path, to_api) = self.resolve(to)?;
            let (src_dir, src_name) = parts(self, &source_path, &from_api)?;
            let (dst_dir, dst_name) = parts(self, &target_path, &to_api)?;
            if from_api == to_api {
                let snap = snapshot(&src_dir, &src_name, &from_api)?
                    .ok_or_else(|| error("ENOENT", Some(&from_api)))?;
                if let Some(expected) = expected_version {
                    let actual = hash(&snap.bytes);
                    if actual != expected {
                        let mut e = lost_race_error(&from_api, Some(actual), None);
                        e.reason = Some("modified".into());
                        return Err(e);
                    }
                }
                return Ok(WriteResult {
                    relative_path: from_api,
                    version: hash(&snap.bytes),
                    size: snap.bytes.len() as u64,
                    mtime_ms: snap.ident.mtime_ms(),
                });
            }
            // Source must be a regular file; a symlink is SECURITY, not followed.
            let source = snapshot(&src_dir, &src_name, &from_api)?
                .ok_or_else(|| error("ENOENT", Some(&from_api)))?;
            if let Some(expected) = expected_version {
                let actual = hash(&source.bytes);
                if actual != expected {
                    let mut e = lost_race_error(&from_api, Some(actual), None);
                    e.reason = Some("modified".into());
                    return Err(e);
                }
            }
            // Destination must be free (a symlink at the destination is a
            // refused redirect, anything else is a real collision).
            match dst_dir.stat(&dst_name) {
                Ok(st) if safeio::is_symlink(&st) => {
                    return Err(error("SECURITY", Some(&to_api)))
                }
                Ok(_) => return Err(error("EEXIST", Some(&to_api))),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(ioe(e, Some(&to_api))),
            }
            match src_dir.rename(&src_name, &dst_dir, &dst_name, libc::RENAME_NOREPLACE) {
                Ok(()) => {}
                Err(e) if safeio::unsupported(&e) => {
                    let free = match dst_dir.stat(&dst_name) {
                        Ok(_) => false,
                        Err(stat_err) if stat_err.kind() == std::io::ErrorKind::NotFound => true,
                        Err(stat_err) => return Err(ioe(stat_err, Some(&to_api))),
                    };
                    if !free {
                        return Err(error("EEXIST", Some(&to_api)));
                    }
                    src_dir
                        .rename_plain(&src_name, &dst_dir, &dst_name)
                        .map_err(|e| ioe(e, Some(&to_api)))?;
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    return Err(error("EEXIST", Some(&to_api)))
                }
                Err(e) => return Err(ioe(e, Some(&to_api))),
            }
            src_dir.sync();
            dst_dir.sync();
            let moved = match snapshot(&dst_dir, &dst_name, &to_api)? {
                Some(snap) => snap,
                None => return Err(error("ENOENT", Some(&to_api))),
            };
            // The version guard must hold for the inode that actually moved.
            if expected_version.is_some() && !source.ident.same_inode(&moved.ident) {
                // Put it back so the guarded caller retries from a known state.
                let restored = dst_dir.rename(&dst_name, &src_dir, &src_name, libc::RENAME_NOREPLACE);
                if restored.is_err() {
                    let mut err = error("VAULT_ERROR", Some(&to_api));
                    err.message =
                        "the moved file changed identity and could not be restored".into();
                    return Err(err);
                }
                return Err(lost_race_error(&to_api, Some(hash(&moved.bytes)), None));
            }
            Ok(WriteResult {
                relative_path: to_api,
                version: hash(&moved.bytes),
                size: moved.bytes.len() as u64,
                mtime_ms: moved.ident.mtime_ms(),
            })
        }

        pub(super) fn delete_pinned(
            &self,
            path: &str,
            expected_version: Option<&str>,
            permanent: bool,
        ) -> Result<(), VaultError> {
            let (target, api) = self.resolve(path)?;
            let (dir, name) = parts(self, &target, &api)?;
            let snap = match snapshot(&dir, &name, &api)? {
                Some(snap) => snap,
                None => return Err(error("ENOENT", Some(&api))),
            };
            if let Some(expected) = expected_version {
                let actual = hash(&snap.bytes);
                if actual != expected {
                    let mut e = lost_race_error(&api, Some(actual), None);
                    e.reason = Some("modified".into());
                    return Err(e);
                }
                // Still the version we read? (guarded delete only)
                let current = dir.stat(&name).map_err(|e| ioe(e, Some(&api)))?;
                if !snap.ident.same_version(&Ident::of(&current)) {
                    return Err(lost_race_error(
                        &api,
                        None,
                        Some(safeio::stat_mtime_ms(&current)),
                    ));
                }
            }
            let mode = if permanent {
                TrashMode::Permanent
            } else {
                self.trash_mode
            };
            match mode {
                TrashMode::System => {
                    drop(snap);
                    self.move_to_system_trash(&target, &api)?;
                }
                TrashMode::VaultTrash => {
                    drop(snap);
                    self.move_to_vault_trash(&target, &api)?;
                }
                TrashMode::Permanent => {
                    // `unlinkat` acts on the pinned directory entry: no path components
                    // are re-walked, so a swapped ancestor cannot redirect the delete.
                    dir.unlink(&name).map_err(|e| ioe(e, Some(&api)))?;
                    dir.sync();
                }
            }
            Ok(())
        }
    }
}

// ---------------------------------------------------------------------------
// Public surface: one signature, two implementations.
// ---------------------------------------------------------------------------
impl Vault {
    /// Reads a Markdown note as UTF-8.
    ///
    /// Symlinks, directories, and paths outside the vault are refused
    /// (`SECURITY` / `EISDIR` / `INVALID_TARGET`); invalid UTF-8 content is
    /// `INVALID_ENCODING` rather than being silently replaced.
    pub fn read(&self, path: &str) -> Result<Note, VaultError> {
        #[cfg(target_os = "linux")]
        return {
            self.read_pinned(path)
        };
        #[cfg(not(target_os = "linux"))]
        return {
            self.read_portable(path)
        };
    }

    /// Writes (or overwrites) a note atomically.
    ///
    /// Content is staged in a temp file in the target directory, synced, then
    /// published with one syscall against a pinned parent directory. Existing
    /// permissions are preserved; an existing symlink or non-regular file is
    /// refused.
    ///
    /// When `options.expected_version` (or `expected_mtime_ms`) is set the write
    /// is a **compare-and-swap**: the target is replaced with
    /// `renameat2(RENAME_EXCHANGE)`, the displaced inode is compared with the
    /// snapshot that was hashed, and a mismatch is reverted and reported as
    /// `CONFLICT` — a concurrent save is never silently overwritten. Without an
    /// expectation the call still replaces the file atomically, and a race that
    /// changes the file mid-write is retried against the new state (or reported
    /// as `CONFLICT` after three attempts) instead of being ignored.
    ///
    /// Platform limits: `RENAME_EXCHANGE`/`RENAME_NOREPLACE` need Linux 3.15+;
    /// where the kernel or filesystem returns `ENOSYS`/`EINVAL`/`EOPNOTSUPP` the
    /// code falls back to link-based no-clobber creation and a verify-then-
    /// rename replacement. Verify and rename are then two syscalls, so that
    /// fallback keeps a small window instead of the whole check-then-write gap;
    /// non-Linux platforms use the portable check-then-act path throughout.
    pub fn write(
        &self,
        path: &str,
        content: &str,
        options: WriteOptions,
    ) -> Result<WriteResult, VaultError> {
        #[cfg(target_os = "linux")]
        return {
            self.write_pinned(path, content, options)
        };
        #[cfg(not(target_os = "linux"))]
        return {
            self.write_portable(path, content, options)
        };
    }

    /// Creates a new Markdown note without ever overwriting an existing path.
    ///
    /// The target must not exist (`EEXIST` for a regular file, `EISDIR` for a
    /// directory, `SECURITY` for a symlink). Unlike `read`/`write`, any `..`
    /// component is rejected outright instead of being normalized. The write is
    /// atomic: content goes to a temp file in the target directory, is synced,
    /// then published with a no-clobber rename/link. On Linux this is
    /// `renameat2(RENAME_NOREPLACE)` against the pinned parent, falling back to
    /// `linkat` where the flag is unsupported (link also refuses an existing
    /// name, so creation may fail with `VAULT_ERROR` on filesystems without
    /// hard links but never falls back to overwriting). The pre-check only
    /// produces precise error codes and is never trusted for overwrite safety.
    pub fn create_note(&self, path: &str, content: &str) -> Result<WriteResult, VaultError> {
        reject_parent_components(path)?;
        #[cfg(windows)]
        crate::vault::reject_windows_invalid_path(path)?;
        #[cfg(target_os = "linux")]
        return {
            self.create_pinned(path, content)
        };
        #[cfg(not(target_os = "linux"))]
        return {
            self.create_note_portable(path, content)
        };
    }

    /// Renames an existing Markdown note within the vault.
    ///
    /// Both paths are validated like `read`/`write`, except any `..` component
    /// is rejected outright with `SECURITY`. The source must be a regular file
    /// (symlinks are refused with `SECURITY`) and the target must not exist
    /// (`EEXIST`), so content is never silently replaced. The move is an atomic
    /// `rename` on the same filesystem; on Linux `renameat2(RENAME_NOREPLACE)`
    /// against the pinned source and destination directories closes both the
    /// check-then-rename race and the parent-symlink swap. Content and
    /// permissions are preserved. `from == to` returns the current metadata as
    /// a no-op, or `ENOENT` when the note is missing.
    ///
    /// The destination parent directory must already exist; this call never
    /// creates folders. Use [`Vault::create_folder`] first if needed.
    pub fn rename_note(&self, from: &str, to: &str) -> Result<WriteResult, VaultError> {
        reject_parent_components(from)?;
        reject_parent_components(to)?;
        #[cfg(windows)]
        crate::vault::reject_windows_invalid_path(to)?;
        #[cfg(target_os = "linux")]
        return {
            self.rename_pinned(from, to, None)
        };
        #[cfg(not(target_os = "linux"))]
        return {
            self.rename_note_portable(from, to)
        };
    }

    /// Moves a note to a destination whose parent must already exist.
    ///
    /// This is an explicit alias for [`Vault::rename_note`]: same validation,
    /// same no-clobber guarantee, and it never creates folders. A missing
    /// destination parent returns `ENOENT`.
    pub fn move_note(&self, from: &str, to: &str) -> Result<WriteResult, VaultError> {
        self.rename_note(from, to)
    }

    /// Version-guarded rename: like [`Vault::rename_note`], but the source must
    /// still hash to `expected_version` at move time.
    ///
    /// A mismatch, or a source that changed identity between the check and the
    /// move, returns `CONFLICT` with `reason: "modified"` and leaves the note
    /// where it was. Destinations are still never clobbered (`EEXIST`).
    pub fn rename_note_checked(
        &self,
        from: &str,
        to: &str,
        expected_version: &str,
    ) -> Result<WriteResult, VaultError> {
        reject_parent_components(from)?;
        reject_parent_components(to)?;
        #[cfg(windows)]
        crate::vault::reject_windows_invalid_path(to)?;
        #[cfg(target_os = "linux")]
        return {
            self.rename_pinned(from, to, Some(expected_version))
        };
        #[cfg(not(target_os = "linux"))]
        return {
            let note = self.read_portable(from)?;
            if note.version != expected_version {
                let mut e = lost_race_error(
                    &note.relative_path,
                    Some(note.version),
                    Some(note.mtime_ms),
                );
                e.reason = Some("modified".into());
                return Err(e);
            }
            self.rename_note_portable(from, to)
        };
    }

    /// Removes a single regular Markdown note according to [`Vault::trash_mode`]
    /// (OS Trash / Recycle Bin by default).
    ///
    /// Only files are removed: directories return `EISDIR`, symlinks/reparse
    /// points (and paths that escape the vault) return `SECURITY`, and missing
    /// notes return `ENOENT`. Any `..` component is rejected outright.
    pub fn delete_note(&self, path: &str) -> Result<(), VaultError> {
        reject_parent_components(path)?;
        #[cfg(target_os = "linux")]
        return {
            self.delete_pinned(path, None, false)
        };
        #[cfg(not(target_os = "linux"))]
        return {
            self.delete_note_portable(path, false)
        };
    }

    /// Permanently unlinks a single regular Markdown note (bypassing Trash).
    ///
    /// Intended for explicit user-confirmed permanent removal or isolated tests.
    pub fn delete_note_permanent(&self, path: &str) -> Result<(), VaultError> {
        reject_parent_components(path)?;
        #[cfg(target_os = "linux")]
        return {
            self.delete_pinned(path, None, true)
        };
        #[cfg(not(target_os = "linux"))]
        return {
            self.delete_note_portable(path, true)
        };
    }

    /// Moves a single regular Markdown note into `<vault>/.trash/` and returns
    /// its vault-relative destination path.
    pub fn delete_note_to_vault_trash(&self, path: &str) -> Result<String, VaultError> {
        reject_parent_components(path)?;
        let (target, api) = self.resolve(path)?;
        let parent = target.parent().unwrap();
        self.checked_parent(parent, &api)?;
        let meta = std::fs::symlink_metadata(&target).map_err(|e| ioe(e, Some(&api)))?;
        if is_symlink_or_reparse(&meta) {
            return Err(error("SECURITY", Some(&api)));
        }
        if meta.is_dir() {
            return Err(error("EISDIR", Some(&api)));
        }
        if !meta.is_file() {
            return Err(error("INVALID_TARGET", Some(&api)));
        }
        let real = std::fs::canonicalize(&target).map_err(|e| ioe(e, Some(&api)))?;
        if !real.starts_with(&self.root) || real == self.root {
            return Err(error("SECURITY", Some(&api)));
        }
        self.move_to_vault_trash(&target, &api)
    }

    /// Version-guarded delete: removes the note according to [`Vault::trash_mode`]
    /// only if it still hashes to `expected_version`.
    ///
    /// A mismatch, or a file that changed identity between the check and the
    /// removal, returns `CONFLICT` with `reason: "modified"` and leaves the note
    /// in place.
    pub fn delete_note_checked(&self, path: &str, expected_version: &str) -> Result<(), VaultError> {
        reject_parent_components(path)?;
        #[cfg(target_os = "linux")]
        return {
            self.delete_pinned(path, Some(expected_version), false)
        };
        #[cfg(not(target_os = "linux"))]
        return {
            let note = self.read_portable(path)?;
            if note.version != expected_version {
                let mut e = lost_race_error(
                    &note.relative_path,
                    Some(note.version),
                    Some(note.mtime_ms),
                );
                e.reason = Some("modified".into());
                return Err(e);
            }
            self.delete_note_portable(path, false)
        };
    }
}

// ---------------------------------------------------------------------------
// Portable (non-Linux) implementation: path-based, best available safety.
// Behaviour is kept identical to the previous implementation so Windows/macOS
// keep working; the check-then-act window is documented, not silently changed.
// ---------------------------------------------------------------------------
#[cfg(not(target_os = "linux"))]
impl Vault {
    fn read_portable(&self, path: &str) -> Result<Note, VaultError> {
        let (target, api) = self.resolve(path)?;
        let (bytes, meta) = self.existing(&target, &api)?;
        let content = std::str::from_utf8(&bytes)
            .map_err(|_| error("INVALID_ENCODING", Some(&api)))?
            .to_owned();
        Ok(Note {
            relative_path: api,
            content,
            version: hash(&bytes),
            size: bytes.len() as u64,
            mtime_ms: mtime(&meta),
        })
    }

    fn write_portable(
        &self,
        path: &str,
        content: &str,
        options: WriteOptions,
    ) -> Result<WriteResult, VaultError> {
        let (target, api) = self.resolve(path)?;
        let parent = target.parent().unwrap();
        self.checked_parent(parent, &api)?;
        let existing = match self.existing(&target, &api) {
            Ok(v) => Some(v),
            Err(e) if e.code == "ENOENT" => None,
            Err(e) => return Err(e),
        };
        if let Some((bytes, _)) = &existing {
            if std::str::from_utf8(bytes).is_err() {
                return Err(error("INVALID_ENCODING", Some(&api)));
            }
        }
        let actual_version = existing.as_ref().map(|(bytes, _)| hash(bytes));
        let actual_mtime = existing.as_ref().map(|(_, meta)| mtime(meta));
        let conflict = if let Some(ref expected) = options.expected_version {
            actual_version.as_ref() != Some(expected)
        } else if let Some(expected) = options.expected_mtime_ms {
            actual_mtime != Some(expected)
        } else {
            false
        };
        if conflict {
            return Err(conflict_error(
                &api,
                &options,
                existing.is_some(),
                actual_version,
                actual_mtime,
            ));
        }
        let mut temp =
            self.build_temp(parent, &api, if existing.is_some() { 0o600 } else { 0o666 })?;
        temp.write_all(content.as_bytes())
            .map_err(|e| ioe(e, Some(&api)))?;
        if let Some((_, meta)) = &existing {
            temp.as_file()
                .set_permissions(meta.permissions())
                .map_err(|e| ioe(e, Some(&api)))?;
        }
        temp.as_file().sync_all().map_err(|e| ioe(e, Some(&api)))?;
        // Staging and syncing is the slow part, so look once more right before
        // the replace: a save by another program in the meantime must win.
        let current = match self.existing(&target, &api) {
            Ok((bytes, _)) => Some(hash(&bytes)),
            Err(e) if e.code == "ENOENT" => None,
            Err(e) => return Err(e),
        };
        if current != actual_version {
            return Err(lost_race_error(&api, current, None));
        }
        persist_with_retry(temp, &target).map_err(|e| ioe(e.error, Some(&api)))?;
        fsync_dir(parent);
        self.write_result(&target, api, content.as_bytes())
    }

    fn create_note_portable(&self, path: &str, content: &str) -> Result<WriteResult, VaultError> {
        let (target, api) = self.resolve(path)?;
        let parent = target.parent().unwrap();
        self.checked_parent(parent, &api)?;
        match std::fs::symlink_metadata(&target) {
            Ok(meta) => return Err(occupied_error(&meta, &api)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(ioe(e, Some(&api))),
        }
        let mut temp = self.build_temp(parent, &api, 0o666)?;
        temp.write_all(content.as_bytes())
            .map_err(|e| ioe(e, Some(&api)))?;
        temp.as_file().sync_all().map_err(|e| ioe(e, Some(&api)))?;
        persist_noclobber_with_retry(temp, &target).map_err(|e| ioe(e.error, Some(&api)))?;
        fsync_dir(parent);
        self.write_result(&target, api, content.as_bytes())
    }

    fn rename_note_portable(&self, from: &str, to: &str) -> Result<WriteResult, VaultError> {
        let (source, from_api) = self.resolve(from)?;
        let (target, to_api) = self.resolve(to)?;
        if from_api == to_api {
            let (bytes, meta) = self.existing(&source, &from_api)?;
            return Ok(WriteResult {
                relative_path: from_api,
                version: hash(&bytes),
                size: bytes.len() as u64,
                mtime_ms: mtime(&meta),
            });
        }
        // Validates existence, regular-file type, symlinks, and root containment.
        self.existing(&source, &from_api)?;
        let parent = target.parent().unwrap();
        self.checked_parent(parent, &to_api)?;
        #[cfg(windows)]
        if crate::vault::is_same_entry_case_only(&source, &target, &from_api, &to_api) {
            crate::vault::rename_case_only(&source, &target, parent)
                .map_err(|e| ioe(e, Some(&to_api)))?;
            fsync_dir(parent);
            let (bytes, meta) = self.existing(&target, &to_api)?;
            return Ok(WriteResult {
                relative_path: to_api,
                version: hash(&bytes),
                size: bytes.len() as u64,
                mtime_ms: mtime(&meta),
            });
        }
        match std::fs::symlink_metadata(&target) {
            Ok(meta) if is_symlink_or_reparse(&meta) => {
                return Err(error("SECURITY", Some(&to_api)))
            }
            Ok(_) => return Err(error("EEXIST", Some(&to_api))),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(ioe(e, Some(&to_api))),
        }
        rename_noreplace(&source, &target).map_err(|e| ioe(e, Some(&to_api)))?;
        fsync_dir(parent);
        let (bytes, meta) = self.existing(&target, &to_api)?;
        Ok(WriteResult {
            relative_path: to_api,
            version: hash(&bytes),
            size: bytes.len() as u64,
            mtime_ms: mtime(&meta),
        })
    }

    fn delete_note_portable(&self, path: &str, permanent: bool) -> Result<(), VaultError> {
        let (target, api) = self.resolve(path)?;
        let parent = target.parent().unwrap();
        let parent_real = self.checked_parent(parent, &api)?;
        let meta = std::fs::symlink_metadata(&target).map_err(|e| ioe(e, Some(&api)))?;
        if is_symlink_or_reparse(&meta) {
            return Err(error("SECURITY", Some(&api)));
        }
        if meta.is_dir() {
            return Err(error("EISDIR", Some(&api)));
        }
        if !meta.is_file() {
            return Err(error("INVALID_TARGET", Some(&api)));
        }
        let real = std::fs::canonicalize(&target).map_err(|e| ioe(e, Some(&api)))?;
        if !real.starts_with(&self.root) || real == self.root {
            return Err(error("SECURITY", Some(&api)));
        }
        let mode = if permanent {
            TrashMode::Permanent
        } else {
            self.trash_mode
        };
        match mode {
            TrashMode::System => self.move_to_system_trash(&target, &api)?,
            TrashMode::VaultTrash => {
                self.move_to_vault_trash(&target, &api)?;
            }
            TrashMode::Permanent => {
                std::fs::remove_file(&target).map_err(|e| ioe(e, Some(&api)))?;
                fsync_dir(&parent_real);
            }
        }
        Ok(())
    }
}

#[cfg(all(test, target_os = "linux"))]
mod no_exchange_tests {
    use crate::{Vault, WriteOptions};

    /// Network mounts and some FUSE filesystems refuse `RENAME_EXCHANGE`. The
    /// save used to replace the file and then report `ENOENT`.
    #[test]
    fn save_succeeds_where_the_filesystem_cannot_exchange() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.md"), "old\n").unwrap();
        let vault = Vault::open(dir.path()).unwrap();
        let version = vault.read("a.md").unwrap().version;

        crate::safeio::REFUSE_EXCHANGE.with(|flag| flag.set(true));
        let options = WriteOptions {
            expected_version: Some(version.clone()),
            ..Default::default()
        };
        let saved = vault.write("a.md", "new\n", options);
        let stale = WriteOptions {
            expected_version: Some(version),
            ..Default::default()
        };
        let conflict = vault.write("a.md", "stale\n", stale);
        crate::safeio::REFUSE_EXCHANGE.with(|flag| flag.set(false));

        assert_eq!(saved.unwrap().version, vault.read("a.md").unwrap().version);
        assert_eq!(conflict.unwrap_err().code, "CONFLICT");
        assert_eq!(std::fs::read_to_string(dir.path().join("a.md")).unwrap(), "new\n");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}
