# Pumice

An experimental desktop editor for plain-Markdown vaults. This is Hermes's
independent Pumice checkout; Mike's checkout is separate.

**Use copied test vaults only.** This early Rust/Tauri rewrite has not been
used on a real vault and is not ready for irreplaceable notes.

## Architecture

- `crates/pumice-core/`: Rust vault library for listing, reading and saving.
- `src-tauri/`: Rust desktop shell, vault session and Tauri IPC boundary.
- `frontend/`: TypeScript, HTML and CSS interface, built with Vite.

The frontend has no direct filesystem API. The Rust core owns file IO; the
native picker chooses the vault. Electron is no longer the intended runtime.

## Run and test

Install a Rust toolchain, Node/npm, a C compiler and Tauri's platform system
dependencies. On Linux these include GTK 3 and WebKitGTK 4.1 development
libraries and pkg-config. Then, at the repository root:

```sh
npm run setup             # install frontend dependencies from its lockfile
npm test                  # frontend and Rust core tests
npm start                 # build the frontend and run the Tauri app
```

A Linux Tauri build and open/edit/save were exercised inside an isolated Docker
container using a temporary vault. Windows and macOS have not been run.
The laptop itself lacks the GUI build dependencies; the container smoke test
does not establish that the app runs directly on the host.

## Scope and limitations

The current workflow opens a vault, lists Markdown notes, edits plain text,
saves, creates an empty note and renames a note. Checked saves detect earlier
disk changes and offer reload or an explicit overwrite. Non-UTF-8 notes are
refused rather than silently converted; uniform line endings are preserved by
the editor. Edited notes with mixed line endings cannot be saved: the draft
remains in the editor for copying elsewhere. A vault listing containing a
filename that cannot be represented as UTF-8 is refused rather than mapped to
a different filename.

Create and rename use a modal path dialog (not `window.prompt`). Paths are
vault-relative, `/` separates subfolders, and only the extensions `md`,
`markdown`, `mdown` and `mkd` are accepted. Both operations refuse to replace
an existing target (`EEXIST`), refuse traversal (`..`) and symlinks, and leave
the previous bytes in place when they fail. Renaming does not create folders:
the destination folder must already exist. Creating while the editor holds an
unsaved note asks before discarding the draft; declining writes nothing.
Renaming the open note keeps its editor text and dirty state under the new
path, and renaming a different note does not disturb the open one.

Not implemented: Markdown preview, syntax highlighting, search, folder
creation/rename/delete, note deletion, live file watching, autosave and crash
recovery. The file list is refreshed after create/rename, but that refresh is
not atomic with the operation, so a concurrent external change can leave the
list momentarily stale.

Writes use a temporary file and replacement, but conflict checks are not an
atomic compare-and-swap: a concurrent write between the check and replacement
can be overwritten. Directory/path checks are likewise not race-free against a
concurrent symlink swap. Rename uses `renameat2(RENAME_NOREPLACE)` on Linux;
where that flag is unsupported it falls back to check-then-rename, which
retains a narrow race against a concurrent creator of the destination. Create
publishes with a no-clobber rename/link and never falls back to overwriting,
but on a filesystem without hard links the fallback can fail with
`VAULT_ERROR` instead of creating the note. None of this should be treated as
a security boundary against a hostile local process. Test only with copies,
and keep backups.

This is an early build. The previous Electron implementation is preserved in
Git history.
