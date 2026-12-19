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
fn create_folder_creates_nested_directory_and_returns_path() {
    let dir = tempfile::tempdir().unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    let created = vault.create_folder("notes").unwrap();
    assert_eq!(created.relative_path, "notes");
    assert!(dir.path().join("notes").is_dir());

    let nested = vault.create_folder("notes/daily").unwrap();
    assert_eq!(nested.relative_path, "notes/daily");
    assert!(dir.path().join("notes/daily").is_dir());
}

#[test]
fn create_folder_accepts_hidden_whitespace_and_unicode_names() {
    let dir = tempfile::tempdir().unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    #[cfg(unix)]
    let names = [".hidden", " two words ", "Ünïcode", "trailing."];
    #[cfg(not(unix))]
    let names = [".hidden", " two words", "Ünïcode"];
    for name in names {
        let created = vault.create_folder(name).unwrap();
        assert_eq!(created.relative_path, name);
        assert!(dir.path().join(name).is_dir(), "{name}");
    }
    #[cfg(windows)]
    for bad in [" two words ", "trailing."] {
        assert_error_code(vault.create_folder(bad).unwrap_err(), &["INVALID_PATH"]);
    }
}

#[test]
fn create_folder_refuses_root_and_unsafe_paths() {
    let dir = tempfile::tempdir().unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    assert_error_code(vault.create_folder("").unwrap_err(), &["INVALID_PATH"]);
    for path in [".", "./", "a/..", "..", "../outside"] {
        assert_error_code(vault.create_folder(path).unwrap_err(), &["SECURITY"]);
    }
    assert_error_code(
        vault.create_folder("/tmp/outside").unwrap_err(),
        &["INVALID_PATH"],
    );
    assert_error_code(
        vault.create_folder("bad\0name").unwrap_err(),
        &["INVALID_PATH"],
    );
    assert!(!dir.path().join("outside").exists());
}

#[test]
fn create_folder_requires_existing_parent_and_refuses_clobber() {
    let dir = tempfile::tempdir().unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    assert_error_code(
        vault.create_folder("missing/child").unwrap_err(),
        &["ENOENT"],
    );
    assert!(!dir.path().join("missing").exists());

    std::fs::write(dir.path().join("taken"), "x").unwrap();
    assert_error_code(vault.create_folder("taken").unwrap_err(), &["EEXIST"]);
    std::fs::create_dir(dir.path().join("existing")).unwrap();
    assert_error_code(vault.create_folder("existing").unwrap_err(), &["EEXIST"]);
}

#[cfg(unix)]
#[test]
fn create_folder_refuses_symlink_target_and_parent_escape() {
    use std::os::unix::fs::symlink;
    let dir = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    symlink(outside.path(), dir.path().join("escape")).unwrap();
    let vault = Vault::open(dir.path()).unwrap();

    assert_error_code(vault.create_folder("escape").unwrap_err(), &["SECURITY"]);
    assert_error_code(
        vault.create_folder("escape/child").unwrap_err(),
        &["SECURITY"],
    );
    assert!(!outside.path().join("child").exists());
}

#[test]
fn rename_folder_moves_contents_without_clobbering() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("old")).unwrap();
    std::fs::write(dir.path().join("old/note.md"), "body").unwrap();
    let vault = Vault::open(dir.path()).unwrap();

    let renamed = vault.rename_folder("old", "new").unwrap();
    assert_eq!(renamed.relative_path, "new");
    assert!(!dir.path().join("old").exists());
    assert_eq!(
        std::fs::read_to_string(dir.path().join("new/note.md")).unwrap(),
        "body"
    );

    std::fs::create_dir(dir.path().join("taken")).unwrap();
    assert_error_code(
        vault.rename_folder("new", "taken").unwrap_err(),
        &["EEXIST"],
    );
    assert!(dir.path().join("new/note.md").exists());
}

#[cfg(unix)]
#[test]
fn rename_folder_preserves_directory_permissions() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("locked");
    std::fs::create_dir(&source).unwrap();
    std::fs::set_permissions(&source, std::fs::Permissions::from_mode(0o750)).unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    vault.rename_folder("locked", "renamed").unwrap();
    let mode = std::fs::metadata(dir.path().join("renamed"))
        .unwrap()
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(mode, 0o750);
}

#[test]
fn rename_folder_refuses_into_itself_and_missing_parents() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("tree/child")).unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    assert_error_code(
        vault.rename_folder("tree", "tree/child/moved").unwrap_err(),
        &["INVALID_TARGET"],
    );
    assert_error_code(
        vault.rename_folder("tree", "missing/moved").unwrap_err(),
        &["ENOENT"],
    );
    assert!(dir.path().join("tree/child").is_dir());
}

#[test]
fn rename_folder_validates_both_paths_and_types() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("file.md"), "x").unwrap();
    std::fs::create_dir(dir.path().join("folder")).unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    assert_error_code(
        vault.rename_folder("missing", "other").unwrap_err(),
        &["ENOENT"],
    );
    assert_error_code(
        vault.rename_folder("file.md", "other").unwrap_err(),
        &["ENOTDIR"],
    );
    assert_error_code(
        vault.rename_folder("../folder", "other").unwrap_err(),
        &["SECURITY"],
    );
    assert_error_code(
        vault.rename_folder("folder", "a/../other").unwrap_err(),
        &["SECURITY"],
    );
    assert_error_code(
        vault.rename_folder("/tmp/folder", "other").unwrap_err(),
        &["INVALID_PATH"],
    );
    assert!(dir.path().join("folder").is_dir());
}

#[cfg(unix)]
#[test]
fn rename_folder_refuses_symlinks_everywhere() {
    use std::os::unix::fs::symlink;
    let dir = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("real")).unwrap();
    symlink(outside.path(), dir.path().join("source-link")).unwrap();
    symlink(outside.path(), dir.path().join("target-link")).unwrap();
    symlink(outside.path(), dir.path().join("escape")).unwrap();
    let vault = Vault::open(dir.path()).unwrap();

    assert_error_code(
        vault.rename_folder("source-link", "moved").unwrap_err(),
        &["SECURITY"],
    );
    assert_error_code(
        vault.rename_folder("real", "target-link").unwrap_err(),
        &["SECURITY"],
    );
    assert_error_code(
        vault.rename_folder("real", "escape/moved").unwrap_err(),
        &["SECURITY"],
    );
    assert!(dir.path().join("real").is_dir());
    assert!(!outside.path().join("moved").exists());
}

#[test]
fn delete_folder_requires_empty_directory_unless_recursive() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("empty")).unwrap();
    std::fs::create_dir_all(dir.path().join("busy/nested")).unwrap();
    std::fs::write(dir.path().join("busy/nested/note.md"), "x").unwrap();
    let vault = Vault::open(dir.path())
        .unwrap()
        .with_trash_mode(TrashMode::VaultTrash);

    vault.delete_folder("empty", false).unwrap();
    assert!(!dir.path().join("empty").exists());
    assert!(dir.path().join(".trash/empty").is_dir());

    assert_error_code(
        vault.delete_folder("busy", false).unwrap_err(),
        &["ENOTEMPTY"],
    );
    assert!(dir.path().join("busy/nested/note.md").exists());

    std::fs::write(dir.path().join("file.md"), "x").unwrap();
    assert_error_code(
        vault.delete_folder("file.md", true).unwrap_err(),
        &["ENOTDIR"],
    );
    assert_error_code(
        vault.delete_folder("missing", true).unwrap_err(),
        &["ENOENT"],
    );
}

#[test]
fn delete_folder_recursive_removes_whole_tree() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("tree/a/b")).unwrap();
    std::fs::write(dir.path().join("tree/a/b/deep.md"), "x").unwrap();
    std::fs::write(dir.path().join("tree/root.md"), "x").unwrap();
    let vault = Vault::open(dir.path())
        .unwrap()
        .with_trash_mode(TrashMode::Permanent);
    vault.delete_folder("tree", true).unwrap();
    assert!(!dir.path().join("tree").exists());
    assert!(vault.list(Default::default()).unwrap().is_empty());
}

#[test]
fn delete_folder_refuses_root_and_unsafe_paths() {
    let dir = tempfile::tempdir().unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    assert_error_code(
        vault.delete_folder("", true).unwrap_err(),
        &["INVALID_PATH"],
    );
    for path in [".", "./", "..", "../outside", "a/.."] {
        assert_error_code(vault.delete_folder(path, true).unwrap_err(), &["SECURITY"]);
    }
    assert_error_code(
        vault.delete_folder("/tmp", true).unwrap_err(),
        &["INVALID_PATH"],
    );
}

#[cfg(unix)]
#[test]
fn delete_folder_unlinks_symlinks_without_following_them() {
    use std::os::unix::fs::symlink;
    let dir = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    std::fs::write(outside.path().join("secret.md"), "secret").unwrap();
    std::fs::create_dir_all(dir.path().join("box")).unwrap();
    symlink(outside.path(), dir.path().join("box/escape")).unwrap();
    symlink(
        outside.path().join("secret.md"),
        dir.path().join("box/secret-link.md"),
    )
    .unwrap();
    symlink(outside.path(), dir.path().join("top-link")).unwrap();
    let vault = Vault::open(dir.path())
        .unwrap()
        .with_trash_mode(TrashMode::Permanent);

    assert_error_code(
        vault.delete_folder("top-link", true).unwrap_err(),
        &["SECURITY"],
    );
    assert!(dir.path().join("top-link").exists());

    vault.delete_folder("box", true).unwrap();
    assert!(!dir.path().join("box").exists());
    assert_eq!(
        std::fs::read_to_string(outside.path().join("secret.md")).unwrap(),
        "secret"
    );
}
