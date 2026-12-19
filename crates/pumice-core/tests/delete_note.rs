use pumice_core::{TrashMode, Vault};

fn assert_error_code(err: pumice_core::VaultError, codes: &[&str]) {
    assert!(
        codes.contains(&err.code.as_str()),
        "expected one of {codes:?}, got {} ({})",
        err.code,
        err.message
    );
}

#[test]
fn delete_note_removes_only_the_target_file() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("notes")).unwrap();
    std::fs::write(dir.path().join("notes/a.md"), "a").unwrap();
    std::fs::write(dir.path().join("notes/b.md"), "b").unwrap();
    let vault = Vault::open(dir.path())
        .unwrap()
        .with_trash_mode(TrashMode::VaultTrash);
    vault.delete_note("notes/a.md").unwrap();
    assert!(!dir.path().join("notes/a.md").exists());
    assert!(dir.path().join(".trash/a.md").exists());
    assert_eq!(
        std::fs::read_to_string(dir.path().join("notes/b.md")).unwrap(),
        "b"
    );
    assert!(vault.read("notes/a.md").is_err());
    let _ = vault.list(Default::default()).unwrap();
}

#[test]
fn delete_note_reports_missing_files_and_directories() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("folder.md")).unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    assert_error_code(vault.delete_note("missing.md").unwrap_err(), &["ENOENT"]);
    assert_error_code(vault.delete_note("folder.md").unwrap_err(), &["EISDIR"]);
    assert!(dir.path().join("folder.md").is_dir());
}

#[test]
fn delete_note_validates_paths_and_markdown_extension() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("a.txt"), "x").unwrap();
    std::fs::write(dir.path().join("a.md"), "x").unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    assert_error_code(vault.delete_note("../a.md").unwrap_err(), &["SECURITY"]);
    assert_error_code(vault.delete_note("sub/../a.md").unwrap_err(), &["SECURITY"]);
    assert_error_code(
        vault.delete_note("/tmp/a.md").unwrap_err(),
        &["INVALID_PATH"],
    );
    assert_error_code(vault.delete_note("").unwrap_err(), &["INVALID_PATH"]);
    assert_error_code(
        vault.delete_note("bad\0path.md").unwrap_err(),
        &["INVALID_PATH"],
    );
    assert_error_code(vault.delete_note("a.txt").unwrap_err(), &["NOT_MARKDOWN"]);
    assert!(dir.path().join("a.md").exists());
}

#[cfg(unix)]
#[test]
fn delete_note_refuses_symlink_target_without_touching_outside() {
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
    assert_error_code(vault.delete_note("alias.md").unwrap_err(), &["SECURITY"]);
    assert_eq!(
        std::fs::read_to_string(outside.path().join("secret.md")).unwrap(),
        "secret"
    );
    assert!(std::fs::symlink_metadata(dir.path().join("alias.md"))
        .unwrap()
        .file_type()
        .is_symlink());
}

#[cfg(unix)]
#[test]
fn delete_note_refuses_symlinked_parent_escape() {
    use std::os::unix::fs::symlink;
    let dir = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    std::fs::write(outside.path().join("note.md"), "outside").unwrap();
    symlink(outside.path(), dir.path().join("escape")).unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    assert_error_code(
        vault.delete_note("escape/note.md").unwrap_err(),
        &["SECURITY"],
    );
    assert_eq!(
        std::fs::read_to_string(outside.path().join("note.md")).unwrap(),
        "outside"
    );
}

#[test]
fn delete_note_handles_hidden_whitespace_unicode_and_non_utf8_content() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join(".hidden.md"), "x").unwrap();
    std::fs::write(dir.path().join(" a.md"), "space").unwrap();
    std::fs::write(dir.path().join("a.md"), "plain").unwrap();
    std::fs::write(dir.path().join("Ünïcode.md"), "u").unwrap();
    std::fs::write(dir.path().join("raw.md"), [0xff, 0xfe]).unwrap();
    #[cfg(unix)]
    {
        std::fs::write(dir.path().join("CASE.md"), "upper").unwrap();
        std::fs::write(dir.path().join("case.md"), "lower").unwrap();
    }
    let vault = Vault::open(dir.path())
        .unwrap()
        .with_trash_mode(TrashMode::Permanent);
    vault.delete_note(".hidden.md").unwrap();
    vault.delete_note(" a.md").unwrap();
    vault.delete_note("Ünïcode.md").unwrap();
    vault.delete_note("raw.md").unwrap();
    #[cfg(unix)]
    vault.delete_note("CASE.md").unwrap();

    assert!(!dir.path().join(".hidden.md").exists());
    assert!(!dir.path().join(" a.md").exists());
    assert_eq!(
        std::fs::read_to_string(dir.path().join("a.md")).unwrap(),
        "plain"
    );
    assert!(!dir.path().join("Ünïcode.md").exists());
    assert!(!dir.path().join("raw.md").exists());
    #[cfg(unix)]
    {
        assert!(dir.path().join("case.md").exists());
        assert!(!dir.path().join("CASE.md").exists());
    }
}

#[cfg(unix)]
#[test]
fn delete_note_does_not_require_read_permission_on_the_file() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("locked.md");
    std::fs::write(&path, "secret").unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o000)).unwrap();
    let vault = Vault::open(dir.path())
        .unwrap()
        .with_trash_mode(TrashMode::Permanent);
    vault.delete_note("locked.md").unwrap();
    assert!(!path.exists());
}

#[cfg(unix)]
#[test]
fn delete_note_reports_eacces_when_directory_is_read_only() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let notes = dir.path().join("notes");
    std::fs::create_dir(&notes).unwrap();
    std::fs::write(notes.join("a.md"), "x").unwrap();
    std::fs::set_permissions(&notes, std::fs::Permissions::from_mode(0o555)).unwrap();
    let vault = Vault::open(dir.path())
        .unwrap()
        .with_trash_mode(TrashMode::Permanent);
    let result = vault.delete_note("notes/a.md");
    // Running as root bypasses permission checks; only assert when the test
    // process is unprivileged enough to see EACCES.
    if unsafe { libc::geteuid() } != 0 {
        assert_error_code(result.unwrap_err(), &["EACCES"]);
        assert!(notes.join("a.md").exists());
    } else {
        let _ = result;
    }
    std::fs::set_permissions(&notes, std::fs::Permissions::from_mode(0o755)).unwrap();
}
