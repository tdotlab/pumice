# Pumice

A calm, local-first desktop editor for plain-Markdown vaults built with Rust, Tauri 2, TypeScript, and CodeMirror 6.

**Keep backups of your notes.** While Pumice uses atomic saves, optimistic conflict checks, OS Trash deletion, and a crash-recovery draft journal, it is still under active development. Test on copied or backed-up vaults.

## Architecture

- `crates/pumice-core/`: GUI-independent Rust vault core — safe path resolution, descriptor-pinned atomic compare-and-swap on Linux, NTFS validation & junction/reparse-point refusal on Windows, OS Trash deletion, `pulldown-cmark` indexing (tags, outline, links/backlinks, link refactoring on rename/move, graph), full-text/regex/fuzzy search, `.pumice/` config, crash-recovery drafts, daily notes, templates, and safe raster/PDF attachment storage.
- `src-tauri/`: Rust desktop shell, 33 Tauri IPC commands, debounced filesystem watcher (`pumice://vault-changed`), and the `pumice-image:` custom protocol (strict CSP, raster-only, 25 MiB cap, `nosniff`).
- `frontend/`: TypeScript, HTML, and CSS interface built with Vite — CodeMirror 6 (Source & Live Preview), sanitized `marked` + `DOMPurify` Reading view (lazy `highlight.js`, KaTeX MathML, strict Mermaid, callouts, embeds, interactive checkboxes), multi-tab workspace, *Warm Tuff* / *Basalt* / System themes, Quick Switcher (`Ctrl+O`), Command Palette (`Ctrl+P`), Inspector (Outline, structured YAML Properties, Links, Backlinks, Local Graph), Global Graph (Canvas 2D), Bookmarks, Tags tree, Settings, and Hotkeys.

The frontend has no direct filesystem access. All file I/O stays in the Rust core, and the native picker selects the vault directory.

## Run and test

Install a Rust toolchain, Node/npm, a C compiler, and Tauri's platform system dependencies (WebView2/MSVC on Windows; GTK 3, WebKitGTK 4.1, and `pkg-config` on Linux). From the repository root:

```sh
npm run setup             # install frontend dependencies from its lockfile
npm test                  # frontend and Rust core tests
npm start                 # build the frontend and run the Tauri app
```

Or run each suite directly:

```sh
npm --prefix frontend test
npm --prefix frontend run build
cargo test --manifest-path crates/pumice-core/Cargo.toml
cargo test --manifest-path src-tauri/Cargo.toml
```

See [src-tauri/README.md](src-tauri/README.md) for the full 33-command IPC reference and security model, and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for dependency licenses.

## Safety & platform notes

- Checked saves compare the file's SHA-256 version before writing. On Linux, `safeio` pins parent directories and uses `renameat2(RENAME_EXCHANGE)` compare-and-swap (with rollback on concurrent change). On Windows/macOS, a portable temp-file + bounded retry path is used; it checks the version again right before the replace, which narrows but cannot fully close the window for another program's write.
- On Windows, NTFS reserved characters (`< > : " / \ | ? *`), control characters, trailing spaces/dots, and reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1-9`, `LPT1-9`) are rejected with `INVALID_PATH` on create/rename; case-only renames (`foo.md` -> `Foo.md`) use a two-step temporary rename; NTFS symlinks and directory junctions are refused.
- Non-UTF-8 notes are refused rather than silently rewritten. Uniform LF/CRLF line endings are preserved; mixed-ending notes offer a **Save as copy** action rather than stranding drafts.
- Deletions move notes and folders to the OS Trash / Recycle Bin by default.
- `.obsidian/` folders are never modified; optional read-only hints can be imported into `.pumice/settings.json` from Settings.
- Live filesystem watching emits debounced `pumice://vault-changed` events while ignoring `.git`, `.pumice`, `.obsidian`, `.trash`, and temporary swap files.
