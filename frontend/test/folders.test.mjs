import test from 'node:test';
import assert from 'node:assert/strict';
import { loadShellDom } from './helpers/dom.mjs';
import { createShellView } from '../src/ui.ts';
import { createVaultController } from '../src/vault-ui.ts';

test('folder controls preserve paths, expansion and dirty-note guard', async () => {
  const dom = await loadShellDom();
  const { document } = dom.window;
  const paths = ['root.md', ' a.md', 'a.md', ' A / spaced.md', 'A/same.md', 'A/深 い/same.md', 'B/same.md'];
  const calls = [];
  const api = {
    openVault: async () => ({ ok: true, vault: { name: 'Vault', files: paths.map(path => ({path, name: path.split('/').at(-1)})) } }),
    readNote: async path => { calls.push(path); return {ok: true, note: {path, content: path, version: 'v'}}; },
    writeNote: async () => ({ok: true}),
  };
  const view = createShellView({ document });
  const controller = createVaultController({document, view, api, confirm: () => false});
  await controller.openVault();
  const list = document.querySelector('[data-testid="file-items"]');
  const folder = path => [...list.querySelectorAll('button.folder-toggle')].find(el => el.dataset.path === path);
  const row = path => [...list.querySelectorAll('li.file-item')].find(el => el.dataset.path === path);
  assert.ok(row('root.md'));
  assert.equal(folder('A').getAttribute('aria-expanded'), 'true');
  folder('A').click();
  assert.equal(folder('A').getAttribute('aria-expanded'), 'false');
  assert.equal(folder('A').nextElementSibling.hidden, true);
  folder('A').click();
  assert.equal(folder('A').nextElementSibling.hidden, false);
  assert.equal(folder('A/深 い').getAttribute('aria-expanded'), 'true');
  row(' a.md').click();
  await new Promise(resolve => setImmediate(resolve));
  row('a.md').click();
  await new Promise(resolve => setImmediate(resolve));
  row(' A / spaced.md').click();
  await new Promise(resolve => setImmediate(resolve));
  row('root.md').click();
  await new Promise(resolve => setImmediate(resolve));
  row('A/same.md').dispatchEvent(new dom.window.KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true}));
  await new Promise(resolve => setImmediate(resolve));
  row('B/same.md').dispatchEvent(new dom.window.KeyboardEvent('keydown', {key: ' ', bubbles: true, cancelable: true}));
  await new Promise(resolve => setImmediate(resolve));
  row('A/深 い/same.md').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [' a.md', 'a.md', ' A / spaced.md', 'root.md', 'A/same.md', 'B/same.md', 'A/深 い/same.md']);
  const editor = document.querySelector('[data-testid="note-editor"]');
  editor.value = 'draft';
  editor.dispatchEvent(new dom.window.Event('input', {bubbles: true}));
  folder('A').click();
  row('B/same.md').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [' a.md', 'a.md', ' A / spaced.md', 'root.md', 'A/same.md', 'B/same.md', 'A/深 い/same.md']);
  assert.equal(editor.value, 'draft');
  assert.equal(controller.getState().note, 'A/深 い/same.md');
  assert.equal(controller.getState().dirty, true);
});

test('the open note title distinguishes whitespace in each path component', async () => {
  const dom = await loadShellDom();
  const { document } = dom.window;
  const path = ' A / x.md';
  const api = {
    openVault: async () => ({ ok: true, vault: { name: 'Vault', files: [{path, name: ' x.md'}] } }),
    readNote: async () => ({ ok: true, note: {path, content: 'text', version: 'v'} }),
    writeNote: async () => ({ ok: true }),
  };
  const controller = createVaultController({document, view: createShellView({document}), api});
  await controller.openVault();
  document.querySelector('li.file-item').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(document.querySelector('[data-testid="document-title"]').textContent, '"\\u0020A\\u0020"/"\\u0020x.md"');
  assert.equal(controller.getState().note, path);
});
