import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { loadShellDom } from './helpers/dom.mjs';
import {
  MAX_PREVIEW_CHARS,
  TASK_TOGGLE_EVENT,
  TOO_LARGE_NOTICE,
  createMarkdownPreview,
  enhanceRenderedMarkdown,
  isVaultRelativePath,
  renderMarkdown,
  renderMarkdownHtml,
  schemeOf,
  stripComments,
} from '../src/markdown.ts';
import { vaultImageSrc } from '../src/asset-url.ts';
import { createShellView } from '../src/ui.ts';
import { createVaultController } from '../src/vault-ui.ts';

// ---- fixtures -------------------------------------------------------------

const VAULT = {
  ok: true,
  vault: {
    name: 'Field Notes',
    root: '/vault',
    files: [{ path: 'notes/daily.md', name: 'daily.md', size: 8, mtimeMs: 1 }],
  },
};

const NOTE = {
  ok: true,
  note: {
    path: 'notes/daily.md',
    name: 'daily.md',
    content: '# Daily\n\nSome *text*.\n',
    version: 'v1',
    size: 18,
    mtimeMs: 1,
  },
};

const RICH = [
  '# Heading one',
  '',
  '## Heading *two* with **strong**',
  '',
  'A paragraph with `inline code` and a [link](https://example.com/page).',
  '',
  '- first',
  '- second',
  '  - nested',
  '',
  '1. one',
  '2. two',
  '',
  '> a quote',
  '',
  '```js',
  'const answer = 42;',
  '```',
  '',
  '| Name | Value |',
  '| --- | --- |',
  '| alpha | 1 |',
  '| beta | 2 |',
  '',
  '---',
  '',
  '![a diagram](images/diagram.png)',
  '',
].join('\n');

async function mountPreview(options = {}) {
  const dom = await loadShellDom();
  const { document } = dom.window;
  const container = document.querySelector('[data-testid="note-preview"]');
  const events = [];
  document.addEventListener('pumice:open-note', (event) => events.push(['open-note', event.detail]));
  document.addEventListener('pumice:open-external', (event) => events.push(['open-external', event.detail]));
  const pane = createMarkdownPreview({ document, container, ...options });
  const q = (selector) => container.querySelector(selector);
  return { dom, document, window: dom.window, container, pane, events, q };
}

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
    readNote: call('readNote', NOTE),
    writeNote: call('writeNote', { ok: true, note: { ...NOTE.note, content: '# Daily edited\n', version: 'v2' } }),
    statNote: call('statNote', { ok: true, note: { version: 'v1' } }),
  };
}

async function mountEditor({ handlers = {}, confirm = () => true } = {}) {
  const dom = await loadShellDom();
  const { document } = dom.window;
  const view = createShellView({ document, onOpenVault() {} });
  const api = makeApi(handlers);
  const controller = createVaultController({ document, view, api, confirm });
  const q = (id) => document.querySelector(`[data-testid="${id}"]`);
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  return { dom, document, window: dom.window, view, api, controller, q, settle };
}

async function mountOpenNote(options = {}) {
  const mounted = await mountEditor({
    ...options,
    handlers: { openVault: () => VAULT, ...(options.handlers ?? {}) },
  });
  await mounted.controller.openVault();
  mounted.q('file-items').querySelector('li.file-item').click();
  await mounted.settle();
  return mounted;
}

// ---- rendering ------------------------------------------------------------

test('preview renders headings, emphasis, lists, code, quotes and GFM tables', async () => {
  const { container, pane } = await mountPreview();
  pane.render(RICH, 'notes/daily.md');

  assert.equal(container.querySelector('h1').textContent, 'Heading one');
  const h2 = container.querySelector('h2');
  assert.equal(h2.textContent, 'Heading two with strong');
  assert.equal(h2.querySelector('em').textContent, 'two');
  assert.equal(h2.querySelector('strong').textContent, 'strong');

  const paragraph = [...container.querySelectorAll('p')].find((node) => node.textContent.includes('inline code'));
  assert.equal(paragraph.querySelector('code').textContent, 'inline code');

  assert.equal(container.querySelectorAll('ul > li').length, 3, 'two top-level items, one nested');
  assert.equal(container.querySelector('li ul li').textContent, 'nested');
  assert.deepEqual(
    [...container.querySelectorAll('ol > li')].map((node) => node.textContent),
    ['one', 'two'],
  );

  assert.equal(container.querySelector('blockquote').textContent.trim(), 'a quote');
  const code = container.querySelector('pre code');
  assert.equal(code.textContent.trim(), 'const answer = 42;');
  assert.match(code.className, /language-js/);

  assert.deepEqual(
    [...container.querySelectorAll('table thead th')].map((node) => node.textContent),
    ['Name', 'Value'],
  );
  assert.deepEqual(
    [...container.querySelectorAll('table tbody tr')].map((row) => [...row.children].map((cell) => cell.textContent)),
    [['alpha', '1'], ['beta', '2']],
  );
  assert.ok(container.querySelector('hr'), 'thematic break renders');
});

test('preview renders links and relative images without reaching the network', async () => {
  const { container, pane } = await mountPreview();
  pane.render('[site](https://example.com/page) and ![pic](images/pic.png)', 'notes/daily.md');

  const link = container.querySelector('a[href]');
  assert.equal(link.getAttribute('href'), 'https://example.com/page');
  assert.equal(link.getAttribute('data-external'), 'true');
  assert.match(link.getAttribute('rel'), /noopener/);

  const image = container.querySelector('img');
  assert.equal(image.getAttribute('src'), 'images/pic.png');
  assert.equal(image.getAttribute('decoding'), 'async');
  assert.equal(image.getAttribute('loading'), null, 'the browser must attempt the image itself');
});

test('preview rewrites vault-relative images through the local asset resolver', async () => {
  const resolved = [];
  const { container, pane, window } = await mountPreview({
    imageUrl: (path) => {
      resolved.push(path);
      return vaultImageSrc(path);
    },
  });
  pane.render(
    [
      '![pic](<images/pic one.png>)',
      '',
      '![remote](https://example.com/tracker.png)',
      '',
      '![absolute](/etc/passwd.png)',
    ].join('\n'),
    'notes/daily.md',
  );

  const image = container.querySelector('img');
  assert.equal(image.getAttribute('src'), 'pumice-image://localhost/images/pic%20one.png');
  assert.equal(image.getAttribute('data-vault-src'), 'images/pic one.png');
  assert.deepEqual(
    resolved,
    ['images/pic%20one.png'],
    'only sanitised vault-relative paths reach the resolver',
  );

  assert.equal(container.querySelectorAll('img').length, 1, 'blocked images never become asset URLs');
  const placeholders = [...container.querySelectorAll('[data-testid="preview-missing-image"]')];
  assert.equal(placeholders.length, 2);
  assert.equal(placeholders[0].getAttribute('data-reason'), 'remote');
  assert.equal(placeholders[1].getAttribute('data-reason'), 'absolute');

  // A failed local image still names the vault-relative source and then shows
  // the missing-image placeholder.
  image.dispatchEvent(new window.Event('error'));
  const missing = container.querySelector('[data-testid="preview-missing-image"]');
  assert.ok(missing);
  assert.equal(missing.getAttribute('data-src'), 'images/pic one.png');
  assert.equal(missing.getAttribute('data-reason'), 'not-found');
});

test('a resolver that throws or returns nothing leaves the original src untouched', async () => {
  const { container, pane } = await mountPreview({
    imageUrl: (path) => {
      if (path.includes('throws')) throw new Error('resolver failed');
      return '';
    },
  });
  pane.render('![a](images/throws.png)\n\n![b](images/empty.png)', 'notes/daily.md');

  const sources = [...container.querySelectorAll('img')].map((image) => image.getAttribute('src'));
  assert.deepEqual(sources, ['images/throws.png', 'images/empty.png']);
  assert.equal(container.querySelectorAll('img[data-vault-src]').length, 0);
});

test('preview is read-only: no form, input or button survives rendering', async () => {
  const { container, pane } = await mountPreview();
  pane.render('<input value="x"><button>press</button><form action="/x"></form>', 'notes/daily.md');
  assert.equal(container.querySelectorAll('input, button, form, textarea, select').length, 0);
});

// ---- sanitisation --------------------------------------------------------

test('script tags and their content never reach the preview DOM', async () => {
  const { container, pane, q } = await mountPreview();
  pane.render('# Hi\n\n<script>window.__pwned = 1;</script>\n\ntext', 'notes/daily.md');

  assert.equal(container.querySelectorAll('script').length, 0);
  assert.doesNotMatch(container.textContent, /__pwned/);
  assert.equal(q('h1').textContent, 'Hi');
  assert.match(container.textContent, /text/);
});

test('event handlers are stripped from markup and from nested markup', async () => {
  const { container, pane, window } = await mountPreview();
  pane.render(
    [
      '<img src="images/x.png" onerror="window.__pwned = 2">',
      '',
      '<div onclick="window.__pwned = 3"><b onmouseover="window.__pwned = 4">bold</b></div>',
      '',
      '<a href="https://example.com" onfocus="window.__pwned = 5">link</a>',
    ].join('\n'),
    'notes/daily.md',
  );

  assert.equal(container.querySelectorAll('[onerror], [onclick], [onfocus], [onmouseover]').length, 0);
  assert.equal(window.__pwned, undefined);
  assert.equal(container.querySelector('b').textContent, 'bold');
  assert.equal(container.querySelector('a').getAttribute('onfocus'), null);
});

test('javascript: and other unsafe link schemes lose their href', async () => {
  const { container, pane } = await mountPreview();
  pane.render(
    [
      '[js](javascript:alert(1))',
      '',
      '[file](file:///etc/passwd)',
      '',
      '[data](data:text/html;base64,AAAA)',
      '',
      '[ok](mailto:someone@example.com)',
    ].join('\n\n'),
    'notes/daily.md',
  );

  const anchors = [...container.querySelectorAll('a')];
  assert.equal(anchors.length, 4);
  assert.deepEqual(
    anchors.map((anchor) => anchor.getAttribute('href')),
    [null, null, null, 'mailto:someone@example.com'],
  );
  for (const anchor of anchors) {
    assert.doesNotMatch(String(anchor.getAttribute('href')), /javascript:|file:|data:/i);
  }
});

test('frames, objects, svg and inline styles are dropped, text survives', async () => {
  const { container, pane } = await mountPreview();
  pane.render(
    [
      '<iframe src="https://example.com"></iframe>',
      '',
      '<object data="x.swf"></object>',
      '',
      '<svg onload="window.__pwned = 6"><text>svg text</text></svg>',
      '',
      '<p style="position:fixed">styled</p>',
    ].join('\n'),
    'notes/daily.md',
  );

  assert.equal(container.querySelectorAll('iframe, object, embed, svg').length, 0);
  assert.equal(container.querySelector('[style]'), null);
  assert.match(container.textContent, /styled/);
});

test('sanitiser helpers classify schemes and vault-relative paths', () => {
  assert.equal(schemeOf('https://example.com'), 'https:');
  assert.equal(schemeOf('JavaScript:alert(1)'), 'javascript:');
  assert.equal(schemeOf('notes/a.md'), null);
  assert.equal(isVaultRelativePath('images/a.png'), true);
  assert.equal(isVaultRelativePath('./images/a.png'), true);
  assert.equal(isVaultRelativePath('https://example.com/a.png'), false);
  assert.equal(isVaultRelativePath('//example.com/a.png'), false);
  assert.equal(isVaultRelativePath('/etc/passwd'), false);
  assert.equal(isVaultRelativePath('data:image/png;base64,AAAA'), false);
  assert.equal(isVaultRelativePath(''), false);
});

// ---- wiki links ----------------------------------------------------------

test('wiki links render as links and announce pumice:open-note without navigating', async () => {
  const { container, pane, events, window, document } = await mountPreview();
  pane.render('See [[notes/daily|the daily note]] and [[plain]].', 'notes/index.md');

  const links = [...container.querySelectorAll('a.wiki-link')];
  assert.equal(links.length, 2);
  assert.equal(links[0].getAttribute('data-wiki-target'), 'notes/daily');
  assert.equal(links[0].textContent, 'the daily note');
  assert.equal(links[0].getAttribute('role'), 'link');
  assert.equal(links[0].getAttribute('href'), null, 'a wiki link is not a URL');
  assert.equal(links[1].getAttribute('data-wiki-target'), 'plain');
  assert.equal(links[1].textContent, 'plain');

  const before = document.location.href;
  links[0].dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));

  assert.deepEqual(events, [['open-note', { path: 'notes/index.md', target: 'notes/daily' }]]);
  assert.equal(document.location.href, before, 'clicking never navigates');

  // Code spans keep their brackets: no wiki link inside inline code.
  pane.render('`[[not/a/link]]`', 'notes/index.md');
  assert.equal(container.querySelectorAll('a.wiki-link').length, 0);
  assert.match(container.querySelector('code').textContent, /\[\[not\/a\/link\]\]/);
});

test('a wiki link can be activated from the keyboard', async () => {
  const { container, pane, events, window } = await mountPreview();
  pane.render('[[target]]', 'notes/index.md');
  const link = container.querySelector('a.wiki-link');
  link.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  assert.deepEqual(events, [['open-note', { path: 'notes/index.md', target: 'target' }]]);
});

test('external link clicks are reported and never navigate the pane', async () => {
  const { container, pane, events, window, document } = await mountPreview();
  pane.render('[site](https://example.com/page)', 'notes/daily.md');
  const before = document.location.href;
  const click = new window.MouseEvent('click', { bubbles: true, cancelable: true });
  container.querySelector('a').dispatchEvent(click);

  assert.equal(click.defaultPrevented, true);
  assert.deepEqual(events, [['open-external', { path: 'notes/daily.md', href: 'https://example.com/page' }]]);
  assert.equal(document.location.href, before);
});

// ---- images --------------------------------------------------------------

test('a missing image becomes a visible placeholder instead of a broken icon', async () => {
  const { container, pane, window } = await mountPreview();
  pane.render('![a diagram](images/missing.png)', 'notes/daily.md');

  const image = container.querySelector('img');
  assert.ok(image, 'the relative path is rendered as an image first');
  image.dispatchEvent(new window.Event('error'));

  assert.equal(container.querySelector('img'), null);
  const placeholder = container.querySelector('[data-testid="preview-missing-image"]');
  assert.ok(placeholder, 'the placeholder is shown');
  assert.equal(placeholder.getAttribute('data-reason'), 'not-found');
  assert.equal(placeholder.getAttribute('data-src'), 'images/missing.png');
  assert.match(placeholder.textContent, /Image not found/);
  assert.match(placeholder.textContent, /a diagram/);
  assert.equal(pane.getState().missingImages, 1);
});

test('remote and absolute image sources are never requested', async () => {
  const { container, pane } = await mountPreview();
  pane.render(
    [
      '![remote](https://example.com/tracker.png)',
      '',
      '![absolute](/etc/passwd)',
      '',
      '![protocol relative](//example.com/x.png)',
    ].join('\n\n'),
    'notes/daily.md',
  );

  assert.equal(container.querySelectorAll('img').length, 0, 'nothing is left for the webview to fetch');
  const placeholders = [...container.querySelectorAll('[data-testid="preview-missing-image"]')];
  assert.equal(placeholders.length, 3);
  assert.equal(placeholders[0].getAttribute('data-reason'), 'remote');
  assert.equal(placeholders[0].getAttribute('data-src'), 'https://example.com/tracker.png');
  assert.equal(placeholders[1].getAttribute('data-reason'), 'absolute');
  assert.match(placeholders[2].textContent, /example\.com\/x\.png/);
});

// ---- empty and malformed input -------------------------------------------

test('empty, non-string and malformed Markdown render without throwing', async () => {
  const { container, pane } = await mountPreview();

  pane.render('', 'notes/daily.md');
  assert.equal(container.querySelectorAll('h1, ul, pre, table').length, 0);
  assert.ok(container.querySelector('.preview-notice'));
  assert.match(container.textContent, /empty/i);

  pane.render(undefined, 'notes/daily.md');
  assert.match(container.textContent, /empty/i);

  pane.render('```\nunclosed fence\n', 'notes/daily.md');
  assert.match(container.textContent, /unclosed fence/);
  assert.ok(container.querySelector('pre code'));

  pane.render('[[no closing brackets and | a stray pipe', 'notes/daily.md');
  assert.equal(container.querySelectorAll('a.wiki-link').length, 0);
  assert.match(container.textContent, /no closing brackets/);

  pane.render('empty link [[]] stays literal', 'notes/daily.md');
  assert.equal(container.querySelectorAll('a.wiki-link').length, 0);
  assert.match(container.textContent, /\[\[\]\]/);

  pane.render('| broken |\n|---\n| row', 'notes/daily.md');
  assert.ok(container.childElementCount > 0);

  assert.doesNotThrow(() => pane.render(null, null));
});

test('notes above the preview size ceiling are refused with a notice', async () => {
  const { container, pane } = await mountPreview();
  pane.render(`# Big\n\n${'x'.repeat(MAX_PREVIEW_CHARS)}`, 'notes/big.md');
  assert.equal(container.textContent.trim(), TOO_LARGE_NOTICE);
  assert.equal(container.querySelectorAll('h1').length, 0);
});

test('renderMarkdownHtml is pure and sanitises its string output', async () => {
  const dom = await loadShellDom();
  const html = renderMarkdownHtml(dom.window.document, '# T\n\n<script>alert(1)</script>');
  assert.match(html, /<h1>T<\/h1>/);
  assert.doesNotMatch(html, /<script/i);
  assert.equal(renderMarkdownHtml(dom.window.document, '# T\n\n<script>alert(1)</script>'), html);
});

// ---- source / preview / split --------------------------------------------

test('the editor starts in source mode and the mode buttons are disabled without a note', async () => {
  const { q, controller } = await mountEditor();
  assert.equal(controller.getState().mode, 'source');
  assert.equal(controller.getState().previewVisible, false);
  assert.equal(q('note-preview').hidden, true);
  assert.equal(q('view-source-button').disabled, true);
  assert.equal(q('view-preview-button').disabled, true);
  assert.equal(q('view-source-button').getAttribute('aria-pressed'), 'true');

  await controller.openVault();
  assert.equal(q('view-source-button').disabled, true, 'still no note open');
  assert.equal(q('note-preview').hidden, true);

  controller.setMode('preview');
  assert.equal(q('note-preview').hidden, true, 'a mode switch shows nothing without a note');
  assert.equal(q('note-editor').hidden, true);
  assert.equal(q('editor-empty').hidden, false);
});

test('preview mode hides the textarea and renders the open note', async () => {
  const { q, controller } = await mountOpenNote();
  const preview = q('note-preview');

  assert.equal(q('view-preview-button').disabled, false);
  q('view-preview-button').click();

  assert.equal(controller.getState().mode, 'preview');
  assert.equal(q('view-preview-button').getAttribute('aria-pressed'), 'true');
  assert.equal(q('view-source-button').getAttribute('aria-pressed'), 'false');
  assert.equal(q('note-editor').hidden, true);
  assert.equal(preview.hidden, false);
  assert.equal(preview.querySelector('h1').textContent, 'Daily');
  assert.match(preview.textContent, /Some/);
  assert.equal(preview.querySelector('em').textContent, 'text');
  assert.equal(q('editor-body').classList.contains('is-split'), false);
});

test('the open vault preview points local images at the image protocol', async () => {
  const content = [
    '# Daily',
    '',
    '![pic](<images/pic one.png>)',
    '',
    '![remote](https://example.com/tracker.png)',
    '',
  ].join('\n');
  const { q, controller } = await mountOpenNote({
    handlers: {
      readNote: () => ({ ok: true, note: { ...NOTE.note, content } }),
    },
  });
  controller.setMode('preview');

  const preview = q('note-preview');
  const image = preview.querySelector('img');
  assert.equal(image.getAttribute('src'), 'pumice-image://localhost/images/pic%20one.png');
  assert.equal(image.getAttribute('data-vault-src'), 'images/pic one.png');
  const placeholders = [...preview.querySelectorAll('[data-testid="preview-missing-image"]')];
  assert.equal(placeholders.length, 1, 'the remote image keeps its blocked placeholder');
  assert.equal(placeholders[0].getAttribute('data-reason'), 'remote');
});

test('split mode shows the source and the rendered note together', async () => {
  const { q, controller } = await mountOpenNote();
  q('view-split-button').click();

  assert.equal(controller.getState().mode, 'split');
  assert.equal(q('note-editor').hidden, false);
  assert.equal(q('note-preview').hidden, false);
  assert.equal(q('editor-body').classList.contains('is-split'), true);
  assert.equal(q('note-preview').querySelector('h1').textContent, 'Daily');
});

test('the preview follows the draft as it is typed and saving still works', async () => {
  const { q, controller, api, settle, window } = await mountOpenNote();
  controller.setMode('split');

  const textarea = q('note-editor');
  textarea.value = '# Daily\n\n## Added section\n\n- a\n- b\n';
  textarea.dispatchEvent(new window.Event('input'));
  await settle();

  const preview = q('note-preview');
  assert.equal(preview.querySelectorAll('h2')[0].textContent, 'Added section');
  assert.equal(preview.querySelectorAll('li').length, 2);
  assert.equal(controller.getState().dirty, true);
  assert.equal(q('note-dirty').hidden, false);

  q('save-note-button').click();
  await settle();
  assert.equal(api.calls.at(-1)[0], 'writeNote');
  assert.equal(api.calls.at(-1)[1], 'notes/daily.md');
  assert.match(api.calls.at(-1)[2], /Added section/);
  assert.equal(controller.getState().dirty, false);
});

test('switching back to source hides the preview and empties it', async () => {
  const { q, controller } = await mountOpenNote();
  controller.setMode('preview');
  assert.ok(q('note-preview').childElementCount > 0);

  q('view-source-button').click();
  assert.equal(controller.getState().mode, 'source');
  assert.equal(q('note-preview').hidden, true);
  assert.equal(q('note-editor').hidden, false);
  assert.equal(q('note-preview').childElementCount, 0);
});

test('opening another note re-renders the preview when it is visible', async () => {
  const { q, controller, api } = await mountOpenNote({
    handlers: {
      readNote: (notePath) =>
        notePath === 'notes/daily.md'
          ? NOTE
          : { ok: true, note: { ...NOTE.note, path: notePath, content: '# Other\n\nsecond\n', version: 'v2' } },
    },
  });
  controller.setMode('preview');
  assert.equal(q('note-preview').querySelector('h1').textContent, 'Daily');

  await controller.openNote('notes/other.md');
  assert.equal(api.calls.at(-1)[1], 'notes/other.md');
  assert.equal(q('note-preview').querySelector('h1').textContent, 'Other');
});

test('the preview of an open note renders real repository Markdown', async () => {
  const { container, pane } = await mountPreview();
  const readme = await readFile(new URL('../../README.md', import.meta.url), 'utf8');
  pane.render(readme, 'README.md');

  assert.equal(container.querySelector('h1').textContent, 'Pumice');
  assert.ok(container.querySelectorAll('h2').length >= 2, 'the README headings render');
  assert.ok(container.querySelectorAll('ul li').length > 0, 'its lists render');
  assert.ok(container.querySelector('pre code'), 'its fenced commands render');
  assert.equal(container.querySelectorAll('script').length, 0);
});

// ---- rich markdown features -----------------------------------------------

test('renders highlights, strips %%comments%% outside code, and supports footnotes', async () => {
  const md = [
    'This is ==important== text %%secret comment%%.',
    '',
    '%%',
    'multiline hidden',
    '%%',
    '',
    'Keep `%%literal%%` and a footnote[^n1].',
    '',
    '```md',
    '%%code comment%%',
    '```',
    '',
    '[^n1]: Footnote *body* text.',
  ].join('\n');

  assert.match(stripComments(md), /%%literal%%/);
  assert.match(stripComments(md), /%%code comment%%/);
  assert.doesNotMatch(stripComments(md), /secret comment/);
  assert.doesNotMatch(stripComments(md), /multiline hidden/);

  const { container, pane } = await mountPreview();
  pane.render(md, 'notes/rich.md');

  assert.equal(container.querySelector('mark.md-highlight').textContent, 'important');
  assert.doesNotMatch(container.textContent, /secret comment/);
  assert.doesNotMatch(container.textContent, /multiline hidden/);
  assert.match(container.textContent, /%%literal%%/);
  assert.match(container.textContent, /%%code comment%%/);

  const fnRef = container.querySelector('[data-footnote-ref="n1"]');
  assert.ok(fnRef);
  assert.equal(fnRef.textContent, '1');
  const fnDef = container.querySelector('[data-footnote-def="n1"]');
  assert.ok(fnDef);
  assert.equal(fnDef.querySelector('em').textContent, 'body');
});

test('interactive task checkboxes report exact source lines and emit toggle events', async () => {
  const toggled = [];
  const { container, pane, document, window } = await mountPreview({
    onToggleTask: (detail) => toggled.push(detail),
  });
  const events = [];
  document.addEventListener(TASK_TOGGLE_EVENT, (e) => events.push(e.detail));

  const md = [
    '# Tasks',
    '',
    '- [ ] first',
    '- [x] second',
    '```md',
    '- [ ] inside code fence',
    '```',
    '- [ ] third',
  ].join('\n');

  pane.render(md, 'notes/tasks.md');
  const boxes = [...container.querySelectorAll('.task-checkbox[data-task-line]')];
  assert.equal(boxes.length, 3);
  assert.deepEqual(
    boxes.map((b) => [Number(b.getAttribute('data-task-line')), b.getAttribute('aria-checked')]),
    [
      [3, 'false'],
      [4, 'true'],
      [8, 'false'],
    ],
  );

  boxes[0].dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
  assert.equal(boxes[0].getAttribute('aria-checked'), 'true');
  assert.deepEqual(toggled, [{ path: 'notes/tasks.md', line: 3, checked: true }]);
  assert.deepEqual(events, [{ path: 'notes/tasks.md', line: 3, checked: true }]);

  boxes[2].dispatchEvent(new window.KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
  assert.equal(boxes[2].getAttribute('aria-checked'), 'true');
  assert.equal(toggled[1].line, 8);
});

test('a checkbox never points at the line of another task', async () => {
  const { container, pane } = await mountPreview({
    resolveEmbed: (target) => (target === 'other' ? '- [ ] embedded' : null),
  });
  pane.render(
    ['Text', '', '    - [ ] this is an indented code block', '', '- [ ] real', '- [x] done', '', '![[other]]'].join('\n'),
    'notes/tasks.md',
  );
  const lineOf = (text) => {
    const item = [...container.querySelectorAll('li')].find((li) => li.textContent.trim() === text);
    return item.querySelector('.task-checkbox').getAttribute('data-task-line');
  };
  assert.equal(lineOf('real'), '5');
  assert.equal(lineOf('done'), '6');
  // The toggle writes to the open note, not to the embedded one.
  assert.equal(lineOf('embedded'), null);
});

test('wikilinks parse heading, block, alias and resolved/unresolved classes', async () => {
  const { container, pane } = await mountPreview({
    isResolved: (target) => target.startsWith('Known'),
  });
  pane.render(
    '[[Known#Section|Alias]] [[Known#^blk1]] [[Missing]]',
    'notes/index.md',
  );
  const links = [...container.querySelectorAll('a.wiki-link')];
  assert.equal(links.length, 3);
  assert.equal(links[0].getAttribute('data-wikilink'), 'Known#Section');
  assert.equal(links[0].getAttribute('data-wiki-note'), 'Known');
  assert.equal(links[0].getAttribute('data-wiki-heading'), 'Section');
  assert.equal(links[0].textContent, 'Alias');
  assert.equal(links[0].classList.contains('is-resolved'), true);
  assert.equal(links[1].getAttribute('data-wiki-block'), 'blk1');
  assert.equal(links[2].classList.contains('is-unresolved'), true);
});

test('embeds support image width sizing, note resolution and cycle/depth loop guards', async () => {
  const notes = {
    a: 'Inside A ![[b]]',
    b: 'Inside B ![[a]]',
    deep: 'Level ![[deep2]]',
    deep2: 'Level ![[deep3]]',
    deep3: 'Level ![[deep4]]',
    deep4: 'Too deep',
  };
  const { container, pane } = await mountPreview({
    imageUrl: vaultImageSrc,
    resolveEmbed: (target) => notes[target.toLowerCase()] ?? null,
    maxEmbedDepth: 3,
  });

  pane.render('![[diagram.png|300]]\n\n![[shot.png|640x480]]\n\n![[a]]\n\n![[deep]]', 'notes/root.md');

  const imgs = [...container.querySelectorAll('img.md-embed-image')];
  assert.equal(imgs.length, 2);
  assert.equal(imgs[0].getAttribute('width'), '300');
  assert.equal(imgs[1].getAttribute('width'), '640');
  assert.equal(imgs[1].getAttribute('height'), '480');
  assert.equal(imgs[0].getAttribute('src'), 'pumice-image://localhost/diagram.png');

  assert.match(container.textContent, /Inside A/);
  assert.match(container.textContent, /Inside B/);
  assert.ok(container.querySelectorAll('[data-embed-error="cycle"]').length >= 2, 'cycle and depth guards trigger');
  assert.doesNotMatch(container.textContent, /Too deep/, 'max depth stops recursion');
});

test('callouts render foldable details/summary and mineral-toned SVG icons after sanitize', async () => {
  const md = [
    '> [!tip]+ Volcanic tip',
    '> Warm stone stays calm.',
    '',
    '> [!warning]- Collapsed caution',
    '> Check backups first.',
    '',
    '> [!danger] Alert',
    '> <script>alert(1)</script>Do not lose work.',
  ].join('\n');

  const { container, pane } = await mountPreview();
  pane.render(md, 'notes/callouts.md');

  const details = [...container.querySelectorAll('details.callout')];
  assert.equal(details.length, 2);
  assert.equal(details[0].hasAttribute('open'), true);
  assert.equal(details[0].getAttribute('data-callout'), 'tip');
  assert.match(details[0].querySelector('summary').textContent, /Volcanic tip/);
  assert.equal(details[1].hasAttribute('open'), false);
  assert.equal(details[1].getAttribute('data-callout'), 'warning');

  const danger = container.querySelector('div.callout-danger');
  assert.ok(danger);
  assert.equal(container.querySelectorAll('script').length, 0);
  assert.equal(container.querySelectorAll('.callout-icon svg').length, 3);
});

test('math, mermaid placeholders and enhanceRenderedMarkdown work safely', async () => {
  const dom = await loadShellDom();
  const doc = dom.window.document;
  const html = renderMarkdown(
    'Price is $5 and $10.\n\nInline $E=mc^2$.\n\n$$\na^2 + b^2 = c^2\n$$\n\n```js\nconst x = 1;\n```\n\n```mermaid\ngraph LR; A-->B;\n```',
    { document: doc },
  );
  const container = doc.querySelector('[data-testid="note-preview"]');
  container.innerHTML = html;

  assert.equal(container.querySelectorAll('.math-inline').length, 1);
  assert.equal(container.querySelector('.math-inline').getAttribute('data-math'), 'E=mc^2');
  assert.equal(container.querySelectorAll('.math-block').length, 1);
  assert.equal(container.querySelectorAll('pre.mermaid-source[data-mermaid="true"]').length, 1);

  const copied = [];
  await enhanceRenderedMarkdown(container, {
    enableHighlight: true,
    enableMath: true,
    enableMermaid: false, // jsdom has no SVG layout engine for mermaid
    copyToClipboard: (text) => copied.push(text),
  });

  const badge = container.querySelector('.code-block-lang');
  assert.equal(badge.textContent, 'js');
  const copyBtn = container.querySelector('.code-copy-btn');
  copyBtn.click();
  assert.deepEqual(copied, ['const x = 1;']);
  assert.ok(container.querySelector('code.hljs'), 'highlight.js applied');
  assert.equal(container.querySelector('.math-inline').getAttribute('data-math-rendered'), 'true');
  assert.equal(container.querySelector('.math-block').getAttribute('data-math-rendered'), 'true');
  assert.ok(container.querySelector('math'), 'KaTeX outputs CSP-safe MathML');
});

test('reading view strips leading YAML frontmatter and preserves exact task lines after comments', async () => {
  const dom = await loadShellDom();
  const doc = dom.window.document;
  const source = [
    '---',
    'title: Showcase',
    'tags: [qa, test]',
    '---',
    '',
    '%% multi-line',
    '- [ ] ignored comment task',
    '%%',
    '',
    '- [ ] real task on line 10',
    '- [x] done task on line 11',
  ].join('\n');
  const html = renderMarkdown(source, { document: doc });
  const container = doc.querySelector('[data-testid="note-preview"]');
  container.innerHTML = html;

  assert.doesNotMatch(container.textContent, /title:\s*Showcase/);
  assert.equal(container.querySelectorAll('hr').length, 0);
  const boxes = [...container.querySelectorAll('.task-checkbox')];
  assert.equal(boxes.length, 2);
  assert.equal(boxes[0].getAttribute('data-task-line'), '10');
  assert.equal(boxes[1].getAttribute('data-task-line'), '11');
});
