//! Folder operations.
//!
//! Folder paths are vault-relative and use the same API shape as notes
//! (`a/b`, forward slashes) but never require a Markdown extension. All
//! destructive operations reject `..`, absolute paths, the vault root itself,
//! and symlink escapes; recursive deletion unlinks symlinks instead of
//! following them.

use crate::error::{error, ioe, VaultError};
use crate::model::{FolderEntry, TrashMode};
use crate::vault::{fsync_dir, is_symlink_or_reparse, rename_noreplace, to_api_path, Vault};
use std::fs;
use std::path::{Component, Path, PathBuf};

impl Vault {
    /// Creates a vault-relative directory.
    ///
    /// The returned [`FolderEntry`] carries the normalized path (`a/b`).
    /// The parent must already exist: this call never creates intermediate
    /// folders. The target must not exist (`EEXIST` for a file or directory,
    /// `SECURITY` for a symlink). Empty paths, absolute paths, and the vault
    /// root (`.`) are refused, and a `..` component is always `SECURITY`.
    /// A symlinked parent that resolves outside the vault is `SECURITY`.
    pub fn create_folder(&self, path: &str) -> Result<FolderEntry, VaultError> {
        #[cfg(windows)]
        crate::vault::reject_windows_invalid_path(path)?;
        let (target, api) = self.resolve_folder(path)?;
        let parent = target.parent().unwrap();
        self.checked_parent(parent, &api)?;
        match fs::symlink_metadata(&target) {
            Ok(meta) if is_symlink_or_reparse(&meta) => return Err(error("SECURITY", Some(&api))),
            Ok(_) => return Err(error("EEXIST", Some(&api))),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(ioe(e, Some(&api))),
        }
        fs::create_dir(&target).map_err(|e| ioe(e, Some(&api)))?;
        fsync_dir(parent);
        Ok(FolderEntry { relative_path: api })
    }

    /// Renames a directory within the vault without overwriting anything.
    ///
    /// Both paths are validated like [`Vault::create_folder`]. The source must
    /// be a real directory inside the vault (symlinks are `SECURITY`), the
    /// destination parent must exist, and the destination must not exist
    /// (`EEXIST`, `SECURITY` for a symlink). The rename is atomic and
    /// no-clobber (`renameat2(RENAME_NOREPLACE)` on Linux, with a documented
    /// check-then-rename fallback); permissions and contents are preserved by
    /// the filesystem. Moving a folder into itself or one of its descendants
    /// is `INVALID_TARGET`. Returns the normalized destination path.
    pub fn rename_folder(&self, from: &str, to: &str) -> Result<FolderEntry, VaultError> {
        #[cfg(windows)]
        crate::vault::reject_windows_invalid_path(to)?;
        let (source, from_api) = self.resolve_folder(from)?;
        let (target, to_api) = self.resolve_folder(to)?;
        let meta = fs::symlink_metadata(&source).map_err(|e| ioe(e, Some(&from_api)))?;
        if is_symlink_or_reparse(&meta) {
            return Err(error("SECURITY", Some(&from_api)));
        }
        if !meta.is_dir() {
            return Err(error("ENOTDIR", Some(&from_api)));
        }
        let real_source = fs::canonicalize(&source).map_err(|e| ioe(e, Some(&from_api)))?;
        if !real_source.starts_with(&self.root) || real_source == self.root {
            return Err(error("SECURITY", Some(&from_api)));
        }
        if from_api == to_api {
            return Ok(FolderEntry {
                relative_path: from_api,
            });
        }
        let parent = target.parent().unwrap();
        let real_parent = self.checked_parent(parent, &to_api)?;
        #[cfg(windows)]
        if crate::vault::is_same_entry_case_only(&source, &target, &from_api, &to_api) {
            crate::vault::rename_case_only(&source, &target, &real_parent)
                .map_err(|e| ioe(e, Some(&to_api)))?;
            fsync_dir(&real_parent);
            return Ok(FolderEntry {
                relative_path: to_api,
            });
        }
        match fs::symlink_metadata(&target) {
            Ok(meta) if is_symlink_or_reparse(&meta) => {
                return Err(error("SECURITY", Some(&to_api)))
            }
            Ok(_) => return Err(error("EEXIST", Some(&to_api))),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(ioe(e, Some(&to_api))),
        }
        if real_parent.starts_with(&real_source) {
            return Err(error("INVALID_TARGET", Some(&to_api)));
        }
        rename_noreplace(&source, &target).map_err(|e| ioe(e, Some(&to_api)))?;
        fsync_dir(&real_parent);
        if let Some(old_parent) = real_source.parent() {
            fsync_dir(old_parent);
        }
        Ok(FolderEntry {
            relative_path: to_api,
        })
    }

    /// Removes a directory according to [`Vault::trash_mode`] (OS Trash /
    /// Recycle Bin by default).
    ///
    /// Refused cases: the vault root, empty/`.` paths, absolute paths, any
    /// `..` component, symlinks/reparse points, and paths resolving outside the
    /// vault (`SECURITY`); a non-directory is `ENOTDIR`. With `recursive == false`
    /// the directory must be empty, otherwise `ENOTEMPTY`.
    pub fn delete_folder(&self, path: &str, recursive: bool) -> Result<(), VaultError> {
        self.delete_folder_inner(path, recursive, self.trash_mode)
    }

    /// Permanently removes a directory (bypassing Trash).
    ///
    /// With `recursive == true`, contents are deleted bottom-up; symlink and
    /// junction entries are unlinked without following them.
    pub fn delete_folder_permanent(&self, path: &str, recursive: bool) -> Result<(), VaultError> {
        self.delete_folder_inner(path, recursive, TrashMode::Permanent)
    }

    /// Moves a directory into `<vault>/.trash/` and returns its vault-relative
    /// destination path.
    pub fn delete_folder_to_vault_trash(
        &self,
        path: &str,
        recursive: bool,
    ) -> Result<String, VaultError> {
        let (target, api, real) = self.validate_delete_folder(path, recursive)?;
        let trashed = self.move_to_vault_trash(&target, &api)?;
        if let Some(parent) = real.parent() {
            fsync_dir(parent);
        }
        Ok(trashed)
    }

    fn validate_delete_folder(
        &self,
        path: &str,
        recursive: bool,
    ) -> Result<(PathBuf, String, PathBuf), VaultError> {
        let (target, api) = self.resolve_folder(path)?;
        let meta = fs::symlink_metadata(&target).map_err(|e| ioe(e, Some(&api)))?;
        if is_symlink_or_reparse(&meta) {
            return Err(error("SECURITY", Some(&api)));
        }
        if !meta.is_dir() {
            return Err(error("ENOTDIR", Some(&api)));
        }
        let real = fs::canonicalize(&target).map_err(|e| ioe(e, Some(&api)))?;
        if !real.starts_with(&self.root) || real == self.root {
            return Err(error("SECURITY", Some(&api)));
        }
        if !recursive {
            let mut entries = fs::read_dir(&target).map_err(|e| ioe(e, Some(&api)))?;
            if entries.next().is_some() {
                return Err(error("ENOTEMPTY", Some(&api)));
            }
        }
        Ok((target, api, real))
    }

    fn delete_folder_inner(
        &self,
        path: &str,
        recursive: bool,
        mode: TrashMode,
    ) -> Result<(), VaultError> {
        let (target, api, real) = self.validate_delete_folder(path, recursive)?;
        match mode {
            TrashMode::System => {
                // Ensure no symlink/reparse point inside a recursive folder
                // tricks an OS trash backend into following outside the vault.
                self.move_to_system_trash(&target, &api)?;
            }
            TrashMode::VaultTrash => {
                self.move_to_vault_trash(&target, &api)?;
            }
            TrashMode::Permanent => {
                if recursive {
                    remove_dir_contents(&target, &api)?;
                } else {
                    fs::remove_dir(&target).map_err(|e| ioe(e, Some(&api)))?;
                }
            }
        }
        if let Some(parent) = real.parent() {
            fsync_dir(parent);
        }
        Ok(())
    }

    /// Resolves a folder path, refusing root-relative, absolute, and traversal
    /// forms. Returns the filesystem path plus the normalized API path.
    pub(crate) fn resolve_folder(&self, path: &str) -> Result<(PathBuf, String), VaultError> {
        if path.is_empty() || path.contains('\0') || Path::new(path).is_absolute() {
            return Err(error("INVALID_PATH", Some(path)));
        }
        let mut relative = PathBuf::new();
        for component in Path::new(path).components() {
            match component {
                Component::Normal(value) => relative.push(value),
                Component::CurDir => {}
                Component::ParentDir => return Err(error("SECURITY", Some(path))),
                _ => return Err(error("INVALID_PATH", Some(path))),
            }
        }
        if relative.as_os_str().is_empty() {
            // `""`, ".", "./", and "a/.." are all attempts to address the root.
            return Err(error("SECURITY", Some(path)));
        }
        Ok((self.root.join(&relative), to_api_path(&relative)))
    }
}

/// Deletes the contents of `dir` (which must be a real directory) without
/// following symlinks or Windows junctions, then removes `dir` itself.
fn remove_dir_contents(dir: &Path, api: &str) -> Result<(), VaultError> {
    let entries = fs::read_dir(dir).map_err(|e| ioe(e, Some(api)))?;
    for entry in entries {
        let entry = entry.map_err(|e| ioe(e, Some(api)))?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|e| ioe(e, Some(api)))?;
        if is_symlink_or_reparse(&meta) {
            // Unlink symlink or junction itself; never recurse into target.
            if meta.is_dir() {
                fs::remove_dir(&path)
                    .or_else(|_| fs::remove_file(&path))
                    .map_err(|e| ioe(e, Some(api)))?;
            } else {
                fs::remove_file(&path).map_err(|e| ioe(e, Some(api)))?;
            }
        } else if !meta.is_dir() {
            fs::remove_file(&path).map_err(|e| ioe(e, Some(api)))?;
        } else {
            remove_dir_contents(&path, api)?;
        }
    }
    fs::remove_dir(dir).map_err(|e| ioe(e, Some(api)))
}
