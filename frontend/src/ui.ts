/**
 * Renderer view model for the Pumice shell.
 *
 * This module owns only the shell chrome: vault title, file list placeholder,
 * status line and the Open vault affordance. It never reads or writes files.
 * The vault module will call `setVault()` with a view model it has built.
 */

export const EMPTY_VAULT_TITLE = 'No vault open';
const DEFAULT_EMPTY_LIST_NOTE = 'Open a vault to see its Markdown files.';
const EMPTY_VAULT_NOTE = 'No Markdown files found.';

function requireElement(document, testId) {
  const element = document.querySelector(`[data-testid="${testId}"]`);
  if (!element) throw new Error(`shell markup is missing [data-testid="${testId}"]`);
  return element;
}

function asNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

// Quote exceptional labels and escape whitespace so visually identical paths
// stay distinguishable. Quoting literal quotes/backslashes keeps this encoding
// unambiguous; the original path remains untouched for all actions.
export function displayName(name: string) {
  if (!/^\s|\s$|\s\s|[^\S ]|["\\]/u.test(name)) return name;
  return `"${name.replace(/["\\]|\s/gu, character => {
    if (character === '"' || character === '\\') return `\\${character}`;
    return `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`;
  })}"`;
}

export function displayPath(path: string) {
  return path.split('/').map(displayName).join('/');
}

function fileNameFor(file) {
  const name = typeof file?.name === 'string' && file.name !== '' ? file.name : null;
  if (name) return name;
  const filePath = typeof file?.path === 'string' && file.path !== '' ? file.path : null;
  if (filePath) {
    const parts = filePath.split(/[\\/]/);
    return parts[parts.length - 1] || filePath;
  }
  return 'Untitled';
}

export function createShellView({ document, onOpenVault = () => {} }: { document?: Document; onOpenVault?: () => void } = {}) {
  if (!document) throw new TypeError('document is required');
  if (typeof onOpenVault !== 'function') throw new TypeError('onOpenVault must be a function');

  const elements = {
    vaultTitle: requireElement(document, 'vault-title'),
    openButton: requireElement(document, 'open-vault-button'),
    fileList: requireElement(document, 'file-list'),
    fileListEmpty: requireElement(document, 'file-list-empty'),
    fileItems: requireElement(document, 'file-items'),
    documentTitle: requireElement(document, 'document-title'),
    statusText: requireElement(document, 'status-text'),
    statusMeta: requireElement(document, 'status-meta'),
  };

  let destroyed = false;

  const handleOpen = () => {
    if (!destroyed) onOpenVault();
  };
  elements.openButton.addEventListener('click', handleOpen);

  function setStatus(message, state = 'ready') {
    const text = asNonEmptyString(message) ?? 'Ready';
    elements.statusText.textContent = text;
    elements.statusText.title = text;
    elements.statusText.dataset.state = state;
  }

  /**
   * Describe what is in the editor. The label must follow the note that is
   * actually open: a hard-coded "UTF-8" would misdescribe a note that Pumice
   * refused to decode.
   */
  function setStatusMeta(message) {
    elements.statusMeta.textContent = asNonEmptyString(message) ?? 'Markdown';
  }

  function clearFiles() {
    elements.fileItems.replaceChildren();
  }

  function renderFiles(files, extraFolders = []) {
    clearFiles();
    const knownFolders = extraFolders.filter(path => typeof path === 'string' && path !== '');
    if (files.length === 0 && knownFolders.length === 0) {
      elements.fileListEmpty.textContent = EMPTY_VAULT_NOTE;
      elements.fileListEmpty.hidden = false;
      return;
    }

    elements.fileListEmpty.hidden = true;
    const fragment = document.createDocumentFragment();
    const folders = new Map();

    /**
     * Return the `<ul>` that holds the children of `folderPath`, creating the
     * folder rows (and any missing ancestors) on the way. The root is the list
     * fragment itself.
     */
    function childrenOf(folderPath) {
      if (folderPath === '') return fragment;
      const existing = folders.get(folderPath);
      if (existing) return existing;
      const parts = folderPath.split('/');
      const last = parts.pop();
      const parent = childrenOf(parts.join('/'));
      const folder = document.createElement('li');
      folder.className = 'folder-item';
      folder.dataset.path = folderPath;
      folder.dataset.kind = 'folder';
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'folder-toggle';
      toggle.dataset.path = folderPath;
      toggle.textContent = displayName(last);
      toggle.title = toggle.textContent;
      toggle.setAttribute('aria-expanded', 'true');
      const children = document.createElement('ul');
      children.className = 'folder-children';
      toggle.addEventListener('click', () => {
        children.hidden = !children.hidden;
        toggle.setAttribute('aria-expanded', String(!children.hidden));
      });
      folder.append(toggle, children);
      parent.append(folder);
      folders.set(folderPath, children);
      return children;
    }

    for (const file of files) {
      const path = typeof file?.path === 'string' ? file.path : '';
      const parts = path.split('/');
      parts.pop();
      const parent = childrenOf(parts.join('/'));

      const item = document.createElement('li');
      item.className = 'file-item';
      item.dataset.path = path;
      item.dataset.kind = 'note';
      item.tabIndex = 0;
      item.setAttribute('role', 'button');

      const name = document.createElement('span');
      name.className = 'file-name';
      name.textContent = displayName(fileNameFor(file));
      item.title = name.textContent;
      item.append(name);

      // A note Pumice refused to decode is listed honestly: visible, but
      // marked as not editable instead of being opened and re-encoded.
      if (file?.utf8 === false) {
        item.classList.add('is-uneditable');
        item.dataset.utf8 = 'false';
        item.setAttribute('aria-disabled', 'true');
        item.title += ' — This note is not UTF-8; Pumice will not rewrite its bytes.';

        const tag = document.createElement('span');
        tag.className = 'file-tag';
        tag.textContent = 'not UTF-8';
        item.append(tag);
      } else {
        item.dataset.utf8 = file?.utf8 === true ? 'true' : 'unknown';
      }

      parent.append(item);
    }

    // Folders without notes only exist in this list when a caller (the vault
    // controller) reports them; they are still rendered so create/rename are
    // visible. Parents are guaranteed to exist before their children.
    const ordered = [...new Set(knownFolders)].sort(
      (a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b),
    );
    for (const folderPath of ordered) childrenOf(folderPath);

    elements.fileItems.append(fragment);
  }

  /**
   * @param {{name: string, files?: Array<{name?: string, path?: string}>} | null} vault
   */
  function setVault(vault) {
    if (vault === null || vault === undefined) {
      elements.vaultTitle.textContent = EMPTY_VAULT_TITLE;
      elements.fileList.hidden = true;
      elements.fileListEmpty.textContent = DEFAULT_EMPTY_LIST_NOTE;
      elements.fileListEmpty.hidden = false;
      clearFiles();
      setStatusMeta('Markdown');
      setStatus('Ready');
      return;
    }

    const name = typeof vault.name === 'string' && vault.name !== '' ? displayName(vault.name) : 'Untitled vault';
    const files = Array.isArray(vault.files) ? vault.files.filter(Boolean) : [];
    // Session-known folders (created or renamed while this vault is open) are
    // reported by the controller; the core listing itself is note-only.
    const folders = Array.isArray(vault.folders) ? vault.folders.filter(Boolean) : [];

    elements.vaultTitle.textContent = name;
    elements.fileList.hidden = false;
    renderFiles(files, folders);

    const count = files.length === 1 ? '1 note' : `${files.length} notes`;
    setStatus(`${name} · ${count}`);
  }

  function handleMenuAction(action) {
    if (action === 'open-vault') {
      handleOpen();
      return true;
    }
    return false;
  }

  function getState() {
    return {
      vault: elements.vaultTitle.textContent,
      fileCount: elements.fileItems.querySelectorAll('li.file-item').length,
      status: elements.statusText.textContent,
      statusState: elements.statusText.dataset.state,
    };
  }

  function destroy() {
    destroyed = true;
    elements.openButton.removeEventListener('click', handleOpen);
  }

  return { destroy, getState, handleMenuAction, setStatus, setStatusMeta, setVault };
}
