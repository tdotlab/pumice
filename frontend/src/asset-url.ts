/**
 * Map a vault-relative image path to Pumice's local image protocol.
 *
 * The Markdown renderer has already refused remote, protocol-relative and
 * absolute image references, so this module only has to preserve the path.
 * The shell resolves the returned path against the *currently open* vault and
 * refuses traversal, symlink escapes and non-image extensions again.
 *
 * `convertFileSrc` is used when the Tauri runtime provides it because the
 * custom-protocol origin differs on Windows (`http://<scheme>.localhost`)
 * from macOS/Linux (`<scheme>://localhost`). The fallback keeps tests and a
 * plain dev server working.
 */

export const IMAGE_ASSET_SCHEME = 'pumice-image';

function decodeSegment(segment: string) {
  try {
    return decodeURIComponent(segment);
  } catch {
    // Marked leaves a literal `%` in the URL when the source uses one; keep
    // the segment as it is and let encodeURIComponent restore it.
    return segment;
  }
}

function isSafeRelative(text: string) {
  return (
    text !== '' &&
    !text.startsWith('/') &&
    !text.startsWith('//') &&
    !text.startsWith('\\') &&
    !/^[a-zA-Z]:/.test(text) &&
    !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(text)
  );
}

export function vaultImageSrc(reference: any): string {
  const text = typeof reference === 'string' ? reference.trim() : '';
  if (text === '') return '';
  // The sanitiser should already have removed these; refuse them again so a
  // future caller cannot turn this helper into an arbitrary-URL builder.
  if (!isSafeRelative(text)) return '';

  // marked percent-encodes spaces and Unicode (`a%20b.png`), while a literal
  // `%` reaches us as-is. Decode each segment once so the shell receives the
  // real filename, then re-encode for the URL.
  const decoded = text.split('/').map(decodeSegment).join('/');
  if (!isSafeRelative(decoded)) return '';

  const internals =
    typeof window !== 'undefined' ? (window as any).__TAURI_INTERNALS__ : undefined;
  if (internals && typeof internals.convertFileSrc === 'function') {
    try {
      return internals.convertFileSrc(decoded, IMAGE_ASSET_SCHEME);
    } catch {
      // Fall through to the portable spelling below.
    }
  }

  const encoded = decoded.split('/').map(encodeURIComponent).join('/');
  return `${IMAGE_ASSET_SCHEME}://localhost/${encoded}`;
}
