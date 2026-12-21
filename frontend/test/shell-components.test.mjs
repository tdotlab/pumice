import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';

import { ICON_NAMES, iconSvg, pumiceLogoSvg } from '../src/icons.ts';
import { fuzzyRank, fuzzyScore, splitMatchSegments } from '../src/fuzzy.ts';
import {
  DEFAULT_APPEARANCE,
  applyAppearanceToDocument,
  clampFontSize,
  clampLineHeight,
  clampMeasure,
  createThemeController,
  nextThemeMode,
  resolveTheme,
} from '../src/theme.ts';
import {
  closeTabInState,
  createInitialTabState,
  openTabInState,
  renameTabPathInState,
  reopenClosedInState,
  reorderTabInState,
  restoreTabState,
  serializeTabState,
  setTabDirtyInState,
  togglePinInState,
} from '../src/tabs.ts';
import {
  DEFAULT_HOTKEYS,
  createModalManager,
  detectHotkeyConflicts,
  eventToHotkey,
  formatHotkey,
  normalizeHotkey,
} from '../src/modals.ts';
import {
  buildTagTree,
  isBookmarked,
  parseBookmarks,
  serializeBookmarks,
  toggleBookmark,
} from '../src/bookmarks.ts';
import {
  applyFrontmatterToMarkdown,
  extractHeadings,
  parseFrontmatterYaml,
} from '../src/inspector.ts';
import {
  computeDegrees,
  computeGraphLayout,
  extractLocalSubgraph,
  filterGraph,
} from '../src/graph.ts';

/* -------------------------------------------------------------------------- */
/* Icons & Brand Guardrails                                                   */
/* -------------------------------------------------------------------------- */

test('pumiceLogoSvg is valid stone/teal SVG with zero purple or obsidian refs', () => {
  const svg = pumiceLogoSvg(28);
  assert.match(svg, /^<svg[\s\S]*<\/svg>$/);
  assert.match(svg, /viewBox="0 0 32 32"/);
  assert.doesNotMatch(svg, /obsidian|purple|violet|#[89a-f][0-4][89a-f]|7c3aed|a855f7/i);
  assert.match(svg, /#2f6b6e/i);
});

test('all required Pumice UI icons exist and render 1.75px stroke SVGs', () => {
  const required = [
    'files', 'search', 'tag', 'bookmark', 'graph', 'settings', 'plus',
    'folder-plus', 'collapse', 'chevron', 'close', 'pin', 'split-h',
    'split-v', 'outline', 'backlink', 'outgoing', 'properties', 'sun',
    'moon', 'monitor', 'calendar', 'template', 'trash', 'copy', 'check',
    'warning', 'info', 'tip', 'danger', 'source', 'live', 'reading',
    'menu', 'sidebar-left', 'sidebar-right', 'edit', 'external',
  ];
  for (const name of required) {
    assert.ok(ICON_NAMES.includes(name), `missing icon: ${name}`);
    const markup = iconSvg(name, { size: 16 });
    assert.match(markup, /stroke-width="1\.75"/);
    assert.match(markup, /viewBox="0 0 24 24"/);
  }
});

/* -------------------------------------------------------------------------- */
/* Fuzzy Scorer                                                               */
/* -------------------------------------------------------------------------- */

test('fuzzyScore orders exact > prefix > boundary > subsequence > miss', () => {
  const exact = fuzzyScore('journal', 'journal');
  const prefix = fuzzyScore('journal', 'journal-2026');
  const boundary = fuzzyScore('journal', 'daily/journal-notes');
  const subseq = fuzzyScore('jrn', 'journal');
  const miss = fuzzyScore('xyz', 'journal');

  assert.ok(exact && prefix && boundary && subseq);
  assert.equal(miss, null);
  assert.ok(exact.score > prefix.score);
  assert.ok(prefix.score > boundary.score);
  assert.ok(boundary.score > subseq.score);
});

test('fuzzyRank searches aliases and splitMatchSegments marks hits accurately', () => {
  const items = [
    { title: 'Basalt Ridges', path: 'geo/basalt.md', aliases: ['Volcanic Field'] },
    { title: 'Garden Notes', path: 'home/garden.md', aliases: [] },
  ];
  const ranked = fuzzyRank('volc', items, i => [i.title, ...i.aliases, i.path]);
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].item.title, 'Basalt Ridges');
  assert.equal(ranked[0].matchedKey, 'Volcanic Field');

  const segs = splitMatchSegments('abcde', [1, 2, 4]);
  assert.deepEqual(segs, [
    { text: 'a', match: false },
    { text: 'bc', match: true },
    { text: 'd', match: false },
    { text: 'e', match: true },
  ]);
});

/* -------------------------------------------------------------------------- */
/* Theme & Typography                                                         */
/* -------------------------------------------------------------------------- */

test('theme helpers resolve, cycle, clamp, and apply CSS variables cleanly', () => {
  assert.equal(resolveTheme('system', true), 'dark');
  assert.equal(resolveTheme('system', false), 'light');
  assert.equal(resolveTheme('light', true), 'light');
  assert.equal(nextThemeMode('light'), 'dark');
  assert.equal(nextThemeMode('dark'), 'system');
  assert.equal(nextThemeMode('system'), 'light');

  assert.equal(clampFontSize(8), 13);
  assert.equal(clampFontSize(40), 22);
  assert.equal(clampLineHeight(1.0), 1.35);
  assert.equal(clampLineHeight(3.0), 2.0);
  assert.equal(clampMeasure(20), 52);

  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>');
  const resolved = applyAppearanceToDocument(
    dom.window.document,
    { ...DEFAULT_APPEARANCE, theme: 'dark', fontFamily: 'serif', fontSize: 18, lineHeight: 1.75, fullWidth: false, measureCh: 72 },
    false,
  );
  assert.equal(resolved, 'dark');
  assert.equal(dom.window.document.documentElement.dataset.theme, 'dark');
  assert.equal(dom.window.document.documentElement.dataset.themeMode, 'dark');
  assert.equal(dom.window.document.documentElement.style.getPropertyValue('--editor-font-size'), '18px');
  assert.equal(dom.window.document.documentElement.style.getPropertyValue('--editor-line-height'), '1.75');
  assert.equal(dom.window.document.documentElement.style.getPropertyValue('--editor-measure'), '72ch');
  assert.match(dom.window.document.documentElement.style.getPropertyValue('--font-editor'), /Georgia/);

  const mem = new Map();
  const storage = { getItem: k => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  const ctrl = createThemeController({ document: dom.window.document, window: dom.window, storage });
  ctrl.update({ theme: 'light', fullWidth: true });
  assert.equal(ctrl.getResolvedTheme(), 'light');
  assert.equal(dom.window.document.documentElement.style.getPropertyValue('--editor-measure'), '100%');
  ctrl.destroy();
});

/* -------------------------------------------------------------------------- */
/* Tabs State & Persistence                                                   */
/* -------------------------------------------------------------------------- */

test('tab state supports open, pin, reorder, dirty, rename, close, reopen, serialize', () => {
  let s = createInitialTabState();
  s = openTabInState(s, 'a.md');
  s = openTabInState(s, 'b.md');
  s = openTabInState(s, 'dir/c.md');
  assert.equal(s.tabs.length, 3);
  assert.equal(s.activePath, 'dir/c.md');
  assert.equal(s.tabs[2].title, 'c');

  // Pinning moves b.md to pinned section; reorder refuses crossing pinned boundary.
  s = togglePinInState(s, 'b.md');
  assert.equal(s.tabs[0].path, 'b.md');
  assert.equal(s.tabs[0].pinned, true);
  assert.deepEqual(reorderTabInState(s, 'b.md', 'a.md').tabs.map(t => t.path), ['b.md', 'a.md', 'dir/c.md']);
  assert.deepEqual(reorderTabInState(s, 'dir/c.md', 'a.md').tabs.map(t => t.path), ['b.md', 'dir/c.md', 'a.md']);

  s = setTabDirtyInState(s, 'a.md', true);
  assert.equal(s.tabs.find(t => t.path === 'a.md').dirty, true);

  s = renameTabPathInState(s, 'dir/c.md', 'dir/renamed.md');
  assert.equal(s.activePath, 'dir/renamed.md');

  s = closeTabInState(s, 'dir/renamed.md');
  assert.equal(s.tabs.length, 2);
  assert.equal(s.closedStack[0], 'dir/renamed.md');

  const reopened = reopenClosedInState(s);
  assert.equal(reopened.path, 'dir/renamed.md');
  assert.equal(reopened.state.activePath, 'dir/renamed.md');

  const persisted = JSON.stringify(serializeTabState(reopened.state));
  const restored = restoreTabState(persisted);
  assert.equal(restored.tabs.length, 3);
  assert.equal(restored.tabs[0].pinned, true);
  assert.equal(restored.activePath, 'dir/renamed.md');
});

/* -------------------------------------------------------------------------- */
/* Hotkeys & Modals                                                           */
/* -------------------------------------------------------------------------- */

test('hotkey normalization, formatting, event mapping, and conflict detection work', () => {
  assert.equal(normalizeHotkey('ctrl + shift + o'), 'Mod+Shift+O');
  assert.equal(normalizeHotkey('cmd+alt+p'), 'Mod+Alt+P');
  assert.equal(formatHotkey('Mod+Shift+F', false), 'Ctrl+Shift+F');
  assert.equal(formatHotkey('Mod+Shift+F', true), '⌘⇧F');
  assert.equal(eventToHotkey({ key: 'o', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }), 'Mod+O');
  assert.equal(eventToHotkey({ key: 'Shift', ctrlKey: false, metaKey: false, altKey: false, shiftKey: true }), '');

  assert.equal(detectHotkeyConflicts(DEFAULT_HOTKEYS).length, 0);
  const conflicts = detectHotkeyConflicts([
    { id: 'one', label: 'One', keys: 'Ctrl+O' },
    { id: 'two', label: 'Two', keys: 'Mod+o' },
    { id: 'three', label: 'Three', keys: 'Mod+P' },
  ]);
  assert.deepEqual(conflicts, [{ normalizedKey: 'Mod+O', commandIds: ['one', 'two'] }]);
});

test('Quick Switcher modal supports fuzzy filter, Enter open, and Escape close', () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root" hidden></div></body></html>');
  const root = dom.window.document.getElementById('root');
  const modals = createModalManager(dom.window.document, root);
  const opened = [];

  modals.openQuickSwitcher({
    items: [
      { path: 'alpha.md', title: 'Alpha Note' },
      { path: 'beta.md', title: 'Beta Fieldwork' },
    ],
    onOpen: (path, opts) => opened.push({ path, ...opts }),
  });

  assert.equal(modals.isOpen(), true);
  const input = root.querySelector('[data-testid="quick-switcher-input"]');
  input.value = 'beta';
  input.dispatchEvent(new dom.window.Event('input'));
  input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

  assert.deepEqual(opened, [{ path: 'beta.md', newTab: false }]);
  assert.equal(modals.isOpen(), false);
});

/* -------------------------------------------------------------------------- */
/* Bookmarks & Tag Tree                                                       */
/* -------------------------------------------------------------------------- */

test('buildTagTree aggregates nested #parent/child counts and bookmarks round-trip', () => {
  const tree = buildTagTree([
    { tag: '#field/botany', count: 3 },
    { tag: 'field/geology', count: 2 },
    { tag: 'daily', count: 4 },
  ]);
  assert.equal(tree.length, 2);
  assert.equal(tree[0].fullTag, 'daily');
  assert.equal(tree[0].totalCount, 4);
  assert.equal(tree[1].fullTag, 'field');
  assert.equal(tree[1].totalCount, 5);
  assert.equal(tree[1].children.length, 2);

  let bms = [];
  const added = toggleBookmark(bms, { kind: 'note', path: 'index.md', title: 'Home' });
  assert.equal(added.added, true);
  bms = added.bookmarks;
  assert.equal(isBookmarked(bms, { kind: 'note', path: 'index.md' }), true);

  const parsed = parseBookmarks(serializeBookmarks(bms));
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].path, 'index.md');

  const removed = toggleBookmark(parsed, { kind: 'note', path: 'index.md' });
  assert.equal(removed.added, false);
  assert.equal(removed.bookmarks.length, 0);
});

/* -------------------------------------------------------------------------- */
/* Outline & Properties YAML Serializer                                       */
/* -------------------------------------------------------------------------- */

test('extractHeadings skips YAML frontmatter and fenced code blocks', () => {
  const md = [
    '---',
    '# comment in frontmatter',
    'title: Test',
    '---',
    '# Main Title',
    '```markdown',
    '## Not a heading',
    '```',
    '## Section One',
    '### Deep Item',
  ].join('\n');
  const headings = extractHeadings(md);
  assert.deepEqual(
    headings.map(h => ({ level: h.level, text: h.text, slug: h.slug })),
    [
      { level: 1, text: 'Main Title', slug: 'main-title' },
      { level: 2, text: 'Section One', slug: 'section-one' },
      { level: 3, text: 'Deep Item', slug: 'deep-item' },
    ],
  );
});

test('frontmatter YAML parser and serializer preserve unknown fields, comments, and CRLF', () => {
  const md = [
    '---',
    'title: Caldera Survey',
    'date: 2026-12-19',
    'published: true',
    'rating: 4.5',
    'tags:',
    '  - geology',
    '  - field/core',
    '# keep this user comment',
    'nested:',
    '  alpha: 1',
    '---',
    'Body paragraph.',
  ].join('\r\n');

  const parsed = parseFrontmatterYaml(md);
  assert.equal(parsed.hasFrontmatter, true);
  assert.equal(parsed.eol, '\r\n');
  assert.equal(parsed.entries.find(e => e.key === 'title').kind, 'text');
  assert.equal(parsed.entries.find(e => e.key === 'date').kind, 'date');
  assert.equal(parsed.entries.find(e => e.key === 'published').value, true);
  assert.equal(parsed.entries.find(e => e.key === 'rating').value, 4.5);
  assert.deepEqual(parsed.entries.find(e => e.key === 'tags').value, ['geology', 'field/core']);
  assert.ok(parsed.unknownLines.includes('# keep this user comment'));
  assert.ok(parsed.unknownLines.includes('nested:'));

  const updatedEntries = parsed.entries.map(e =>
    e.key === 'title' ? { ...e, value: 'Caldera Survey: Part 2' } : e,
  );
  const out = applyFrontmatterToMarkdown(md, updatedEntries);
  assert.ok(out.includes('\r\n'));
  assert.match(out, /title: "Caldera Survey: Part 2"/);
  assert.match(out, /# keep this user comment/);
  assert.match(out, /nested:\r\n  alpha: 1/);
  assert.match(out, /Body paragraph\.$/);
});

test('editing one property leaves every other frontmatter line as it was written', () => {
  const md = [
    '---',
    '# who and when',
    "title: 'Quoted title'",
    'zip: 007',
    'version: 1.10',
    'tags: [a, "b, c"]',
    'summary: |',
    '  line one',
    '',
    '  line: two',
    'people:',
    '  - name: Ann',
    '    role: lead',
    'status: draft # until Friday',
    'link: "[[Other note]]"',
    '---',
    'Body',
  ].join('\n');
  const parsed = parseFrontmatterYaml(md);

  assert.equal(applyFrontmatterToMarkdown(md, parsed.entries, parsed.unknownLines), md);

  const edited = parsed.entries.map((e) => (e.key === 'status' ? { ...e, value: 'final' } : e));
  assert.equal(
    applyFrontmatterToMarkdown(md, edited, parsed.unknownLines),
    md.replace('status: draft #', 'status: final #'),
  );
});

/* -------------------------------------------------------------------------- */
/* Graph Layout & Filters                                                     */
/* -------------------------------------------------------------------------- */

test('graph degrees, local hop extraction, filters, and force layout work deterministically', () => {
  const data = {
    nodes: [
      { id: 'a.md', label: 'A', tags: ['core'] },
      { id: 'b.md', label: 'B', tags: ['core', 'sub/x'] },
      { id: 'c.md', label: 'C', tags: ['other'] },
      { id: 'orphan.md', label: 'Orphan', tags: ['core'] },
      { id: 'missing.md', label: 'Missing', unresolved: true },
    ],
    edges: [
      { source: 'a.md', target: 'b.md' },
      { source: 'b.md', target: 'c.md' },
      { source: 'a.md', target: 'missing.md' },
    ],
  };

  const deg = computeDegrees(data.nodes, data.edges);
  assert.equal(deg.get('a.md'), 2);
  assert.equal(deg.get('orphan.md'), 0);

  const hop1 = extractLocalSubgraph(data, 'a.md', 1);
  assert.deepEqual(hop1.nodes.map(n => n.id).sort(), ['a.md', 'b.md', 'missing.md']);

  const noOrphans = filterGraph(data, { showOrphans: false, showUnresolved: false });
  assert.deepEqual(noOrphans.nodes.map(n => n.id).sort(), ['a.md', 'b.md', 'c.md']);

  const byTag = filterGraph(data, { tag: 'sub', showOrphans: true });
  assert.deepEqual(byTag.nodes.map(n => n.id), ['b.md']);

  const layout = computeGraphLayout(noOrphans, { iterations: 80, centerId: 'a.md' });
  assert.equal(layout.nodes.length, 3);
  for (const n of layout.nodes) {
    assert.ok(Number.isFinite(n.x) && Number.isFinite(n.y));
    assert.ok(n.radius >= 4.2 && n.radius <= 14);
  }
});

/* -------------------------------------------------------------------------- */
/* Shell HTML & CSS Continuity                                                */
/* -------------------------------------------------------------------------- */

test('index.html keeps all legacy data-testids and adds 3-pane Pumice shell landmarks', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const css = await readFile(new URL('../src/styles.css', import.meta.url), 'utf8');

  const requiredIds = [
    'app-shell', 'app-version', 'sidebar', 'vault-title', 'open-vault-button',
    'new-note-button', 'new-folder-button', 'search-form', 'search-input',
    'search-button', 'search-case', 'search-state', 'search-results',
    'file-list', 'file-list-empty', 'file-items', 'file-menu', 'editor',
    'document-title', 'view-source-button', 'view-split-button', 'view-preview-button',
    'note-dirty', 'rename-note-button', 'move-note-button', 'delete-note-button',
    'reload-note-button', 'save-note-button', 'editor-body', 'editor-banner',
    'editor-banner-text', 'banner-reload-button', 'banner-overwrite-button',
    'editor-empty', 'note-editor', 'note-preview', 'note-context',
    'frontmatter-panel', 'frontmatter-empty', 'frontmatter-warning',
    'frontmatter-error', 'frontmatter-list', 'tag-list', 'links-panel',
    'links-empty', 'links-error', 'link-list', 'backlinks-panel',
    'backlinks-empty', 'backlinks-error', 'backlink-list', 'statusbar',
    'status-text', 'status-meta', 'note-path-dialog', 'note-path-form',
    'note-path-title', 'note-path-input', 'note-path-help', 'note-path-error',
    'note-path-cancel', 'note-path-submit',
    // New 3-pane shell additions
    'icon-rail', 'tab-bar', 'right-inspector', 'outline-panel',
    'properties-editor', 'local-graph-panel', 'modal-root', 'theme-toggle-button',
  ];
  for (const id of requiredIds) {
    assert.ok(html.includes(`data-testid="${id}"`), `missing data-testid="${id}"`);
  }

  assert.doesNotMatch(html, /obsidian/i);
  assert.doesNotMatch(css, /obsidian/i);
  assert.match(css, /--bg-canvas:\s*#f7f4ee/);
  assert.match(css, /--bg-canvas:\s*#1c1b19/);
  assert.match(css, /--accent:\s*#2f6b6e/);
  assert.match(css, /--accent:\s*#63b0b3/);
  assert.match(css, /@media print/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(css, /@media \(max-width: 1100px\)/);
  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important;/);
});

test('parseFrontmatterYaml handles ... closing delimiter and lone CR body bytes', async () => {
  const { parseFrontmatterYaml } = await import('../src/inspector.ts');
  const parsed = parseFrontmatterYaml('---\ntitle: Hello\n...\nLine1\rLine2');
  assert.equal(parsed.hasFrontmatter, true);
  assert.equal(parsed.entries[0].key, 'title');
  assert.equal(parsed.entries[0].value, 'Hello');
  assert.equal(parsed.body, 'Line1\rLine2');
});
