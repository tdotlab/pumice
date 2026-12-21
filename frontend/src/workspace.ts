/**
 * Pumice desktop workspace orchestrator (Wave 2).
 *
 * Connects Track A (Rust 33 IPC commands + live watcher + recovery + config),
 * Track B (CodeMirror 6 Source/Live Preview + rich sanitized Markdown + embeds),
 * and Track C (Warm Tuff/Basalt theme, 3-pane shell, tabs, inspector, graph,
 * bookmarks/tags, Quick Switcher, Command Palette, Settings, Hotkeys).
 *
 * All filesystem work stays behind `api` (`VaultBridge`). `vault-ui.ts` stays
 * the single authority for note identity, version-checked saves, conflicts,
 * dirty tracking, and close-guard state.
 */

import type { DraftRecord, VaultBridge, NoteSummary, TagInfo, VaultGraphPayload } from './bridge';
import { createPumiceEditor, type PumiceEditor } from './editor';
import { enhanceRenderedMarkdown, renderMarkdown, TASK_TOGGLE_EVENT } from './markdown';
import { vaultImageSrc } from './asset-url';
import { createThemeController, nextThemeMode, type AppearanceSettings } from './theme';
import { createTabBar } from './tabs';
import {
  createModalManager,
  DEFAULT_HOTKEYS,
  eventToHotkey,
  normalizeHotkey,
  type HotkeyBinding,
  type PaletteCommand,
} from './modals';
import {
  applyFrontmatterToMarkdown,
  createInspectorPanel,
} from './inspector';
import { createGraphController, type GraphData } from './graph';
import {
  createBookmarksPane,
  createTagsPane,
  parseBookmarks,
  serializeBookmarks,
  toggleBookmark,
  type BookmarkItem,
} from './bookmarks';
import { displayPath } from './ui';

const DRAFT_DEBOUNCE_MS = 1200;
/** Longest stretch of steady typing that is not yet in the recovery draft. */
const DRAFT_MAX_WAIT_MS = 5000;
/** Default written by earlier builds; the core reads it as a literal name. */
const BROKEN_DAILY_FORMAT = '%Y-%m-%d';
const HOTKEYS_CONFIG = 'hotkeys.json';
const SETTINGS_CONFIG = 'settings.json';
const BOOKMARKS_CONFIG = 'bookmarks.json';
const WORKSPACE_CONFIG = 'workspace.json';

interface VaultPreferences {
  attachmentFolder: string;
  dailyNotesFolder: string;
  dailyNotesFormat: string;
  templatesFolder: string;
  updateLinksOnRename: boolean;
}

const DEFAULT_VAULT_PREFS: VaultPreferences = {
  attachmentFolder: 'attachments',
  dailyNotesFolder: 'Daily',
  dailyNotesFormat: 'YYYY-MM-DD',
  templatesFolder: 'Templates',
  updateLinksOnRename: true,
};

function toGraphData(payload: VaultGraphPayload): GraphData {
  return {
    nodes: (payload.nodes ?? []).map((n) => ({
      id: n.id,
      label: n.title || n.path || n.id,
      tags: n.tags ?? [],
      unresolved: n.exists === false,
    })),
    edges: (payload.edges ?? []).map((e) => ({
      source: e.source,
      target: e.target,
    })),
  };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function stripExt(path: string): string {
  return path.replace(/\.(md|markdown|mdown|mkd)$/i, '');
}

function sanitizeFileName(name: string): string {
  return name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').trim() || 'attachment.bin';
}

export interface WorkspaceOptions {
  document: Document;
  window: Window & typeof globalThis;
  api: VaultBridge;
  controller: ReturnType<typeof import('./vault-ui').createVaultController>;
}

export function createWorkspace({ document, window, api, controller }: WorkspaceOptions) {
  const q = <T extends HTMLElement = HTMLElement>(id: string) =>
    document.querySelector<T>(`[data-testid="${id}"]`);

  const sidebar = q('sidebar');
  const inspectorEl = q('right-inspector');
  const editorBody = q('editor-body');
  const textarea = q<HTMLTextAreaElement>('note-editor');
  const previewEl = q('note-preview');
  const tabBarHost = q('tab-bar');
  const tagsPaneHost = q('tags-pane');
  const bookmarksPaneHost = q('bookmarks-pane');
  const fileListEl = q('file-list');
  const searchFormEl = q('search-form');
  const searchInputEl = q<HTMLInputElement>('search-input');
  const breadcrumbsEl = q('note-breadcrumbs');
  const modalRoot = q('modal-root');
  const localGraphHost = q('local-graph-host');
  const inspectorEmptyHint = q('inspector-empty-hint');
  const statusCursor = q('status-cursor');
  const statusWords = q('status-words');
  const themeToggleBtn = q('theme-toggle-button');
  const collapseAllBtn = q<HTMLButtonElement>('collapse-all-button');
  const toggleSidebarBtn = q('rail-toggle-sidebar');
  const toggleInspectorBtn = q('toggle-inspector-button');
  const railSettingsBtn = q('rail-settings-button');
  const railGraphBtn = q('rail-graph-button');
  const viewLiveBtn = q<HTMLButtonElement>('view-live-button');
  const sidebarResizer = q('sidebar-resizer');
  const inspectorResizer = q('inspector-resizer');

  // Enable wikilink refactoring on rename/move in the real desktop workspace.
  controller.setUpdateLinks(true);

  let vaultPrefs: VaultPreferences = { ...DEFAULT_VAULT_PREFS };
  let hotkeys: HotkeyBinding[] = DEFAULT_HOTKEYS.map((b) => ({ ...b }));
  let bookmarks: BookmarkItem[] = [];
  let cachedTags: TagInfo[] = [];
  let cachedGraph: GraphData = { nodes: [], edges: [] };
  const embedCache = new Map<string, string>();
  let livePreviewActive = false;
  let syncingFromController = false;
  let draftTimer: ReturnType<typeof setTimeout> | null = null;
  let draftWaitingSince = 0;
  let settingsWriteTimer: ReturnType<typeof setTimeout> | null = null;
  let selfWriteIgnoreUntil = 0;
  let externalCheckTimer: ReturnType<typeof setTimeout> | null = null;
  // Config files that exist but could not be read: never write over them.
  const unreadableConfigs = new Set<string>();
  let watcherUnlisten: (() => void) | null = null;

  function writeConfig(name: string, data: unknown) {
    if (!controller.getVault() || !api.writeConfig) return;
    if (unreadableConfigs.has(name)) {
      controller.setStatus(`.pumice/${name} could not be read, so Pumice is not saving over it. Fix or remove it, then reopen the vault.`, 'warning');
      return;
    }
    void api.writeConfig(name, data);
  }

  function markSelfWrite(windowMs = 1500) {
    selfWriteIgnoreUntil = Math.max(selfWriteIgnoreUntil, Date.now() + windowMs);
  }

  function invalidateEmbedCache(targetPath?: string) {
    if (!targetPath) {
      embedCache.clear();
      return;
    }
    const norm = stripExt(targetPath).toLowerCase();
    for (const key of [...embedCache.keys()]) {
      if (key === targetPath || stripExt(key).toLowerCase() === norm || key.toLowerCase().includes(norm)) {
        embedCache.delete(key);
      }
    }
  }
  let activeSidebarPane: 'files' | 'search' | 'tags' | 'bookmarks' = 'files';
  let inspectorOpen = true;
  let sidebarOpen = true;
  let cmEditor: PumiceEditor | null = null;
  let cmHost: HTMLDivElement | null = null;

  // ---- Theme & appearance ---------------------------------------------------
  const theme = createThemeController({
    document,
    window,
    storage: (() => {
      try { return window.localStorage; } catch { return null; }
    })(),
    onChange(settings) {
      if (controller.getVault() && api.writeConfig) {
        if (settingsWriteTimer) clearTimeout(settingsWriteTimer);
        settingsWriteTimer = setTimeout(() => {
          settingsWriteTimer = null;
          writeConfig(SETTINGS_CONFIG, { appearance: theme.getSettings(), vaultPrefs });
        }, 250);
      }
      if (controller.getState().mode !== 'source') {
        controller.refreshPreview();
      }
    },
  });

  function updateThemeButtonTitle() {
    if (!themeToggleBtn) return;
    const mode = theme.getSettings().theme;
    themeToggleBtn.title = `Theme: ${mode} (click to cycle Warm Tuff / Basalt / System)`;
  }
  updateThemeButtonTitle();

  // ---- Modals ---------------------------------------------------------------
  const modals = modalRoot ? createModalManager(document, modalRoot) : null;

  // ---- Local Graph ----------------------------------------------------------
  const localGraph = localGraphHost
    ? createGraphController({
        document,
        container: localGraphHost,
        mode: 'local',
        data: cachedGraph,
        showControls: false,
        onSelectNode: (nodeId) => {
          const path = findNotePathForNode(nodeId);
          if (path) void controller.openNote(path);
        },
      })
    : null;

  function findNotePathForNode(nodeId: string): string | null {
    const files = (controller.getVault()?.files ?? []) as NoteSummary[];
    if (files.some((f) => f.path === nodeId)) return nodeId;
    const match = files.find((f) => stripExt(f.path).toLowerCase() === stripExt(nodeId).toLowerCase());
    return match?.path ?? null;
  }

  // ---- Tabs -----------------------------------------------------------------
  const tabBar = tabBarHost
    ? createTabBar({
        document,
        container: tabBarHost,
        beforeClose: async (tab) => {
          const path = tab.path;
          const active = controller.getActiveNote();
          if (active && active.path === path && controller.getState().dirty) {
            if (!modals) return false;
            return modals.openConfirmDialog({
              title: 'Close unsaved tab?',
              message: `“${displayPath(path)}” has unsaved changes. Close the tab and discard them?`,
              confirmLabel: 'Discard & close',
              cancelLabel: 'Keep open',
              danger: true,
            });
          }
          return true;
        },
        onSelect: (path) => {
          void openFromTab(path);
        },
        onClose: (path, nextActive) => {
          if (controller.getActiveNote()?.path === path) {
            // `beforeClose` already settled unsaved edits.
            void api.clearDraft?.(path);
            controller.closeNote();
          }
          void openFromTab(nextActive);
        },
        onNewTab: () => {
          controller.openPathDialog('create');
        },
        onToggleSplit: () => {
          const next = controller.getState().mode === 'split' ? 'source' : 'split';
          setWorkspaceMode(next);
        },
        onChange: () => {
          persistWorkspace();
        },
      })
    : null;

  /**
   * Show the note of the active tab. When the switch is refused (unsaved edits
   * kept, or the file is gone) the highlight goes back to the note that is
   * still in the editor, so typing never lands in another note than it seems.
   */
  async function openFromTab(path: string | null) {
    if (path !== null && controller.getActiveNote()?.path !== path) await controller.openNote(path);
    tabBar?.setActive(controller.getActiveNote()?.path ?? null);
  }

  function persistWorkspace() {
    if (tabBar) writeConfig(WORKSPACE_CONFIG, tabBar.serialize());
  }

  // ---- Tags & Bookmarks panes -----------------------------------------------
  const tagsPane = tagsPaneHost
    ? createTagsPane({
        document,
        container: tagsPaneHost,
        onSelectTag: (tag) => {
          switchSidebarPane('search');
          if (searchInputEl) {
            searchInputEl.value = `tag:${tag} `;
            void controller.search(searchInputEl.value);
          }
        },
      })
    : null;

  const bookmarksPane = bookmarksPaneHost
    ? createBookmarksPane({
        document,
        container: bookmarksPaneHost,
        onOpen: (item) => {
          if (item.kind === 'search' && item.query) {
            switchSidebarPane('search');
            if (searchInputEl) {
              searchInputEl.value = item.query;
              void controller.search(item.query);
            }
          } else if (item.path) {
            void controller.openNote(item.path);
          }
        },
        onChange: (next) => {
          bookmarks = next;
          writeConfig(BOOKMARKS_CONFIG, JSON.parse(serializeBookmarks(bookmarks)));
        },
      })
    : null;

  // ---- Inspector (Outline + Properties) -------------------------------------
  const inspector = inspectorEl
    ? createInspectorPanel({
        document,
        root: inspectorEl,
        initialTab: 'outline',
        onSelectHeading: (heading) => {
          if (cmEditor && cmHost && !cmHost.hidden) {
            cmEditor.focus();
            cmEditor.scrollToLine(heading.line);
          } else {
            controller.jumpToLine(heading.line, NaN, NaN);
          }
        },
        onPropertiesChange: (entries, unknownLines) => {
          const active = controller.getActiveNote();
          if (!active) return;
          const currentText = getCurrentText();
          const updated = applyFrontmatterToMarkdown(currentText, entries, unknownLines);
          if (updated !== currentText) {
            applyTextUpdate(updated, { preserveHistory: true, preserveSelection: true, fromProperties: true });
          }
        },
        onTabChange: (tab) => {
          if (tab === 'graph') void refreshGraph();
        },
      })
    : null;

  // ---- CodeMirror 6 editor mount --------------------------------------------
  function getCurrentText(): string {
    if (cmEditor && cmHost && !cmHost.hidden) return cmEditor.getText();
    return controller.getDraftText();
  }

  function applyTextUpdate(
    nextText: string,
    options: { preserveHistory?: boolean; preserveSelection?: boolean; fromProperties?: boolean } = {},
  ) {
    syncingFromController = true;
    try {
      if (cmEditor) cmEditor.setDocument(nextText, undefined, options);
      controller.setDraftText(nextText, { triggerInput: true });
    } finally {
      syncingFromController = false;
    }
    inspector?.setMarkdownForOutline(nextText);
    if (!options.fromProperties) inspector?.syncPropertiesFromMarkdown(nextText);
    scheduleDraftSave();
  }

  function mountCodeMirror() {
    if (!editorBody || !textarea || cmEditor) return;
    cmHost = document.createElement('div');
    cmHost.className = 'cm-editor-host';
    cmHost.dataset.testid = 'cm-editor-host';
    cmHost.hidden = true;
    textarea.insertAdjacentElement('afterend', cmHost);

    cmEditor = createPumiceEditor();
    cmEditor.mount(cmHost, {
      initialDoc: '',
      mode: 'source',
      onChange: (text) => {
        if (syncingFromController) return;
        controller.setDraftText(text, { triggerInput: true });
        inspector?.setMarkdownForOutline(text);
        inspector?.syncPropertiesFromMarkdown(text);
        scheduleDraftSave();
      },
      onStatsChange: (stats) => {
        if (statusCursor) {
          statusCursor.hidden = false;
          statusCursor.textContent = `Ln ${stats.line}, Col ${stats.col}`;
        }
        if (statusWords) {
          statusWords.hidden = false;
          const eol = cmEditor?.getLineEnding() ?? 'LF';
          statusWords.textContent = `${stats.words} ${stats.words === 1 ? 'word' : 'words'} · ${eol}`;
        }
      },
      onMixedLineEndings: () => {
        controller.showBanner(
          'This note has mixed line endings. Pumice keeps existing breaks intact while editing; save a copy if you need to normalize endings.',
          { saveCopy: true },
        );
      },
      getNotes: () =>
        ((controller.getVault()?.files ?? []) as NoteSummary[]).map((f) => ({
          path: f.path,
          title: stripExt(f.name || f.path),
        })),
      getTags: () =>
        cachedTags.map((t) => ({
          tag: t.tag,
          count: t.count,
        })),
      isResolved: (target) => Boolean(controller.resolveLinkTarget(target)),
      onOpenNote: (target) => {
        const resolved = controller.resolveLinkTarget(target);
        if (resolved) void controller.openNote(resolved);
        else controller.setStatus(`Linked note “${target}” was not found in this vault.`, 'warning');
      },
      onToggleTask: (line, checked) => {
        if (!cmEditor) return;
        cmEditor.toggleTaskAtLine(line, checked);
      },
      imageUrl: (src, notePath) =>
        vaultImageSrc(src, notePath ?? controller.getActiveNote()?.path ?? null),
      onDropOrPasteFiles: (files) => {
        void handleDroppedFiles(files);
      },
    });
  }

  function syncEditorVisibility() {
    if (!cmHost || !textarea) return;
    const hasNote = Boolean(controller.getActiveNote());
    const mode = controller.getState().mode;
    const showCodeEditor = hasNote && mode !== 'preview';
    cmHost.hidden = !showCodeEditor;
    // Keep textarea in the DOM for controller compatibility, visually hidden when CM6 is active.
    if (showCodeEditor) textarea.hidden = true;
    if (statusCursor) statusCursor.hidden = !hasNote;
    if (statusWords) statusWords.hidden = !hasNote;
    if (inspectorEmptyHint) inspectorEmptyHint.hidden = hasNote;
    if (viewLiveBtn) {
      viewLiveBtn.disabled = !hasNote;
      const isLive = hasNote && mode === 'source' && livePreviewActive;
      viewLiveBtn.setAttribute('aria-pressed', String(isLive));
      viewLiveBtn.classList.toggle('is-active', isLive);
    }
    const sourceBtn = q('view-source-button');
    if (sourceBtn && hasNote && mode === 'source' && livePreviewActive) {
      sourceBtn.setAttribute('aria-pressed', 'false');
      sourceBtn.classList.remove('is-active');
    }
  }

  function setWorkspaceMode(mode: 'source' | 'live' | 'split' | 'preview') {
    if (mode === 'live') {
      livePreviewActive = true;
      cmEditor?.setMode('live');
      controller.setMode('source');
    } else if (mode === 'source') {
      livePreviewActive = false;
      cmEditor?.setMode('source');
      controller.setMode('source');
    } else {
      livePreviewActive = false;
      cmEditor?.setMode('source');
      controller.setMode(mode);
    }
    syncEditorVisibility();
  }

  async function handleDroppedFiles(files: File[]) {
    if (!controller.getVault() || !api.saveAttachment || files.length === 0) return;
    const inserted: string[] = [];
    for (const file of files) {
      try {
        const buffer = await file.arrayBuffer();
        const bytes = Array.from(new Uint8Array(buffer));
        const safeName = sanitizeFileName(file.name || 'image.png');
        const saved = await api.saveAttachment(vaultPrefs.attachmentFolder, safeName, bytes);
        if (saved?.ok && saved.path) {
          inserted.push(`![[${saved.path}]]`);
          controller.setStatus(`Saved attachment ${displayPath(saved.path)}`, 'ready');
        } else {
          controller.setStatus(`Attachment refused: ${saved && 'error' in saved ? saved.error?.message ?? saved.error?.code : 'unsupported file'}`, 'warning');
        }
      } catch {
        controller.setStatus('Could not read dropped file.', 'error');
      }
    }
    if (inserted.length > 0 && cmEditor) {
      cmEditor.replaceSelection(inserted.join('\n'));
    }
  }

  // ---- Preview enhancements (KaTeX, Mermaid strict, hljs, embeds, tasks) ----
  controller.setPreviewHooks({
    onRendered: (container, notePath) => {
      void enhanceRenderedMarkdown(container, {
        theme: theme.getResolvedTheme(),
      });
      // Populate embed cache opportunistically when embeds appear.
      const embeds = Array.from(container.querySelectorAll('.md-embed-unresolved[data-embed-target]'));
      if (embeds.length > 0 && notePath) {
        for (const el of embeds) {
          const target = el.getAttribute('data-embed-target');
          if (!target || embedCache.has(target)) continue;
          const resolved = controller.resolveLinkTarget(target);
          if (resolved) {
            void api.readNote(resolved).then((res) => {
              if (res?.ok && res.note) {
                embedCache.set(target, res.note.content);
                if (controller.getActiveNote()?.path === notePath) controller.refreshPreview();
              }
            });
          }
        }
      }
    },
    isResolved: (target) => Boolean(controller.resolveLinkTarget(target)),
    resolveEmbed: (target) => embedCache.get(target) ?? null,
    onSaveCopy: () => saveAsCopy(),
  });

  // Reading view task checkbox toggle writes back exact source line.
  function handleTaskToggleEvent(ev: Event) {
    const detail = (ev as CustomEvent<{ path: string | null; line: number; checked: boolean }>).detail;
    if (!detail || !controller.getActiveNote()) return;
    if (cmEditor) {
      cmEditor.toggleTaskAtLine(detail.line, detail.checked);
    }
  }
  document.addEventListener(TASK_TOGGLE_EVENT, handleTaskToggleEvent);

  // ---- Save as copy (prevents stranding drafts on conflict/mixed EOL) --------
  async function saveAsCopy() {
    const active = controller.getActiveNote();
    if (!active || !controller.getVault()) return;
    const base = stripExt(active.path);
    const suggested = `${base} (copy).md`;
    const targetPath = modals
      ? await modals.openInputDialog({
          title: 'Save a copy',
          label: 'Vault-relative path for copy',
          initialValue: suggested,
          confirmLabel: 'Save copy',
        })
      : suggested;
    if (!targetPath) return;
    const text = getCurrentText();
    const res = await api.createNote(targetPath, text);
    if (res?.ok) {
      controller.setStatus(`Saved copy to ${displayPath(res.note.path)}`, 'ready');
      await controller.refreshFileList();
    } else {
      controller.setStatus(`Could not save copy: ${res && 'error' in res ? res.error?.message ?? res.error?.code : 'error'}`, 'error');
    }
  }

  // ---- Recovery draft journal -----------------------------------------------
  function cancelDraftSave() {
    if (draftTimer) clearTimeout(draftTimer);
    draftTimer = null;
    draftWaitingSince = 0;
  }

  function saveDraftNow() {
    const active = controller.getActiveNote();
    if (!active || !controller.getState().dirty) return;
    void api.saveDraft?.(active.path, getCurrentText(), active.version);
  }

  function scheduleDraftSave() {
    if (!api.saveDraft) return;
    const now = Date.now();
    if (draftTimer) clearTimeout(draftTimer);
    else draftWaitingSince = now;
    const wait = Math.min(DRAFT_DEBOUNCE_MS, draftWaitingSince + DRAFT_MAX_WAIT_MS - now);
    draftTimer = setTimeout(() => {
      cancelDraftSave();
      saveDraftNow();
    }, Math.max(0, wait));
  }

  /** Drafts are stored by note path, so they have to follow a rename. */
  async function moveDraft(from: string, to: string) {
    if (!api.loadDraft || !api.saveDraft) return;
    const found = await api.loadDraft(from);
    if (!found?.ok || !found.draft) return;
    const { content, baseVersion } = found.draft;
    const moved = await api.saveDraft(to, content, baseVersion);
    if (moved?.ok) await api.clearDraft?.(from);
  }

  async function checkRecoveryDraft(notePath: string, currentVersion: string) {
    if (!api.loadDraft || !modals) return;
    const res = await api.loadDraft(notePath);
    if (!res?.ok || !res.draft) return;
    const draft = res.draft;
    const isCurrent = () => controller.getActiveNote()?.path === notePath;
    if (!isCurrent()) return;
    if (draft.content === getCurrentText()) {
      void api.clearDraft?.(notePath);
      return;
    }
    const staleNote = draft.baseVersion && draft.baseVersion !== currentVersion
      ? ' (note changed on disk since the draft was saved)'
      : '';
    const restore = await modals.openConfirmDialog({
      title: 'Recover unsaved draft?',
      message: `Pumice found a crash-recovery draft for “${displayPath(notePath)}”${staleNote}. Restore it into the editor?`,
      confirmLabel: 'Restore draft',
      cancelLabel: 'Discard draft',
    });
    if (!restore) {
      void api.clearDraft?.(notePath);
    } else if (isCurrent()) {
      applyTextUpdate(draft.content, { preserveHistory: true });
      controller.setStatus(`Restored recovery draft for ${displayPath(notePath)}`, 'warning');
    }
  }

  /** A draft whose note is gone cannot be reached by opening it: offer a copy. */
  async function offerOrphanDrafts(drafts: DraftRecord[]) {
    if (!modals) return;
    for (const draft of drafts) {
      const name = stripExt(draft.path.slice(draft.path.lastIndexOf('/') + 1));
      const target = `${name} (recovered).md`;
      const accepted = await modals.openConfirmDialog({
        title: 'Recover draft of a missing note?',
        message: `“${displayPath(draft.path)}” is no longer in this vault, but unsaved text for it is. Save it as “${target}”?`,
        confirmLabel: 'Save as a note',
        cancelLabel: 'Discard draft',
      });
      if (accepted) {
        const created = await api.createNote(target, draft.content);
        if (!created?.ok) {
          controller.setStatus(`Could not save ${target}. The draft was kept.`, 'error');
          continue;
        }
        await controller.refreshFileList();
      }
      await api.clearDraft?.(draft.path);
    }
  }

  // ---- Vault metadata loaders -----------------------------------------------
  async function loadVaultConfigs() {
    const vault = controller.getVault();
    if (!vault || !api.readConfig) return;
    const [settingsRes, hotkeysRes, bookmarksRes, workspaceRes] = await Promise.all([
      api.readConfig(SETTINGS_CONFIG),
      api.readConfig(HOTKEYS_CONFIG),
      api.readConfig(BOOKMARKS_CONFIG),
      api.readConfig(WORKSPACE_CONFIG),
    ]);
    if (controller.getVault()?.root !== vault.root) return;
    for (const [name, res] of Object.entries({
      [SETTINGS_CONFIG]: settingsRes,
      [HOTKEYS_CONFIG]: hotkeysRes,
      [BOOKMARKS_CONFIG]: bookmarksRes,
      [WORKSPACE_CONFIG]: workspaceRes,
    })) {
      if (!res?.ok) unreadableConfigs.add(name);
    }
    if (settingsRes?.ok && settingsRes.data && typeof settingsRes.data === 'object') {
      const data = settingsRes.data as { appearance?: Partial<AppearanceSettings>; vaultPrefs?: Partial<VaultPreferences> };
      if (data.vaultPrefs) vaultPrefs = { ...DEFAULT_VAULT_PREFS, ...data.vaultPrefs };
      if (vaultPrefs.dailyNotesFormat === BROKEN_DAILY_FORMAT) {
        vaultPrefs.dailyNotesFormat = DEFAULT_VAULT_PREFS.dailyNotesFormat;
      }
      if (data.appearance) theme.update(data.appearance);
    }
    if (hotkeysRes?.ok && Array.isArray(hotkeysRes.data)) {
      hotkeys = hotkeysRes.data as HotkeyBinding[];
    }
    if (bookmarksRes?.ok && bookmarksRes.data) {
      bookmarks = parseBookmarks(JSON.stringify(bookmarksRes.data));
      bookmarksPane?.setBookmarks(bookmarks);
    }
    if (workspaceRes?.ok && workspaceRes.data && tabBar) {
      const files = new Set(((controller.getVault()?.files ?? []) as NoteSummary[]).map((f) => f.path));
      const raw = workspaceRes.data as { version?: number; tabs?: Array<{ path: string; pinned?: boolean }>; activePath?: string | null; split?: 'none' | 'horizontal' | 'vertical' };
      const prunedTabs = Array.isArray(raw.tabs) ? raw.tabs.filter((t) => t && files.has(t.path)) : [];
      const prunedActive = raw.activePath && files.has(raw.activePath) ? raw.activePath : prunedTabs[0]?.path ?? null;
      if (!controller.getActiveNote()) {
        tabBar.restore({ version: 1, tabs: prunedTabs, activePath: prunedActive, split: raw.split });
        await openFromTab(prunedActive);
      }
    }
    // Check for orphaned crash-recovery drafts and surface a clear status hint.
    if (api.listDrafts) {
      void api.listDrafts().then((res) => {
        if (res?.ok && Array.isArray(res.drafts) && res.drafts.length > 0) {
          const files = new Set(((controller.getVault()?.files ?? []) as NoteSummary[]).map((f) => f.path));
          const orphans = res.drafts.filter((draft) => !files.has(draft.path));
          const count = res.drafts.length - orphans.length;
          if (count > 0) {
            controller.setStatus(
              `${count} unsaved recovery ${count === 1 ? 'draft' : 'drafts'} available — open the note to restore.`,
              'warning',
            );
          }
          if (!modals?.isOpen()) void offerOrphanDrafts(orphans);
        }
      });
    }
  }

  async function refreshTags() {
    if (!controller.getVault() || !api.listTags) return;
    const res = await api.listTags();
    if (res?.ok && Array.isArray(res.tags)) {
      cachedTags = res.tags;
      tagsPane?.setTags(res.tags.map((t) => ({ tag: t.tag, count: t.count })));
    }
  }

  async function refreshGraph() {
    if (!controller.getVault() || !api.vaultGraph) return;
    const res = await api.vaultGraph({ includeUnresolved: true });
    if (res?.ok && res.graph) {
      cachedGraph = toGraphData(res.graph);
      localGraph?.setData(cachedGraph, controller.getActiveNote()?.path ?? null);
    }
  }

  function updateBreadcrumbs(notePath: string | null) {
    if (!breadcrumbsEl) return;
    breadcrumbsEl.replaceChildren();
    if (!notePath) return;
    const parts = notePath.split('/');
    parts.forEach((part, idx) => {
      if (idx > 0) {
        const sep = document.createElement('span');
        sep.className = 'breadcrumb-sep';
        sep.textContent = '/';
        breadcrumbsEl.append(sep);
      }
      const crumb = document.createElement('span');
      crumb.className = idx === parts.length - 1 ? 'breadcrumb-current' : 'breadcrumb-part';
      crumb.textContent = part;
      breadcrumbsEl.append(crumb);
    });
  }

  // ---- Sidebar rail switching & layout toggles ------------------------------
  function showActivePane() {
    const pane = activeSidebarPane;
    if (fileListEl) fileListEl.hidden = pane !== 'files' || !controller.getVault();
    if (searchFormEl) searchFormEl.hidden = pane !== 'search' || !controller.getVault();
    if (tagsPaneHost) tagsPaneHost.hidden = pane !== 'tags';
    if (bookmarksPaneHost) bookmarksPaneHost.hidden = pane !== 'bookmarks';
  }

  function switchSidebarPane(pane: 'files' | 'search' | 'tags' | 'bookmarks') {
    activeSidebarPane = pane;
    if (!sidebarOpen) setSidebarOpen(true);
    showActivePane();
    for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-rail-pane]'))) {
      const active = btn.dataset.railPane === pane;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
    if (pane === 'search') searchInputEl?.focus();
    if (pane === 'tags') void refreshTags();
  }

  function setSidebarOpen(open: boolean) {
    sidebarOpen = open;
    if (sidebar) sidebar.hidden = !open;
    if (sidebarResizer) sidebarResizer.hidden = !open;
    toggleSidebarBtn?.setAttribute('aria-pressed', String(open));
  }

  function setInspectorOpen(open: boolean) {
    inspectorOpen = open;
    if (inspectorEl) inspectorEl.hidden = !open;
    if (inspectorResizer) inspectorResizer.hidden = !open;
    toggleInspectorBtn?.setAttribute('aria-pressed', String(open));
  }

  // ---- Drag resizers --------------------------------------------------------
  function wireResizer(handle: HTMLElement | null, target: HTMLElement | null, side: 'left' | 'right') {
    if (!handle || !target) return;
    handle.addEventListener('pointerdown', (startEvent) => {
      startEvent.preventDefault();
      const startX = startEvent.clientX;
      const startWidth = target.getBoundingClientRect().width || 260;
      const onMove = (ev: PointerEvent) => {
        const delta = side === 'left' ? ev.clientX - startX : startX - ev.clientX;
        const clamped = Math.max(180, Math.min(520, Math.round(startWidth + delta)));
        target.style.width = `${clamped}px`;
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });
  }
  wireResizer(sidebarResizer, sidebar, 'left');
  wireResizer(inspectorResizer, inspectorEl, 'right');

  // ---- Global Graph modal ---------------------------------------------------
  function openGlobalGraph() {
    if (!controller.getVault()) return;
    void refreshGraph().then(() => {
      const overlay = document.createElement('div');
      overlay.className = 'modal-backdrop global-graph-backdrop';
      overlay.dataset.testid = 'global-graph-modal';
      const panel = document.createElement('div');
      panel.className = 'modal-panel global-graph-panel';
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-label', 'Vault graph');
      const header = document.createElement('div');
      header.className = 'global-graph-header';
      const title = document.createElement('h2');
      title.textContent = 'Vault graph';
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'button button-quiet';
      closeBtn.textContent = 'Close';
      const host = document.createElement('div');
      host.className = 'global-graph-host';
      header.append(title, closeBtn);
      panel.append(header, host);
      overlay.append(panel);
      document.body.append(overlay);

      const graph = createGraphController({
        document,
        container: host,
        mode: 'global',
        data: cachedGraph,
        activeNodeId: controller.getActiveNote()?.path ?? null,
        showControls: true,
        onSelectNode: (nodeId) => {
          const path = findNotePathForNode(nodeId);
          if (path) {
            cleanup();
            void controller.openNote(path);
          }
        },
      });
      const onKey = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape') cleanup();
      };
      function cleanup() {
        document.removeEventListener('keydown', onKey);
        graph.destroy();
        overlay.remove();
      }
      closeBtn.addEventListener('click', cleanup);
      overlay.addEventListener('click', (ev) => {
        if (ev.target === overlay) cleanup();
      });
      document.addEventListener('keydown', onKey);
    });
  }

  // ---- Daily note & Templates -----------------------------------------------
  async function openDailyNote() {
    if (!controller.getVault() || !api.ensureDailyNote) return;
    const res = await api.ensureDailyNote({
      folder: vaultPrefs.dailyNotesFolder,
      dateFormat: vaultPrefs.dailyNotesFormat,
    });
    if (res?.ok && res.daily?.path) {
      await controller.refreshFileList();
      await controller.openNote(res.daily.path);
      controller.setStatus(res.daily.created ? `Created daily note ${res.daily.path}` : `Opened daily note ${res.daily.path}`, 'ready');
    } else {
      controller.setStatus(`Could not open daily note: ${res && 'error' in res ? res.error?.message ?? res.error?.code : 'error'}`, 'error');
    }
  }

  async function insertTemplate() {
    if (!controller.getActiveNote()) {
      controller.setStatus('Open a note before inserting a template.', 'warning');
      return;
    }
    if (!controller.getVault() || !api.listTemplates || !api.readTemplate || !modals) return;
    const listed = await api.listTemplates(vaultPrefs.templatesFolder);
    if (!listed?.ok || listed.templates.length === 0) {
      controller.setStatus(`No templates found in ${vaultPrefs.templatesFolder}/.`, 'warning');
      return;
    }
    modals.openCommandPalette({
      commands: listed.templates.map((t) => ({
        id: `tpl:${t.path}`,
        label: stripExt(t.name || t.path),
        category: 'Insert template',
        run: () => {
          void api.readTemplate!({
            path: t.path,
            title: stripExt(controller.getActiveNote()?.name ?? 'Untitled'),
          }).then((res) => {
            if (res?.ok && cmEditor) {
              cmEditor.replaceSelection(res.content);
              controller.setStatus(`Inserted template ${t.name}`, 'ready');
            } else {
              controller.setStatus(`Could not load template ${t.name}.`, 'error');
            }
          });
        },
      })),
    });
  }

  // ---- Export HTML & Print/PDF ----------------------------------------------
  function exportHtml() {
    const active = controller.getActiveNote();
    if (!active) return;
    const body = renderMarkdown(getCurrentText(), {
      document,
      notePath: active.path,
      isResolved: (t) => Boolean(controller.resolveLinkTarget(t)),
    });
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(stripExt(active.name))}</title><style>body{max-width:70ch;margin:2rem auto;padding:0 1rem;font:16px/1.65 system-ui,sans-serif;color:#231f1b;background:#faf8f4}pre,code{font-family:ui-monospace,monospace}pre{background:#f0ece4;padding:12px;border-radius:6px;overflow:auto}table{border-collapse:collapse}th,td{border:1px solid #d8d0c4;padding:6px 10px}</style></head><body>${body}</body></html>`;
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${stripExt(active.name)}.html`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    controller.setStatus(`Exported ${stripExt(active.name)}.html`, 'ready');
  }

  // ---- Quick Switcher & Command Palette -------------------------------------
  function openQuickSwitcher() {
    if (!modals || !controller.getVault()) return;
    const open = (items: Array<{ path: string; title: string; aliases?: string[] }>) => {
      modals.openQuickSwitcher({
        items,
        onOpen: (path) => {
          void controller.openNote(path);
        },
        onCreate: (query) => {
          const name = query.trim();
          if (!name) return;
          const target = /\.(md|markdown|mdown|mkd)$/i.test(name) ? name : `${name}.md`;
          void controller.createNote(target);
        },
      });
    };
    const files = (controller.getVault()?.files ?? []) as NoteSummary[];
    const fallbackItems = files.map((f) => ({ path: f.path, title: stripExt(f.name || f.path) }));
    if (api.quickSearch) {
      // Seed Quick Switcher with alias-aware core index when available.
      void api.quickSearch('', 200).then((res) => {
        if (res?.ok && Array.isArray(res.hits) && res.hits.length > 0) {
          const byPath = new Map(fallbackItems.map((i) => [i.path, i]));
          for (const hit of res.hits) {
            byPath.set(hit.relativePath, {
              path: hit.relativePath,
              title: hit.title || stripExt(hit.relativePath),
              ...(hit.matchedAlias ? { aliases: [hit.matchedAlias] } : {}),
            });
          }
          open([...byPath.values()]);
        } else {
          open(fallbackItems);
        }
      });
    } else {
      open(fallbackItems);
    }
  }

  function toggleActiveBookmark() {
    const active = controller.getActiveNote();
    if (!active || !controller.getVault()) return;
    const res = toggleBookmark(bookmarks, {
      kind: 'note',
      path: active.path,
      title: stripExt(active.name),
    });
    bookmarks = res.bookmarks;
    bookmarksPane?.setBookmarks(bookmarks);
    writeConfig(BOOKMARKS_CONFIG, JSON.parse(serializeBookmarks(bookmarks)));
    controller.setStatus(res.added ? `Bookmarked ${displayPath(active.path)}` : `Removed bookmark for ${displayPath(active.path)}`, 'ready');
  }

  function openSettingsModal() {
    if (!modals) return;
    modals.openSettingsModal({
      settings: theme.getSettings(),
      onChange: (patch) => {
        theme.update(patch);
        updateThemeButtonTitle();
      },
      onReset: () => {
        theme.reset();
        updateThemeButtonTitle();
      },
      onOpenHotkeys: () => openHotkeysModal(),
    });
    // Offer read-only .obsidian/ hints import when a vault is open.
    if (controller.getVault() && api.readObsidianHints) {
      void api.readObsidianHints().then((res) => {
        if (!res?.ok || !res.hints?.present) return;
        const hints = res.hints;
        const panel = document.querySelector('[data-testid="settings-modal"]');
        if (!panel || panel.querySelector('.settings-import-hint')) return;
        const note = document.createElement('div');
        note.className = 'settings-import-hint';
        const p = document.createElement('p');
        p.textContent = 'Detected read-only .obsidian/ settings in this vault. Import folder defaults into Pumice (.obsidian/ is never modified)?';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'button button-quiet';
        btn.textContent = 'Import folder defaults';
        btn.addEventListener('click', () => {
          vaultPrefs = {
            ...vaultPrefs,
            attachmentFolder: hints.attachmentFolderPath ?? vaultPrefs.attachmentFolder,
            dailyNotesFolder: hints.dailyNotesFolder ?? vaultPrefs.dailyNotesFolder,
            dailyNotesFormat: hints.dailyNotesFormat ?? vaultPrefs.dailyNotesFormat,
            templatesFolder: hints.templatesFolder ?? vaultPrefs.templatesFolder,
          };
          writeConfig(SETTINGS_CONFIG, { appearance: theme.getSettings(), vaultPrefs });
          controller.setStatus('Imported folder defaults into .pumice/settings.json', 'ready');
          btn.disabled = true;
          btn.textContent = 'Imported';
        });
        note.append(p, btn);
        // Place inside the scrollable settings body ABOVE the modal footer.
        const body = panel.querySelector('.settings-body');
        const footer = panel.querySelector('.modal-footer');
        if (body) body.append(note);
        else if (footer) panel.insertBefore(note, footer);
        else panel.append(note);
      });
    }
  }

  function openHotkeysModal() {
    if (!modals) return;
    modals.openHotkeysModal({
      bindings: hotkeys,
      onSave: (next) => {
        hotkeys = next;
        writeConfig(HOTKEYS_CONFIG, hotkeys);
        controller.setStatus('Saved hotkey bindings', 'ready');
      },
      onReset: () => DEFAULT_HOTKEYS.map((b) => ({ ...b })),
    });
  }

  function buildCommands(): PaletteCommand[] {
    return [
      { id: 'quick-switcher', label: 'Quick switcher', category: 'Navigation', hotkey: 'Mod+O', icon: 'search', run: openQuickSwitcher },
      { id: 'new-note', label: 'New note', category: 'Vault', hotkey: 'Mod+N', icon: 'plus', run: () => controller.openPathDialog('create') },
      { id: 'new-folder', label: 'New folder', category: 'Vault', icon: 'folder-plus', run: () => controller.openPathDialog('create-folder') },
      { id: 'daily-note', label: "Open today's daily note", category: 'Vault', icon: 'calendar', run: () => void openDailyNote() },
      { id: 'insert-template', label: 'Insert template…', category: 'Vault', icon: 'template', run: () => void insertTemplate() },
      { id: 'rename-note', label: 'Rename active note…', category: 'Note', icon: 'edit', run: () => controller.openPathDialog('rename') },
      { id: 'move-note', label: 'Move active note…', category: 'Note', icon: 'files', run: () => controller.openPathDialog('move') },
      { id: 'delete-note', label: 'Move active note to Trash…', category: 'Note', icon: 'trash', run: () => void controller.deleteNote() },
      { id: 'save-note', label: 'Save active note', category: 'Editor', hotkey: 'Mod+S', icon: 'check', run: () => void controller.save() },
      { id: 'save-copy', label: 'Save a copy…', category: 'Editor', icon: 'copy', run: () => void saveAsCopy() },
      { id: 'find-in-note', label: 'Find in note', category: 'Editor', hotkey: 'Mod+F', icon: 'search', run: () => cmEditor?.openFind(false) },
      { id: 'replace-in-note', label: 'Find & replace in note', category: 'Editor', icon: 'search', run: () => cmEditor?.openFind(true) },
      { id: 'mode-source', label: 'View: Source editor', category: 'View', icon: 'source', run: () => setWorkspaceMode('source') },
      { id: 'mode-live', label: 'View: Live Preview', category: 'View', icon: 'live', run: () => setWorkspaceMode('live') },
      { id: 'mode-split', label: 'View: Split Source + Reading', category: 'View', icon: 'split-v', run: () => setWorkspaceMode('split') },
      { id: 'mode-reading', label: 'View: Reading preview', category: 'View', icon: 'reading', run: () => setWorkspaceMode('preview') },
      { id: 'search-vault', label: 'Search vault', category: 'Navigation', hotkey: 'Mod+Shift+F', icon: 'search', run: () => switchSidebarPane('search') },
      { id: 'toggle-bookmark', label: 'Toggle bookmark for active note', category: 'Bookmarks', icon: 'bookmark', run: toggleActiveBookmark },
      { id: 'open-graph', label: 'Open vault graph', category: 'View', icon: 'graph', run: openGlobalGraph },
      { id: 'toggle-sidebar', label: 'Toggle left sidebar', category: 'Workspace', hotkey: 'Mod+\\', icon: 'sidebar-left', run: () => setSidebarOpen(!sidebarOpen) },
      { id: 'toggle-inspector', label: 'Toggle right inspector', category: 'Workspace', icon: 'sidebar-right', run: () => setInspectorOpen(!inspectorOpen) },
      { id: 'cycle-theme', label: 'Cycle theme (Warm Tuff / Basalt / System)', category: 'Appearance', icon: 'sun', run: () => { theme.setTheme(nextThemeMode(theme.getSettings().theme)); updateThemeButtonTitle(); } },
      { id: 'reopen-tab', label: 'Reopen closed tab', category: 'Workspace', hotkey: 'Mod+Shift+T', icon: 'files', run: () => { const p = tabBar?.reopenClosed(); if (p) void controller.openNote(p); } },
      { id: 'export-html', label: 'Export active note as HTML', category: 'Export', icon: 'external', run: exportHtml },
      { id: 'print-pdf', label: 'Print / Save as PDF…', category: 'Export', icon: 'external', run: () => window.print() },
      { id: 'open-settings', label: 'Open settings', category: 'Workspace', hotkey: 'Mod+,', icon: 'settings', run: openSettingsModal },
      { id: 'open-hotkeys', label: 'Customize hotkeys', category: 'Workspace', icon: 'settings', run: openHotkeysModal },
    ];
  }

  function openCommandPalette() {
    if (!modals) return;
    modals.openCommandPalette({ commands: buildCommands() });
  }

  // ---- Global hotkeys -------------------------------------------------------
  function handleGlobalKeydown(ev: KeyboardEvent) {
    if (modals?.isOpen()) return;
    const pressed = eventToHotkey(ev);
    if (!pressed) return;
    const match = hotkeys.find((b) => normalizeHotkey(b.keys) === pressed);
    if (!match) return;
    if (match.id === 'quick-switcher') { ev.preventDefault(); openQuickSwitcher(); }
    else if (match.id === 'command-palette') { ev.preventDefault(); openCommandPalette(); }
    else if (match.id === 'new-note' && controller.getVault()) { ev.preventDefault(); controller.openPathDialog('create'); }
    else if (match.id === 'search-vault') { ev.preventDefault(); switchSidebarPane('search'); }
    else if (match.id === 'toggle-sidebar') { ev.preventDefault(); setSidebarOpen(!sidebarOpen); }
    else if (match.id === 'toggle-inspector') { ev.preventDefault(); setInspectorOpen(!inspectorOpen); }
    else if (match.id === 'toggle-view' && controller.getActiveNote()) {
      ev.preventDefault();
      const mode = controller.getState().mode;
      if (mode === 'source' && !livePreviewActive) setWorkspaceMode('live');
      else if (mode === 'source' && livePreviewActive) setWorkspaceMode('preview');
      else setWorkspaceMode('source');
    } else if (match.id === 'close-tab') {
      const active = controller.getActiveNote();
      if (active && tabBar) { ev.preventDefault(); tabBar.closeTab(active.path); }
    } else if (match.id === 'reopen-tab') {
      const path = tabBar?.reopenClosed();
      if (path) { ev.preventDefault(); void controller.openNote(path); }
    } else if (match.id === 'open-settings') { ev.preventDefault(); openSettingsModal(); }
  }
  document.addEventListener('keydown', handleGlobalKeydown);

  // ---- Wire DOM controls ----------------------------------------------------
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-rail-pane]'))) {
    btn.addEventListener('click', () => {
      const pane = btn.dataset.railPane as 'files' | 'search' | 'tags' | 'bookmarks';
      if (pane) switchSidebarPane(pane);
    });
  }
  toggleSidebarBtn?.addEventListener('click', () => setSidebarOpen(!sidebarOpen));
  toggleInspectorBtn?.addEventListener('click', () => setInspectorOpen(!inspectorOpen));
  railSettingsBtn?.addEventListener('click', openSettingsModal);
  railGraphBtn?.addEventListener('click', openGlobalGraph);
  themeToggleBtn?.addEventListener('click', () => {
    theme.setTheme(nextThemeMode(theme.getSettings().theme));
    updateThemeButtonTitle();
  });
  viewLiveBtn?.addEventListener('click', () => setWorkspaceMode('live'));
  // The controller handles this button too, but it knows nothing of Live mode.
  q('view-source-button')?.addEventListener('click', () => setWorkspaceMode('source'));
  collapseAllBtn?.addEventListener('click', () => {
    for (const toggle of Array.from(document.querySelectorAll<HTMLButtonElement>('button.folder-toggle'))) {
      if (toggle.getAttribute('aria-expanded') === 'true') toggle.click();
    }
  });

  /** Empty the visible editor once the controller has no open note. */
  function clearEditor() {
    if (controller.getActiveNote()) return;
    syncingFromController = true;
    try {
      cmEditor?.setNotePath(null);
      cmEditor?.setDocument('');
    } finally {
      syncingFromController = false;
    }
    updateBreadcrumbs(null);
    inspector?.setMarkdownForOutline('');
    inspector?.setPropertiesFromMarkdown('');
    syncEditorVisibility();
  }

  /** Drop the tabs of deleted notes and show whichever tab is left active. */
  function forgetNotes(matches: (path: string) => boolean) {
    tabBar?.removeTabs(matches);
    clearEditor();
    void openFromTab(tabBar?.getState().activePath ?? null);
  }

  // ---- Subscribe to vault-ui lifecycle events -------------------------------
  mountCodeMirror();

  const unsubscribe = controller.subscribe((ev) => {
    if (ev.type === 'vault-opened') {
      if (collapseAllBtn) collapseAllBtn.disabled = false;
      switchSidebarPane(activeSidebarPane);
      embedCache.clear();
      // Nothing of the previous vault may be shown in, or saved to, this one.
      cancelDraftSave();
      if (settingsWriteTimer) { clearTimeout(settingsWriteTimer); settingsWriteTimer = null; }
      unreadableConfigs.clear();
      vaultPrefs = { ...DEFAULT_VAULT_PREFS };
      hotkeys = DEFAULT_HOTKEYS.map((b) => ({ ...b }));
      bookmarks = [];
      bookmarksPane?.setBookmarks(bookmarks);
      tabBar?.restore({ version: 1, tabs: [], activePath: null });
      cachedTags = [];
      clearEditor();
      void loadVaultConfigs();
      void refreshTags();
      void refreshGraph();
      if (watcherUnlisten) { watcherUnlisten(); watcherUnlisten = null; }
      if (api.onVaultChanged) {
        void api.onVaultChanged((payload) => {
          if (payload.rescan) invalidateEmbedCache();
          else for (const p of payload.paths) invalidateEmbedCache(p);
          void controller.refreshFileList();
          void refreshTags();
          if (inspector?.getActiveTab() === 'graph') void refreshGraph();
          const active = controller.getActiveNote();
          if (!active || !(payload.rescan || payload.paths.includes(active.path))) return;
          // Pumice's own saves and renames echo here. Check a little later
          // instead of never: another program may have written as well.
          if (externalCheckTimer) clearTimeout(externalCheckTimer);
          externalCheckTimer = setTimeout(() => {
            externalCheckTimer = null;
            void controller.checkForExternalChange();
          }, Math.max(0, selfWriteIgnoreUntil - Date.now()));
        }).then((fn) => { watcherUnlisten = fn; });
      }
    } else if (ev.type === 'note-applied') {
      const note = ev.detail?.note;
      if (!note) return;
      syncingFromController = true;
      try {
        cmEditor?.setNotePath(note.path);
        cmEditor?.setDocument(note.content ?? '');
      } finally {
        syncingFromController = false;
      }
      tabBar?.openTab(note.path, { activate: true });
      updateBreadcrumbs(note.path);
      inspector?.setMarkdownForOutline(note.content ?? '');
      inspector?.setPropertiesFromMarkdown(note.content ?? '');
      localGraph?.setData(cachedGraph, note.path);
      syncEditorVisibility();
      void checkRecoveryDraft(note.path, note.version);
    } else if (ev.type === 'note-saved') {
      const note = ev.detail?.note;
      if (note) {
        markSelfWrite();
        invalidateEmbedCache(note.path);
        cancelDraftSave();
        // Text typed while the save was running is still only in the editor.
        const stillDirty = controller.getState().dirty;
        if (stillDirty) saveDraftNow();
        else void api.clearDraft?.(note.path);
        tabBar?.setDirty(note.path, stillDirty);
        void refreshTags();
        if (inspector?.getActiveTab() === 'graph') void refreshGraph();
      }
    } else if (ev.type === 'dirty-changed') {
      const { path, dirty } = ev.detail ?? {};
      if (path) tabBar?.setDirty(path, Boolean(dirty));
      if (!dirty) cancelDraftSave();
    } else if (ev.type === 'note-renamed') {
      const { from, to } = ev.detail ?? {};
      if (from && to) {
        markSelfWrite(2500);
        invalidateEmbedCache(from);
        invalidateEmbedCache(to);
        tabBar?.renamePath(from, to);
        void moveDraft(from, to).then(() => {
          if (controller.getActiveNote()?.path === to) saveDraftNow();
        });
        updateBreadcrumbs(controller.getActiveNote()?.path ?? null);
        cmEditor?.setNotePath(controller.getActiveNote()?.path ?? null);
        void refreshTags();
        void refreshGraph();
      }
    } else if (ev.type === 'folder-renamed') {
      const { from, to } = ev.detail ?? {};
      if (from && to) {
        markSelfWrite(2500);
        invalidateEmbedCache();
        const activeTabs = tabBar?.getState().tabs ?? [];
        for (const tab of activeTabs) {
          if (tab.path.startsWith(`${from}/`)) {
            tabBar?.renamePath(tab.path, `${to}${tab.path.slice(from.length)}`);
          }
        }
        void api.listDrafts?.().then(async (res) => {
          if (!res?.ok || !Array.isArray(res.drafts)) return;
          for (const draft of res.drafts) {
            if (draft.path.startsWith(`${from}/`)) await moveDraft(draft.path, `${to}${draft.path.slice(from.length)}`);
          }
        });
        updateBreadcrumbs(controller.getActiveNote()?.path ?? null);
        cmEditor?.setNotePath(controller.getActiveNote()?.path ?? null);
        void refreshTags();
        void refreshGraph();
      }
    } else if (ev.type === 'folder-deleted') {
      const { path } = ev.detail ?? {};
      if (path) {
        markSelfWrite(2000);
        invalidateEmbedCache();
        forgetNotes((notePath) => notePath.startsWith(`${path}/`));
        void refreshTags();
        void refreshGraph();
      }
    } else if (ev.type === 'note-deleted') {
      const { path } = ev.detail ?? {};
      if (path) {
        markSelfWrite(2000);
        invalidateEmbedCache(path);
        void api.clearDraft?.(path);
        forgetNotes((notePath) => notePath === path);
      }
      void refreshTags();
      void refreshGraph();
    } else if (ev.type === 'note-closed') {
      clearEditor();
    } else if (ev.type === 'mode-changed') {
      if (ev.detail?.mode !== 'source' && livePreviewActive) {
        livePreviewActive = false;
        cmEditor?.setMode('source');
      }
      syncEditorVisibility();
    } else if (ev.type === 'list-refreshed') {
      // Rendering the file list also unhides it, whichever pane is showing.
      showActivePane();
      if (activeSidebarPane === 'tags') void refreshTags();
    }
  });

  syncEditorVisibility();

  return {
    destroy() {
      unsubscribe();
      cancelDraftSave();
      if (externalCheckTimer) clearTimeout(externalCheckTimer);
      if (settingsWriteTimer) clearTimeout(settingsWriteTimer);
      if (watcherUnlisten) watcherUnlisten();
      document.removeEventListener('keydown', handleGlobalKeydown);
      document.removeEventListener(TASK_TOGGLE_EVENT, handleTaskToggleEvent);
      cmEditor?.destroy();
      theme.destroy();
      localGraph?.destroy();
      inspector?.destroy();
      tabBar?.destroy();
      modals?.close();
    },
    openCommandPalette,
    openQuickSwitcher,
    openSettingsModal,
    openGlobalGraph,
    setWorkspaceMode,
  };
}
