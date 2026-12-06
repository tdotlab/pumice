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
