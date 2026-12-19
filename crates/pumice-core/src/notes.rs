//! Note level operations: read, write, create, rename/move, and delete.

use crate::error::{error, ioe, VaultError};
use crate::model::{Note, WriteOptions, WriteResult};
use crate::vault::{
    fsync_dir, hash, mtime, occupied_error, reject_parent_components, rename_noreplace, Vault,
};
use std::fs;
use std::io::Write;

impl Vault {
    /// Reads a Markdown note as UTF-8.
    ///
    /// Symlinks, directories, and paths outside the vault are refused
    /// (`SECURITY` / `EISDIR` / `INVALID_TARGET`); invalid UTF-8 content is
    /// `INVALID_ENCODING` rather than being silently replaced.
    pub fn read(&self, path: &str) -> Result<Note, VaultError> {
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

    /// Writes (or overwrites) a note atomically.
    ///
    /// Content is written to a temp file in the target directory, synced, then
    /// renamed over the target. Existing permissions are preserved; an
    /// existing symlink or non-regular file is refused. `options` can carry an
    /// expected version or mtime; a mismatch returns `CONFLICT` and leaves the
    /// file untouched.
    pub fn write(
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
            let mut e = error("CONFLICT", Some(&api));
            e.reason = Some(
                if existing.is_some() {
                    "modified"
                } else {
                    "deleted"
                }
                .into(),
            );
            e.expected_version = options.expected_version;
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
            return Err(e);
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
        temp.persist(&target)
            .map_err(|e| ioe(e.error, Some(&api)))?;
        fsync_dir(parent);
        self.write_result(&target, api, content.as_bytes())
    }

    /// Creates a new Markdown note without ever overwriting an existing path.
    ///
    /// The target must not exist (`EEXIST` for a regular file, `EISDIR` for a
    /// directory, `SECURITY` for a symlink). Unlike `read`/`write`, any `..`
    /// component is rejected outright instead of being normalized. The write is
    /// atomic: content goes to a temp file in the target directory, is synced,
    /// then published with a no-clobber rename/link (`persist_noclobber`). On
    /// Linux this uses `renameat2(RENAME_NOREPLACE)`; where that flag is
    /// unsupported tempfile falls back to `hard_link`, which also refuses an
    /// existing name (so creation may fail with `VAULT_ERROR` on filesystems
    /// without hard links, but never falls back to overwriting). The pre-check
    /// is only used to return precise error codes and is never trusted for
    /// overwrite safety.
    pub fn create_note(&self, path: &str, content: &str) -> Result<WriteResult, VaultError> {
        reject_parent_components(path)?;
        let (target, api) = self.resolve(path)?;
        let parent = target.parent().unwrap();
        self.checked_parent(parent, &api)?;
        match fs::symlink_metadata(&target) {
            Ok(meta) => return Err(occupied_error(&meta, &api)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(ioe(e, Some(&api))),
        }
        let mut temp = self.build_temp(parent, &api, 0o666)?;
        temp.write_all(content.as_bytes())
            .map_err(|e| ioe(e, Some(&api)))?;
        temp.as_file().sync_all().map_err(|e| ioe(e, Some(&api)))?;
        temp.persist_noclobber(&target)
            .map_err(|e| ioe(e.error, Some(&api)))?;
        fsync_dir(parent);
        self.write_result(&target, api, content.as_bytes())
    }

    /// Renames an existing Markdown note within the vault.
    ///
    /// Both paths are validated like `read`/`write`, except any `..` component
    /// is rejected outright with `SECURITY`. The source must be a regular file
    /// (symlinks are refused with `SECURITY`) and the target must not exist
    /// (`EEXIST`), so content is never silently replaced. The move is an atomic
    /// `rename` on the same filesystem; on Linux `renameat2(RENAME_NOREPLACE)`
    /// closes the check-then-rename race, with a documented check-then-rename
    /// fallback where the flag is unsupported. Content and permissions are
    /// preserved. `from == to` returns the current metadata as a no-op, or
    /// `ENOENT` when the note is missing.
    ///
    /// The destination parent directory must already exist; this call never
    /// creates folders. Use [`Vault::create_folder`] first if needed.
    pub fn rename_note(&self, from: &str, to: &str) -> Result<WriteResult, VaultError> {
        reject_parent_components(from)?;
        reject_parent_components(to)?;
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
        match fs::symlink_metadata(&target) {
            Ok(meta) if meta.file_type().is_symlink() => {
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

    /// Moves a note to a destination whose parent must already exist.
    ///
    /// This is an explicit alias for [`Vault::rename_note`]: same validation,
    /// same no-clobber guarantee, and it never creates folders. A missing
    /// destination parent returns `ENOENT`.
    pub fn move_note(&self, from: &str, to: &str) -> Result<WriteResult, VaultError> {
        self.rename_note(from, to)
    }

    /// Deletes a single regular Markdown note.
    ///
    /// Only files are removed: directories return `EISDIR`, symlinks (and
    /// paths that escape the vault) return `SECURITY`, and missing notes
    /// return `ENOENT`. Any `..` component is rejected outright. Deletion does
    /// not require read permission on the note, only write permission on its
    /// directory, and it never removes anything but the resolved file.
    pub fn delete_note(&self, path: &str) -> Result<(), VaultError> {
        reject_parent_components(path)?;
        let (target, api) = self.resolve(path)?;
        let parent = target.parent().unwrap();
        let parent_real = self.checked_parent(parent, &api)?;
        let meta = fs::symlink_metadata(&target).map_err(|e| ioe(e, Some(&api)))?;
        if meta.file_type().is_symlink() {
            return Err(error("SECURITY", Some(&api)));
        }
        if meta.is_dir() {
            return Err(error("EISDIR", Some(&api)));
        }
        if !meta.is_file() {
            return Err(error("INVALID_TARGET", Some(&api)));
        }
        let real = fs::canonicalize(&target).map_err(|e| ioe(e, Some(&api)))?;
        if !real.starts_with(&self.root) || real == self.root {
            return Err(error("SECURITY", Some(&api)));
        }
        fs::remove_file(&target).map_err(|e| ioe(e, Some(&api)))?;
        fsync_dir(&parent_real);
        Ok(())
    }
}
