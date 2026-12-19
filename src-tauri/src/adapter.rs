use pumice_core::{SearchQuery, Vault, VaultError, WriteOptions};
use serde::Serialize;
use serde_json::{json, Value};
use std::sync::Mutex;

#[derive(Default)]
pub struct Session(Mutex<Option<Vault>>);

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
        match self.0.lock() {
            Ok(lock) => match lock.as_ref() {
                Some(vault) => f(vault),
                None => error("NO_VAULT", "No vault is open", None),
            },
            Err(_) => error("VAULT_ERROR", "Vault session is unavailable", None),
        }
    }
    pub fn open(&self, root: impl AsRef<std::path::Path>) -> Value {
        let vault = match Vault::open(root) {
            Ok(v) => v,
            Err(e) => return fail(e),
        };
        let files = match vault.list(Default::default()) {
            Ok(v) => v.into_iter().map(object).collect::<Vec<_>>(),
            Err(e) => return fail(e),
        };
        let root = vault.root.to_string_lossy().into_owned();
        let name = vault
            .root
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| root.clone());
        match self.0.lock() {
            Ok(mut lock) => {
                *lock = Some(vault);
                json!({"ok":true,"vault":{"root":root,"name":name,"files":files}})
            }
            Err(_) => error("VAULT_ERROR", "Vault session is unavailable", None),
        }
    }
    pub fn list(&self) -> Value {
        self.with_vault(|v| match v.list(Default::default()) {
            Ok(files) => {
                json!({"ok":true,"files":files.into_iter().map(object).collect::<Vec<_>>()})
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
        match self.0.lock() {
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
        self.with_vault(|v| match v.rename_note(from, to) {
            Ok(note) => json!({"ok":true,"note":object(note)}),
            Err(e) => fail(e),
        })
    }
    pub fn move_note(&self, from: &str, to: &str) -> Value {
        if let Some(rejection) = path_rejection(from) {
            return rejection;
        }
        if let Some(rejection) = path_rejection(to) {
            return rejection;
        }
        self.with_vault(|v| match v.move_note(from, to) {
            Ok(note) => json!({"ok":true,"note":object(note)}),
            Err(e) => fail(e),
        })
    }
    pub fn delete_note(&self, path: &str) -> Value {
        if let Some(rejection) = path_rejection(path) {
            return rejection;
        }
        self.with_vault(|v| match v.delete_note(path) {
            Ok(()) => json!({"ok":true,"deleted":true}),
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
        if let Some(rejection) = path_rejection(from) {
            return rejection;
        }
        if let Some(rejection) = path_rejection(to) {
            return rejection;
        }
        self.with_vault(|v| match v.rename_folder(from, to) {
            Ok(entry) => json!({"ok":true,"folder":folder(entry)}),
            Err(e) => fail(e),
        })
    }
    pub fn delete_folder(&self, path: &str, recursive: bool) -> Value {
        if let Some(rejection) = path_rejection(path) {
            return rejection;
        }
        self.with_vault(|v| match v.delete_folder(path, recursive) {
            Ok(()) => json!({"ok":true,"deleted":true,"recursive":recursive}),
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

    /// Parsed frontmatter of `path`; tags are included in the payload.
    pub fn frontmatter(&self, path: &str) -> Value {
        self.with_vault(|v| match v.frontmatter(path) {
            Ok(frontmatter) => json!({"ok":true,"frontmatter":frontmatter}),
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
        let session = Session::default();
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
        let session = Session::default();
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
}
