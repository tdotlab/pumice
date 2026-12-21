/**
 * Multi-tab workspace bar controller & pure state helpers.
 *
 * Supports: open, close, pin/unpin, drag-and-drop reorder, middle-click close,
 * reopen closed tab stack, dirty-dot indicator, split toggle, close guard,
 * and JSON serialization for per-vault workspace persistence.
 */

import { createIconElement } from './icons';

export interface TabItem {
  path: string;
  title: string;
  pinned: boolean;
  dirty: boolean;
}

export interface TabState {
  tabs: TabItem[];
  activePath: string | null;
  closedStack: string[];
  split: 'none' | 'horizontal' | 'vertical';
}

export interface PersistedTabState {
  version: 1;
  tabs: Array<{ path: string; pinned?: boolean }>;
  activePath: string | null;
  split?: 'none' | 'horizontal' | 'vertical';
}

const MAX_CLOSED_STACK = 20;

export function basenameForTab(path: string): string {
  const parts = path.split(/[\\/]/);
  const last = parts[parts.length - 1] || path;
  return last.replace(/\.(md|markdown|mdown|mkd)$/i, '') || last;
}

export function createInitialTabState(): TabState {
  return { tabs: [], activePath: null, closedStack: [], split: 'none' };
}

export function openTabInState(
  state: TabState,
  path: string,
  options: { title?: string; activate?: boolean; pinned?: boolean } = {},
): TabState {
  if (!path) return state;
  const activate = options.activate !== false;
  const existing = state.tabs.find(tab => tab.path === path);
  if (existing) {
    const nextTabs = options.title && options.title !== existing.title
      ? state.tabs.map(tab => (tab.path === path ? { ...tab, title: options.title! } : tab))
      : state.tabs;
    return {
      ...state,
      tabs: nextTabs,
      activePath: activate ? path : state.activePath,
    };
  }
  const newTab: TabItem = {
    path,
    title: options.title ?? basenameForTab(path),
    pinned: Boolean(options.pinned),
    dirty: false,
  };
  const nextTabs = newTab.pinned
    ? insertPinned(state.tabs, newTab)
    : [...state.tabs, newTab];
  return {
    ...state,
    tabs: nextTabs,
    activePath: activate ? path : state.activePath,
  };
}

function insertPinned(tabs: TabItem[], item: TabItem): TabItem[] {
  const firstUnpinned = tabs.findIndex(tab => !tab.pinned);
  if (firstUnpinned === -1) return [...tabs, item];
  return [...tabs.slice(0, firstUnpinned), item, ...tabs.slice(firstUnpinned)];
}

export function closeTabInState(state: TabState, path: string): TabState {
  const idx = state.tabs.findIndex(tab => tab.path === path);
  if (idx === -1) return state;
  const tabs = state.tabs.filter(tab => tab.path !== path);
  let activePath = state.activePath;
  if (activePath === path) {
    activePath = tabs[idx]?.path ?? tabs[idx - 1]?.path ?? null;
  }
  const closedStack = [path, ...state.closedStack.filter(p => p !== path)].slice(0, MAX_CLOSED_STACK);
  return { ...state, tabs, activePath, closedStack };
}

export function togglePinInState(state: TabState, path: string): TabState {
  const target = state.tabs.find(tab => tab.path === path);
  if (!target) return state;
  const updated = { ...target, pinned: !target.pinned };
  const others = state.tabs.filter(tab => tab.path !== path);
  const pinned = others.filter(tab => tab.pinned);
  const unpinned = others.filter(tab => !tab.pinned);
  const tabs = updated.pinned
    ? [...pinned, updated, ...unpinned]
    : [...pinned, updated, ...unpinned];
  return { ...state, tabs };
}

export function reorderTabInState(state: TabState, fromPath: string, toPath: string): TabState {
  if (fromPath === toPath) return state;
  const fromIdx = state.tabs.findIndex(tab => tab.path === fromPath);
  const toIdx = state.tabs.findIndex(tab => tab.path === toPath);
  if (fromIdx === -1 || toIdx === -1) return state;
  // Respect pinned boundary: pinned tabs stay among pinned, unpinned among unpinned.
  if (state.tabs[fromIdx].pinned !== state.tabs[toIdx].pinned) return state;
  const tabs = state.tabs.slice();
  const [moved] = tabs.splice(fromIdx, 1);
  tabs.splice(toIdx, 0, moved);
  return { ...state, tabs };
}

export function reopenClosedInState(state: TabState): { state: TabState; path: string | null } {
  const [nextPath, ...rest] = state.closedStack;
  if (!nextPath) return { state, path: null };
  const opened = openTabInState({ ...state, closedStack: rest }, nextPath, { activate: true });
  return { state: opened, path: nextPath };
}

export function setTabDirtyInState(state: TabState, path: string, dirty: boolean): TabState {
  if (!state.tabs.some(tab => tab.path === path && tab.dirty !== dirty)) return state;
  return {
    ...state,
    tabs: state.tabs.map(tab => (tab.path === path ? { ...tab, dirty } : tab)),
  };
}

export function renameTabPathInState(state: TabState, fromPath: string, toPath: string): TabState {
  const tabs = state.tabs.map(tab =>
    tab.path === fromPath ? { ...tab, path: toPath, title: basenameForTab(toPath) } : tab,
  );
  const activePath = state.activePath === fromPath ? toPath : state.activePath;
  const closedStack = state.closedStack.map(p => (p === fromPath ? toPath : p));
  return { ...state, tabs, activePath, closedStack };
}

export function serializeTabState(state: TabState): PersistedTabState {
  return {
    version: 1,
    tabs: state.tabs.map(tab => ({ path: tab.path, pinned: tab.pinned })),
    activePath: state.activePath,
    split: state.split,
  };
}

export function restoreTabState(raw: string | PersistedTabState | null | undefined): TabState {
  if (!raw) return createInitialTabState();
  let parsed: any = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return createInitialTabState();
    }
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.tabs)) {
    return createInitialTabState();
  }
  let state = createInitialTabState();
  for (const row of parsed.tabs) {
    if (!row || typeof row.path !== 'string' || !row.path) continue;
    state = openTabInState(state, row.path, {
      pinned: Boolean(row.pinned),
      activate: false,
    });
  }
  const activePath =
    typeof parsed.activePath === 'string' && state.tabs.some(tab => tab.path === parsed.activePath)
      ? parsed.activePath
      : state.tabs[0]?.path ?? null;
  const split =
    parsed.split === 'horizontal' || parsed.split === 'vertical' ? parsed.split : 'none';
  return { ...state, activePath, split };
}

export interface TabBarOptions {
  document: Document;
  container: HTMLElement;
  initial?: TabState;
  beforeClose?: (tab: TabItem) => Promise<boolean> | boolean;
  onSelect?: (path: string) => void;
  onClose?: (path: string, nextActive: string | null) => void;
  onNewTab?: () => void;
  onToggleSplit?: (split: 'none' | 'horizontal' | 'vertical') => void;
  onChange?: (state: TabState) => void;
}

export function createTabBar(options: TabBarOptions) {
  const { document: doc, container } = options;
  let state: TabState = options.initial ? { ...options.initial, tabs: [...options.initial.tabs] } : createInitialTabState();
  let dragPath: string | null = null;

  container.classList.add('tab-bar');
  container.setAttribute('role', 'region');
  container.setAttribute('aria-label', 'Open note tabs');

  const strip = doc.createElement('div');
  strip.className = 'tab-strip';
  strip.setAttribute('role', 'tablist');
  strip.dataset.testid = 'tab-strip';

  const actions = doc.createElement('div');
  actions.className = 'tab-bar-actions';

  const newTabBtn = doc.createElement('button');
  newTabBtn.type = 'button';
  newTabBtn.className = 'icon-btn tab-action-btn';
  newTabBtn.title = 'New note (Ctrl+N)';
  newTabBtn.setAttribute('aria-label', 'New note');
  newTabBtn.dataset.testid = 'tab-new-button';
  newTabBtn.append(createIconElement(doc, 'plus', { size: 14 }));
  newTabBtn.addEventListener('click', () => options.onNewTab?.());

  const splitBtn = doc.createElement('button');
  splitBtn.type = 'button';
  splitBtn.className = 'icon-btn tab-action-btn';
  splitBtn.title = 'Toggle split view';
  splitBtn.setAttribute('aria-label', 'Toggle split view');
  splitBtn.dataset.testid = 'tab-split-button';
  splitBtn.append(createIconElement(doc, 'split-h', { size: 14 }));
  splitBtn.addEventListener('click', () => {
    const next = state.split === 'none' ? 'horizontal' : state.split === 'horizontal' ? 'vertical' : 'none';
    state = { ...state, split: next };
    render();
    emitChange();
    options.onToggleSplit?.(next);
  });

  actions.append(newTabBtn, splitBtn);
  container.replaceChildren(strip, actions);

  function emitChange() {
    options.onChange?.({
      tabs: state.tabs.map(t => ({ ...t })),
      activePath: state.activePath,
      closedStack: [...state.closedStack],
      split: state.split,
    });
  }

  async function requestClose(path: string) {
    const tab = state.tabs.find(t => t.path === path);
    if (!tab) return;
    if (options.beforeClose) {
      const ok = await options.beforeClose({ ...tab });
      if (!ok) return;
    }
    state = closeTabInState(state, path);
    render();
    emitChange();
    options.onClose?.(path, state.activePath);
  }

  function render() {
    strip.replaceChildren();
    splitBtn.setAttribute('aria-pressed', String(state.split !== 'none'));
    splitBtn.replaceChildren(
      createIconElement(doc, state.split === 'vertical' ? 'split-v' : 'split-h', { size: 14 }),
    );
    splitBtn.title =
      state.split === 'none'
        ? 'Split side by side'
        : state.split === 'horizontal'
          ? 'Split top and bottom'
          : 'Close split view';

    for (const tab of state.tabs) {
      const isActive = tab.path === state.activePath;
      const el = doc.createElement('div');
      el.className = 'tab-item';
      if (isActive) el.classList.add('is-active');
      if (tab.pinned) el.classList.add('is-pinned');
      if (tab.dirty) el.classList.add('is-dirty');
      el.setAttribute('role', 'tab');
      el.setAttribute('aria-selected', String(isActive));
      el.tabIndex = isActive ? 0 : -1;
      el.draggable = true;
      el.dataset.path = tab.path;
      el.dataset.testid = 'tab-item';
      el.title = tab.path;

      if (tab.pinned) {
        const pinIcon = createIconElement(doc, 'pin', { size: 11, className: 'tab-pin-indicator' });
        el.append(pinIcon);
      }

      const label = doc.createElement('span');
      label.className = 'tab-title';
      label.textContent = tab.title;
      el.append(label);

      if (tab.dirty) {
        const dot = doc.createElement('span');
        dot.className = 'tab-dirty-dot';
        dot.setAttribute('aria-label', 'Unsaved changes');
        el.append(dot);
      }

      const closeBtn = doc.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'tab-close';
      closeBtn.tabIndex = -1;
      closeBtn.setAttribute('aria-label', `Close ${tab.title}`);
      closeBtn.title = 'Close tab';
      closeBtn.append(createIconElement(doc, 'close', { size: 12 }));
      closeBtn.addEventListener('click', ev => {
        ev.stopPropagation();
        void requestClose(tab.path);
      });
      el.append(closeBtn);

      // Always report the click: the owner may still have another note open
      // (a restored tab, or a switch that was cancelled).
      const select = () => {
        if (state.activePath !== tab.path) {
          state = { ...state, activePath: tab.path };
          render();
          emitChange();
        }
        options.onSelect?.(tab.path);
      };
      el.addEventListener('click', select);

      // Middle-click closes tab.
      el.addEventListener('auxclick', ev => {
        if (ev.button === 1) {
          ev.preventDefault();
          void requestClose(tab.path);
        }
      });

      // Double-click toggles pin.
      el.addEventListener('dblclick', () => {
        state = togglePinInState(state, tab.path);
        render();
        emitChange();
      });

      // Keyboard navigation across tabs.
      el.addEventListener('keydown', ev => {
        const idx = state.tabs.findIndex(t => t.path === tab.path);
        if (ev.key === 'ArrowRight' || ev.key === 'ArrowLeft') {
          ev.preventDefault();
          const delta = ev.key === 'ArrowRight' ? 1 : -1;
          const next = state.tabs[(idx + delta + state.tabs.length) % state.tabs.length];
          if (next) {
            state = { ...state, activePath: next.path };
            render();
            emitChange();
            options.onSelect?.(next.path);
            const focusTarget = strip.querySelector(`[data-path="${CSS.escape(next.path)}"]`) as HTMLElement | null;
            focusTarget?.focus();
          }
        } else if (ev.key === 'Delete' || (ev.key === 'w' && (ev.ctrlKey || ev.metaKey))) {
          ev.preventDefault();
          void requestClose(tab.path);
        } else if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          select();
        }
      });

      // Drag-and-drop reorder.
      el.addEventListener('dragstart', ev => {
        dragPath = tab.path;
        el.classList.add('is-dragging');
        ev.dataTransfer?.setData('text/plain', tab.path);
        if (ev.dataTransfer) ev.dataTransfer.effectAllowed = 'move';
      });
      el.addEventListener('dragover', ev => {
        if (!dragPath || dragPath === tab.path) return;
        const fromTab = state.tabs.find(t => t.path === dragPath);
        if (fromTab && fromTab.pinned === tab.pinned) {
          ev.preventDefault();
          el.classList.add('is-drop-target');
        }
      });
      el.addEventListener('dragleave', () => {
        el.classList.remove('is-drop-target');
      });
      el.addEventListener('drop', ev => {
        ev.preventDefault();
        el.classList.remove('is-drop-target');
        if (!dragPath) return;
        const next = reorderTabInState(state, dragPath, tab.path);
        dragPath = null;
        if (next !== state) {
          state = next;
          render();
          emitChange();
        }
      });
      el.addEventListener('dragend', () => {
        dragPath = null;
        el.classList.remove('is-dragging');
        Array.from(strip.querySelectorAll('.is-drop-target')).forEach(item => {
          item.classList.remove('is-drop-target');
        });
      });

      strip.append(el);
    }
  }

  render();

  return {
    getState(): TabState {
      return {
        tabs: state.tabs.map(t => ({ ...t })),
        activePath: state.activePath,
        closedStack: [...state.closedStack],
        split: state.split,
      };
    },
    openTab(path: string, opts?: { title?: string; activate?: boolean; pinned?: boolean }) {
      state = openTabInState(state, path, opts);
      render();
      emitChange();
    },
    closeTab(path: string) {
      return requestClose(path);
    },
    /** Close tabs whose notes are gone, without asking. */
    removeTabs(matches: (path: string) => boolean) {
      for (const tab of state.tabs.filter(t => matches(t.path))) {
        state = closeTabInState(state, tab.path);
      }
      render();
      emitChange();
    },
    /** Highlight the tab of the note that is really open, or none. */
    setActive(path: string | null) {
      if (state.activePath === path) return;
      state = { ...state, activePath: state.tabs.some(t => t.path === path) ? path : null };
      render();
      emitChange();
    },
    togglePin(path: string) {
      state = togglePinInState(state, path);
      render();
      emitChange();
    },
    setDirty(path: string, dirty: boolean) {
      const next = setTabDirtyInState(state, path, dirty);
      if (next !== state) {
        state = next;
        render();
      }
    },
    renamePath(fromPath: string, toPath: string) {
      state = renameTabPathInState(state, fromPath, toPath);
      render();
      emitChange();
    },
    reopenClosed(): string | null {
      const res = reopenClosedInState(state);
      if (!res.path) return null;
      state = res.state;
      render();
      emitChange();
      options.onSelect?.(res.path);
      return res.path;
    },
    restore(raw: string | PersistedTabState) {
      state = restoreTabState(raw);
      render();
    },
    serialize(): PersistedTabState {
      return serializeTabState(state);
    },
    destroy() {
      container.replaceChildren();
    },
  };
}
