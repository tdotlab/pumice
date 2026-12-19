//! Opening a vault, path resolution, listing, and shared filesystem helpers.

use crate::error::{error, ioe, VaultError};
use crate::model::{ListEntry, ListOptions, ListResult, TrashMode};
use sha2::{Digest, Sha256};
use std::{
    ffi::OsStr,
    fs,
    io::Read,
    path::{Component, Path, PathBuf},
    time::UNIX_EPOCH,
};

/// An opened Markdown vault.
///
/// The vault root is canonicalized on open, so every containment check
/// (`starts_with(&self.root)`) compares against a real path. The public `root`
/// field is preserved for compatibility with the Tauri bridge.
#[derive(Debug)]
pub struct Vault {
    pub root: PathBuf,
    /// Pinned root descriptor (Linux): every note/folder operation resolves
    /// relative to this handle, so a root path swap cannot redirect a write.
    #[cfg(target_os = "linux")]
    pub(crate) root_dir: crate::safeio::Dir,
    pub(crate) extensions: Vec<String>,
    pub(crate) trash_mode: TrashMode,
}

impl Vault {
    /// Opens a vault with a custom set of Markdown extensions.
    ///
    /// Extensions are trimmed, lowercased, and may be given with or without a
    /// leading dot. An empty list or a blank extension is `INVALID_OPTIONS`.
    pub fn open_with_extensions(
        path: impl AsRef<Path>,
        extensions: Vec<String>,
    ) -> Result<Self, VaultError> {
        let mut vault = Self::open(path)?;
        if extensions.is_empty() || extensions.iter().any(|e| e.trim().is_empty()) {
            return Err(error("INVALID_OPTIONS", None));
        }
        vault.extensions = extensions
            .into_iter()
            .map(|e| e.trim().trim_start_matches('.').to_lowercase())
            .collect();
        Ok(vault)
    }

    /// Opens an existing directory as a vault.
    ///
    /// The path is canonicalized; a missing path is `ENOENT`, a non-directory
    /// is `ENOTDIR`. Default extensions are `md`, `markdown`, `mdown`, `mkd`
    /// (case-insensitive).
    pub fn open(path: impl AsRef<Path>) -> Result<Self, VaultError> {
        let path = path.as_ref();
        if path.as_os_str().is_empty() || path.to_string_lossy().contains('\0') {
            return Err(error("INVALID_PATH", None));
        }
        let root = fs::canonicalize(path).map_err(|e| ioe(e, None))?;
        if !root.is_dir() {
            return Err(error("ENOTDIR", None));
        }
        Self::build(root)
    }

    /// Constructs the vault around an already-canonicalized root directory.
    ///
    /// On Linux this pins an `O_PATH` descriptor for the root; every later
    /// operation resolves relative to it, which is what makes the "is this
    /// still inside the vault?" question answerable without re-walking a path.
    fn build(root: PathBuf) -> Result<Self, VaultError> {
        #[cfg(target_os = "linux")]
        return {
            let root_dir = crate::safeio::Dir::open_root(&root).map_err(|e| ioe(e, None))?;
            Ok(Self {
                root,
                root_dir,
                extensions: default_extensions(),
                trash_mode: TrashMode::System,
            })
        };
        #[cfg(not(target_os = "linux"))]
        return Ok(Self {
            root,
            extensions: default_extensions(),
            trash_mode: TrashMode::System,
        });
    }

    /// Configures how `delete_note` and `delete_folder` remove entries.
    ///
    /// Defaults to [`TrashMode::System`] (OS Recycle Bin / Trash). Use
    /// [`TrashMode::VaultTrash`] for an in-vault `.trash/` folder or
    /// [`TrashMode::Permanent`] for direct removal in isolated tests.
    pub fn with_trash_mode(mut self, mode: TrashMode) -> Self {
        self.trash_mode = mode;
        self
    }

    /// Returns the currently configured [`TrashMode`].
    pub fn trash_mode(&self) -> TrashMode {
        self.trash_mode
    }

    /// Lexically normalizes a vault-relative path to `(relative_path, api_path)`.
    ///
    /// `.` and `..` are normalized (climbing above the root is `SECURITY`),
    /// empty/absolute paths and NUL bytes are `INVALID_PATH`. Does not check
    /// extensions or touch the filesystem.
    pub(crate) fn normalize_relative(&self, path: &str) -> Result<(PathBuf, String), VaultError> {
        if path.is_empty() || path.contains('\0') || Path::new(path).is_absolute() {
            return Err(error("INVALID_PATH", Some(path)));
        }
        let mut relative = PathBuf::new();
        for c in Path::new(path).components() {
            match c {
                Component::Normal(v) => relative.push(v),
                Component::CurDir => {}
                Component::ParentDir => {
                    if !relative.pop() {
                        return Err(error("SECURITY", Some(path)));
                    }
                }
                _ => return Err(error("INVALID_PATH", Some(path))),
            }
        }
        if relative.as_os_str().is_empty() {
            return Err(error("SECURITY", Some(path)));
        }
        let api = to_api_path(&relative);
        Ok((relative, api))
    }

    /// Resolves a note path to a filesystem path plus its normalized API path.
    ///
    /// `.` and `..` are normalized (a leading `..` is `SECURITY`), absolute
    /// paths and NUL bytes are `INVALID_PATH`, and non-Markdown extensions are
    /// `NOT_MARKDOWN`. This intentionally does not canonicalize symlinks: the
    /// callers additionally check the parent directory and the target itself.
    pub(crate) fn resolve(&self, path: &str) -> Result<(PathBuf, String), VaultError> {
        let (relative, api) = self.normalize_relative(path)?;
        if !self.is_markdown_extension(relative.extension()) {
            return Err(error("NOT_MARKDOWN", Some(&api)));
        }
        Ok((self.root.join(relative), api))
    }

    /// Returns true when `extension` is one of the configured Markdown suffixes.
    pub(crate) fn is_markdown_extension(&self, extension: Option<&OsStr>) -> bool {
        extension
            .and_then(OsStr::to_str)
            .map(|e| self.extensions.contains(&e.to_lowercase()))
            .unwrap_or(false)
    }

    /// Reads a target after validating that it is a regular, non-symlink file
    /// inside the vault. Used by read/write/rename and by listing.
    pub(crate) fn existing(
        &self,
        target: &Path,
        api: &str,
    ) -> Result<(Vec<u8>, fs::Metadata), VaultError> {
        self.existing_with_limit(target, api, None)
    }

    /// Like [`Vault::existing`], optionally refusing files larger than
    /// `max_bytes` with `TOO_LARGE` before reading their bytes.
    pub(crate) fn existing_with_limit(
        &self,
        target: &Path,
        api: &str,
        max_bytes: Option<u64>,
    ) -> Result<(Vec<u8>, fs::Metadata), VaultError> {
        let meta = fs::symlink_metadata(target).map_err(|e| ioe(e, Some(api)))?;
        if is_symlink_or_reparse(&meta) {
            return Err(error("SECURITY", Some(api)));
        }
        if meta.is_dir() {
            return Err(error("EISDIR", Some(api)));
        }
        if !meta.is_file() {
            return Err(error("INVALID_TARGET", Some(api)));
        }
        if let Some(max) = max_bytes {
            if meta.len() > max {
                return Err(error("TOO_LARGE", Some(api)));
            }
        }
        let real = fs::canonicalize(target).map_err(|e| ioe(e, Some(api)))?;
        if !real.starts_with(&self.root) || real == self.root {
            return Err(error("SECURITY", Some(api)));
        }
        let mut opts = fs::OpenOptions::new();
        opts.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.custom_flags(libc::O_NOFOLLOW);
        }
        let mut f = opts.open(target).map_err(|e| ioe(e, Some(api)))?;
        let meta = f.metadata().map_err(|e| ioe(e, Some(api)))?;
        if !meta.is_file() {
            return Err(error("INVALID_TARGET", Some(api)));
        }
        if let Some(max) = max_bytes {
            if meta.len() > max {
                return Err(error("TOO_LARGE", Some(api)));
            }
        }
        let mut bytes = Vec::new();
        f.read_to_end(&mut bytes).map_err(|e| ioe(e, Some(api)))?;
        Ok((bytes, meta))
    }

    /// Validates that `parent` exists, is real, and is inside the vault.
    ///
    /// Returns the canonicalized parent. A symlinked or reparse-point parent
    /// that escapes the vault root (or any reparse point below the vault root)
    /// is `SECURITY`.
    pub(crate) fn checked_parent(&self, parent: &Path, api: &str) -> Result<PathBuf, VaultError> {
        if let Ok(relative) = parent.strip_prefix(&self.root) {
            let mut cur = self.root.clone();
            for component in relative.components() {
                if let Component::Normal(part) = component {
                    cur.push(part);
                    let meta = fs::symlink_metadata(&cur).map_err(|e| ioe(e, Some(api)))?;
                    if is_symlink_or_reparse(&meta) {
                        return Err(error("SECURITY", Some(api)));
                    }
                }
            }
        }
        let real = fs::canonicalize(parent).map_err(|e| ioe(e, Some(api)))?;
        if !real.starts_with(&self.root) {
            return Err(error("SECURITY", Some(api)));
        }
        Ok(real)
    }

    /// Ensures a vault-relative folder exists without following symlinks or
    /// Windows junctions/reparse points. Empty string resolves to the vault root.
    pub(crate) fn ensure_dir_safe(&self, folder: &str) -> Result<(PathBuf, String), VaultError> {
        if folder.is_empty() {
            return Ok((self.root.clone(), String::new()));
        }
        if folder.contains('\0')
            || Path::new(folder).is_absolute()
            || folder.starts_with('\\')
            || has_windows_drive_prefix(folder)
        {
            return Err(error("INVALID_PATH", Some(folder)));
        }
        reject_parent_components(folder)?;
        let (relative, api) = self.normalize_relative(folder)?;
        #[cfg(windows)]
        reject_windows_invalid_path(&api)?;
        let mut cur = self.root.clone();
        for component in relative.components() {
            if let Component::Normal(part) = component {
                cur.push(part);
                match fs::symlink_metadata(&cur) {
                    Ok(meta) => {
                        if is_symlink_or_reparse(&meta) {
                            return Err(error("SECURITY", Some(&api)));
                        }
                        if !meta.is_dir() {
                            return Err(error("ENOTDIR", Some(&api)));
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                        fs::create_dir(&cur).map_err(|err| ioe(err, Some(&api)))?;
                    }
                    Err(e) => return Err(ioe(e, Some(&api))),
                }
            }
        }
        let real = fs::canonicalize(&cur).map_err(|e| ioe(e, Some(&api)))?;
        if !real.starts_with(&self.root) {
            return Err(error("SECURITY", Some(&api)));
        }
        Ok((cur, api))
    }

    /// Atomically writes `bytes` to `target` (sibling temp file + sync + replace).
    pub(crate) fn write_atomic_bytes(
        &self,
        target: &Path,
        api: &str,
        bytes: &[u8],
    ) -> Result<(), VaultError> {
        use std::io::Write;
        let parent = target
            .parent()
            .ok_or_else(|| error("INVALID_PATH", Some(api)))?;
        self.checked_parent(parent, api)?;
        if let Ok(meta) = fs::symlink_metadata(target) {
            if is_symlink_or_reparse(&meta) {
                return Err(error("SECURITY", Some(api)));
            }
            if meta.is_dir() {
                return Err(error("EISDIR", Some(api)));
            }
        }
        let mut temp = self.build_temp(parent, api, 0o600)?;
        temp.write_all(bytes).map_err(|e| ioe(e, Some(api)))?;
        temp.as_file().sync_all().map_err(|e| ioe(e, Some(api)))?;
        #[cfg(target_os = "linux")]
        temp.persist(target).map_err(|e| ioe(e.error, Some(api)))?;
        #[cfg(not(target_os = "linux"))]
        persist_with_retry(temp, target).map_err(|e| ioe(e.error, Some(api)))?;
        fsync_dir(parent);
        Ok(())
    }

    /// Moves `target` into `<vault>/.trash/` with a unique collision suffix and
    /// returns the vault-relative destination path.
    pub(crate) fn move_to_vault_trash(
        &self,
        target: &Path,
        api: &str,
    ) -> Result<String, VaultError> {
        let (trash_dir, _) = self.ensure_dir_safe(".trash")?;
        let base_name = target
            .file_name()
            .and_then(OsStr::to_str)
            .ok_or_else(|| error("INVALID_PATH", Some(api)))?;
        let candidate = unique_sibling_path(&trash_dir, base_name)?;
        fs::rename(target, &candidate).map_err(|e| ioe(e, Some(api)))?;
        fsync_dir(&trash_dir);
        if let Some(parent) = target.parent() {
            fsync_dir(parent);
        }
        let rel_name = candidate
            .file_name()
            .and_then(OsStr::to_str)
            .unwrap_or(base_name);
        Ok(format!(".trash/{rel_name}"))
    }

    /// Removes `target` using the OS Trash (`trash` crate) or `.trash/` fallback.
    pub(crate) fn move_to_system_trash(&self, target: &Path, api: &str) -> Result<(), VaultError> {
        trash::delete(target).map_err(|e| {
            let mut err = error("VAULT_ERROR", Some(api));
            err.message = format!("Could not move item to Trash: {e}");
            err
        })
    }

    /// Creates a temporary file next to the target, with the requested mode.
    ///
    /// Used by the portable (non-Linux) path; Linux operations stage temp files
    /// through `safeio::create_temp`, which is descriptor-relative.
    #[allow(dead_code)]
    pub(crate) fn build_temp(
        &self,
        parent: &Path,
        api: &str,
        mode: u32,
    ) -> Result<tempfile::NamedTempFile, VaultError> {
        let mut builder = tempfile::Builder::new();
        builder.prefix(".pumice-").suffix(".tmp");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(fs::Permissions::from_mode(mode));
        }
        #[cfg(not(unix))]
        let _ = mode;
        builder.tempfile_in(parent).map_err(|e| ioe(e, Some(api)))
    }

    /// Builds a [`crate::WriteResult`] from freshly written content.
    #[allow(dead_code)]
    pub(crate) fn write_result(
        &self,
        target: &Path,
        api: String,
        content: &[u8],
    ) -> Result<crate::WriteResult, VaultError> {
        let meta = fs::metadata(target).map_err(|e| ioe(e, Some(&api)))?;
        Ok(crate::WriteResult {
            relative_path: api,
            version: hash(content),
            size: content.len() as u64,
            mtime_ms: mtime(&meta),
        })
    }

    /// Lists Markdown notes under the vault root, sorted by path.
    ///
    /// Hidden entries (leading `.`) are skipped unless requested, symlinks and
    /// Windows reparse points are never followed, unreadable subdirectories are
    /// skipped with warnings (available via [`Vault::list_with_warnings`]), and
    /// non-UTF-8 hidden/non-Markdown files are skipped without blocking listing.
    /// A non-UTF-8 Markdown filename aborts the listing with `INVALID_PATH`
    /// rather than returning a lossy alias.
    pub fn list(&self, options: ListOptions) -> Result<Vec<ListEntry>, VaultError> {
        Ok(self.list_with_warnings(options)?.entries)
    }

    /// Like [`Vault::list`], also returning non-fatal warnings for skipped
    /// unreadable subtrees.
    pub fn list_with_warnings(&self, options: ListOptions) -> Result<ListResult, VaultError> {
        let mut entries = Vec::new();
        let mut warnings = Vec::new();
        self.walk(&self.root, "", &options, &mut entries, &mut warnings, true)?;
        entries.sort_by(|a, b| {
            a.relative_path
                .encode_utf16()
                .cmp(b.relative_path.encode_utf16())
        });
        Ok(ListResult { entries, warnings })
    }

    fn walk(
        &self,
        dir: &Path,
        base: &str,
        options: &ListOptions,
        out: &mut Vec<ListEntry>,
        warnings: &mut Vec<String>,
        root: bool,
    ) -> Result<(), VaultError> {
        let read = match fs::read_dir(dir) {
            Ok(v) => v,
            Err(e) => {
                if root {
                    return Err(ioe(e, None));
                }
                warnings.push(format!("Skipped unreadable folder '{base}': {e}"));
                return Ok(());
            }
        };
        for entry in read {
            let entry = match entry {
                Ok(v) => v,
                Err(e) => {
                    if root {
                        return Err(ioe(e, None));
                    }
                    warnings.push(format!("Skipped unreadable entry in '{base}': {e}"));
                    continue;
                }
            };
            let raw_name = entry.file_name();
            let name = match raw_name.into_string() {
                Ok(name) => name,
                Err(raw) => {
                    // Hidden entries and non-Markdown regular files should not
                    // block listing the rest of the vault.
                    let raw_lossy = raw.to_string_lossy();
                    if !options.include_hidden && raw_lossy.starts_with('.') {
                        continue;
                    }
                    let target = entry.path();
                    if let Ok(meta) = fs::symlink_metadata(&target) {
                        if is_symlink_or_reparse(&meta) {
                            continue;
                        }
                        if meta.is_file() && !self.is_markdown_extension(target.extension()) {
                            continue;
                        }
                    }
                    let mut e = error("INVALID_PATH", None);
                    e.message = "Vault contains a filename that cannot be represented as UTF-8; listing refused to prevent opening the wrong file".into();
                    return Err(e);
                }
            };
            if !options.include_hidden && name.starts_with('.') {
                continue;
            }
            let rel = if base.is_empty() {
                name.clone()
            } else {
                format!("{base}/{name}")
            };
            let target = entry.path();
            let meta = match fs::symlink_metadata(&target) {
                Ok(v) => v,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => {
                    if root {
                        return Err(ioe(e, Some(&rel)));
                    }
                    warnings.push(format!("Skipped unreadable entry '{rel}': {e}"));
                    continue;
                }
            };
            if is_symlink_or_reparse(&meta) {
                continue;
            }
            if meta.is_dir() {
                if options.recursive {
                    self.walk(&target, &rel, options, out, warnings, false)?;
                }
                continue;
            }
            if !meta.is_file() || !self.is_markdown_extension(target.extension()) {
                continue;
            }
            let utf8 = match self.existing(&target, &rel) {
                Ok((bytes, _)) => Some(std::str::from_utf8(&bytes).is_ok()),
                Err(e) if e.code == "SECURITY" || e.code == "ENOENT" => continue,
                Err(_) => None,
            };
            out.push(ListEntry {
                relative_path: rel,
                size: meta.len(),
                mtime_ms: mtime(&meta),
                utf8,
            });
        }
        Ok(())
    }
}

/// Default Markdown suffixes for a vault that was not given a custom list.
pub(crate) fn default_extensions() -> Vec<String> {
    vec![
        "md".into(),
        "markdown".into(),
        "mdown".into(),
        "mkd".into(),
    ]
}

/// Renders a relative path with `/` separators for the public API.
pub(crate) fn to_api_path(relative: &Path) -> String {
    relative
        .components()
        .map(|component| component.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/")
}

/// Rejects any `..` component outright.
///
/// Unlike `resolve`, destructive and creation APIs never normalize `..`: a
/// caller passing `sub/../note.md` gets `SECURITY` so the operation cannot
/// surprise the user by touching a different path than the one displayed.
pub(crate) fn reject_parent_components(path: &str) -> Result<(), VaultError> {
    if Path::new(path)
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(error("SECURITY", Some(path)));
    }
    Ok(())
}

/// Returns true for symbolic links on all platforms and NTFS reparse points
/// (including directory junctions) on Windows.
pub(crate) fn is_symlink_or_reparse(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}

/// Allocates a non-existing path inside `dir` by appending ` 1`, ` 2`, ...
/// before the file extension when `filename` already exists.
pub(crate) fn unique_sibling_path(dir: &Path, filename: &str) -> Result<PathBuf, VaultError> {
    let first = dir.join(filename);
    if fs::symlink_metadata(&first).is_err() {
        return Ok(first);
    }
    let (stem, ext) = match filename.rfind('.') {
        Some(idx) if idx > 0 => (&filename[..idx], &filename[idx..]),
        _ => (filename, ""),
    };
    for n in 1..=1000u32 {
        let candidate = dir.join(format!("{stem} {n}{ext}"));
        if fs::symlink_metadata(&candidate).is_err() {
            return Ok(candidate);
        }
    }
    Err(error("EEXIST", Some(filename)))
}

/// Classifies an occupied creation target for a precise error code.
///
/// Portable path only; Linux uses the `stat`-based classifier in `notes.rs`.
#[allow(dead_code)]
pub(crate) fn occupied_error(meta: &fs::Metadata, api: &str) -> VaultError {
    if is_symlink_or_reparse(meta) {
        error("SECURITY", Some(api))
    } else if meta.is_dir() {
        error("EISDIR", Some(api))
    } else if meta.is_file() {
        error("EEXIST", Some(api))
    } else {
        error("INVALID_TARGET", Some(api))
    }
}

/// Best-effort directory fsync after a rename/create/delete durability point.
pub(crate) fn fsync_dir(dir: &Path) {
    if let Ok(handle) = fs::File::open(dir) {
        let _ = handle.sync_all();
    }
}

/// Atomic no-clobber rename.
///
/// On Linux this is `renameat2(RENAME_NOREPLACE)`; on filesystems that do not
/// support the flag (ENOSYS/EINVAL) it falls back to the documented
/// check-then-rename race instead of failing outright.
#[cfg(target_os = "linux")]
pub(crate) fn rename_noreplace(from: &Path, to: &Path) -> std::io::Result<()> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let from_c = CString::new(from.as_os_str().as_bytes())
        .map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
    let to_c = CString::new(to.as_os_str().as_bytes())
        .map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
    let rc = unsafe {
        libc::renameat2(
            libc::AT_FDCWD,
            from_c.as_ptr(),
            libc::AT_FDCWD,
            to_c.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    };
    if rc == 0 {
        return Ok(());
    }
    let err = std::io::Error::last_os_error();
    if matches!(err.raw_os_error(), Some(libc::ENOSYS) | Some(libc::EINVAL)) {
        return check_then_rename(from, to);
    }
    Err(err)
}

#[cfg(not(target_os = "linux"))]
pub(crate) fn rename_noreplace(from: &Path, to: &Path) -> std::io::Result<()> {
    check_then_rename(from, to)
}

fn check_then_rename(from: &Path, to: &Path) -> std::io::Result<()> {
    if fs::symlink_metadata(to).is_ok() {
        return Err(std::io::Error::from(std::io::ErrorKind::AlreadyExists));
    }
    fs::rename(from, to)
}

/// Converts file metadata into milliseconds since the Unix epoch.
pub(crate) fn mtime(meta: &fs::Metadata) -> f64 {
    meta.modified()
        .ok()
        .and_then(|v| v.duration_since(UNIX_EPOCH).ok())
        .map(|v| v.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

/// Returns true when `path` begins with a Windows drive prefix like `C:` or `c:`.
pub(crate) fn has_windows_drive_prefix(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

/// Validates one `/`-separated path segment against NTFS filename restrictions.
///
/// Always compiled so tests verify the rules on every OS; enforced on Windows
/// create/rename paths.
pub(crate) fn check_windows_component(segment: &str) -> Result<(), &'static str> {
    if segment.is_empty() || segment == "." || segment == ".." {
        return Ok(());
    }
    for ch in segment.chars() {
        let code = ch as u32;
        if code <= 31 {
            return Err("Path contains a control character not allowed on Windows");
        }
        if matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
            return Err("Path contains a character not allowed on Windows (< > : \" / \\ | ? *)");
        }
    }
    if segment.ends_with(' ') || segment.ends_with('.') {
        return Err("Names cannot end with a space or dot on Windows");
    }
    let stem = segment
        .split('.')
        .next()
        .unwrap_or(segment)
        .trim_end_matches(' ');
    let upper = stem.to_ascii_uppercase();
    let is_reserved = matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || matches!(
            upper.as_bytes(),
            [b'C', b'O', b'M', b'1'..=b'9'] | [b'L', b'P', b'T', b'1'..=b'9']
        );
    if is_reserved {
        return Err("Name is reserved by Windows (CON, PRN, AUX, NUL, COM1-9, LPT1-9)");
    }
    Ok(())
}

/// Rejects NTFS-invalid characters, trailing spaces/dots, and reserved device
/// names across every `/`-separated segment of a vault-relative API path.
#[cfg(windows)]
pub(crate) fn reject_windows_invalid_path(path: &str) -> Result<(), VaultError> {
    if has_windows_drive_prefix(path) || path.starts_with('\\') {
        return Err(error("INVALID_PATH", Some(path)));
    }
    for segment in path.split('/') {
        if let Err(reason) = check_windows_component(segment) {
            let mut e = error("INVALID_PATH", Some(path));
            e.message = reason.into();
            return Err(e);
        }
    }
    Ok(())
}

/// On Windows NTFS, `foo.md` and `Foo.md` refer to the same directory entry, so
/// `fs::canonicalize` returns the same on-disk casing for both.
#[cfg(windows)]
pub(crate) fn is_same_entry_case_only(
    source: &Path,
    target: &Path,
    from_api: &str,
    to_api: &str,
) -> bool {
    if from_api == to_api || !from_api.eq_ignore_ascii_case(to_api) {
        return false;
    }
    match (fs::canonicalize(source), fs::canonicalize(target)) {
        (Ok(real_src), Ok(real_dst)) => real_src == real_dst,
        _ => false,
    }
}

/// Renames `source` to `target` when both refer to the same entry differing
/// only in case, by staging through a unique sibling temporary name.
#[cfg(windows)]
pub(crate) fn rename_case_only(source: &Path, target: &Path, parent: &Path) -> std::io::Result<()> {
    use std::time::{SystemTime, UNIX_EPOCH};
    let pid = std::process::id();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut temp_path = None;
    for attempt in 0..32u32 {
        let candidate = parent.join(format!(".pumice-case-{pid}-{nanos}-{attempt}.tmp"));
        if fs::symlink_metadata(&candidate).is_err() {
            temp_path = Some(candidate);
            break;
        }
    }
    let temp = temp_path.ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "could not allocate temporary name for case-only rename",
        )
    })?;
    fs::rename(source, &temp)?;
    if let Err(err) = fs::rename(&temp, target) {
        let _ = fs::rename(&temp, source);
        return Err(err);
    }
    Ok(())
}

/// Bounded retry wrapper for `NamedTempFile::persist` on Windows, where AV or
/// search-indexer scans can briefly hold handles and raise `ERROR_ACCESS_DENIED`.
#[cfg(not(target_os = "linux"))]
pub(crate) fn persist_with_retry(
    mut temp: tempfile::NamedTempFile,
    target: &Path,
) -> Result<fs::File, tempfile::PersistError> {
    #[cfg(windows)]
    {
        for delay_ms in [15u64, 30, 60] {
            match temp.persist(target) {
                Ok(file) => return Ok(file),
                Err(err) if err.error.kind() == std::io::ErrorKind::PermissionDenied => {
                    temp = err.file;
                    std::thread::sleep(std::time::Duration::from_millis(delay_ms));
                }
                Err(err) => return Err(err),
            }
        }
    }
    temp.persist(target)
}

/// Bounded retry wrapper for `NamedTempFile::persist_noclobber` on Windows.
#[cfg(not(target_os = "linux"))]
pub(crate) fn persist_noclobber_with_retry(
    mut temp: tempfile::NamedTempFile,
    target: &Path,
) -> Result<fs::File, tempfile::PersistError> {
    #[cfg(windows)]
    {
        for delay_ms in [15u64, 30, 60] {
            match temp.persist_noclobber(target) {
                Ok(file) => return Ok(file),
                Err(err) if err.error.kind() == std::io::ErrorKind::PermissionDenied => {
                    temp = err.file;
                    std::thread::sleep(std::time::Duration::from_millis(delay_ms));
                }
                Err(err) => return Err(err),
            }
        }
    }
    temp.persist_noclobber(target)
}

/// Hex SHA-256 of the raw bytes; the note version reported to the UI.
pub(crate) fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

#[cfg(test)]
mod windows_path_tests {
    use super::{check_windows_component, has_windows_drive_prefix};

    #[test]
    fn detects_drive_prefixes() {
        assert!(has_windows_drive_prefix("C:foo.md"));
        assert!(has_windows_drive_prefix("d:\\bar.md"));
        assert!(has_windows_drive_prefix("a:b.md"));
        assert!(!has_windows_drive_prefix("notes/a.md"));
        assert!(!has_windows_drive_prefix("1:b.md"));
        assert!(!has_windows_drive_prefix(":foo.md"));
    }

    #[test]
    fn rejects_ntfs_reserved_chars_trailing_space_dot_and_device_names() {
        for bad in [
            "a<b.md",
            "a>b.md",
            "a:b.md",
            "a\"b.md",
            "a/b.md",
            "a\\b.md",
            "a|b.md",
            "a?b.md",
            "a*b.md",
            "bad\u{0001}name.md",
            "bad\tname.md",
            "trailing ",
            "trailing.",
            "CON",
            "con.md",
            "CON .md",
            "con  .markdown",
            "PRN.txt",
            "prn .txt",
            "AUX",
            "nul.markdown",
            "COM1",
            "com9.md",
            "LPT1.md",
            "LPT1 .md",
            "lpt9",
        ] {
            assert!(check_windows_component(bad).is_err(), "{bad:?} should fail");
        }
        for good in ["note.md", "CON1.md", "COM0.md", "LPT10.md", "console.md", ".hidden", " two words.md", "a.b.md"] {
            assert!(check_windows_component(good).is_ok(), "{good:?} should pass");
        }
    }
}
