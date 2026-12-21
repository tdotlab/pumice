# Desktop bridge

The native process owns a single vault session and the only filesystem access. Commands return serializable result envelopes (`{ok:true,...}` or `{ok:false,error:{code,message,path,reason}}`); cancelling the native folder picker returns `{ok:false,canceled:true}`. All vault operations report `NO_VAULT` until a vault session exists.

## Registered Tauri commands (33)

| Category | Command | Arguments | Success Payload |
| --- | --- | --- | --- |
| Vault | `vault_open` | *(native picker)* | `{ok:true, vault:{root, name, files, warnings}}` |
| Vault | `vault_close` | — | `{ok:true, closed:true}` (stops FS watcher) |
| Vault | `vault_list` | — | `{ok:true, files, warnings}` |
| Notes | `vault_read` | `{path}` | `{ok:true, note:{path, name, content, version, size, mtimeMs}}` |
| Notes | `vault_stat` | `{path}` | `{ok:true, note:{path, name, version, size, mtimeMs} \| null}` |
| Notes | `vault_write` | `{path, content, expectedVersion}` | `{ok:true, note:{path, name, version, size, mtimeMs}}` |
| Notes | `vault_create` | `{path, content}` | `{ok:true, note:{path, name, version, size, mtimeMs}}` |
| Notes | `vault_rename` | `{from, to, updateLinks?}` | `{ok:true, note, updatedNotes?, updatedLinks?, failedNotes?}` |
| Notes | `vault_move_note` | `{from, to, updateLinks?}` | `{ok:true, note, updatedNotes?, updatedLinks?, failedNotes?}` |
| Notes | `vault_delete_note` | `{path}` | `{ok:true, deleted:true, trashed:boolean}` (OS Trash by default) |
| Folders | `vault_create_folder` | `{path}` | `{ok:true, folder:{path, name}}` |
| Folders | `vault_rename_folder` | `{from, to, updateLinks?}` | `{ok:true, folder:{path, name}, updatedNotes?, updatedLinks?, failedNotes?}` |
| Folders | `vault_delete_folder` | `{path, recursive}` | `{ok:true, deleted:true, trashed:boolean, recursive}` (OS Trash by default) |
| Search | `vault_search` | `{query:{text, caseSensitive?, regex?, pathFilter?, tagFilter?, maxResults?}}` | `{ok:true, matches:[{relativePath, lineNumber, column, line, snippet, start, end}]}` |
| Search | `vault_quick_search` | `{query, maxResults?}` | `{ok:true, hits:[{relativePath, title, matchedAlias, score}]}` |
| Links & Graph | `vault_links` | `{path}` | `{ok:true, links:[{kind, target, heading, block, text, embed, line}]}` |
| Links & Graph | `vault_backlinks` | `{path}` | `{ok:true, backlinks:[{relativePath, line, text, snippet, embed}]}` |
| Links & Graph | `vault_graph` | `{center?, depth?, includeUnresolved?}` | `{ok:true, graph:{nodes, edges}}` |
| Metadata | `vault_frontmatter` | `{path}` | `{ok:true, frontmatter:{present, bodyStart, raw, properties, tags, aliases, structured}}` |
| Metadata | `vault_list_tags` | — | `{ok:true, tags:[{tag, count, notes}]}` |
| Metadata | `vault_note_outline` | `{path}` | `{ok:true, headings:[{level, text, slug, line}]}` |
| Config | `vault_read_config` | `{name}` (`settings.json` / `bookmarks.json` / `hotkeys.json` / `workspace.json`) | `{ok:true, name, data:unknown \| null}` |
| Config | `vault_write_config` | `{name, data}` | `{ok:true, name}` |
| Config | `vault_read_obsidian_hints` | — | `{ok:true, hints:{present, attachmentFolderPath, dailyNotesFolder, dailyNotesFormat, templatesFolder}}` (read-only) |
| Recovery | `vault_save_draft` | `{path, content, baseVersion?}` | `{ok:true, draft:{path, content, baseVersion, savedAtMs}}` |
| Recovery | `vault_load_draft` | `{path}` | `{ok:true, draft:DraftRecord \| null}` |
| Recovery | `vault_clear_draft` | `{path}` | `{ok:true, cleared:boolean}` |
| Recovery | `vault_list_drafts` | — | `{ok:true, drafts:DraftRecord[]}` |
| Attachments | `vault_save_attachment` | `{folder, filename, data:number[]}` | `{ok:true, path}` (raster images + PDF only, collision-suffixed) |
| Daily & Templates | `vault_ensure_daily_note` | `{folder, dateFormat?, dateOverride?, templatePath?}` | `{ok:true, daily:{path, created, note}}` |
| Daily & Templates | `vault_list_templates` | `{folder}` | `{ok:true, templates:ListFile[]}` |
| Daily & Templates | `vault_read_template` | `{path, title?, dateFormat?, timeFormat?}` | `{ok:true, content}` |
| Close guard | `set_dirty` | `{dirty}` | `void` |

## Live filesystem watcher event

- Event name: `pumice://vault-changed`
- Payload: `{ paths: string[], rescan: boolean }`
- Debounced (300 ms); ignores `.git`, `.pumice`, `.obsidian`, `.trash`, and temp/swap files (`.tmp`, `.swp`, `.swo`, `.swx`, `~`, `.#...`, `~$...`, `.part`, `.crdownload`). Cleanly shuts down when `vault_close` is called or a different vault is opened.

## Safety & platform guarantees

- Reads and writes use a vault-relative `path`; `vault_write` requires `content` and `expectedVersion` (string = checked save, explicit `null` = confirmed unchecked overwrite, omission rejected). `vault_stat` returns `{ok:true,note:null}` only when removed.
- `vault_create` never replaces an existing target (`EEXIST`/`EISDIR`/`SECURITY`). `vault_rename`, `vault_move_note`, and `vault_rename_folder` support optional `updateLinks: true` to rewrite wikilinks, embeds, and Markdown links across the vault while skipping fenced/inline code blocks and preserving original line endings (`CRLF`/`LF`). Only links that would otherwise point somewhere else are rewritten. A note whose links could not be updated is listed in `failedNotes`; the rename itself still stands.
- `vault_delete_note` and `vault_delete_folder` move items to the OS Trash / Recycle Bin (`trash` crate, MIT) by default. The Rust core also provides `TrashMode::VaultTrash` (`.trash/`) and `delete_note_permanent` / `delete_folder_permanent` helpers so automated tests never pollute the real Recycle Bin.
- Symlinks and Windows NTFS reparse points / directory junctions (`FILE_ATTRIBUTE_REPARSE_POINT`) are refused with `SECURITY`. On Windows, NTFS reserved characters (`< > : " / \ | ? *`), control characters, trailing spaces/dots, and reserved device names (including trailing spaces before dots like `CON .md`) are rejected with `INVALID_PATH`, and case-only renames (`foo.md` -> `Foo.md`) use a two-step temporary rename.
- Non-fatal unreadable subtree errors are returned in `warnings` rather than silently omitted; non-UTF-8 hidden and non-Markdown regular files are skipped during listing without blocking the rest of the vault.
- Config state lives strictly in `<vault>/.pumice/`; `.obsidian/` is never mutated (only inspected read-only via `vault_read_obsidian_hints`). Unsaved draft recovery journals live in `<vault>/.pumice/recovery/` keyed by SHA-256 of the normalized path.
- The CSP allows no inline styles. CodeMirror adds its own `<style>` elements, so `index.html` keeps an empty `<style>` for Tauri to put a nonce on and the editor passes that nonce on. Styling problems from the CSP show only in a built app, not under `cargo tauri dev`.
- Preview images use the `pumice-image:` custom protocol (`asset.rs`), serving raster formats (`png`/`jpeg`/`gif`/`webp`/`avif`/`bmp`/`ico`, SVG excluded) capped at 25 MiB with `X-Content-Type-Options: nosniff`.
- Native close requests are blocked by default until confirmed by the frontend close guard (`core:window:allow-destroy`). No frontend filesystem, shell, or dialog plugin permission is granted.

Run `cargo tauri dev` with Tauri CLI installed, or build the frontend then `cargo run --release --features custom-protocol --manifest-path src-tauri/Cargo.toml`; Linux requires GTK 3, WebKitGTK 4.1, pkg-config, and a C toolchain. Bundling is disabled until application icons/package metadata are supplied.
