//! Live debounced filesystem watcher for the currently open vault.
//!
//! Ignores `.git`, `.pumice`, `.obsidian`, `.trash`, and temp/swap files, and
//! emits debounced Tauri events (`pumice://vault-changed`) containing sorted,
//! deduplicated vault-relative forward-slash paths. Dropping [`VaultWatcher`]
//! stops the watcher thread cleanly.

use notify_debouncer_mini::{
    new_debouncer,
    notify::{RecommendedWatcher, RecursiveMode},
    DebounceEventResult, DebouncedEventBatch, Debouncer,
};
use serde::Serialize;
use std::collections::BTreeSet;
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter};

/// Event name emitted to the webview when vault files change on disk.
pub const VAULT_CHANGED_EVENT: &str = "pumice://vault-changed";

const DEBOUNCE_WINDOW: Duration = Duration::from_millis(300);

/// Payload delivered with [`VAULT_CHANGED_EVENT`].
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultChangedPayload {
    pub paths: Vec<String>,
    pub rescan: bool,
}

/// Manages the active watcher instance inside Tauri managed state.
#[derive(Default)]
pub struct WatcherState(Mutex<Option<Debouncer<RecommendedWatcher>>>);

impl WatcherState {
    /// Replaces the current watcher with a new one watching `vault_root`.
    /// Any previously running watcher is dropped and shut down cleanly.
    pub fn watch(&self, app: AppHandle, vault_root: &Path) -> Result<(), String> {
        let root_norm = strip_windows_verbatim(&vault_root.to_string_lossy()).to_string();
        let mut debouncer = new_debouncer(DEBOUNCE_WINDOW, move |res: DebounceEventResult| {
            match res {
                Ok(DebouncedEventBatch::Events(events)) => {
                    let mut paths = BTreeSet::new();
                    for ev in events {
                        if let Some(rel) = normalize_event_path(&root_norm, &ev.path) {
                            if !should_ignore_event_path(&rel) {
                                paths.insert(rel);
                            }
                        }
                    }
                    if !paths.is_empty() {
                        let _ = app.emit(
                            VAULT_CHANGED_EVENT,
                            VaultChangedPayload {
                                paths: paths.into_iter().collect(),
                                rescan: false,
                            },
                        );
                    }
                }
                Ok(DebouncedEventBatch::Rescan) => {
                    let _ = app.emit(
                        VAULT_CHANGED_EVENT,
                        VaultChangedPayload {
                            paths: Vec::new(),
                            rescan: true,
                        },
                    );
                }
                Ok(_) | Err(_) => {}
            }
        })
        .map_err(|e| format!("Could not start vault watcher: {e}"))?;

        debouncer
            .watcher()
            .watch(vault_root, RecursiveMode::Recursive)
            .map_err(|e| format!("Could not watch vault directory: {e}"))?;

        if let Ok(mut guard) = self.0.lock() {
            *guard = Some(debouncer);
        }
        Ok(())
    }

    /// Stops watching the current vault cleanly.
    pub fn stop(&self) {
        if let Ok(mut guard) = self.0.lock() {
            *guard = None;
        }
    }
}

/// Strips Windows extended-length verbatim path prefixes (`\\?\` or `\\?\UNC\`)
/// so `canonicalize()` roots match `notify` event paths reliably.
pub(crate) fn strip_windows_verbatim(path: &str) -> String {
    if let Some(rest) = path.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = path.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        path.to_string()
    }
}

/// Converts an absolute watcher event path into a normalized forward-slash
/// vault-relative path, or `None` when outside `root_norm`.
pub(crate) fn normalize_event_path(root_norm: &str, event_path: &Path) -> Option<String> {
    let root_clean = root_norm
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_string();
    let event_str = strip_windows_verbatim(&event_path.to_string_lossy()).replace('\\', "/");

    #[cfg(windows)]
    let rel = {
        let lower_root = root_clean.to_lowercase();
        let lower_event = event_str.to_lowercase();
        if lower_event == lower_root {
            ""
        } else if lower_event.starts_with(&lower_root)
            && event_str.as_bytes().get(root_clean.len()) == Some(&b'/')
        {
            &event_str[root_clean.len() + 1..]
        } else {
            return None;
        }
    };
    #[cfg(not(windows))]
    let rel = if event_str == root_clean {
        ""
    } else if let Some(rest) = event_str
        .strip_prefix(&root_clean)
        .and_then(|r| r.strip_prefix('/'))
    {
        rest
    } else {
        return None;
    };

    if rel.is_empty() {
        return None;
    }
    Some(rel.to_string())
}

/// Returns true for internal metadata folders and temporary/swap files that
/// should never trigger UI refreshes.
pub(crate) fn should_ignore_event_path(rel_path: &str) -> bool {
    if rel_path.is_empty() {
        return true;
    }
    let components: Vec<&str> = rel_path.split('/').collect();
    for part in &components {
        if matches!(*part, ".git" | ".pumice" | ".obsidian" | ".trash") {
            return true;
        }
    }
    let name = components.last().copied().unwrap_or(rel_path);
    let lower = name.to_ascii_lowercase();
    if (lower.starts_with(".pumice-") && lower.ends_with(".tmp"))
        || lower.ends_with(".tmp")
        || lower.ends_with(".swp")
        || lower.ends_with(".swo")
        || lower.ends_with(".swx")
        || lower.ends_with(".crdownload")
        || lower.ends_with(".part")
        || name.ends_with('~')
        || name.starts_with(".#")
        || name.starts_with("~$")
    {
        return true;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn ignores_metadata_dirs_and_swap_files() {
        for ignored in [
            ".git/HEAD",
            ".git/objects/ab/cd",
            ".pumice/settings.json",
            ".pumice/recovery/abc.json",
            ".obsidian/workspace.json",
            ".trash/old.md",
            "notes/.pumice-123.tmp",
            "notes/draft.md.swp",
            "notes/draft.md~",
            "notes/.#draft.md",
            "notes/~$doc.docx",
            "notes/download.part",
        ] {
            assert!(
                should_ignore_event_path(ignored),
                "{ignored} should be ignored"
            );
        }
        for kept in [
            "Home.md",
            "notes/daily/2026-12-19.md",
            "attachments/diagram.png",
            "notes/my-notes.md",
        ] {
            assert!(
                !should_ignore_event_path(kept),
                "{kept} should NOT be ignored"
            );
        }
    }

    #[test]
    fn normalizes_paths_and_strips_windows_verbatim_prefix() {
        assert_eq!(strip_windows_verbatim(r"\\?\C:\vault"), r"C:\vault");
        assert_eq!(
            strip_windows_verbatim(r"\\?\UNC\server\share\vault"),
            r"\\server\share\vault"
        );
        let rel = normalize_event_path(
            r"C:\Users\me\vault",
            &PathBuf::from(r"\\?\C:\Users\me\vault\notes\a.md"),
        );
        assert_eq!(rel.as_deref(), Some("notes/a.md"));
        assert_eq!(
            normalize_event_path(
                "/tmp/vault",
                &PathBuf::from("/tmp/other/a.md"),
            ),
            None
        );
    }
}
