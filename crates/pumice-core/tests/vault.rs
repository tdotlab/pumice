use pumice_core::{Vault, WriteOptions};

#[test]
fn whitespace_paths_are_distinct_for_listing_and_checked_save() {
    let dir = tempfile::tempdir().unwrap();
    // Trailing spaces are illegal/stripped by NTFS on Windows; keep leading
    // space coverage cross-platform and trailing space coverage on Unix.
    #[cfg(unix)]
    let folder = " folder ";
    #[cfg(not(unix))]
    let folder = " folder";
    let spaced = format!("{folder}/ a.md");
    let plain = format!("{folder}/a.md");
    std::fs::create_dir(dir.path().join(folder)).unwrap();
    std::fs::write(dir.path().join(&spaced), "original").unwrap();
    std::fs::write(dir.path().join(&plain), "neighbor").unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    let entries = vault.list(Default::default()).unwrap();
    assert!(entries.iter().any(|e| e.relative_path == spaced));
    let note = vault.read(&spaced).unwrap();
    vault.write(&note.relative_path, "edited", WriteOptions { expected_version: Some(note.version), ..Default::default() }).unwrap();
    assert_eq!(std::fs::read_to_string(dir.path().join(&spaced)).unwrap(), "edited");
    assert_eq!(std::fs::read_to_string(dir.path().join(&plain)).unwrap(), "neighbor");
}

#[cfg(unix)]
#[test]
fn non_utf8_filename_refuses_listing_without_lossy_alias() {
    use std::os::unix::ffi::OsStringExt;
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join(std::ffi::OsString::from_vec(b"\xff.md".to_vec())), "invalid").unwrap();
    std::fs::write(dir.path().join("\u{fffd}.md"), "valid").unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    assert_eq!(vault.list(Default::default()).unwrap_err().code, "INVALID_PATH");
    assert_eq!(vault.read("\u{fffd}.md").unwrap().content, "valid");
}

#[cfg(unix)]
#[test]
fn non_utf8_hidden_and_non_markdown_files_do_not_block_listing() {
    use std::os::unix::ffi::OsStringExt;
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join(std::ffi::OsString::from_vec(b".\xff.md".to_vec())), "hidden").unwrap();
    std::fs::write(dir.path().join(std::ffi::OsString::from_vec(b"\xff.bin".to_vec())), "blob").unwrap();
    std::fs::write(dir.path().join("good.md"), "ok").unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    let listed = vault.list_with_warnings(Default::default()).unwrap();
    assert_eq!(listed.entries.len(), 1);
    assert_eq!(listed.entries[0].relative_path, "good.md");
    assert!(listed.warnings.is_empty());
}

#[test]
fn native_nested_path_is_returned_with_forward_slashes() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("a")).unwrap();
    std::fs::write(dir.path().join("a").join("b.md"), "text").unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    let native = format!("a{}b.md", std::path::MAIN_SEPARATOR);
    let note = vault.read(&native).unwrap();
    assert_eq!(note.relative_path, "a/b.md");
    assert_eq!(
        vault.list(Default::default()).unwrap()[0].relative_path,
        "a/b.md"
    );
    assert_eq!(
        vault
            .write(&native, "new", Default::default())
            .unwrap()
            .relative_path,
        "a/b.md"
    );
}

#[cfg(unix)]
#[test]
fn literal_backslash_path_round_trips_without_overwriting_nested_note() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("a")).unwrap();
    std::fs::write(dir.path().join(r"a\b.md"), "same").unwrap();
    std::fs::write(dir.path().join("a/b.md"), "same").unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    let list = vault.list(Default::default()).unwrap();
    let paths: Vec<_> = list
        .iter()
        .map(|entry| entry.relative_path.as_str())
        .collect();
    assert!(paths.contains(&r"a\b.md"));
    assert!(paths.contains(&"a/b.md"));
    let note = vault.read(r"a\b.md").unwrap();
    let result = vault
        .write(
            &note.relative_path,
            "changed",
            WriteOptions {
                expected_version: Some(note.version),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(
        std::fs::read_to_string(dir.path().join(r"a\b.md")).unwrap(),
        "changed"
    );
    assert_eq!(
        std::fs::read_to_string(dir.path().join("a/b.md")).unwrap(),
        "same"
    );
    assert_eq!(result.relative_path, r"a\b.md");
}

#[test]
fn opens_existing_directory_and_rejects_missing_path() {
    let dir = tempfile::tempdir().unwrap();
    assert!(Vault::open(dir.path()).is_ok());
    assert_eq!(
        Vault::open(dir.path().join("missing")).unwrap_err().code,
        "ENOENT"
    );
}

#[test]
fn read_preserves_bytes_and_returns_sha256() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("x.md"), "\u{feff}a\r\nb\r\n").unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    let note = vault.read("x.md").unwrap();
    assert_eq!(note.content, "\u{feff}a\r\nb\r\n");
    assert_eq!(note.version.len(), 64);
}

#[test]
fn write_preserves_text_and_rejects_external_changes() {
    let dir = tempfile::tempdir().unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    let first = vault
        .write("x.md", "one\r\n", WriteOptions::default())
        .unwrap();
    assert_eq!(vault.read("x.md").unwrap().content, "one\r\n");
    std::fs::write(dir.path().join("x.md"), "external").unwrap();
    let e = vault
        .write(
            "x.md",
            "mine",
            WriteOptions {
                expected_version: Some(first.version),
                ..Default::default()
            },
        )
        .unwrap_err();
    assert_eq!(e.code, "CONFLICT");
    assert_eq!(e.reason.as_deref(), Some("modified"));
    assert_eq!(
        std::fs::read_to_string(dir.path().join("x.md")).unwrap(),
        "external"
    );
}

#[test]
fn list_reports_utf8_and_hides_hidden_and_non_markdown() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("z.MD"), [0xff]).unwrap();
    std::fs::write(dir.path().join("a.md"), "ok").unwrap();
    std::fs::write(dir.path().join(".secret.md"), "hidden").unwrap();
    std::fs::write(dir.path().join("a.txt"), "other").unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    let list = vault.list(Default::default()).unwrap();
    assert_eq!(
        list.iter()
            .map(|x| x.relative_path.as_str())
            .collect::<Vec<_>>(),
        vec!["a.md", "z.MD"]
    );
    assert_eq!(list[0].utf8, Some(true));
    assert_eq!(list[1].utf8, Some(false));
}

#[test]
fn invalid_utf8_cannot_be_read_or_rewritten() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("bad.md");
    std::fs::write(&path, [0xff, 0xfe]).unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    assert_eq!(vault.read("bad.md").unwrap_err().code, "INVALID_ENCODING");
    assert_eq!(
        vault
            .write("bad.md", "replacement", Default::default())
            .unwrap_err()
            .code,
        "INVALID_ENCODING"
    );
    assert_eq!(std::fs::read(path).unwrap(), vec![0xff, 0xfe]);
}
#[test]
fn rejects_traversal_and_allows_internal_normalization() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("inside.md"), "inside").unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    assert_eq!(vault.read("a/../inside.md").unwrap().content, "inside");
    assert_eq!(vault.read("../outside.md").unwrap_err().code, "SECURITY");
    assert_eq!(
        vault
            .write("../outside.md", "oops", Default::default())
            .unwrap_err()
            .code,
        "SECURITY"
    );
    assert_eq!(vault.read("/tmp/a.md").unwrap_err().code, "INVALID_PATH");
}
#[cfg(unix)]
#[test]
fn symlink_escapes_are_refused_and_not_listed() {
    use std::os::unix::fs::symlink;
    let dir = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    std::fs::write(outside.path().join("secret.md"), "secret").unwrap();
    symlink(outside.path(), dir.path().join("escape")).unwrap();
    symlink(
        outside.path().join("secret.md"),
        dir.path().join("alias.md"),
    )
    .unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    assert_eq!(vault.read("escape/secret.md").unwrap_err().code, "SECURITY");
    assert_eq!(
        vault
            .write("escape/new.md", "oops", Default::default())
            .unwrap_err()
            .code,
        "SECURITY"
    );
    assert_eq!(vault.read("alias.md").unwrap_err().code, "SECURITY");
    assert!(vault.list(Default::default()).unwrap().is_empty());
    assert_eq!(
        std::fs::read_to_string(outside.path().join("secret.md")).unwrap(),
        "secret"
    );
}
#[test]
fn deleted_conflict_does_not_recreate_note() {
    let dir = tempfile::tempdir().unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    let note = vault.write("x.md", "one", Default::default()).unwrap();
    std::fs::remove_file(dir.path().join("x.md")).unwrap();
    let e = vault
        .write(
            "x.md",
            "two",
            WriteOptions {
                expected_version: Some(note.version),
                ..Default::default()
            },
        )
        .unwrap_err();
    assert_eq!(e.reason.as_deref(), Some("deleted"));
    assert!(!dir.path().join("x.md").exists());
}

#[test]
fn custom_extensions_are_normalized_and_must_not_be_empty() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("x.TXT"), "note").unwrap();
    let vault = Vault::open_with_extensions(dir.path(), vec![" TXT ".into()]).unwrap();
    assert_eq!(vault.read("x.TXT").unwrap().content, "note");
    assert_eq!(
        Vault::open_with_extensions(dir.path(), vec![])
            .unwrap_err()
            .code,
        "INVALID_OPTIONS"
    );
}

#[test]
fn mtime_conflict_and_version_precedence() {
    let dir = tempfile::tempdir().unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    let first = vault.write("n.md", "one", Default::default()).unwrap();
    let err = vault
        .write(
            "n.md",
            "no",
            WriteOptions {
                expected_mtime_ms: Some(first.mtime_ms + 1.0),
                ..Default::default()
            },
        )
        .unwrap_err();
    assert_eq!(err.reason.as_deref(), Some("modified"));
    vault
        .write(
            "n.md",
            "two",
            WriteOptions {
                expected_version: Some(first.version),
                expected_mtime_ms: Some(first.mtime_ms + 1.0),
            },
        )
        .unwrap();
    assert_eq!(vault.read("n.md").unwrap().content, "two");
}

fn assert_error_code(err: pumice_core::VaultError, codes: &[&str]) {
    assert!(
        codes.contains(&err.code.as_str()),
        "expected one of {codes:?}, got {} ({})",
        err.code,
        err.message
    );
}

fn assert_no_temp_files(dir: &std::path::Path) {
    let leftovers: Vec<_> = std::fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|name| name.starts_with(".pumice-") && name.ends_with(".tmp"))
        .collect();
    assert!(
        leftovers.is_empty(),
        "temp files left behind: {leftovers:?}"
    );
}

#[test]
fn create_note_writes_content_and_returns_metadata() {
    let dir = tempfile::tempdir().unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    let result = vault.create_note("note.md", "# hello\n").unwrap();
    assert_eq!(result.relative_path, "note.md");
    assert_eq!(result.size, "# hello\n".len() as u64);
    assert!(result.mtime_ms > 0.0);
    let read = vault.read("note.md").unwrap();
    assert_eq!(read.content, "# hello\n");
    assert_eq!(result.version, read.version);
    assert_eq!(result.size, read.size);
    assert_no_temp_files(dir.path());
}

#[test]
fn create_note_accepts_markdown_extensions_case_insensitively() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("sub")).unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    for name in ["a.md", "b.MD", "sub/c.Markdown", "d.mdown", "e.mkd"] {
        vault.create_note(name, "x").unwrap();
    }
    assert_eq!(vault.list(Default::default()).unwrap().len(), 5);
}

#[test]
fn create_note_refuses_to_overwrite_existing_file() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("note.md"), "original").unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    assert_error_code(
        vault.create_note("note.md", "replacement").unwrap_err(),
        &["EEXIST"],
    );
    assert_eq!(
        std::fs::read_to_string(dir.path().join("note.md")).unwrap(),
        "original"
    );
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    assert_no_temp_files(dir.path());
}

#[cfg(unix)]
#[test]
fn create_note_does_not_overwrite_non_utf8_existing_file() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("bad.md"), [0xff, 0xfe]).unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    assert_error_code(
        vault.create_note("bad.md", "text").unwrap_err(),
        &["EEXIST"],
    );
    assert_eq!(
        std::fs::read(dir.path().join("bad.md")).unwrap(),
        vec![0xff, 0xfe]
    );
}

#[test]
fn create_note_rejects_directory_target() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("folder.md")).unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    assert_error_code(
        vault.create_note("folder.md", "text").unwrap_err(),
        &["EISDIR"],
    );
}

#[test]
fn create_note_rejects_unsafe_paths() {
    let dir = tempfile::tempdir().unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    assert_error_code(
        vault.create_note("../outside.md", "x").unwrap_err(),
        &["SECURITY"],
    );
    assert_error_code(
        vault.create_note("/tmp/outside.md", "x").unwrap_err(),
        &["INVALID_PATH"],
    );
    assert_error_code(
        vault.create_note("nul\0note.md", "x").unwrap_err(),
        &["INVALID_PATH"],
    );
    assert_error_code(vault.create_note("", "x").unwrap_err(), &["INVALID_PATH"]);
    assert_error_code(
        vault.create_note("note.txt", "x").unwrap_err(),
        &["NOT_MARKDOWN"],
    );
    assert_error_code(
        vault.create_note("note", "x").unwrap_err(),
        &["NOT_MARKDOWN"],
    );
    assert_error_code(
        vault.create_note("sub/../note.md", "x").unwrap_err(),
        &["SECURITY"],
    );
    assert_no_temp_files(dir.path());
}

#[test]
fn create_note_missing_parent_is_enoent() {
    let dir = tempfile::tempdir().unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    assert_error_code(
        vault.create_note("missing/note.md", "x").unwrap_err(),
        &["ENOENT"],
    );
    assert!(!dir.path().join("missing").exists());
}

#[cfg(unix)]
#[test]
fn create_note_symlink_target_is_security_error() {
    use std::os::unix::fs::symlink;
    let dir = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    std::fs::write(outside.path().join("secret.md"), "secret").unwrap();
    symlink(
        outside.path().join("secret.md"),
        dir.path().join("alias.md"),
    )
    .unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    assert_error_code(
        vault.create_note("alias.md", "overwrite").unwrap_err(),
        &["SECURITY"],
    );
    assert_eq!(
        std::fs::read_to_string(outside.path().join("secret.md")).unwrap(),
        "secret"
    );
    assert_no_temp_files(dir.path());
}

#[cfg(unix)]
#[test]
fn create_note_parent_symlink_escape_is_security_error() {
    use std::os::unix::fs::symlink;
    let dir = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    symlink(outside.path(), dir.path().join("escape")).unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    assert_error_code(
        vault.create_note("escape/new.md", "x").unwrap_err(),
        &["SECURITY"],
    );
    assert!(!outside.path().join("new.md").exists());
    assert_no_temp_files(dir.path());
}

#[cfg(unix)]
#[test]
fn create_note_uses_same_new_file_mode_as_write() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    vault.write("written.md", "x", Default::default()).unwrap();
    vault.create_note("created.md", "x").unwrap();
    let written = std::fs::metadata(dir.path().join("written.md"))
        .unwrap()
        .permissions()
        .mode()
        & 0o777;
    let created = std::fs::metadata(dir.path().join("created.md"))
        .unwrap()
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(created, written);
}

#[test]
fn rename_note_moves_across_existing_folders() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("from")).unwrap();
    std::fs::create_dir(dir.path().join("to")).unwrap();
    std::fs::write(dir.path().join("from").join("note.md"), "body").unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    let result = vault.rename_note("from/note.md", "to/renamed.md").unwrap();
    assert_eq!(result.relative_path, "to/renamed.md");
    assert_eq!(result.size, 4);
    assert!(result.mtime_ms > 0.0);
    assert!(!dir.path().join("from").join("note.md").exists());
    assert_eq!(
        std::fs::read_to_string(dir.path().join("to").join("renamed.md")).unwrap(),
        "body"
    );
    let read = vault.read("to/renamed.md").unwrap();
    assert_eq!(result.version, read.version);
}

#[cfg(unix)]
#[test]
fn rename_note_preserves_content_permissions_and_non_utf8_bytes() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("raw.md");
    std::fs::write(&source, [0xff, 0x00, 0xfe]).unwrap();
    std::fs::set_permissions(&source, std::fs::Permissions::from_mode(0o640)).unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    vault.rename_note("raw.md", "moved.md").unwrap();
    let target = dir.path().join("moved.md");
    assert_eq!(std::fs::read(&target).unwrap(), vec![0xff, 0x00, 0xfe]);
    assert_eq!(
        std::fs::metadata(&target).unwrap().permissions().mode() & 0o777,
        0o640
    );
    assert!(!source.exists());
}

#[test]
fn rename_note_target_exists_is_eexist_and_leaves_source() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("a.md"), "source").unwrap();
    std::fs::write(dir.path().join("b.md"), "target").unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    assert_error_code(vault.rename_note("a.md", "b.md").unwrap_err(), &["EEXIST"]);
    assert_eq!(
        std::fs::read_to_string(dir.path().join("a.md")).unwrap(),
        "source"
    );
    assert_eq!(
        std::fs::read_to_string(dir.path().join("b.md")).unwrap(),
        "target"
    );
}

#[test]
fn rename_note_target_directory_is_eexist() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("a.md"), "source").unwrap();
    std::fs::create_dir(dir.path().join("folder.md")).unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    assert_error_code(
        vault.rename_note("a.md", "folder.md").unwrap_err(),
        &["EEXIST"],
    );
    assert!(dir.path().join("a.md").exists());
}

#[test]
fn rename_note_missing_source_is_enoent() {
    let dir = tempfile::tempdir().unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    assert_error_code(
        vault.rename_note("missing.md", "other.md").unwrap_err(),
        &["ENOENT"],
    );
    assert!(!dir.path().join("other.md").exists());
}

#[test]
fn rename_note_directory_source_is_rejected() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("folder.md")).unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    assert_error_code(
        vault.rename_note("folder.md", "other.md").unwrap_err(),
        &["EISDIR", "INVALID_TARGET"],
    );
    assert!(dir.path().join("folder.md").is_dir());
}

#[test]
fn rename_note_validates_both_paths() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("a.md"), "source").unwrap();
    std::fs::write(dir.path().join("a.txt"), "text").unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    assert_error_code(
        vault.rename_note("a.txt", "b.md").unwrap_err(),
        &["NOT_MARKDOWN"],
    );
    assert_error_code(
        vault.rename_note("a.md", "b.txt").unwrap_err(),
        &["NOT_MARKDOWN"],
    );
    assert_error_code(
        vault.rename_note("../a.md", "b.md").unwrap_err(),
        &["SECURITY"],
    );
    assert_error_code(
        vault.rename_note("a.md", "../b.md").unwrap_err(),
        &["SECURITY"],
    );
    assert_error_code(
        vault.rename_note("sub/../a.md", "b.md").unwrap_err(),
        &["SECURITY"],
    );
    assert_error_code(
        vault.rename_note("a.md", "sub/../b.md").unwrap_err(),
        &["SECURITY"],
    );
    assert_error_code(
        vault.rename_note("/tmp/a.md", "b.md").unwrap_err(),
        &["INVALID_PATH"],
    );
    assert_error_code(
        vault.rename_note("a.md", "b\0.md").unwrap_err(),
        &["INVALID_PATH"],
    );
    assert_eq!(
        std::fs::read_to_string(dir.path().join("a.md")).unwrap(),
        "source"
    );
    assert!(!dir.path().join("b.md").exists());
}

#[test]
fn rename_note_to_same_path_is_a_metadata_noop() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("note.md"), "same").unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    let before = vault.read("note.md").unwrap();
    let result = vault.rename_note("note.md", "note.md").unwrap();
    assert_eq!(result.relative_path, "note.md");
    assert_eq!(result.version, before.version);
    assert_eq!(result.size, before.size);
    assert_eq!(
        std::fs::read_to_string(dir.path().join("note.md")).unwrap(),
        "same"
    );
}

#[test]
fn rename_note_same_missing_path_is_enoent() {
    let dir = tempfile::tempdir().unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    assert_error_code(
        vault.rename_note("gone.md", "gone.md").unwrap_err(),
        &["ENOENT"],
    );
}

#[cfg(unix)]
#[test]
fn rename_note_does_not_follow_symlinks() {
    use std::os::unix::fs::symlink;
    let dir = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    std::fs::write(outside.path().join("secret.md"), "secret").unwrap();
    symlink(
        outside.path().join("secret.md"),
        dir.path().join("alias.md"),
    )
    .unwrap();
    std::fs::write(dir.path().join("plain.md"), "plain").unwrap();
    symlink(
        outside.path().join("secret.md"),
        dir.path().join("taken.md"),
    )
    .unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    assert_error_code(
        vault.rename_note("alias.md", "moved.md").unwrap_err(),
        &["SECURITY"],
    );
    assert_error_code(
        vault.rename_note("plain.md", "taken.md").unwrap_err(),
        &["SECURITY"],
    );
    assert!(std::fs::symlink_metadata(dir.path().join("alias.md"))
        .unwrap()
        .file_type()
        .is_symlink());
    assert_eq!(
        std::fs::read_to_string(dir.path().join("plain.md")).unwrap(),
        "plain"
    );
    assert_eq!(
        std::fs::read_to_string(outside.path().join("secret.md")).unwrap(),
        "secret"
    );
    assert!(!dir.path().join("moved.md").exists());
}

#[cfg(unix)]
#[test]
fn rename_note_parent_symlink_escape_is_security_error() {
    use std::os::unix::fs::symlink;
    let dir = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    symlink(outside.path(), dir.path().join("escape")).unwrap();
    std::fs::write(dir.path().join("a.md"), "source").unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    assert_error_code(
        vault.rename_note("a.md", "escape/moved.md").unwrap_err(),
        &["SECURITY"],
    );
    assert!(dir.path().join("a.md").exists());
    assert!(!outside.path().join("moved.md").exists());
}

#[cfg(unix)]
#[test]
fn write_preserves_permissions_and_leaves_no_temp_files() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("n.md");
    std::fs::write(&target, "old").unwrap();
    std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o640)).unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    vault.write("n.md", "new", Default::default()).unwrap();
    assert_eq!(
        std::fs::metadata(target).unwrap().permissions().mode() & 0o777,
        0o640
    );
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
}
