/**
 * Map a vault-relative (or note-relative) image path to Pumice's local image protocol.
 *
 * The Markdown renderer has already refused remote, protocol-relative and
 * absolute image references, so this module only has to resolve relative paths
 * safely against the vault root. The shell resolves the returned path against
 * the *currently open* vault and refuses traversal, symlink escapes and
 * non-image extensions again.
 *
 * `convertFileSrc` is used when the Tauri runtime provides it because the
 * custom-protocol origin differs on Windows (`http://<scheme>.localhost`)
 * from macOS/Linux (`<scheme>://localhost`). The fallback keeps tests and a
 * plain dev server working.
 */

export const IMAGE_ASSET_SCHEME = 'pumice-image';

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    // Marked leaves a literal `%` in the URL when the source uses one; keep
    // the segment as it is and let encodeURIComponent restore it.
    return segment;
  }
}

function isSafeRelative(text: string): boolean {
  return (
    text !== '' &&
    !text.startsWith('/') &&
    !text.startsWith('//') &&
    !text.startsWith('\\') &&
    !/^[a-zA-Z]:/.test(text) &&
    !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(text)
  );
}

/**
 * Normalize a note-relative reference (`./pic.png`, `../attachments/a.png`)
 * against the directory of `notePath`.
 *
 * - Rejects leading `/`, `//`, `\`, drive prefixes (`C:`), and URL schemes.
 * - Rejects `..` segments that escape above the vault root (`return ''`).
 * - When `reference` does not start with `./` or `../`, it is treated as
 *   vault-root-relative (preserving existing callers and dot segments for
 *   the shell to validate when no `notePath` is given).
 */
export function resolveNoteRelativePath(reference: string, notePath?: string | null): string {
  const text = typeof reference === 'string' ? reference.trim() : '';
  if (!isSafeRelative(text)) return '';

  const decodedRef = text.split('/').map(decodeSegment).join('/');
  if (!isSafeRelative(decodedRef)) return '';

  // Reject embedded backslashes or Windows drive prefixes after decoding.
  if (decodedRef.includes('\\')) return '';

  const isExplicitRelative =
    decodedRef.startsWith('./') || decodedRef.startsWith('../') || decodedRef === '.' || decodedRef === '..';

  if (!isExplicitRelative || typeof notePath !== 'string' || notePath.trim() === '') {
    // Check that explicit `./` or `../` without a notePath does not escape root.
    if (isExplicitRelative) {
      const normalized = normalizeSegments([], decodedRef.split('/'));
      return normalized === null ? '' : normalized.join('/');
    }
    return decodedRef;
  }

  const trimmedNote = notePath.trim();
  if (!isSafeRelative(trimmedNote) || trimmedNote.includes('\\')) return '';

  const noteParts = trimmedNote.split('/').filter((s) => s !== '');
  // Directory of the open note (drop filename).
  const baseDir = noteParts.length > 0 ? noteParts.slice(0, -1) : [];
  const normalizedBase = normalizeSegments([], baseDir);
  if (normalizedBase === null) return '';

  const resolved = normalizeSegments(normalizedBase, decodedRef.split('/'));
  if (resolved === null || resolved.length === 0) return '';
  return resolved.join('/');
}

function normalizeSegments(base: string[], segments: string[]): string[] | null {
  const out = [...base];
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (out.length === 0) return null; // Escapes above vault root.
      out.pop();
      continue;
    }
    if (segment.includes('\\') || /^[a-zA-Z]:/.test(segment)) return null;
    out.push(segment);
  }
  return out;
}

export function vaultImageSrc(reference: any, notePath?: string | null): string {
  const text = typeof reference === 'string' ? reference.trim() : '';
  if (text === '') return '';
  // The sanitiser should already have removed these; refuse them again so a
  // future caller cannot turn this helper into an arbitrary-URL builder.
  if (!isSafeRelative(text)) return '';

  // marked percent-encodes spaces and Unicode (`a%20b.png`), while a literal
  // `%` reaches us as-is. Decode each segment once so the shell receives the
  // real filename, then re-encode for the URL.
  const decoded =
    typeof notePath === 'string' && notePath.trim() !== ''
      ? resolveNoteRelativePath(text, notePath)
      : text.split('/').map(decodeSegment).join('/');

  if (decoded === '' || !isSafeRelative(decoded)) return '';
  if (typeof notePath === 'string' && notePath.trim() !== '' && decoded.includes('\\')) return '';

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
