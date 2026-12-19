//! `.pumice/` JSON config storage and read-only `.obsidian/` interoperability hints.
//!
//! Pumice never mutates `.obsidian/`. Only a strict allowlist of JSON config
//! files can be read/written inside `<vault>/.pumice/`.

use crate::error::{error, ioe, VaultError};
use crate::vault::{is_symlink_or_reparse, Vault};
use serde::Serialize;
use serde_json::Value;
use std::fs;
use std::path::Path;

/// Strict allowlist of JSON config files stored in `<vault>/.pumice/`.
pub const ALLOWED_CONFIG_FILES: &[&str] = &[
    "settings.json",
    "bookmarks.json",
    "hotkeys.json",
    "workspace.json",
];

const MAX_CONFIG_BYTES: u64 = 2 * 1024 * 1024;
const MAX_HINT_BYTES: u64 = 256 * 1024;

/// Optional interoperable hints read strictly read-only from `.obsidian/*.json`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ObsidianHints {
    pub present: bool,
    pub attachment_folder_path: Option<String>,
    pub daily_notes_folder: Option<String>,
    pub daily_notes_format: Option<String>,
    pub templates_folder: Option<String>,
}

fn validate_config_name(name: &str) -> Result<&'static str, VaultError> {
    ALLOWED_CONFIG_FILES
        .iter()
        .copied()
        .find(|allowed| *allowed == name)
        .ok_or_else(|| {
            let mut e = error("INVALID_OPTIONS", Some(name));
            e.message = format!(
                "Unsupported config file '{name}'; allowed: {}",
                ALLOWED_CONFIG_FILES.join(", ")
            );
            e
        })
}

impl Vault {
    /// Reads `<vault>/.pumice/<name>` if it exists. Returns `Ok(None)` when missing.
    pub fn read_vault_config(&self, name: &str) -> Result<Option<Value>, VaultError> {
        let filename = validate_config_name(name)?;
        let api = format!(".pumice/{filename}");
        let dir = self.root.join(".pumice");
        let target = dir.join(filename);
        match fs::symlink_metadata(&dir) {
            Ok(meta) => {
                if is_symlink_or_reparse(&meta) {
                    return Err(error("SECURITY", Some(".pumice")));
                }
                if !meta.is_dir() {
                    return Err(error("ENOTDIR", Some(".pumice")));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(ioe(e, Some(".pumice"))),
        }
        let (bytes, _) = match self.existing_with_limit(&target, &api, Some(MAX_CONFIG_BYTES)) {
            Ok(v) => v,
            Err(e) if e.code == "ENOENT" => return Ok(None),
            Err(e) => return Err(e),
        };
        let value: Value = serde_json::from_slice(&bytes).map_err(|err| {
            let mut e = error("INVALID_JSON", Some(&api));
            e.message = format!("Could not parse {api}: {err}");
            e
        })?;
        Ok(Some(value))
    }

    /// Atomically writes JSON to `<vault>/.pumice/<name>`, creating `.pumice/`
    /// if needed. Never touches `.obsidian/`.
    pub fn write_vault_config(&self, name: &str, value: &Value) -> Result<(), VaultError> {
        let filename = validate_config_name(name)?;
        let api = format!(".pumice/{filename}");
        let (dir, _) = self.ensure_dir_safe(".pumice")?;
        let target = dir.join(filename);
        let bytes = serde_json::to_vec_pretty(value).map_err(|err| {
            let mut e = error("INVALID_OPTIONS", Some(&api));
            e.message = format!("Could not serialize {api}: {err}");
            e
        })?;
        if bytes.len() as u64 > MAX_CONFIG_BYTES {
            return Err(error("TOO_LARGE", Some(&api)));
        }
        self.write_atomic_bytes(&target, &api, &bytes)
    }

    /// Strictly read-only helper that inspects optional `.obsidian/*.json`
    /// settings for user convenience (e.g. `attachmentFolderPath`). Never
    /// fails and never mutates `.obsidian/`.
    pub fn read_obsidian_hints(&self) -> ObsidianHints {
        let obs_dir = self.root.join(".obsidian");
        let Ok(meta) = fs::symlink_metadata(&obs_dir) else {
            return ObsidianHints::default();
        };
        if is_symlink_or_reparse(&meta) || !meta.is_dir() {
            return ObsidianHints::default();
        }
        let mut hints = ObsidianHints {
            present: true,
            ..Default::default()
        };
        if let Some(app) = self.read_hint_json(&obs_dir.join("app.json"), ".obsidian/app.json") {
            hints.attachment_folder_path = app
                .get("attachmentFolderPath")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
        }
        if let Some(daily) =
            self.read_hint_json(&obs_dir.join("daily-notes.json"), ".obsidian/daily-notes.json")
        {
            hints.daily_notes_folder = daily
                .get("folder")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            hints.daily_notes_format = daily
                .get("format")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
        }
        if let Some(tmpl) =
            self.read_hint_json(&obs_dir.join("templates.json"), ".obsidian/templates.json")
        {
            hints.templates_folder = tmpl
                .get("folder")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
        }
        hints
    }

    fn read_hint_json(&self, target: &Path, api: &str) -> Option<Value> {
        let (bytes, _) = self
            .existing_with_limit(target, api, Some(MAX_HINT_BYTES))
            .ok()?;
        serde_json::from_slice(&bytes).ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn config_round_trip_and_allowlist() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::open(dir.path()).unwrap();

        assert_eq!(vault.read_vault_config("settings.json").unwrap(), None);
        vault
            .write_vault_config("settings.json", &json!({"theme": "dark"}))
            .unwrap();
        assert_eq!(
            vault.read_vault_config("settings.json").unwrap(),
            Some(json!({"theme": "dark"}))
        );
        assert_eq!(
            vault
                .read_vault_config("../escape.json")
                .unwrap_err()
                .code,
            "INVALID_OPTIONS"
        );
        assert_eq!(
            vault
                .write_vault_config("arbitrary.json", &json!({}))
                .unwrap_err()
                .code,
            "INVALID_OPTIONS"
        );
    }

    #[test]
    fn reads_obsidian_hints_without_mutating() {
        let dir = tempfile::tempdir().unwrap();
        let obs = dir.path().join(".obsidian");
        fs::create_dir(&obs).unwrap();
        let original = r#"{"attachmentFolderPath": "attachments", "other": 1}"#;
        fs::write(obs.join("app.json"), original).unwrap();
        let vault = Vault::open(dir.path()).unwrap();

        let hints = vault.read_obsidian_hints();
        assert!(hints.present);
        assert_eq!(hints.attachment_folder_path.as_deref(), Some("attachments"));
        assert_eq!(fs::read_to_string(obs.join("app.json")).unwrap(), original);
    }
}
