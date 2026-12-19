import test from 'node:test';
import assert from 'node:assert/strict';
import { loadShellDom } from './helpers/dom.mjs';
import { createShellView } from '../src/ui.ts';
import {
  byteOffsetToStringIndex,
  createVaultController,
  hasUnclosedFrontmatter,
  lineStartIndex,
} from '../src/vault-ui.ts';
// ---- fixtures -------------------------------------------------------------

const VAULT = {
  ok: true,
  vault: {
    name: 'Research',
    root: '/vault',
    files: [
      { path: 'notes/daily.md', name: 'daily.md', size: 40, mtimeMs: 1, utf8: true },
      { path: 'notes/other.md', name: 'other.md', size: 22, mtimeMs: 2, utf8: true },
      { path: 'welcome.md', name: 'welcome.md', size: 8, mtimeMs: 3, utf8: true },
    ],
  },
};

const DAILY_CONTENT = '# Daily\n\nGrüße Welt\nbeta line\n';

const NOTES = {
  'notes/daily.md': {
    ok: true,
    note: {
      path: 'notes/daily.md',
      name: 'daily.md',
      content: DAILY_CONTENT,
      version: 'd1',
      size: 40,
      mtimeMs: 1,
    },
  },
  'notes/other.md': {
    ok: true,
    note: {
      path: 'notes/other.md',
      name: 'other.md',
      content: '# Other\nsecond line\n',
      version: 'o1',
      size: 22,
      mtimeMs: 2,
    },
  },
  'welcome.md': {
    ok: true,
    note: {
      path: 'welcome.md',
      name: 'welcome.md',
      content: '# Welcome\n',
      version: 'w1',
      size: 8,
      mtimeMs: 3,
    },
  },
};

const EMPTY_FRONTMATTER = { present: false, bodyStart: 0, properties: [], tags: [] };

function makeApi(handlers = {}) {
  const calls = [];
  const call = (name, fallback) => async (...args) => {
    calls.push([name, ...args]);
    return handlers[name] ? handlers[name](...args) : fallback;
  };
  return {
    calls,
    openVault: call('openVault', { ok: false, canceled: true }),
    listNotes: call('listNotes', { ok: true, files: [] }),
    readNote: call('readNote', NOTES['notes/daily.md']),
    writeNote: call('writeNote', { ok: true, note: { ...NOTES['notes/daily.md'].note, content: '# Daily edited\n', version: 'd9' } }),
    statNote: call('statNote', { ok: true, note: { version: 'd1' } }),
    searchNotes: call('searchNotes', { ok: true, matches: [] }),
    noteLinks: call('noteLinks', { ok: true, links: [] }),
    noteBacklinks: call('noteBacklinks', { ok: true, backlinks: [] }),
    noteFrontmatter: call('noteFrontmatter', { ok: true, frontmatter: EMPTY_FRONTMATTER }),
  };
}

async function mount({ handlers = {}, confirm = () => true } = {}) {
  const dom = await loadShellDom();
  const { document } = dom.window;
  const view = createShellView({ document, onOpenVault() {} });
  const api = makeApi({
    openVault: () => VAULT,
    readNote: (notePath) => NOTES[notePath] ?? { ok: false, error: { code: 'ENOENT', message: 'missing' } },
    ...handlers,
  });
  const controller = createVaultController({ document, view, api, confirm });
  const q = (id) => document.querySelector(`[data-testid="${id}"]`);
  const settle = async (times = 2) => {
    for (let index = 0; index < times; index += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  return { dom, document, window: dom.window, view, api, controller, q, settle };
}

async function openVaultAndNote(options = {}) {
  const mounted = await mount(options);
  await mounted.controller.openVault();
  const target = options.notePath ?? 'notes/daily.md';
  const row = [...mounted.q('file-items').querySelectorAll('li.file-item')]
    .find((item) => item.dataset.path === target);
  row.click();
  await mounted.settle(3);
  return mounted;
}

function submitSearch(document, q, text, { caseSensitive = false } = {}) {
  q('search-input').value = text;
  q('search-case').checked = caseSensitive;
  q('search-form').dispatchEvent(new document.defaultView.Event('submit', { bubbles: true, cancelable: true }));
}

// ---- pure helpers ---------------------------------------------------------

test('byte offsets map back to UTF-16 indices', () => {
  const line = 'Grüße Welt';
  assert.equal(byteOffsetToStringIndex(line, 0), 0);
  // "Grüße " is 8 UTF-8 bytes but 6 UTF-16 code units.
  assert.equal(byteOffsetToStringIndex(line, 8), 6);
  assert.equal(byteOffsetToStringIndex(line, 12), 10);
  assert.equal(line.slice(6, 10), 'Welt');
  assert.equal(byteOffsetToStringIndex(line, 999), line.length);
  assert.equal(byteOffsetToStringIndex('😀 x', 4), 2);
});

test('lineStartIndex walks to the requested 1-based line', () => {
  const text = 'one\ntwo\nthree';
  assert.equal(lineStartIndex(text, 1), 0);
  assert.equal(lineStartIndex(text, 2), 4);
  assert.equal(lineStartIndex(text, 3), 8);
  assert.equal(lineStartIndex(text, 9), text.length);
});

test('an unclosed frontmatter block is detected, a closed one is not', () => {
  assert.equal(hasUnclosedFrontmatter('---\ntitle: x\n'), true);
  assert.equal(hasUnclosedFrontmatter('---\r\ntitle: x\r\n---\r\nbody'), false);
  assert.equal(hasUnclosedFrontmatter('---\na: 1\n...\nbody'), false);
  assert.equal(hasUnclosedFrontmatter('# No frontmatter\n'), false);
  assert.equal(hasUnclosedFrontmatter(''), false);
});

// ---- search ---------------------------------------------------------------

test('the search box appears only once a vault is open', async () => {
  const { q, controller, settle } = await mount();
  assert.equal(q('search-form').hidden, true);
  assert.equal(q('search-input').disabled, true);

  await controller.openVault();
  await settle();

  assert.equal(q('search-form').hidden, false);
  assert.equal(q('search-input').disabled, false);
  assert.equal(q('search-state').textContent, 'Type to search this vault.');
});

test('a literal search shows note, line and a highlighted match', async () => {
  const { q, api, document, settle } = await openVaultAndNote({
    handlers: {
      searchNotes: () => ({
        ok: true,
        matches: [
          { relativePath: 'notes/daily.md', lineNumber: 4, line: 'beta line', start: 0, end: 4 },
          { relativePath: 'notes/other.md', lineNumber: 2, line: 'second beta', start: 7, end: 11 },
        ],
      }),
    },
  });

  submitSearch(document, q, 'beta');
  await settle();

  assert.deepEqual(api.calls.find((call) => call[0] === 'searchNotes'), [
    'searchNotes',
    { text: 'beta', caseSensitive: false },
  ]);
  const results = q('search-results');
  assert.equal(results.hidden, false);
  assert.equal(results.querySelectorAll('li.search-result').length, 2);
  const first = results.querySelector('li.search-result');
  assert.equal(first.dataset.path, 'notes/daily.md');
  assert.equal(first.dataset.line, '4');
  assert.equal(first.querySelector('.search-result-path').textContent, 'notes/daily.md:4');
  assert.equal(first.querySelector('mark').textContent, 'beta');
  assert.equal(q('search-state').textContent, '2 matching lines');
});

test('case-sensitive search is passed through to the bridge', async () => {
  const { q, api, document, settle } = await openVaultAndNote();

  submitSearch(document, q, 'Beta', { caseSensitive: true });
  await settle();

  assert.deepEqual(api.calls.find((call) => call[0] === 'searchNotes'), [
    'searchNotes',
    { text: 'Beta', caseSensitive: true },
  ]);
});

test('a search with no matches says so and lists nothing', async () => {
  const { q, document, settle } = await openVaultAndNote();

  submitSearch(document, q, 'nothing-here');
  await settle();

  assert.equal(q('search-results').hidden, true);
  assert.equal(q('search-results').children.length, 0);
  assert.equal(q('search-state').dataset.state, 'empty');
  assert.match(q('search-state').textContent, /No matches for “nothing-here”/);
});

test('a failed search is reported without results', async () => {
  const { q, document, settle } = await openVaultAndNote({
    handlers: {
      searchNotes: () => ({ ok: false, error: { code: 'EACCES', message: 'Permission denied' } }),
    },
  });

  submitSearch(document, q, 'beta');
  await settle();

  assert.equal(q('search-state').dataset.state, 'error');
  assert.match(q('search-state').textContent, /permission denied/i);
  assert.equal(q('search-results').hidden, true);
});

test('clicking a search result opens the note and selects the matched text', async () => {
  const { q, api, document, settle } = await openVaultAndNote({
    handlers: {
      searchNotes: () => ({
        ok: true,
        matches: [{ relativePath: 'notes/other.md', lineNumber: 2, line: 'second line', start: 0, end: 6 }],
      }),
    },
  });
  q('view-preview-button').click();
  assert.equal(q('note-preview').hidden, false);

  submitSearch(document, q, 'second');
  await settle();
  q('search-results').querySelector('button').click();
  await settle(4);

  assert.equal(api.calls.at(-1)[0] === 'readNote' || api.calls.some((call) => call[0] === 'readNote' && call[1] === 'notes/other.md'), true);
  assert.equal(q('note-editor').value, '# Other\nsecond line\n');
  // Jumping from preview switches to the editable source view.
  assert.equal(q('note-preview').hidden, true);
  assert.equal(q('note-editor').hidden, false);
  assert.equal(q('note-editor').selectionStart, 8);
  assert.equal(q('note-editor').selectionEnd, 14);
  assert.equal(q('note-editor').value.slice(8, 14), 'second');
  assert.equal(document.activeElement, q('note-editor'));
  assert.match(q('status-text').textContent, /notes\/other\.md line 2/);
});

test('a unicode match is selected on the correct character range', async () => {
  const { q, document, settle } = await openVaultAndNote({
    handlers: {
      searchNotes: () => ({
        ok: true,
        // "Grüße Welt" — "Welt" starts at byte 8, not character 8.
        matches: [{ relativePath: 'notes/daily.md', lineNumber: 3, line: 'Grüße Welt', start: 8, end: 12 }],
      }),
    },
  });

  submitSearch(document, q, 'welt');
  await settle();
  q('search-results').querySelector('button').click();
  await settle(4);

  const textarea = q('note-editor');
  assert.equal(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd), 'Welt');
  assert.equal(textarea.selectionStart, DAILY_CONTENT.indexOf('Welt'));
});

// ---- links and backlinks --------------------------------------------------

test('outgoing links render and clicking one opens the target note', async () => {
  const { q, api, settle } = await openVaultAndNote({
    handlers: {
      noteLinks: () => ({
        ok: true,
        links: [
          { kind: 'wiki', target: 'notes/other', heading: null, text: 'Other note', line: 2 },
        ],
      }),
    },
  });

  const list = q('link-list');
  assert.equal(q('note-context').hidden, false);
  assert.equal(list.querySelectorAll('li.link-item').length, 1);
  const button = list.querySelector('button.link-button');
  assert.equal(button.dataset.target, 'notes/other');
  assert.equal(button.dataset.resolved, 'true');
  assert.equal(button.querySelector('.link-text').textContent, 'Other note');
  assert.match(button.querySelector('.link-meta').textContent, /notes\/other\.md · line 2/);

  button.click();
  await settle(4);

  assert.equal(q('note-editor').value, '# Other\nsecond line\n');
  assert.equal(q('document-title').textContent, 'notes/other.md');
  assert.equal(api.calls.some((call) => call[0] === 'readNote' && call[1] === 'notes/other.md'), true);
});

test('an unresolved link is shown as missing and opens nothing', async () => {
  const { q, api, settle } = await openVaultAndNote({
    handlers: {
      noteLinks: () => ({
        ok: true,
        links: [{ kind: 'markdown', target: 'missing/note', heading: null, text: null, line: 5 }],
      }),
    },
  });

  const button = q('link-list').querySelector('button.link-button');
  assert.equal(button.dataset.resolved, 'false');
  assert.equal(button.classList.contains('is-missing'), true);
  const before = api.calls.length;

  button.click();
  await settle();

  assert.equal(api.calls.length, before);
  assert.equal(q('status-text').dataset.state, 'warning');
  assert.match(q('status-text').textContent, /not found/i);
});

test('backlinks render and clicking one opens the linking note', async () => {
  const { q, api, settle } = await openVaultAndNote({
    handlers: {
      noteBacklinks: () => ({
        ok: true,
        backlinks: [{ relativePath: 'welcome.md', line: 3, text: 'Welcome' }],
      }),
    },
  });

  const list = q('backlink-list');
  assert.equal(list.querySelectorAll('li.link-item').length, 1);
  const button = list.querySelector('button.link-button');
  assert.equal(button.dataset.target, 'welcome.md');

  button.click();
  await settle(4);

  assert.equal(q('note-editor').value, '# Welcome\n');
  assert.equal(api.calls.some((call) => call[0] === 'readNote' && call[1] === 'welcome.md'), true);
});

test('an unreadable link source reports the panel error', async () => {
  const { q, settle } = await openVaultAndNote({
    handlers: {
      noteLinks: () => ({ ok: false, error: { code: 'EACCES', message: 'Permission denied' } }),
    },
  });
  await settle();

  assert.equal(q('links-empty').hidden, true);
  assert.equal(q('links-error').hidden, false);
  assert.match(q('links-error').textContent, /permission denied/i);
});

// ---- preview link events --------------------------------------------------

test('the preview open-note event opens the target through exact-path resolution', async () => {
  const { q, api, document, settle } = await openVaultAndNote();

  const event = new document.defaultView.CustomEvent('pumice:open-note', {
    detail: { path: 'notes/daily.md', target: 'notes/other' },
    bubbles: true,
  });
  document.dispatchEvent(event);
  await settle(4);

  assert.equal(api.calls.some((call) => call[0] === 'readNote' && call[1] === 'notes/other.md'), true);
  assert.equal(q('document-title').textContent, 'notes/other.md');
});

test('the preview open-note event refuses unknown and escaping targets', async () => {
  const { q, api, document, settle } = await openVaultAndNote();
  const before = api.calls.length;

  for (const target of ['nope/ghost', '../escape', '/etc/passwd']) {
    document.dispatchEvent(new document.defaultView.CustomEvent('pumice:open-note', {
      detail: { path: 'notes/daily.md', target },
      bubbles: true,
    }));
  }
  await settle();

  assert.equal(api.calls.length, before);
  assert.equal(q('status-text').dataset.state, 'warning');
});

test('relative preview links open notes while http links never navigate', async () => {
  const { q, api, document, settle } = await openVaultAndNote();

  document.dispatchEvent(new document.defaultView.CustomEvent('pumice:open-external', {
    detail: { path: 'notes/daily.md', href: 'https://example.com/page' },
    bubbles: true,
  }));
  await settle();
  assert.equal(api.calls.some((call) => call[0] === 'readNote' && call[1] === 'welcome.md'), false);

  document.dispatchEvent(new document.defaultView.CustomEvent('pumice:open-external', {
    detail: { path: 'notes/daily.md', href: 'welcome.md' },
    bubbles: true,
  }));
  await settle(4);

  assert.equal(api.calls.some((call) => call[0] === 'readNote' && call[1] === 'welcome.md'), true);
  assert.equal(q('document-title').textContent, 'welcome.md');
});

// ---- read-only frontmatter and tags ---------------------------------------

test('frontmatter properties and tags are displayed read-only', async () => {
  const { q, settle } = await openVaultAndNote({
    handlers: {
      noteFrontmatter: () => ({
        ok: true,
        frontmatter: {
          present: true,
          bodyStart: 40,
          properties: [
            { key: 'title', value: 'Daily note' },
            { key: 'status', value: 'draft' },
          ],
          tags: ['alpha', 'area/topic'],
        },
      }),
    },
  });
  await settle();

  const panel = q('frontmatter-panel');
  assert.equal(q('note-context').hidden, false);
  assert.equal(q('frontmatter-empty').hidden, true);
  assert.equal(q('frontmatter-warning').hidden, true);
  const keys = [...q('frontmatter-list').querySelectorAll('dt')].map((node) => node.textContent);
  const values = [...q('frontmatter-list').querySelectorAll('dd')].map((node) => node.textContent);
  assert.deepEqual(keys, ['title', 'status']);
  assert.deepEqual(values, ['Daily note', 'draft']);
  const tags = [...q('tag-list').querySelectorAll('li.tag-chip')].map((node) => node.textContent);
  assert.deepEqual(tags, ['alpha', 'area/topic']);
  // Pure display: no controls that could edit frontmatter.
  assert.equal(panel.querySelectorAll('input, textarea, select, [contenteditable]').length, 0);
});

test('a note without frontmatter says so', async () => {
  const { q, settle } = await openVaultAndNote();
  await settle();

  assert.equal(q('frontmatter-list').children.length, 0);
  assert.equal(q('tag-list').children.length, 0);
  assert.equal(q('frontmatter-empty').hidden, false);
  assert.equal(q('frontmatter-empty').textContent, 'No frontmatter.');
});

test('malformed frontmatter shows a warning instead of silently showing nothing', async () => {
  const { q, settle } = await openVaultAndNote({
    handlers: {
      noteFrontmatter: () => ({ ok: true, frontmatter: { present: false, bodyStart: 0, properties: [], tags: [] } }),
      readNote: () => ({
        ok: true,
        note: {
          path: 'notes/daily.md',
          name: 'daily.md',
          content: '---\ntitle: never closed\n',
          version: 'd1',
          size: 22,
          mtimeMs: 1,
        },
      }),
    },
  });
  await settle(3);

  assert.equal(q('frontmatter-warning').hidden, false);
  assert.match(q('frontmatter-warning').textContent, /not closed/i);
  assert.equal(q('frontmatter-list').children.length, 0);
  assert.equal(q('frontmatter-empty').hidden, true);
});

test('a frontmatter read error is reported in the panel', async () => {
  const { q, settle } = await openVaultAndNote({
    handlers: {
      noteFrontmatter: () => ({ ok: false, error: { code: 'INVALID_ENCODING', message: 'not UTF-8' } }),
    },
  });
  await settle();

  assert.equal(q('frontmatter-error').hidden, false);
  assert.match(q('frontmatter-error').textContent, /not UTF-8/);
});

// ---- lifecycle ------------------------------------------------------------

test('saving refreshes the read-only context from disk', async () => {
  let revision = 0;
  const { q, api, document, settle } = await openVaultAndNote({
    handlers: {
      noteFrontmatter: () => {
        revision += 1;
        return {
          ok: true,
          frontmatter: { present: true, bodyStart: 10, properties: [{ key: 'rev', value: String(revision) }], tags: [] },
        };
      },
    },
  });
  await settle();
  const before = api.calls.filter((call) => call[0] === 'noteFrontmatter').length;
  assert.equal(q('frontmatter-list').querySelector('dd').textContent, String(revision));

  const textarea = q('note-editor');
  textarea.value = '# Daily edited\n';
  textarea.dispatchEvent(new document.defaultView.Event('input', { bubbles: true }));
  q('save-note-button').click();
  await settle(4);

  const after = api.calls.filter((call) => call[0] === 'noteFrontmatter').length;
  assert.equal(after, before + 1);
  assert.equal(q('frontmatter-list').querySelector('dd').textContent, String(revision));
});

test('the context panels are cleared when the vault is replaced', async () => {
  const { q, controller, settle } = await openVaultAndNote({
    handlers: {
      noteFrontmatter: () => ({ ok: true, frontmatter: { present: true, bodyStart: 0, properties: [{ key: 'a', value: 'b' }], tags: [] } }),
    },
  });
  await settle();
  assert.equal(q('note-context').hidden, false);

  await controller.openVault();
  await settle();

  assert.equal(q('note-context').hidden, true);
  assert.equal(q('frontmatter-list').children.length, 0);
  assert.equal(q('search-input').value, '');
});

test('parseSearchInput extracts tag: and path: filters while preserving plain queries', async () => {
  const { parseSearchInput } = await import('../src/vault-ui.ts');
  assert.deepEqual(parseSearchInput('plain query'), { text: 'plain query' });
  assert.deepEqual(parseSearchInput('tag:garden/beds '), { text: '', tagFilter: 'garden/beds' });
  assert.deepEqual(parseSearchInput('path:notes/ water tag:#todo'), {
    text: 'water',
    pathFilter: 'notes/',
    tagFilter: 'todo',
  });
});
