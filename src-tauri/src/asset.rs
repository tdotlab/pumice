//! Narrow local-image route for the Markdown preview.
//!
//! The preview can only ever point an `<img>` at a vault-relative path. This
//! module turns such a path into a custom-protocol request
//! (`pumice-image://localhost/<path>`, or the platform's `http://` form), then
//! answers it from the *currently open* vault. Nothing outside the vault is
//! reachable, only raster image extensions are served, and the response is
//! marked `nosniff` so a mislabelled file cannot be interpreted as markup or
//! script.

use crate::adapter::Session;
use pumice_core::ImageAsset;
use tauri::http::{header, Request, Response, StatusCode};

/// Must match the scheme in `tauri.conf.json`'s `img-src` and the frontend's
/// asset URL builder.
pub const SCHEME: &str = "pumice-image";

/// Decode a percent-encoded protocol path into a vault-relative path.
///
/// `convertFileSrc` percent-encodes the whole path (including `/`), while a
/// hand-built URL may leave separators readable; both decode here. A malformed
/// escape is rejected rather than guessed at.
pub fn decode_path(uri_path: &str) -> Option<String> {
    let encoded = uri_path.strip_prefix('/')?;
    if encoded.is_empty() {
        return None;
    }
    let bytes = encoded.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let high = hex_value(bytes[i + 1])?;
            let low = hex_value(bytes[i + 2])?;
            decoded.push((high << 4) | low);
            i += 3;
        } else {
            decoded.push(bytes[i]);
            i += 1;
        }
    }
    let text = String::from_utf8(decoded).ok()?;
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn status_for(code: &str) -> StatusCode {
    match code {
        "ENOENT" | "NO_VAULT" | "EISDIR" => StatusCode::NOT_FOUND,
        "SECURITY" | "EACCES" => StatusCode::FORBIDDEN,
        "INVALID_PATH" | "INVALID_TARGET" => StatusCode::BAD_REQUEST,
        "NOT_IMAGE" => StatusCode::UNSUPPORTED_MEDIA_TYPE,
        "TOO_LARGE" => StatusCode::PAYLOAD_TOO_LARGE,
        _ => StatusCode::INTERNAL_SERVER_ERROR,
    }
}

fn error_response(status: StatusCode, code: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .body(code.as_bytes().to_vec())
        .expect("static error response is valid")
}

fn image_response(asset: ImageAsset) -> Response<Vec<u8>> {
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, asset.mime)
        .header(header::CONTENT_LENGTH, asset.bytes.len().to_string())
        .header(header::CACHE_CONTROL, "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .body(asset.bytes)
        .expect("validated image response is valid")
}

/// Build the response for one protocol request against the open vault.
pub fn respond(session: &Session, request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let Some(path) = decode_path(request.uri().path()) else {
        return error_response(StatusCode::BAD_REQUEST, "INVALID_PATH");
    };
    match session.image(&path) {
        Ok(asset) => image_response(asset),
        Err(error) => error_response(status_for(&error.code), &error.code),
    }
}

/// Tauri protocol handler. Kept thin so the response logic above is testable
/// without a running webview.
pub fn handle<R: tauri::Runtime>(
    ctx: tauri::UriSchemeContext<'_, R>,
    request: Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    use tauri::Manager;
    let session = ctx.app_handle().state::<Session>();
    respond(&session, &request)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn request(uri: &str) -> Request<Vec<u8>> {
        Request::builder().uri(uri).body(Vec::new()).unwrap()
    }

    fn open_vault(dir: &std::path::Path) -> Session {
        let session = Session::default();
        let opened = session.open(dir);
        assert_eq!(opened["ok"], true, "{opened}");
        session
    }

    fn write(root: &std::path::Path, relative: &str, bytes: &[u8]) {
        let path = root.join(relative);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, bytes).unwrap();
    }

    #[test]
    fn decodes_encoded_and_plain_paths() {
        assert_eq!(
            decode_path("/images%2Fpic%20one.png").as_deref(),
            Some("images/pic one.png")
        );
        assert_eq!(
            decode_path("/images/%E6%97%A5%E6%9C%AC.png").as_deref(),
            Some("images/日本.png")
        );
        assert_eq!(
            decode_path("/images/pic.png").as_deref(),
            Some("images/pic.png")
        );
        assert_eq!(decode_path("/"), None);
        assert_eq!(decode_path(""), None);
        assert_eq!(decode_path("/bad%zz.png"), None);
        assert_eq!(decode_path("/bad%2"), None);
        assert_eq!(decode_path("/bad%C3.png"), None);
    }

    #[test]
    fn serves_a_real_vault_image_with_its_content_type() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "images/pic one.png", b"png-bytes");
        let session = open_vault(dir.path());

        let response = respond(
            &session,
            &request("pumice-image://localhost/images%2Fpic%20one.png"),
        );
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CONTENT_TYPE], "image/png");
        assert_eq!(response.headers()[header::CONTENT_LENGTH], "9");
        assert_eq!(response.headers()["X-Content-Type-Options"], "nosniff");
        assert_eq!(response.body().as_slice(), b"png-bytes");

        // A readable separator spelling is equivalent.
        let plain = respond(
            &session,
            &request("pumice-image://localhost/images/pic%20one.png"),
        );
        assert_eq!(plain.status(), StatusCode::OK);
        assert_eq!(plain.body().as_slice(), b"png-bytes");
    }

    #[test]
    fn maps_rejections_to_four_xx_and_never_reads_outside() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "images/pic.png", b"png");
        write(dir.path(), "notes/a.md", b"note");
        let session = open_vault(dir.path());

        assert_eq!(
            respond(
                &session,
                &request("pumice-image://localhost/images/missing.png")
            )
            .status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            respond(&session, &request("pumice-image://localhost/notes/a.md")).status(),
            StatusCode::UNSUPPORTED_MEDIA_TYPE
        );
        assert_eq!(
            respond(
                &session,
                &request("pumice-image://localhost/..%2Foutside.png")
            )
            .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            respond(
                &session,
                &request("pumice-image://localhost/%2Fetc%2Fpasswd.png")
            )
            .status(),
            StatusCode::BAD_REQUEST,
            "an encoded absolute path is still absolute"
        );
        assert_eq!(
            respond(&session, &request("pumice-image://localhost/")).status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            respond(&session, &request("pumice-image://localhost/bad%zz.png")).status(),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn no_open_vault_is_a_not_found() {
        let session = Session::default();
        let response = respond(
            &session,
            &request("pumice-image://localhost/images/pic.png"),
        );
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert_eq!(response.body().as_slice(), b"NO_VAULT");
    }

    #[test]
    fn csp_allows_the_local_scheme_and_no_remote_images() {
        let config: Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("valid config");
        let csp = config["app"]["security"]["csp"].as_str().unwrap();
        let img_src = csp
            .split(';')
            .map(str::trim)
            .find(|directive| directive.starts_with("img-src"))
            .expect("an img-src directive");
        let sources: Vec<&str> = img_src.split_whitespace().collect();
        assert!(sources.contains(&"'self'"));
        assert!(sources.contains(&"data:"));
        assert!(sources.contains(&"pumice-image:"));
        assert!(
            sources.contains(&"http://pumice-image.localhost"),
            "Windows serves custom protocols over http://<scheme>.localhost"
        );
        for source in sources {
            assert_ne!(source, "*", "no wildcard image sources");
            assert_ne!(source, "http:", "no plain-http image sources");
            assert_ne!(source, "https:", "no https image sources");
        }
    }
}
