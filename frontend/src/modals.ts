/**
 * Accessible modal & dialog suite for Pumice:
 *  - Quick Switcher (Ctrl+O)
 *  - Command Palette (Ctrl+P)
 *  - Settings modal (Appearance / Warm Tuff & Basalt / Typography / Measure)
 *  - Hotkeys remapper with live conflict detection
 *  - Generic New / Rename / Confirm dialogs
 *
 * Zero external deps. Proper ARIA roles, Escape to close, focus restoration,
 * and keyboard-first listbox navigation.
 */

import { appendHighlightedText, fuzzyRank } from './fuzzy';
import { createIconElement, pumiceLogoSvg, type IconName } from './icons';
import {
  THEME_LABELS,
  type AppearanceSettings,
  type ProseFontFamily,
  type ThemeMode,
} from './theme';

/* -------------------------------------------------------------------------- */
/* Hotkey normalization & conflict detection (pure helpers)                   */
/* -------------------------------------------------------------------------- */

export interface HotkeyBinding {
  id: string;
  label: string;
  category?: string;
  keys: string;
}

export interface HotkeyConflict {
  normalizedKey: string;
  commandIds: string[];
}

/**
 * Canonical cross-platform hotkey string using `Mod` for Ctrl/Cmd.
 * Example: `"ctrl + shift + o"` -> `"Mod+Shift+O"`.
 */
export function normalizeHotkey(raw: string): string {
  if (!raw || typeof raw !== 'string') return '';
  const parts = raw
    .split('+')
    .map(p => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return '';

  const mods = new Set<string>();
  let key = '';

  for (const part of parts) {
    const low = part.toLowerCase();
    if (low === 'mod' || low === 'ctrl' || low === 'control' || low === 'cmd' || low === 'meta' || low === 'command') {
      mods.add('Mod');
    } else if (low === 'shift') {
      mods.add('Shift');
    } else if (low === 'alt' || low === 'option') {
      mods.add('Alt');
    } else {
      key = normalizeKeyName(part);
    }
  }

  if (!key) return '';
  const orderedMods = ['Mod', 'Alt', 'Shift'].filter(m => mods.has(m));
  return [...orderedMods, key].join('+');
}

function normalizeKeyName(part: string): string {
  if (part.length === 1) return part.toUpperCase();
  const low = part.toLowerCase();
  const aliases: Record<string, string> = {
    ' ': 'Space',
    spacebar: 'Space',
    esc: 'Escape',
    enter: 'Enter',
    return: 'Enter',
    tab: 'Tab',
    backspace: 'Backspace',
    del: 'Delete',
    arrowup: 'ArrowUp',
    arrowdown: 'ArrowDown',
    arrowleft: 'ArrowLeft',
    arrowright: 'ArrowRight',
  };
  return aliases[low] ?? part.charAt(0).toUpperCase() + part.slice(1);
}

export function eventToHotkey(ev: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>): string {
  if (!ev.key) return '';
  const ignored = ['Control', 'Meta', 'Alt', 'Shift'];
  if (ignored.includes(ev.key)) return '';
  const parts: string[] = [];
  if (ev.ctrlKey || ev.metaKey) parts.push('Mod');
  if (ev.altKey) parts.push('Alt');
  if (ev.shiftKey) parts.push('Shift');
  parts.push(ev.key === ' ' ? 'Space' : ev.key);
  return normalizeHotkey(parts.join('+'));
}

export function formatHotkey(normalized: string, isMac = false): string {
  const canonical = normalizeHotkey(normalized);
  if (!canonical) return '';
  return canonical
    .split('+')
    .map(part => {
      if (part === 'Mod') return isMac ? '⌘' : 'Ctrl';
      if (part === 'Alt') return isMac ? '⌥' : 'Alt';
      if (part === 'Shift') return isMac ? '⇧' : 'Shift';
      return part;
    })
    .join(isMac ? '' : '+');
}

export function detectHotkeyConflicts(bindings: HotkeyBinding[]): HotkeyConflict[] {
  const map = new Map<string, string[]>();
  for (const b of bindings) {
    const norm = normalizeHotkey(b.keys);
    if (!norm) continue;
    const list = map.get(norm) ?? [];
    list.push(b.id);
    map.set(norm, list);
  }
  const conflicts: HotkeyConflict[] = [];
  for (const [normalizedKey, commandIds] of map.entries()) {
    if (commandIds.length > 1) {
      conflicts.push({ normalizedKey, commandIds });
    }
  }
  return conflicts;
}

export const DEFAULT_HOTKEYS: HotkeyBinding[] = [
  { id: 'quick-switcher', label: 'Quick switcher', category: 'Navigation', keys: 'Mod+O' },
  { id: 'command-palette', label: 'Command palette', category: 'Navigation', keys: 'Mod+P' },
  { id: 'new-note', label: 'New note', category: 'Vault', keys: 'Mod+N' },
  { id: 'save-note', label: 'Save active note', category: 'Editor', keys: 'Mod+S' },
  { id: 'find-in-note', label: 'Find in note', category: 'Editor', keys: 'Mod+F' },
  { id: 'search-vault', label: 'Search vault', category: 'Navigation', keys: 'Mod+Shift+F' },
  { id: 'toggle-view', label: 'Cycle Editor / Reading view', category: 'Editor', keys: 'Mod+E' },
  { id: 'toggle-sidebar', label: 'Toggle left sidebar', category: 'Workspace', keys: 'Mod+\\' },
  { id: 'close-tab', label: 'Close active tab', category: 'Workspace', keys: 'Mod+W' },
  { id: 'reopen-tab', label: 'Reopen closed tab', category: 'Workspace', keys: 'Mod+Shift+T' },
  { id: 'open-settings', label: 'Open settings', category: 'Workspace', keys: 'Mod+,' },
];

/* -------------------------------------------------------------------------- */
/* Modal root & generic lifecycle                                             */
/* -------------------------------------------------------------------------- */

export interface QuickSwitchItem {
  path: string;
  title: string;
  aliases?: string[];
  recent?: boolean;
}

export interface PaletteCommand {
  id: string;
  label: string;
  category?: string;
  hotkey?: string;
  icon?: IconName;
  run: () => void;
}

export interface ModalManager {
  openQuickSwitcher(options: {
    items: QuickSwitchItem[];
    onOpen: (path: string, opts: { newTab: boolean }) => void;
    onCreate?: (query: string) => void;
  }): void;
  openCommandPalette(options: {
    commands: PaletteCommand[];
    recentIds?: string[];
    onRun?: (commandId: string) => void;
  }): void;
  openSettingsModal(options: {
    settings: AppearanceSettings;
    onChange: (patch: Partial<AppearanceSettings>) => void;
    onReset?: () => void;
    onOpenHotkeys?: () => void;
  }): void;
  openHotkeysModal(options: {
    bindings: HotkeyBinding[];
    onSave: (bindings: HotkeyBinding[]) => void;
    onReset?: () => HotkeyBinding[];
  }): void;
  openInputDialog(options: {
    title: string;
    label: string;
    initialValue?: string;
    placeholder?: string;
    helpText?: string;
    confirmLabel?: string;
    validate?: (value: string) => string | null;
  }): Promise<string | null>;
  openConfirmDialog(options: {
    title: string;
    message: string;
    confirmLabel?: string;
    cancelLabel?: string;
    danger?: boolean;
  }): Promise<boolean>;
  close(): void;
  isOpen(): boolean;
}

export function createModalManager(doc: Document, root: HTMLElement): ModalManager {
  let closeActive: (() => void) | null = null;
  let lastFocus: HTMLElement | null = null;

  function close() {
    if (closeActive) {
      const fn = closeActive;
      closeActive = null;
      fn();
    }
    root.replaceChildren();
    root.hidden = true;
    const restore = lastFocus;
    lastFocus = null;
    if (restore && typeof restore.focus === 'function' && doc.body.contains(restore)) {
      restore.focus();
    }
  }

  function mount(dialogClass: string, ariaLabel: string, build: (panel: HTMLElement, dismiss: () => void) => void) {
    close();
    lastFocus = doc.activeElement as HTMLElement | null;
    root.hidden = false;

    const backdrop = doc.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.dataset.testid = 'modal-backdrop';

    const panel = doc.createElement('div');
    panel.className = `modal-panel ${dialogClass}`;
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-label', ariaLabel);

    backdrop.addEventListener('mousedown', ev => {
      if (ev.target === backdrop) close();
    });

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        close();
      }
    };
    doc.addEventListener('keydown', onKeyDown, true);

    closeActive = () => {
      doc.removeEventListener('keydown', onKeyDown, true);
    };

    backdrop.append(panel);
    root.replaceChildren(backdrop);
    build(panel, close);
  }

  /* Quick Switcher (Ctrl+O) ------------------------------------------------ */
  function openQuickSwitcher(options: {
    items: QuickSwitchItem[];
    onOpen: (path: string, opts: { newTab: boolean }) => void;
    onCreate?: (query: string) => void;
  }) {
    mount('modal-picker', 'Quick switcher', (panel, dismiss) => {
      panel.dataset.testid = 'quick-switcher-modal';

      const inputRow = doc.createElement('div');
      inputRow.className = 'picker-input-row';
      inputRow.append(createIconElement(doc, 'search', { size: 16 }));

      const input = doc.createElement('input');
      input.type = 'text';
      input.className = 'picker-input';
      input.placeholder = 'Jump to a note…';
      input.setAttribute('role', 'combobox');
      input.setAttribute('aria-expanded', 'true');
      input.setAttribute('aria-autocomplete', 'list');
      input.setAttribute('aria-label', 'Find note');
      input.dataset.testid = 'quick-switcher-input';
      inputRow.append(input);

      const list = doc.createElement('ul');
      list.className = 'picker-list';
      list.setAttribute('role', 'listbox');
      list.dataset.testid = 'quick-switcher-list';

      const footer = doc.createElement('div');
      footer.className = 'picker-footer';
      footer.innerHTML = '<span><kbd>Enter</kbd> open</span><span><kbd>Ctrl+Enter</kbd> new tab</span><span><kbd>Shift+Enter</kbd> create</span>';

      panel.append(inputRow, list, footer);

      let results: Array<{ item: QuickSwitchItem; indices: number[]; matchedKey: string }> = [];
      let selected = 0;

      function render() {
        const query = input.value;
        const pool = query.trim() === ''
          ? [...options.items].sort((a, b) => Number(Boolean(b.recent)) - Number(Boolean(a.recent)) || a.title.localeCompare(b.title))
          : options.items;
        results = fuzzyRank(query, pool, item => [item.title, ...(item.aliases ?? []), item.path], 40);
        selected = Math.min(selected, Math.max(0, results.length - 1));

        list.replaceChildren();
        if (results.length === 0) {
          const empty = doc.createElement('li');
          empty.className = 'picker-empty';
          empty.textContent = query.trim()
            ? `No match. Press Shift+Enter to create "${query.trim()}".`
            : 'No notes in this vault yet.';
          list.append(empty);
          return;
        }

        results.forEach((res, idx) => {
          const li = doc.createElement('li');
          li.className = 'picker-row';
          li.setAttribute('role', 'option');
          li.setAttribute('aria-selected', String(idx === selected));
          if (idx === selected) li.classList.add('is-selected');

          const main = doc.createElement('span');
          main.className = 'picker-row-title';
          if (res.matchedKey === res.item.title) {
            appendHighlightedText(doc, main, res.item.title, res.indices);
          } else {
            main.textContent = res.item.title;
          }

          const sub = doc.createElement('span');
          sub.className = 'picker-row-meta';
          sub.textContent = res.item.path;

          li.append(main, sub);
          li.addEventListener('mousemove', () => {
            if (selected !== idx) {
              selected = idx;
              updateSelection();
            }
          });
          li.addEventListener('click', ev => {
            dismiss();
            options.onOpen(res.item.path, { newTab: ev.ctrlKey || ev.metaKey });
          });
          list.append(li);
        });
      }

      function updateSelection() {
        const rows = list.querySelectorAll('.picker-row');
        rows.forEach((el, idx) => {
          const isSel = idx === selected;
          el.classList.toggle('is-selected', isSel);
          el.setAttribute('aria-selected', String(isSel));
          if (isSel) (el as HTMLElement).scrollIntoView?.({ block: 'nearest' });
        });
      }

      input.addEventListener('input', () => {
        selected = 0;
        render();
      });

      input.addEventListener('keydown', ev => {
        if (ev.key === 'ArrowDown') {
          ev.preventDefault();
          if (results.length > 0) {
            selected = (selected + 1) % results.length;
            updateSelection();
          }
        } else if (ev.key === 'ArrowUp') {
          ev.preventDefault();
          if (results.length > 0) {
            selected = (selected - 1 + results.length) % results.length;
            updateSelection();
          }
        } else if (ev.key === 'Enter') {
          ev.preventDefault();
          if (ev.shiftKey && options.onCreate && input.value.trim()) {
            const q = input.value.trim();
            dismiss();
            options.onCreate(q);
            return;
          }
          const picked = results[selected];
          if (picked) {
            dismiss();
            options.onOpen(picked.item.path, { newTab: ev.ctrlKey || ev.metaKey });
          } else if (options.onCreate && input.value.trim()) {
            const q = input.value.trim();
            dismiss();
            options.onCreate(q);
          }
        }
      });

      render();
      input.focus();
    });
  }

  /* Command Palette (Ctrl+P) ----------------------------------------------- */
  function openCommandPalette(options: {
    commands: PaletteCommand[];
    recentIds?: string[];
    onRun?: (commandId: string) => void;
  }) {
    mount('modal-picker', 'Command palette', (panel, dismiss) => {
      panel.dataset.testid = 'command-palette-modal';

      const inputRow = doc.createElement('div');
      inputRow.className = 'picker-input-row';
      inputRow.append(createIconElement(doc, 'command', { size: 16 }));

      const input = doc.createElement('input');
      input.type = 'text';
      input.className = 'picker-input';
      input.placeholder = 'Run a command…';
      input.setAttribute('role', 'combobox');
      input.setAttribute('aria-expanded', 'true');
      input.setAttribute('aria-label', 'Command palette');
      input.dataset.testid = 'command-palette-input';
      inputRow.append(input);

      const list = doc.createElement('ul');
      list.className = 'picker-list';
      list.setAttribute('role', 'listbox');
      list.dataset.testid = 'command-palette-list';

      panel.append(inputRow, list);

      const recentRank = new Map((options.recentIds ?? []).map((id, i) => [id, i]));
      let results: Array<{ item: PaletteCommand; indices: number[]; matchedKey: string }> = [];
      let selected = 0;

      function render() {
        const query = input.value;
        const pool = query.trim() === ''
          ? [...options.commands].sort((a, b) => {
              const ra = recentRank.has(a.id) ? recentRank.get(a.id)! : 999;
              const rb = recentRank.has(b.id) ? recentRank.get(b.id)! : 999;
              return ra - rb || a.label.localeCompare(b.label);
            })
          : options.commands;

        results = fuzzyRank(query, pool, cmd => [cmd.label, cmd.category ?? ''], 50);
        selected = Math.min(selected, Math.max(0, results.length - 1));
        list.replaceChildren();

        if (results.length === 0) {
          const empty = doc.createElement('li');
          empty.className = 'picker-empty';
          empty.textContent = 'No matching commands.';
          list.append(empty);
          return;
        }

        results.forEach((res, idx) => {
          const li = doc.createElement('li');
          li.className = 'picker-row picker-cmd-row';
          li.setAttribute('role', 'option');
          li.setAttribute('aria-selected', String(idx === selected));
          if (idx === selected) li.classList.add('is-selected');

          if (res.item.icon) {
            li.append(createIconElement(doc, res.item.icon, { size: 15, className: 'picker-cmd-icon' }));
          }

          const titleWrap = doc.createElement('span');
          titleWrap.className = 'picker-row-title';
          if (res.matchedKey === res.item.label) {
            appendHighlightedText(doc, titleWrap, res.item.label, res.indices);
          } else {
            titleWrap.textContent = res.item.label;
          }
          li.append(titleWrap);

          if (res.item.category) {
            const cat = doc.createElement('span');
            cat.className = 'picker-row-meta picker-cmd-cat';
            cat.textContent = res.item.category;
            li.append(cat);
          }

          if (res.item.hotkey) {
            const kbd = doc.createElement('kbd');
            kbd.className = 'picker-hotkey';
            kbd.textContent = formatHotkey(res.item.hotkey);
            li.append(kbd);
          }

          li.addEventListener('mousemove', () => {
            if (selected !== idx) {
              selected = idx;
              updateSelection();
            }
          });
          li.addEventListener('click', () => {
            dismiss();
            options.onRun?.(res.item.id);
            res.item.run();
          });
          list.append(li);
        });
      }

      function updateSelection() {
        list.querySelectorAll('.picker-row').forEach((el, idx) => {
          const isSel = idx === selected;
          el.classList.toggle('is-selected', isSel);
          el.setAttribute('aria-selected', String(isSel));
        });
      }

      input.addEventListener('input', () => {
        selected = 0;
        render();
      });

      input.addEventListener('keydown', ev => {
        if (ev.key === 'ArrowDown' && results.length > 0) {
          ev.preventDefault();
          selected = (selected + 1) % results.length;
          updateSelection();
        } else if (ev.key === 'ArrowUp' && results.length > 0) {
          ev.preventDefault();
          selected = (selected - 1 + results.length) % results.length;
          updateSelection();
        } else if (ev.key === 'Enter' && results[selected]) {
          ev.preventDefault();
          const cmd = results[selected].item;
          dismiss();
          options.onRun?.(cmd.id);
          cmd.run();
        }
      });

      render();
      input.focus();
    });
  }

  /* Settings modal --------------------------------------------------------- */
  function openSettingsModal(options: {
    settings: AppearanceSettings;
    onChange: (patch: Partial<AppearanceSettings>) => void;
    onReset?: () => void;
    onOpenHotkeys?: () => void;
  }) {
    const state = { ...options.settings };

    mount('modal-settings', 'Settings', (panel, dismiss) => {
      panel.dataset.testid = 'settings-modal';

      const header = doc.createElement('header');
      header.className = 'modal-header';
      const titleGroup = doc.createElement('div');
      titleGroup.className = 'modal-brand-title';
      titleGroup.innerHTML = pumiceLogoSvg(22);
      const h2 = doc.createElement('h2');
      h2.textContent = 'Pumice Settings';
      titleGroup.append(h2);

      const closeBtn = doc.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'icon-btn';
      closeBtn.setAttribute('aria-label', 'Close settings');
      closeBtn.append(createIconElement(doc, 'close', { size: 16 }));
      closeBtn.addEventListener('click', dismiss);
      header.append(titleGroup, closeBtn);

      const body = doc.createElement('div');
      body.className = 'settings-body';

      // Theme selector
      const themeGroup = doc.createElement('div');
      themeGroup.className = 'settings-group';
      const themeLabel = doc.createElement('span');
      themeLabel.className = 'settings-label';
      themeLabel.textContent = 'Appearance';
      const themeHint = doc.createElement('span');
      themeHint.className = 'settings-hint';
      themeHint.textContent = 'Choose Warm Tuff light stone, Basalt dark slate, or follow your OS.';
      const themeSeg = doc.createElement('div');
      themeSeg.className = 'segmented-control';
      themeSeg.setAttribute('role', 'radiogroup');
      themeSeg.setAttribute('aria-label', 'Theme');

      const modes: Array<{ mode: ThemeMode; icon: IconName }> = [
        { mode: 'light', icon: 'sun' },
        { mode: 'dark', icon: 'moon' },
        { mode: 'system', icon: 'monitor' },
      ];
      for (const item of modes) {
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'segmented-btn';
        btn.setAttribute('role', 'radio');
        btn.setAttribute('aria-checked', String(state.theme === item.mode));
        btn.classList.toggle('is-active', state.theme === item.mode);
        btn.append(createIconElement(doc, item.icon, { size: 14 }), doc.createTextNode(THEME_LABELS[item.mode]));
        btn.addEventListener('click', () => {
          state.theme = item.mode;
          themeSeg.querySelectorAll('.segmented-btn').forEach((el, idx) => {
            const active = modes[idx].mode === item.mode;
            el.classList.toggle('is-active', active);
            el.setAttribute('aria-checked', String(active));
          });
          options.onChange({ theme: item.mode });
        });
        themeSeg.append(btn);
      }
      themeGroup.append(themeLabel, themeHint, themeSeg);

      // Font family
      const fontGroup = doc.createElement('div');
      fontGroup.className = 'settings-group';
      const fontLabel = doc.createElement('label');
      fontLabel.className = 'settings-label';
      fontLabel.textContent = 'Reading & editor typeface';
      const fontSelect = doc.createElement('select');
      fontSelect.className = 'settings-select';
      fontSelect.setAttribute('aria-label', 'Reading and editor typeface');
      for (const opt of [
        { value: 'sans', label: 'System Sans (default)' },
        { value: 'serif', label: 'Editorial Serif' },
        { value: 'mono', label: 'Technical Monospace' },
      ] as Array<{ value: ProseFontFamily; label: string }>) {
        const el = doc.createElement('option');
        el.value = opt.value;
        el.textContent = opt.label;
        if (state.fontFamily === opt.value) el.selected = true;
        fontSelect.append(el);
      }
      fontSelect.addEventListener('change', () => {
        state.fontFamily = fontSelect.value as ProseFontFamily;
        options.onChange({ fontFamily: state.fontFamily });
      });
      fontGroup.append(fontLabel, fontSelect);

      // Font size slider
      const sizeGroup = buildRangeRow(doc, 'Font size', `${state.fontSize}px`, 13, 22, 1, state.fontSize, v => {
        state.fontSize = v;
        options.onChange({ fontSize: v });
        return `${v}px`;
      });

      // Line height slider
      const lhGroup = buildRangeRow(doc, 'Line spacing', state.lineHeight.toFixed(2), 1.35, 2.0, 0.05, state.lineHeight, v => {
        state.lineHeight = v;
        options.onChange({ lineHeight: v });
        return v.toFixed(2);
      });

      // Full-width toggle
      const widthGroup = doc.createElement('div');
      widthGroup.className = 'settings-row';
      const widthCopy = doc.createElement('div');
      const widthTitle = doc.createElement('span');
      widthTitle.className = 'settings-label';
      widthTitle.textContent = 'Readable line measure';
      const widthHint = doc.createElement('span');
      widthHint.className = 'settings-hint';
      widthHint.textContent = 'Keep prose centered around 70 characters per line.';
      widthCopy.append(widthTitle, widthHint);
      const widthToggle = doc.createElement('input');
      widthToggle.type = 'checkbox';
      widthToggle.className = 'settings-checkbox';
      widthToggle.checked = !state.fullWidth;
      widthToggle.setAttribute('aria-label', 'Readable line measure');
      widthToggle.addEventListener('change', () => {
        state.fullWidth = !widthToggle.checked;
        options.onChange({ fullWidth: state.fullWidth });
      });
      widthGroup.append(widthCopy, widthToggle);

      body.append(themeGroup, fontGroup, sizeGroup, lhGroup, widthGroup);

      const footer = doc.createElement('footer');
      footer.className = 'modal-footer';
      if (options.onOpenHotkeys) {
        const hkBtn = doc.createElement('button');
        hkBtn.type = 'button';
        hkBtn.className = 'button button-quiet';
        hkBtn.append(createIconElement(doc, 'keyboard', { size: 14 }), doc.createTextNode('Hotkeys…'));
        hkBtn.addEventListener('click', () => options.onOpenHotkeys?.());
        footer.append(hkBtn);
      }
      if (options.onReset) {
        const resetBtn = doc.createElement('button');
        resetBtn.type = 'button';
        resetBtn.className = 'button button-quiet';
        resetBtn.textContent = 'Reset defaults';
        resetBtn.addEventListener('click', () => {
          options.onReset?.();
          dismiss();
        });
        footer.append(resetBtn);
      }
      const doneBtn = doc.createElement('button');
      doneBtn.type = 'button';
      doneBtn.className = 'button button-primary';
      doneBtn.textContent = 'Done';
      doneBtn.addEventListener('click', dismiss);
      footer.append(doneBtn);

      panel.append(header, body, footer);
      closeBtn.focus();
    });
  }

  /* Hotkeys remapper modal ------------------------------------------------- */
  function openHotkeysModal(options: {
    bindings: HotkeyBinding[];
    onSave: (bindings: HotkeyBinding[]) => void;
    onReset?: () => HotkeyBinding[];
  }) {
    let draft = options.bindings.map(b => ({ ...b }));
    let recordingId: string | null = null;

    mount('modal-settings', 'Keyboard shortcuts', (panel, dismiss) => {
      panel.dataset.testid = 'hotkeys-modal';

      const header = doc.createElement('header');
      header.className = 'modal-header';
      const h2 = doc.createElement('h2');
      h2.textContent = 'Keyboard shortcuts';
      const closeBtn = doc.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'icon-btn';
      closeBtn.setAttribute('aria-label', 'Close keyboard shortcuts');
      closeBtn.append(createIconElement(doc, 'close', { size: 16 }));
      closeBtn.addEventListener('click', dismiss);
      header.append(h2, closeBtn);

      const conflictBanner = doc.createElement('div');
      conflictBanner.className = 'hotkey-conflict-banner';
      conflictBanner.setAttribute('role', 'status');
      conflictBanner.hidden = true;

      const list = doc.createElement('div');
      list.className = 'hotkey-list';

      function renderRows() {
        const conflicts = detectHotkeyConflicts(draft);
        const conflictIds = new Set(conflicts.flatMap(c => c.commandIds));

        if (conflicts.length > 0) {
          conflictBanner.hidden = false;
          conflictBanner.textContent = `Shortcut conflict detected: ${conflicts.map(c => formatHotkey(c.normalizedKey)).join(', ')}.`;
        } else {
          conflictBanner.hidden = true;
        }

        list.replaceChildren();
        for (const item of draft) {
          const row = doc.createElement('div');
          row.className = 'hotkey-row';
          if (conflictIds.has(item.id)) row.classList.add('is-conflict');

          const info = doc.createElement('div');
          info.className = 'hotkey-info';
          const label = doc.createElement('span');
          label.className = 'hotkey-label';
          label.textContent = item.label;
          info.append(label);
          if (item.category) {
            const cat = doc.createElement('span');
            cat.className = 'hotkey-cat';
            cat.textContent = item.category;
            info.append(cat);
          }

          const recordBtn = doc.createElement('button');
          recordBtn.type = 'button';
          recordBtn.className = 'hotkey-capture-btn';
          recordBtn.dataset.commandId = item.id;
          recordBtn.textContent =
            recordingId === item.id ? 'Press keys…' : formatHotkey(item.keys) || 'Unbound';
          recordBtn.classList.toggle('is-recording', recordingId === item.id);
          recordBtn.addEventListener('click', () => {
            recordingId = recordingId === item.id ? null : item.id;
            renderRows();
          });
          recordBtn.addEventListener('keydown', ev => {
            if (recordingId !== item.id) return;
            ev.preventDefault();
            ev.stopPropagation();
            if (ev.key === 'Escape') {
              recordingId = null;
              renderRows();
              return;
            }
            if (ev.key === 'Backspace' || ev.key === 'Delete') {
              item.keys = '';
              recordingId = null;
              renderRows();
              return;
            }
            const combo = eventToHotkey(ev);
            if (!combo) return;
            item.keys = combo;
            recordingId = null;
            renderRows();
          });

          row.append(info, recordBtn);
          list.append(row);
        }
      }

      const footer = doc.createElement('footer');
      footer.className = 'modal-footer';
      if (options.onReset) {
        const resetBtn = doc.createElement('button');
        resetBtn.type = 'button';
        resetBtn.className = 'button button-quiet';
        resetBtn.textContent = 'Reset all';
        resetBtn.addEventListener('click', () => {
          draft = options.onReset!().map(b => ({ ...b }));
          recordingId = null;
          renderRows();
        });
        footer.append(resetBtn);
      }
      const cancelBtn = doc.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'button button-quiet';
      cancelBtn.textContent = 'Cancel';
      cancelBtn.addEventListener('click', dismiss);

      const saveBtn = doc.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'button button-primary';
      saveBtn.textContent = 'Save shortcuts';
      saveBtn.addEventListener('click', () => {
        options.onSave(draft);
        dismiss();
      });

      footer.append(cancelBtn, saveBtn);
      panel.append(header, conflictBanner, list, footer);
      renderRows();
      closeBtn.focus();
    });
  }

  /* Input dialog (New / Rename) -------------------------------------------- */
  function openInputDialog(options: {
    title: string;
    label: string;
    initialValue?: string;
    placeholder?: string;
    helpText?: string;
    confirmLabel?: string;
    validate?: (value: string) => string | null;
  }): Promise<string | null> {
    return new Promise(resolve => {
      let settled = false;
      const finish = (value: string | null) => {
        if (settled) return;
        settled = true;
        close();
        resolve(value);
      };

      mount('modal-dialog', options.title, panel => {
        const form = doc.createElement('form');
        form.className = 'modal-form';

        const h2 = doc.createElement('h2');
        h2.className = 'modal-title';
        h2.textContent = options.title;

        const label = doc.createElement('label');
        label.className = 'settings-label';
        label.textContent = options.label;

        const input = doc.createElement('input');
        input.type = 'text';
        input.className = 'note-path-input';
        input.value = options.initialValue ?? '';
        input.placeholder = options.placeholder ?? '';
        input.autocomplete = 'off';
        input.spellcheck = false;

        const err = doc.createElement('p');
        err.className = 'note-path-error';
        err.setAttribute('role', 'alert');
        err.hidden = true;

        form.append(h2, label, input);
        if (options.helpText) {
          const help = doc.createElement('p');
          help.className = 'note-path-help';
          help.textContent = options.helpText;
          form.append(help);
        }
        form.append(err);

        const actions = doc.createElement('div');
        actions.className = 'note-path-actions';
        const cancel = doc.createElement('button');
        cancel.type = 'button';
        cancel.className = 'button button-quiet';
        cancel.textContent = 'Cancel';
        cancel.addEventListener('click', () => finish(null));

        const submit = doc.createElement('button');
        submit.type = 'submit';
        submit.className = 'button button-primary';
        submit.textContent = options.confirmLabel ?? 'Save';

        actions.append(cancel, submit);
        form.append(actions);

        form.addEventListener('submit', ev => {
          ev.preventDefault();
          const val = input.value;
          const validationError = options.validate?.(val);
          if (validationError) {
            err.textContent = validationError;
            err.hidden = false;
            return;
          }
          finish(val);
        });

        panel.append(form);
        input.focus();
        input.select();
      });
    });
  }

  /* Confirm dialog --------------------------------------------------------- */
  function openConfirmDialog(options: {
    title: string;
    message: string;
    confirmLabel?: string;
    cancelLabel?: string;
    danger?: boolean;
  }): Promise<boolean> {
    return new Promise(resolve => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        close();
        resolve(ok);
      };

      mount('modal-dialog', options.title, panel => {
        const box = doc.createElement('div');
        box.className = 'modal-form';

        const h2 = doc.createElement('h2');
        h2.className = 'modal-title';
        h2.textContent = options.title;

        const msg = doc.createElement('p');
        msg.className = 'modal-message';
        msg.textContent = options.message;

        const actions = doc.createElement('div');
        actions.className = 'note-path-actions';
        const cancel = doc.createElement('button');
        cancel.type = 'button';
        cancel.className = 'button button-quiet';
        cancel.textContent = options.cancelLabel ?? 'Cancel';
        cancel.addEventListener('click', () => finish(false));

        const confirm = doc.createElement('button');
        confirm.type = 'button';
        confirm.className = options.danger ? 'button button-danger' : 'button button-primary';
        confirm.textContent = options.confirmLabel ?? 'Confirm';
        confirm.addEventListener('click', () => finish(true));

        actions.append(cancel, confirm);
        box.append(h2, msg, actions);
        panel.append(box);
        confirm.focus();
      });
    });
  }

  return {
    openQuickSwitcher,
    openCommandPalette,
    openSettingsModal,
    openHotkeysModal,
    openInputDialog,
    openConfirmDialog,
    close,
    isOpen: () => !root.hidden,
  };
}

function buildRangeRow(
  doc: Document,
  labelText: string,
  initialDisplay: string,
  min: number,
  max: number,
  step: number,
  initialValue: number,
  onChange: (value: number) => string,
): HTMLElement {
  const group = doc.createElement('div');
  group.className = 'settings-group';
  const top = doc.createElement('div');
  top.className = 'settings-range-header';
  const label = doc.createElement('label');
  label.className = 'settings-label';
  label.textContent = labelText;
  const readout = doc.createElement('span');
  readout.className = 'settings-readout';
  readout.textContent = initialDisplay;
  top.append(label, readout);

  const slider = doc.createElement('input');
  slider.type = 'range';
  slider.className = 'settings-range';
  slider.min = String(min);
  slider.max = String(max);
  slider.step = String(step);
  slider.value = String(initialValue);
  slider.setAttribute('aria-label', labelText);
  slider.addEventListener('input', () => {
    readout.textContent = onChange(Number(slider.value));
  });

  group.append(top, slider);
  return group;
}
