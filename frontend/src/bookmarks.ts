/**
 * Bookmarks store & hierarchical tags tree helpers for the left sidebar.
 * Zero external deps, pure helpers for persistence & tree construction.
 */

import { createIconElement, type IconName } from './icons';

export type BookmarkKind = 'note' | 'folder' | 'heading' | 'search';

export interface BookmarkItem {
  id: string;
  kind: BookmarkKind;
  path: string;
  title?: string;
  heading?: string;
  query?: string;
}

export interface TagCountEntry {
  tag: string;
  count: number;
}

export interface TagTreeNode {
  name: string;
  fullTag: string;
  directCount: number;
  totalCount: number;
  children: TagTreeNode[];
}

export function normalizeTagName(raw: string): string {
  return raw.trim().replace(/^#+/, '').replace(/\/+$/g, '').replace(/^\/+/g, '');
}

/**
 * Build a sorted nested tree from flat `#parent/child` tag counts.
 */
export function buildTagTree(entries: TagCountEntry[]): TagTreeNode[] {
  const root: TagTreeNode = { name: '', fullTag: '', directCount: 0, totalCount: 0, children: [] };

  for (const entry of entries) {
    const cleaned = normalizeTagName(entry.tag);
    if (!cleaned) continue;
    const count = Math.max(0, Math.floor(entry.count));
    const parts = cleaned.split('/').filter(Boolean);
    let node = root;
    let prefix = '';

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      prefix = prefix ? `${prefix}/${part}` : part;
      let child = node.children.find(c => c.name.toLowerCase() === part.toLowerCase());
      if (!child) {
        child = { name: part, fullTag: prefix, directCount: 0, totalCount: 0, children: [] };
        node.children.push(child);
      }
      child.totalCount += count;
      if (i === parts.length - 1) child.directCount += count;
      node = child;
    }
  }

  sortTagTree(root);
  return root.children;
}

function sortTagTree(node: TagTreeNode) {
  node.children.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  for (const child of node.children) sortTagTree(child);
}

export function bookmarkKey(item: Pick<BookmarkItem, 'kind' | 'path' | 'heading' | 'query'>): string {
  return `${item.kind}:${item.path}:${item.heading ?? ''}:${item.query ?? ''}`;
}

export function isBookmarked(
  list: BookmarkItem[],
  candidate: Pick<BookmarkItem, 'kind' | 'path' | 'heading' | 'query'>,
): boolean {
  const key = bookmarkKey(candidate);
  return list.some(item => bookmarkKey(item) === key);
}

export function toggleBookmark(
  list: BookmarkItem[],
  candidate: Omit<BookmarkItem, 'id'>,
): { bookmarks: BookmarkItem[]; added: boolean } {
  const key = bookmarkKey(candidate);
  const existing = list.findIndex(item => bookmarkKey(item) === key);
  if (existing !== -1) {
    const next = list.slice();
    next.splice(existing, 1);
    return { bookmarks: next, added: false };
  }
  const id = `bm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  return {
    bookmarks: [...list, { id, ...candidate }],
    added: true,
  };
}

export function serializeBookmarks(list: BookmarkItem[]): string {
  return JSON.stringify({ version: 1, items: list }, null, 2);
}

export function parseBookmarks(raw: string): BookmarkItem[] {
  if (!raw || typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    const items = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : [];
    const out: BookmarkItem[] = [];
    for (const row of items) {
      if (!row || typeof row !== 'object') continue;
      const kind: BookmarkKind =
        row.kind === 'folder' || row.kind === 'heading' || row.kind === 'search' ? row.kind : 'note';
      const path = typeof row.path === 'string' ? row.path : '';
      if (kind !== 'search' && path === '') continue;
      out.push({
        id: typeof row.id === 'string' && row.id ? row.id : `bm_${out.length}`,
        kind,
        path,
        title: typeof row.title === 'string' ? row.title : undefined,
        heading: typeof row.heading === 'string' ? row.heading : undefined,
        query: typeof row.query === 'string' ? row.query : undefined,
      });
    }
    return out;
  } catch {
    return [];
  }
}

export interface TagsPaneOptions {
  document: Document;
  container: HTMLElement;
  onSelectTag?: (tag: string) => void;
}

export function createTagsPane(options: TagsPaneOptions) {
  const { document: doc, container } = options;
  const collapsed = new Set<string>();
  let entries: TagCountEntry[] = [];
  let activeTag: string | null = null;
  let filterText = '';

  container.classList.add('sidebar-pane-body', 'tags-pane-body');
  const filterInput = doc.createElement('input');
  filterInput.type = 'search';
  filterInput.className = 'pane-filter-input';
  filterInput.placeholder = 'Filter tags…';
  filterInput.setAttribute('aria-label', 'Filter tags');
  filterInput.dataset.testid = 'tags-filter-input';

  const emptyEl = doc.createElement('p');
  emptyEl.className = 'empty-note';
  emptyEl.textContent = 'No tags in this vault yet.';

  const listEl = doc.createElement('ul');
  listEl.className = 'tag-tree';
  listEl.setAttribute('role', 'tree');
  listEl.setAttribute('aria-label', 'Vault tags');
  listEl.dataset.testid = 'tags-tree';

  container.replaceChildren(filterInput, emptyEl, listEl);

  filterInput.addEventListener('input', () => {
    filterText = filterInput.value.trim().toLowerCase();
    render();
  });

  function renderNodes(nodes: TagTreeNode[], parent: HTMLElement, depth: number) {
    for (const node of nodes) {
      if (filterText && !node.fullTag.toLowerCase().includes(filterText) && !hasMatchingDescendant(node, filterText)) {
        continue;
      }
      const li = doc.createElement('li');
      li.className = 'tag-tree-item';
      li.setAttribute('role', 'treeitem');
      const hasChildren = node.children.length > 0;
      const isCollapsed = collapsed.has(node.fullTag) && !filterText;
      if (hasChildren) li.setAttribute('aria-expanded', String(!isCollapsed));

      const row = doc.createElement('div');
      row.className = 'tag-tree-row';
      if (activeTag === node.fullTag) row.classList.add('is-active');
      row.style.paddingLeft = `${8 + depth * 14}px`;

      if (hasChildren) {
        const twist = doc.createElement('button');
        twist.type = 'button';
        twist.className = 'tree-chevron';
        twist.setAttribute('aria-label', isCollapsed ? `Expand ${node.fullTag}` : `Collapse ${node.fullTag}`);
        twist.append(createIconElement(doc, isCollapsed ? 'chevron-right' : 'chevron-down', { size: 12 }));
        twist.addEventListener('click', ev => {
          ev.stopPropagation();
          if (collapsed.has(node.fullTag)) collapsed.delete(node.fullTag);
          else collapsed.add(node.fullTag);
          render();
        });
        row.append(twist);
      } else {
        const spacer = doc.createElement('span');
        spacer.className = 'tree-chevron-spacer';
        row.append(spacer);
      }

      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'tag-tree-button';
      btn.dataset.tag = node.fullTag;

      const label = doc.createElement('span');
      label.className = 'tag-tree-label';
      label.textContent = `#${node.name}`;

      const count = doc.createElement('span');
      count.className = 'tag-tree-count';
      count.textContent = String(node.totalCount);

      btn.append(label, count);
      btn.addEventListener('click', () => {
        activeTag = node.fullTag;
        render();
        options.onSelectTag?.(node.fullTag);
      });
      row.append(btn);
      li.append(row);

      if (hasChildren && !isCollapsed) {
        const childList = doc.createElement('ul');
        childList.className = 'tag-tree-children';
        childList.setAttribute('role', 'group');
        renderNodes(node.children, childList, depth + 1);
        li.append(childList);
      }
      parent.append(li);
    }
  }

  function hasMatchingDescendant(node: TagTreeNode, needle: string): boolean {
    return node.children.some(
      child => child.fullTag.toLowerCase().includes(needle) || hasMatchingDescendant(child, needle),
    );
  }

  function render() {
    listEl.replaceChildren();
    const tree = buildTagTree(entries);
    if (tree.length === 0) {
      emptyEl.hidden = false;
      listEl.hidden = true;
      return;
    }
    emptyEl.hidden = true;
    listEl.hidden = false;
    renderNodes(tree, listEl, 0);
  }

  render();

  return {
    setTags(next: TagCountEntry[]) {
      entries = Array.isArray(next) ? next : [];
      render();
    },
    setActiveTag(tag: string | null) {
      activeTag = tag ? normalizeTagName(tag) : null;
      render();
    },
    destroy() {
      container.replaceChildren();
    },
  };
}

export interface BookmarksPaneOptions {
  document: Document;
  container: HTMLElement;
  initial?: BookmarkItem[];
  onOpen?: (item: BookmarkItem) => void;
  onChange?: (items: BookmarkItem[]) => void;
}

export function createBookmarksPane(options: BookmarksPaneOptions) {
  const { document: doc, container } = options;
  let items: BookmarkItem[] = options.initial ? [...options.initial] : [];

  container.classList.add('sidebar-pane-body', 'bookmarks-pane-body');
  const emptyEl = doc.createElement('p');
  emptyEl.className = 'empty-note';
  emptyEl.textContent = 'Pin notes, headings, or searches here for quick return.';

  const listEl = doc.createElement('ul');
  listEl.className = 'bookmark-list';
  listEl.setAttribute('aria-label', 'Bookmarks');
  listEl.dataset.testid = 'bookmarks-list';

  container.replaceChildren(emptyEl, listEl);

  function iconFor(kind: BookmarkKind): IconName {
    if (kind === 'folder') return 'folder';
    if (kind === 'heading') return 'outline';
    if (kind === 'search') return 'search';
    return 'file-text';
  }

  function labelFor(item: BookmarkItem): string {
    if (item.title && item.title.trim()) return item.title;
    if (item.kind === 'search') return item.query ?? 'Search';
    const base = item.path.split('/').pop() ?? item.path;
    return item.heading ? `${base} › ${item.heading}` : base;
  }

  function render() {
    listEl.replaceChildren();
    if (items.length === 0) {
      emptyEl.hidden = false;
      listEl.hidden = true;
      return;
    }
    emptyEl.hidden = true;
    listEl.hidden = false;

    for (const item of items) {
      const li = doc.createElement('li');
      li.className = 'bookmark-row';
      li.dataset.bookmarkId = item.id;

      const openBtn = doc.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'bookmark-open';
      openBtn.title = item.kind === 'search' ? `Search: ${item.query ?? ''}` : item.path;
      openBtn.append(createIconElement(doc, iconFor(item.kind), { size: 14 }));

      const text = doc.createElement('span');
      text.className = 'bookmark-label';
      text.textContent = labelFor(item);
      openBtn.append(text);
      openBtn.addEventListener('click', () => options.onOpen?.(item));

      const removeBtn = doc.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'icon-btn bookmark-remove';
      removeBtn.setAttribute('aria-label', `Remove bookmark ${labelFor(item)}`);
      removeBtn.title = 'Remove bookmark';
      removeBtn.append(createIconElement(doc, 'close', { size: 12 }));
      removeBtn.addEventListener('click', ev => {
        ev.stopPropagation();
        items = items.filter(entry => entry.id !== item.id);
        render();
        options.onChange?.([...items]);
      });

      li.append(openBtn, removeBtn);
      listEl.append(li);
    }
  }

  render();

  return {
    getBookmarks(): BookmarkItem[] {
      return [...items];
    },
    setBookmarks(next: BookmarkItem[]) {
      items = Array.isArray(next) ? [...next] : [];
      render();
    },
    toggle(candidate: Omit<BookmarkItem, 'id'>): boolean {
      const result = toggleBookmark(items, candidate);
      items = result.bookmarks;
      render();
      options.onChange?.([...items]);
      return result.added;
    },
    isBookmarked(candidate: Pick<BookmarkItem, 'kind' | 'path' | 'heading' | 'query'>): boolean {
      return isBookmarked(items, candidate);
    },
    destroy() {
      container.replaceChildren();
    },
  };
}
