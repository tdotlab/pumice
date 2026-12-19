use crate::adapter::Session;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

// Fail closed until the editor has explicitly reported its state. Native close
// never decides to discard: the synchronous renderer guard alone may destroy
// the window after an explicit confirmation.
pub struct Dirty(pub AtomicBool);
impl Default for Dirty {
    fn default() -> Self {
        Self(AtomicBool::new(true))
    }
}
#[tauri::command]
pub fn set_dirty(state: State<'_, Dirty>, dirty: bool) {
    state.0.store(dirty, Ordering::SeqCst);
}

#[tauri::command]
pub async fn vault_open(app: AppHandle, session: State<'_, Session>) -> Result<Value, String> {
    // Async commands run off the GUI thread; blocking dialogs must not be
    // invoked directly from a window event on the main thread.
    let Some(selected) = app.dialog().file().blocking_pick_folder() else {
        return Ok(json!({"ok":false,"canceled":true}));
    };
    Ok(match selected.into_path() {
        Ok(root) => session.open(root),
        Err(_) => {
            json!({"ok":false,"error":{"code":"INVALID_PATH","message":"The selected folder is not a local path","path":null,"reason":null}})
        }
    })
}

#[tauri::command]
pub fn vault_list(session: State<'_, Session>) -> Value {
    session.list()
}

#[tauri::command]
pub fn vault_read(session: State<'_, Session>, path: String) -> Value {
    session.read(&path)
}

#[tauri::command]
pub fn vault_stat(session: State<'_, Session>, path: String) -> Value {
    session.stat(&path)
}

// Value, not Option<String>: the IPC deserializer rejects an omitted required
// field, while explicit null means the user confirmed an unchecked overwrite.
#[tauri::command]
pub fn vault_write(
    session: State<'_, Session>,
    path: String,
    content: String,
    expected_version: Value,
) -> Value {
    session.write(&path, &content, expected_version)
}

#[tauri::command]
pub fn vault_create(session: State<'_, Session>, path: String, content: String) -> Value {
    session.create(&path, &content)
}

// `from`/`to` are vault-relative note paths; the core rejects traversal,
// absolute paths, symlinks and existing targets.
#[tauri::command]
pub fn vault_rename(session: State<'_, Session>, from: String, to: String) -> Value {
    session.rename(&from, &to)
}

#[tauri::command]
pub fn vault_move_note(session: State<'_, Session>, from: String, to: String) -> Value {
    session.move_note(&from, &to)
}

#[tauri::command]
pub fn vault_delete_note(session: State<'_, Session>, path: String) -> Value {
    session.delete_note(&path)
}

#[tauri::command]
pub fn vault_create_folder(session: State<'_, Session>, path: String) -> Value {
    session.create_folder(&path)
}

#[tauri::command]
pub fn vault_rename_folder(session: State<'_, Session>, from: String, to: String) -> Value {
    session.rename_folder(&from, &to)
}

// `recursive` is explicit at the command boundary: a non-recursive delete only
// removes empty folders, and the core unlinks symlinks instead of following
// them when recursion is requested.
#[tauri::command]
pub fn vault_delete_folder(session: State<'_, Session>, path: String, recursive: bool) -> Value {
    session.delete_folder(&path, recursive)
}

// Search query is a Value so a malformed payload becomes a structured
// INVALID_OPTIONS envelope instead of an IPC deserialization failure.
#[tauri::command]
pub fn vault_search(session: State<'_, Session>, query: Value) -> Value {
    session.search(query)
}

#[tauri::command]
pub fn vault_links(session: State<'_, Session>, path: String) -> Value {
    session.links(&path)
}

#[tauri::command]
pub fn vault_backlinks(session: State<'_, Session>, path: String) -> Value {
    session.backlinks(&path)
}

#[tauri::command]
pub fn vault_frontmatter(session: State<'_, Session>, path: String) -> Value {
    session.frontmatter(&path)
}
