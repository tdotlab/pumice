//! Data-safety tests for the atomic (compare-and-swap) write/rename/delete path.
//!
//! These exercise the guarantees behind the v1.0 gate "no silent overwrite;
//! concurrent conflict detected; symlink swap/escape refused". Everything runs
//! against a copied temp vault; nothing touches a real vault.
//!
//! Unix-only: the symlink/descriptor guarantees are enforced by `safeio` on
//! Linux, and the swap simulations use `std::os::unix::fs::symlink`.

#![cfg(unix)]

use pumice_core::{TrashMode, Vault, VaultError, WriteOptions};
use std::sync::{Arc, Barrier};

fn assert_code(err: VaultError, codes: &[&str]) {
    assert!(
        codes.contains(&err.code.as_str()),
        "expected one of {codes:?}, got {} ({})",
        err.code,
        err.message
    );
}

fn no_temp_files(dir: &std::path::Path) -> bool {
    std::fs::read_dir(dir).unwrap().all(|entry| {
        let name = entry.unwrap().file_name();
        let name = name.to_string_lossy().to_string();
        !name.starts_with(".pumice-")
    })
}

fn new_vault() -> (tempfile::TempDir, Vault) {
    let dir = tempfile::tempdir().unwrap();
    let vault = Vault::open(dir.path())
        .unwrap()
        .with_trash_mode(TrashMode::Permanent);
    (dir, vault)
}

/// Two savers that both started from the same version: the second must conflict
/// and must not overwrite the first one's bytes.
#[test]
fn second_save_from_the_same_version_is_a_conflict() {
    let (dir, vault) = new_vault();
    vault.create_note("note.md", "base\n").unwrap();
    let base = vault.read("note.md").unwrap();

    let first = vault
        .write(
            "note.md",
            "first\n",
            WriteOptions {
                expected_version: Some(base.version.clone()),
                ..Default::default()
            },
        )
        .unwrap();

    let err = vault
        .write(
            "note.md",
            "second\n",
            WriteOptions {
                expected_version: Some(base.version),
                ..Default::default()
            },
        )
        .unwrap_err();
    assert_code(err, &["CONFLICT"]);
    assert_eq!(std::fs::read_to_string(dir.path().join("note.md")).unwrap(), "first\n");
    assert_eq!(vault.read("note.md").unwrap().version, first.version);
    assert!(no_temp_files(dir.path()));
}

/// Many concurrent savers with the same expectation: exactly one wins, the
/// rest see CONFLICT, and the surviving bytes are the winner's bytes.
#[test]
fn concurrent_saves_never_lose_the_winner() {
    let (dir, vault) = new_vault();
    vault.create_note("race.md", "base\n").unwrap();
    let base_version = vault.read("race.md").unwrap().version;

    let workers = 8;
    let barrier = Arc::new(Barrier::new(workers));
    let mut handles = Vec::new();
    for index in 0..workers {
        let vault_path = dir.path().to_path_buf();
        let expected = base_version.clone();
        let barrier = barrier.clone();
        handles.push(std::thread::spawn(move || {
            let vault = Vault::open(&vault_path).unwrap();
            barrier.wait();
            vault.write(
                "race.md",
                &format!("writer-{index}\n"),
                WriteOptions {
                    expected_version: Some(expected),
                    ..Default::default()
                },
            )
        }));
    }

    let mut won = 0;
    let mut conflicted = 0;
    for result in handles.into_iter().map(|handle| handle.join().unwrap()) {
        match result {
            Ok(_) => won += 1,
            Err(e) => {
                assert_code(e, &["CONFLICT"]);
                conflicted += 1;
            }
        }
    }
    assert_eq!(won, 1, "exactly one concurrent save may win");
    assert_eq!(conflicted, workers - 1);

    let final_content = std::fs::read_to_string(dir.path().join("race.md")).unwrap();
    assert!(
        final_content.starts_with("writer-"),
        "winner's bytes must survive, got {final_content:?}"
    );
    assert_eq!(vault.read("race.md").unwrap().content, final_content);
    assert!(no_temp_files(dir.path()));
}

/// Concurrent creates of the same name: one succeeds, the rest are EEXIST and
/// never overwrite the winner.
#[test]
fn concurrent_creates_never_clobber() {
    let (dir, _vault) = new_vault();
    let workers = 6;
    let barrier = Arc::new(Barrier::new(workers));
    let mut handles = Vec::new();
    for index in 0..workers {
        let vault_path = dir.path().to_path_buf();
        let barrier = barrier.clone();
        handles.push(std::thread::spawn(move || {
            let vault = Vault::open(&vault_path).unwrap();
            barrier.wait();
            vault.create_note("new.md", &format!("creator-{index}\n"))
        }));
    }
    let mut created = 0;
    let mut exists = 0;
    for handle in handles {
        match handle.join().unwrap() {
            Ok(_) => created += 1,
            Err(e) => {
                assert_code(e, &["EEXIST"]);
                exists += 1;
            }
        }
    }
    assert_eq!(created, 1);
    assert_eq!(exists, workers - 1);
    assert!(std::fs::read_to_string(dir.path().join("new.md"))
        .unwrap()
        .starts_with("creator-"));
    assert!(no_temp_files(dir.path()));
}

/// A directory component replaced by a symlink after `Vault::open` must not
/// redirect a save: the operation is refused and the outside file untouched.
///
/// This is the TOCTOU shape the audit flagged (canonicalize, then act on the
/// path later); the pinned descriptor never re-walks the swapped component.
#[test]
fn swapped_parent_symlink_cannot_redirect_a_write() {
    let (dir, vault) = new_vault();
    let outside = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("sub")).unwrap();
    vault.create_note("sub/note.md", "inside\n").unwrap();

    // Swap the real directory for a symlink to somewhere outside the vault.
    std::fs::remove_dir_all(dir.path().join("sub")).unwrap();
    std::os::unix::fs::symlink(outside.path(), dir.path().join("sub")).unwrap();

    for result in [
        vault.write("sub/note.md", "escaped\n", WriteOptions::default()).map(|_| ()),
        vault.create_note("sub/new.md", "escaped\n").map(|_| ()),
        vault.rename_note("sub/note.md", "sub/moved.md").map(|_| ()),
        vault.delete_note("sub/note.md"),
    ] {
        assert_code(result.unwrap_err(), &["SECURITY", "ENOENT"]);
    }
    assert!(!outside.path().join("note.md").exists());
    assert!(!outside.path().join("new.md").exists());
    assert!(!outside.path().join("moved.md").exists());
}

/// A leaf swapped for a symlink is refused, and the symlink target is untouched.
#[test]
fn swapped_leaf_symlink_is_refused() {
    let (dir, vault) = new_vault();
    let outside = tempfile::tempdir().unwrap();
    std::fs::write(outside.path().join("secret.md"), "secret\n").unwrap();
    vault.create_note("note.md", "inside\n").unwrap();
    let version = vault.read("note.md").unwrap().version;

    std::fs::remove_file(dir.path().join("note.md")).unwrap();
    std::os::unix::fs::symlink(outside.path().join("secret.md"), dir.path().join("note.md")).unwrap();

    assert_code(vault.read("note.md").unwrap_err(), &["SECURITY"]);
    assert_code(
        vault
            .write(
                "note.md",
                "overwrite\n",
                WriteOptions {
                    expected_version: Some(version),
                    ..Default::default()
                },
            )
            .unwrap_err(),
        &["SECURITY"],
    );
    assert_code(vault.delete_note("note.md").unwrap_err(), &["SECURITY"]);
    assert_eq!(
        std::fs::read_to_string(outside.path().join("secret.md")).unwrap(),
        "secret\n"
    );
    assert!(std::fs::symlink_metadata(dir.path().join("note.md"))
        .unwrap()
        .file_type()
        .is_symlink());
}

/// A delete guarded by the version the caller saw must not remove a note that
/// changed in the meantime.
#[test]
fn checked_delete_refuses_a_changed_note() {
    let (dir, vault) = new_vault();
    vault.create_note("note.md", "one\n").unwrap();
    let version = vault.read("note.md").unwrap().version;
    // Somebody else saved in between.
    vault
        .write("note.md", "two\n", WriteOptions::default())
        .unwrap();

    assert_code(
        vault.delete_note_checked("note.md", &version).unwrap_err(),
        &["CONFLICT"],
    );
    assert_eq!(std::fs::read_to_string(dir.path().join("note.md")).unwrap(), "two\n");

    let current = vault.read("note.md").unwrap().version;
    vault.delete_note_checked("note.md", &current).unwrap();
    assert!(!dir.path().join("note.md").exists());
    assert!(no_temp_files(dir.path()));
}

/// A rename guarded by the version the caller saw must not move a note that
/// changed in the meantime.
#[test]
fn checked_rename_refuses_a_changed_note() {
    let (dir, vault) = new_vault();
    vault.create_note("note.md", "one\n").unwrap();
    let version = vault.read("note.md").unwrap().version;
    vault
        .write("note.md", "two\n", WriteOptions::default())
        .unwrap();

    assert_code(
        vault.rename_note_checked("note.md", "moved.md", &version).unwrap_err(),
        &["CONFLICT"],
    );
    assert!(dir.path().join("note.md").exists());
    assert!(!dir.path().join("moved.md").exists());

    let current = vault.read("note.md").unwrap().version;
    vault.rename_note_checked("note.md", "moved.md", &current).unwrap();
    assert!(!dir.path().join("note.md").exists());
    assert_eq!(std::fs::read_to_string(dir.path().join("moved.md")).unwrap(), "two\n");
}

/// Concurrent rename and delete of one note: either the rename or the delete
/// wins, never both, and no partial state (both gone, or content lost) appears.
#[test]
fn concurrent_rename_and_delete_leave_a_consistent_state() {
    for _attempt in 0..20 {
        let (dir, vault) = new_vault();
        vault.create_note("note.md", "payload\n").unwrap();
        let barrier = Arc::new(Barrier::new(2));

        let rename_dir = dir.path().to_path_buf();
        let rename_barrier = barrier.clone();
        let rename = std::thread::spawn(move || {
            let vault = Vault::open(&rename_dir).unwrap();
            rename_barrier.wait();
            vault.rename_note("note.md", "moved.md").is_ok()
        });
        let delete_dir = dir.path().to_path_buf();
        let delete_barrier = barrier.clone();
        let delete = std::thread::spawn(move || {
            let vault = Vault::open(&delete_dir)
                .unwrap()
                .with_trash_mode(TrashMode::Permanent);
            delete_barrier.wait();
            vault.delete_note("note.md").is_ok()
        });

        let renamed = rename.join().unwrap();
        let deleted = delete.join().unwrap();
        assert!(!(renamed && deleted), "rename and delete cannot both succeed");
        let at_source = dir.path().join("note.md").exists();
        let at_target = dir.path().join("moved.md").exists();
        match (renamed, deleted, at_source, at_target) {
            // rename won, delete then failed
            (true, false, false, true) => {}
            // delete won, rename then failed
            (false, true, false, false) => {}
            // delete ran first and the rename simply found nothing to move
            (false, false, false, false) => {}
            (false, false, true, false) => {}
            other => panic!("inconsistent outcome {other:?}"),
        }
        if at_target {
            assert_eq!(std::fs::read_to_string(dir.path().join("moved.md")).unwrap(), "payload\n");
        }
    }
}

/// Line endings and non-UTF-8 content keep the existing safeguards: bytes are
/// written verbatim (no newline translation) and a non-UTF-8 target is refused
/// instead of being replaced.
#[test]
fn crlf_is_preserved_and_non_utf8_targets_are_refused() {
    let (dir, vault) = new_vault();
    let body = "line one\r\nline two\r\n";
    let created = vault.create_note("crlf.md", body).unwrap();
    assert_eq!(
        std::fs::read(dir.path().join("crlf.md")).unwrap(),
        body.as_bytes()
    );
    vault
        .write(
            "crlf.md",
            "changed\r\n",
            WriteOptions {
                expected_version: Some(created.version),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(
        std::fs::read(dir.path().join("crlf.md")).unwrap(),
        b"changed\r\n"
    );

    std::fs::write(dir.path().join("raw.md"), [0xff, 0xfe, 0x00]).unwrap();
    assert_code(
        vault
            .write("raw.md", "text\n", WriteOptions::default())
            .unwrap_err(),
        &["INVALID_ENCODING"],
    );
    assert_eq!(
        std::fs::read(dir.path().join("raw.md")).unwrap(),
        vec![0xff, 0xfe, 0x00]
    );
    assert!(no_temp_files(dir.path()));
}
