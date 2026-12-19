import test from 'node:test';
import assert from 'node:assert/strict';
import { loadShellDom } from './helpers/dom.mjs';
import { createShellView } from '../src/ui.ts';
import { createVaultController } from '../src/vault-ui.ts';

const VAULT = {
  ok: true,
  vault: {
    name: 'Field Notes',
    root: '/vault',
    files: [
      { path: 'notes/daily.md', name: 'daily.md', size: 8, mtimeMs: 1 },
      { path: 'welcome.md', name: 'welcome.md', size: 20, mtimeMs: 2 },
    ],
  },
};

const NOTE = {
  ok: true,
  note: {
    path: 'notes/daily.md',
    name: 'daily.md',
    content: '# Daily\n',
    version: 'v1',
    size: 8,
    mtimeMs: 1,
  },
};

const SECOND = {
  ok: true,
  note: {
    path: 'welcome.md',
    name: 'welcome.md',
    content: '# Welcome\n',
    version: 'w1',
    size: 10,
    mtimeMs: 2,
  },
};

function makeApi(handlers = {}) {
  const calls = [];
  const call = (name, fallback) => async (...args) => {
    calls.push([name, ...args]);
    return handlers[name] ? handlers[name](...args) : fallback;
  };
  const api = {
    calls,
    openVault: call('openVault', { ok: false, canceled: true }),
    listNotes: call('listNotes', { ok: true, files: [] }),
    readNote: call('readNote', NOTE),
    writeNote: call('writeNote', {
      ok: true,
      note: { ...NOTE.note, content: '# Daily edited\n', version: 'v2' },
    }),
    statNote: call('statNote', { ok: true, note: { version: 'v1' } }),
  };
  return api;
}

async function mount({ handlers, confirm = () => true } = {}) {
  const dom = await loadShellDom();
  const { document } = dom.window;
  const view = createShellView({ document, onOpenVault() {} });
  const api = makeApi({
    readNote: (notePath) => (notePath === 'welcome.md' ? SECOND : NOTE),
    ...handlers,
  });
  const controller = createVaultController({ document, view, api, confirm });
  const q = (id) => document.querySelector(`[data-testid="${id}"]`);
  return { dom, document, window: dom.window, view, api, controller, q };
}

async function openVaultAndNote(options = {}) {
  const mounted = await mount({
    ...options,
    handlers: { openVault: () => VAULT, ...(options.handlers ?? {}) },
  });
  await mounted.controller.openVault();
  mounted.q('file-items').querySelector('li.file-item').click();
  await new Promise((resolve) => setImmediate(resolve));
  return mounted;
}

test('opening a vault renders its files and leaves the editor empty', async () => {
  const { q, view, controller, api } = await mount({ handlers: { openVault: () => VAULT } });

  await controller.openVault();

  assert.deepEqual(api.calls, [['openVault']]);
  assert.equal(view.getState().vault, 'Field Notes');
  assert.equal(q('file-list').hidden, false);
  assert.equal(q('file-items').children.length, 2);
  assert.equal(q('note-editor').hidden, true);
  assert.equal(q('editor-empty').hidden, false);
  assert.equal(controller.getState().note, null);
});

test('a cancelled or failed open leaves the shell alone and reports errors', async () => {
  const canceled = await mount({ handlers: { openVault: () => ({ ok: false, canceled: true }) } });
  await canceled.controller.openVault();
  assert.equal(canceled.view.getState().vault, 'No vault open');
  assert.equal(canceled.q('status-text').dataset.state, 'ready');

  const failed = await mount({
    handlers: {
      openVault: () => ({ ok: false, error: { code: 'EACCES', message: 'Vault directory is not readable' } }),
    },
  });
  await failed.controller.openVault();
  assert.equal(failed.q('status-text').dataset.state, 'error');
  assert.match(failed.q('status-text').textContent, /not readable/i);
  assert.equal(failed.controller.getState().note, null);
});

test('clicking a file row loads the note into the editor', async () => {
  const { q, controller, api } = await openVaultAndNote();

  assert.deepEqual(api.calls.at(-1), ['readNote', 'notes/daily.md']);
  const textarea = q('note-editor');
  assert.equal(textarea.hidden, false);
  assert.equal(q('editor-empty').hidden, true);
  assert.equal(textarea.value, '# Daily\n');
  assert.equal(q('document-title').textContent, 'notes/daily.md');
  assert.equal(q('save-note-button').disabled, true);
  assert.equal(q('reload-note-button').disabled, false);
  assert.equal(q('note-dirty').hidden, true);
  assert.equal(controller.getState().note, 'notes/daily.md');
  assert.equal(controller.getState().dirty, false);

  const active = q('file-items').querySelector('li[aria-current="true"]');
  assert.equal(active.dataset.path, 'notes/daily.md');
});

test('a note that cannot be read is reported and leaves the editor empty', async () => {
  const { q, controller } = await mount({
    handlers: {
      openVault: () => VAULT,
      readNote: () => ({ ok: false, error: { code: 'ENOENT', message: 'Note not found: notes/gone.md' } }),
    },
  });
  await controller.openVault();
  q('file-items').querySelector('li.file-item').click();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(q('note-editor').hidden, true);
  assert.equal(q('editor-banner').hidden, false);
  assert.match(q('editor-banner-text').textContent, /not found/i);
  assert.equal(q('status-text').dataset.state, 'error');
});

test('editing marks the note dirty and reverting the text clears the marker', async () => {
  const { q, controller, document } = await openVaultAndNote();
  const textarea = q('note-editor');

  textarea.value = '# Daily\n\nnew line\n';
  textarea.dispatchEvent(new document.defaultView.Event('input', { bubbles: true }));

  assert.equal(controller.getState().dirty, true);
  assert.equal(q('save-note-button').disabled, false);
  assert.equal(q('note-dirty').hidden, false);
  assert.equal(q('status-text').dataset.state, 'warning');

  textarea.value = '# Daily\n';
  textarea.dispatchEvent(new document.defaultView.Event('input', { bubbles: true }));

  assert.equal(controller.getState().dirty, false);
  assert.equal(q('save-note-button').disabled, true);
  assert.equal(q('note-dirty').hidden, true);
});

test('saving sends the edited text with the version it was read at', async () => {
  const { q, controller, api } = await openVaultAndNote();
  const textarea = q('note-editor');
  textarea.value = '# Daily edited\n';
  textarea.dispatchEvent(new (q('note-editor').ownerDocument.defaultView.Event)('input', { bubbles: true }));

  q('save-note-button').click();
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(api.calls.at(-1), ['writeNote', 'notes/daily.md', '# Daily edited\n', 'v1']);
  assert.equal(controller.getState().dirty, false);
  assert.equal(controller.getState().version, 'v2');
  assert.equal(q('save-note-button').disabled, true);
  assert.equal(q('note-dirty').hidden, true);
  assert.match(q('status-text').textContent, /saved/i);
  assert.equal(q('status-text').dataset.state, 'ready');
});

test('Ctrl+S saves the open note', async () => {
  const { q, controller, api, document } = await openVaultAndNote();
  const textarea = q('note-editor');
  textarea.value = '# Keyboard save\n';
  textarea.dispatchEvent(new (q('note-editor').ownerDocument.defaultView.Event)('input', { bubbles: true }));

  const KeyboardEventCtor = document.defaultView.KeyboardEvent;
  const event = new KeyboardEventCtor('keydown', {
    key: 's',
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  document.dispatchEvent(event);
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(api.calls.at(-1), ['writeNote', 'notes/daily.md', '# Keyboard save\n', 'v1']);
  assert.equal(controller.getState().dirty, false);
  assert.match(q('status-text').textContent, /saved/i);
});

test('edits typed while a save is in flight stay dirty', async () => {
  let resolveWrite;
  const { q, controller } = await openVaultAndNote({
    handlers: {
      writeNote: () => new Promise((resolve) => {
        resolveWrite = resolve;
      }),
    },
  });
  const textarea = q('note-editor');
  textarea.value = '# First\n';
  textarea.dispatchEvent(new (q('note-editor').ownerDocument.defaultView.Event)('input', { bubbles: true }));

  const pending = controller.save();
  textarea.value = '# Second\n';
  textarea.dispatchEvent(new (q('note-editor').ownerDocument.defaultView.Event)('input', { bubbles: true }));

  resolveWrite({ ok: true, note: { ...NOTE.note, content: '# First\n', version: 'v2' } });
  await pending;

  assert.equal(controller.getState().dirty, true);
  assert.equal(q('save-note-button').disabled, false);
  assert.match(q('status-text').textContent, /not yet saved/i);
  assert.equal(q('status-text').dataset.state, 'warning');
});

test('an ordinary save failure keeps the draft and surfaces the error', async () => {
  const { q, controller } = await openVaultAndNote({
    handlers: {
      writeNote: () => ({ ok: false, error: { code: 'EACCES', message: 'Permission denied' } }),
    },
  });
  const textarea = q('note-editor');
  textarea.value = '# Unsaved\n';
  textarea.dispatchEvent(new (q('note-editor').ownerDocument.defaultView.Event)('input', { bubbles: true }));

  await controller.save();

  assert.equal(textarea.value, '# Unsaved\n');
  assert.equal(controller.getState().dirty, true);
  assert.equal(q('editor-banner').hidden, false);
  assert.match(q('editor-banner-text').textContent, /permission denied/i);
  assert.equal(q('status-text').dataset.state, 'error');
});

test('a conflict preserves the draft, explains the external change and offers overwrite', async () => {
  const { q, controller } = await openVaultAndNote({
    handlers: {
      writeNote: () => ({
        ok: false,
        error: {
          code: 'CONFLICT',
          reason: 'modified',
          message: 'Note changed outside Pumice: notes/daily.md',
        },
      }),
    },
  });
  const textarea = q('note-editor');
  textarea.value = '# My edits\n';
  textarea.dispatchEvent(new (q('note-editor').ownerDocument.defaultView.Event)('input', { bubbles: true }));

  await controller.save();

  assert.equal(textarea.value, '# My edits\n');
  assert.equal(controller.getState().dirty, true);
  assert.equal(controller.getState().externalChange, true);
  assert.equal(q('editor-banner').hidden, false);
  assert.match(q('editor-banner-text').textContent, /changed on disk/i);
  assert.equal(q('banner-reload-button').hidden, false);
  assert.equal(q('banner-overwrite-button').hidden, false);
  assert.equal(q('status-text').dataset.state, 'warning');
});

test('explicit overwrite saves without a version expectation after a conflict', async () => {
  let attempt = 0;
  const { q, controller, api } = await openVaultAndNote({
    handlers: {
      writeNote: (...args) => {
        attempt += 1;
        if (attempt === 1) {
          return { ok: false, error: { code: 'CONFLICT', reason: 'modified', message: 'changed' } };
        }
        return { ok: true, note: { ...NOTE.note, content: '# Mine\n', version: 'v3' } };
      },
    },
  });
  const textarea = q('note-editor');
  textarea.value = '# Mine\n';
  textarea.dispatchEvent(new (q('note-editor').ownerDocument.defaultView.Event)('input', { bubbles: true }));

  await controller.save();
  q('banner-overwrite-button').click();
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(api.calls.at(-1), ['writeNote', 'notes/daily.md', '# Mine\n', null]);
  assert.equal(controller.getState().dirty, false);
  assert.equal(q('editor-banner').hidden, true);
  assert.match(q('status-text').textContent, /saved/i);
});

test('reload discards local edits only after confirmation and takes the disk copy', async () => {
  let confirmation;
  let reads = 0;
  const { q, controller } = await openVaultAndNote({
    confirm: (message) => {
      confirmation = message;
      return true;
    },
    handlers: {
      readNote: () => {
        reads += 1;
        return reads === 1
          ? NOTE
          : { ok: true, note: { ...NOTE.note, content: '# From disk\n', version: 'v9' } };
      },
    },
  });
  const textarea = q('note-editor');
  textarea.value = '# Draft\n';
  textarea.dispatchEvent(new (q('note-editor').ownerDocument.defaultView.Event)('input', { bubbles: true }));

  await controller.reload();

  assert.match(confirmation, /discard|unsaved/i);
  assert.equal(textarea.value, '# From disk\n');
  assert.equal(controller.getState().dirty, false);
  assert.equal(controller.getState().version, 'v9');
});

test('reload does nothing when the user declines to discard edits', async () => {
  const { q, controller, api } = await openVaultAndNote({ confirm: () => false });
  const textarea = q('note-editor');
  textarea.value = '# Draft\n';
  textarea.dispatchEvent(new (q('note-editor').ownerDocument.defaultView.Event)('input', { bubbles: true }));
  const before = api.calls.length;

  await controller.reload();

  assert.equal(api.calls.length, before);
  assert.equal(textarea.value, '# Draft\n');
  assert.equal(controller.getState().dirty, true);
});

test('switching notes while dirty requires confirmation and never loses the draft silently', async () => {
  const declined = await openVaultAndNote({ confirm: () => false });
  const declinedText = declined.q('note-editor');
  declinedText.value = '# Draft\n';
  declinedText.dispatchEvent(new (declined.q('note-editor').ownerDocument.defaultView.Event)('input', { bubbles: true }));
  const before = declined.api.calls.length;

  declined.q('file-items').querySelectorAll('li.file-item')[1].click();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(declined.api.calls.length, before);
  assert.equal(declinedText.value, '# Draft\n');
  assert.equal(declined.controller.getState().note, 'notes/daily.md');
  assert.equal(declined.q('status-text').dataset.state, 'warning');

  const accepted = await openVaultAndNote({ confirm: () => true });
  const acceptedText = accepted.q('note-editor');
  acceptedText.value = '# Draft\n';
  acceptedText.dispatchEvent(new (accepted.q('note-editor').ownerDocument.defaultView.Event)('input', { bubbles: true }));
  accepted.q('file-items').querySelectorAll('li.file-item')[1].click();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(accepted.controller.getState().note, 'welcome.md');
  assert.equal(acceptedText.value, '# Welcome\n');
});

test('a clean note reloads automatically when it changed on disk', async () => {
  let reads = 0;
  const { q, controller } = await openVaultAndNote({
    handlers: {
      statNote: () => ({ ok: true, note: { version: 'v2' } }),
      readNote: () => {
        reads += 1;
        return reads === 1
          ? NOTE
          : { ok: true, note: { ...NOTE.note, content: '# Daily from disk\n', version: 'v2' } };
      },
    },
  });

  await controller.checkForExternalChange();

  assert.equal(q('note-editor').value, '# Daily from disk\n');
  assert.equal(controller.getState().dirty, false);
  assert.match(q('status-text').textContent, /reloaded|changed/i);
  assert.equal(q('status-text').dataset.state, 'warning');
});

test('a dirty note never takes the disk copy automatically; it warns instead', async () => {
  const { q, controller, api } = await openVaultAndNote({
    handlers: { statNote: () => ({ ok: true, note: { version: 'v2' } }) },
  });
  const textarea = q('note-editor');
  textarea.value = '# My draft\n';
  textarea.dispatchEvent(new (q('note-editor').ownerDocument.defaultView.Event)('input', { bubbles: true }));
  const readsBefore = api.calls.filter(([name]) => name === 'readNote').length;

  await controller.checkForExternalChange();

  assert.equal(textarea.value, '# My draft\n');
  assert.equal(controller.getState().dirty, true);
  assert.equal(controller.getState().externalChange, true);
  assert.equal(api.calls.filter(([name]) => name === 'readNote').length, readsBefore);
  assert.match(q('editor-banner-text').textContent, /changed on disk/i);
  assert.equal(q('status-text').dataset.state, 'warning');
});

test('a note deleted on disk is reported without discarding the draft', async () => {
  const { q, controller } = await openVaultAndNote({
    handlers: { statNote: () => ({ ok: true, note: null }) },
  });
  const textarea = q('note-editor');
  textarea.value = '# Keep me\n';
  textarea.dispatchEvent(new (q('note-editor').ownerDocument.defaultView.Event)('input', { bubbles: true }));

  await controller.checkForExternalChange();

  assert.equal(textarea.value, '# Keep me\n');
  assert.equal(controller.getState().dirty, true);
  assert.equal(q('editor-banner').hidden, false);
  assert.match(q('editor-banner-text').textContent, /deleted/i);
  assert.equal(q('banner-overwrite-button').hidden, false);
});

test('destroy detaches the file list and editor listeners', async () => {
  const { q, controller, api } = await openVaultAndNote();
  const before = api.calls.length;
  controller.destroy();

  q('file-items').querySelectorAll('li.file-item')[1].click();
  q('note-editor').dispatchEvent(new (q('note-editor').ownerDocument.defaultView.Event)('input', { bubbles: true }));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(api.calls.length, before);
});

// ---- non-UTF-8 notes and the dirty-close guard ----------------------------

const MIXED_VAULT = {
  ok: true,
  vault: {
    name: 'Field Notes',
    root: '/vault',
    files: [
      { path: 'notes/daily.md', name: 'daily.md', size: 8, mtimeMs: 1, utf8: true },
      { path: 'notes/latin1.md', name: 'latin1.md', size: 10, mtimeMs: 2, utf8: false },
    ],
  },
};

test('a non-UTF-8 note is marked not editable in the list and is never opened', async () => {
  const { q, controller, api } = await mount({ handlers: { openVault: () => MIXED_VAULT } });
  await controller.openVault();

  const row = q('file-items').querySelector('li[data-path="notes/latin1.md"]');
  assert.equal(row.getAttribute('aria-disabled'), 'true');
  assert.match(row.className, /is-uneditable/);
  assert.match(row.textContent, /not UTF-8/i);

  const readsBefore = api.calls.filter(([name]) => name === 'readNote').length;
  row.click();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(api.calls.filter(([name]) => name === 'readNote').length, readsBefore);
  assert.equal(q('note-editor').hidden, true);
  assert.equal(q('editor-banner').hidden, false);
  assert.match(q('editor-banner-text').textContent, /not UTF-8/i);
  assert.equal(q('status-meta').textContent, 'Markdown · not UTF-8');
  assert.equal(controller.getState().note, null);
});

test('a read refused with INVALID_ENCODING shows the encoding banner, not a decoded note', async () => {
  const { q, controller } = await mount({
    handlers: {
      openVault: () => MIXED_VAULT,
      readNote: () => ({
        ok: false,
        error: { code: 'INVALID_ENCODING', message: 'Note is not valid UTF-8: notes/latin1.md' },
      }),
    },
  });
  await controller.openVault();

  // The stale-listing path: the row claims UTF-8, the read refuses.
  const row = q('file-items').querySelector('li[data-path="notes/daily.md"]');
  row.dataset.utf8 = 'true';
  row.click();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(q('note-editor').hidden, true);
  assert.equal(q('editor-banner').hidden, false);
  assert.match(q('editor-banner-text').textContent, /not UTF-8/i);
  assert.equal(q('status-meta').textContent, 'Markdown · not UTF-8');
  assert.equal(q('status-text').dataset.state, 'warning');
  assert.equal(controller.getState().note, null);
});

test('the status bar reports the encoding of the open note instead of hard-coding UTF-8', async () => {
  const { q, controller } = await openVaultAndNote();

  assert.equal(q('status-meta').textContent, 'Markdown · UTF-8');
  assert.equal(controller.getState().note, 'notes/daily.md');
});

test('a save refused because the note is not UTF-8 keeps the draft and explains why', async () => {
  const { q, controller } = await openVaultAndNote({
    handlers: {
      writeNote: () => ({
        ok: false,
        error: {
          code: 'INVALID_ENCODING',
          message: 'Refusing to rewrite a note that is not valid UTF-8: notes/daily.md',
        },
      }),
    },
  });
  const textarea = q('note-editor');
  textarea.value = '# Draft that must not be written\n';
  textarea.dispatchEvent(new (q('note-editor').ownerDocument.defaultView.Event)('input', { bubbles: true }));

  await controller.save();

  assert.equal(textarea.value, '# Draft that must not be written\n');
  assert.equal(controller.getState().dirty, true);
  assert.equal(q('editor-banner').hidden, false);
  assert.match(q('editor-banner-text').textContent, /not UTF-8/i);
  assert.equal(q('status-text').dataset.state, 'warning');
});

test('beforeunload is only cancelled while the editor has unsaved changes', async () => {
  const { q, controller, window } = await openVaultAndNote();
  const dispatch = () => {
    const event = new window.Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event;
  };

  const clean = dispatch();
  assert.equal(clean.defaultPrevented, false, 'a clean editor must close without a prompt');

  const textarea = q('note-editor');
  textarea.value = '# Draft that must not vanish\n';
  textarea.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(controller.getState().dirty, true);

  const dirty = dispatch();
  assert.equal(dirty.defaultPrevented, true, 'a dirty editor must block the close');
  // The handler also sets event.returnValue for engines that read the legacy
  // Setting returnValue (or preventing default) signals the browser close guard.
  assert.equal(dirty.returnValue, false, 'a cancelled beforeunload reports returnValue false');

  textarea.value = '# Daily\n';
  textarea.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(dispatch().defaultPrevented, false, 'reverting the text clears the guard');
});

// ---- line endings: a textarea normalises CR/CRLF to LF on assignment -------

function noteWith(content, extra = {}) {
  return {
    ok: true,
    note: {
      path: 'notes/daily.md',
      name: 'daily.md',
      content,
      version: 'v1',
      size: Buffer.byteLength(content, 'utf8'),
      mtimeMs: 1,
      ...extra,
    },
  };
}

function inputEvent(document) {
  return new document.defaultView.Event('input', { bubbles: true });
}

test('a CRLF note is shown as LF text but saved with its CRLF line endings', async () => {
  const { q, controller, api, document } = await openVaultAndNote({
    handlers: { readNote: () => noteWith('# crlf\r\nline\r\n') },
  });
  const textarea = q('note-editor');

  // The textarea cannot hold CR: it normalises the value to LF.
  assert.equal(textarea.value, '# crlf\nline\n');
  assert.equal(controller.getState().dirty, false, 'normalisation alone is not an edit');

  textarea.value = '# crlf\nline\nX\n';
  textarea.dispatchEvent(inputEvent(document));
  assert.equal(controller.getState().dirty, true);

  await controller.save();

  assert.deepEqual(api.calls.at(-1), [
    'writeNote',
    'notes/daily.md',
    '# crlf\r\nline\r\nX\r\n',
    'v1',
  ]);
});

test('saving an untouched CRLF note writes the original bytes back unchanged', async () => {
  const { q, controller, api } = await openVaultAndNote({
    handlers: { readNote: () => noteWith('# crlf\r\nline\r\n') },
  });

  assert.equal(q('note-editor').value, '# crlf\nline\n');
  await controller.save();

  assert.deepEqual(api.calls.at(-1), ['writeNote', 'notes/daily.md', '# crlf\r\nline\r\n', 'v1']);
});

test('a uniform lone-CR note keeps its line endings when edited', async () => {
  const { q, controller, api, document } = await openVaultAndNote({
    handlers: { readNote: () => noteWith('# lone\rcarriage\r') },
  });
  const textarea = q('note-editor');
  assert.equal(textarea.value, '# lone\ncarriage\n');

  textarea.value = '# lone\ncarriage\nmore\n';
  textarea.dispatchEvent(inputEvent(document));
  await controller.save();

  assert.deepEqual(api.calls.at(-1), [
    'writeNote',
    'notes/daily.md',
    '# lone\rcarriage\rmore\r',
    'v1',
  ]);
});

test('a mixed-ending note refuses an appended line', async () => {
  const { q, controller, api, document } = await openVaultAndNote({
    handlers: { readNote: () => noteWith('a\r\nb\nc\r') },
  });
  const textarea = q('note-editor');
  assert.equal(textarea.value, 'a\nb\nc\n');

  textarea.value = 'a\nb\nc\nd\n';
  textarea.dispatchEvent(inputEvent(document));
  await controller.save();

  assert.equal(api.calls.filter(([name]) => name === 'writeNote').length, 0);
  assert.equal(controller.getState().dirty, true);
  assert.match(q('editor-banner-text').textContent, /mixed line endings/i);
});

test('non-EOL bytes (NUL, U+2028, tabs, trailing spaces, NFD, emoji) are untouched', async () => {
  const content = 'cafe\u0301\t \u2028emoji 😀\u0000tail\n';
  const { q, controller, api } = await openVaultAndNote({
    handlers: { readNote: () => noteWith(content) },
  });

  assert.equal(q('note-editor').value, content);
  await controller.save();

  assert.deepEqual(api.calls.at(-1), ['writeNote', 'notes/daily.md', content, 'v1']);
});

test('focus-time detection reports a note that turned non-UTF-8 on disk', async () => {
  const { q, controller, api, document } = await openVaultAndNote({
    handlers: {
      statNote: () => ({
        ok: false,
        error: {
          code: 'INVALID_ENCODING',
          message: 'Note is not valid UTF-8: notes/daily.md (its bytes would be rewritten)',
        },
      }),
    },
  });
  const textarea = q('note-editor');
  textarea.value = '# my draft\n';
  textarea.dispatchEvent(inputEvent(document));
  const readsBefore = api.calls.filter(([name]) => name === 'readNote').length;

  await controller.checkForExternalChange();

  assert.equal(textarea.value, '# my draft\n', 'the draft must survive');
  assert.equal(controller.getState().dirty, true);
  assert.equal(controller.getState().externalChange, true);
  assert.equal(api.calls.filter(([name]) => name === 'readNote').length, readsBefore);
  assert.equal(q('editor-banner').hidden, false);
  assert.match(q('editor-banner-text').textContent, /not UTF-8/i);
  assert.equal(q('banner-reload-button').hidden, true, 'no reload is offered');
  assert.equal(q('banner-overwrite-button').hidden, true, 'no overwrite is offered');
  assert.equal(q('status-text').dataset.state, 'warning');
});

test('focus reload never discards edits typed while the disk read is pending', async () => {
  let finishRead;
  let reads = 0;
  const { controller, q, document } = await openVaultAndNote({ handlers: {
    statNote: () => ({ ok: true, note: { version: 'v2' } }),
    readNote: () => ++reads === 1 ? NOTE : new Promise(resolve => { finishRead = resolve; }),
  } });
  const checking = controller.checkForExternalChange();
  await new Promise(resolve => setImmediate(resolve));
  q('note-editor').value = 'my draft';
  q('note-editor').dispatchEvent(new document.defaultView.Event('input', { bubbles: true }));
  finishRead({ ok: true, note: { ...NOTE.note, content: 'disk copy', version: 'v2' } });
  await checking;
  assert.equal(q('note-editor').value, 'my draft');
  assert.equal(controller.getState().dirty, true);
  assert.equal(q('banner-overwrite-button').hidden, false);
});

test('switching notes keeps edits made while the new note is loading', async () => {
  let finishRead;
  const { controller, q, document } = await openVaultAndNote({ handlers: {
    readNote: path => path === 'welcome.md' ? new Promise(resolve => { finishRead = resolve; }) : NOTE,
  } });
  const switching = controller.openNote('welcome.md');
  q('note-editor').value = 'new draft';
  q('note-editor').dispatchEvent(new document.defaultView.Event('input', { bubbles: true }));
  finishRead(SECOND);
  await switching;
  assert.equal(q('note-editor').value, 'new draft');
  assert.equal(controller.getState().note, 'notes/daily.md');
});


test('async note-switch confirmation waits and cancellation preserves the draft', async () => {
  let decide;
  const { controller, q, api, document } = await openVaultAndNote({ confirm: () => new Promise(resolve => { decide = resolve; }) });
  q('note-editor').value = 'draft';
  q('note-editor').dispatchEvent(inputEvent(document));
  const before = api.calls.length;
  const switching = controller.openNote('welcome.md');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(api.calls.length, before, 'must wait for confirmation');
  decide(false);
  await switching;
  assert.equal(q('note-editor').value, 'draft');
  assert.equal(controller.getState().note, 'notes/daily.md');
});


for (const operation of ['openVault', 'openNote', 'reload', 'overwrite']) {
  for (const outcome of ['cancel', 'reject']) {
    test(`${operation} keeps draft when asynchronous confirmation ${outcome}s`, async () => {
      const { controller, q, document, api } = await openVaultAndNote({
        confirm: () => outcome === 'cancel' ? Promise.resolve(false) : Promise.reject(new Error('dialog failed')),
      });
      q('note-editor').value = 'protected draft';
      q('note-editor').dispatchEvent(inputEvent(document));
      const before = api.calls.length;
      const result = await (operation === 'openNote' ? controller.openNote('welcome.md') : controller[operation]());
      assert.equal(result.canceled, true);
      assert.equal(api.calls.length, before);
      assert.equal(q('note-editor').value, 'protected draft');
      assert.equal(controller.getState().dirty, true);
    });
  }
}

test('new edits while confirmation is pending invalidate its acceptance', async () => {
  let decide;
  const { controller, q, api, document } = await openVaultAndNote({ confirm: () => new Promise(resolve => { decide = resolve; }) });
  q('note-editor').value = 'first draft';
  q('note-editor').dispatchEvent(inputEvent(document));
  const before = api.calls.length;
  const switching = controller.openNote('welcome.md');
  q('note-editor').value = 'newer draft';
  q('note-editor').dispatchEvent(inputEvent(document));
  decide(true);
  assert.equal((await switching).canceled, true);
  assert.equal(api.calls.length, before);
  assert.equal(q('note-editor').value, 'newer draft');
});

test('save invalidates a pending confirmed switch before its read completes', async () => {
  let finishRead, finishWrite;
  const { controller, q, document, api } = await openVaultAndNote({ handlers: {
    readNote: path => path === 'welcome.md' ? new Promise(resolve => { finishRead = resolve; }) : NOTE,
    writeNote: () => new Promise(resolve => { finishWrite = resolve; }),
  } });
  q('note-editor').value = 'draft A';
  q('note-editor').dispatchEvent(inputEvent(document));
  const switching = controller.openNote('welcome.md');
  await new Promise(resolve => setImmediate(resolve));
  const saving = controller.save();
  finishRead(SECOND);
  await switching;
  finishWrite({ ok: true, note: { ...NOTE.note, version: 'v2' } });
  await saving;
  assert.equal(controller.getState().note, 'notes/daily.md');
  assert.equal(q('note-editor').value, 'draft A');
  assert.deepEqual(api.calls.filter(([name]) => name === 'writeNote').map(call => call.slice(1)), [['notes/daily.md', 'draft A', 'v1']]);
});

test('late switch read cannot replace a completed save or poison the next save', async () => {
  let finishRead;
  const { controller, q, document, api } = await openVaultAndNote({ handlers: {
    readNote: path => path === 'welcome.md' ? new Promise(resolve => { finishRead = resolve; }) : NOTE,
    writeNote: (path, content) => ({ ok: true, note: { ...NOTE.note, path, content, version: 'v2' } }),
  } });
  q('note-editor').value = 'draft A';
  q('note-editor').dispatchEvent(inputEvent(document));
  const switching = controller.openNote('welcome.md');
  await new Promise(resolve => setImmediate(resolve));
  await controller.save();
  finishRead(SECOND);
  await switching;
  assert.equal(controller.getState().note, 'notes/daily.md');
  assert.equal(q('note-editor').value, 'draft A');
  q('note-editor').value = 'newer A';
  q('note-editor').dispatchEvent(inputEvent(document));
  await controller.save();
  assert.deepEqual(api.calls.filter(([name]) => name === 'writeNote').map(c => c.slice(1)), [
    ['notes/daily.md', 'draft A', 'v1'], ['notes/daily.md', 'newer A', 'v2'],
  ]);
});

test('save invalidates pending reload and retains edits made while writing', async () => {
  let finishReload, finishWrite, reads = 0;
  const { controller, q, document, api } = await openVaultAndNote({ handlers: {
    readNote: () => ++reads === 1 ? NOTE : new Promise(resolve => { finishReload = resolve; }),
    writeNote: () => new Promise(resolve => { finishWrite = resolve; }),
  } });
  const reloading = controller.reload();
  q('note-editor').value = 'draft';
  q('note-editor').dispatchEvent(inputEvent(document));
  const saving = controller.save();
  q('note-editor').value = 'newer draft';
  q('note-editor').dispatchEvent(inputEvent(document));
  finishReload({ ok: true, note: { ...NOTE.note, content: 'stale', version: 'old' } });
  await reloading;
  finishWrite({ ok: true, note: { ...NOTE.note, version: 'v2' } });
  await saving;
  assert.equal(q('note-editor').value, 'newer draft');
  assert.equal(controller.getState().dirty, true);
  assert.equal(controller.getState().version, 'v2');
  assert.deepEqual(api.calls.filter(([name]) => name === 'writeNote').map(c => c.slice(1)), [['notes/daily.md', 'draft', 'v1']]);
});

test('latest of overlapping note reads wins and response identity is checked', async () => {
  let first, second;
  const { controller, q } = await openVaultAndNote({ handlers: {
    readNote: path => path === 'welcome.md' ? new Promise(resolve => { first = resolve; }) :
      path === 'other.md' ? new Promise(resolve => { second = resolve; }) : NOTE,
  } });
  const a = controller.openNote('welcome.md');
  const b = controller.openNote('other.md');
  second({ ok: true, note: { ...SECOND.note, path: 'other.md', content: 'other' } });
  await b;
  first(SECOND);
  await a;
  assert.equal(controller.getState().note, 'other.md');
  assert.equal(q('note-editor').value, 'other');
  const mismatch = controller.openNote('welcome.md');
  first({ ok: true, note: { ...SECOND.note, path: 'wrong.md' } });
  assert.equal((await mismatch).error.code, 'NOTE_IDENTITY_MISMATCH');
  assert.equal(controller.getState().note, 'other.md');
});

test('opening a new vault invalidates an old vault read', async () => {
  let finishRead, openings = 0;
  const { controller, q } = await openVaultAndNote({ handlers: {
    openVault: () => ++openings === 1 ? VAULT : { ok: true, vault: { name: 'Other', files: [] } },
    readNote: path => path === 'welcome.md' ? new Promise(resolve => { finishRead = resolve; }) : NOTE,
  } });
  const switching = controller.openNote('welcome.md');
  await controller.openVault();
  finishRead(SECOND);
  await switching;
  assert.equal(controller.getState().vault, 'Other');
  assert.equal(controller.getState().note, null);
  assert.equal(q('note-editor').value, '');
});

test('a stale focus stat cannot reload after a save', async () => {
  let finishStat;
  const { controller, q, document, api } = await openVaultAndNote({ handlers: {
    statNote: () => new Promise(resolve => { finishStat = resolve; }),
  } });
  const checking = controller.checkForExternalChange();
  q('note-editor').value = 'draft';
  q('note-editor').dispatchEvent(inputEvent(document));
  await controller.save();
  finishStat({ ok: true, note: { version: 'external' } });
  await checking;
  assert.equal(controller.getState().note, 'notes/daily.md');
  assert.equal(q('note-editor').value, 'draft');
  assert.equal(api.calls.filter(([name]) => name === 'readNote').length, 1);
});

test('mixed endings refuse edited saves without losing the draft', async () => {
  const { controller, q, document, api } = await openVaultAndNote({ handlers: { readNote: () => noteWith('a\r\nb\nc\r') } });
  for (const text of ['NEW\na\nb\nc\n', 'a\nc\n']) {
    q('note-editor').value = text;
    q('note-editor').dispatchEvent(inputEvent(document));
    await controller.save();
    assert.equal(q('note-editor').value, text);
    assert.equal(controller.getState().dirty, true);
    assert.match(q('editor-banner-text').textContent, /mixed.*line ending/i);
  }
  assert.equal(api.calls.filter(([name]) => name === 'writeNote').length, 0);
});

test('listed paths retain leading whitespace exactly', async () => {
  const vault = { ok: true, vault: { name: 'v', files: [{ path: ' a.md', name: ' a.md' }, { path: 'a.md', name: 'a.md' }] } };
  const { controller, q, api } = await mount({ handlers: { openVault: () => vault, readNote: path => ({ ok: true, note: { ...NOTE.note, path } }) } });
  await controller.openVault();
  q('file-items').querySelector('li').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(api.calls.at(-1), ['readNote', ' a.md']);
  assert.equal(controller.getState().note, ' a.md');
});

test('failed target read after confirmed discard keeps the original draft', async () => {
  const { controller, q, document } = await openVaultAndNote({ confirm: async () => true, handlers: { readNote: path => path === 'welcome.md' ? { ok: false, error: { message: 'read failed' } } : NOTE } });
  q('note-editor').value = 'draft';
  q('note-editor').dispatchEvent(inputEvent(document));
  await controller.openNote('welcome.md');
  assert.equal(q('note-editor').value, 'draft');
  assert.equal(controller.getState().dirty, true);
});

test('whitespace paths are encoded in status, conflict and overwrite while bridge paths remain exact', async () => {
  const path = ' folder /a  b.md';
  const encoded = '"\\u0020folder\\u0020"/"a\\u0020\\u0020b.md"';
  let conflict = false;
  let confirmation = '';
  const { controller, q, api, window } = await mount({
    confirm: message => { confirmation = message; return false; },
    handlers: {
      openVault: () => ({ ok: true, vault: { name: 'V', files: [{ path, name: 'a  b.md' }] } }),
      readNote: () => ({ ok: true, note: { ...NOTE.note, path } }),
      writeNote: () => conflict ? { ok: false, error: { code: 'CONFLICT' } } : { ok: true, note: { version: 'v2' } },
    },
  });
  await controller.openVault();
  await controller.openNote(path);
  assert.equal(q('status-text').textContent, `Editing ${encoded}`);
  assert.equal(q('document-title').textContent, encoded);
  q('note-editor').value = 'changed';
  q('note-editor').dispatchEvent(new window.Event('input', { bubbles: true }));
  await controller.save();
  assert.equal(q('status-text').textContent, `Saved ${encoded}`);
  await controller.reload();
  assert.equal(q('status-text').textContent, `Reloaded ${encoded}`);
  conflict = true;
  q('note-editor').value = 'draft';
  q('note-editor').dispatchEvent(new window.Event('input', { bubbles: true }));
  await controller.save();
  assert.ok(q('editor-banner-text').textContent.includes(encoded));
  await controller.overwrite();
  assert.ok(confirmation.includes(encoded));
  assert.ok(api.calls.filter(call => ['readNote', 'writeNote'].includes(call[0])).every(call => call[1] === path));
});

test('open note title exposes its full encoded path on keyboard focus', async () => {
  const path = `${'a'.repeat(150)}  end.md`;
  const { controller, q, document } = await mount({ handlers: { readNote: () => ({ ok: true, note: { ...NOTE.note, path } }) } });
  await controller.openNote(path);
  const title = q('document-title');
  assert.equal(title.title, title.textContent);
  assert.equal(title.tabIndex, 0);
  title.focus();
  assert.equal(document.activeElement, title);
  const { readFile } = await import('node:fs/promises');
  const style = document.createElement('style');
  style.textContent = await readFile(new URL('../src/styles.css', import.meta.url), 'utf8');
  document.head.append(style);
  assert.equal(document.defaultView.getComputedStyle(title).whiteSpace, 'normal');
  assert.equal(document.defaultView.getComputedStyle(title).overflowWrap, 'anywhere');
});


test('vault name preserves distinguishing whitespace in title and status without altering state', async () => {
  for (const [name, encoded] of [[' Vault ', '"\\u0020Vault\\u0020"'], ['Vault', 'Vault'], [' ', '"\\u0020"']]) {
    const { controller, q } = await mount({ handlers: { openVault: () => ({ ok: true, vault: { name, files: [] } }) } });
    await controller.openVault();
    assert.equal(q('vault-title').textContent, encoded);
    assert.equal(q('status-text').textContent, `Opened ${encoded} · 0 notes`);
    assert.equal(controller.getState().vault, name);
  }
});
