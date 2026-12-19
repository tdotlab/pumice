#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod adapter;
mod asset;
mod bridge;
mod watcher;

use std::sync::atomic::Ordering;
use tauri::Manager;

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .register_uri_scheme_protocol(asset::SCHEME, asset::handle)
        .manage(adapter::Session::default())
        .manage(watcher::WatcherState::default())
        .manage(bridge::Dirty::default())
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.state::<bridge::Dirty>().0.load(Ordering::SeqCst) {
                    api.prevent_close();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            bridge::vault_open,
            bridge::vault_close,
            bridge::vault_list,
            bridge::vault_read,
            bridge::vault_stat,
            bridge::vault_write,
            bridge::vault_create,
            bridge::vault_rename,
            bridge::vault_move_note,
            bridge::vault_delete_note,
            bridge::vault_create_folder,
            bridge::vault_rename_folder,
            bridge::vault_delete_folder,
            bridge::vault_search,
            bridge::vault_links,
            bridge::vault_backlinks,
            bridge::vault_frontmatter,
            bridge::vault_list_tags,
            bridge::vault_note_outline,
            bridge::vault_quick_search,
            bridge::vault_graph,
            bridge::vault_read_config,
            bridge::vault_write_config,
            bridge::vault_read_obsidian_hints,
            bridge::vault_save_draft,
            bridge::vault_load_draft,
            bridge::vault_clear_draft,
            bridge::vault_list_drafts,
            bridge::vault_save_attachment,
            bridge::vault_ensure_daily_note,
            bridge::vault_list_templates,
            bridge::vault_read_template,
            bridge::set_dirty,
        ])
        .run(tauri::generate_context!())
        .expect("failed to run Pumice");
}
