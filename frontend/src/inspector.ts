/**
 * Right Inspector panel controller:
 *  - Outline (H1–H6 parser + jump + active heading highlight)
 *  - Structured Properties YAML editor (typed pills, lists, bools, dates, numbers, text)
 *    with lossless YAML parsing & serialization that preserves unknown fields and comments.
 *  - Backlinks with context snippets & Outgoing Links hosts
 *  - Local Graph host integration
 */

import { createIconElement } from './icons';

export type InspectorTab = 'outline' | 'properties' | 'links' | 'backlinks' | 'graph';

export interface OutlineHeading {
  level: 1 | 2 | 3 | 4 | 5 | 6;
  text: string;
  line: number;
  slug: string;
}

export type PropertyValue = string | number | boolean | string[];

export interface PropertyEntry {
  key: string;
  value: PropertyValue;
  kind: 'text' | 'number' | 'boolean' | 'date' | 'list';
  rawLine?: string;
}

export interface ParsedFrontmatter {
  hasFrontmatter: boolean;
  entries: PropertyEntry[];
  body: string;
  eol: '\n' | '\r\n';
  /** Unparsed raw lines (comments, nested YAML blocks) preserved verbatim. */
  unknownLines: string[];
}

export interface BacklinkSnippet {
  sourcePath: string;
  sourceTitle?: string;
  snippet?: string;
  line?: number;
}

export interface OutgoingLinkItem {
  target: string;
  resolvedPath?: string | null;
  display?: string;
  unresolved?: boolean;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const NUMBER_RE = /^-?\d+(\.\d+)?$/;

export function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[`*_~[\]]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-');
}

/**
 * Extract ATX headings (H1–H6) from Markdown while skipping YAML frontmatter
 * and fenced code blocks.
 */
export function extractHeadings(markdown: string): OutlineHeading[] {
  if (!markdown) return [];
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const headings: OutlineHeading[] = [];
  let i = 0;

  // Skip leading YAML frontmatter.
  if (lines[0] === '---') {
    const closeIdx = lines.indexOf('---', 1);
    if (closeIdx !== -1) i = closeIdx + 1;
  }

  let fence: string | null = null;
  for (; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!fence) fence = marker;
      else if (fence === marker) fence = null;
      continue;
    }
    if (fence) continue;

    const m = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (!m) continue;
    const level = m[1].length as 1 | 2 | 3 | 4 | 5 | 6;
    const text = m[2].trim();
    if (!text) continue;
    headings.push({
      level,
      text,
      line: i + 1,
      slug: slugifyHeading(text),
    });
  }
  return headings;
}

/**
 * Parse YAML frontmatter into typed PropertyEntry rows while preserving
 * unknown/nested lines and comments without destructive rewrites.
 */
export function parseFrontmatterYaml(markdown: string): ParsedFrontmatter {
  const eol: '\n' | '\r\n' = markdown.includes('\r\n') ? '\r\n' : '\n';
  const hasLoneCr = /\r(?!\n)/.test(markdown);
  const normalized = markdown.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n') && normalized !== '---') {
    return { hasFrontmatter: false, entries: [], body: markdown, eol, unknownLines: [] };
  }
  const rest = normalized.slice(4);
  const endMatch = rest.match(/(?:^|\n)(?:---|\.\.\.)(?:\n|$)/);
  if (!endMatch || endMatch.index === undefined) {
    return { hasFrontmatter: false, entries: [], body: markdown, eol, unknownLines: [] };
  }

  const yamlBlock = rest.slice(0, endMatch.index);
  const afterClose = rest.slice(endMatch.index + endMatch[0].length);
  // Preserve body bytes verbatim (including lone `\r` if any).
  const rawBody = (() => {
    if (hasLoneCr) {
      // Find the exact closing delimiter in the original string.
      const origRest = markdown.slice(markdown.indexOf('\n') + 1);
      const origEnd = origRest.match(/(?:^|\n)(?:---|\.\.\.)(?:\r?\n|$)/);
      if (origEnd && origEnd.index !== undefined) {
        return origRest.slice(origEnd.index + origEnd[0].length);
      }
    }
    return eol === '\r\n' ? afterClose.replace(/\n/g, '\r\n') : afterClose;
  })();
  const body = rawBody;
  const lines = yamlBlock === '' ? [] : yamlBlock.split('\n');

  const entries: PropertyEntry[] = [];
  const unknownLines: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') continue;
    if (line.trimStart().startsWith('#')) {
      unknownLines.push(line);
      continue;
    }

    const kv = line.match(/^([A-Za-z0-9_.\- ]+?):\s*(.*)$/);
    if (!kv || line.startsWith(' ') || line.startsWith('\t')) {
      unknownLines.push(line);
      continue;
    }

    const key = kv[1].trim();
    const rawVal = kv[2].trim();

    // Block list (`key:\n  - a\n  - b`)
    if (rawVal === '') {
      const listItems: string[] = [];
      let j = i + 1;
      let isNested = false;
      while (j < lines.length && (lines[j].startsWith('  ') || lines[j].startsWith('\t') || lines[j].trimStart().startsWith('- '))) {
        const sub = lines[j].trim();
        if (sub.startsWith('- ')) {
          listItems.push(unquoteYamlScalar(sub.slice(2).trim()));
        } else if (sub !== '') {
          isNested = true;
          break;
        }
        j++;
      }
      if (isNested) {
        // Keep nested YAML objects verbatim in unknownLines.
        unknownLines.push(line);
        while (j < lines.length && (lines[j].startsWith('  ') || lines[j].startsWith('\t'))) {
          j++;
        }
        for (let k = i + 1; k < j; k++) unknownLines.push(lines[k]);
        i = j - 1;
        continue;
      }
      if (listItems.length > 0) {
        entries.push({ key, value: listItems, kind: 'list' });
        i = j - 1;
        continue;
      }
      entries.push({ key, value: '', kind: inferKindForKey(key, '') });
      continue;
    }

    // Inline flow list (`[a, b, c]`)
    if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
      const inner = rawVal.slice(1, -1).trim();
      const listItems = inner === ''
        ? []
        : splitFlowList(inner).map(unquoteYamlScalar).filter(Boolean);
      entries.push({ key, value: listItems, kind: 'list' });
      continue;
    }

    const unquoted = unquoteYamlScalar(rawVal);
    if (rawVal === 'true' || rawVal === 'false') {
      entries.push({ key, value: rawVal === 'true', kind: 'boolean' });
    } else if (ISO_DATE_RE.test(unquoted)) {
      entries.push({ key, value: unquoted, kind: 'date' });
    } else if (NUMBER_RE.test(rawVal) && rawVal === unquoted) {
      entries.push({ key, value: Number(rawVal), kind: 'number' });
    } else if (isListKey(key)) {
      entries.push({ key, value: unquoted ? [unquoted] : [], kind: 'list' });
    } else {
      entries.push({ key, value: unquoted, kind: inferKindForKey(key, unquoted) });
    }
  }

  return { hasFrontmatter: true, entries, body, eol, unknownLines };
}

function isListKey(key: string): boolean {
  const lower = key.toLowerCase();
  return lower === 'tags' || lower === 'aliases' || lower === 'cssclasses';
}

function inferKindForKey(key: string, value: string): PropertyEntry['kind'] {
  if (isListKey(key)) return 'list';
  const lower = key.toLowerCase();
  if (ISO_DATE_RE.test(value) || lower === 'date' || lower === 'created' || lower === 'updated') {
    return 'date';
  }
  return 'text';
}

function splitFlowList(inner: string): string[] {
  const out: string[] = [];
  let buf = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (ch === quote && inner[i - 1] !== '\\') quote = null;
      buf += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
    } else if (ch === ',') {
      out.push(buf.trim());
      buf = '';
    } else {
      buf += ch;
    }
  }
  if (buf.trim() !== '') out.push(buf.trim());
  return out;
}

function unquoteYamlScalar(raw: string): string {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    return raw.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) {
    return raw.slice(1, -1).replace(/''/g, "'");
  }
  return raw;
}

function formatYamlScalar(value: string): string {
  if (value === '') return '""';
  if (/^(true|false|null|~)$/i.test(value) || NUMBER_RE.test(value) || /[:#[\]{},&*?|>!%@`"'\\]|^\s|\s$/.test(value)) {
    return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return value;
}

/**
 * Serialize typed properties back to clean YAML frontmatter while keeping
 * unknown/nested lines intact and preserving original line endings.
 */
export function serializeFrontmatterYaml(
  entries: PropertyEntry[],
  unknownLines: string[] = [],
  eol: '\n' | '\r\n' = '\n',
): string {
  const lines: string[] = [];
  for (const entry of entries) {
    const key = entry.key.trim();
    if (!key) continue;
    if (entry.kind === 'list' || Array.isArray(entry.value)) {
      const items = Array.isArray(entry.value) ? entry.value : [String(entry.value)];
      const clean = items.map(v => String(v).trim()).filter(Boolean);
      if (clean.length === 0) {
        lines.push(`${key}: []`);
      } else {
        lines.push(`${key}:`);
        for (const item of clean) {
          lines.push(`  - ${formatYamlScalar(item)}`);
        }
      }
    } else if (entry.kind === 'boolean') {
      lines.push(`${key}: ${entry.value ? 'true' : 'false'}`);
    } else if (entry.kind === 'number') {
      lines.push(`${key}: ${Number(entry.value)}`);
    } else {
      lines.push(`${key}: ${formatYamlScalar(String(entry.value ?? ''))}`);
    }
  }
  for (const raw of unknownLines) {
    lines.push(raw);
  }
  if (lines.length === 0) return '';
  return `---${eol}${lines.join(eol)}${eol}---${eol}`;
}

/**
 * Replace or prepend frontmatter in a full Markdown document without losing body content.
 */
export function applyFrontmatterToMarkdown(
  markdown: string,
  entries: PropertyEntry[],
  unknownLines?: string[],
): string {
  const parsed = parseFrontmatterYaml(markdown);
  const keepUnknown = unknownLines ?? parsed.unknownLines;
  const block = serializeFrontmatterYaml(entries, keepUnknown, parsed.eol);
  if (!block) return parsed.body;
  return block + parsed.body;
}

export interface InspectorPanelOptions {
  document: Document;
  root: HTMLElement;
  outlineContainer?: HTMLElement | null;
  propertiesContainer?: HTMLElement | null;
  initialTab?: InspectorTab;
  onSelectHeading?: (heading: OutlineHeading) => void;
  onPropertiesChange?: (entries: PropertyEntry[], unknownLines: string[]) => void;
  onTabChange?: (tab: InspectorTab) => void;
}

export function createInspectorPanel(options: InspectorPanelOptions) {
  const { document: doc, root } = options;
  let activeTab: InspectorTab = options.initialTab ?? 'outline';
  let activeHeadingLine: number | null = null;
  let headings: OutlineHeading[] = [];
  let propEntries: PropertyEntry[] = [];
  let unknownLines: string[] = [];

  const tabButtons = Array.from(root.querySelectorAll<HTMLButtonElement>('[data-inspector-tab]'));
  const paneEls = Array.from(root.querySelectorAll<HTMLElement>('[data-inspector-pane]'));

  function activateTab(tab: InspectorTab) {
    activeTab = tab;
    for (const btn of tabButtons) {
      const match = btn.dataset.inspectorTab === tab;
      btn.setAttribute('aria-selected', String(match));
      btn.classList.toggle('is-active', match);
    }
    for (const pane of paneEls) {
      pane.hidden = pane.dataset.inspectorPane !== tab;
    }
    options.onTabChange?.(tab);
  }

  for (const btn of tabButtons) {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.inspectorTab as InspectorTab;
      if (tab) activateTab(tab);
    });
  }

  const outlineHost = options.outlineContainer ?? root.querySelector<HTMLElement>('[data-testid="outline-list"]');
  const propsHost = options.propertiesContainer ?? root.querySelector<HTMLElement>('[data-testid="properties-editor"]');

  function renderOutline() {
    if (!outlineHost) return;
    outlineHost.replaceChildren();
    if (headings.length === 0) {
      const empty = doc.createElement('p');
      empty.className = 'note-context-empty';
      empty.textContent = 'No headings in this note.';
      outlineHost.append(empty);
      return;
    }
    const list = doc.createElement('ul');
    list.className = 'outline-list';
    list.setAttribute('aria-label', 'Document outline');

    for (const heading of headings) {
      const li = doc.createElement('li');
      li.className = 'outline-item';
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = `outline-button outline-h${heading.level}`;
      if (activeHeadingLine === heading.line) btn.classList.add('is-active');
      btn.style.paddingLeft = `${8 + (heading.level - 1) * 12}px`;
      btn.dataset.line = String(heading.line);
      btn.title = heading.text;
      btn.textContent = heading.text;
      btn.addEventListener('click', () => {
        activeHeadingLine = heading.line;
        renderOutline();
        options.onSelectHeading?.(heading);
      });
      li.append(btn);
      list.append(li);
    }
    outlineHost.append(list);
  }

  function emitProps() {
    options.onPropertiesChange?.(
      propEntries.map(e => ({ ...e, value: Array.isArray(e.value) ? [...e.value] : e.value })),
      [...unknownLines],
    );
  }

  function renderProperties() {
    if (!propsHost) return;
    propsHost.replaceChildren();

    const table = doc.createElement('div');
    table.className = 'props-editor-list';

    for (let idx = 0; idx < propEntries.length; idx++) {
      const entry = propEntries[idx];
      const row = doc.createElement('div');
      row.className = 'prop-row';
      row.dataset.propKey = entry.key;

      const keyInput = doc.createElement('input');
      keyInput.type = 'text';
      keyInput.className = 'prop-key-input';
      keyInput.value = entry.key;
      keyInput.setAttribute('aria-label', `Property name ${entry.key}`);
      keyInput.addEventListener('change', () => {
        propEntries[idx].key = keyInput.value.trim();
        emitProps();
      });

      const valWrap = doc.createElement('div');
      valWrap.className = 'prop-value-wrap';

      if (entry.kind === 'list') {
        const pillsWrap = doc.createElement('div');
        pillsWrap.className = 'prop-pills';
        const items = Array.isArray(entry.value) ? entry.value : [];
        items.forEach((pillText, pIdx) => {
          const pill = doc.createElement('span');
          pill.className = 'prop-pill';
          const label = doc.createElement('span');
          label.textContent = pillText;
          const rm = doc.createElement('button');
          rm.type = 'button';
          rm.className = 'prop-pill-remove';
          rm.setAttribute('aria-label', `Remove ${pillText}`);
          rm.append(createIconElement(doc, 'close', { size: 10 }));
          rm.addEventListener('click', () => {
            const next = items.slice();
            next.splice(pIdx, 1);
            propEntries[idx].value = next;
            renderProperties();
            emitProps();
          });
          pill.append(label, rm);
          pillsWrap.append(pill);
        });

        const addInput = doc.createElement('input');
        addInput.type = 'text';
        addInput.className = 'prop-pill-input';
        addInput.placeholder = 'Add…';
        addInput.setAttribute('aria-label', `Add value to ${entry.key}`);
        addInput.addEventListener('keydown', ev => {
          if (ev.key === 'Enter' && addInput.value.trim()) {
            ev.preventDefault();
            propEntries[idx].value = [...items, addInput.value.trim()];
            renderProperties();
            emitProps();
          }
        });
        pillsWrap.append(addInput);
        valWrap.append(pillsWrap);
      } else if (entry.kind === 'boolean') {
        const label = doc.createElement('label');
        label.className = 'prop-bool-toggle';
        const box = doc.createElement('input');
        box.type = 'checkbox';
        box.checked = Boolean(entry.value);
        box.addEventListener('change', () => {
          propEntries[idx].value = box.checked;
          text.textContent = box.checked ? 'true' : 'false';
          emitProps();
        });
        const text = doc.createElement('span');
        text.textContent = box.checked ? 'true' : 'false';
        label.append(box, text);
        valWrap.append(label);
      } else {
        const input = doc.createElement('input');
        input.type = entry.kind === 'date' ? 'date' : entry.kind === 'number' ? 'number' : 'text';
        input.className = 'prop-val-input';
        input.value = String(entry.value ?? '');
        input.setAttribute('aria-label', `Value for ${entry.key}`);
        input.addEventListener('change', () => {
          propEntries[idx].value = entry.kind === 'number' ? Number(input.value) : input.value;
          emitProps();
        });
        valWrap.append(input);
      }

      const removeRow = doc.createElement('button');
      removeRow.type = 'button';
      removeRow.className = 'icon-btn prop-row-remove';
      removeRow.title = `Remove property ${entry.key}`;
      removeRow.setAttribute('aria-label', `Remove property ${entry.key}`);
      removeRow.append(createIconElement(doc, 'trash', { size: 12 }));
      removeRow.addEventListener('click', () => {
        propEntries.splice(idx, 1);
        renderProperties();
        emitProps();
      });

      row.append(keyInput, valWrap, removeRow);
      table.append(row);
    }

    const addBar = doc.createElement('div');
    addBar.className = 'prop-add-bar';
    const addBtn = doc.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'prop-add-button';
    addBtn.append(createIconElement(doc, 'plus', { size: 12 }), doc.createTextNode('Add property'));
    addBtn.addEventListener('click', () => {
      propEntries.push({ key: 'field', value: '', kind: 'text' });
      renderProperties();
      const inputs = propsHost.querySelectorAll<HTMLInputElement>('.prop-key-input');
      const last = inputs[inputs.length - 1];
      last?.focus();
      last?.select();
    });
    addBar.append(addBtn);

    propsHost.append(table, addBar);
  }

  activateTab(activeTab);

  return {
    getActiveTab(): InspectorTab {
      return activeTab;
    },
    setActiveTab: activateTab,
    setMarkdownForOutline(markdown: string) {
      headings = extractHeadings(markdown);
      renderOutline();
    },
    setActiveHeadingLine(line: number | null) {
      if (line === activeHeadingLine) return;
      activeHeadingLine = line;
      renderOutline();
    },
    setPropertiesFromMarkdown(markdown: string) {
      const parsed = parseFrontmatterYaml(markdown);
      propEntries = parsed.entries;
      unknownLines = parsed.unknownLines;
      renderProperties();
    },
    setProperties(entries: PropertyEntry[], preservedUnknown: string[] = []) {
      propEntries = entries.map(e => ({ ...e, value: Array.isArray(e.value) ? [...e.value] : e.value }));
      unknownLines = [...preservedUnknown];
      renderProperties();
    },
    getProperties() {
      return { entries: [...propEntries], unknownLines: [...unknownLines] };
    },
    destroy() {
      // Keep shared host markup intact for vault-ui; only clear dynamic sub-hosts.
      outlineHost?.replaceChildren();
      propsHost?.replaceChildren();
    },
  };
}
