use pumice_core::{SearchQuery, TrashMode, Vault, VaultError, WriteOptions};
use serde::Serialize;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Mutex;

pub struct Session {
    vault: Mutex<Option<Vault>>,
    trash_mode: TrashMode,
}

impl Default for Session {
    fn default() -> Self {
        Self {
            vault: Mutex::new(None),
            trash_mode: TrashMode::System,
        }
    }
}

impl Session {
    #[cfg(test)]
    pub fn with_trash_mode(trash_mode: TrashMode) -> Self {
        Self {
            vault: Mutex::new(None),
            trash_mode,
        }
    }
}

fn fail(error: VaultError) -> Value {
    json!({"ok": false, "error": error})
}
fn error(code: &str, message: &str, path: Option<&str>) -> Value {
    json!({"ok": false, "error": {"code": code, "message": message, "path": path, "reason": null}})
}
/// A `VaultError` for the binary-response image route, which bypasses the
/// JSON envelope helpers above.
fn vault_error(code: &str, path: Option<&str>) -> VaultError {
    VaultError {
        code: code.into(),
        message: code.into(),
        path: path.map(str::to_owned),
        reason: None,
        expected_version: None,
        actual_version: None,
        expected_mtime_ms: None,
        actual_mtime_ms: None,
    }
}
fn object<T: Serialize>(item: T) -> Value {
    let mut value = serde_json::to_value(item).expect("core note is serializable");
    if let Some(map) = value.as_object_mut() {
        if let Some(path) = map.remove("relativePath") {
            let name = path
                .as_str()
                .unwrap_or("")
                .rsplit('/')
                .next()
                .unwrap_or("")
                .to_owned();
            map.insert("name".into(), Value::String(name));
            map.insert("path".into(), path);
        }
    }
    value
}
/// Folder envelopes carry the normalized vault-relative path and its last
/// component, so the UI never has to re-derive either from user input.
fn folder(entry: pumice_core::FolderEntry) -> Value {
    let name = entry
        .relative_path
        .rsplit('/')
        .next()
        .unwrap_or("")
        .to_owned();
    json!({"path": entry.relative_path, "name": name})
}
/// Reject paths the core cannot represent before touching the filesystem, so
/// every lifecycle command returns the same structured envelope for them.
fn path_rejection(path: &str) -> Option<Value> {
    if path.is_empty() || path.contains('\0') {
        return Some(error(
            "INVALID_PATH",
            "Path must be a non-empty vault-relative path",
            Some(path),
        ));
    }
    None
}
impl Session {
    fn with_vault<F: FnOnce(&Vault) -> Value>(&self, f: F) -> Value {
        match self.vault.lock() {
            Ok(lock) => match lock.as_ref() {
                Some(vault) => f(vault),
                None => error("NO_VAULT", "No vault is open", None),
            },
            Err(_) => error("VAULT_ERROR", "Vault session is unavailable", None),
        }
    }
    /// Returns the canonical root path of the currently opened vault, if any.
    pub fn root_path(&self) -> Option<PathBuf> {
        self.vault.lock().ok()?.as_ref().map(|v| v.root.clone())
    }
    pub fn close(&self) -> Value {
        match self.vault.lock() {
            Ok(mut lock) => {
                *lock = None;
                json!({"ok": true, "closed": true})
            }
            Err(_) => error("VAULT_ERROR", "Vault session is unavailable", None),
        }
    }
    pub fn open(&self, root: impl AsRef<std::path::Path>) -> Value {
        let vault = match Vault::open(root) {
            Ok(v) => v.with_trash_mode(self.trash_mode),
            Err(e) => return fail(e),
        };
        let listed = match vault.list_with_warnings(Default::default()) {
            Ok(v) => v,
            Err(e) => return fail(e),
        };
        let files = listed.entries.into_iter().map(object).collect::<Vec<_>>();
        let warnings = listed.warnings;
        let root = vault.root.to_string_lossy().into_owned();
        let name = vault
            .root
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| root.clone());
        match self.vault.lock() {
            Ok(mut lock) => {
                *lock = Some(vault);
                json!({"ok":true,"vault":{"root":root,"name":name,"files":files,"warnings":warnings}})
            }
            Err(_) => error("VAULT_ERROR", "Vault session is unavailable", None),
        }
    }
    pub fn list(&self) -> Value {
        self.with_vault(|v| match v.list_with_warnings(Default::default()) {
            Ok(listed) => {
                json!({
                    "ok": true,
                    "files": listed.entries.into_iter().map(object).collect::<Vec<_>>(),
                    "warnings": listed.warnings,
                })
            }
            Err(e) => fail(e),
        })
    }
    pub fn read(&self, path: &str) -> Value {
        self.with_vault(|v| match v.read(path) {
            Ok(note) => json!({"ok":true,"note":object(note)}),
            Err(e) => fail(e),
        })
    }
    /// Used by the image protocol, which returns bytes rather than JSON. The
    /// vault stays behind the same lock as note reads; a missing vault is a
    /// plain error so the protocol can answer 404.
    pub fn image(&self, path: &str) -> Result<pumice_core::ImageAsset, VaultError> {
        match self.vault.lock() {
            Ok(lock) => match lock.as_ref() {
                Some(vault) => vault.read_image(path),
                None => Err(vault_error("NO_VAULT", Some(path))),
            },
            Err(_) => Err(vault_error("VAULT_ERROR", None)),
        }
    }
    pub fn stat(&self, path: &str) -> Value {
        self.with_vault(|v| match v.read(path) {
            Ok(note) => {
                let mut note = object(note);
                if let Some(m) = note.as_object_mut() {
                    m.remove("content");
                }
                json!({"ok":true,"note":note})
            }
            Err(e) if e.code == "ENOENT" => json!({"ok":true,"note":null}),
            Err(e) => fail(e),
        })
    }
    pub fn write(&self, path: &str, content: &str, expected_version: Value) -> Value {
        let expected_version = match expected_version {
            Value::String(s) => Some(s),
            Value::Null => None,
            _ => {
                return error(
                    "INVALID_OPTIONS",
                    "expectedVersion must be a version string or explicit null",
                    Some(path),
                )
            }
        };
        self.with_vault(|v| {
            match v.write(
                path,
                content,
                WriteOptions {
                    expected_version,
                    ..Default::default()
                },
            ) {
                Ok(note) => json!({"ok":true,"note":object(note)}),
                Err(e) => fail(e),
            }
        })
    }
    pub fn create(&self, path: &str, content: &str) -> Value {
        self.with_vault(|v| match v.create_note(path, content) {
            Ok(note) => json!({"ok":true,"note":object(note)}),
            Err(e) => fail(e),
        })
    }
    pub fn rename(&self, from: &str, to: &str) -> Value {
        self.rename_with_links(from, to, false)
    }
    pub fn rename_with_links(&self, from: &str, to: &str, update_links: bool) -> Value {
        self.with_vault(|v| match v.rename_note_with_links(from, to, update_links) {
            Ok(res) => {
                let mut out = json!({"ok":true,"note":object(res.note)});
                if update_links {
                    out["updatedNotes"] = json!(res.updated_notes);
                    out["updatedLinks"] = json!(res.updated_links);
                    out["failedNotes"] = json!(res.failed_notes);
                }
                out
            }
            Err(e) => fail(e),
        })
    }
    pub fn move_note(&self, from: &str, to: &str) -> Value {
        self.move_note_with_links(from, to, false)
    }
    pub fn move_note_with_links(&self, from: &str, to: &str, update_links: bool) -> Value {
        if let Some(rejection) = path_rejection(from) {
            return rejection;
        }
        if let Some(rejection) = path_rejection(to) {
            return rejection;
        }
        self.with_vault(|v| match v.rename_note_with_links(from, to, update_links) {
            Ok(res) => {
                let mut out = json!({"ok":true,"note":object(res.note)});
                if update_links {
                    out["updatedNotes"] = json!(res.updated_notes);
                    out["updatedLinks"] = json!(res.updated_links);
                    out["failedNotes"] = json!(res.failed_notes);
                }
                out
            }
            Err(e) => fail(e),
        })
    }
    pub fn delete_note(&self, path: &str) -> Value {
        if let Some(rejection) = path_rejection(path) {
            return rejection;
        }
        self.with_vault(|v| match v.delete_note(path) {
            Ok(()) => json!({"ok":true,"deleted":true,"trashed":v.trash_mode() != TrashMode::Permanent}),
            Err(e) => fail(e),
        })
    }
    pub fn create_folder(&self, path: &str) -> Value {
        if let Some(rejection) = path_rejection(path) {
            return rejection;
        }
        self.with_vault(|v| match v.create_folder(path) {
            Ok(entry) => json!({"ok":true,"folder":folder(entry)}),
            Err(e) => fail(e),
        })
    }
    pub fn rename_folder(&self, from: &str, to: &str) -> Value {
        self.rename_folder_with_links(from, to, false)
    }
    pub fn rename_folder_with_links(&self, from: &str, to: &str, update_links: bool) -> Value {
        if let Some(rejection) = path_rejection(from) {
            return rejection;
        }
        if let Some(rejection) = path_rejection(to) {
            return rejection;
        }
        self.with_vault(|v| match v.rename_folder_with_links(from, to, update_links) {
            Ok(res) => {
                let mut out = json!({"ok":true,"folder":folder(res.folder)});
                if update_links {
                    out["updatedNotes"] = json!(res.updated_notes);
                    out["updatedLinks"] = json!(res.updated_links);
                    out["failedNotes"] = json!(res.failed_notes);
                }
                out
            }
            Err(e) => fail(e),
        })
    }
    pub fn delete_folder(&self, path: &str, recursive: bool) -> Value {
        if let Some(rejection) = path_rejection(path) {
            return rejection;
        }
        self.with_vault(|v| match v.delete_folder(path, recursive) {
            Ok(()) => json!({
                "ok": true,
                "deleted": true,
                "trashed": v.trash_mode() != TrashMode::Permanent,
                "recursive": recursive
            }),
            Err(e) => fail(e),
        })
    }

    /// Literal search across the vault.
    ///
    /// The query is the core `SearchQuery` shape (camelCase on the wire), so
    /// the UI sends `{ text, caseSensitive, maxResults }`. A non-object or
    /// wrongly typed query is `INVALID_OPTIONS`; an empty/whitespace `text` is
    /// rejected by the core with the same code.
    pub fn search(&self, query: Value) -> Value {
        let query: SearchQuery = match serde_json::from_value(query) {
            Ok(query) => query,
            Err(_) => {
                return error(
                    "INVALID_OPTIONS",
                    "search query must be an object with a text field",
                    None,
                )
            }
        };
        self.with_vault(|v| match v.search(&query) {
            Ok(matches) => json!({"ok":true,"matches":matches}),
            Err(e) => fail(e),
        })
    }

    /// Links written in `path`, in document order.
    pub fn links(&self, path: &str) -> Value {
        self.with_vault(|v| match v.outgoing_links(path) {
            Ok(links) => json!({"ok":true,"links":links}),
            Err(e) => fail(e),
        })
    }

    /// Notes that link to `path` (exact normalized targets only).
    pub fn backlinks(&self, path: &str) -> Value {
        self.with_vault(|v| match v.backlinks(path) {
            Ok(backlinks) => json!({"ok":true,"backlinks":backlinks}),
            Err(e) => fail(e),
        })
    }

    /// Parsed frontmatter of `path`; tags, aliases, raw YAML, and structured
    /// JSON representation are included in the payload.
    pub fn frontmatter(&self, path: &str) -> Value {
        self.with_vault(|v| match v.frontmatter(path) {
            Ok(frontmatter) => json!({"ok":true,"frontmatter":frontmatter}),
            Err(e) => fail(e),
        })
    }

    pub fn list_tags(&self) -> Value {
        self.with_vault(|v| match v.list_tags() {
            Ok(tags) => json!({"ok": true, "tags": tags}),
            Err(e) => fail(e),
        })
    }

    pub fn note_outline(&self, path: &str) -> Value {
        self.with_vault(|v| match v.note_outline(path) {
            Ok(headings) => json!({"ok": true, "headings": headings}),
            Err(e) => fail(e),
        })
    }

    pub fn quick_search(&self, query: &str, max_results: Option<usize>) -> Value {
        self.with_vault(|v| match v.quick_search(query, max_results) {
            Ok(hits) => json!({"ok": true, "hits": hits}),
            Err(e) => fail(e),
        })
    }

    pub fn vault_graph(
        &self,
        center: Option<&str>,
        depth: Option<usize>,
        include_unresolved: bool,
    ) -> Value {
        self.with_vault(|v| match v.vault_graph(center, depth, include_unresolved) {
            Ok(graph) => json!({"ok": true, "graph": graph}),
            Err(e) => fail(e),
        })
    }

    pub fn read_config(&self, name: &str) -> Value {
        self.with_vault(|v| match v.read_vault_config(name) {
            Ok(data) => json!({"ok": true, "name": name, "data": data}),
            Err(e) => fail(e),
        })
    }

    pub fn write_config(&self, name: &str, data: &Value) -> Value {
        self.with_vault(|v| match v.write_vault_config(name, data) {
            Ok(()) => json!({"ok": true, "name": name}),
            Err(e) => fail(e),
        })
    }

    pub fn read_obsidian_hints(&self) -> Value {
        self.with_vault(|v| json!({"ok": true, "hints": v.read_obsidian_hints()}))
    }

    pub fn save_draft(&self, path: &str, content: &str, base_version: Option<&str>) -> Value {
        self.with_vault(|v| match v.save_draft(path, content, base_version) {
            Ok(draft) => json!({"ok": true, "draft": draft}),
            Err(e) => fail(e),
        })
    }

    pub fn load_draft(&self, path: &str) -> Value {
        self.with_vault(|v| match v.load_draft(path) {
            Ok(draft) => json!({"ok": true, "draft": draft}),
            Err(e) => fail(e),
        })
    }

    pub fn clear_draft(&self, path: &str) -> Value {
        self.with_vault(|v| match v.clear_draft(path) {
            Ok(cleared) => json!({"ok": true, "cleared": cleared}),
            Err(e) => fail(e),
        })
    }

    pub fn list_drafts(&self) -> Value {
        self.with_vault(|v| match v.list_drafts() {
            Ok(drafts) => json!({"ok": true, "drafts": drafts}),
            Err(e) => fail(e),
        })
    }

    pub fn save_attachment(&self, folder: &str, filename: &str, bytes: &[u8]) -> Value {
        self.with_vault(|v| match v.save_attachment(folder, filename, bytes) {
            Ok(path) => json!({"ok": true, "path": path}),
            Err(e) => fail(e),
        })
    }

    pub fn ensure_daily_note(
        &self,
        folder: &str,
        date_format: Option<&str>,
        date_override: Option<&str>,
        template_path: Option<&str>,
    ) -> Value {
        self.with_vault(|v| {
            match v.ensure_daily_note(folder, date_format, date_override, template_path) {
                Ok(res) => json!({
                    "ok": true,
                    "daily": {
                        "path": res.path,
                        "created": res.created,
                        "note": object(res.note),
                    }
                }),
                Err(e) => fail(e),
            }
        })
    }

    pub fn list_templates(&self, folder: &str) -> Value {
        self.with_vault(|v| match v.list_templates(folder) {
            Ok(entries) => json!({
                "ok": true,
                "templates": entries.into_iter().map(object).collect::<Vec<_>>(),
            }),
            Err(e) => fail(e),
        })
    }

    pub fn read_template(
        &self,
        path: &str,
        title: Option<&str>,
        date_format: Option<&str>,
        time_format: Option<&str>,
    ) -> Value {
        self.with_vault(|v| match v.read_template(path, title, date_format, time_format) {
            Ok(content) => json!({"ok": true, "content": content}),
            Err(e) => fail(e),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn session_contract_preserves_external_changes() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("notes")).unwrap();
        std::fs::write(dir.path().join("notes/a.md"), "original").unwrap();
        let session = Session::default();
        assert_eq!(session.list()["error"]["code"], "NO_VAULT");
        let opened = session.open(dir.path());
        assert_eq!(opened["ok"], true);
        assert_eq!(opened["vault"]["files"][0]["path"], "notes/a.md");
        assert_eq!(opened["vault"]["files"][0]["name"], "a.md");
        let note = session.read("notes/a.md");
        assert_eq!(note["note"]["content"], "original");
        assert!(note["note"].get("relativePath").is_none());
        assert!(session.stat("notes/a.md")["note"].get("content").is_none());
        assert_eq!(session.stat("missing.md")["note"], Value::Null);
        assert_eq!(session.open(dir.path().join("absent"))["ok"], false);
        assert_eq!(session.read("notes/a.md")["ok"], true); // failed open preserves session
        std::fs::write(dir.path().join("notes/a.md"), "external").unwrap();
        assert_eq!(
            session.write("notes/a.md", "draft", json!(true))["error"]["code"],
            "INVALID_OPTIONS"
        );
        let conflict = session.write("notes/a.md", "draft", note["note"]["version"].clone());
        assert_eq!(conflict["error"]["code"], "CONFLICT");
        assert_eq!(
            std::fs::read_to_string(dir.path().join("notes/a.md")).unwrap(),
            "external"
        );
        assert_eq!(
            session.write("notes/a.md", "draft", Value::Null)["ok"],
            true
        );
        assert_eq!(
            std::fs::read_to_string(dir.path().join("notes/a.md")).unwrap(),
            "draft"
        );
    }

    #[test]
    fn session_contract_creates_and_renames_notes() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("notes")).unwrap();
        std::fs::create_dir(dir.path().join("moved")).unwrap();
        std::fs::write(dir.path().join("notes/a.md"), "original").unwrap();
        let session = Session::default();
        assert_eq!(session.create("new.md", "")["error"]["code"], "NO_VAULT");
        assert_eq!(session.open(dir.path())["ok"], true);

        let created = session.create("notes/new.md", "# New\n");
        assert_eq!(created["ok"], true);
        assert_eq!(created["note"]["path"], "notes/new.md");
        assert_eq!(created["note"]["name"], "new.md");
        assert!(created["note"].get("relativePath").is_none());
        assert!(created["note"]["version"].is_string());
        assert_eq!(created["note"]["size"], 6);
        assert_eq!(
            std::fs::read_to_string(dir.path().join("notes/new.md")).unwrap(),
            "# New\n"
        );

        // An existing target is never overwritten, even by a create.
        let clash = session.create("notes/a.md", "overwrite");
        assert_eq!(clash["error"]["code"], "EEXIST");
        assert_eq!(clash["error"]["path"], "notes/a.md");
        assert_eq!(
            std::fs::read_to_string(dir.path().join("notes/a.md")).unwrap(),
            "original"
        );
        assert_eq!(
            session.create("notes/readme.txt", "x")["error"]["code"],
            "NOT_MARKDOWN"
        );
        assert_eq!(
            session.create("missing/new.md", "x")["error"]["code"],
            "ENOENT"
        );
        assert_eq!(session.create("../escape.md", "x")["error"]["code"], "SECURITY");

        let renamed = session.rename("notes/new.md", "moved/renamed.md");
        assert_eq!(renamed["ok"], true);
        assert_eq!(renamed["note"]["path"], "moved/renamed.md");
        assert_eq!(renamed["note"]["name"], "renamed.md");
        assert_eq!(renamed["note"]["size"], 6);
        assert!(!dir.path().join("notes/new.md").exists());
        assert_eq!(
            std::fs::read_to_string(dir.path().join("moved/renamed.md")).unwrap(),
            "# New\n"
        );

        let files = session.list();
        let paths: Vec<&str> = files["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|file| file["path"].as_str().unwrap())
            .collect();
        assert!(paths.contains(&"moved/renamed.md"));
        assert!(!paths.contains(&"notes/new.md"));

        // Rename never clobbers the destination and leaves the source in place.
        let clash = session.rename("moved/renamed.md", "notes/a.md");
        assert_eq!(clash["error"]["code"], "EEXIST");
        assert_eq!(
            std::fs::read_to_string(dir.path().join("notes/a.md")).unwrap(),
            "original"
        );
        assert_eq!(
            std::fs::read_to_string(dir.path().join("moved/renamed.md")).unwrap(),
            "# New\n"
        );
        assert_eq!(
            session.rename("moved/gone.md", "moved/other.md")["error"]["code"],
            "ENOENT"
        );
        assert_eq!(
            session.rename("moved/renamed.md", "moved/other.txt")["error"]["code"],
            "NOT_MARKDOWN"
        );
        assert_eq!(
            session.rename("../escape.md", "moved/x.md")["error"]["code"],
            "SECURITY"
        );
    }

    #[test]
    fn session_contract_creates_renames_and_deletes_folders() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("notes")).unwrap();
        std::fs::write(dir.path().join("notes/a.md"), "a").unwrap();
        let session = Session::with_trash_mode(TrashMode::VaultTrash);
        assert_eq!(session.create_folder("x")["error"]["code"], "NO_VAULT");
        assert_eq!(session.open(dir.path())["ok"], true);

        let created = session.create_folder("notes/archive");
        assert_eq!(created["ok"], true);
        assert_eq!(created["folder"]["path"], "notes/archive");
        assert_eq!(created["folder"]["name"], "archive");
        assert!(dir.path().join("notes/archive").is_dir());

        assert_eq!(
            session.create_folder("notes/archive")["error"]["code"],
            "EEXIST"
        );
        assert_eq!(
            session.create_folder("notes/archive")["error"]["path"],
            "notes/archive"
        );
        // A missing parent is reported honestly; folders are never invented.
        assert_eq!(
            session.create_folder("missing/child")["error"]["code"],
            "ENOENT"
        );
        assert!(!dir.path().join("missing").exists());
        assert_eq!(
            session.create_folder("../outside")["error"]["code"],
            "SECURITY"
        );
        assert_eq!(session.create_folder(".")["error"]["code"], "SECURITY");
        assert_eq!(session.create_folder("")["error"]["code"], "INVALID_PATH");

        let renamed = session.rename_folder("notes/archive", "notes/kept");
        assert_eq!(renamed["ok"], true);
        assert_eq!(renamed["folder"]["path"], "notes/kept");
        assert!(!dir.path().join("notes/archive").exists());
        assert!(dir.path().join("notes/kept").is_dir());
        // No-clobber: a failed rename leaves both folders as they were.
        assert_eq!(
            session.rename_folder("notes/kept", "notes")["error"]["code"],
            "EEXIST"
        );
        assert!(dir.path().join("notes/kept").is_dir());
        assert!(dir.path().join("notes/a.md").exists());

        std::fs::write(dir.path().join("notes/kept/b.md"), "b").unwrap();
        std::fs::create_dir(dir.path().join("notes/kept/deep")).unwrap();
        std::fs::write(dir.path().join("notes/kept/deep/c.md"), "c").unwrap();
        let refused = session.delete_folder("notes/kept", false);
        assert_eq!(refused["error"]["code"], "ENOTEMPTY");
        assert_eq!(refused["error"]["path"], "notes/kept");
        assert!(dir.path().join("notes/kept/deep/c.md").exists());

        std::fs::create_dir(dir.path().join("notes/empty")).unwrap();
        assert_eq!(session.delete_folder("notes/empty", false)["ok"], true);
        assert!(!dir.path().join("notes/empty").exists());

        let removed = session.delete_folder("notes/kept", true);
        assert_eq!(removed["ok"], true);
        assert_eq!(removed["recursive"], true);
        assert!(!dir.path().join("notes/kept").exists());
        assert!(dir.path().join("notes/a.md").exists());

        assert_eq!(session.delete_folder(".", true)["error"]["code"], "SECURITY");
        assert_eq!(session.delete_folder("", true)["error"]["code"], "INVALID_PATH");
        assert_eq!(
            session.delete_folder("missing", true)["error"]["code"],
            "ENOENT"
        );

        #[cfg(unix)]
        {
            let outside = tempfile::tempdir().unwrap();
            std::fs::create_dir(outside.path().join("secret")).unwrap();
            std::os::unix::fs::symlink(outside.path().join("secret"), dir.path().join("link"))
                .unwrap();
            // A symlinked directory is refused instead of being followed.
            assert_eq!(
                session.delete_folder("link", true)["error"]["code"],
                "SECURITY"
            );
            assert!(outside.path().join("secret").is_dir());
            std::os::unix::fs::symlink(outside.path(), dir.path().join("escape")).unwrap();
            assert_eq!(session.create_folder("escape/new")["error"]["code"], "SECURITY");
        }
    }

    #[test]
    fn session_contract_deletes_and_moves_notes() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("a")).unwrap();
        std::fs::create_dir_all(dir.path().join("b")).unwrap();
        std::fs::write(dir.path().join("a/one.md"), "one").unwrap();
        std::fs::write(dir.path().join("a/two.md"), "two").unwrap();
        let session = Session::with_trash_mode(TrashMode::VaultTrash);
        assert_eq!(session.delete_note("a/one.md")["error"]["code"], "NO_VAULT");
        assert_eq!(session.move_note("a/one.md", "b/x.md")["error"]["code"], "NO_VAULT");
        assert_eq!(session.open(dir.path())["ok"], true);

        let moved = session.move_note("a/one.md", "b/moved.md");
        assert_eq!(moved["ok"], true);
        assert_eq!(moved["note"]["path"], "b/moved.md");
        assert_eq!(moved["note"]["name"], "moved.md");
        assert_eq!(moved["note"]["size"], 3);
        assert!(!dir.path().join("a/one.md").exists());
        assert_eq!(
            std::fs::read_to_string(dir.path().join("b/moved.md")).unwrap(),
            "one"
        );
        // Moving never clobbers an existing note and never creates folders.
        assert_eq!(
            session.move_note("b/moved.md", "a/two.md")["error"]["code"],
            "EEXIST"
        );
        assert_eq!(
            std::fs::read_to_string(dir.path().join("a/two.md")).unwrap(),
            "two"
        );
        assert_eq!(
            session.move_note("b/moved.md", "missing/moved.md")["error"]["code"],
            "ENOENT"
        );
        assert!(!dir.path().join("missing").exists());
        assert_eq!(
            session.move_note("b/moved.md", "../escape.md")["error"]["code"],
            "SECURITY"
        );
        assert_eq!(
            session.move_note("", "b/x.md")["error"]["code"],
            "INVALID_PATH"
        );

        let deleted = session.delete_note("a/two.md");
        assert_eq!(deleted["ok"], true);
        assert_eq!(deleted["deleted"], true);
        assert!(!dir.path().join("a/two.md").exists());
        assert_eq!(session.delete_note("a/two.md")["error"]["code"], "ENOENT");
        // Folders are not notes: a bare directory path is not Markdown, and a
        // Markdown-named directory is refused as a directory. Neither removes
        // anything, and traversal outside the vault is refused.
        std::fs::create_dir(dir.path().join("folder.md")).unwrap();
        assert_eq!(session.delete_note("b")["error"]["code"], "NOT_MARKDOWN");
        assert_eq!(
            session.delete_note("folder.md")["error"]["code"],
            "EISDIR"
        );
        assert!(dir.path().join("b").is_dir());
        assert!(dir.path().join("folder.md").is_dir());
        assert_eq!(
            session.delete_note("../escape.md")["error"]["code"],
            "SECURITY"
        );

        #[cfg(unix)]
        {
            let outside = tempfile::tempdir().unwrap();
            std::fs::write(outside.path().join("keep.md"), "keep").unwrap();
            std::os::unix::fs::symlink(outside.path(), dir.path().join("escape")).unwrap();
            assert_eq!(
                session.delete_note("escape/keep.md")["error"]["code"],
                "SECURITY"
            );
            assert!(outside.path().join("keep.md").exists());
            assert!(dir.path().join("b/moved.md").exists());
        }
    }

    #[test]
    fn search_links_and_frontmatter_commands_return_structured_payloads() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("notes")).unwrap();
        std::fs::write(
            dir.path().join("notes/a.md"),
            "---\ntitle: Alpha\ntags: [One, two words]\n---\nSee [[notes/b]] and [B](notes/b.md).\nBeta line\n",
        )
        .unwrap();
        std::fs::write(dir.path().join("notes/b.md"), "# Bee\nbeta again\n").unwrap();
        let session = Session::default();
        assert_eq!(
            session.search(json!({"text": "beta"}))["error"]["code"],
            "NO_VAULT"
        );
        assert_eq!(session.open(dir.path())["ok"], true);

        let found = session.search(json!({"text": "beta", "maxResults": 1}));
        assert_eq!(found["ok"], true);
        assert_eq!(found["matches"].as_array().unwrap().len(), 1);
        assert_eq!(found["matches"][0]["relativePath"], "notes/a.md");
        assert_eq!(found["matches"][0]["lineNumber"], 6);
        assert_eq!(found["matches"][0]["start"], 0);
        assert_eq!(found["matches"][0]["end"], 4);
        // Case-aware: "BETA" matches both notes only when case is ignored.
        assert_eq!(
            session.search(json!({"text": "BETA"}))["matches"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        assert_eq!(
            session.search(json!({"text": "BETA", "caseSensitive": true}))["matches"]
                .as_array()
                .unwrap()
                .len(),
            0
        );
        assert_eq!(
            session.search(json!({"text": "   "}))["error"]["code"],
            "INVALID_OPTIONS"
        );
        assert_eq!(
            session.search(json!("beta"))["error"]["code"],
            "INVALID_OPTIONS"
        );

        let links = session.links("notes/a.md");
        assert_eq!(links["ok"], true);
        assert_eq!(links["links"].as_array().unwrap().len(), 2);
        assert_eq!(links["links"][0]["target"], "notes/b");
        assert_eq!(links["links"][1]["kind"], "markdown");
        assert_eq!(session.links("notes/missing.md")["error"]["code"], "ENOENT");

        let backlinks = session.backlinks("notes/b.md");
        assert_eq!(backlinks["ok"], true);
        assert_eq!(backlinks["backlinks"].as_array().unwrap().len(), 2);
        assert_eq!(backlinks["backlinks"][0]["relativePath"], "notes/a.md");

        let frontmatter = session.frontmatter("notes/a.md");
        assert_eq!(frontmatter["ok"], true);
        assert_eq!(frontmatter["frontmatter"]["present"], true);
        assert_eq!(frontmatter["frontmatter"]["properties"][0]["key"], "title");
        assert_eq!(
            frontmatter["frontmatter"]["properties"][0]["value"],
            "Alpha"
        );
        assert_eq!(
            frontmatter["frontmatter"]["tags"],
            json!(["one", "two-words"])
        );
        // A note without frontmatter is an empty, valid payload.
        assert_eq!(
            session.frontmatter("notes/b.md")["frontmatter"]["present"],
            false
        );
        assert_eq!(
            session.frontmatter("notes/b.md")["frontmatter"]["properties"],
            json!([])
        );
    }

    #[test]
    fn new_track_a_commands_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("templates")).unwrap();
        std::fs::write(
            dir.path().join("templates/daily.md"),
            "# {{title}}\nOn {{date}}\n",
        )
        .unwrap();
        std::fs::write(
            dir.path().join("alpha.md"),
            "---\ntitle: Alpha\naliases: [First]\ntags: [work/rust]\n---\n# Heading One\nSee [[beta]] #inline/tag\n",
        )
        .unwrap();
        std::fs::write(dir.path().join("beta.md"), "# Beta\nBody\n").unwrap();

        let session = Session::with_trash_mode(TrashMode::VaultTrash);
        assert_eq!(session.list_tags()["error"]["code"], "NO_VAULT");
        assert_eq!(session.open(dir.path())["ok"], true);
        assert!(session.open(dir.path())["vault"]["warnings"].is_array());

        let tags = session.list_tags();
        assert_eq!(tags["ok"], true);
        assert!(tags["tags"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["tag"] == "inline/tag"));

        let outline = session.note_outline("alpha.md");
        assert_eq!(outline["ok"], true);
        assert_eq!(outline["headings"][0]["text"], "Heading One");

        let quick = session.quick_search("first", Some(5));
        assert_eq!(quick["ok"], true);
        assert_eq!(quick["hits"][0]["relativePath"], "alpha.md");

        let graph = session.vault_graph(None, None, true);
        assert_eq!(graph["ok"], true);
        assert_eq!(graph["graph"]["edges"].as_array().unwrap().len(), 1);

        assert_eq!(
            session.write_config("settings.json", &json!({"theme": "dark"}))["ok"],
            true
        );
        assert_eq!(
            session.read_config("settings.json")["data"]["theme"],
            "dark"
        );
        assert_eq!(session.read_obsidian_hints()["ok"], true);

        assert_eq!(
            session.save_draft("alpha.md", "wip", Some("v1"))["ok"],
            true
        );
        assert_eq!(session.load_draft("alpha.md")["draft"]["content"], "wip");
        assert_eq!(session.list_drafts()["drafts"].as_array().unwrap().len(), 1);
        assert_eq!(session.clear_draft("alpha.md")["cleared"], true);

        let att = session.save_attachment("attachments", "pic.png", b"png-data");
        assert_eq!(att["ok"], true);
        assert_eq!(att["path"], "attachments/pic.png");

        let daily = session.ensure_daily_note(
            "Daily",
            Some("YYYY-MM-DD"),
            Some("2026-12-19"),
            Some("templates/daily.md"),
        );
        assert_eq!(daily["ok"], true);
        assert_eq!(daily["daily"]["created"], true);
        assert_eq!(
            session.list_templates("templates")["templates"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(session.read_template("templates/daily.md", Some("T"), None, None)["ok"], true);

        let moved = session.rename_with_links("beta.md", "gamma.md", true);
        assert_eq!(moved["ok"], true);
        assert_eq!(moved["updatedLinks"], 1);
        assert_eq!(moved["updatedNotes"], json!(["alpha.md"]));

        assert_eq!(session.close()["closed"], true);
        assert_eq!(session.list()["error"]["code"], "NO_VAULT");
    }
}
