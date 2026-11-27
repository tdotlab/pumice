import test from 'node:test';
import assert from 'node:assert/strict';
import { loadShellDom } from './helpers/dom.mjs';
import { createShellView } from '../src/ui.ts';
import { createVaultController } from '../src/vault-ui.ts';

const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
};

async function setup({ confirm = () => true, readNote, writeNote } = {}) {
  const dom = await loadShellDom();
  const { document } = dom.window;
  const paths = [' A /same.md', 'A/same.md', 'A/深 い/same.md', 'B/same.md', 'B/ same.md', 'B/café.md', 'B/cafe\u0301.md'];
  const calls = [];
  const note = (path, content = `contents ${path}`, version = 'v1') => ({ ok: true, note: { path, content, version } });
  const api = {
    openVault: async () => ({ ok: true, vault: { name: 'fictional', files: paths.map(path => ({ path, name: path.split('/').at(-1) })) } }),
    readNote: async path => { calls.push(['read', path]); return readNote ? readNote(path, note) : note(path); },
    writeNote: async (path, content, version) => { calls.push(['write', path, content, version]); return writeNote ? writeNote(path, content, version, note) : note(path, content, 'v2'); },
  };
  const view = createShellView({ document });
  const controller = createVaultController({ document, view, api, confirm });
  await controller.openVault();
  const row = path => [...document.querySelectorAll('li.file-item')].find(el => el.dataset.path === path);
  const folder = path => [...document.querySelectorAll('button.folder-toggle')].find(el => el.dataset.path === path);
  const editor = document.querySelector('[data-testid="note-editor"]');
  const edit = value => { editor.value = value; editor.dispatchEvent(new dom.window.Event('input', { bubbles: true })); };
  return { controller, paths, calls, note, row, folder, editor, edit, dom };
}

test('folder rows route exact duplicate, whitespace and Unicode paths; dirty cancel survives collapse', async () => {
  const t = await setup({ confirm: () => false });
  for (const path of t.paths) {
    assert.ok(t.row(path));
    t.row(path).click();
    await tick();
    assert.equal(t.controller.getState().note, path);
  }
  assert.deepEqual(t.calls.map(call => call[1]), t.paths);
  assert.equal(t.folder(' A ').textContent, '"\\u0020A\\u0020"');
  t.edit('draft');
  t.folder('B').click();
  assert.equal(t.folder('B').nextElementSibling.hidden, true);
  t.row('A/same.md').click();
  await tick();
  assert.equal(t.calls.length, t.paths.length);
  assert.equal(t.controller.getState().note, t.paths.at(-1));
  assert.equal(t.editor.value, 'draft');
  assert.equal(t.controller.getState().dirty, true);
  t.controller.destroy(); t.dom.window.close();
});

for (const order of ['read-first', 'write-first']) {
  test(`folder switch and save retain note identity (${order})`, async () => {
    const read = deferred(), write = deferred();
    let writes = 0;
    const a = ' A /same.md', b = 'A/深 い/same.md';
    const t = await setup({
      readNote: (path, note) => path === b ? read.promise : note(path),
      writeNote: (path, content, version, note) => ++writes === 1 ? write.promise : note(path, content, 'v3'),
    });
    t.row(a).click(); await tick();
    t.edit('draft A');
    t.row(b).click(); await tick();
    assert.deepEqual(t.calls.at(-1), ['read', b]);
    const saving = t.controller.save();
    if (order === 'read-first') { read.resolve(t.note(b)); await tick(); write.resolve(t.note(a, 'draft A', 'v2')); await saving; }
    else { write.resolve(t.note(a, 'draft A', 'v2')); await saving; read.resolve(t.note(b)); await tick(); }
    assert.equal(t.controller.getState().note, a);
    assert.equal(t.editor.value, 'draft A');
    t.edit('second A'); await t.controller.save();
    assert.deepEqual(t.calls.filter(call => call[0] === 'write'), [
      ['write', a, 'draft A', 'v1'], ['write', a, 'second A', 'v2'],
    ]);
    t.controller.destroy(); t.dom.window.close();
  });
}

test('a mixed-ending note reached through a nested folder refuses regular and forced edited saves', async () => {
  const path = 'A/深 い/same.md';
  const t = await setup({ readNote: (p, note) => note(p, '\ufeffa\r\nb\nc\r') });
  t.row(path).click(); await tick();
  t.edit('\ufeffnew\na\nb\nc\n');
  assert.equal((await t.controller.save()).error.code, 'MIXED_LINE_ENDINGS');
  assert.equal((await t.controller.overwrite()).error.code, 'MIXED_LINE_ENDINGS');
  assert.equal(t.calls.filter(call => call[0] === 'write').length, 0);
  assert.equal(t.controller.getState().note, path);
  assert.equal(t.controller.getState().dirty, true);
  assert.equal(t.editor.value, '\ufeffnew\na\nb\nc\n');
  t.controller.destroy(); t.dom.window.close();
});
