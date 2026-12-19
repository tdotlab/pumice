/**
 * Markdown rendering for the read-only preview pane.
 *
 * Rendering is `marked` (CommonMark + GFM tables) followed by `DOMPurify`.
 * Neither the parser nor the sanitiser is hand-written, and every string that
 * reaches the live DOM has been through the sanitiser first.
 *
 * Policy enforced here, on top of DOMPurify's own allowlist:
 *  - no scripts, event handlers, frames, forms or embedded objects
 *  - links keep only `http:`, `https:` and `mailto:` targets; every other
 *    scheme (including `javascript:` and `file:`) loses its `href`
 *  - no navigation ever happens in this module: clicks are prevented and
 *    reported as `CustomEvent`s for the app to handle
 *  - `[[target]]` / `[[target|alias]]` become `a.wiki-link` carrying
 *    `data-wiki-target`; clicking emits `pumice:open-note` with
 *    `{path, target}` and never touches the browser location
 *  - images must be vault-relative paths. Anything with a scheme, a
 *    protocol-relative `//host` prefix or a leading slash is stripped at
 *    sanitise time, so the webview is never asked to fetch the network.
 *    An image whose file is missing is replaced by a visible placeholder.
 *
 * All filesystem work stays in the main process: this module never reads a
 * file, so a missing image is detected by the webview's own `error` event.
 */

import { Marked } from 'marked';
import createDOMPurify from 'dompurify';

export const WIKI_LINK_EVENT = 'pumice:open-note';
export const EXTERNAL_LINK_EVENT = 'pumice:open-external';

/** Notes above this many characters are not rendered; the pane says why. */
export const MAX_PREVIEW_CHARS = 200_000;

export const TOO_LARGE_NOTICE = 'This note is too large to preview (over 200,000 characters).';
export const EMPTY_NOTICE = 'This note is empty.';

const SAFE_LINK_SCHEMES = new Set(['http:', 'https:', 'mailto:']);

const SANITIZE_CONFIG = {
  ADD_ATTR: ['role', 'tabindex', 'rel', 'decoding'],
  FORBID_TAGS: [
    'style', 'form', 'input', 'button', 'select', 'option', 'textarea',
    'iframe', 'frame', 'frameset', 'object', 'embed', 'applet',
    'svg', 'math', 'template', 'link', 'meta', 'base', 'noscript',
  ],
  FORBID_ATTR: ['style', 'srcset', 'formaction', 'action', 'ping', 'background'],
  ALLOW_DATA_ATTR: true,
  KEEP_CONTENT: true,
};

function escapeAttribute(value: any) {
  const text = typeof value === 'string' ? value : '';
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Lower-case URL scheme, `null` for scheme-less (relative) references. */
export function schemeOf(reference: any) {
  const text = typeof reference === 'string' ? reference.trim() : '';
  const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(text);
  return match ? `${match[1].toLowerCase()}:` : null;
}

/**
 * A vault-relative asset path. Absolute (`/x`, `C:\x`), protocol-relative
 * (`//host/x`) and scheme-carrying (`https:`, `data:`, `file:`) references are
 * refused so the preview never reaches for anything outside the vault.
 */
export function isVaultRelativePath(reference: any) {
  const text = typeof reference === 'string' ? reference.trim() : '';
  if (text === '') return false;
  if (text.startsWith('//') || text.startsWith('/') || text.startsWith('\\\\')) return false;
  if (schemeOf(text)) return false;
  return true;
}

/**
 * `[[target]]` and `[[target|alias]]`. Registered as a marked inline extension
 * so code spans and fenced blocks still win: the tokenizer only claims the
 * text when the cursor sits on `[[`.
 */
function wikiLinkExtension() {
  return {
    name: 'wikiLink',
    level: 'inline',
    start(source) {
      return source.indexOf('[[');
    },
    tokenizer(source) {
      const match = /^\[\[([^[\]\n]+?)\]\]/.exec(source);
      if (!match) return undefined;
      const inner = match[1];
      const bar = inner.indexOf('|');
      const target = (bar === -1 ? inner : inner.slice(0, bar)).trim();
      if (target === '') return undefined;
      const alias = (bar === -1 ? target : inner.slice(bar + 1)).trim();
      return { type: 'wikiLink', raw: match[0], target, alias: alias === '' ? target : alias };
    },
    renderer(token) {
      return (
        `<a class="wiki-link" role="link" tabindex="0" data-wiki-target="${escapeAttribute(token.target)}">` +
        `${escapeAttribute(token.alias)}</a>`
      );
    },
  };
}

function createMarked() {
  const marked = new Marked({ gfm: true });
  marked.use({ extensions: [wikiLinkExtension()] });
  return marked;
}

const marked = createMarked();

// One sanitiser per document: DOMPurify binds to a window, and the tests build
// a fresh jsdom per case. A WeakMap keeps the browser on a single instance.
const sanitizers = new WeakMap();

function sanitizerFor(document) {
  const window = document.defaultView;
  if (!window) throw new TypeError('the document has no window');
  let purify = sanitizers.get(document);
  if (purify) return purify;

  purify = createDOMPurify(window);
  purify.addHook('afterSanitizeAttributes', (node) => {
    if (node.nodeName === 'A') {
      const href = node.getAttribute('href');
      node.removeAttribute('target');
      if (href === null) return;
      const scheme = schemeOf(href);
      if (scheme === null) {
        // A relative link cannot navigate the app; clicks are reported instead.
        node.setAttribute('data-relative-link', 'true');
        return;
      }
      if (!SAFE_LINK_SCHEMES.has(scheme)) {
        node.removeAttribute('href');
        return;
      }
      node.setAttribute('rel', 'noopener noreferrer nofollow');
      node.setAttribute('data-external', 'true');
    }

    if (node.nodeName === 'IMG') {
      const src = node.getAttribute('src');
      if (src === null || src.trim() === '') {
        node.removeAttribute('src');
        node.setAttribute('data-media-blocked', 'empty');
        return;
      }
      if (!isVaultRelativePath(src)) {
        node.removeAttribute('src');
        node.setAttribute('data-blocked-src', src);
        node.setAttribute('data-media-blocked', schemeOf(src) ? 'remote' : 'absolute');
        return;
      }
      node.setAttribute('decoding', 'async');
    }
  });
  sanitizers.set(document, purify);
  return purify;
}

/**
 * Markdown -> sanitised HTML. Exported for tests and for callers that only
 * need a string; the preview pane below uses the same path.
 */
export function renderMarkdownHtml(document, markdown) {
  if (!document) throw new TypeError('document is required');
  const text = typeof markdown === 'string' ? markdown : '';
  const parsed = marked.parse(text.replace(/\r\n?/g, '\n'), { async: false });
  return sanitizerFor(document).sanitize(typeof parsed === 'string' ? parsed : String(parsed), SANITIZE_CONFIG);
}

function mediaPlaceholder(document, { source, alt, reason }) {
  const box = document.createElement('div');
  box.className = 'media-missing';
  box.setAttribute('data-testid', 'preview-missing-image');
  box.setAttribute('data-reason', reason);
  if (source) box.setAttribute('data-src', source);

  const label = document.createElement('span');
  label.className = 'media-missing-label';
  label.textContent =
    reason === 'not-found' ? 'Image not found' : 'Image not loaded (not a vault-relative path)';
  box.append(label);

  const detail = document.createElement('span');
  detail.className = 'media-missing-path';
  const name = alt && alt.trim() !== '' ? `${alt.trim()} — ` : '';
  detail.textContent = `${name}${source || 'no path'}`;
  box.append(detail);
  return box;
}

function noticeFor(document, message) {
  const paragraph = document.createElement('p');
  paragraph.className = 'preview-notice';
  paragraph.textContent = message;
  return paragraph;
}

/**
 * The preview pane. Owns nothing outside `container`: no navigation, no
 * filesystem access, no network. Events leave through `CustomEvent`s that
 * bubble to `document`, where the app can decide what to do.
 */
export function createMarkdownPreview({ document, container, onOpenNote = () => {}, onOpenExternal = () => {}, imageUrl = null }: {
  document?: any;
  container?: any;
  onOpenNote?: (detail: { path: string; target: string }) => void;
  onOpenExternal?: (detail: { path: string; href: string }) => void;
  /**
   * Maps a sanitised, vault-relative image path to the shell's local asset
   * URL. Returning an empty string leaves the original reference in place.
   * The callback never decides whether an image is allowed; the sanitiser has
   * already stripped remote and absolute references before this runs.
   */
  imageUrl?: ((path: string) => string) | null;
} = {}) {
  if (!document) throw new TypeError('document is required');
  if (!container || typeof container.replaceChildren !== 'function') {
    throw new TypeError('container must be an element');
  }

  const state = { notePath: null as string | null, renderedChars: 0 };
  let destroyed = false;

  function emit(name, detail) {
    const window = document.defaultView;
    const EventConstructor = window?.CustomEvent;
    if (!EventConstructor) return;
    container.dispatchEvent(
      new EventConstructor(name, { detail, bubbles: true, composed: true, cancelable: true }),
    );
  }

  function replaceBlockedImages() {
    for (const image of [...container.querySelectorAll('img[data-media-blocked]')]) {
      const kind = image.getAttribute('data-media-blocked');
      image.replaceWith(
        mediaPlaceholder(document, {
          source: image.getAttribute('data-blocked-src') || image.getAttribute('alt') || '',
          alt: image.getAttribute('alt') || '',
          reason: kind === 'remote' ? 'remote' : kind === 'empty' ? 'empty' : 'absolute',
        }),
      );
    }
  }

  function handleBrokenImage(event) {
    const target = event.target;
    if (!target || target.tagName !== 'IMG' || !container.contains(target)) return;
    if (target.dataset.broken === 'true') return;
    target.dataset.broken = 'true';
    const source =
      target.getAttribute('data-vault-src') ||
      target.getAttribute('src') ||
      target.getAttribute('data-src') ||
      '';
    target.replaceWith(
      mediaPlaceholder(document, { source, alt: target.getAttribute('alt') || '', reason: 'not-found' }),
    );
  }

  function showNotice(message) {
    container.replaceChildren(noticeFor(document, message));
  }

  /**
   * Render Markdown into the pane. `notePath` is the note the text came from;
   * it is reported with every link event so the app can resolve targets.
   */
  function render(markdown, notePath = null) {
    if (destroyed) return;
    state.notePath = typeof notePath === 'string' ? notePath : null;
    const text = typeof markdown === 'string' ? markdown : '';
    state.renderedChars = text.length;

    if (text.length > MAX_PREVIEW_CHARS) {
      showNotice(TOO_LARGE_NOTICE);
      return;
    }
    if (text.trim() === '') {
      showNotice(EMPTY_NOTICE);
      return;
    }

    // `renderMarkdownHtml` returns DOMPurify output, never raw vault text.
    container.innerHTML = renderMarkdownHtml(document, text);
    if (imageUrl) {
      for (const image of [...container.querySelectorAll('img[src]')]) {
        const source = image.getAttribute('src');
        if (!source) continue;
        let resolved = '';
        try {
          resolved = imageUrl(source);
        } catch {
          resolved = '';
        }
        if (typeof resolved === 'string' && resolved !== '') {
          // Keep the vault-relative spelling for placeholders and debugging;
          // the webview only ever sees the local asset URL. marked encodes
          // spaces and Unicode, so decode once for the human-facing label.
          let label = source;
          try {
            label = decodeURIComponent(source);
          } catch {
            // A literal `%` that marked left unescaped is already a label.
          }
          image.setAttribute('data-vault-src', label);
          image.setAttribute('src', resolved);
        }
      }
    }
    replaceBlockedImages();
  }

  function clear() {
    state.notePath = null;
    state.renderedChars = 0;
    container.replaceChildren();
  }

  function linkFrom(event) {
    const start = event.target;
    const anchor = start && typeof start.closest === 'function' ? start.closest('a') : null;
    if (!anchor || !container.contains(anchor)) return null;
    return anchor;
  }

  function follow(anchor, event) {
    // Nothing in the preview may navigate: the webview keeps its location.
    if (typeof event.preventDefault === 'function') event.preventDefault();
    const wikiTarget = anchor.getAttribute('data-wiki-target');
    if (wikiTarget) {
      const detail = { path: state.notePath, target: wikiTarget };
      onOpenNote(detail);
      emit(WIKI_LINK_EVENT, detail);
      return;
    }
    const href = anchor.getAttribute('href');
    if (href !== null) {
      const detail = { path: state.notePath, href };
      onOpenExternal(detail);
      emit(EXTERNAL_LINK_EVENT, detail);
    }
  }

  function handleClick(event) {
    if (destroyed) return;
    const anchor = linkFrom(event);
    if (anchor) follow(anchor, event);
  }

  function handleKeydown(event) {
    if (destroyed || (event.key !== 'Enter' && event.key !== ' ')) return;
    const anchor = linkFrom(event);
    // A wiki link has no href, so it needs the explicit activation.
    if (!anchor || anchor.getAttribute('href') !== null) return;
    follow(anchor, event);
  }

  container.addEventListener('click', handleClick);
  container.addEventListener('keydown', handleKeydown);
  container.addEventListener('error', handleBrokenImage, true);

  function destroy() {
    destroyed = true;
    container.removeEventListener('click', handleClick);
    container.removeEventListener('keydown', handleKeydown);
    container.removeEventListener('error', handleBrokenImage, true);
  }

  function getState() {
    return {
      notePath: state.notePath,
      renderedChars: state.renderedChars,
      missingImages: container.querySelectorAll('[data-testid="preview-missing-image"]').length,
      empty: container.childElementCount === 0,
    };
  }

  return { clear, destroy, getState, render };
}
