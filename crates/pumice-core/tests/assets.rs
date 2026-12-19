use pumice_core::{Vault, MAX_IMAGE_BYTES};

fn write_image(root: &std::path::Path, relative: &str, bytes: &[u8]) {
    let path = root.join(relative);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, bytes).unwrap();
}

#[test]
fn image_asset_serves_each_supported_format_with_its_content_type() {
    let dir = tempfile::tempdir().unwrap();
    let formats = [
        ("images/a.png", "image/png"),
        ("images/a.jpg", "image/jpeg"),
        ("images/a.jpeg", "image/jpeg"),
        ("images/a.gif", "image/gif"),
        ("images/a.webp", "image/webp"),
        ("images/a.avif", "image/avif"),
        ("images/a.bmp", "image/bmp"),
        ("images/a.ico", "image/x-icon"),
    ];
    for (relative, _) in formats {
        write_image(dir.path(), relative, b"image-bytes");
    }
    let vault = Vault::open(dir.path()).unwrap();
    for (relative, mime) in formats {
        let asset = vault.read_image(relative).unwrap();
        assert_eq!(asset.relative_path, relative);
        assert_eq!(asset.mime, mime, "{relative}");
        assert_eq!(asset.bytes, b"image-bytes");
    }
}

#[test]
fn image_asset_accepts_spaces_unicode_and_case_insensitive_extensions() {
    let dir = tempfile::tempdir().unwrap();
    write_image(dir.path(), "images/a picture.png", b"space");
    write_image(dir.path(), "images/日本.png", b"unicode");
    write_image(dir.path(), "images/UPPER.PNG", b"upper");
    let vault = Vault::open(dir.path()).unwrap();
    assert_eq!(
        vault.read_image("images/a picture.png").unwrap().bytes,
        b"space"
    );
    assert_eq!(vault.read_image("images/日本.png").unwrap().bytes, b"unicode");
    assert_eq!(vault.read_image("images/UPPER.PNG").unwrap().mime, "image/png");
    // `..` inside the vault normalises to an ordinary path.
    assert_eq!(
        vault.read_image("notes/../images/日本.png").unwrap().relative_path,
        "images/日本.png"
    );
}

#[test]
fn image_asset_rejects_non_images_traversal_absolute_and_missing_paths() {
    let dir = tempfile::tempdir().unwrap();
    write_image(dir.path(), "images/a.png", b"png");
    std::fs::write(dir.path().join("notes.md"), "note").unwrap();
    std::fs::write(dir.path().join("images/script.txt"), "text").unwrap();
    std::fs::write(dir.path().join("images/vector.svg"), "<svg/>").unwrap();
    let vault = Vault::open(dir.path()).unwrap();

    assert_eq!(vault.read_image("notes.md").unwrap_err().code, "NOT_IMAGE");
    assert_eq!(
        vault.read_image("images/script.txt").unwrap_err().code,
        "NOT_IMAGE"
    );
    assert_eq!(
        vault.read_image("images/vector.svg").unwrap_err().code,
        "NOT_IMAGE"
    );
    assert_eq!(
        vault.read_image("../outside.png").unwrap_err().code,
        "SECURITY"
    );
    assert_eq!(
        vault.read_image("images/../../outside.png").unwrap_err().code,
        "SECURITY"
    );
    assert_eq!(
        vault.read_image("/etc/passwd.png").unwrap_err().code,
        "INVALID_PATH"
    );
    assert_eq!(
        vault.read_image(r"\etc\passwd.png").unwrap_err().code,
        "INVALID_PATH"
    );
    assert_eq!(
        vault.read_image(r"\\server\share\x.png").unwrap_err().code,
        "INVALID_PATH"
    );
    assert_eq!(
        vault.read_image("C:foo.png").unwrap_err().code,
        "INVALID_PATH"
    );
    assert_eq!(
        vault.read_image("images/missing.png").unwrap_err().code,
        "ENOENT"
    );
    assert_eq!(vault.read_image("").unwrap_err().code, "INVALID_PATH");
    assert_eq!(vault.read_image(".").unwrap_err().code, "SECURITY");
}

#[test]
fn image_asset_refuses_files_over_the_size_ceiling_before_reading_them() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("images")).unwrap();
    let huge = dir.path().join("images/huge.png");
    let file = std::fs::File::create(&huge).unwrap();
    file.set_len(MAX_IMAGE_BYTES + 1).unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    assert_eq!(
        vault.read_image("images/huge.png").unwrap_err().code,
        "TOO_LARGE"
    );
}

#[cfg(unix)]
#[test]
fn image_asset_rejects_symlink_leaves_and_symlinked_directories_that_escape() {
    use std::os::unix::fs::symlink;
    let outside = tempfile::tempdir().unwrap();
    std::fs::write(outside.path().join("secret.png"), b"secret").unwrap();
    let dir = tempfile::tempdir().unwrap();
    write_image(dir.path(), "real.png", b"real");
    std::fs::create_dir(dir.path().join("images")).unwrap();

    symlink(dir.path().join("real.png"), dir.path().join("images/internal.png")).unwrap();
    symlink(
        outside.path().join("secret.png"),
        dir.path().join("images/escape.png"),
    )
    .unwrap();
    symlink(outside.path(), dir.path().join("images/linked-dir")).unwrap();

    let vault = Vault::open(dir.path()).unwrap();
    assert_eq!(
        vault.read_image("images/internal.png").unwrap_err().code,
        "SECURITY",
        "a symlink leaf is refused even when it points inside the vault"
    );
    assert_eq!(
        vault.read_image("images/escape.png").unwrap_err().code,
        "SECURITY"
    );
    assert_eq!(
        vault
            .read_image("images/linked-dir/secret.png")
            .unwrap_err()
            .code,
        "SECURITY"
    );
}

#[cfg(windows)]
#[test]
fn windows_rejects_ntfs_reserved_names_and_handles_case_only_renames() {
    let dir = tempfile::tempdir().unwrap();
    let vault = Vault::open(dir.path()).unwrap();

    for bad_note in [
        "Repair intake: what to record.md",
        "bad<name>.md",
        "CON.md",
        "nul.markdown",
        "LPT1.md",
        "bad*char.md",
        "bad|char.md",
        "bad?char.md",
        r"sub\note.md",
        "trailing.md ",
        "trailing.",
    ] {
        assert_eq!(
            vault.create_note(bad_note, "x").unwrap_err().code,
            "INVALID_PATH",
            "create_note({bad_note:?})"
        );
    }
    for bad_folder in ["CON", "com1", "aux", "a:b", "trailing ", "trailing.", r"a\b"] {
        assert_eq!(
            vault.create_folder(bad_folder).unwrap_err().code,
            "INVALID_PATH",
            "create_folder({bad_folder:?})"
        );
    }

    // Case-only note rename works on NTFS instead of failing with EEXIST.
    vault.create_note("foo.md", "hello").unwrap();
    assert_eq!(
        vault.rename_note("foo.md", "CON.md").unwrap_err().code,
        "INVALID_PATH"
    );
    let renamed = vault.rename_note("foo.md", "Foo.md").unwrap();
    assert_eq!(renamed.relative_path, "Foo.md");
    let listed = vault.list(Default::default()).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].relative_path, "Foo.md");
    assert_eq!(vault.read("Foo.md").unwrap().content, "hello");

    // Case-only folder rename works on NTFS instead of failing with EEXIST.
    vault.create_folder("notes").unwrap();
    let renamed_dir = vault.rename_folder("notes", "Notes").unwrap();
    assert_eq!(renamed_dir.relative_path, "Notes");
    let actual_names: Vec<String> = std::fs::read_dir(dir.path())
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert!(actual_names.contains(&"Notes".to_string()), "{actual_names:?}");

    // Reserved names with trailing spaces before a dot are rejected too.
    assert_eq!(
        vault.create_note("CON .md", "x").unwrap_err().code,
        "INVALID_PATH"
    );
}

#[test]
fn save_attachment_allowlist_and_collision_suffix() {
    let dir = tempfile::tempdir().unwrap();
    let vault = Vault::open(dir.path()).unwrap();

    let first = vault
        .save_attachment("attachments", "diagram.png", b"png-1")
        .unwrap();
    assert_eq!(first, "attachments/diagram.png");
    let second = vault
        .save_attachment("attachments", "diagram.png", b"png-2")
        .unwrap();
    assert_eq!(second, "attachments/diagram 1.png");
    let pdf = vault
        .save_attachment("attachments", "spec.pdf", b"%PDF-1.4")
        .unwrap();
    assert_eq!(pdf, "attachments/spec.pdf");

    assert_eq!(
        vault
            .save_attachment("attachments", "evil.svg", b"<svg/>")
            .unwrap_err()
            .code,
        "NOT_ALLOWED"
    );
    assert_eq!(
        vault
            .save_attachment("attachments", "../escape.png", b"x")
            .unwrap_err()
            .code,
        "INVALID_PATH"
    );
    assert_eq!(
        vault
            .save_attachment("../outside", "x.png", b"x")
            .unwrap_err()
            .code,
        "SECURITY"
    );
}

#[cfg(windows)]
#[test]
fn windows_rejects_ntfs_directory_junction_reparse_points() {
    let outside = tempfile::tempdir().unwrap();
    std::fs::write(outside.path().join("secret.md"), "secret").unwrap();
    std::fs::write(outside.path().join("secret.png"), b"secret").unwrap();

    let dir = tempfile::tempdir().unwrap();
    let junction = dir.path().join("junc");
    let status = std::process::Command::new("cmd")
        .args([
            "/C",
            "mklink",
            "/J",
            &junction.to_string_lossy(),
            &outside.path().to_string_lossy(),
        ])
        .status()
        .expect("run cmd mklink /J");
    assert!(status.success(), "mklink /J failed: {status}");

    let vault = Vault::open(dir.path())
        .unwrap()
        .with_trash_mode(pumice_core::TrashMode::Permanent);
    // Listing skips the junction completely.
    assert!(vault.list(Default::default()).unwrap().is_empty());
    // Every read/write/create/rename/delete/image operation rejects it with SECURITY.
    assert_eq!(vault.read("junc/secret.md").unwrap_err().code, "SECURITY");
    assert_eq!(
        vault
            .write("junc/new.md", "oops", Default::default())
            .unwrap_err()
            .code,
        "SECURITY"
    );
    assert_eq!(
        vault.create_folder("junc/sub").unwrap_err().code,
        "SECURITY"
    );
    assert_eq!(
        vault.delete_folder("junc", true).unwrap_err().code,
        "SECURITY"
    );
    assert_eq!(
        vault.delete_note("junc/secret.md").unwrap_err().code,
        "SECURITY"
    );
    assert_eq!(
        vault.read_image("junc/secret.png").unwrap_err().code,
        "SECURITY"
    );
    assert_eq!(
        std::fs::read_to_string(outside.path().join("secret.md")).unwrap(),
        "secret"
    );

    // Cleanly remove the junction link without deleting `outside`.
    std::fs::remove_dir(&junction).unwrap();
}
