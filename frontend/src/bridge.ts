export interface NoteSummary {
  path: string;
  name: string;
  size: number;
  mtimeMs: number;
  utf8: boolean | null;
}

export interface Note {
  path: string;
  name: string;
  content: string;
  version: string;
  size: number;
  mtimeMs: number;
}

export type NoteMetadata = Omit<Note, 'content'>;
export interface FolderEntry { path: string; name: string }
export interface Vault { name: string; root: string; files: NoteSummary[]; warnings?: string[] }
export interface BridgeError { code: string; message: string; reason?: string | null; path?: string | null }
export type Result<T> = ({ ok: true } & T) | { ok: false; canceled?: boolean; error?: BridgeError };

/** Full-text search request; mirrors the core `SearchQuery`. */
export interface SearchQuery {
  text: string;
  caseSensitive?: boolean;
  regex?: boolean;
  pathFilter?: string | null;
  tagFilter?: string | null;
  maxResults?: number | null;
}

/** One matching line; `start`/`end` are byte offsets into `line` (end exclusive). */
export interface SearchMatch {
  relativePath: string;
  lineNumber: number;
  column?: number;
  line: string;
  snippet?: string;
  start: number;
  end: number;
}

/** A wiki (`[[target]]`), embed (`![[target]]`), or inline Markdown link found in a note. */
export interface NoteLink {
  kind: 'wiki' | 'markdown' | 'embed';
  target: string;
  heading: string | null;
  block?: string | null;
  text: string | null;
  embed?: boolean;
  line: number;
}

/** A note that links to the open note. */
export interface Backlink {
  relativePath: string;
  line: number;
  text: string | null;
  snippet?: string;
  embed?: boolean;
}

export interface FrontmatterProperty { key: string; value: string }

/** Frontmatter parsed by the core; `bodyStart` is a byte offset. */
export interface Frontmatter {
  present: boolean;
  bodyStart: number;
  raw?: string | null;
  properties: FrontmatterProperty[];
  tags: string[];
  aliases?: string[];
  structured?: Record<string, unknown> | null;
}

export interface TagInfo { tag: string; count: number; notes: string[] }
export interface OutlineHeading { level: number; text: string; slug: string; line: number }
export interface QuickSearchHit { relativePath: string; title: string; matchedAlias: string | null; score: number }

export interface GraphNodePayload {
  id: string;
  path: string;
  title: string;
  tags: string[];
  degree: number;
  exists: boolean;
}

export interface GraphEdgePayload {
  source: string;
  target: string;
  resolved: boolean;
  embed: boolean;
}

export interface VaultGraphPayload {
  nodes: GraphNodePayload[];
  edges: GraphEdgePayload[];
}

export interface ObsidianHints {
  present: boolean;
  attachmentFolderPath: string | null;
  dailyNotesFolder: string | null;
  dailyNotesFormat: string | null;
  templatesFolder: string | null;
}

export interface DraftRecord {
  path: string;
  content: string;
  baseVersion: string | null;
  savedAtMs: number;
}

export interface DailyNotePayload {
  path: string;
  created: boolean;
  note: Note;
}

export interface VaultChangedEvent {
  paths: string[];
  rescan: boolean;
}

export interface LinkRefactorStats {
  updatedNotes?: string[];
  updatedLinks?: number;
  /** Notes whose links could not be updated; the rename itself succeeded. */
  failedNotes?: string[];
}

export interface VaultBridge {
  openVault(): Promise<Result<{ vault: Vault }>>;
  closeVault?(): Promise<Result<{ closed: boolean }>>;
  listNotes(): Promise<Result<{ files: NoteSummary[]; warnings?: string[] }>>;
  readNote(path: string): Promise<Result<{ note: Note }>>;
  writeNote(path: string, content: string, expectedVersion: string | null): Promise<Result<{ note: NoteMetadata }>>;
  statNote(path: string): Promise<Result<{ note: NoteMetadata | null }>>;
  createNote(path: string, content: string): Promise<Result<{ note: NoteMetadata }>>;
  renameNote(from: string, to: string, options?: { updateLinks?: boolean }): Promise<Result<{ note: NoteMetadata } & LinkRefactorStats>>;
  /** Moves a note to a folder that must already exist; the core never creates parents. */
  moveNote(from: string, to: string, options?: { updateLinks?: boolean }): Promise<Result<{ note: NoteMetadata } & LinkRefactorStats>>;
  deleteNote(path: string): Promise<Result<{ deleted?: boolean; trashed?: boolean }>>;
  createFolder(path: string): Promise<Result<{ folder: FolderEntry }>>;
  renameFolder(from: string, to: string, options?: { updateLinks?: boolean }): Promise<Result<{ folder: FolderEntry } & LinkRefactorStats>>;
  deleteFolder(path: string, recursive: boolean): Promise<Result<{ deleted?: boolean; trashed?: boolean; recursive?: boolean }>>;
  searchNotes(query: SearchQuery): Promise<Result<{ matches: SearchMatch[] }>>;
  noteLinks(path: string): Promise<Result<{ links: NoteLink[] }>>;
  noteBacklinks(path: string): Promise<Result<{ backlinks: Backlink[] }>>;
  noteFrontmatter(path: string): Promise<Result<{ frontmatter: Frontmatter }>>;
  listTags?(): Promise<Result<{ tags: TagInfo[] }>>;
  noteOutline?(path: string): Promise<Result<{ headings: OutlineHeading[] }>>;
  quickSearch?(query: string, maxResults?: number): Promise<Result<{ hits: QuickSearchHit[] }>>;
  vaultGraph?(options?: { center?: string; depth?: number; includeUnresolved?: boolean }): Promise<Result<{ graph: VaultGraphPayload }>>;
  readConfig?(name: string): Promise<Result<{ name: string; data: unknown | null }>>;
  writeConfig?(name: string, data: unknown): Promise<Result<{ name: string }>>;
  readObsidianHints?(): Promise<Result<{ hints: ObsidianHints }>>;
  saveDraft?(path: string, content: string, baseVersion?: string | null): Promise<Result<{ draft: DraftRecord }>>;
  loadDraft?(path: string): Promise<Result<{ draft: DraftRecord | null }>>;
  clearDraft?(path: string): Promise<Result<{ cleared: boolean }>>;
  listDrafts?(): Promise<Result<{ drafts: DraftRecord[] }>>;
  saveAttachment?(folder: string, filename: string, data: number[]): Promise<Result<{ path: string }>>;
  ensureDailyNote?(options: {
    folder: string;
    dateFormat?: string;
    dateOverride?: string;
    templatePath?: string;
  }): Promise<Result<{ daily: DailyNotePayload }>>;
  listTemplates?(folder: string): Promise<Result<{ templates: NoteSummary[] }>>;
  readTemplate?(options: {
    path: string;
    title?: string;
    dateFormat?: string;
    timeFormat?: string;
  }): Promise<Result<{ content: string }>>;
  setDirty?(dirty: boolean): Promise<void>;
  onVaultChanged?(handler: (event: VaultChangedEvent) => void): Promise<() => void>;
}

export type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
export type Listen = <T>(event: string, handler: (event: { payload: T }) => void) => Promise<() => void>;

function bridgeError(error: unknown): BridgeError {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
    const e = error as { code: string; message?: string; reason?: string | null; path?: string | null };
    return { ...e, message: e.message ?? e.code };
  }
  return { code: 'BRIDGE_ERROR', message: error instanceof Error ? error.message : String(error) };
}

/** Only this adapter invokes native commands. Results are serializable envelopes. */
export function createBridge(invoke: Invoke, listen?: Listen): VaultBridge {
  async function call<T>(command: string, args?: Record<string, unknown>): Promise<Result<T>> {
    try { return await invoke<Result<T>>(command, args); }
    catch (error) { return { ok: false, error: bridgeError(error) }; }
  }
  return {
    openVault: () => call('vault_open'),
    closeVault: () => call('vault_close'),
    listNotes: () => call('vault_list'),
    readNote: path => call('vault_read', { path }),
    writeNote: (path, content, expectedVersion) => call('vault_write', { path, content, expectedVersion }),
    statNote: path => call('vault_stat', { path }),
    createNote: (path, content) => call('vault_create', { path, content }),
    renameNote: (from, to, options) =>
      call('vault_rename', options?.updateLinks !== undefined ? { from, to, updateLinks: options.updateLinks } : { from, to }),
    moveNote: (from, to, options) =>
      call('vault_move_note', options?.updateLinks !== undefined ? { from, to, updateLinks: options.updateLinks } : { from, to }),
    deleteNote: path => call('vault_delete_note', { path }),
    createFolder: path => call('vault_create_folder', { path }),
    renameFolder: (from, to, options) =>
      call('vault_rename_folder', options?.updateLinks !== undefined ? { from, to, updateLinks: options.updateLinks } : { from, to }),
    deleteFolder: (path, recursive) => call('vault_delete_folder', { path, recursive }),
    searchNotes: query => {
      const payload: Record<string, unknown> = {
        text: query?.text ?? '',
        caseSensitive: query?.caseSensitive === true,
        maxResults: query?.maxResults ?? null,
      };
      if (query?.regex === true) payload.regex = true;
      if (query?.pathFilter) payload.pathFilter = query.pathFilter;
      if (query?.tagFilter) payload.tagFilter = query.tagFilter;
      return call('vault_search', { query: payload });
    },
    noteLinks: path => call('vault_links', { path }),
    noteBacklinks: path => call('vault_backlinks', { path }),
    noteFrontmatter: path => call('vault_frontmatter', { path }),
    listTags: () => call('vault_list_tags'),
    noteOutline: path => call('vault_note_outline', { path }),
    quickSearch: (query, maxResults) =>
      call('vault_quick_search', maxResults !== undefined ? { query, maxResults } : { query }),
    vaultGraph: options => {
      const args: Record<string, unknown> = {};
      if (options?.center !== undefined) args.center = options.center;
      if (options?.depth !== undefined) args.depth = options.depth;
      if (options?.includeUnresolved !== undefined) args.includeUnresolved = options.includeUnresolved;
      return call('vault_graph', args);
    },
    readConfig: name => call('vault_read_config', { name }),
    writeConfig: (name, data) => call('vault_write_config', { name, data }),
    readObsidianHints: () => call('vault_read_obsidian_hints'),
    saveDraft: (path, content, baseVersion) =>
      call('vault_save_draft', baseVersion !== undefined ? { path, content, baseVersion } : { path, content }),
    loadDraft: path => call('vault_load_draft', { path }),
    clearDraft: path => call('vault_clear_draft', { path }),
    listDrafts: () => call('vault_list_drafts'),
    saveAttachment: (folder, filename, data) => call('vault_save_attachment', { folder, filename, data }),
    ensureDailyNote: options => call('vault_ensure_daily_note', { ...options }),
    listTemplates: folder => call('vault_list_templates', { folder }),
    readTemplate: options => call('vault_read_template', { ...options }),
    setDirty: async dirty => {
      try { await invoke('set_dirty', { dirty }); } catch { /* native guard remains fail-closed */ }
    },
    onVaultChanged: listen
      ? handler => listen<VaultChangedEvent>('pumice://vault-changed', event => handler(event.payload))
      : undefined,
  };
}
