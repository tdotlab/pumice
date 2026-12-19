/**
 * Note and folder lifecycle wiring: delete/move note, create/rename/delete
 * folder, the file-list context menu, confirmations and error surfacing.
 *
 * The bridge is an in-memory fake that enforces the same not-found, no-clobber
 * and "never create parents" rules as the Rust core, so these tests exercise
 * the real shell markup and controller without touching a real vault.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { installDialogSupport, loadShellDom } from './helpers/dom.mjs';
import { createShellView } from '../src/ui.ts';
import { createVaultController } from '../src/vault-ui.ts';

const flush = async (times = 6) => {
  for (let index = 0; index < times; index += 1) await new Promise((resolve) => setImmediate(resolve));
};

const INITIAL_NOTES = [
  ['notes/daily.md', { content: '# Daily\n', version: 'v1', size: 8, mtimeMs: 1 }],
  ['welcome.md', { content: '# Welcome\n', version: 'w1', size: 10, mtimeMs: 2 }],
  ['archive/old.md', { content: 'old\n', version: 'o1', size: 4, mtimeMs: 3 }],
];

function failure(code, message = code) {
  return { ok: false, error: { code, message } };
}

function makeApi(handlers = {}) {
  const notes = new Map(INITIAL_NOTES.map(([path, note]) => [path, { ...note }]));
  const folders = new Set(['notes', 'archive', 'archive/deep']);
  const calls = [];

  const last = path => path.split('/').pop();
  const summary = (path, note) => ({ path, name: last(path), size: note.size, mtimeMs: note.mtimeMs, utf8: true });
  const metadata = path => ({ ...summary(path, notes.get(path)), version: notes.get(path).version });
  const files = () => [...notes.keys()].sort().map(path => summary(path, notes.get(path)));
  const parentOf = path => path.split('/').slice(0, -1).join('/');
  const underneath = (prefix, path) => path.startsWith(`${prefix}/`);
  const notePathsUnder = prefix => [...notes.keys()].filter(path => underneath(prefix, path));
  const folderPathsUnder = prefix => [...folders].filter(path => path === prefix || underneath(prefix, path));
  const unsafe = path => path.startsWith('/') || path.split('/').includes('..');
  const folderExists = path =>
    path === '' || folders.has(path) || [...notes.keys()].some(note => note.startsWith(`${path}/`));

  const defaults = {
    openVault: () => ({ ok: true, vault: { name: 'Field Notes', root: '/vault', files: files() } }),
    listNotes: () => ({ ok: true, files: files() }),
    readNote: path => (notes.has(path) ? { ok: true, note: { path, name: last(path), ...notes.get(path) } } : failure('ENOENT')),
    writeNote: (path, content, expectedVersion) => {
      const existing = notes.get(path);
      if (!existing) return failure('ENOENT');
      if (expectedVersion && expectedVersion !== existing.version) return failure('CONFLICT');
      const next = { content, version: `w:${content.length}`, size: content.length, mtimeMs: 20 };
      notes.set(path, next);
      return { ok: true, note: metadata(path) };
    },
    statNote: path => ({ ok: true, note: notes.has(path) ? { version: notes.get(path).version } : null }),
    createNote: (path, content) => {
      if (unsafe(path)) return failure('SECURITY');
      if (notes.has(path) || folders.has(path)) return failure('EEXIST');
      if (!folderExists(parentOf(path))) return failure('ENOENT');
      notes.set(path, { content, version: `c:${path}`, size: content.length, mtimeMs: 4 });
      return { ok: true, note: metadata(path) };
    },
    renameNote: (from, to) => moveNote(from, to),
    moveNote: (from, to) => {
      if (unsafe(from) || unsafe(to)) return failure('SECURITY');
      if (!notes.has(from)) return failure('ENOENT');
      if (notes.has(to) || folders.has(to)) return failure('EEXIST');
      if (!folderExists(parentOf(to))) return failure('ENOENT');
      notes.set(to, { ...notes.get(from) });
      notes.delete(from);
      return { ok: true, note: metadata(to) };
    },
    deleteNote: path => {
      if (folders.has(path)) return failure('EISDIR');
      if (!notes.has(path)) return failure('ENOENT');
      notes.delete(path);
      return { ok: true, deleted: true };
    },
    createFolder: path => {
      if (path === '' || path === '.') return failure('SECURITY');
      if (unsafe(path)) return failure('SECURITY');
      if (folderExists(path) || notes.has(path)) return failure('EEXIST');
      if (!folderExists(parentOf(path))) return failure('ENOENT');
      folders.add(path);
      return { ok: true, folder: { path, name: last(path) } };
    },
    renameFolder: (from, to) => {
      if (unsafe(to)) return failure('SECURITY');
      if (!folders.has(from)) return failure('ENOENT');
      if (folderExists(to) || notes.has(to)) return failure('EEXIST');
      if (!folderExists(parentOf(to))) return failure('ENOENT');
      if (to === from || to.startsWith(`${from}/`)) return failure('INVALID_TARGET');
      for (const [path, note] of [...notes]) {
        if (underneath(from, path)) {
          notes.delete(path);
          notes.set(`${to}${path.slice(from.length)}`, note);
        }
      }
      for (const folder of [...folders]) {
        if (underneath(from, folder)) {
          folders.delete(folder);
          folders.add(`${to}${folder.slice(from.length)}`);
        }
      }
      folders.delete(from);
      folders.add(to);
      return { ok: true, folder: { path: to, name: last(to) } };
    },
    deleteFolder: (path, recursive) => {
      if (path === '' || path === '.') return failure('SECURITY');
      if (unsafe(path)) return failure('SECURITY');
      if (!folderExists(path)) return failure('ENOENT');
      const childNotes = notePathsUnder(path);
      const childFolders = folderPathsUnder(path).filter(folder => folder !== path);
      if (!recursive && (childNotes.length > 0 || childFolders.length > 0)) return failure('ENOTEMPTY');
      for (const note of childNotes) notes.delete(note);
      for (const folder of childFolders) folders.delete(folder);
      folders.delete(path);
      return { ok: true, deleted: true, recursive };
    },
  };

  const api = { calls, notes, folders };
  for (const [name, fallback] of Object.entries(defaults)) {
    api[name] = async (...args) => {
      calls.push([name, ...args]);
      return handlers[name] ? handlers[name](...args) : fallback(...args);
    };
  }
  return api;
}

async function mount({ handlers = {}, answer = true } = {}) {
  const dom = await loadShellDom();
  installDialogSupport(dom.window);
  const { document } = dom.window;
  const view = createShellView({ document, onOpenVault() {} });
  const api = makeApi(handlers);
  const confirms = [];
  const controller = createVaultController({
    document,
    view,
    api,
    confirm: async (message, options) => {
      confirms.push({ message, ...options });
      return typeof answer === 'function' ? answer(message, options) : answer;
    },
  });
  const q = id => document.querySelector(`[data-testid="${id}"]`);
  return { dom, document, window: dom.window, view, api, controller, q, confirms };
}

async function openVault(h) {
  await h.controller.openVault();
  await flush();
  return h;
}

async function openNote(h, path) {
  const row = h.q('file-items').querySelector(`li.file-item[data-path="${path}"]`);
  assert.ok(row, `expected a row for ${path}`);
  row.click();
  await flush();
}

function makeDirty(h, text = '# Edited\n') {
  const editor = h.q('note-editor');
  editor.value = text;
  editor.dispatchEvent(new h.window.Event('input', { bubbles: true }));
}

function openDialog(h, kind) {
  const testId = {
    create: 'new-note-button',
    'create-folder': 'new-folder-button',
    move: 'move-note-button',
  }[kind];
  h.q(testId).click();
}

async function submitPath(h, value) {
  h.q('note-path-input').value = value;
  h.q('note-path-form').dispatchEvent(new h.window.Event('submit', { bubbles: true, cancelable: true }));
  await flush();
}

function openRowMenu(h, path) {
  const row = h.q('file-items').querySelector(`li[data-path="${path}"]`);
  assert.ok(row, `expected a row for ${path}`);
  row.dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
}

function menuActions(h) {
  return [...h.q('file-menu').querySelectorAll('.file-menu-item')].map(button => button.dataset.action);
}

async function clickMenuAction(h, action) {
  const button = h.q('file-menu').querySelector(`[data-action="${action}"]`);
  assert.ok(button, `expected menu action ${action}`);
  button.click();
  await flush();
}

function dialogError(h) {
  const error = h.q('note-path-error');
  return error.hidden ? '' : error.textContent;
}

// ---- delete note -----------------------------------------------------------

test('delete note confirms with its path, removes it and clears the editor', async () => {
  const h = await openVault(await mount());
  await openNote(h, 'notes/daily.md');
  await makeDirty(h);

  h.controller.deleteNote();
  await flush();

  assert.equal(h.confirms.length, 1);
  assert.match(h.confirms[0].message, /notes\/daily\.md/);
  assert.match(h.confirms[0].message, /unsaved changes/i);
  assert.deepEqual(h.api.calls.filter(([name]) => name === 'deleteNote'), [['deleteNote', 'notes/daily.md']]);
  assert.equal(h.controller.getState().note, null);
  assert.equal(h.q('document-title').textContent, 'Nothing open');
  assert.equal(h.q('note-editor').hidden, true);
  assert.equal(h.q('file-items').querySelector('li.file-item[data-path="notes/daily.md"]'), null);
  assert.match(h.q('status-text').textContent, /Deleted notes\/daily\.md/);
});

test('cancelling the delete confirmation keeps the note and its draft', async () => {
  const h = await openVault(await mount({ answer: false }));
  await openNote(h, 'notes/daily.md');
  makeDirty(h, '# keep me\n');

  const result = await h.controller.deleteNote();
  await flush();

  assert.equal(result.canceled, true);
  assert.equal(h.api.calls.filter(([name]) => name === 'deleteNote').length, 0);
  assert.equal(h.controller.getState().note, 'notes/daily.md');
  assert.equal(h.q('note-editor').value, '# keep me\n');
  assert.match(h.q('status-text').textContent, /cancelled/i);
});

test('a failing delete surfaces the core code and leaves the draft alone', async () => {
  const h = await openVault(await mount({
    handlers: { deleteNote: () => failure('EACCES', 'Permission denied') },
  }));
  await openNote(h, 'notes/daily.md');
  makeDirty(h, '# draft\n');

  await h.controller.deleteNote();
  await flush();

  assert.match(h.q('editor-banner-text').textContent, /\[EACCES\]/);
  assert.match(h.q('status-text').textContent, /\[EACCES\]/);
  assert.equal(h.q('editor-banner').hidden, false);
  assert.equal(h.controller.getState().note, 'notes/daily.md');
  assert.equal(h.q('note-editor').value, '# draft\n');
  assert.ok(h.q('file-items').querySelector('li.file-item[data-path="notes/daily.md"]'));
});

// ---- create folder ---------------------------------------------------------

test('create folder reports EEXIST with the code and keeps the dialog open', async () => {
  const h = await openVault(await mount());
  openDialog(h, 'create-folder');
  await flush();

  assert.equal(h.q('note-path-dialog').open, true);
  assert.equal(h.q('note-path-title').textContent, 'New folder');
  assert.match(h.q('note-path-help').textContent, /parent folder must already exist/i);

  await submitPath(h, 'notes');

  assert.match(dialogError(h), /\[EEXIST\]/);
  assert.equal(h.q('note-path-dialog').open, true);
  assert.deepEqual(h.api.calls.filter(([name]) => name === 'createFolder'), [['createFolder', 'notes']]);
});

test('create folder refuses absolute and parent-traversal paths without calling the bridge', async () => {
  const h = await openVault(await mount());
  openDialog(h, 'create-folder');
  await flush();

  await submitPath(h, '/tmp/escape');
  assert.match(dialogError(h), /relative to the vault/);

  await submitPath(h, '../outside');
  assert.match(dialogError(h), /“\.\.”/);

  assert.equal(h.api.calls.filter(([name]) => name === 'createFolder').length, 0);
});

test('creating an empty folder shows it in the tree and remembers it', async () => {
  const h = await openVault(await mount());
  openDialog(h, 'create-folder');
  await flush();

  await submitPath(h, 'notes/ideas');

  assert.equal(h.q('note-path-dialog').open, false);
  assert.ok(h.q('file-items').querySelector('li.folder-item[data-path="notes"]'));
  assert.ok(h.q('file-items').querySelector('li.folder-item[data-path="notes/ideas"]'));
  assert.deepEqual(h.api.calls.filter(([name]) => name === 'createFolder'), [['createFolder', 'notes/ideas']]);
  assert.match(h.q('status-text').textContent, /Created folder notes\/ideas/);
});

// ---- rename folder ---------------------------------------------------------

test('renaming a folder re-points the open note, keeps the draft and the next save uses the new path', async () => {
  const h = await openVault(await mount());
  await openNote(h, 'archive/old.md');
  makeDirty(h, 'old edited\n');

  openRowMenu(h, 'archive');
  assert.deepEqual(menuActions(h), [
    'new-note-here',
    'new-folder-here',
    'rename-folder',
    'delete-folder',
    'delete-folder-recursive',
  ]);
  await clickMenuAction(h, 'rename-folder');

  assert.equal(h.q('note-path-dialog').open, true);
  assert.equal(h.q('note-path-input').value, 'archive');

  await submitPath(h, 'archive-2026');

  assert.deepEqual(h.api.calls.filter(([name]) => name === 'renameFolder'), [
    ['renameFolder', 'archive', 'archive-2026'],
  ]);
  assert.equal(h.controller.getState().note, 'archive-2026/old.md');
  assert.equal(h.controller.getState().dirty, true);
  assert.equal(h.q('document-title').textContent, 'archive-2026/old.md');
  assert.ok(h.q('file-items').querySelector('li.file-item[data-path="archive-2026/old.md"]'));
  assert.equal(h.q('file-items').querySelector('li.folder-item[data-path="archive"]'), null);

  await h.controller.save();
  await flush();

  const write = h.api.calls.filter(([name]) => name === 'writeNote').at(-1);
  assert.equal(write[1], 'archive-2026/old.md');
  assert.equal(write[2], 'old edited\n');
});

test('renaming a folder onto an existing path reports EEXIST and moves nothing', async () => {
  const h = await openVault(await mount());
  openRowMenu(h, 'notes');
  await clickMenuAction(h, 'rename-folder');
  await submitPath(h, 'archive');

  assert.match(dialogError(h), /\[EEXIST\]/);
  assert.equal(h.q('note-path-dialog').open, true);
  assert.ok(h.q('file-items').querySelector('li.file-item[data-path="notes/daily.md"]'));
  assert.ok(h.q('file-items').querySelector('li.folder-item[data-path="archive"]'));
});

// ---- delete folder ---------------------------------------------------------

test('deleting an empty folder refreshes the tree and keeps sibling notes', async () => {
  const h = await openVault(await mount());
  // The core listing is note-only, so an empty folder is known to the tree
  // once it has been created in this session.
  await h.controller.createFolder('notes/empty');
  await flush();
  assert.ok(h.q('file-items').querySelector('li.folder-item[data-path="notes/empty"]'));

  openRowMenu(h, 'notes/empty');
  await clickMenuAction(h, 'delete-folder');

  assert.equal(h.confirms.length, 1);
  assert.match(h.confirms[0].message, /empty folder/);
  assert.deepEqual(h.api.calls.filter(([name]) => name === 'deleteFolder'), [
    ['deleteFolder', 'notes/empty', false],
  ]);
  assert.equal(h.q('file-items').querySelector('li.folder-item[data-path="notes/empty"]'), null);
  assert.ok(h.q('file-items').querySelector('li.file-item[data-path="archive/old.md"]'));
  assert.equal(h.controller.getState().folders.includes('notes/empty'), false);
});

test('a non-recursive delete of a non-empty folder shows ENOTEMPTY and changes nothing', async () => {
  const h = await openVault(await mount());
  openRowMenu(h, 'archive');
  await clickMenuAction(h, 'delete-folder');

  assert.match(h.q('status-text').textContent, /\[ENOTEMPTY\]/);
  assert.match(h.q('editor-banner-text').textContent, /not empty/i);
  assert.ok(h.q('file-items').querySelector('li.file-item[data-path="archive/old.md"]'));
});

test('recursive delete warns with the note count, clears the open note and removes the folder', async () => {
  const h = await openVault(await mount());
  await openNote(h, 'archive/old.md');

  openRowMenu(h, 'archive');
  await clickMenuAction(h, 'delete-folder-recursive');

  assert.equal(h.confirms.length, 1);
  assert.match(h.confirms[0].message, /1 note/);
  assert.equal(h.confirms[0].title, 'Delete folder and contents?');
  assert.deepEqual(h.api.calls.filter(([name]) => name === 'deleteFolder'), [
    ['deleteFolder', 'archive', true],
  ]);
  assert.equal(h.controller.getState().note, null);
  assert.equal(h.q('note-editor').hidden, true);
  assert.equal(h.q('file-items').querySelector('li.folder-item[data-path="archive"]'), null);
  assert.equal(h.q('file-items').querySelector('li.file-item[data-path="archive/old.md"]'), null);
});

test('the vault root, "." and symlink-style escapes are refused before any write', async () => {
  const h = await openVault(await mount());

  const root = await h.controller.deleteFolder('.', { recursive: true });
  const empty = await h.controller.deleteFolder('', { recursive: true });
  assert.equal(root.error.code, 'SECURITY');
  assert.equal(empty.error.code, 'INVALID_PATH');
  assert.match(h.q('status-text').textContent, /\[SECURITY\]/);

  const escaped = await h.controller.renameFolder('archive', '../outside');
  assert.equal(escaped.error.code, 'INVALID_PATH');

  assert.equal(h.api.calls.filter(([name]) => ['deleteFolder', 'renameFolder'].includes(name)).length, 0);
});

test('a symlink escape reported by the core is surfaced with its code', async () => {
  const h = await openVault(await mount({
    handlers: { deleteFolder: () => failure('SECURITY', 'path escapes the vault') },
  }));
  await h.controller.createFolder('notes/linked');
  await flush();

  await h.controller.deleteFolder('notes/linked', { recursive: true });
  await flush();

  assert.match(h.q('status-text').textContent, /\[SECURITY\]/);
  assert.match(h.q('editor-banner-text').textContent, /\[SECURITY\]/);
  assert.ok(h.q('file-items').querySelector('li.folder-item[data-path="notes/linked"]'));
});

// ---- move note -------------------------------------------------------------

test('moving the open note through the dialog updates its path and the listing', async () => {
  const h = await openVault(await mount());
  await openNote(h, 'notes/daily.md');

  openDialog(h, 'move');
  await flush();
  assert.equal(h.q('note-path-title').textContent, 'Move note');
  assert.match(h.q('note-path-help').textContent, /does not create folders/);
  assert.equal(h.q('note-path-input').value, 'notes/daily.md');

  await submitPath(h, 'archive/daily.md');

  assert.deepEqual(h.api.calls.filter(([name]) => name === 'moveNote'), [
    ['moveNote', 'notes/daily.md', 'archive/daily.md'],
  ]);
  assert.equal(h.controller.getState().note, 'archive/daily.md');
  assert.equal(h.q('document-title').textContent, 'archive/daily.md');
  assert.ok(h.q('file-items').querySelector('li.file-item[data-path="archive/daily.md"]'));
  assert.equal(h.q('file-items').querySelector('li.file-item[data-path="notes/daily.md"]'), null);
  assert.match(h.q('status-text').textContent, /Moved notes\/daily\.md to archive\/daily\.md/);
});

test('moving to a missing folder reports ENOENT, creates nothing and keeps the note open', async () => {
  const h = await openVault(await mount());
  await openNote(h, 'notes/daily.md');

  openDialog(h, 'move');
  await flush();
  await submitPath(h, 'missing/daily.md');

  assert.match(dialogError(h), /\[ENOENT\]/);
  assert.match(dialogError(h), /does not create parent folders/);
  assert.deepEqual(h.api.calls.filter(([name]) => name === 'moveNote'), [
    ['moveNote', 'notes/daily.md', 'missing/daily.md'],
  ]);
  assert.equal(h.controller.getState().note, 'notes/daily.md');
  assert.equal(h.api.folders.has('missing'), false);
  assert.ok(h.q('file-items').querySelector('li.file-item[data-path="notes/daily.md"]'));
});

test('moving onto an existing note is a no-clobber EEXIST', async () => {
  const h = await openVault(await mount());
  await openNote(h, 'notes/daily.md');

  openDialog(h, 'move');
  await flush();
  await submitPath(h, 'welcome.md');

  assert.match(dialogError(h), /\[EEXIST\]/);
  assert.equal(h.controller.getState().note, 'notes/daily.md');
  assert.equal(h.api.notes.get('welcome.md').content, '# Welcome\n');
});

// ---- menu ------------------------------------------------------------------

test('the row menu opens on right-click and Shift+F10 and closes on Escape', async () => {
  const h = await openVault(await mount());

  openRowMenu(h, 'notes/daily.md');
  assert.equal(h.q('file-menu').hidden, false);
  assert.deepEqual(menuActions(h), ['rename-note', 'move-note', 'delete-note']);

  h.document.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(h.q('file-menu').hidden, true);
  assert.equal(h.q('file-menu').children.length, 0);

  const folderToggle = h.q('file-items').querySelector('li.folder-item[data-path="archive"] .folder-toggle');
  folderToggle.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true }));
  assert.equal(h.q('file-menu').hidden, false);
  assert.ok(menuActions(h).includes('delete-folder-recursive'));

  h.document.body.click();
  assert.equal(h.q('file-menu').hidden, true);
});

test('delete note from the row menu deletes the row and keeps a second note intact', async () => {
  const h = await openVault(await mount());
  openRowMenu(h, 'welcome.md');
  await clickMenuAction(h, 'delete-note');

  assert.deepEqual(h.api.calls.filter(([name]) => name === 'deleteNote'), [['deleteNote', 'welcome.md']]);
  assert.equal(h.q('file-items').querySelector('li.file-item[data-path="welcome.md"]'), null);
  assert.ok(h.q('file-items').querySelector('li.file-item[data-path="notes/daily.md"]'));
  assert.equal(h.api.notes.get('notes/daily.md').content, '# Daily\n');
});
