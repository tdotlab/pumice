//! Draft crash-recovery journal stored under `<vault>/.pumice/recovery/`.
//!
//! Each draft is stored as a JSON record keyed by the SHA-256 hex digest of
//! its normalized vault-relative path, preventing any path traversal or NTFS
//! reserved-character collisions in the recovery directory.

use crate::error::{error, ioe, VaultError};
use crate::vault::{hash, is_symlink_or_reparse, Vault};
use serde::{Deserialize, Serialize};
use std::fs;
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_DRAFT_BYTES: u64 = 16 * 1024 * 1024;

/// A persisted unsaved draft for crash recovery.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftRecord {
    pub path: String,
    pub content: String,
    pub base_version: Option<String>,
    pub saved_at_ms: f64,
}

fn recovery_filename(api_path: &str) -> String {
    format!("{}.json", hash(api_path.as_bytes()))
}

fn now_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

impl Vault {
    /// Saves an unsaved draft into `<vault>/.pumice/recovery/`.
    pub fn save_draft(
        &self,
        path: &str,
        content: &str,
        base_version: Option<&str>,
    ) -> Result<DraftRecord, VaultError> {
        let (_, api) = self.normalize_relative(path)?;
        let (dir, _) = self.ensure_dir_safe(".pumice/recovery")?;
        let fname = recovery_filename(&api);
        let rel_api = format!(".pumice/recovery/{fname}");
        let record = DraftRecord {
            path: api,
            content: content.to_string(),
            base_version: base_version.map(str::to_owned),
            saved_at_ms: now_ms(),
        };
        let bytes = serde_json::to_vec(&record).map_err(|err| {
            let mut e = error("VAULT_ERROR", Some(&rel_api));
            e.message = format!("Could not serialize draft: {err}");
            e
        })?;
        if bytes.len() as u64 > MAX_DRAFT_BYTES {
            return Err(error("TOO_LARGE", Some(&rel_api)));
        }
        self.write_atomic_bytes(&dir.join(&fname), &rel_api, &bytes)?;
        Ok(record)
    }

    /// Loads a saved recovery draft for `path`, or `Ok(None)` when none exists.
    pub fn load_draft(&self, path: &str) -> Result<Option<DraftRecord>, VaultError> {
        let (_, api) = self.normalize_relative(path)?;
        let fname = recovery_filename(&api);
        let rel_api = format!(".pumice/recovery/{fname}");
        let target = self.root.join(".pumice").join("recovery").join(&fname);
        let (bytes, _) = match self.existing_with_limit(&target, &rel_api, Some(MAX_DRAFT_BYTES)) {
            Ok(v) => v,
            Err(e) if e.code == "ENOENT" => return Ok(None),
            Err(e) => return Err(e),
        };
        let record: DraftRecord = serde_json::from_slice(&bytes).map_err(|err| {
            let mut e = error("INVALID_JSON", Some(&rel_api));
            e.message = format!("Could not parse recovery draft: {err}");
            e
        })?;
        Ok(Some(record))
    }

    /// Deletes the recovery draft for `path`. Returns `true` if one existed.
    pub fn clear_draft(&self, path: &str) -> Result<bool, VaultError> {
        let (_, api) = self.normalize_relative(path)?;
        let fname = recovery_filename(&api);
        let rel_api = format!(".pumice/recovery/{fname}");
        let target = self.root.join(".pumice").join("recovery").join(&fname);
        match fs::symlink_metadata(&target) {
            Ok(meta) => {
                if is_symlink_or_reparse(&meta) {
                    return Err(error("SECURITY", Some(&rel_api)));
                }
                fs::remove_file(&target).map_err(|e| ioe(e, Some(&rel_api)))?;
                Ok(true)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(ioe(e, Some(&rel_api))),
        }
    }

    /// Lists all recovery drafts in `.pumice/recovery/`, newest first.
    pub fn list_drafts(&self) -> Result<Vec<DraftRecord>, VaultError> {
        let dir = self.root.join(".pumice").join("recovery");
        let read = match fs::symlink_metadata(&dir) {
            Ok(meta) => {
                if is_symlink_or_reparse(&meta) {
                    return Err(error("SECURITY", Some(".pumice/recovery")));
                }
                if !meta.is_dir() {
                    return Err(error("ENOTDIR", Some(".pumice/recovery")));
                }
                fs::read_dir(&dir).map_err(|e| ioe(e, Some(".pumice/recovery")))?
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(ioe(e, Some(".pumice/recovery"))),
        };
        let mut drafts = Vec::new();
        for entry in read {
            let Ok(entry) = entry else { continue };
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let api = format!(
                ".pumice/recovery/{}",
                entry.file_name().to_string_lossy()
            );
            if let Ok((bytes, _)) = self.existing_with_limit(&path, &api, Some(MAX_DRAFT_BYTES)) {
                if let Ok(record) = serde_json::from_slice::<DraftRecord>(&bytes) {
                    drafts.push(record);
                }
            }
        }
        drafts.sort_by(|a, b| {
            b.saved_at_ms
                .partial_cmp(&a.saved_at_ms)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        Ok(drafts)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovery_journal_save_load_list_clear() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::open(dir.path()).unwrap();

        assert!(vault.list_drafts().unwrap().is_empty());
        assert_eq!(vault.load_draft("notes/a.md").unwrap(), None);

        let saved = vault
            .save_draft("notes/a.md", "unsaved edits", Some("abc123"))
            .unwrap();
        assert_eq!(saved.path, "notes/a.md");
        assert_eq!(saved.content, "unsaved edits");
        assert_eq!(saved.base_version.as_deref(), Some("abc123"));

        let loaded = vault.load_draft("notes/a.md").unwrap().unwrap();
        assert_eq!(loaded.content, "unsaved edits");

        let all = vault.list_drafts().unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].path, "notes/a.md");

        assert!(vault.clear_draft("notes/a.md").unwrap());
        assert!(!vault.clear_draft("notes/a.md").unwrap());
        assert!(vault.list_drafts().unwrap().is_empty());
    }
}
