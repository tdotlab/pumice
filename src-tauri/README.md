# Desktop bridge

The native process owns a single vault session and the only filesystem access. Commands return serializable result envelopes (`{ok:true,...}` or `{ok:false,error:{code,message,path,reason}}`); cancelling the native folder picker returns `{ok:false,canceled:true}`. All vault operations report `NO_VAULT` until a vault session exists.

Registered Tauri commands (17):

- **Vault & notes:** `vault_open` (native folder picker), `vault_list`, `vault_read`, `vault_stat`, `vault_write`, `vault_create`, `vault_rename`, `vault_move_note`, `vault_delete_note`
- **Folders:** `vault_create_folder`, `vault_rename_folder`, `vault_delete_folder` (explicit `recursive` flag)
- **Search, links & properties:** `vault_search` (`{text, caseSensitive, maxResults}`), `vault_links`, `vault_backlinks`, `vault_frontmatter`
- **Close guard state:** `set_dirty`

Reads and writes use a vault-relative `path`; `vault_write` additionally requires `content` and `expectedVersion`. A string performs a checked save and explicit `null` requests a confirmed unchecked overwrite. Omission is rejected, never interpreted as an overwrite. `vault_stat` returns `{ok:true,note:null}` only when the note has been removed.

`vault_create` takes `{path, content}` and returns `{ok:true,note:{path,name,version,size,mtimeMs}}`; it never replaces an existing target (`EEXIST`/`EISDIR`/`SECURITY`). `vault_rename` and `vault_move_note` take `{from, to}` and return the same note shape for the destination; a missing source is `ENOENT`, an existing destination `EEXIST`, and paths with `..`, symlinks, or non-Markdown extensions are refused. On Windows, NTFS reserved characters (`< > : " / \ | ? *`), control characters, trailing spaces/dots, and reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1-9`, `LPT1-9`) are rejected with `INVALID_PATH` on create/rename, and case-only renames (`foo.md` -> `Foo.md`) use a two-step temporary rename.

The frontend installs its close listener before enabling vault access. Native close requests are blocked by default; the listener checks dirty/saving state and uses an in-document asynchronous confirmation before destroying the window. The frontend does not report clean state via `set_dirty`, so the native guard remains fail-closed. The `core:window:allow-destroy` capability permits the listener to finish a clean or confirmed close. Crashes and forced termination cannot preserve unsaved drafts.

No filesystem, shell, or frontend dialog plugin permission is granted. Folder selection happens in native Rust; close confirmation is provided by the frontend's webview dialog. The CSP allows only bundled assets and Tauri IPC.

Preview images use a separate `pumice-image:` custom protocol registered in `main.rs`. The renderer only ever sends a sanitised vault-relative path; `asset.rs` resolves it against the currently open vault and refuses absolute paths, backslash-rooted/drive-relative paths, traversal, symlink leaves or escapes, and non-raster extensions. It serves png/jpeg/gif/webp/avif/bmp/ico with the matching content type, caps responses at 25 MiB, sets `X-Content-Type-Options: nosniff`, and never fetches a network URL. SVG is excluded because it can carry script. The CSP's `img-src` therefore adds only `pumice-image:` and `http://pumice-image.localhost` (the Windows spelling) to `'self' data:`.

Run `cargo tauri dev` with Tauri CLI installed, or build the frontend then `cargo run --release --features custom-protocol --manifest-path src-tauri/Cargo.toml`; Linux requires the Tauri system dependencies (GTK 3, WebKitGTK 4.1, pkg-config, and a C toolchain). Bundling is disabled until application icons/package metadata are supplied.
