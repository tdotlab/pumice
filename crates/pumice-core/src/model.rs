//! Plain data types crossing the core boundary (and serialized to the UI).

use serde::{Deserialize, Serialize};

/// A note read from the vault.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    pub relative_path: String,
    pub content: String,
    pub version: String,
    pub size: u64,
    pub mtime_ms: f64,
}

/// Optional optimistic-concurrency guards for [`crate::Vault::write`].
///
/// When `expected_version` is set it takes precedence over
/// `expected_mtime_ms`; a mismatch returns `CONFLICT`.
#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct WriteOptions {
    pub expected_version: Option<String>,
    pub expected_mtime_ms: Option<f64>,
}

/// Metadata returned after a successful write, create, rename, or move.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteResult {
    pub relative_path: String,
    pub version: String,
    pub size: u64,
    pub mtime_ms: f64,
}

/// Options for [`crate::Vault::list`].
#[derive(Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ListOptions {
    pub recursive: bool,
    pub include_hidden: bool,
}

impl Default for ListOptions {
    fn default() -> Self {
        Self {
            recursive: true,
            include_hidden: false,
        }
    }
}

/// A Markdown note discovered by [`crate::Vault::list`].
///
/// `utf8` is `None` when the file could not be opened or validated, `false`
/// when it is readable but not valid UTF-8, and `true` when its text is safe
/// to load into the editor.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListEntry {
    pub relative_path: String,
    pub size: u64,
    pub mtime_ms: f64,
    pub utf8: Option<bool>,
}

/// The normalized, vault-relative path of a directory that was created or
/// renamed. Always uses forward slashes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderEntry {
    pub relative_path: String,
}

/// Result of [`crate::Vault::list_with_warnings`].
///
/// `warnings` carries non-fatal problems encountered while walking
/// subdirectories (e.g., an unreadable nested folder) so the rest of the vault
/// remains browsable while surfacing the issue to the user.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListResult {
    pub entries: Vec<ListEntry>,
    pub warnings: Vec<String>,
}

/// Controls how [`crate::Vault::delete_note`] and [`crate::Vault::delete_folder`]
/// remove items.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum TrashMode {
    /// Move removed notes and folders to the OS Trash / Recycle Bin.
    #[default]
    System,
    /// Move removed notes and folders into `<vault>/.trash/`.
    VaultTrash,
    /// Permanently unlink/remove from disk (for explicit permanent delete or tests).
    Permanent,
}
