/**
 * Create and rename flows for the renderer.
 *
 * The bridge is an in-memory fake: these tests never touch a real vault.
 * `createNote`/`renameNote` mirror the native contract (metadata only, no
 * content) and every scenario drives the real shell markup and controller.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { installDialogSupport, loadShellDom } from './helpers/dom.mjs';
import { createShellView } from '../src/ui.ts';
import { createVaultController } from '../src/vault-ui.ts';

const NAMES = new Map([
  ['notes/daily.md', { content: '# Daily\n', version: 'v1', size: 8, mtimeMs: 1 }],
  ['welcome.md', { content: '# Welcome\n', version: 'w1', size: 10, mtimeMs: 2 }],
]);

const tick = () => new Promise((resolve) => setImmediate(resolve));

function makeApi(handlers = {}) {
  const notes = new Map(
    [...NAMES].map(([path, note]) => [path, { ...note }]),
  );
  const calls = [];
  const summary = (path, note) => ({
    path,
    name: path.split('/').pop(),
    size: note.size,
    mtimeMs: note.mtimeMs,
    utf8: true,
  });
  const files = () => [...notes.entries()].map(([path, note]) => summary(path, note));
  const metadata = (path) => {
    const note = notes.get(path);
    return { ...summary(path, note), version: note.version };
  };

  const defaults = {
    openVault: () => ({ ok: true, vault: { name: 'Field Notes', root: '/vault', files: files() } }),
    listNotes: () => ({ ok: true, files: files() }),
    readNote: (path) => {
      const note = notes.get(path);
      return note
        ? { ok: true, note: { path, name: path.split('/').pop(), ...note } }
        : { ok: false, error: { code: 'ENOENT', message: 'Note not found' } };
    },
    writeNote: (path, content) => {
      const note = { content, version: `${path}:${content.length}`, size: content.length, mtimeMs: 10 };
      notes.set(path, note);
      return { ok: true, note: metadata(path) };
    },
    statNote: (path) => ({ ok: true, note: notes.has(path) ? { version: notes.get(path).version } : null }),
    createNote: (path, content) => {
      notes.set(path, { content, version: `created:${path}`, size: content.length, mtimeMs: 3 });
      return { ok: true, note: metadata(path) };
    },
    renameNote: (from, to) => {
      const note = notes.get(from);
      notes.set(to, { ...note });
      notes.delete(from);
      return { ok: true, note: metadata(to) };
    },
  };

  const api = { calls, notes };
  for (const [name, fallback] of Object.entries(defaults)) {
    api[name] = async (...args) => {
      calls.push([name, ...args]);
      return handlers[name] ? handlers[name](...args) : fallback(...args);
    };
  }
  return api;
}

async function mount({ handlers, confirm = () => true } = {}) {
  const dom = await loadShellDom();
  installDialogSupport(dom.window);
  const { document } = dom.window;
  const view = createShellView({ document, onOpenVault() {} });
  const api = makeApi(handlers);
  const controller = createVaultController({ document, view, api, confirm });
  const q = (id) => document.querySelector(`[data-testid="${id}"]`);
  return { dom, document, window: dom.window, view, api, controller, q };
}

async function openVaultAndNote(options = {}) {
  const mounted = await mount(options);
  await mounted.controller.openVault();
  mounted.q('file-items').querySelector('li.file-item').click();
  await tick();
  return mounted;
}

function makeDirty({ q }) {
  const editor = q('note-editor');
  editor.value = '# Daily edited\n';
  const EventCtor = editor.ownerDocument.defaultView.Event;
  editor.dispatchEvent(new EventCtor('input'));
}

function dialogIsOpen(q) {
  return q('note-path-dialog').open === true;
}

test('New note stays disabled until a vault is open', async () => {
  const { q, controller, api } = await mount();

  assert.equal(q('new-note-button').disabled, true);
  assert.equal(q('rename-note-button').disabled, true);
  assert.equal(controller.getState().vault, null);

  await controller.openVault();

  assert.equal(q('new-note-button').disabled, false);
  assert.equal(q('rename-note-button').disabled, true, 'Rename needs an open note');
  assert.deepEqual(api.calls, [['openVault']]);
});

test('creating a note refreshes the list, opens it and closes the dialog', async () => {
  const { q, controller, api } = await openVaultAndNote();

  q('new-note-button').click();
  assert.equal(dialogIsOpen(q), true);
  assert.equal(q('note-path-title').textContent, 'New note');
  assert.equal(q('note-path-submit').textContent, 'Create');
  assert.equal(q('note-path-input').value, 'untitled.md');
  assert.match(q('note-path-help').textContent, /subfolder/i);
  assert.match(q('note-path-help').textContent, /md, markdown, mdown, mkd/);
  assert.match(q('note-path-help').textContent, /does not\s+create folders/i);

  q('note-path-input').value = 'ideas/plan.md';
  q('note-path-submit').click();
  await tick();

  assert.deepEqual(
    api.calls.filter(([name]) => ['createNote', 'listNotes', 'readNote'].includes(name)).slice(-3),
    [['createNote', 'ideas/plan.md', ''], ['listNotes'], ['readNote', 'ideas/plan.md']],
  );
  assert.equal(dialogIsOpen(q), false);
  assert.equal(controller.getState().note, 'ideas/plan.md');
  assert.equal(controller.getState().version, 'created:ideas/plan.md');
  assert.equal(controller.getState().dirty, false);
  assert.equal(q('note-editor').hidden, false);
  assert.equal(q('note-editor').value, '');
  assert.equal(q('editor-empty').hidden, true);
  assert.equal(q('document-title').textContent, 'ideas/plan.md');
  assert.equal(q('status-text').textContent, 'Created ideas/plan.md');
  assert.equal(q('status-text').dataset.state, 'ready');
  assert.equal(q('note-dirty').hidden, true);

  const rows = [...q('file-items').querySelectorAll('li.file-item')];
  assert.ok(rows.some((row) => row.dataset.path === 'ideas/plan.md'));
  assert.deepEqual(
    rows.filter((row) => row.classList.contains('is-active')).map((row) => row.dataset.path),
    ['ideas/plan.md'],
  );
});

test('a newly created note can be renamed and saved with a refreshed list', async () => {
  const { q, controller, api } = await openVaultAndNote();
  q('new-note-button').click();
  q('note-path-input').value = 'new.md';
  q('note-path-submit').click();
  await tick();
  assert.equal(controller.getState().note, 'new.md');

  q('rename-note-button').click();
  q('note-path-input').value = 'renamed.md';
  q('note-path-submit').click();
  await tick();
  assert.equal(controller.getState().note, 'renamed.md');
  assert.equal(api.notes.has('new.md'), false);
  assert.ok(api.notes.has('renamed.md'));
  assert.equal(api.calls.filter(([name]) => name === 'listNotes').length, 2);
  const rows = [...q('file-items').querySelectorAll('li.file-item')];
  assert.ok(rows.some((row) => row.dataset.path === 'renamed.md'));
  assert.ok(!rows.some((row) => row.dataset.path === 'new.md'));

  makeDirty({ q });
  q('save-note-button').click();
  await tick();
  assert.equal(api.notes.get('renamed.md').content, '# Daily edited\n');
  assert.equal(controller.getState().dirty, false);
});

test('an existing path is reported inline and the dialog stays open', async () => {
  const { q, controller, api } = await openVaultAndNote({
    handlers: {
      createNote: () => ({ ok: false, error: { code: 'EEXIST', message: 'EEXIST', path: 'welcome.md' } }),
    },
  });
  const before = q('note-editor').value;

  q('new-note-button').click();
  q('note-path-input').value = 'welcome.md';
  q('note-path-submit').click();
  await tick();

  assert.equal(dialogIsOpen(q), true);
  assert.equal(q('note-path-error').hidden, false);
  assert.equal(q('note-path-error').textContent, 'A note with that name already exists.');
  assert.equal(controller.getState().note, 'notes/daily.md');
  assert.equal(q('note-editor').value, before);
  assert.equal(controller.getState().dirty, false);
  assert.equal(q('status-text').dataset.state, 'error');
  assert.equal(api.calls.filter(([name]) => name === 'listNotes').length, 0, 'no refresh on failure');
});

test('a non-Markdown path shows the extension guidance and keeps the dialog', async () => {
  const { q, controller } = await openVaultAndNote({
    handlers: {
      createNote: () => ({ ok: false, error: { code: 'NOT_MARKDOWN', message: 'NOT_MARKDOWN', path: 'notes/x.txt' } }),
    },
  });

  q('new-note-button').click();
  q('note-path-input').value = 'notes/x.txt';
  q('note-path-submit').click();
  await tick();

  assert.equal(dialogIsOpen(q), true);
  assert.match(q('note-path-error').textContent, /\.md, \.markdown, \.mdown or \.mkd/);
  assert.equal(controller.getState().note, 'notes/daily.md');
  assert.equal(q('status-text').dataset.state, 'error');
});

test('a bridge failure is shown inline and leaves the current note untouched', async () => {
  const { q, controller } = await openVaultAndNote({
    handlers: {
      createNote: () => {
        throw new Error('IPC unavailable');
      },
    },
  });
  const before = q('note-editor').value;

  q('new-note-button').click();
  q('note-path-input').value = 'new.md';
  q('note-path-submit').click();
  await tick();

  assert.equal(dialogIsOpen(q), true);
  assert.equal(q('note-path-error').textContent, 'IPC unavailable');
  assert.equal(controller.getState().note, 'notes/daily.md');
  assert.equal(q('note-editor').value, before);
  assert.equal(q('status-text').dataset.state, 'error');
});

test('cancelling the create dialog makes no bridge call', async () => {
  const { q, controller, api } = await openVaultAndNote();
  const callsBefore = api.calls.length;

  q('new-note-button').click();
  q('note-path-input').value = 'discarded.md';
  q('note-path-cancel').click();
  await tick();

  assert.equal(dialogIsOpen(q), false);
  assert.equal(controller.getState().pathDialog, null);
  assert.deepEqual(api.calls.slice(callsBefore), []);
  assert.equal(controller.getState().note, 'notes/daily.md');
});

test('an empty path is rejected locally without touching the bridge', async () => {
  const { q, api } = await openVaultAndNote();
  const callsBefore = api.calls.length;

  q('new-note-button').click();
  q('note-path-input').value = '   ';
  q('note-path-submit').click();
  await tick();

  assert.equal(dialogIsOpen(q), true);
  assert.equal(q('note-path-error').textContent, 'Enter a note path.');
  assert.deepEqual(api.calls.slice(callsBefore), []);
});

test('renaming a clean note updates path and version and stays clean', async () => {
  const { q, controller, api } = await openVaultAndNote();

  q('rename-note-button').click();
  assert.equal(dialogIsOpen(q), true);
  assert.equal(q('note-path-title').textContent, 'Rename note');
  assert.equal(q('note-path-submit').textContent, 'Rename');
  assert.equal(q('note-path-input').value, 'notes/daily.md');

  q('note-path-input').value = 'archive/daily.md';
  q('note-path-submit').click();
  await tick();

  assert.deepEqual(
    api.calls.filter(([name]) => ['renameNote', 'listNotes'].includes(name)).slice(-2),
    [['renameNote', 'notes/daily.md', 'archive/daily.md'], ['listNotes']],
  );
  assert.equal(dialogIsOpen(q), false);
  assert.equal(controller.getState().note, 'archive/daily.md');
  assert.equal(controller.getState().version, 'v1');
  assert.equal(controller.getState().dirty, false);
  assert.equal(q('note-dirty').hidden, true);
  assert.equal(q('note-editor').value, '# Daily\n');
  assert.equal(q('document-title').textContent, 'archive/daily.md');
  assert.equal(q('status-text').textContent, 'Renamed notes/daily.md to archive/daily.md');

  const rows = [...q('file-items').querySelectorAll('li.file-item')];
  assert.ok(!rows.some((row) => row.dataset.path === 'notes/daily.md'));
  assert.deepEqual(
    rows.filter((row) => row.classList.contains('is-active')).map((row) => row.dataset.path),
    ['archive/daily.md'],
  );
});

test('renaming a dirty note keeps the text and dirty state, and saves to the new path', async () => {
  const { q, controller, api } = await openVaultAndNote();
  makeDirty({ q });
  assert.equal(controller.getState().dirty, true);

  q('rename-note-button').click();
  q('note-path-input').value = 'archive/daily.md';
  q('note-path-submit').click();
  await tick();

  assert.equal(controller.getState().note, 'archive/daily.md');
  assert.equal(controller.getState().version, 'v1');
  assert.equal(controller.getState().dirty, true);
  assert.equal(q('note-dirty').hidden, false);
  assert.equal(q('note-editor').value, '# Daily edited\n');
  assert.match(q('status-text').textContent, /^Renamed notes\/daily\.md to archive\/daily\.md/);
  assert.match(q('status-text').textContent, /unsaved edits are still unsaved/);

  await controller.save();

  const write = api.calls.filter(([name]) => name === 'writeNote').at(-1);
  assert.deepEqual(write, ['writeNote', 'archive/daily.md', '# Daily edited\n', 'v1']);
  assert.equal(controller.getState().dirty, false);
  assert.equal(controller.getState().note, 'archive/daily.md');
});

test('a rename conflict is reported inline and the open note keeps its identity', async () => {
  const { q, controller } = await openVaultAndNote({
    handlers: {
      renameNote: () => ({ ok: false, error: { code: 'EEXIST', message: 'EEXIST', path: 'welcome.md' } }),
    },
  });

  q('rename-note-button').click();
  q('note-path-input').value = 'welcome.md';
  q('note-path-submit').click();
  await tick();

  assert.equal(dialogIsOpen(q), true);
  assert.equal(q('note-path-error').textContent, 'A note with that name already exists.');
  assert.equal(controller.getState().note, 'notes/daily.md');
  assert.equal(controller.getState().version, 'v1');
  assert.equal(q('document-title').textContent, 'notes/daily.md');
  assert.equal(q('status-text').dataset.state, 'error');
});

test('renaming a note that disappeared reports ENOENT and keeps the dialog', async () => {
  const { q, controller } = await openVaultAndNote({
    handlers: {
      renameNote: () => ({ ok: false, error: { code: 'ENOENT', message: 'ENOENT', path: 'notes/daily.md' } }),
    },
  });

  q('rename-note-button').click();
  q('note-path-input').value = 'archive/daily.md';
  q('note-path-submit').click();
  await tick();

  assert.equal(dialogIsOpen(q), true);
  assert.match(q('note-path-error').textContent, /no longer on disk/i);
  assert.equal(controller.getState().note, 'notes/daily.md');
  assert.equal(q('status-text').dataset.state, 'error');
});

test('renaming a note that is not open leaves the open editor untouched', async () => {
  const { q, controller } = await openVaultAndNote();

  const result = await controller.renameNote('welcome.md', 'archive/welcome.md');

  assert.equal(result.ok, true);
  assert.equal(controller.getState().note, 'notes/daily.md');
  assert.equal(controller.getState().version, 'v1');
  assert.equal(controller.getState().dirty, false);
  assert.equal(q('note-editor').value, '# Daily\n');
  assert.equal(q('document-title').textContent, 'notes/daily.md');
  assert.equal(q('status-text').textContent, 'Renamed welcome.md to archive/welcome.md');

  const rows = [...q('file-items').querySelectorAll('li.file-item')];
  assert.ok(!rows.some((row) => row.dataset.path === 'welcome.md'));
  assert.ok(rows.some((row) => row.dataset.path === 'archive/welcome.md'));
  assert.deepEqual(
    rows.filter((row) => row.classList.contains('is-active')).map((row) => row.dataset.path),
    ['notes/daily.md'],
  );
});

test('cancelling the rename dialog makes no bridge call', async () => {
  const { q, controller, api } = await openVaultAndNote();
  const callsBefore = api.calls.length;

  q('rename-note-button').click();
  q('note-path-input').value = 'elsewhere.md';
  q('note-path-cancel').click();
  await tick();

  assert.equal(dialogIsOpen(q), false);
  assert.equal(controller.getState().note, 'notes/daily.md');
  assert.deepEqual(api.calls.slice(callsBefore), []);
});

test('creating while dirty asks before discarding and writes nothing when declined', async () => {
  const { q, controller, api } = await openVaultAndNote({ confirm: () => false });
  makeDirty({ q });

  q('new-note-button').click();
  q('note-path-input').value = 'new.md';
  q('note-path-submit').click();
  await tick();

  assert.equal(api.calls.some(([name]) => name === 'createNote'), false);
  assert.equal(dialogIsOpen(q), true);
  assert.equal(q('note-path-error').textContent, 'Save or discard the current note before creating another.');
  assert.equal(controller.getState().note, 'notes/daily.md');
  assert.equal(controller.getState().dirty, true);
  assert.equal(q('note-editor').value, '# Daily edited\n');
});

test('creating while dirty opens the new note after the discard is confirmed', async () => {
  let prompts = 0;
  const { q, controller } = await openVaultAndNote({
    confirm: (message) => {
      prompts += 1;
      assert.match(message, /discard/i);
      return true;
    },
  });
  makeDirty({ q });

  q('new-note-button').click();
  q('note-path-input').value = 'new.md';
  q('note-path-submit').click();
  await tick();

  assert.equal(prompts, 1);
  assert.equal(controller.getState().note, 'new.md');
  assert.equal(controller.getState().dirty, false);
  assert.equal(q('note-editor').value, '');
  assert.equal(dialogIsOpen(q), false);
});

test('a failed list refresh warns but does not claim the create failed', async () => {
  const { q, controller } = await openVaultAndNote({
    handlers: {
      listNotes: () => ({ ok: false, error: { code: 'VAULT_ERROR', message: 'listing failed' } }),
    },
  });

  q('new-note-button').click();
  q('note-path-input').value = 'new.md';
  q('note-path-submit').click();
  await tick();

  assert.equal(controller.getState().note, 'new.md');
  assert.equal(q('status-text').textContent, 'Created new.md · file list could not be refreshed');
  assert.equal(q('status-text').dataset.state, 'warning');
  assert.doesNotMatch(q('status-text').textContent, /could not create/i);
  assert.equal(dialogIsOpen(q), false);
});

test('a failed list refresh after rename warns but keeps the renamed identity', async () => {
  const { q, controller } = await openVaultAndNote({
    handlers: {
      listNotes: () => ({ ok: false, error: { code: 'VAULT_ERROR', message: 'listing failed' } }),
    },
  });

  q('rename-note-button').click();
  q('note-path-input').value = 'archive/daily.md';
  q('note-path-submit').click();
  await tick();

  assert.equal(controller.getState().note, 'archive/daily.md');
  assert.match(q('status-text').textContent, /^Renamed notes\/daily\.md to archive\/daily\.md/);
  assert.match(q('status-text').textContent, /file list could not be refreshed/);
  assert.equal(q('status-text').dataset.state, 'warning');
  assert.equal(q('document-title').textContent, 'archive/daily.md');
});

test('a rename that reports newer disk bytes keeps the read version so saves conflict', async () => {
  const { q, controller } = await openVaultAndNote({
    handlers: {
      renameNote: () => ({
        ok: true,
        note: { path: 'archive/daily.md', name: 'daily.md', version: 'v2-external', size: 12, mtimeMs: 9 },
      }),
    },
  });
  makeDirty({ q });

  q('rename-note-button').click();
  q('note-path-input').value = 'archive/daily.md';
  q('note-path-submit').click();
  await tick();

  assert.equal(controller.getState().note, 'archive/daily.md');
  assert.equal(controller.getState().version, 'v1');
  assert.equal(controller.getState().externalChange, true);
  assert.equal(q('editor-banner').hidden, false);
  assert.match(q('status-text').textContent, /changed on disk during the rename/);
  assert.equal(controller.getState().dirty, true);
  assert.equal(q('note-editor').value, '# Daily edited\n');
});
