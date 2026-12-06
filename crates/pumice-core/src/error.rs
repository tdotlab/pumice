//! Error type shared by every vault operation.
//!
//! Codes are stable, machine-readable identifiers consumed by the UI and the
//! Tauri bridge. They are intentionally coarse: callers branch on the code,
//! not on the human-readable message (which comes from the OS).

use serde::Serialize;

/// A failed vault operation.
///
/// `code` is the stable identifier (`ENOENT`, `EEXIST`, `SECURITY`, ...),
/// `message` is the underlying OS error or a short explanation, and the
/// optional fields carry the conflicting versions/mtimes for `CONFLICT`
/// responses.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultError {
    pub code: String,
    pub message: String,
    pub path: Option<String>,
    pub reason: Option<String>,
    pub expected_version: Option<String>,
    pub actual_version: Option<String>,
    pub expected_mtime_ms: Option<f64>,
    pub actual_mtime_ms: Option<f64>,
}

impl std::fmt::Display for VaultError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for VaultError {}

/// Builds a bare error with `code` used as the message.
pub(crate) fn error(code: &str, path: Option<&str>) -> VaultError {
    VaultError {
        code: code.into(),
        message: code.into(),
        path: path.map(str::to_owned),
        reason: None,
        expected_version: None,
        actual_version: None,
        expected_mtime_ms: None,
        actual_mtime_ms: None,
    }
}

/// Maps an I/O failure to a stable vault error code.
pub(crate) fn ioe(e: std::io::Error, path: Option<&str>) -> VaultError {
    use std::io::ErrorKind;
    #[cfg(unix)]
    let symlink_loop = e.raw_os_error() == Some(libc::ELOOP);
    #[cfg(not(unix))]
    let symlink_loop = false;
    let code = if symlink_loop {
        "SECURITY"
    } else {
        match e.kind() {
            ErrorKind::NotFound | ErrorKind::NotADirectory => "ENOENT",
            ErrorKind::PermissionDenied => "EACCES",
            ErrorKind::IsADirectory => "EISDIR",
            ErrorKind::DirectoryNotEmpty => "ENOTEMPTY",
            ErrorKind::AlreadyExists => "EEXIST",
            _ => "VAULT_ERROR",
        }
    };
    let mut err = error(code, path);
    err.message = e.to_string();
    err
}

#[cfg(test)]
mod io_error_tests {
    use super::ioe;
    use std::io::{Error, ErrorKind};

    #[test]
    fn maps_portable_error_kinds_without_raw_os_codes() {
        for (kind, code) in [
            (ErrorKind::NotFound, "ENOENT"),
            (ErrorKind::NotADirectory, "ENOENT"),
            (ErrorKind::PermissionDenied, "EACCES"),
            (ErrorKind::IsADirectory, "EISDIR"),
            (ErrorKind::DirectoryNotEmpty, "ENOTEMPTY"),
            (ErrorKind::AlreadyExists, "EEXIST"),
            (ErrorKind::Other, "VAULT_ERROR"),
        ] {
            assert_eq!(
                ioe(Error::from(kind), Some("note.md")).code,
                code,
                "{kind:?}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn unix_symlink_loop_is_security_error() {
        assert_eq!(
            ioe(Error::from_raw_os_error(libc::ELOOP), None).code,
            "SECURITY"
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_error_codes_are_not_interpreted_as_unix_errno() {
        for (raw, code) in [
            (2, "ENOENT"),
            (3, "ENOENT"),
            (5, "EACCES"),
            (21, "VAULT_ERROR"),
        ] {
            assert_eq!(ioe(Error::from_raw_os_error(raw), None).code, code, "{raw}");
        }
    }
}
