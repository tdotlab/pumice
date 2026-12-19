//! Raster image asset reading for the local preview protocol.
//!
//! SVG is deliberately absent from the allowlist: it can carry script and is
//! not needed for v1 previews.

use crate::error::{error, VaultError};
use crate::vault::Vault;

/// Largest image the preview route will serve. Large enough for ordinary
/// screenshots, small enough that a hostile vault cannot exhaust memory.
pub const MAX_IMAGE_BYTES: u64 = 25 * 1024 * 1024;

/// A raster image read from inside the vault.
#[derive(Debug)]
pub struct ImageAsset {
    pub relative_path: String,
    pub mime: &'static str,
    pub bytes: Vec<u8>,
}

/// Content types the shell is willing to serve for preview images. Keep this
/// list in sync with the formats the renderer can display in the webview.
fn image_mime(extension: &str) -> Option<&'static str> {
    match extension.to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "avif" => Some("image/avif"),
        "bmp" => Some("image/bmp"),
        "ico" => Some("image/x-icon"),
        _ => None,
    }
}

fn not_image(api: &str) -> VaultError {
    let mut e = error("NOT_IMAGE", Some(api));
    e.message = "Only raster image files can be previewed".into();
    e
}

impl Vault {
    /// Largest image the preview route will serve (alias of [`MAX_IMAGE_BYTES`]).
    pub const MAX_IMAGE_BYTES: u64 = MAX_IMAGE_BYTES;

    /// Read one raster image below the vault root.
    ///
    /// Applies the same lexical, containment, and symlink-escape checks as note
    /// reads (using pinned descriptors on Linux). Backslash-rooted and
    /// Windows drive-prefixed paths are rejected cross-platform.
    pub fn read_image(&self, path: &str) -> Result<ImageAsset, VaultError> {
        if path.starts_with('\\') || crate::vault::has_windows_drive_prefix(path) {
            return Err(error("INVALID_PATH", Some(path)));
        }
        let (relative, api) = self.normalize_relative(path)?;
        let mime = relative
            .extension()
            .and_then(|e| e.to_str())
            .and_then(image_mime)
            .ok_or_else(|| not_image(&api))?;
        #[cfg(target_os = "linux")]
        let bytes = self.read_image_pinned(&relative, &api)?;
        #[cfg(not(target_os = "linux"))]
        let bytes = {
            let target = self.root.join(&relative);
            let (bytes, _) = self.existing_with_limit(&target, &api, Some(Self::MAX_IMAGE_BYTES))?;
            bytes
        };
        Ok(ImageAsset {
            relative_path: api,
            mime,
            bytes,
        })
    }

    #[cfg(target_os = "linux")]
    fn read_image_pinned(&self, relative: &std::path::Path, api: &str) -> Result<Vec<u8>, VaultError> {
        use crate::error::ioe;
        use crate::safeio;
        use std::io::Read;

        let parent = relative.parent().unwrap_or_else(|| std::path::Path::new(""));
        let name = relative
            .file_name()
            .ok_or_else(|| error("SECURITY", Some(api)))?;
        let dir = self
            .root_dir
            .resolve_dir(parent)
            .map_err(|e| ioe(e, Some(api)))?;
        let mut file = dir.open_file(name).map_err(|e| ioe(e, Some(api)))?;
        let st = safeio::fstat(&file).map_err(|e| ioe(e, Some(api)))?;
        if safeio::is_dir(&st) {
            return Err(error("EISDIR", Some(api)));
        }
        if !safeio::is_file(&st) {
            return Err(error("INVALID_TARGET", Some(api)));
        }
        if st.st_size.max(0) as u64 > Self::MAX_IMAGE_BYTES {
            return Err(error("TOO_LARGE", Some(api)));
        }
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)
            .map_err(|e| ioe(e, Some(api)))?;
        Ok(bytes)
    }
}
