/**
 * Renderer controller for the first Pumice editing workflow.
 *
 * Responsibilities:
 *  - ask the main process to open a vault, then render its Markdown files
 *  - load a note into the textarea and mark it dirty while the text differs
 *  - save through the vault API with the version the note was read at
 *  - create an empty note and rename a note through explicit path dialogs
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
import { vaultImageSrc } from './asset-url';
import { displayName, displayPath } from './ui';

const EMPTY_TITLE = 'Nothing open';
const DIRTY_LABEL = 'Unsaved changes';
const STATUS_META_UTF8 = 'Markdown · UTF-8';
const STATUS_META_NOT_UTF8 = 'Markdown · not UTF-8';
const DEFAULT_NEW_PATH = 'untitled.md';
const DEFAULT_NEW_FOLDER = 'new-folder';
const EXTENSION_GUIDANCE =
  'Pumice only edits Markdown notes. Use a .md, .markdown, .mdown or .mkd extension.';
const EEXIST_MESSAGE = 'A note with that name already exists.';
const DISCARD_BEFORE_CREATE = 'Save or discard the current note before creating another.';
const FOLDER_EXISTS_MESSAGE = 'A folder with that path already exists.';
const NOTE_EXISTS_MESSAGE = 'A note already exists at that path. Nothing was overwritten.';
const PARENT_MISSING_MESSAGE =
  'The destination folder does not exist. Pumice does not create parent folders, so create it first.';
const SECURITY_MESSAGE =
  'Pumice refused that path: it is the vault root, escapes the vault, or reaches through a symbolic link.';
const ENOTEMPTY_MESSAGE = 'That folder is not empty. Use “Delete folder and contents” to remove it.';
const NOTE_CREATE_HELP =
  'Use / to put the note in a subfolder, for example daily/2026-12-05.md. Markdown extensions only: ' +
  'md, markdown, mdown, mkd. Pumice does not create folders yet, so the folder must already exist.';
const NOTE_RENAME_HELP =
  'Rename this note inside its vault. The folder must already exist and an existing note is never overwritten.';
const NOTE_MOVE_HELP =
  'Move this note to another folder. The destination folder must already exist — Pumice does not create ' +
  'folders for you — and an existing note at the destination is never overwritten.';
const FOLDER_CREATE_HELP =
  'Vault-relative folder path, for example daily or projects/2026. Every parent folder must already exist.';
const FOLDER_RENAME_HELP =
  'Rename the folder and everything inside it. Pumice never overwrites an existing folder, and paths ' +
  'containing “..” or an absolute path are refused.';
/** Dialog copy per path operation; the same dialog serves all of them. */
const PATH_DIALOGS = {
  create: { title: 'New note', submit: 'Create', help: NOTE_CREATE_HELP },
  rename: { title: 'Rename note', submit: 'Rename', help: NOTE_RENAME_HELP },
  move: { title: 'Move note', submit: 'Move', help: NOTE_MOVE_HELP },
  'create-folder': { title: 'New folder', submit: 'Create folder', help: FOLDER_CREATE_HELP },
  'rename-folder': { title: 'Rename folder', submit: 'Rename folder', help: FOLDER_RENAME_HELP },
};
const SEARCH_DEBOUNCE_MS = 180;
const SEARCH_SUMMARY_LIMIT = 500;
const SEARCH_SNIPPET_BEFORE = 48;
const SEARCH_SNIPPET_AFTER = 72;

/** Editor views. `source` is the textarea, `preview` the rendered note. */
const VIEW_MODES = ['source', 'split', 'preview'];

const MARKDOWN_EXTENSIONS = ['.markdown', '.mdown', '.mkd', '.md'];

/**
 * Link targets and file paths are compared without their Markdown extension,
 * matching the core's normalization.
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

/**
 * Extract optional `tag:<name>` and `path:<prefix>` filter tokens from a
 * search box string without changing plain literal queries.
 */
export function parseSearchInput(rawText: string): {
  text: string;
  pathFilter?: string;
  tagFilter?: string;
} {
  let tagFilter: string | undefined;
  let pathFilter: string | undefined;
  const remaining: string[] = [];
  for (const token of rawText.split(/\s+/)) {
    if (!token) continue;
    if (/^tag:[^\s]+$/i.test(token)) {
      tagFilter = token.slice(4).replace(/^#+/, '');
    } else if (/^path:[^\s]+$/i.test(token)) {
      pathFilter = token.slice(5);
    } else {
      remaining.push(token);
    }
  }
  const out: { text: string; pathFilter?: string; tagFilter?: string } = {
    text: remaining.join(' '),
  };
  if (pathFilter) out.pathFilter = pathFilter;
  if (tagFilter) out.tagFilter = tagFilter;
  return out;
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
    renameButton: requireElement(document, 'rename-note-button'),
    newNoteButton: requireElement(document, 'new-note-button'),
    newFolderButton: requireElement(document, 'new-folder-button'),
    moveButton: requireElement(document, 'move-note-button'),
    deleteNoteButton: requireElement(document, 'delete-note-button'),
    fileList: requireElement(document, 'file-list'),
    fileMenu: requireElement(document, 'file-menu'),
    pathDialog: requireElement(document, 'note-path-dialog'),
    pathForm: requireElement(document, 'note-path-form'),
    pathTitle: requireElement(document, 'note-path-title'),
    pathInput: requireElement(document, 'note-path-input'),
    pathHelp: requireElement(document, 'note-path-help'),
    pathError: requireElement(document, 'note-path-error'),
    pathSubmit: requireElement(document, 'note-path-submit'),
    pathCancel: requireElement(document, 'note-path-cancel'),
    dirtyBadge: requireElement(document, 'note-dirty'),
    statusText: requireElement(document, 'status-text'),
    banner: requireElement(document, 'editor-banner'),
    bannerText: requireElement(document, 'editor-banner-text'),
    bannerReload: requireElement(document, 'banner-reload-button'),
    bannerSaveCopy: document.querySelector('[data-testid="banner-save-copy-button"]') as HTMLButtonElement | null,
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
    // { kind: 'create' } or { kind: 'rename', from }. Non-null while the
    // path dialog is open; it also blocks the other navigation actions.
    pathMode: null,
    mode: 'source',
    folders: new Set<string>(),
    searchText: '',
  };
  // Right-click/Shift+F10 menu: { kind: 'note'|'folder'|'root', path } or null.
  const menuState = { target: null, opener: null };
  let destroyed = false;
  let openingVault = false;
  let confirming = false;
  let submittingPath = false;
  let readSequence = 0;
  let searchSequence = 0;
  let contextSequence = 0;
  let searchTimer = null;
  let updateLinksEnabled = false;
  let linkIndex: { files: any[]; byStem: Map<string, string>; byName: Map<string, string[]> } | null = null;
  let externalListeners: Array<(event: { type: string; detail?: any }) => void> = [];
  let previewRenderedHook: ((container: HTMLElement, notePath: string | null) => void) | null = null;
  let previewResolverHook: { isResolved?: (target: string) => boolean; resolveEmbed?: (target: string, depth: number) => string | null | undefined } = {};
  let externalSaveCopyHook: (() => void | Promise<unknown>) | null = null;

  function emitExternal(type: string, detail?: any) {
    for (const listener of [...externalListeners]) {
      try { listener({ type, detail }); } catch { /* listener error never breaks editor */ }
    }
  }

  // The preview never navigates and never touches the filesystem: wiki-link and
  // external-link clicks are announced as `pumice:open-note` /
  // `pumice:open-external` events that bubble to `document`. Images are
  // rewritten to the shell's local image protocol, which revalidates the path
  // against the open vault.
  const preview = createMarkdownPreview({
    document,
    container: elements.preview,
    imageUrl: (path: string, notePath?: string | null) =>
      vaultImageSrc(path, notePath ?? (state.note ? state.note.path : null)),
    isResolved: (target: string) =>
      previewResolverHook.isResolved ? previewResolverHook.isResolved(target) : Boolean(resolveLinkTarget(target)),
    resolveEmbed: (target: string, depth: number) =>
      previewResolverHook.resolveEmbed ? previewResolverHook.resolveEmbed(target, depth) : null,
  });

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

  function showBanner(message, { reload = false, overwrite = false, saveCopy = false } = {}) {
    elements.bannerText.textContent = message;
    elements.bannerReload.hidden = !reload;
    if (elements.bannerSaveCopy) elements.bannerSaveCopy.hidden = !saveCopy;
    elements.bannerOverwrite.hidden = !overwrite;
    elements.banner.hidden = false;
  }

  function hideBanner() {
    elements.banner.hidden = true;
    elements.bannerText.textContent = '';
    elements.bannerReload.hidden = false;
    if (elements.bannerSaveCopy) elements.bannerSaveCopy.hidden = true;
    elements.bannerOverwrite.hidden = true;
  }

  function updateButtons() {
    const busy = state.saving || openingVault || confirming || state.pathMode !== null;
    elements.saveButton.disabled = !(state.note && state.dirty) || state.saving;
    elements.reloadButton.disabled = !state.note || state.saving;
    elements.renameButton.disabled = !state.note || busy;
    elements.moveButton.disabled = !state.note || busy;
    elements.deleteNoteButton.disabled = !state.note || busy;
    // Creation needs an open vault; the sidebar button says so before use.
    elements.newNoteButton.disabled = !state.vault || busy;
    elements.newFolderButton.disabled = !state.vault || busy;
    elements.pathSubmit.disabled = submittingPath;
    const noNote = destroyed || !state.note;
    for (const button of Object.values(elements.modeButtons)) button.disabled = noNote;
    const noVault = destroyed || !state.vault;
    // Opening a vault shows the form; from then on the sidebar decides.
    if (noVault) elements.searchForm.hidden = true;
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
    if (previewRenderedHook) previewRenderedHook(elements.preview, state.note.path);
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
    emitExternal('mode-changed', { mode });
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
    emitExternal('dirty-changed', { path: state.note?.path ?? null, dirty, saving: state.saving });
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
    closePathDialog();
    closeFileMenu();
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
      showBanner('This note has mixed line endings. Pumice cannot save edits without risking changes to untouched endings. Use another editor or save a copy.', { saveCopy: Boolean(externalSaveCopyHook) });
    }
    markActive(note.path);
    setDirty(false, { updateStatus: false });
    updateButtons();
    emitExternal('note-applied', { note: state.note });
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

  // ---- creating and renaming ------------------------------------------------

  function setPathError(message) {
    elements.pathError.textContent = message ?? '';
    elements.pathError.hidden = !message;
  }

  function notePathErrorMessage(result, kind) {
    const code = result?.error?.code;
    if (code === 'EEXIST') return EEXIST_MESSAGE;
    if (code === 'NOT_MARKDOWN') return EXTENSION_GUIDANCE;
    if (kind === 'rename' && code === 'ENOENT') {
      return 'That note is no longer on disk. Reload the vault list and try again.';
    }
    return errorMessage(result, 'unknown error');
  }

  /**
   * Human text for a lifecycle failure, always suffixed with the core's error
   * code so the user (and the tests) can see exactly what the vault said.
   */
  function lifecycleErrorMessage(result, kind = 'note') {
    const code = typeof result?.error?.code === 'string' ? result.error.code : 'BRIDGE_ERROR';
    const base = (() => {
      switch (code) {
        case 'EEXIST':
          return kind === 'folder' ? FOLDER_EXISTS_MESSAGE : NOTE_EXISTS_MESSAGE;
        case 'ENOENT':
          return PARENT_MISSING_MESSAGE;
        case 'SECURITY':
          return SECURITY_MESSAGE;
        case 'ENOTEMPTY':
          return ENOTEMPTY_MESSAGE;
        case 'EISDIR':
          return 'That path is a folder, not a note.';
        case 'ENOTDIR':
          return 'That path is not a folder.';
        case 'NOT_MARKDOWN':
          return EXTENSION_GUIDANCE;
        case 'INVALID_PATH':
          // Client-side shape rejections carry their own specific text.
          return result?.error?.message ?? 'Enter a vault-relative path.';
        case 'NO_VAULT':
          return 'Open a vault first.';
        default:
          return errorMessage(result, 'unknown error');
      }
    })();
    return `${base} [${code}]`;
  }

  /** What a rename or move did to links elsewhere, for the status bar. */
  function linkRefactorNote(result) {
    const updated = Number(result.updatedLinks) || 0;
    const failed = Array.isArray(result.failedNotes) ? result.failedNotes : [];
    let note = updated > 0 ? ` · updated ${updated} link${updated === 1 ? '' : 's'}` : '';
    if (failed.length > 0) {
      note += ` · links not updated in ${failed.map((path) => displayPath(path)).join(', ')}`;
    }
    return { note, failed: failed.length > 0 };
  }

  /**
   * A rename can rewrite links inside the open note on disk. Take that version
   * when there is nothing to lose; otherwise say where the change came from.
   */
  async function takeOwnLinkUpdate(result) {
    const updated = Array.isArray(result.updatedNotes) ? result.updatedNotes : [];
    if (!state.note || !updated.includes(state.note.path)) return;
    const status = elements.statusText;
    const [message, level] = [status.textContent, status.dataset.state];
    if (!state.dirty) {
      await reload({ quiet: true });
    } else {
      state.externalChange = true;
      showBanner(
        `Pumice updated links inside “${displayPath(state.note.path)}” on disk while it had unsaved edits here. ` +
          'Overwrite keeps your edits with the old links; Reload takes the updated file and drops the edits.',
        { reload: true, overwrite: true, saveCopy: Boolean(externalSaveCopyHook) },
      );
    }
    setStatus(message, level);
  }

  /** Client-side shape check. The core stays the authority on the filesystem. */
  function pathProblem(rawPath, { folder = false } = {}) {
    const value = typeof rawPath === 'string' ? rawPath : '';
    if (value.trim() === '') return 'Enter a vault-relative path.';
    if (value.includes('\0')) return 'That path contains an invalid character.';
    if (/^(?:[A-Za-z]:[\\/]|[\\/]|\\\\)/.test(value)) {
      return 'Use a path relative to the vault, not an absolute path.';
    }
    for (const part of value.split('/')) {
      if (part === '..') return 'Paths cannot contain “..” — stay inside the vault.';
    }
    const segments = value.split('/').filter(part => part !== '.' && part !== '');
    if (segments.length === 0) {
      return folder
        ? 'Choose a folder below the vault root; the root itself cannot be renamed or deleted.'
        : 'Enter a note path.';
    }
    return null;
  }

  function notesUnder(folderPath) {
    const files = state.vault && Array.isArray(state.vault.files) ? state.vault.files : [];
    return files.filter(file => typeof file?.path === 'string' && file.path.startsWith(`${folderPath}/`));
  }

  /** Re-list the vault, keeping the open note's row active. Never throws. */
  async function refreshFileList() {
    if (!state.vault) return { ok: false, error: { code: 'NO_VAULT' } };
    const result = await callApi(api.listNotes);
    const files = result?.ok ? result.files : null;
    if (!Array.isArray(files)) {
      return { ok: false, error: result?.error ?? { code: 'BRIDGE_ERROR' } };
    }
    state.vault = { ...state.vault, files, warnings: Array.isArray(result.warnings) ? result.warnings : state.vault.warnings };
    view.setVault({ name: state.vault.name, files, folders: [...state.folders] });
    markActive(state.note ? state.note.path : null);
    emitExternal('list-refreshed', { files, warnings: result.warnings ?? [] });
    return { ok: true, files, warnings: result.warnings ?? [] };
  }

  function folderKey(folderPath) {
    return `${folderPath}/`;
  }

  /** Remember a folder and every ancestor so an empty folder row is visible. */
  function rememberFolder(folderPath) {
    const parts = folderPath.split('/');
    let current = '';
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      state.folders.add(current);
    }
  }

  function forgetFoldersUnder(folderPath) {
    const prefix = folderKey(folderPath);
    for (const folder of [...state.folders]) {
      if (folder === folderPath || folder.startsWith(prefix)) state.folders.delete(folder);
    }
  }

  function remapFolders(from, to) {
    const prefix = folderKey(from);
    const next = new Set<string>();
    for (const folder of state.folders) {
      if (folder === from) next.add(to);
      else if (folder.startsWith(prefix)) next.add(`${to}${folder.slice(from.length)}`);
      else next.add(folder);
    }
    state.folders = next;
    rememberFolder(to);
  }

  function closePathDialog() {
    if (state.pathMode === null) return;
    state.pathMode = null;
    submittingPath = false;
    setPathError('');
    if (elements.pathDialog.open) elements.pathDialog.close();
    updateButtons();
  }

  function openPathDialog(kind, { from = null, prefix = '' } = {}) {
    if (destroyed || state.pathMode !== null || state.saving || openingVault || confirming) return false;
    const copy = PATH_DIALOGS[kind];
    if (!copy) return false;
    if (kind === 'create' && !state.vault) return false;
    if (kind === 'create-folder' && !state.vault) return false;
    if (kind === 'rename' && !state.note && !from) return false;
    if (kind === 'rename-folder' && !from) return false;

    const source = from ?? (state.note ? state.note.path : null);
    state.pathMode = { kind, from: source };
    elements.pathTitle.textContent = copy.title;
    elements.pathSubmit.textContent = copy.submit;
    elements.pathHelp.textContent = copy.help;
    if (kind === 'create') elements.pathInput.value = prefix ? `${prefix}/${DEFAULT_NEW_PATH}` : DEFAULT_NEW_PATH;
    else if (kind === 'create-folder') elements.pathInput.value = prefix ? `${prefix}/${DEFAULT_NEW_FOLDER}` : DEFAULT_NEW_FOLDER;
    else elements.pathInput.value = source ?? '';
    setPathError('');
    updateButtons();
    try {
      elements.pathDialog.showModal();
    } catch (error) {
      state.pathMode = null;
      updateButtons();
      setStatus(`Could not open the path dialog: ${error instanceof Error ? error.message : String(error)}`, 'error');
      return false;
    }
    if (typeof elements.pathInput.focus === 'function') elements.pathInput.focus();
    if (typeof elements.pathInput.select === 'function') elements.pathInput.select();
    return true;
  }

  /**
   * Create an empty note and, when it worked, open it.
   *
   * A dirty editor is confirmed before anything is written, so declining the
   * discard leaves the vault untouched. The note is read back from the vault
   * listing rather than trusting the typed path, and the dialog decides
   * whether to stay open on failure.
   */
  async function createNote(rawPath) {
    if (destroyed || state.saving || openingVault || confirming) return { ok: false, ignored: true };
    if (!state.vault) {
      return { ok: false, error: { code: 'NO_VAULT', message: 'Open a vault before creating a note.' } };
    }
    const notePath = typeof rawPath === 'string' ? rawPath : '';
    if (notePath.trim() === '') {
      return { ok: false, error: { code: 'INVALID_PATH', message: 'Enter a note path.' } };
    }
    if (state.dirty && !(await confirmDiscardIfDirty())) {
      setStatus(DISCARD_BEFORE_CREATE, 'warning');
      return { ok: false, canceled: true };
    }

    const result = await callApi(api.createNote, notePath, '');
    if (!result?.ok) {
      const message = notePathErrorMessage(result, 'create');
      setStatus(`Could not create ${displayPath(notePath)}: ${message}`, 'error');
      return result;
    }

    const created = result.note ?? {};
    const createdPath = typeof created.path === 'string' && created.path !== '' ? created.path : notePath;
    const refreshed = await refreshFileList();
    const opened = await loadNoteFromDisk(createdPath);
    const refreshNote = refreshed.ok ? '' : ' · file list could not be refreshed';
    if (opened?.ok) {
      setStatus(`Created ${displayPath(createdPath)}${refreshNote}`, refreshed.ok ? 'ready' : 'warning');
    } else {
      setStatus(
        `Created ${displayPath(createdPath)}, but it could not be opened${refreshNote}`,
        refreshed.ok ? 'error' : 'warning',
      );
    }
    return result;
  }

  /**
   * Rename a note and keep the open editor consistent with the new path.
   *
   * Renaming does not change bytes, so a clean note stays clean and a dirty
   * note keeps its text and dirty state under the new path; the next save uses
   * the returned on-disk version. If the version returned by the rename does
   * not match the version the editor last read, the bytes changed on disk
   * before the rename: the old version is kept so a checked save still
   * reports the conflict instead of silently overwriting newer text.
   */
  async function renameNote(from, to) {
    if (destroyed || state.saving || openingVault || confirming) return { ok: false, ignored: true };
    if (typeof from !== 'string' || from === '') {
      return { ok: false, error: { code: 'INVALID_PATH', message: 'Open a note before renaming it.' } };
    }
    const toPath = typeof to === 'string' ? to : '';
    if (toPath.trim() === '') {
      return { ok: false, error: { code: 'INVALID_PATH', message: 'Enter a note path.' } };
    }

    const result = updateLinksEnabled
      ? await callApi(api.renameNote, from, toPath, { updateLinks: true })
      : await callApi(api.renameNote, from, toPath);
    if (!result?.ok) {
      const message = notePathErrorMessage(result, 'rename');
      setStatus(`Could not rename ${displayPath(from)}: ${message}`, 'error');
      return result;
    }

    const renamed = result.note ?? {};
    const renamedPath = typeof renamed.path === 'string' && renamed.path !== '' ? renamed.path : toPath;
    let changedOnDisk = false;
    if (state.note && state.note.path === from) {
      const renamedVersion = typeof renamed.version === 'string' ? renamed.version : null;
      // A new version can also be this rename updating the note's own links.
      const ownUpdate = Array.isArray(result.updatedNotes) && result.updatedNotes.includes(renamedPath);
      changedOnDisk = !ownUpdate && renamedVersion !== null && renamedVersion !== state.note.version;
      state.note = {
        ...state.note,
        path: renamedPath,
        name: renamed.name ?? state.note.name,
        version: changedOnDisk || ownUpdate ? state.note.version : renamedVersion ?? state.note.version,
        size: renamed.size ?? state.note.size,
        mtimeMs: renamed.mtimeMs ?? state.note.mtimeMs,
      };
      elements.documentTitle.textContent = displayPath(renamedPath);
      elements.documentTitle.title = elements.documentTitle.textContent;
      // Keep the dirty badge and buttons truthful for the same editor text.
      setDirty(state.dirty, { updateStatus: false });
      if (changedOnDisk) {
        state.externalChange = true;
        showBanner(
          `“${displayPath(renamedPath)}” was changed on disk before it was renamed. Your edits are still ` +
            'unsaved and the save check still expects the version you read, so a checked save will report ' +
            'the conflict instead of overwriting the newer text.',
          { reload: true, overwrite: true },
        );
      }
    }

    const refreshed = await refreshFileList();
    const refreshNote = refreshed.ok ? '' : ' · file list could not be refreshed';
    const dirtyNote = state.note && state.note.path === renamedPath && state.dirty
      ? ' — unsaved edits are still unsaved'
      : '';
    const links = linkRefactorNote(result);
    setStatus(
      `Renamed ${displayPath(from)} to ${displayPath(renamedPath)}${links.note}` +
        `${dirtyNote}${changedOnDisk ? ' — the file changed on disk during the rename' : ''}${refreshNote}`,
      refreshed.ok && !changedOnDisk && !links.failed ? 'ready' : 'warning',
    );
    emitExternal('note-renamed', { from, to: renamedPath, updatedLinks: result.updatedLinks ?? 0 });
    await takeOwnLinkUpdate(result);
    return result;
  }

  /**
   * Move a note to another existing folder and keep the editor, listing and
   * selection consistent. The core's `move_note` is a no-clobber rename that
   * never creates folders; a missing destination parent is reported, not
   * invented. The version the editor read is kept, so a note that changed on
   * disk still conflicts on the next checked save.
   */
  async function moveNote(from, to) {
    if (destroyed || state.saving || openingVault || confirming) return { ok: false, ignored: true };
    if (typeof from !== 'string' || from === '') {
      return { ok: false, error: { code: 'INVALID_PATH', message: 'Open a note before moving it.' } };
    }
    const problem = pathProblem(to);
    if (problem) return { ok: false, error: { code: 'INVALID_PATH', message: problem } };

    const result = updateLinksEnabled
      ? await callApi(api.moveNote, from, to, { updateLinks: true })
      : await callApi(api.moveNote, from, to);
    if (!result?.ok) {
      setStatus(`Could not move ${displayPath(from)}: ${lifecycleErrorMessage(result, 'note')}`, 'error');
      return result;
    }

    const moved = result.note ?? {};
    const movedPath = typeof moved.path === 'string' && moved.path !== '' ? moved.path : to;
    if (state.note && state.note.path === from) {
      state.note = {
        ...state.note,
        path: movedPath,
        name: moved.name ?? state.note.name,
        size: moved.size ?? state.note.size,
        mtimeMs: moved.mtimeMs ?? state.note.mtimeMs,
      };
      elements.documentTitle.textContent = displayPath(movedPath);
      elements.documentTitle.title = elements.documentTitle.textContent;
      setDirty(state.dirty, { updateStatus: false });
    }

    const refreshed = await refreshFileList();
    const refreshNote = refreshed.ok ? '' : ' · file list could not be refreshed';
    const dirtyNote = state.note && state.note.path === movedPath && state.dirty
      ? ' — unsaved edits are still unsaved'
      : '';
    const links = linkRefactorNote(result);
    setStatus(
      `Moved ${displayPath(from)} to ${displayPath(movedPath)}${links.note}${dirtyNote}${refreshNote}`,
      refreshed.ok && !links.failed ? 'ready' : 'warning',
    );
    emitExternal('note-renamed', { from, to: movedPath, updatedLinks: result.updatedLinks ?? 0 });
    await takeOwnLinkUpdate(result);
    return result;
  }

  /**
   * Delete one note after an explicit confirmation that names the path.
   * A failing delete never touches the vault: the error code is surfaced and
   * the draft stays in the editor. Deleting the open note clears the editor.
   */
  async function deleteNote(notePath = state.note ? state.note.path : null) {
    if (destroyed || state.saving || openingVault || confirming) return { ok: false, ignored: true };
    if (!state.vault) {
      return { ok: false, error: { code: 'NO_VAULT', message: 'Open a vault before deleting a note.' } };
    }
    if (typeof notePath !== 'string' || notePath === '') {
      return { ok: false, error: { code: 'INVALID_PATH', message: 'Choose a note to delete.' } };
    }
    const isOpen = Boolean(state.note && state.note.path === notePath);
    const unsaved = isOpen && state.dirty ? ' The unsaved changes in the editor will be lost.' : '';
    const accepted = await confirmAction(
      `Move “${displayPath(notePath)}” to the system Trash?${unsaved}`,
      { title: 'Delete note?', acceptLabel: 'Delete note' },
    );
    if (!accepted) {
      setStatus('Delete cancelled — nothing was removed.', 'warning');
      return { ok: false, canceled: true };
    }

    const result = await callApi(api.deleteNote, notePath);
    if (!result?.ok) {
      const message = lifecycleErrorMessage(result, 'note');
      showBanner(`Could not delete ${displayPath(notePath)}: ${message}. The vault was not changed.`, {});
      setStatus(`Delete failed — ${message}`, 'error');
      return result;
    }

    if (isOpen) resetEditor();
    const refreshed = await refreshFileList();
    const refreshNote = refreshed.ok ? '' : ' · file list could not be refreshed';
    const verb = result.trashed === true ? 'Moved to Trash:' : 'Deleted';
    setStatus(`${verb} ${displayPath(notePath)}${refreshNote}`, refreshed.ok ? 'ready' : 'warning');
    emitExternal('note-deleted', { path: notePath, trashed: Boolean(result.trashed) });
    return result;
  }

  /** Create one folder below the vault root; parents must already exist. */
  async function createFolder(rawPath) {
    if (destroyed || state.saving || openingVault || confirming) return { ok: false, ignored: true };
    if (!state.vault) {
      return { ok: false, error: { code: 'NO_VAULT', message: 'Open a vault before creating a folder.' } };
    }
    const problem = pathProblem(rawPath, { folder: true });
    if (problem) return { ok: false, error: { code: 'INVALID_PATH', message: problem } };

    const result = await callApi(api.createFolder, rawPath);
    if (!result?.ok) {
      setStatus(`Could not create ${displayPath(rawPath)}: ${lifecycleErrorMessage(result, 'folder')}`, 'error');
      return result;
    }

    const created = result.folder ?? {};
    const folderPath = typeof created.path === 'string' && created.path !== '' ? created.path : rawPath;
    rememberFolder(folderPath);
    const refreshed = await refreshFileList();
    const refreshNote = refreshed.ok ? '' : ' · file list could not be refreshed';
    setStatus(`Created folder ${displayPath(folderPath)}${refreshNote}`, refreshed.ok ? 'ready' : 'warning');
    return result;
  }

  /**
   * Rename a folder without clobbering anything. Notes inside keep their
   * bytes and links keep working because only the folder segment changes; an
   * open note inside the folder is re-pointed at the new path so its next
   * save still addresses the right file.
   */
  async function renameFolder(from, to) {
    if (destroyed || state.saving || openingVault || confirming) return { ok: false, ignored: true };
    if (typeof from !== 'string' || from === '') {
      return { ok: false, error: { code: 'INVALID_PATH', message: 'Choose a folder to rename.' } };
    }
    const problem = pathProblem(to, { folder: true });
    if (problem) return { ok: false, error: { code: 'INVALID_PATH', message: problem } };

    const result = updateLinksEnabled
      ? await callApi(api.renameFolder, from, to, { updateLinks: true })
      : await callApi(api.renameFolder, from, to);
    if (!result?.ok) {
      setStatus(`Could not rename folder ${displayPath(from)}: ${lifecycleErrorMessage(result, 'folder')}`, 'error');
      return result;
    }

    const renamed = result.folder ?? {};
    const folderPath = typeof renamed.path === 'string' && renamed.path !== '' ? renamed.path : to;
    remapFolders(from, folderPath);
    if (state.note && state.note.path.startsWith(`${from}/`)) {
      const nextPath = `${folderPath}${state.note.path.slice(from.length)}`;
      state.note = { ...state.note, path: nextPath };
      elements.documentTitle.textContent = displayPath(nextPath);
      elements.documentTitle.title = elements.documentTitle.textContent;
      setDirty(state.dirty, { updateStatus: false });
    }

    const refreshed = await refreshFileList();
    const refreshNote = refreshed.ok ? '' : ' · file list could not be refreshed';
    const links = linkRefactorNote(result);
    setStatus(
      `Renamed folder ${displayPath(from)} to ${displayPath(folderPath)}${links.note}${refreshNote}`,
      refreshed.ok && !links.failed ? 'ready' : 'warning',
    );
    emitExternal('folder-renamed', { from, to: folderPath, updatedLinks: result.updatedLinks ?? 0 });
    await takeOwnLinkUpdate(result);
    return result;
  }

  /**
   * Delete a folder. Non-recursive deletes only succeed when the folder is
   * empty; recursive deletes ask for explicit confirmation, name the note
   * count, and are refused for the vault root, `.` and symlinked escapes by
   * the core. An open note inside the folder is cleared afterwards.
   */
  async function deleteFolder(folderPath, { recursive = false } = {}) {
    if (destroyed || state.saving || openingVault || confirming) return { ok: false, ignored: true };
    if (!state.vault) {
      return { ok: false, error: { code: 'NO_VAULT', message: 'Open a vault before deleting a folder.' } };
    }
    if (typeof folderPath !== 'string' || folderPath === '') {
      return { ok: false, error: { code: 'INVALID_PATH', message: 'Choose a folder to delete.' } };
    }
    const problem = pathProblem(folderPath, { folder: true });
    if (problem) {
      const code = /root/i.test(problem) ? 'SECURITY' : 'INVALID_PATH';
      setStatus(`Delete refused — ${problem} [${code}]`, 'error');
      return { ok: false, error: { code, message: problem } };
    }

    const notes = notesUnder(folderPath);
    const openInside = Boolean(state.note && state.note.path.startsWith(`${folderPath}/`));
    const unsaved = openInside && state.dirty ? ' The open note has unsaved changes that will be lost.' : '';
    const noun = notes.length === 1 ? 'note' : 'notes';
    const message = recursive
      ? `Move “${displayPath(folderPath)}” and everything inside it to the system Trash? That includes ` +
        `${notes.length} ${noun} and any other files.${unsaved}`
      : `Delete the empty folder “${displayPath(folderPath)}”? Pumice refuses if anything is still inside.${unsaved}`;
    const accepted = await confirmAction(message, {
      title: recursive ? 'Delete folder and contents?' : 'Delete folder?',
      acceptLabel: recursive ? 'Delete everything' : 'Delete folder',
    });
    if (!accepted) {
      setStatus('Delete cancelled — nothing was removed.', 'warning');
      return { ok: false, canceled: true };
    }

    const result = await callApi(api.deleteFolder, folderPath, recursive);
    if (!result?.ok) {
      const messageText = lifecycleErrorMessage(result, 'folder');
      showBanner(`Could not delete ${displayPath(folderPath)}: ${messageText}. The vault was not changed.`, {});
      setStatus(`Delete failed — ${messageText}`, 'error');
      return result;
    }

    if (openInside) resetEditor();
    forgetFoldersUnder(folderPath);
    const refreshed = await refreshFileList();
    const refreshNote = refreshed.ok ? '' : ' · file list could not be refreshed';
    const verb = result.trashed === true ? 'Moved folder to Trash:' : 'Deleted folder';
    setStatus(`${verb} ${displayPath(folderPath)}${refreshNote}`, refreshed.ok ? 'ready' : 'warning');
    emitExternal('folder-deleted', { path: folderPath, trashed: Boolean(result.trashed) });
    return result;
  }

  async function handlePathSubmit(event) {
    if (event) event.preventDefault();
    const mode = state.pathMode;
    if (!mode || submittingPath) return;
    const raw = elements.pathInput.value;
    if (typeof raw !== 'string' || raw.trim() === '') {
      setPathError(mode.kind === 'create' || mode.kind === 'rename' ? 'Enter a note path.' : 'Enter a vault-relative path.');
      return;
    }

    submittingPath = true;
    setPathError('');
    updateButtons();
    try {
      let result;
      if (mode.kind === 'create') result = await createNote(raw);
      else if (mode.kind === 'rename') result = await renameNote(mode.from, raw);
      else if (mode.kind === 'move') result = await moveNote(mode.from, raw);
      else if (mode.kind === 'create-folder') result = await createFolder(raw);
      else if (mode.kind === 'rename-folder') result = await renameFolder(mode.from, raw);
      else result = { ok: false, error: { code: 'INVALID_PATH', message: 'Unknown operation.' } };

      if (result?.ok) {
        closePathDialog();
      } else if (result?.canceled) {
        setPathError(DISCARD_BEFORE_CREATE);
      } else if (mode.kind === 'create' || mode.kind === 'rename') {
        setPathError(notePathErrorMessage(result, mode.kind));
      } else {
        const folder = mode.kind !== 'move';
        setPathError(lifecycleErrorMessage(result, folder ? 'folder' : 'note'));
      }
    } finally {
      submittingPath = false;
      updateButtons();
    }
  }

  // ---- the file list menu ---------------------------------------------------

  function closeFileMenu({ restoreFocus = false } = {}) {
    if (elements.fileMenu.hidden) return;
    const opener = menuState.opener;
    menuState.target = null;
    menuState.opener = null;
    elements.fileMenu.hidden = true;
    elements.fileMenu.replaceChildren();
    if (restoreFocus && opener && typeof opener.focus === 'function') opener.focus();
  }

  function menuItemsFor(target) {
    if (target.kind === 'note') {
      return [
        { action: 'rename-note', label: 'Rename note…' },
        { action: 'move-note', label: 'Move note…' },
        { action: 'delete-note', label: 'Delete note…', danger: true },
      ];
    }
    if (target.kind === 'folder') {
      return [
        { action: 'new-note-here', label: 'New note here…' },
        { action: 'new-folder-here', label: 'New folder here…' },
        { action: 'rename-folder', label: 'Rename folder…' },
        { action: 'delete-folder', label: 'Delete empty folder…' },
        { action: 'delete-folder-recursive', label: 'Delete folder and contents…', danger: true },
      ];
    }
    return [
      { action: 'new-note', label: 'New note…' },
      { action: 'new-folder', label: 'New folder…' },
    ];
  }

  function positionFileMenu(opener) {
    elements.fileMenu.style.left = '';
    elements.fileMenu.style.top = '';
    if (!opener || typeof opener.getBoundingClientRect !== 'function') return;
    const rect = opener.getBoundingClientRect();
    if (!rect || !Number.isFinite(rect.left) || !Number.isFinite(rect.bottom)) return;
    elements.fileMenu.style.left = `${Math.max(0, Math.round(rect.left))}px`;
    elements.fileMenu.style.top = `${Math.max(0, Math.round(rect.bottom + 4))}px`;
  }

  function openFileMenu(target, opener = null) {
    if (destroyed || !state.vault || state.saving || openingVault || confirming) return false;
    closeFileMenu();
    menuState.target = target;
    menuState.opener = opener;
    const fragment = document.createDocumentFragment();
    for (const item of menuItemsFor(target)) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `file-menu-item${item.danger ? ' is-danger' : ''}`;
      button.dataset.action = item.action;
      button.setAttribute('role', 'menuitem');
      button.textContent = item.label;
      fragment.append(button);
    }
    elements.fileMenu.replaceChildren(fragment);
    elements.fileMenu.hidden = false;
    positionFileMenu(opener);
    const first = elements.fileMenu.querySelector('button');
    if (first && typeof first.focus === 'function') first.focus();
    return true;
  }

  function rowTarget(element) {
    const row = element?.closest?.('li.file-item, li.folder-item');
    if (!row || typeof row.dataset.path !== 'string' || row.dataset.path === '') return null;
    const kind = row.classList.contains('folder-item') ? 'folder' : 'note';
    return { kind, path: row.dataset.path };
  }

  async function runMenuAction(action) {
    const target = menuState.target;
    closeFileMenu();
    if (!target) return;
    if (action === 'new-note') return openPathDialog('create');
    if (action === 'new-folder') return openPathDialog('create-folder');
    if (action === 'new-note-here') return openPathDialog('create', { prefix: target.path });
    if (action === 'new-folder-here') return openPathDialog('create-folder', { prefix: target.path });
    if (action === 'rename-note') return openPathDialog('rename', { from: target.path });
    if (action === 'move-note') return openPathDialog('move', { from: target.path });
    if (action === 'rename-folder') return openPathDialog('rename-folder', { from: target.path });
    if (action === 'delete-note') return deleteNote(target.path);
    if (action === 'delete-folder') return deleteFolder(target.path, { recursive: false });
    if (action === 'delete-folder-recursive') return deleteFolder(target.path, { recursive: true });
    return undefined;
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
    const parsed = parseSearchInput(text);
    const hasFilter = Boolean(parsed.tagFilter || parsed.pathFilter);
    const payload: Record<string, unknown> = {
      text: hasFilter ? parsed.text : text,
      caseSensitive: elements.searchCase.checked === true,
    };
    if (parsed.tagFilter) payload.tagFilter = parsed.tagFilter;
    if (parsed.pathFilter) payload.pathFilter = parsed.pathFilter;
    const sequence = ++searchSequence;
    setSearchState('Searching…', 'searching');
    const result = await callApi(api.searchNotes, payload);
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

  /** Lookup tables for link targets, rebuilt whenever the listing changes. */
  function noteIndex() {
    const files = state.vault && Array.isArray(state.vault.files) ? state.vault.files : [];
    if (linkIndex?.files === files) return linkIndex;
    const byStem = new Map<string, string>();
    const byName = new Map<string, string[]>();
    for (const file of files) {
      if (!file || typeof file.path !== 'string') continue;
      const stem = stripMarkdownExtension(file.path).toLowerCase();
      if (!byStem.has(stem)) byStem.set(stem, file.path);
      const name = stem.slice(stem.lastIndexOf('/') + 1);
      byName.set(name, [...(byName.get(name) ?? []), file.path]);
    }
    linkIndex = { files, byStem, byName };
    return linkIndex;
  }

  /**
   * Resolve a link the way the core does for backlinks and renames: a path
   * from the vault root, then from the open note's folder, then the note with
   * that name (nearest first). Aliases are resolved by the core only.
   */
  function resolveLinkTarget(target) {
    const raw = typeof target === 'string' ? target.trim() : '';
    if (raw === '') return null;
    const cleaned = raw.split('#')[0].trim().replace(/^(?:\.\/)+/, '');
    if (cleaned === '') return null;
    let decoded = cleaned;
    try { decoded = decodeURIComponent(cleaned); } catch { /* a literal % in a name */ }
    return resolveLinkPath(cleaned) ?? (decoded === cleaned ? null : resolveLinkPath(decoded));
  }

  function resolveLinkPath(path) {
    if (path.startsWith('/') || path.split('/').includes('..')) return null;
    const { files, byStem, byName } = noteIndex();
    if (files.some((file) => file?.path === path)) return path;
    const wanted = stripMarkdownExtension(path).toLowerCase();
    if (wanted === '') return null;
    const source = state.note ? state.note.path.toLowerCase() : '';
    const folder = source.slice(0, source.lastIndexOf('/') + 1);
    const exact = byStem.get(wanted) ?? byStem.get(`${folder}${wanted}`);
    if (exact) return exact;
    const candidates = (byName.get(wanted.slice(wanted.lastIndexOf('/') + 1)) ?? [])
      .filter((candidate) => stripMarkdownExtension(candidate).toLowerCase().endsWith(`/${wanted}`));
    const rank = (candidate) => [
      folder !== '' && candidate.toLowerCase().startsWith(folder) ? 0 : 1,
      candidate.split('/').length,
      candidate.length,
    ];
    candidates.sort((left, right) => {
      const [a, b] = [rank(left), rank(right)];
      return a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || (left < right ? -1 : 1);
    });
    return candidates[0] ?? null;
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
      const item = linkButton({
        label,
        meta: `${displayPath(path)} · line ${backlink.line ?? '?'}`,
        target: path,
        line: backlink.line,
        resolved: Boolean(listedFile(path)),
      });
      if (typeof backlink.snippet === 'string' && backlink.snippet.trim() !== '') {
        const snippet = document.createElement('span');
        snippet.className = 'link-snippet';
        snippet.textContent = backlink.snippet.trim();
        item.querySelector('button')?.append(snippet);
      }
      elements.backlinkList.append(item);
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
    state.folders = new Set();
    view.setVault({
      name: result.vault.name,
      files: Array.isArray(result.vault.files) ? result.vault.files : [],
      folders: [],
    });
    resetEditor();

    const count = Array.isArray(result.vault.files) ? result.vault.files.length : 0;
    const noun = count === 1 ? 'note' : 'notes';
    const warnings = Array.isArray(result.vault.warnings) ? result.vault.warnings : [];
    const warningSuffix = warnings.length > 0
      ? ` · ${warnings.length} unreadable ${warnings.length === 1 ? 'folder' : 'folders'} skipped`
      : '';
    setStatus(`Opened ${displayName(result.vault.name)} · ${count} ${noun}${warningSuffix}`, warnings.length > 0 ? 'warning' : 'ready');
    elements.searchForm.hidden = false;
    emitExternal('vault-opened', { vault: result.vault });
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

  /** Empty the editor. The caller has already settled any unsaved edits. */
  function closeNote() {
    if (destroyed || !state.note) return;
    readSequence += 1;
    resetEditor();
    setStatus('Ready');
    emitExternal('note-closed');
  }

  async function save({ force = false } = {}) {
    if (destroyed || !state.note || state.saving || openingVault || confirming) return { ok: false, ignored: true };

    // Any pending navigation/reload must not apply while this save is in flight.
    readSequence += 1;
    const savedNote = state.note;
    const { path: notePath, version } = savedNote;
    const editorText = normalizeEol(elements.textarea.value);
    if (savedNote.eol.style === 'mixed' && editorText !== savedNote.normalized) {
      showBanner('This note has mixed line endings. Saving edits could change untouched endings, so Pumice refused the save. Your draft remains here; save a copy or use an editor that preserves mixed line endings.', { saveCopy: Boolean(externalSaveCopyHook) });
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
    emitExternal('note-saved', { note: state.note });
    return result;
    }

    setDirty(normalizeEol(elements.textarea.value) !== state.note.normalized, { updateStatus: false });
    const error = result?.error ?? {};
    if (error.code === 'CONFLICT') {
      state.externalChange = true;
      const why = error.reason === 'deleted' ? 'was deleted on disk' : 'changed on disk';
      showBanner(
        `“${displayPath(notePath)}” ${why} since you opened it. Nothing was overwritten. ` +
          'Reload the note from disk, save a copy, or overwrite it with the version in this editor.',
        { reload: true, overwrite: true, saveCopy: Boolean(externalSaveCopyHook) },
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
   * Dirty-close guard, browser half. Cancelling `beforeunload` protects plain
   * webview reloads; the Tauri shell enforces close confirmation through
   * `close-guard.ts` (`onCloseRequested`) and the native `set_dirty` guard.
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

  function handleNewNoteClick() {
    openPathDialog('create');
  }

  function handleNewFolderClick() {
    openPathDialog('create-folder');
  }

  function handleMoveClick() {
    openPathDialog('move');
  }

  function handleDeleteNoteClick() {
    void deleteNote();
  }

  function handleFilesContextMenu(event) {
    if (!state.vault) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    const target = rowTarget(event.target) ?? { kind: 'root', path: null };
    openFileMenu(target, event.target?.closest?.('li') ?? elements.fileItems);
  }

  function handleFilesMenuKeydown(event) {
    const wantsMenu = event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10');
    if (!wantsMenu) return;
    const target = rowTarget(event.target);
    if (!target) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    openFileMenu(target, event.target?.closest?.('li') ?? null);
  }

  function handleFileMenuClick(event) {
    const button = event.target?.closest?.('.file-menu-item');
    if (!button || !elements.fileMenu.contains(button)) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    const action = button.dataset.action;
    if (action) void runMenuAction(action);
  }

  function handleDocumentClick(event) {
    if (elements.fileMenu.hidden) return;
    if (event.target && elements.fileMenu.contains(event.target)) return;
    closeFileMenu();
  }

  function handleMenuKeydown(event) {
    if (elements.fileMenu.hidden) return;
    if (event.key === 'Escape') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      closeFileMenu({ restoreFocus: true });
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const items = [...elements.fileMenu.querySelectorAll('.file-menu-item')];
    if (items.length === 0) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    const current = items.indexOf(document.activeElement);
    const delta = event.key === 'ArrowDown' ? 1 : -1;
    const next = items[(current + delta + items.length) % items.length];
    if (next && typeof next.focus === 'function') next.focus();
  }

  function handleRenameClick() {
    openPathDialog('rename');
  }

  function handlePathCancelClick() {
    closePathDialog();
  }

  function handlePathDialogClose() {
    // Covers Escape and any programmatic close.
    state.pathMode = null;
    submittingPath = false;
    setPathError('');
    updateButtons();
  }

  function handleShortcut(event) {
    // The modal owns the keyboard while it is open.
    if (state.pathMode !== null) return;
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
  elements.fileItems.addEventListener('contextmenu', handleFilesContextMenu);
  elements.fileItems.addEventListener('keydown', handleFilesMenuKeydown);
  elements.fileList.addEventListener('contextmenu', handleFilesContextMenu);
  elements.fileMenu.addEventListener('click', handleFileMenuClick);
  elements.textarea.addEventListener('input', handleInput);
  elements.saveButton.addEventListener('click', handleSaveClick);
  elements.reloadButton.addEventListener('click', handleReloadClick);
  elements.renameButton.addEventListener('click', handleRenameClick);
  elements.newNoteButton.addEventListener('click', handleNewNoteClick);
  elements.newFolderButton.addEventListener('click', handleNewFolderClick);
  elements.moveButton.addEventListener('click', handleMoveClick);
  elements.deleteNoteButton.addEventListener('click', handleDeleteNoteClick);
  elements.pathForm.addEventListener('submit', handlePathSubmit);
  elements.pathCancel.addEventListener('click', handlePathCancelClick);
  elements.pathDialog.addEventListener('close', handlePathDialogClose);
  function handleSaveCopyClick() {
    if (externalSaveCopyHook) void externalSaveCopyHook();
  }

  elements.bannerReload.addEventListener('click', handleReloadClick);
  if (elements.bannerSaveCopy) elements.bannerSaveCopy.addEventListener('click', handleSaveCopyClick);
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
  document.addEventListener('keydown', handleMenuKeydown);
  document.addEventListener('click', handleDocumentClick);
  updateButtons();

  function destroy() {
    destroyed = true;
    if (searchTimer) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    elements.fileItems.removeEventListener('click', handleFileClick);
    elements.fileItems.removeEventListener('keydown', handleFileKeydown);
    elements.fileItems.removeEventListener('contextmenu', handleFilesContextMenu);
    elements.fileItems.removeEventListener('keydown', handleFilesMenuKeydown);
    elements.fileList.removeEventListener('contextmenu', handleFilesContextMenu);
    elements.fileMenu.removeEventListener('click', handleFileMenuClick);
    elements.textarea.removeEventListener('input', handleInput);
    elements.saveButton.removeEventListener('click', handleSaveClick);
    elements.reloadButton.removeEventListener('click', handleReloadClick);
    elements.renameButton.removeEventListener('click', handleRenameClick);
    elements.newNoteButton.removeEventListener('click', handleNewNoteClick);
    elements.newFolderButton.removeEventListener('click', handleNewFolderClick);
    elements.moveButton.removeEventListener('click', handleMoveClick);
    elements.deleteNoteButton.removeEventListener('click', handleDeleteNoteClick);
    elements.pathForm.removeEventListener('submit', handlePathSubmit);
    elements.pathCancel.removeEventListener('click', handlePathCancelClick);
    elements.pathDialog.removeEventListener('close', handlePathDialogClose);
    elements.bannerReload.removeEventListener('click', handleReloadClick);
    if (elements.bannerSaveCopy) elements.bannerSaveCopy.removeEventListener('click', handleSaveCopyClick);
    elements.bannerOverwrite.removeEventListener('click', handleOverwriteClick);
    for (const button of Object.values(elements.modeButtons)) {
      button.removeEventListener('click', handleModeClick);
    }
    document.removeEventListener('keydown', handleMenuKeydown);
    document.removeEventListener('click', handleDocumentClick);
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
      pathDialog: state.pathMode ? state.pathMode.kind : null,
      mode: state.mode,
      previewVisible: !elements.preview.hidden,
      folders: [...state.folders],
      searchState: elements.searchState.dataset.state,
      searchMatches: elements.searchResults.querySelectorAll('li.search-result').length,
      contextVisible: !elements.noteContext.hidden,
    };
  }

  return {
    checkForExternalChange,
    closeFileMenu,
    closeNote,
    closePathDialog,
    createFolder,
    createNote,
    deleteFolder,
    deleteNote,
    destroy,
    getActiveNote: () => state.note,
    getDraftText: () => elements.textarea.value,
    getState,
    getVault: () => state.vault,
    moveNote,
    openFileMenu,
    jumpToLine,
    openNote,
    openPathDialog,
    openVault,
    overwrite,
    refreshFileList,
    refreshNoteContext,
    refreshPreview,
    reload,
    renameFolder,
    renameNote,
    resolveLinkTarget,
    save,
    search,
    setDraftText: (nextText: string, { triggerInput = true } = {}) => {
      elements.textarea.value = nextText;
      if (triggerInput && state.note) {
        setDirty(normalizeEol(elements.textarea.value) !== state.note.normalized);
        refreshPreview();
      }
    },
    setMode,
    setPreviewHooks: (hooks: {
      onRendered?: ((container: HTMLElement, notePath: string | null) => void) | null;
      isResolved?: (target: string) => boolean;
      resolveEmbed?: (target: string, depth: number) => string | null | undefined;
      onSaveCopy?: (() => void | Promise<unknown>) | null;
    }) => {
      if ('onRendered' in hooks) previewRenderedHook = hooks.onRendered ?? null;
      if ('isResolved' in hooks) previewResolverHook.isResolved = hooks.isResolved;
      if ('resolveEmbed' in hooks) previewResolverHook.resolveEmbed = hooks.resolveEmbed;
      if ('onSaveCopy' in hooks) externalSaveCopyHook = hooks.onSaveCopy ?? null;
    },
    setStatus,
    setUpdateLinks: (enabled: boolean) => { updateLinksEnabled = Boolean(enabled); },
    showBanner,
    subscribe: (listener: (event: { type: string; detail?: any }) => void) => {
      externalListeners.push(listener);
      return () => { externalListeners = externalListeners.filter((fn) => fn !== listener); };
    },
  };
}
