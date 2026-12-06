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

import { createMarkdownPreview } from './markdown';
import { displayName, displayPath } from './ui';

const EMPTY_TITLE = 'Nothing open';
const DIRTY_LABEL = 'Unsaved changes';
const STATUS_META_UTF8 = 'Markdown · UTF-8';
const STATUS_META_NOT_UTF8 = 'Markdown · not UTF-8';
const DEFAULT_NEW_PATH = 'untitled.md';
const EXTENSION_GUIDANCE =
  'Pumice only edits Markdown notes. Use a .md, .markdown, .mdown or .mkd extension.';
const EEXIST_MESSAGE = 'A note with that name already exists.';
const DISCARD_BEFORE_CREATE = 'Save or discard the current note before creating another.';

/** Editor views. `source` is the textarea, `preview` the rendered note. */
const VIEW_MODES = ['source', 'split', 'preview'];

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
    pathDialog: requireElement(document, 'note-path-dialog'),
    pathForm: requireElement(document, 'note-path-form'),
    pathTitle: requireElement(document, 'note-path-title'),
    pathInput: requireElement(document, 'note-path-input'),
    pathHelp: requireElement(document, 'note-path-help'),
    pathError: requireElement(document, 'note-path-error'),
    pathSubmit: requireElement(document, 'note-path-submit'),
    pathCancel: requireElement(document, 'note-path-cancel'),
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
  };
  let destroyed = false;
  let openingVault = false;
  let confirming = false;
  let submittingPath = false;
  let readSequence = 0;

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
    const busy = state.saving || openingVault || confirming || state.pathMode !== null;
    elements.saveButton.disabled = !(state.note && state.dirty) || state.saving;
    elements.reloadButton.disabled = !state.note || state.saving;
    elements.renameButton.disabled = !state.note || busy;
    // Creation needs an open vault; the sidebar button says so before use.
    elements.newNoteButton.disabled = !state.vault || busy;
    elements.pathSubmit.disabled = submittingPath;
    const noNote = destroyed || !state.note;
    for (const button of Object.values(elements.modeButtons)) button.disabled = noNote;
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
>>>>>>> 095d93c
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
    closePathDialog();
    state.note = null;
    state.externalChange = false;
    elements.textarea.value = '';
    updatePanes();
    preview.clear();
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

  /** Re-list the vault, keeping the open note's row active. Never throws. */
  async function refreshFileList() {
    if (!state.vault) return { ok: false, error: { code: 'NO_VAULT' } };
    const result = await callApi(api.listNotes);
    const files = result?.ok ? result.files : null;
    if (!Array.isArray(files)) {
      return { ok: false, error: result?.error ?? { code: 'BRIDGE_ERROR' } };
    }
    state.vault = { ...state.vault, files };
    view.setVault({ name: state.vault.name, files });
    markActive(state.note ? state.note.path : null);
    return { ok: true, files };
  }

  function closePathDialog() {
    if (state.pathMode === null) return;
    state.pathMode = null;
    submittingPath = false;
    setPathError('');
    if (elements.pathDialog.open) elements.pathDialog.close();
    updateButtons();
  }

  function openPathDialog(kind) {
    if (destroyed || state.pathMode !== null || state.saving || openingVault || confirming) return false;
    if (kind === 'create' && !state.vault) return false;
    if (kind === 'rename' && !state.note) return false;

    state.pathMode = { kind, from: kind === 'rename' ? state.note.path : null };
    elements.pathTitle.textContent = kind === 'rename' ? 'Rename note' : 'New note';
    elements.pathSubmit.textContent = kind === 'rename' ? 'Rename' : 'Create';
    elements.pathInput.value = kind === 'rename' ? state.note.path : DEFAULT_NEW_PATH;
    setPathError('');
    updateButtons();
    try {
      elements.pathDialog.showModal();
    } catch (error) {
      state.pathMode = null;
      updateButtons();
      setStatus(`Could not open the note dialog: ${error instanceof Error ? error.message : String(error)}`, 'error');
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

    const result = await callApi(api.renameNote, from, toPath);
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
      changedOnDisk = renamedVersion !== null && renamedVersion !== state.note.version;
      state.note = {
        ...state.note,
        path: renamedPath,
        name: renamed.name ?? state.note.name,
        version: changedOnDisk ? state.note.version : renamedVersion ?? state.note.version,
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
    setStatus(
      `Renamed ${displayPath(from)} to ${displayPath(renamedPath)}` +
        `${dirtyNote}${changedOnDisk ? ' — the file changed on disk during the rename' : ''}${refreshNote}`,
      refreshed.ok && !changedOnDisk ? 'ready' : 'warning',
    );
    return result;
  }

  async function handlePathSubmit(event) {
    if (event) event.preventDefault();
    const mode = state.pathMode;
    if (!mode || submittingPath) return;
    const raw = elements.pathInput.value;
    if (typeof raw !== 'string' || raw.trim() === '') {
      setPathError('Enter a note path.');
      return;
    }

    submittingPath = true;
    setPathError('');
    updateButtons();
    try {
      const result =
        mode.kind === 'create' ? await createNote(raw) : await renameNote(mode.from, raw);
      if (result?.ok) {
        closePathDialog();
      } else if (result?.canceled) {
        setPathError(DISCARD_BEFORE_CREATE);
      } else {
        setPathError(notePathErrorMessage(result, mode.kind));
      }
    } finally {
      submittingPath = false;
      updateButtons();
    }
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
    if (destroyed) return;
    if (typeof notePath !== 'string' || notePath.trim() === '') return;
    if (state.note && state.note.path === notePath) return;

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

  function handleNewNoteClick() {
    openPathDialog('create');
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

  elements.fileItems.addEventListener('click', handleFileClick);
  elements.fileItems.addEventListener('keydown', handleFileKeydown);
  elements.textarea.addEventListener('input', handleInput);
  elements.saveButton.addEventListener('click', handleSaveClick);
  elements.reloadButton.addEventListener('click', handleReloadClick);
  elements.renameButton.addEventListener('click', handleRenameClick);
  elements.newNoteButton.addEventListener('click', handleNewNoteClick);
  elements.pathForm.addEventListener('submit', handlePathSubmit);
  elements.pathCancel.addEventListener('click', handlePathCancelClick);
  elements.pathDialog.addEventListener('close', handlePathDialogClose);
  elements.bannerReload.addEventListener('click', handleReloadClick);
  elements.bannerOverwrite.addEventListener('click', handleOverwriteClick);
  for (const button of Object.values(elements.modeButtons)) {
    button.addEventListener('click', handleModeClick);
  }
  document.addEventListener('keydown', handleShortcut);
  updateButtons();

  function destroy() {
    destroyed = true;
    elements.fileItems.removeEventListener('click', handleFileClick);
    elements.fileItems.removeEventListener('keydown', handleFileKeydown);
    elements.textarea.removeEventListener('input', handleInput);
    elements.saveButton.removeEventListener('click', handleSaveClick);
    elements.reloadButton.removeEventListener('click', handleReloadClick);
    elements.renameButton.removeEventListener('click', handleRenameClick);
    elements.newNoteButton.removeEventListener('click', handleNewNoteClick);
    elements.pathForm.removeEventListener('submit', handlePathSubmit);
    elements.pathCancel.removeEventListener('click', handlePathCancelClick);
    elements.pathDialog.removeEventListener('close', handlePathDialogClose);
    elements.bannerReload.removeEventListener('click', handleReloadClick);
    elements.bannerOverwrite.removeEventListener('click', handleOverwriteClick);
    for (const button of Object.values(elements.modeButtons)) {
      button.removeEventListener('click', handleModeClick);
    }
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
    };
  }

  return {
    checkForExternalChange,
    closePathDialog,
    createNote,
    destroy,
    getState,
    openNote,
    openPathDialog,
    openVault,
    overwrite,
    reload,
    renameNote,
    save,
    setMode,
  };
}
