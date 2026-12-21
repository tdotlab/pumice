import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import {
  PumiceEditor,
  applyLineEnding,
  computeDocumentStats,
  createPumiceEditor,
  detectLineEnding,
  detectMixedLineEndings,
  filterNoteCompletions,
  filterTagCompletions,
  getLineCharRange,
  matchTagQuery,
  matchWikilinkQuery,
  splitLinesPreservingEndings,
  toggleTaskAtLineInText,
  toggleTaskCheckboxInLine,
} from '../src/editor.ts';

// ---- line endings & stats -------------------------------------------------

test('detects LF, CRLF and mixed line endings accurately', () => {
  assert.equal(detectLineEnding('a\nb\nc'), 'LF');
  assert.equal(detectLineEnding('a\r\nb\r\nc'), 'CRLF');
  assert.equal(detectLineEnding('single line'), 'LF');

  const pureLf = detectMixedLineEndings('a\nb\n');
  assert.equal(pureLf.mixed, false);
  assert.equal(pureLf.lfCount, 2);
  assert.equal(pureLf.crlfCount, 0);
  assert.equal(pureLf.crCount, 0);
  assert.equal(pureLf.primary, 'LF');

  const pureCrlf = detectMixedLineEndings('a\r\nb\r\n');
  assert.equal(pureCrlf.mixed, false);
  assert.equal(pureCrlf.crlfCount, 2);
  assert.equal(pureCrlf.primary, 'CRLF');

  const mixed = detectMixedLineEndings('a\r\nb\nc');
  assert.equal(mixed.mixed, true);
  assert.equal(mixed.crlfCount, 1);
  assert.equal(mixed.lfCount, 1);

  const bareCr = detectMixedLineEndings('a\rb\rc');
  assert.equal(bareCr.mixed, true);
  assert.equal(bareCr.crCount, 2);
});

test('applyLineEnding converts explicitly and splitLinesPreservingEndings round-trips', () => {
  const mixed = 'one\r\ntwo\nthree\rfour';
  const parts = splitLinesPreservingEndings(mixed);
  assert.deepEqual(parts, [
    { content: 'one', ending: '\r\n' },
    { content: 'two', ending: '\n' },
    { content: 'three', ending: '\r' },
    { content: 'four', ending: '' },
  ]);
  assert.equal(parts.map((p) => p.content + p.ending).join(''), mixed);
  assert.equal(applyLineEnding(mixed, 'LF'), 'one\ntwo\nthree\nfour');
  assert.equal(applyLineEnding(mixed, 'CRLF'), 'one\r\ntwo\r\nthree\r\nfour');
});

test('computeDocumentStats tracks line, col, words, chars and selection length', () => {
  const doc = '# Title\n\nHello world\n';
  const s1 = computeDocumentStats(doc, 0, 0);
  assert.deepEqual(s1, { line: 1, col: 1, words: 4, chars: doc.length, selectionLen: 0, lines: 4 });

  const helloStart = doc.indexOf('Hello');
  const s2 = computeDocumentStats(doc, helloStart, helloStart + 5);
  assert.equal(s2.line, 3);
  assert.equal(s2.col, 6);
  assert.equal(s2.selectionLen, 5);

  const crlf = 'one two\r\nthree four\r\n';
  const s3 = computeDocumentStats(crlf, crlf.indexOf('three'), crlf.indexOf('three'));
  assert.equal(s3.line, 2);
  assert.equal(s3.col, 1);
  assert.equal(s3.words, 4);
});

test('toggleTaskCheckboxInLine and toggleTaskAtLineInText preserve exact line endings', () => {
  assert.deepEqual(toggleTaskCheckboxInLine('- [ ] write tests'), {
    changed: true,
    text: '- [x] write tests',
    checked: true,
  });
  assert.deepEqual(toggleTaskCheckboxInLine('- [X] done'), {
    changed: true,
    text: '- [ ] done',
    checked: false,
  });
  assert.deepEqual(toggleTaskCheckboxInLine('  * [ ] nested', true), {
    changed: true,
    text: '  * [x] nested',
    checked: true,
  });
  assert.deepEqual(toggleTaskCheckboxInLine('> - [ ] in callout'), {
    changed: true,
    text: '> - [x] in callout',
    checked: true,
  });
  assert.equal(toggleTaskCheckboxInLine('plain bullet - item').changed, false);

  const mixed = 'intro\r\n- [ ] task one\n- [x] task two\r\nend';
  const toggled = toggleTaskAtLineInText(mixed, 2);
  assert.equal(toggled.changed, true);
  assert.equal(toggled.checked, true);
  assert.equal(toggled.text, 'intro\r\n- [x] task one\n- [x] task two\r\nend');

  const toggledBack = toggleTaskAtLineInText(toggled.text, 3, false);
  assert.equal(toggledBack.text, 'intro\r\n- [x] task one\n- [ ] task two\r\nend');

  assert.deepEqual(getLineCharRange('a\r\nbc\nd', 2), { from: 3, to: 5 });
  assert.equal(getLineCharRange('a\nb', 5), null);
});

// ---- autocomplete matchers & filters --------------------------------------

test('matchWikilinkQuery matches open [[ and ![[ and skips closed or suffix contexts', () => {
  assert.deepEqual(matchWikilinkQuery('See [[dai'), { queryStart: 6, query: 'dai', isEmbed: false });
  assert.deepEqual(matchWikilinkQuery('Embed ![[pic'), { queryStart: 9, query: 'pic', isEmbed: true });
  assert.deepEqual(matchWikilinkQuery('[['), { queryStart: 2, query: '', isEmbed: false });
  assert.equal(matchWikilinkQuery('[[done]] more'), null);
  assert.equal(matchWikilinkQuery('[[Note#Heading'), null);
  assert.equal(matchWikilinkQuery('[[Note|alias'), null);
  assert.equal(matchWikilinkQuery('plain text'), null);
});

test('filterNoteCompletions matches path, title and aliases with boost', () => {
  const notes = [
    { path: 'Field Notes/basalt.md', title: 'Basalt', aliases: ['volcanic rock'] },
    { path: 'notes/daily.md' },
    { path: 'index.md', title: 'Home' },
  ];
  const byAlias = filterNoteCompletions(notes, 'volcanic');
  assert.equal(byAlias.length, 1);
  assert.equal(byAlias[0].label, 'Basalt');
  assert.equal(byAlias[0].apply, 'Field Notes/basalt]]');

  const alreadyClosed = filterNoteCompletions(notes, 'daily', true);
  assert.equal(alreadyClosed[0].apply, 'notes/daily');
});

test('matchTagQuery matches inline and nested tags while ignoring headings, URLs and code', () => {
  assert.deepEqual(matchTagQuery('note #pro'), { hashStart: 5, query: 'pro' });
  assert.deepEqual(matchTagQuery('note #project/pum'), { hashStart: 5, query: 'project/pum' });
  assert.equal(matchTagQuery('#'), null, 'empty line-start # could be a heading');
  assert.equal(matchTagQuery('https://example.com/page#sec'), null);
  assert.equal(matchTagQuery('use `#not-a-tag'), null);
  assert.equal(matchTagQuery('word#not-a-tag'), null);

  const tags = [
    { tag: 'project/pumice', count: 5 },
    { tag: 'journal', count: 12 },
    { tag: '#project/pumice', count: 5 }, // duplicate
  ];
  const filtered = filterTagCompletions(tags, 'proj');
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].label, '#project/pumice');
  assert.equal(filtered[0].detail, '5');
  assert.equal(filtered[0].apply, '#project/pumice');
});

// ---- PumiceEditor CM6 integration -----------------------------------------

function withEditorDom(fn) {
  const dom = new JSDOM('<!doctype html><html><body><div id="mount"></div></body></html>');
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevMutationObserver = globalThis.MutationObserver;
  const prevRequestAnimationFrame = globalThis.requestAnimationFrame;
  const prevCancelAnimationFrame = globalThis.cancelAnimationFrame;

  const raf = (cb) => setTimeout(cb, 0);
  const caf = (id) => clearTimeout(id);
  dom.window.requestAnimationFrame = raf;
  dom.window.cancelAnimationFrame = caf;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.MutationObserver = dom.window.MutationObserver;
  globalThis.requestAnimationFrame = raf;
  globalThis.cancelAnimationFrame = caf;

  // CM6 calls getClientRects / scrollIntoView in some operations.
  if (!dom.window.Range.prototype.getClientRects) {
    dom.window.Range.prototype.getClientRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} });
  }
  if (!dom.window.Range.prototype.getBoundingClientRect) {
    dom.window.Range.prototype.getBoundingClientRect = () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 });
  }

  return Promise.resolve()
    .then(() => fn(dom.window.document, dom.window.document.getElementById('mount')))
    .finally(() => {
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
      globalThis.MutationObserver = prevMutationObserver;
      globalThis.requestAnimationFrame = prevRequestAnimationFrame;
      globalThis.cancelAnimationFrame = prevCancelAnimationFrame;
      dom.window.close();
    });
}

test('PumiceEditor preserves CRLF and LF line endings and warns on mixed endings without normalizing', async () => {
  await withEditorDom((_doc, mount) => {
    const mixedNotices = [];
    const changes = [];
    const editor = createPumiceEditor(mount, {
      initialDoc: 'line one\r\nline two\r\n',
      mode: 'source',
      onChange: (text) => changes.push(text),
      onMixedLineEndings: (info) => mixedNotices.push(info),
    });

    assert.equal(editor.getLineEnding(), 'CRLF');
    assert.equal(editor.getText(), 'line one\r\nline two\r\n');
    assert.equal(mixedNotices.length, 0);

    editor.setDocument('a\r\nb\nc\n');
    assert.equal(mixedNotices.length, 1);
    assert.equal(mixedNotices[0].mixed, true);
    assert.equal(editor.getText(), 'a\r\nb\nc\n', 'mixed line endings stay untouched');

    editor.setDocument('alpha\nbeta\n', 'LF');
    assert.equal(editor.getLineEnding(), 'LF');
    assert.equal(editor.getText(), 'alpha\nbeta\n');
    assert.equal(changes.length, 0, 'setDocument does not emit spurious user onChange');

    editor.destroy();
  });
});

test('text with LF breaks becomes separate lines in a CRLF note', async () => {
  await withEditorDom((_doc, mount) => {
    const editor = createPumiceEditor(mount, { initialDoc: 'one\r\n', mode: 'source' });
    editor.replaceSelection('a\nb\n');
    assert.equal(editor.getText(), 'a\r\nb\r\none\r\n');

    editor.setDocument('x\r\ny\r\n', undefined, { preserveHistory: true });
    assert.equal(editor.getText(), 'x\r\ny\r\n');
    editor.destroy();
  });
});

test('a Live Preview checkbox changes its own line after earlier lines were edited', async () => {
  await withEditorDom((doc, mount) => {
    const editor = createPumiceEditor(mount, { initialDoc: 'title\n\n- [ ] task\n\nend\n', mode: 'live' });
    editor.replaceSelection('longer ');
    const box = mount.querySelector('.cm-lp-checkbox');
    box.dispatchEvent(new doc.defaultView.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    assert.equal(editor.getText(), 'longer title\n\n- [x] task\n\nend\n');
    editor.destroy();
  });
});

test('PumiceEditor supports mode switching, task toggling, replaceSelection, stats and scrollToLine', async () => {
  await withEditorDom((_doc, mount) => {
    const editor = new PumiceEditor();
    editor.mount(mount, {
      initialDoc: '# Heading\r\n\r\n- [ ] first task\r\n- [x] second task\r\n',
      mode: 'source',
      getNotes: () => [{ path: 'notes/one.md' }],
      getTags: () => [{ tag: 'pumice', count: 2 }],
    });

    assert.equal(editor.getMode(), 'source');
    assert.equal(editor.getStats().lines, 5);
    assert.ok(editor.getStats().words >= 6);

    editor.setMode('live');
    assert.equal(editor.getMode(), 'live');

    assert.equal(editor.toggleTaskAtLine(3), true);
    assert.equal(editor.getText(), '# Heading\r\n\r\n- [x] first task\r\n- [x] second task\r\n');
    assert.equal(editor.toggleTaskAtLine(1), false);

    editor.scrollToLine(4);
    assert.equal(editor.getStats().line, 4);

    editor.replaceSelection('NOTE: ');
    assert.match(editor.getText(), /NOTE: - \[x\] second task/);

    editor.openFind(true);
    assert.ok(mount.querySelector('.cm-panel.cm-search'), 'find panel opens');
    editor.closeFind();

    editor.destroy();
    assert.equal(editor.getView(), null);
  });
});

test('editor-theme consumes Pumice semantic CSS variables and avoids Obsidian purple trade dress', async () => {
  const themeSrc = await readFile(new URL('../src/editor-theme.ts', import.meta.url), 'utf8');
  for (const token of [
    '--bg-canvas',
    '--bg-elevated',
    '--bg-sidebar',
    '--bg-hover',
    '--bg-active',
    '--border-subtle',
    '--text-primary',
    '--text-secondary',
    '--text-muted',
    '--accent',
    '--accent-soft',
    '--accent-warm',
    '--focus-ring',
    '--highlight-mark',
    '--font-editor',
    '--font-mono',
    '--editor-font-size',
    '--editor-line-height',
    '--editor-measure',
  ]) {
    assert.match(themeSrc, new RegExp(token), `editor-theme uses ${token}`);
  }
  assert.doesNotMatch(themeSrc, /obsidian/i);
  assert.doesNotMatch(themeSrc, /#[0-9a-f]{3,8}\b/i, 'no hardcoded hex colors in theme');
});

test('setDocument resets undo history across note switches unless preserveHistory is set', async () => {
  const { undo } = await import('@codemirror/commands');
  await withEditorDom((_doc, mount) => {
    const editor = new PumiceEditor();
    editor.mount(mount, { initialDoc: 'Note A original' });

    // Switch to Note B: undo must NOT revert Note B back to Note A.
    editor.setDocument('Note B content');
    undo(editor.getView());
    assert.equal(editor.getText(), 'Note B content');

    // Editing inside Note B with preserveHistory keeps undo working.
    editor.setDocument('Note B edited', undefined, { preserveHistory: true, preserveSelection: true });
    undo(editor.getView());
    assert.equal(editor.getText(), 'Note B content');
    editor.destroy();
  });
});
