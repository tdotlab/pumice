/**
 * Renderer controller for the first Pumice editing workflow.
 *
 * Responsibilities:
 *  - ask the main process to open a vault, then render its Markdown files
 *  - load a note into the textarea and mark it dirty while the text differs
 *  - save through the vault API with the version the note was read at
 *  - preserve uniform line endings and refuse edited mixed-ending saves
 *  - detect earlier external changes; a conflict keeps the draft and offers
 *    reload or overwrite (the check is not an atomic compare-and-swap)
 *  - notice external edits when the window regains focus
 *  - switch the editor between source, split and read-only preview views
 *
 * All filesystem work stays in the main process. This module only talks to
 * `window.pumice` (injected here as `api`) and to the shell view.
 */

import { EXTERNAL_LINK_EVENT, WIKI_LINK_EVENT, createMarkdownPreview, schemeOf } from './markdown';
import { displayName, displayPath } from './ui';

const EMPTY_TITLE = 'Nothing open';
const DIRTY_LABEL = 'Unsaved changes';
const STATUS_META_UTF8 = 'Markdown · UTF-8';
const STATUS_META_NOT_UTF8 = 'Markdown · not UTF-8';
const SEARCH_DEBOUNCE_MS = 180;
const SEARCH_SUMMARY_LIMIT = 500;
const SEARCH_SNIPPET_BEFORE = 48;
const SEARCH_SNIPPET_AFTER = 72;

/** Editor views. `source` is the textarea, `preview` the rendered note. */
const VIEW_MODES = ['source', 'split', 'preview'];

const MARKDOWN_EXTENSIONS = ['.markdown', '.mdown', '.mkd', '.md'];

/**
 * Link targets and file paths are compared without their Markdown extension,
 * matching the core's normalization (exact path, no aliases, no shortest-path).
 */
function stripMarkdownExtension(value) {
  const text = typeof value === 'string' ? value : '';
  const lower = text.toLowerCase();
  for (const suffix of MARKDOWN_EXTENSIONS) {
    if (lower.endsWith(suffix)) return text.slice(0, -suffix.length);
  }
  return text;
}

/** UTF-8 byte length of one code point. */
function utf8Length(codePoint) {
  if (codePoint < 0x80) return 1;
  if (codePoint < 0x800) return 2;
  if (codePoint < 0x10000) return 3;
  return 4;
}

/**
 * Converts a core byte offset into a JavaScript string index.
 * Search offsets address UTF-8 bytes; textarea selections address UTF-16 code
 * units, so a note with non-ASCII text before the match needs this mapping.
 */
export function byteOffsetToStringIndex(text, byteOffset) {
  if (!Number.isFinite(byteOffset) || byteOffset <= 0) return 0;
  const value = typeof text === 'string' ? text : '';
  let bytes = 0;
  let index = 0;
  for (const character of value) {
    if (bytes >= byteOffset) break;
    bytes += utf8Length(character.codePointAt(0));
    index += character.length;
  }
  return index;
}

/** 1-based line number to a string index at that line's start. */
export function lineStartIndex(text, lineNumber) {
  const value = typeof text === 'string' ? text : '';
  const wanted = Math.max(1, Math.trunc(Number(lineNumber)) || 1);
  let offset = 0;
  for (let line = 1; line < wanted; line += 1) {
    const next = value.indexOf('\n', offset);
    if (next === -1) return value.length;
    offset = next + 1;
  }
  return offset;
}

/**
 * A `---` first line without a closing delimiter is malformed frontmatter.
 * The core treats it as plain Markdown; the UI must say so instead of
 * silently showing an empty properties panel.
 */
export function hasUnclosedFrontmatter(content) {
  if (typeof content !== 'string' || content === '') return false;
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  if ((lines[0] ?? '').trim() !== '---') return false;
  for (let index = 1; index < lines.length; index += 1) {
    const marker = lines[index].trim();
    if (marker === '---' || marker === '...') return false;
  }
  return true;
}

/**
 * Line endings a note may use. A textarea can only hold LF: the HTML value
 * sanitiser turns CRLF and lone CR into LF on assignment, so the editor text
 * alone cannot say how the note ended its lines.
 */
function normalizeEol(text) {
  return text.replace(/\r\n?/g, '\n');
}

/**
 * Classify line breaks. Mixed endings cannot be reconstructed safely after
 * edits because a textarea does not preserve individual break identity.
 */
function analyzeEol(text) {
  const breaks = text.match(/\r\n|\r|\n/g) ?? [];
  const kinds = new Set(
    breaks.map((breakText) => (breakText === '\r\n' ? 'crlf' : breakText === '\r' ? 'cr' : 'lf')),
  );
  return { style: kinds.size === 0 ? 'none' : kinds.size === 1 ? [...kinds][0] : 'mixed' };
}

/**
 * Reapply uniform line endings. Mixed endings must never reach this function.
 */
function restoreEol(text, eol) {
  if (!eol || eol.style === 'none' || eol.style === 'lf') return text;
  if (eol.style === 'crlf') return text.replace(/\n/g, '\r\n');
  if (eol.style === 'cr') return text.replace(/\n/g, '\r');
  throw new Error('Cannot restore mixed line endings safely');
}

/**
 * A note whose bytes are not valid UTF-8 is never loaded into the editor:
 * decoding it with `toString('utf8')` replaces every invalid byte with U+FFFD,
 * and saving that text back would destroy the original file.
 */
function notUtf8Message(notePath) {
  return (
    `“${displayPath(notePath)}” is not UTF-8. Editing it here would rewrite its bytes, so ` +
    'Pumice leaves the file untouched. Convert it to UTF-8 in another editor to work on it.'
  );
}

function requireElement(document: Document, testId: string): any {
  const element = document.querySelector(`[data-testid="${testId}"]`);
  if (!element) throw new Error(`shell markup is missing [data-testid="${testId}"]`);
  return element;
}

export function createVaultController({ document, api, view, confirm = () => false, onDirtyChange = (_dirty: boolean) => {} }: { document?: Document; api?: import('./bridge').VaultBridge; view?: ReturnType<typeof import('./ui').createShellView>; confirm?: (message: string, options?: { title: string; acceptLabel: string }) => boolean | Promise<boolean>; onDirtyChange?: (dirty: boolean) => void } = {}) {
  if (!document) throw new TypeError('document is required');
  if (!view || typeof view.setVault !== 'function' || typeof view.setStatus !== 'function') {
    throw new TypeError('view must be the shell view');
  }
  if (!api || typeof api.openVault !== 'function' || typeof api.writeNote !== 'function') {
    throw new TypeError('api must expose the vault bridge');
  }
  if (typeof confirm !== 'function') throw new TypeError('confirm must be a function');

  const elements = {
    fileItems: requireElement(document, 'file-items'),
    textarea: requireElement(document, 'note-editor'),
    editorEmpty: requireElement(document, 'editor-empty'),
    documentTitle: requireElement(document, 'document-title'),
    saveButton: requireElement(document, 'save-note-button'),
    reloadButton: requireElement(document, 'reload-note-button'),
    dirtyBadge: requireElement(document, 'note-dirty'),
    banner: requireElement(document, 'editor-banner'),
    bannerText: requireElement(document, 'editor-banner-text'),
    bannerReload: requireElement(document, 'banner-reload-button'),
    bannerOverwrite: requireElement(document, 'banner-overwrite-button'),
    editorBody: requireElement(document, 'editor-body'),
    preview: requireElement(document, 'note-preview'),
    modeButtons: {
      source: requireElement(document, 'view-source-button'),
      split: requireElement(document, 'view-split-button'),
      preview: requireElement(document, 'view-preview-button'),
    },
    searchForm: requireElement(document, 'search-form'),
    searchInput: requireElement(document, 'search-input'),
    searchButton: requireElement(document, 'search-button'),
    searchCase: requireElement(document, 'search-case'),
    searchState: requireElement(document, 'search-state'),
    searchResults: requireElement(document, 'search-results'),
    noteContext: requireElement(document, 'note-context'),
    frontmatterEmpty: requireElement(document, 'frontmatter-empty'),
    frontmatterWarning: requireElement(document, 'frontmatter-warning'),
    frontmatterError: requireElement(document, 'frontmatter-error'),
    frontmatterList: requireElement(document, 'frontmatter-list'),
    tagList: requireElement(document, 'tag-list'),
    linksEmpty: requireElement(document, 'links-empty'),
    linksError: requireElement(document, 'links-error'),
    linkList: requireElement(document, 'link-list'),
    backlinksEmpty: requireElement(document, 'backlinks-empty'),
    backlinksError: requireElement(document, 'backlinks-error'),
    backlinkList: requireElement(document, 'backlink-list'),
  };

  const state = {
    vault: null,
    note: null,
    dirty: false,
    saving: false,
    externalChange: false,
    mode: 'source',
    searchText: '',
  };
  let destroyed = false;
  let openingVault = false;
  let confirming = false;
  let readSequence = 0;
  let searchSequence = 0;
  let contextSequence = 0;
  let searchTimer = null;

  // The preview never navigates and never touches the filesystem: wiki-link and
  // external-link clicks are announced as `pumice:open-note` /
  // `pumice:open-external` events that bubble to `document`.
  const preview = createMarkdownPreview({ document, container: elements.preview });

  // ---- presentation helpers -------------------------------------------------

  function setStatus(message, statusState = 'ready') {
    if (!destroyed) view.setStatus(message, statusState);
  }

  function setStatusMeta(message) {
    if (destroyed) return;
    if (typeof view.setStatusMeta === 'function') view.setStatusMeta(message);
  }

  /** The listing entry for a note, when the row came from a vault listing. */
  function listedFile(notePath) {
    const files = state.vault && Array.isArray(state.vault.files) ? state.vault.files : [];
    return files.find((file) => file && file.path === notePath) ?? null;
  }

  function showBanner(message, { reload = false, overwrite = false } = {}) {
    elements.bannerText.textContent = message;
    elements.bannerReload.hidden = !reload;
    elements.bannerOverwrite.hidden = !overwrite;
    elements.banner.hidden = false;
  }

  function hideBanner() {
    elements.banner.hidden = true;
    elements.bannerText.textContent = '';
    elements.bannerReload.hidden = false;
    elements.bannerOverwrite.hidden = true;
  }

  function updateButtons() {
    elements.saveButton.disabled = !(state.note && state.dirty) || state.saving;
    elements.reloadButton.disabled = !state.note || state.saving;
    const noNote = destroyed || !state.note;
    for (const button of Object.values(elements.modeButtons)) button.disabled = noNote;
    const noVault = destroyed || !state.vault;
    elements.searchForm.hidden = noVault;
    elements.searchInput.disabled = noVault;
    elements.searchButton.disabled = noVault;
    elements.searchCase.disabled = noVault;
  }

  /**
   * Show the panes the current mode asks for. Nothing is shown while no note is
   * open, which is what the empty state is for.
   */
  function updatePanes() {
    const hasNote = Boolean(state.note);
    const showSource = hasNote && state.mode !== 'preview';
    const showPreview = hasNote && state.mode !== 'source';
    elements.textarea.hidden = !showSource;
    elements.editorEmpty.hidden = hasNote;
    elements.preview.hidden = !showPreview;
    elements.editorBody.classList.toggle('is-split', hasNote && state.mode === 'split');
  }

  /**
   * Render the text the user is actually looking at: the editor draft, not the
   * last saved bytes. Rendering is synchronous because the preview has to match
   * the textarea; the renderer refuses pathologically large notes itself.
   */
  function refreshPreview() {
    if (destroyed || !state.note || state.mode === 'source') return;
    preview.render(elements.textarea.value, state.note.path);
  }

  function setMode(mode) {
    if (destroyed || !VIEW_MODES.includes(mode)) return false;
    state.mode = mode;
    for (const [name, button] of Object.entries(elements.modeButtons)) {
      const active = name === mode;
      button.setAttribute('aria-pressed', String(active));
      button.classList.toggle('is-active', active);
    }
    updatePanes();
    if (state.mode === 'source') preview.clear();
    else refreshPreview();
    updateButtons();
    return true;
  }

  function setDirty(dirty, { updateStatus = true } = {}) {
    state.dirty = dirty;
    onDirtyChange(state.dirty || state.saving);
    elements.dirtyBadge.hidden = !dirty;
    elements.dirtyBadge.textContent = DIRTY_LABEL;
    updateButtons();
    if (updateStatus && state.note) {
      if (dirty) setStatus('Unsaved changes', 'warning');
      else setStatus(`Editing ${displayPath(state.note.path)}`, 'ready');
    }
  }

  function markActive(relPath) {
    for (const item of elements.fileItems.querySelectorAll('li.file-item')) {
      const active = item.dataset.path === relPath;
      item.classList.toggle('is-active', active);
      if (active) item.setAttribute('aria-current', 'true');
      else item.removeAttribute('aria-current');
    }
  }

  function resetEditor() {
    state.note = null;
    state.externalChange = false;
    elements.textarea.value = '';
    updatePanes();
    preview.clear();
    clearNoteContext();
    clearSearchResults({ resetText: true });
    elements.documentTitle.textContent = EMPTY_TITLE;
    elements.documentTitle.removeAttribute('title');
    elements.documentTitle.removeAttribute('tabindex');
    setStatusMeta('Markdown');
    hideBanner();
    markActive(null);
    setDirty(false, { updateStatus: false });
    updateButtons();
  }

  function applyNote(note) {
    const content = typeof note.content === 'string' ? note.content : '';
    state.note = {
      path: note.path,
      name: note.name ?? note.path,
      content,
      normalized: normalizeEol(content),
      eol: analyzeEol(content),
      version: note.version,
      size: note.size,
      mtimeMs: note.mtimeMs,
    };
    state.externalChange = false;
    elements.textarea.value = state.note.normalized;
    updatePanes();
    refreshPreview();
    elements.documentTitle.textContent = displayPath(note.path);
    elements.documentTitle.title = elements.documentTitle.textContent;
    elements.documentTitle.tabIndex = 0;
    setStatusMeta(STATUS_META_UTF8);
    hideBanner();
    if (state.note.eol.style === 'mixed') {
      showBanner('This note has mixed line endings. Pumice cannot save edits without risking changes to untouched endings. Use another editor or copy any draft elsewhere.', {});
    }
    markActive(note.path);
    setDirty(false, { updateStatus: false });
    updateButtons();
  }

  function errorMessage(result, fallback) {
    return result?.error?.message ?? result?.error?.code ?? fallback;
  }

  async function callApi(fn, ...args) {
    try {
      return await fn(...args);
    } catch (error) {
      return { ok: false, error: { code: 'BRIDGE_ERROR', message: (error instanceof Error ? error.message : String(error)) } };
    }
  }

  async function confirmAction(message, options) {
    if (confirming) return false;
    confirming = true;
    const note = state.note;
    const text = elements.textarea.value;
    try {
      const accepted = await confirm(message, options);
      return accepted === true && !destroyed && state.note === note && elements.textarea.value === text && !state.saving && !openingVault;
    } catch {
      return false;
    } finally {
      confirming = false;
    }
  }

  function confirmDiscardIfDirty() {
    return confirmAction('Discard the unsaved changes in the current note?', {
      title: 'Discard unsaved changes?', acceptLabel: 'Discard changes',
    });
  }

  // ---- literal search -------------------------------------------------------

  function setSearchState(message, stateName = 'ready') {
    elements.searchState.textContent = message;
    elements.searchState.dataset.state = stateName;
  }

  function clearSearchResults({ resetText = false } = {}) {
    if (searchTimer) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    searchSequence += 1;
    elements.searchResults.replaceChildren();
    elements.searchResults.hidden = true;
    if (resetText) {
      elements.searchInput.value = '';
      elements.searchCase.checked = false;
      state.searchText = '';
    }
    setSearchState('Type to search this vault.', 'ready');
  }

  /** A short, readable window around the match, built without HTML strings. */
  function searchSnippet(match) {
    const line = typeof match.line === 'string' ? match.line : '';
    const startByte = Number(match.start);
    const endByte = Number(match.end);
    const startIndex = Math.min(line.length, byteOffsetToStringIndex(line, startByte));
    const endIndex = Math.min(line.length, Math.max(startIndex, byteOffsetToStringIndex(line, endByte)));
    const from = Math.max(0, startIndex - SEARCH_SNIPPET_BEFORE);
    const to = Math.min(line.length, endIndex + SEARCH_SNIPPET_AFTER);
    return {
      prefix: `${from > 0 ? '…' : ''}${line.slice(from, startIndex)}`,
      match: line.slice(startIndex, endIndex),
      suffix: `${line.slice(endIndex, to)}${to < line.length ? '…' : ''}`,
    };
  }

  function renderSearchResults(matches, text) {
    elements.searchResults.replaceChildren();
    if (matches.length === 0) {
      elements.searchResults.hidden = true;
      setSearchState(`No matches for “${text}”.`, 'empty');
      return;
    }
    const fragment = document.createDocumentFragment();
    for (const match of matches.slice(0, SEARCH_SUMMARY_LIMIT)) {
      const item = document.createElement('li');
      item.className = 'search-result';
      item.dataset.path = match.relativePath;
      item.dataset.line = String(match.lineNumber);
      item.dataset.start = String(match.start);
      item.dataset.end = String(match.end);

      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'search-result-button';

      const heading = document.createElement('span');
      heading.className = 'search-result-path';
      heading.textContent = `${displayPath(match.relativePath)}:${match.lineNumber}`;
      heading.title = heading.textContent;

      const body = document.createElement('span');
      body.className = 'search-result-line';
      const snippet = searchSnippet(match);
      const mark = document.createElement('mark');
      mark.textContent = snippet.match;
      body.append(snippet.prefix, mark, snippet.suffix);

      button.append(heading, body);
      item.append(button);
      fragment.append(item);
    }
    elements.searchResults.append(fragment);
    elements.searchResults.hidden = false;
    const total = matches.length;
    const shown = Math.min(total, SEARCH_SUMMARY_LIMIT);
    setSearchState(
      total === shown
        ? total === 1 ? '1 matching line' : `${total} matching lines`
        : `Showing ${shown} of ${total} matching lines`,
      'ready',
    );
  }

  /** Literal search through the bridge; stale responses are dropped. */
  async function search(rawText) {
    if (destroyed) return { ok: false, ignored: true };
    if (searchTimer) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    const text = typeof rawText === 'string' ? rawText : elements.searchInput.value;
    state.searchText = text;
    if (!state.vault) return { ok: false, ignored: true };
    if (text.trim() === '') {
      clearSearchResults();
      return { ok: true, matches: [] };
    }
    if (typeof api.searchNotes !== 'function') {
      setSearchState('Search is not available in this build.', 'error');
      return { ok: false, error: { code: 'UNAVAILABLE' } };
    }
    const sequence = ++searchSequence;
    setSearchState('Searching…', 'searching');
    const result = await callApi(api.searchNotes, {
      text,
      caseSensitive: elements.searchCase.checked === true,
    });
    if (destroyed || sequence !== searchSequence || state.searchText !== text) {
      return { ok: false, ignored: true };
    }
    if (!result?.ok) {
      elements.searchResults.replaceChildren();
      elements.searchResults.hidden = true;
      setSearchState(`Search failed: ${errorMessage(result, 'unknown error')}`, 'error');
      return result;
    }
    const matches = Array.isArray(result.matches)
      ? result.matches.filter((match) => match && typeof match.relativePath === 'string')
      : [];
    renderSearchResults(matches, text);
    return result;
  }

  /**
   * Put the caret on the matching line. Search offsets are UTF-8 bytes, so they
   * are mapped back to textarea (UTF-16) indices before selecting.
   */
  function jumpToLine(lineNumber, startByte, endByte) {
    if (destroyed || !state.note) return false;
    if (state.mode === 'preview') setMode('source');
    const value = elements.textarea.value;
    const line = Math.max(1, Math.trunc(Number(lineNumber)) || 1);
    const lineStart = lineStartIndex(value, line);
    const nextBreak = value.indexOf('\n', lineStart);
    const lineEnd = nextBreak === -1 ? value.length : nextBreak;
    const lineText = value.slice(lineStart, lineEnd);
    const hasSpan = Number.isFinite(Number(startByte)) && Number.isFinite(Number(endByte)) && Number(endByte) > Number(startByte);
    const selectStart = hasSpan
      ? lineStart + Math.min(lineText.length, byteOffsetToStringIndex(lineText, Number(startByte)))
      : lineStart;
    const selectEnd = hasSpan
      ? lineStart + Math.min(lineText.length, Math.max(0, byteOffsetToStringIndex(lineText, Number(endByte))))
      : lineStart;
    if (typeof elements.textarea.focus === 'function') elements.textarea.focus();
    if (typeof elements.textarea.setSelectionRange === 'function') {
      elements.textarea.setSelectionRange(selectStart, Math.max(selectStart, selectEnd));
    }
    const hostWindow = document.defaultView;
    const computed = hostWindow && typeof hostWindow.getComputedStyle === 'function'
      ? hostWindow.getComputedStyle(elements.textarea)
      : null;
    const parsed = computed ? Number.parseFloat(computed.lineHeight) : NaN;
    const lineHeight = Number.isFinite(parsed) && parsed > 0 ? parsed : 22;
    elements.textarea.scrollTop = Math.max(0, (line - 1) * lineHeight - lineHeight * 2);
    return true;
  }

  async function openSearchMatch(match) {
    if (!match || typeof match.relativePath !== 'string') return { ok: false, ignored: true };
    const opened = await openNote(match.relativePath);
    if (!opened || opened.ok !== true) return opened;
    jumpToLine(match.lineNumber, match.start, match.end);
    setStatus(`Jumped to ${displayPath(match.relativePath)} line ${match.lineNumber}`, 'ready');
    return opened;
  }

  // ---- links and backlinks --------------------------------------------------

  /**
   * Exact-path resolution only: a link target is the vault path without its
   * Markdown extension. Aliases, bare filenames from other folders and
   * shortest-path matching are deliberately not resolved.
   */
  function resolveLinkTarget(target) {
    const raw = typeof target === 'string' ? target.trim() : '';
    if (raw === '') return null;
    const withoutFragment = raw.split('#')[0].trim();
    const cleaned = withoutFragment.replace(/^\.\//, '');
    if (cleaned === '') return null;
    if (cleaned.startsWith('/') || cleaned.split('/').includes('..')) return null;
    const files = state.vault && Array.isArray(state.vault.files) ? state.vault.files : [];
    const exact = files.find((file) => file && typeof file.path === 'string' && file.path === cleaned);
    if (exact) return exact.path;
    const wanted = stripMarkdownExtension(cleaned);
    if (wanted === '') return null;
    const match = files.find(
      (file) => file && typeof file.path === 'string' && stripMarkdownExtension(file.path) === wanted,
    );
    return match ? match.path : null;
  }

  async function followLink(target, line) {
    const resolved = resolveLinkTarget(target);
    if (!resolved) {
      setStatus(`Linked note “${displayName(String(target))}” was not found in this vault.`, 'warning');
      return { ok: false, error: { code: 'ENOENT', message: 'link target not found' } };
    }
    const opened = await openNote(resolved);
    if (opened && opened.ok === true && Number.isFinite(Number(line)) && Number(line) > 0) {
      jumpToLine(Number(line), NaN, NaN);
      setStatus(`Jumped to ${displayPath(resolved)} line ${Number(line)}`, 'ready');
    }
    return opened;
  }

  function resetPanel(element) {
    element.replaceChildren();
    element.hidden = true;
  }

  function setPanelError(element, message) {
    element.textContent = typeof message === 'string' ? message : '';
    element.hidden = !element.textContent;
  }

  function clearNoteContext() {
    contextSequence += 1;
    elements.noteContext.hidden = true;
    elements.frontmatterList.replaceChildren();
    elements.tagList.replaceChildren();
    resetPanel(elements.frontmatterWarning);
    resetPanel(elements.frontmatterError);
    elements.frontmatterEmpty.textContent = 'No frontmatter.';
    elements.frontmatterEmpty.hidden = false;
    elements.linkList.replaceChildren();
    resetPanel(elements.linksError);
    elements.linksEmpty.textContent = 'No outgoing links.';
    elements.linksEmpty.hidden = false;
    elements.backlinkList.replaceChildren();
    resetPanel(elements.backlinksError);
    elements.backlinksEmpty.textContent = 'No notes link here.';
    elements.backlinksEmpty.hidden = false;
  }

  /** Read-only frontmatter and tags; nothing here is editable. */
  function renderFrontmatter(result, note) {
    elements.frontmatterList.replaceChildren();
    elements.tagList.replaceChildren();
    elements.frontmatterEmpty.hidden = true;
    elements.frontmatterEmpty.textContent = 'No frontmatter.';
    resetPanel(elements.frontmatterWarning);
    resetPanel(elements.frontmatterError);

    if (!result) {
      elements.frontmatterEmpty.textContent = 'Properties are unavailable.';
      elements.frontmatterEmpty.hidden = false;
      return;
    }
    if (result.ok !== true) {
      setPanelError(
        elements.frontmatterError,
        `Could not read frontmatter: ${errorMessage(result, 'unknown error')}`,
      );
      return;
    }

    const frontmatter = result.frontmatter ?? {};
    const properties = Array.isArray(frontmatter.properties) ? frontmatter.properties : [];
    const tags = Array.isArray(frontmatter.tags) ? frontmatter.tags : [];
    const malformed = frontmatter.present !== true && hasUnclosedFrontmatter(note?.content);

    if (malformed) {
      elements.frontmatterWarning.textContent =
        'Frontmatter is not closed: this note starts with “---” but has no closing delimiter. ' +
        'Pumice shows no properties or tags for it.';
      elements.frontmatterWarning.hidden = false;
    } else if (properties.length === 0 && tags.length === 0) {
      elements.frontmatterEmpty.textContent =
        frontmatter.present === true ? 'Frontmatter has no properties.' : 'No frontmatter.';
      elements.frontmatterEmpty.hidden = false;
    }

    for (const property of properties) {
      const key = document.createElement('dt');
      key.className = 'frontmatter-key';
      key.textContent = String(property?.key ?? '');
      const value = document.createElement('dd');
      value.className = 'frontmatter-value';
      value.textContent = String(property?.value ?? '');
      elements.frontmatterList.append(key, value);
    }
    for (const tag of tags) {
      const chip = document.createElement('li');
      chip.className = 'tag-chip';
      chip.textContent = String(tag);
      elements.tagList.append(chip);
    }
  }

  function linkButton({ label, meta, target, line, resolved }) {
    const item = document.createElement('li');
    item.className = 'link-item';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = resolved ? 'link-button' : 'link-button is-missing';
    button.dataset.target = String(target);
    button.dataset.line = line === null || line === undefined ? '' : String(line);
    button.dataset.resolved = resolved ? 'true' : 'false';
    const text = document.createElement('span');
    text.className = 'link-text';
    text.textContent = label;
    const detail = document.createElement('span');
    detail.className = 'link-meta';
    detail.textContent = meta;
    button.append(text, detail);
    item.append(button);
    return item;
  }

  function renderLinks(result) {
    elements.linkList.replaceChildren();
    resetPanel(elements.linksError);
    elements.linksEmpty.hidden = true;
    elements.linksEmpty.textContent = 'No outgoing links.';
    if (!result) {
      elements.linksEmpty.textContent = 'Links are unavailable.';
      elements.linksEmpty.hidden = false;
      return;
    }
    if (result.ok !== true) {
      setPanelError(elements.linksError, `Could not read links: ${errorMessage(result, 'unknown error')}`);
      return;
    }
    const links = Array.isArray(result.links) ? result.links : [];
    for (const link of links) {
      const target = typeof link?.target === 'string' ? link.target : '';
      if (target === '') continue;
      const resolved = resolveLinkTarget(target);
      const label = typeof link.text === 'string' && link.text.trim() !== ''
        ? link.text
        : link.heading ? `${target}#${link.heading}` : target;
      const meta = resolved
        ? `${displayPath(resolved)} · line ${link.line ?? '?'}`
        : `${displayName(target)} · not found`;
      elements.linkList.append(linkButton({ label, meta, target, line: link.line, resolved: Boolean(resolved) }));
    }
    if (elements.linkList.childElementCount === 0) {
      elements.linksEmpty.textContent = 'No outgoing links.';
      elements.linksEmpty.hidden = false;
    }
  }

  function renderBacklinks(result) {
    elements.backlinkList.replaceChildren();
    resetPanel(elements.backlinksError);
    elements.backlinksEmpty.hidden = true;
    elements.backlinksEmpty.textContent = 'No notes link here.';
    if (!result) {
      elements.backlinksEmpty.textContent = 'Backlinks are unavailable.';
      elements.backlinksEmpty.hidden = false;
      return;
    }
    if (result.ok !== true) {
      setPanelError(
        elements.backlinksError,
        `Could not read backlinks: ${errorMessage(result, 'unknown error')}`,
      );
      return;
    }
    const backlinks = Array.isArray(result.backlinks) ? result.backlinks : [];
    for (const backlink of backlinks) {
      const path = typeof backlink?.relativePath === 'string' ? backlink.relativePath : '';
      if (path === '') continue;
      const label = typeof backlink.text === 'string' && backlink.text.trim() !== ''
        ? backlink.text
        : displayPath(path);
      elements.backlinkList.append(linkButton({
        label,
        meta: `${displayPath(path)} · line ${backlink.line ?? '?'}`,
        target: path,
        line: backlink.line,
        resolved: Boolean(listedFile(path)),
      }));
    }
    if (elements.backlinkList.childElementCount === 0) {
      elements.backlinksEmpty.textContent = 'No notes link here.';
      elements.backlinksEmpty.hidden = false;
    }
  }

  /**
   * Load frontmatter/tags, outgoing links and backlinks for the open note.
   * This reads the note on disk through the core; it never writes, and a stale
   * response cannot overwrite a newer note's panels.
   */
  async function refreshNoteContext() {
    const note = state.note;
    if (destroyed || !note) {
      clearNoteContext();
      return { ok: false, ignored: true };
    }
    const supported = ['noteFrontmatter', 'noteLinks', 'noteBacklinks'].some(
      (name) => typeof api[name] === 'function',
    );
    if (!supported) {
      elements.noteContext.hidden = true;
      return { ok: false, ignored: true };
    }
    const sequence = ++contextSequence;
    const [frontmatter, links, backlinks] = await Promise.all([
      typeof api.noteFrontmatter === 'function' ? callApi(api.noteFrontmatter, note.path) : Promise.resolve(null),
      typeof api.noteLinks === 'function' ? callApi(api.noteLinks, note.path) : Promise.resolve(null),
      typeof api.noteBacklinks === 'function' ? callApi(api.noteBacklinks, note.path) : Promise.resolve(null),
    ]);
    if (destroyed || sequence !== contextSequence || state.note !== note) {
      return { ok: false, ignored: true };
    }
    elements.noteContext.hidden = false;
    renderFrontmatter(frontmatter, note);
    renderLinks(links);
    renderBacklinks(backlinks);
    return { ok: true };
  }

  // ---- the workflow ---------------------------------------------------------

  async function openVault() {
    if (state.saving || openingVault || confirming) return { ok: false, ignored: true };
    if (state.dirty && !(await confirmDiscardIfDirty())) {
      setStatus('Save or discard the current note before opening another vault.', 'warning');
      return { ok: false, canceled: true };
    }

    openingVault = true;
    readSequence += 1;
    elements.textarea.readOnly = true;
    const result = await callApi(api.openVault);
    elements.textarea.readOnly = false;
    openingVault = false;
    if (!result?.ok) {
      if (result?.canceled) return result;
      showBanner(`Could not open the vault: ${errorMessage(result, 'unknown error')}`, {});
      setStatus(`Could not open vault: ${errorMessage(result, 'unknown error')}`, 'error');
      return result;
    }

    state.vault = result.vault;
    view.setVault({
      name: result.vault.name,
      files: Array.isArray(result.vault.files) ? result.vault.files : [],
    });
    resetEditor();

    const count = Array.isArray(result.vault.files) ? result.vault.files.length : 0;
    const noun = count === 1 ? 'note' : 'notes';
    setStatus(`Opened ${displayName(result.vault.name)} · ${count} ${noun}`, 'ready');
    return result;
  }

  async function loadNoteFromDisk(notePath, { quiet = false } = {}) {
    const sequence = ++readSequence;
    const originalNote = state.note;
    const originalText = elements.textarea.value;
    const result = await callApi(api.readNote, notePath);
    if (destroyed || state.saving || sequence !== readSequence || state.note !== originalNote || elements.textarea.value !== originalText || openingVault) {
      setStatus('Note switch cancelled — edits kept.', 'warning');
      return { ok: false, canceled: true };
    }
    if (!result?.ok) {
      if (result?.error?.code === 'INVALID_ENCODING') {
        refuseNotUtf8(notePath);
        return result;
      }
      showBanner(`Could not open ${displayPath(notePath)}: ${errorMessage(result, 'unknown error')}`, {});
      setStatus('Could not open note', 'error');
      return result;
    }
    if (!result.note || result.note.path !== notePath) {
      showBanner('The note response did not match the requested path. The editor was not changed.', {});
      setStatus('Note identity mismatch — edits kept', 'error');
      return { ok: false, error: { code: 'NOTE_IDENTITY_MISMATCH' } };
    }
    applyNote(result.note);
    if (!quiet) setStatus(`Editing ${displayPath(notePath)}`, 'ready');
    refreshNoteContext();
    return result;
  }

  /**
   * Explain that the note was not opened, and leave every byte on disk alone.
   * The status bar stops claiming UTF-8 for a note Pumice refused to decode.
   */
  function refuseNotUtf8(notePath) {
    showBanner(notUtf8Message(notePath), {});
    setStatus(`Not opened — “${displayPath(notePath)}” is not UTF-8`, 'warning');
    if (!state.note) setStatusMeta(STATUS_META_NOT_UTF8);
  }

  async function openNote(notePath) {
    if (state.saving || openingVault || confirming) return { ok: false, ignored: true };
    if (destroyed) return { ok: false, ignored: true };
    if (typeof notePath !== 'string' || notePath.trim() === '') return { ok: false, ignored: true };
    if (state.note && state.note.path === notePath) return { ok: true, unchanged: true };

    const listed = listedFile(notePath);
    if (listed && listed.utf8 === false) {
      refuseNotUtf8(notePath);
      return { ok: false, error: { code: 'INVALID_ENCODING', message: notUtf8Message(notePath) } };
    }

    if (state.dirty && !(await confirmDiscardIfDirty())) {
      setStatus('Save or discard the current note before switching notes.', 'warning');
      return { ok: false, canceled: true };
    }
    return loadNoteFromDisk(notePath);
  }

  async function save({ force = false } = {}) {
    if (destroyed || !state.note || state.saving || openingVault || confirming) return { ok: false, ignored: true };

    // Any pending navigation/reload must not apply while this save is in flight.
    readSequence += 1;
    const savedNote = state.note;
    const { path: notePath, version } = savedNote;
    const editorText = normalizeEol(elements.textarea.value);
    if (savedNote.eol.style === 'mixed' && editorText !== savedNote.normalized) {
      showBanner('This note has mixed line endings. Saving edits could change untouched endings, so Pumice refused the save. Your draft remains here; copy it elsewhere and use an editor that preserves mixed line endings.', {});
      setStatus('Save refused — mixed line endings', 'warning');
      return { ok: false, error: { code: 'MIXED_LINE_ENDINGS' } };
    }
    // The textarea can only change line endings; put the note's own endings
    // back, and never rewrite a note whose text the user did not change.
    const content =
      editorText === state.note.normalized
        ? state.note.content
        : restoreEol(editorText, state.note.eol);
    const expectedVersion = force ? null : version;

    state.saving = true;
    onDirtyChange(true);
    updateButtons();

    const result = await callApi(api.writeNote, notePath, content, expectedVersion);
    state.saving = false;

    if (state.note !== savedNote || destroyed) {
      onDirtyChange(state.dirty || state.saving);
      return { ok: false, error: { code: 'STALE_SAVE', message: 'Save completed after the editor changed; verify the file on disk.' } };
    }
    if (result?.ok) {
      const saved = result.note ?? {};
      state.note = {
        ...state.note,
        ...saved,
        path: notePath,
        content,
        normalized: normalizeEol(content),
        eol: analyzeEol(content),
      };
      state.externalChange = false;
      hideBanner();
      // Text typed while the save was in flight must stay dirty.
      const stillDirty = normalizeEol(elements.textarea.value) !== state.note.normalized;
      setDirty(stillDirty, { updateStatus: false });
      setStatus(
        stillDirty ? `Saved ${displayPath(notePath)} — newer edits not yet saved` : `Saved ${displayPath(notePath)}`,
        stillDirty ? 'warning' : 'ready',
      );
      updateButtons();
      refreshNoteContext();
      return result;
    }

    setDirty(normalizeEol(elements.textarea.value) !== state.note.normalized, { updateStatus: false });
    const error = result?.error ?? {};
    if (error.code === 'CONFLICT') {
      state.externalChange = true;
      const why = error.reason === 'deleted' ? 'was deleted on disk' : 'changed on disk';
      showBanner(
        `“${displayPath(notePath)}” ${why} since you opened it. Nothing was overwritten. ` +
          'Reload the note from disk, or overwrite it with the version in this editor.',
        { reload: true, overwrite: true },
      );
      setStatus('Note changed on disk — not saved', 'warning');
    } else if (error.code === 'INVALID_ENCODING') {
      // The note stopped being UTF-8 (or was never editable) after it was read.
      showBanner(
        `“${displayPath(notePath)}” is not UTF-8 on disk. Pumice will not rewrite its bytes, ` +
          'so the save was refused. Your edits are still in the editor.',
        {},
      );
      setStatus('Save refused — note is not UTF-8', 'warning');
    } else {
      showBanner(
        `Could not save ${displayPath(notePath)}: ${errorMessage(result, 'unknown error')}. ` +
          'Your edits are still in the editor.',
        {},
      );
      setStatus('Save failed — edits kept', 'error');
    }
    updateButtons();
    return result;
  }

  async function overwrite() {
    if (!state.note || destroyed) return { ok: false, ignored: true };
    if (state.saving || openingVault || confirming) return { ok: false, ignored: true };
    const confirmed = await confirmAction(
      `Overwrite “${displayPath(state.note.path)}” on disk with the text in this editor?`,
      { title: 'Overwrite note on disk?', acceptLabel: 'Overwrite' },
    );
    if (!confirmed) return { ok: false, canceled: true };
    return save({ force: true });
  }

  async function reload({ quiet = false } = {}) {
    if (state.saving || openingVault || confirming) return { ok: false, ignored: true };
    if (!state.note || destroyed) return { ok: false, ignored: true };
    if (!quiet && state.dirty && !(await confirmDiscardIfDirty())) {
      setStatus('Reload cancelled — edits kept.', 'warning');
      return { ok: false, canceled: true };
    }

    const sequence = ++readSequence;
    const notePath = state.note.path;
    const initialNote = state.note;
    const initialText = elements.textarea.value;
    const result = await callApi(api.readNote, notePath);
    if (destroyed || sequence !== readSequence || state.saving || openingVault || state.note !== initialNote) return { ok: false, ignored: true };
    if (elements.textarea.value !== initialText) {
      state.externalChange = true;
      showBanner(`“${displayPath(notePath)}” changed on disk while you were editing. Reload or overwrite explicitly.`, { reload: true, overwrite: true });
      setStatus('Note changed on disk — unsaved edits kept', 'warning');
      return { ok: false, canceled: true };
    }
    if (!result?.ok) {
      if (result?.error?.code === 'ENOENT') {
        state.externalChange = true;
        showBanner(
          `“${displayPath(notePath)}” was deleted on disk. Your copy is still in the editor; ` +
            'use Overwrite to recreate it, or keep a copy elsewhere.',
          { reload: false, overwrite: true },
        );
        setStatus('Note deleted on disk — edits kept', 'warning');
      } else {
        showBanner(`Could not reload ${displayPath(notePath)}: ${errorMessage(result, 'unknown error')}.`, {});
        setStatus('Reload failed', 'error');
      }
      return result;
    }

    if (!result.note || result.note.path !== notePath) {
      showBanner('The reload response did not match the requested path. The editor was not changed.', {});
      setStatus('Note identity mismatch — edits kept', 'error');
      return { ok: false, error: { code: 'NOTE_IDENTITY_MISMATCH' } };
    }
    applyNote(result.note);
    setStatus(quiet ? 'Reloaded after external change' : `Reloaded ${displayPath(notePath)}`, quiet ? 'warning' : 'ready');
    refreshNoteContext();
    return result;
  }

  async function checkForExternalChange() {
    if (destroyed || !state.note || state.saving || openingVault) return;
    const sequence = readSequence;
    const initialNote = state.note;
    const notePath = initialNote.path;
    const result = await callApi(api.statNote, notePath);
    if (destroyed || sequence !== readSequence || openingVault || state.note !== initialNote || state.saving) return;
    if (!result?.ok) {
      // stat() reads the bytes to hash them, so a note that stopped being
      // UTF-8 raises INVALID_ENCODING instead of reporting a version. That is
      // an external change too: say so, and keep the draft.
      if (result?.error?.code === 'INVALID_ENCODING' && !state.externalChange) {
        state.externalChange = true;
        showBanner(
          `“${displayPath(notePath)}” is not UTF-8 on disk any more (it changed outside Pumice). ` +
            'Pumice will not rewrite its bytes, so the save is refused. Your edits are still in the editor.',
          {},
        );
        setStatus('Note changed on disk — now not UTF-8', 'warning');
      }
      return;
    }

    if (result.note === null) {
      if (!state.externalChange) {
        state.externalChange = true;
        showBanner(
          `“${displayPath(notePath)}” was deleted on disk. Your copy is still in the editor.`,
          { reload: false, overwrite: true },
        );
        setStatus('Note deleted on disk', 'warning');
      }
      return;
    }

    if (result.note.version === state.note.version) return;

    if (state.dirty) {
      state.externalChange = true;
      showBanner(
        `“${displayPath(notePath)}” changed on disk while you were editing. A checked save ` +
          'should detect this change; reload to take the disk version, or overwrite explicitly.',
        { reload: true, overwrite: true },
      );
      setStatus('Note changed on disk — unsaved edits kept', 'warning');
      return;
    }

    // Nothing to lose: quietly take the version on disk.
    await reload({ quiet: true });
  }

  // ---- wiring ---------------------------------------------------------------

  /**
   * Dirty-close guard, renderer half. Cancelling `beforeunload` is what makes
   * Electron emit `will-prevent-unload` on the window; the main process
   * (src/main/close-guard.js) then asks the user before discarding the draft.
   */
  const hostWindow = document.defaultView;
  function handleBeforeUnload(event) {
    if (!state.dirty) return undefined;
    event.preventDefault();
    event.returnValue = 'Unsaved changes in Pumice';
    return event.returnValue;
  }

  if (hostWindow && typeof hostWindow.addEventListener === 'function') {
    hostWindow.addEventListener('beforeunload', handleBeforeUnload);
  }

  function handleInput() {
    if (destroyed || !state.note || state.saving || openingVault) return;
    setDirty(normalizeEol(elements.textarea.value) !== state.note.normalized);
    // The preview shows the draft, so it has to follow every keystroke.
    refreshPreview();
  }

  function handleFileClick(event) {
    const item = event.target?.closest?.('li.file-item');
    if (!item || !elements.fileItems.contains(item)) return;
    openNote(item.dataset.path);
  }

  function handleFileKeydown(event) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const item = event.target?.closest?.('li.file-item');
    if (!item) return;
    event.preventDefault();
    openNote(item.dataset.path);
  }

  function handleSaveClick() {
    save();
  }

  function handleReloadClick() {
    reload();
  }

  function handleOverwriteClick() {
    overwrite();
  }

  function handleShortcut(event) {
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
    const key = typeof event.key === 'string' ? event.key.toLowerCase() : '';
    if (key !== 's' || !state.note) return;
    event.preventDefault();
    save();
  }

  function handleModeClick(event) {
    const button = event.currentTarget;
    for (const [mode, candidate] of Object.entries(elements.modeButtons)) {
      if (candidate === button) {
        setMode(mode);
        return;
      }
    }
  }

  function handleSearchSubmit(event) {
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    search(elements.searchInput.value);
  }

  function handleSearchInput() {
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchTimer = null;
      search(elements.searchInput.value);
    }, SEARCH_DEBOUNCE_MS);
  }

  function handleSearchCaseChange() {
    if (elements.searchInput.value.trim() === '') return;
    search(elements.searchInput.value);
  }

  function handleSearchResultClick(event) {
    const button = event.target?.closest?.('button.search-result-button');
    if (!button || !elements.searchResults.contains(button)) return;
    const item = button.closest('li.search-result');
    if (!item) return;
    openSearchMatch({
      relativePath: item.dataset.path,
      lineNumber: Number(item.dataset.line),
      start: Number(item.dataset.start),
      end: Number(item.dataset.end),
    });
  }

  function handleLinkClick(event) {
    const button = event.target?.closest?.('button.link-button');
    if (!button) return;
    const target = button.dataset.target;
    if (!target) return;
    if (button.dataset.resolved !== 'true') {
      setStatus(`Linked note “${displayName(target)}” was not found in this vault.`, 'warning');
      return;
    }
    const line = button.dataset.line === '' || button.dataset.line === undefined
      ? null
      : Number(button.dataset.line);
    followLink(target, line);
  }

  // The preview announces wiki links and relative Markdown links as events;
  // this controller is the only listener that turns them into a note switch.
  function handleOpenNoteEvent(event) {
    if (destroyed) return;
    const target = event?.detail?.target;
    if (typeof target !== 'string' || target.trim() === '') return;
    followLink(target, null);
  }

  function handleOpenExternalEvent(event) {
    if (destroyed) return;
    const href = event?.detail?.href;
    if (typeof href !== 'string' || schemeOf(href)) return;
    const target = href.split('#')[0];
    if (target.trim() === '') return;
    followLink(target, null);
  }

  elements.fileItems.addEventListener('click', handleFileClick);
  elements.fileItems.addEventListener('keydown', handleFileKeydown);
  elements.textarea.addEventListener('input', handleInput);
  elements.saveButton.addEventListener('click', handleSaveClick);
  elements.reloadButton.addEventListener('click', handleReloadClick);
  elements.bannerReload.addEventListener('click', handleReloadClick);
  elements.bannerOverwrite.addEventListener('click', handleOverwriteClick);
  for (const button of Object.values(elements.modeButtons)) {
    button.addEventListener('click', handleModeClick);
  }
  elements.searchForm.addEventListener('submit', handleSearchSubmit);
  elements.searchInput.addEventListener('input', handleSearchInput);
  elements.searchCase.addEventListener('change', handleSearchCaseChange);
  elements.searchResults.addEventListener('click', handleSearchResultClick);
  elements.linkList.addEventListener('click', handleLinkClick);
  elements.backlinkList.addEventListener('click', handleLinkClick);
  document.addEventListener(WIKI_LINK_EVENT, handleOpenNoteEvent);
  document.addEventListener(EXTERNAL_LINK_EVENT, handleOpenExternalEvent);
  document.addEventListener('keydown', handleShortcut);
  updateButtons();

  function destroy() {
    destroyed = true;
    if (searchTimer) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    elements.fileItems.removeEventListener('click', handleFileClick);
    elements.fileItems.removeEventListener('keydown', handleFileKeydown);
    elements.textarea.removeEventListener('input', handleInput);
    elements.saveButton.removeEventListener('click', handleSaveClick);
    elements.reloadButton.removeEventListener('click', handleReloadClick);
    elements.bannerReload.removeEventListener('click', handleReloadClick);
    elements.bannerOverwrite.removeEventListener('click', handleOverwriteClick);
    for (const button of Object.values(elements.modeButtons)) {
      button.removeEventListener('click', handleModeClick);
    }
    elements.searchForm.removeEventListener('submit', handleSearchSubmit);
    elements.searchInput.removeEventListener('input', handleSearchInput);
    elements.searchCase.removeEventListener('change', handleSearchCaseChange);
    elements.searchResults.removeEventListener('click', handleSearchResultClick);
    elements.linkList.removeEventListener('click', handleLinkClick);
    elements.backlinkList.removeEventListener('click', handleLinkClick);
    document.removeEventListener(WIKI_LINK_EVENT, handleOpenNoteEvent);
    document.removeEventListener(EXTERNAL_LINK_EVENT, handleOpenExternalEvent);
    preview.destroy();
    document.removeEventListener('keydown', handleShortcut);
    if (hostWindow && typeof hostWindow.removeEventListener === 'function') {
      hostWindow.removeEventListener('beforeunload', handleBeforeUnload);
    }
  }

  function getState() {
    return {
      vault: state.vault ? state.vault.name : null,
      note: state.note ? state.note.path : null,
      version: state.note ? state.note.version : null,
      dirty: state.dirty,
      saving: state.saving,
      externalChange: state.externalChange,
      bannerVisible: !elements.banner.hidden,
      mode: state.mode,
      previewVisible: !elements.preview.hidden,
      searchState: elements.searchState.dataset.state,
      searchMatches: elements.searchResults.querySelectorAll('li.search-result').length,
      contextVisible: !elements.noteContext.hidden,
    };
  }

  return {
    checkForExternalChange,
    destroy,
    getState,
    jumpToLine,
    openNote,
    openVault,
    overwrite,
    refreshNoteContext,
    reload,
    save,
    search,
    setMode,
  };
}
