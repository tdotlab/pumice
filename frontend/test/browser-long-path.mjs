// Browser regression: load / then import this module from the browser console.
// Uses only an in-memory bridge; no vault or filesystem access.
import { createShellView, displayPath } from '../src/ui.ts';
import { createVaultController } from '../src/vault-ui.ts';
import { confirmDialog } from '../src/close-dialog.ts';

export async function runLongPathRegression() {
  const path = `${'x'.repeat(220)}  end.md`;
  const encoded = displayPath(path);
  const note = { path, name: path, content: 'original', version: 'v1' };
  const api = {
    openVault: async () => ({ ok: true, vault: { name: ' Vault ', files: [{ path, name: path }] } }),
    readNote: async () => ({ ok: true, note }),
    writeNote: async () => ({ ok: false, error: { code: 'CONFLICT' } }),
    statNote: async () => ({ ok: true, note: { version: 'v1' } }),
  };
  const view = createShellView({ document });
  const controller = createVaultController({ document, view, api, confirm: message => confirmDialog(document, message, { title: 'Overwrite?', acceptLabel: 'Overwrite' }) });
  const q = id => document.querySelector(`[data-testid="${id}"]`);
  const errors = [];
  const check = (condition, message) => { if (!condition) errors.push(message); };
  const contained = (child, parent) => child.getBoundingClientRect().right <= parent.getBoundingClientRect().right + 1;
  await controller.openVault();
  await controller.openNote(path);
  const status = q('status-text');
  check(status.textContent.includes(encoded), 'status retains encoded path');
  check(status.title === status.textContent, 'status hover exposes full text');
  check(status.tabIndex === 0, 'status is keyboard focusable');
  status.focus();
  check(document.activeElement === status && getComputedStyle(status).whiteSpace === 'normal', 'focused status reveals wrapped path');
  check(status.scrollWidth <= status.clientWidth + 1, 'focused status path fits width');
  const statusGeometry = { width: status.clientWidth, scrollWidth: status.scrollWidth, height: status.clientHeight, scrollHeight: status.scrollHeight, tabIndex: status.tabIndex };
  q('note-editor').value = 'draft';
  q('note-editor').dispatchEvent(new Event('input', { bubbles: true }));
  await controller.save();
  const banner = q('editor-banner');
  const text = q('editor-banner-text');
  check(text.textContent.includes(encoded), 'conflict retains encoded path');
  check(contained(text, banner) && text.scrollWidth <= text.clientWidth + 1, 'conflict path wraps inside banner');
  const pending = controller.overwrite();
  await new Promise(resolve => setTimeout(resolve, 0));
  const dialog = document.querySelector('dialog[open]');
  const paragraph = dialog.querySelector('p');
  check(paragraph.textContent.includes(encoded), 'confirmation retains encoded path');
  check(contained(paragraph, dialog) && paragraph.scrollWidth <= paragraph.clientWidth + 1 && dialog.getBoundingClientRect().right <= innerWidth + 1, 'confirmation path fits dialog and viewport');
  return { errors, pathLength: path.length, encodedLength: encoded.length, status: statusGeometry, banner: { width: text.clientWidth, scrollWidth: text.scrollWidth }, dialog: { width: dialog.clientWidth, scrollWidth: paragraph.scrollWidth, textWidth: paragraph.clientWidth }, finish: async () => { dialog.querySelector('[data-action="cancel"]').click(); await pending; controller.destroy(); view.destroy(); } };
}
