use crate::adapter::Session;
use crate::watcher::WatcherState;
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
pub async fn vault_open(
    app: AppHandle,
    session: State<'_, Session>,
    watcher: State<'_, WatcherState>,
) -> Result<Value, String> {
    // Async commands run off the GUI thread; blocking dialogs must not be
    // invoked directly from a window event on the main thread.
    let Some(selected) = app.dialog().file().blocking_pick_folder() else {
        return Ok(json!({"ok":false,"canceled":true}));
    };
    Ok(match selected.into_path() {
        Ok(root) => {
            let result = session.open(root);
            if result.get("ok").and_then(Value::as_bool) == Some(true) {
                if let Some(canonical_root) = session.root_path() {
                    let _ = watcher.watch(app.clone(), &canonical_root);
                }
            }
            result
        }
        Err(_) => {
            json!({"ok":false,"error":{"code":"INVALID_PATH","message":"The selected folder is not a local path","path":null,"reason":null}})
        }
    })
}

#[tauri::command]
pub fn vault_close(session: State<'_, Session>, watcher: State<'_, WatcherState>) -> Value {
    watcher.stop();
    session.close()
}

// `command(async)` marks the commands that read the whole vault: they run off
// the GUI thread, so a large vault does not freeze the window.
#[tauri::command(async)]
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
// absolute paths, symlinks/reparse points and existing targets. Optional
// `updateLinks` refactors wikilinks/embeds/Markdown links referencing `from`.
#[tauri::command]
pub fn vault_rename(
    session: State<'_, Session>,
    from: String,
    to: String,
    update_links: Option<bool>,
) -> Value {
    session.rename_with_links(&from, &to, update_links.unwrap_or(false))
}

#[tauri::command]
pub fn vault_move_note(
    session: State<'_, Session>,
    from: String,
    to: String,
    update_links: Option<bool>,
) -> Value {
    session.move_note_with_links(&from, &to, update_links.unwrap_or(false))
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
pub fn vault_rename_folder(
    session: State<'_, Session>,
    from: String,
    to: String,
    update_links: Option<bool>,
) -> Value {
    session.rename_folder_with_links(&from, &to, update_links.unwrap_or(false))
}

// `recursive` is explicit at the command boundary: a non-recursive delete only
// removes empty folders; deletions move to OS Trash by default.
#[tauri::command]
pub fn vault_delete_folder(session: State<'_, Session>, path: String, recursive: bool) -> Value {
    session.delete_folder(&path, recursive)
}

// Search query is a Value so a malformed payload becomes a structured
// INVALID_OPTIONS envelope instead of an IPC deserialization failure.
#[tauri::command(async)]
pub fn vault_search(session: State<'_, Session>, query: Value) -> Value {
    session.search(query)
}

#[tauri::command]
pub fn vault_links(session: State<'_, Session>, path: String) -> Value {
    session.links(&path)
}

#[tauri::command(async)]
pub fn vault_backlinks(session: State<'_, Session>, path: String) -> Value {
    session.backlinks(&path)
}

#[tauri::command]
pub fn vault_frontmatter(session: State<'_, Session>, path: String) -> Value {
    session.frontmatter(&path)
}

#[tauri::command(async)]
pub fn vault_list_tags(session: State<'_, Session>) -> Value {
    session.list_tags()
}

#[tauri::command]
pub fn vault_note_outline(session: State<'_, Session>, path: String) -> Value {
    session.note_outline(&path)
}

#[tauri::command(async)]
pub fn vault_quick_search(
    session: State<'_, Session>,
    query: String,
    max_results: Option<usize>,
) -> Value {
    session.quick_search(&query, max_results)
}

#[tauri::command(async)]
pub fn vault_graph(
    session: State<'_, Session>,
    center: Option<String>,
    depth: Option<usize>,
    include_unresolved: Option<bool>,
) -> Value {
    session.vault_graph(center.as_deref(), depth, include_unresolved.unwrap_or(false))
}

#[tauri::command]
pub fn vault_read_config(session: State<'_, Session>, name: String) -> Value {
    session.read_config(&name)
}

#[tauri::command]
pub fn vault_write_config(session: State<'_, Session>, name: String, data: Value) -> Value {
    session.write_config(&name, &data)
}

#[tauri::command]
pub fn vault_read_obsidian_hints(session: State<'_, Session>) -> Value {
    session.read_obsidian_hints()
}

#[tauri::command]
pub fn vault_save_draft(
    session: State<'_, Session>,
    path: String,
    content: String,
    base_version: Option<String>,
) -> Value {
    session.save_draft(&path, &content, base_version.as_deref())
}

#[tauri::command]
pub fn vault_load_draft(session: State<'_, Session>, path: String) -> Value {
    session.load_draft(&path)
}

#[tauri::command]
pub fn vault_clear_draft(session: State<'_, Session>, path: String) -> Value {
    session.clear_draft(&path)
}

#[tauri::command]
pub fn vault_list_drafts(session: State<'_, Session>) -> Value {
    session.list_drafts()
}

#[tauri::command]
pub fn vault_save_attachment(
    session: State<'_, Session>,
    folder: String,
    filename: String,
    data: Vec<u8>,
) -> Value {
    session.save_attachment(&folder, &filename, &data)
}

#[tauri::command]
pub fn vault_ensure_daily_note(
    session: State<'_, Session>,
    folder: String,
    date_format: Option<String>,
    date_override: Option<String>,
    template_path: Option<String>,
) -> Value {
    session.ensure_daily_note(
        &folder,
        date_format.as_deref(),
        date_override.as_deref(),
        template_path.as_deref(),
    )
}

#[tauri::command]
pub fn vault_list_templates(session: State<'_, Session>, folder: String) -> Value {
    session.list_templates(&folder)
}

#[tauri::command]
pub fn vault_read_template(
    session: State<'_, Session>,
    path: String,
    title: Option<String>,
    date_format: Option<String>,
    time_format: Option<String>,
) -> Value {
    session.read_template(
        &path,
        title.as_deref(),
        date_format.as_deref(),
        time_format.as_deref(),
    )
}
