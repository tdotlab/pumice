import test from 'node:test';
import assert from 'node:assert/strict';
import { EditorView } from '@codemirror/view';
import { installDialogSupport, loadShellDom } from './helpers/dom.mjs';
import { createPumiceEditor } from '../src/editor.ts';
import { createShellView } from '../src/ui.ts';
import { createVaultController } from '../src/vault-ui.ts';
import { createWorkspace } from '../src/workspace.ts';

const GLOBALS = ['window', 'Window', 'document', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame'];

/** A vault held in memory: notes, config files and recovery drafts. */
function memoryVault({ root = '/vault', notes = {}, config = {}, drafts = {} } = {}) {
  const files = new Map(Object.entries(notes));
  const vault = { root, files, config: new Map(Object.entries(config)), drafts: new Map(Object.entries(drafts)), version: 1 };
  vault.summary = (path) => ({
    path, name: path.split('/').at(-1), size: files.get(path).length, mtimeMs: 1, version: `v:${files.get(path)}`,
  });
  vault.list = () => [...files.keys()].sort().map(vault.summary);
  return vault;
}

const missing = { ok: false, error: { code: 'ENOENT', message: 'No such note' } };

function apiFor(getVault, overrides = {}) {
  const calls = [];
  const v = () => getVault();
  const handlers = {
    openVault: () => ({ ok: true, vault: { name: v().root.slice(1), root: v().root, files: v().list() } }),
    listNotes: () => ({ ok: true, files: v().list() }),
    readNote: (path) => (v().files.has(path)
      ? { ok: true, note: { ...v().summary(path), content: v().files.get(path) } }
      : missing),
    statNote: (path) => ({ ok: true, note: v().files.has(path) ? v().summary(path) : null }),
    writeNote: (path, content) => {
      v().files.set(path, content);
      return { ok: true, note: v().summary(path) };
    },
    createNote: (path, content) => {
      if (v().files.has(path)) return { ok: false, error: { code: 'EEXIST', message: 'exists' } };
      v().files.set(path, content);
      return { ok: true, note: v().summary(path) };
    },
    renameNote: (from, to) => {
      v().files.set(to, v().files.get(from));
      v().files.delete(from);
      return { ok: true, note: v().summary(to), updatedLinks: 0, updatedNotes: [], failedNotes: [] };
    },
    deleteNote: (path) => ({ ok: true, deleted: v().files.delete(path), trashed: true }),
    noteLinks: () => ({ ok: true, links: [] }),
    noteBacklinks: () => ({ ok: true, backlinks: [] }),
    noteFrontmatter: () => ({ ok: true, frontmatter: { properties: {}, tags: [] } }),
    listTags: () => ({ ok: true, tags: [] }),
    vaultGraph: () => ({ ok: true, graph: { nodes: [], edges: [] } }),
    readConfig: (name) => ({ ok: true, name, data: v().config.get(name) ?? null }),
    writeConfig: (name, data) => {
      v().config.set(name, structuredClone(data));
      return { ok: true, name };
    },
    saveDraft: (path, content, baseVersion) => {
      const draft = { path, content, baseVersion };
      v().drafts.set(path, draft);
      return { ok: true, draft };
    },
    loadDraft: (path) => ({ ok: true, draft: v().drafts.get(path) ?? null }),
    clearDraft: (path) => ({ ok: true, cleared: v().drafts.delete(path) }),
    listDrafts: () => ({ ok: true, drafts: [...v().drafts.values()] }),
    ensureDailyNote: () => missing,
    ...overrides,
  };
  const api = { calls };
  for (const [name, handler] of Object.entries(handlers)) {
    api[name] = async (...args) => {
      calls.push([name, ...args]);
      return handler(...args);
    };
  }
  return api;
}

const settle = async () => {
  for (let i = 0; i < 12; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

async function withWorkspace({ vault = memoryVault(), overrides, confirm = () => true }, fn) {
  const dom = await loadShellDom();
  const { window } = dom;
  const { document } = window;
  installDialogSupport(window);
  const saved = Object.fromEntries(GLOBALS.map((name) => [name, globalThis[name]]));
  Object.assign(globalThis, {
    window,
    Window: window.Window,
    document,
    MutationObserver: window.MutationObserver,
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
  });
  window.Range.prototype.getClientRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: function* none() {} });
  window.Range.prototype.getBoundingClientRect = () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 });
  window.HTMLCanvasElement.prototype.getContext = () => null;
  window.Element.prototype.scrollIntoView ??= () => {};
  window.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

  const ctx = { vault };
  const api = apiFor(() => ctx.vault, overrides);
  const view = createShellView({ document, onOpenVault() {} });
  const controller = createVaultController({ document, view, api, confirm });
  const workspace = createWorkspace({ document, window, api, controller });
  const q = (id) => document.querySelector(`[data-testid="${id}"]`);
  const tabs = () => [...document.querySelectorAll('[data-testid="tab-item"]')];
  const tab = (path) => tabs().find((el) => el.dataset.path === path);
  Object.assign(ctx, {
    api, controller, document, window, q, tabs, tab,
    activeTab: () => tabs().find((el) => el.getAttribute('aria-selected') === 'true')?.dataset.path ?? null,
    button: (label) => [...q('modal-root').querySelectorAll('button')].find((el) => el.textContent.trim() === label),
    editor: () => EditorView.findFromDOM(q('cm-editor-host')),
    edit: (text) => {
      const view = EditorView.findFromDOM(q('cm-editor-host'));
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
    },
    editorText: () => q('cm-editor-host').querySelector('.cm-content').textContent,
  });
  try {
    await controller.openVault();
    await settle();
    await fn(ctx);
  } finally {
    workspace.destroy();
    controller.destroy?.();
    await settle();
    Object.assign(globalThis, saved);
    window.close();
  }
}

const TWO_NOTES = { 'a.md': 'alpha\n', 'b.md': 'beta\n' };

test('closing the active tab shows the next note, and closing the last one empties the editor', async () => {
  await withWorkspace({ vault: memoryVault({ notes: TWO_NOTES }) }, async ({ controller, tab, activeTab, editorText, tabs }) => {
    await controller.openNote('a.md');
    await controller.openNote('b.md');
    await settle();
    assert.equal(activeTab(), 'b.md');

    tab('b.md').querySelector('.tab-close').click();
    await settle();
    assert.equal(activeTab(), 'a.md');
    assert.equal(controller.getActiveNote().path, 'a.md');
    assert.equal(editorText(), 'alpha');

    tab('a.md').querySelector('.tab-close').click();
    await settle();
    assert.equal(tabs().length, 0);
    assert.equal(controller.getActiveNote(), null);
  });
});

test('a refused switch keeps the highlight on the note that is still being edited', async () => {
  await withWorkspace({ vault: memoryVault({ notes: TWO_NOTES }), confirm: () => false }, async (ctx) => {
    const { controller, tab, activeTab, edit } = ctx;
    await controller.openNote('b.md');
    await controller.openNote('a.md');
    await settle();
    edit('alpha, unsaved\n');

    tab('b.md').click();
    await settle();

    assert.equal(controller.getActiveNote().path, 'a.md');
    assert.equal(controller.getDraftText(), 'alpha, unsaved\n');
    assert.equal(activeTab(), 'a.md');
  });
});

test('the restored active tab opens its note', async () => {
  const vault = memoryVault({
    notes: TWO_NOTES,
    config: { 'workspace.json': { version: 1, tabs: [{ path: 'a.md' }, { path: 'b.md' }, { path: 'gone.md' }], activePath: 'b.md', split: 'none' } },
  });
  await withWorkspace({ vault }, async ({ controller, activeTab, tabs, editorText }) => {
    assert.deepEqual(tabs().map((el) => el.dataset.path), ['a.md', 'b.md']);
    assert.equal(activeTab(), 'b.md');
    assert.equal(controller.getActiveNote()?.path, 'b.md');
    assert.equal(editorText(), 'beta');
  });
});

test('opening another vault carries nothing over from the previous one', async () => {
  const first = memoryVault({
    root: '/first',
    notes: TWO_NOTES,
    config: {
      'bookmarks.json': { version: 1, bookmarks: [{ id: 'x', kind: 'note', path: 'a.md', title: 'a' }] },
      'settings.json': { vaultPrefs: { dailyNotesFolder: 'Journal' } },
    },
  });
  const second = memoryVault({ root: '/second', notes: { 'other.md': 'other\n' } });
  await withWorkspace({ vault: first }, async (ctx) => {
    await ctx.controller.openNote('a.md');
    await settle();

    ctx.vault = second;
    await ctx.controller.openVault();
    await settle();
    assert.equal(ctx.tabs().length, 0);
    assert.equal(ctx.q('bookmarks-pane').textContent.includes('a.md'), false);

    await ctx.controller.openNote('other.md');
    await settle();
    assert.deepEqual(second.config.get('workspace.json').tabs.map((t) => t.path), ['other.md']);
    assert.equal(first.config.get('bookmarks.json').bookmarks.length, 1);
  });
});

test('a config file that cannot be read is never written over', async () => {
  const overrides = {
    readConfig: (name) => (name === 'workspace.json'
      ? { ok: false, error: { code: 'EINVAL', message: 'not JSON' } }
      : { ok: true, name, data: null }),
  };
  await withWorkspace({ vault: memoryVault({ notes: TWO_NOTES }), overrides }, async ({ controller, api }) => {
    await controller.openNote('a.md');
    await settle();
    assert.equal(api.calls.some(([name, file]) => name === 'writeConfig' && file === 'workspace.json'), false);
  });
});

for (const [label, config, expected] of [
  ['by default', {}, 'YYYY-MM-DD'],
  ['when an earlier build saved %Y-%m-%d', { 'settings.json': { vaultPrefs: { dailyNotesFormat: '%Y-%m-%d' } } }, 'YYYY-MM-DD'],
  ['chosen by the user', { 'settings.json': { vaultPrefs: { dailyNotesFormat: 'YYYYMMDD' } } }, 'YYYYMMDD'],
]) {
  test(`the daily note uses a date format the core understands ${label}`, async () => {
    await withWorkspace({ vault: memoryVault({ config }) }, async ({ api, document, window, q }) => {
      document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'p', ctrlKey: true, bubbles: true }));
      const input = q('command-palette-input');
      input.value = "today's daily note";
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
      input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await settle();
      const call = api.calls.find(([name]) => name === 'ensureDailyNote');
      assert.equal(call?.[1].dateFormat, expected);
    });
  });
}

test('steady typing still reaches the recovery draft', async (t) => {
  await withWorkspace({ vault: memoryVault({ notes: TWO_NOTES }) }, async ({ controller, vault, editor }) => {
    await controller.openNote('a.md');
    await settle();
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    try {
      // A key every second never leaves the 1.2 s pause the debounce waits for.
      const view = editor();
      for (let i = 0; i < 7; i += 1) {
        view.dispatch({ changes: { from: 0, insert: 'x' } });
        t.mock.timers.tick(1000);
      }
    } finally {
      t.mock.timers.reset();
    }
    await settle();
    assert.match(vault.drafts.get('a.md')?.content ?? '', /^x{5,}alpha/);
  });
});

test('a recovery draft follows its note through a rename', async () => {
  await withWorkspace({ vault: memoryVault({ notes: TWO_NOTES }) }, async ({ controller, vault, edit, api }) => {
    await controller.openNote('a.md');
    await settle();
    edit('alpha, unsaved\n');
    await api.saveDraft('a.md', 'alpha, unsaved\n', 'v1');
    await controller.renameNote('a.md', 'c.md');
    await settle();
    assert.equal(vault.drafts.has('a.md'), false);
    assert.equal(vault.drafts.get('c.md')?.content, 'alpha, unsaved\n');
  });
});

test('a draft whose note is gone is offered as a new note', async () => {
  const vault = memoryVault({
    notes: TWO_NOTES,
    drafts: { 'old/lost.md': { path: 'old/lost.md', content: 'only copy\n', baseVersion: 'v' } },
  });
  await withWorkspace({ vault }, async ({ button }) => {
    button('Save as a note').click();
    await settle();
    assert.equal(vault.files.get('lost (recovered).md'), 'only copy\n');
    assert.equal(vault.drafts.size, 0);
  });
});

test('editing a property keeps newer edits to the frontmatter', async () => {
  const vault = memoryVault({ notes: { 'a.md': '---\nstatus: draft\nowner: me\n---\nbody\n' } });
  await withWorkspace({ vault }, async ({ controller, q, window, editor }) => {
    await controller.openNote('a.md');
    await settle();
    const view = editor();
    const at = view.state.doc.toString().indexOf('draft');
    view.dispatch({ changes: { from: at, to: at + 5, insert: 'final' } });
    await settle();

    const owner = [...q('properties-editor').querySelectorAll('input')].find((el) => el.value === 'me');
    owner.value = 'you';
    owner.dispatchEvent(new window.Event('input', { bubbles: true }));
    owner.dispatchEvent(new window.Event('change', { bubbles: true }));
    await settle();
    assert.equal(controller.getDraftText(), '---\nstatus: final\nowner: you\n---\nbody\n');
  });
});

test('an embedded note is loaded into the preview', async () => {
  const vault = memoryVault({ notes: { 'a.md': '![[b]]\n', 'b.md': 'beta text\n' } });
  await withWorkspace({ vault }, async ({ controller, q }) => {
    await controller.openNote('a.md');
    controller.setMode('preview');
    await settle();
    assert.match(q('note-preview').textContent, /beta text/);
  });
});

test('the Source button leaves Live Preview', async () => {
  await withWorkspace({ vault: memoryVault({ notes: { 'a.md': 'x\n\n- [ ] task\n' } }) }, async ({ controller, q }) => {
    await controller.openNote('a.md');
    const live = () => q('cm-editor-host').querySelector('.cm-lp-checkbox') !== null;
    q('view-live-button').click();
    assert.equal(live(), true);
    q('view-source-button').click();
    assert.equal(live(), false);
    assert.equal(q('view-source-button').getAttribute('aria-pressed'), 'true');

    q('view-live-button').click();
    q('view-preview-button').click();
    q('view-source-button').click();
    assert.equal(live(), false);
  });
});

test('refreshing the file list leaves the chosen sidebar pane alone', async () => {
  await withWorkspace({ vault: memoryVault({ notes: TWO_NOTES }) }, async ({ controller, document, q }) => {
    await controller.openNote('a.md');
    assert.equal(q('search-form').hidden, true);
    document.querySelector('[data-rail-pane="search"]').click();
    await controller.refreshFileList();
    assert.equal(q('search-form').hidden, false);
    assert.equal(q('file-list').hidden, true);
  });
});

test('the editor passes on the CSP nonce of the page, or its styles are refused', async () => {
  await withWorkspace({}, async ({ document }) => {
    const placeholder = document.head.querySelector('style:not(:first-child)');
    assert.ok(placeholder, 'index.html keeps the element Tauri puts the nonce on');
    placeholder.setAttribute('nonce', 'n0nce');
    const editor = createPumiceEditor(document.body.appendChild(document.createElement('div')));
    assert.equal(editor.getView().state.facet(EditorView.cspNonce), 'n0nce');
    editor.destroy();
  });
});

test('links a rename updates inside the open note are not reported as somebody else’s change', async () => {
  const vault = memoryVault({ notes: { 'a.md': 'see [[b]]\n', 'b.md': 'beta\n' } });
  const overrides = {
    renameNote: (from, to) => {
      vault.files.set(to, vault.files.get(from));
      vault.files.delete(from);
      vault.files.set('a.md', 'see [[c]]\n');
      return { ok: true, note: vault.summary(to), updatedLinks: 1, updatedNotes: ['a.md'], failedNotes: [] };
    },
  };
  await withWorkspace({ vault, overrides }, async ({ controller, q, edit }) => {
    await controller.openNote('a.md');
    await controller.renameNote('b.md', 'c.md');
    await settle();
    assert.equal(controller.getDraftText(), 'see [[c]]\n');
    assert.equal(q('editor-banner').hidden, true);
    assert.match(q('status-text').textContent, /updated 1 link/);

    edit('see [[c]] and my edit\n');
    await controller.save();
    assert.equal(vault.files.get('a.md'), 'see [[c]] and my edit\n');
  });
});

test('links resolve from the note’s folder, by name and percent-decoded', async () => {
  const vault = memoryVault({ notes: { 'work/today.md': '', 'work/plan.md': '', 'home/plan.md': '', 'deep/er/My Note.md': '' } });
  await withWorkspace({ vault }, async ({ controller }) => {
    await controller.openNote('work/today.md');
    assert.equal(controller.resolveLinkTarget('plan'), 'work/plan.md');
    assert.equal(controller.resolveLinkTarget('home/plan'), 'home/plan.md');
    assert.equal(controller.resolveLinkTarget('My%20Note.md'), 'deep/er/My Note.md');
    assert.equal(controller.resolveLinkTarget('er/my note#Heading'), 'deep/er/My Note.md');
    assert.equal(controller.resolveLinkTarget('../plan'), null);
    assert.equal(controller.resolveLinkTarget('nothing'), null);
  });
});
