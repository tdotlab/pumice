export interface NoteSummary { path: string; name: string; size: number; mtimeMs: number; utf8: boolean | null }
export interface Note { path: string; name: string; content: string; version: string; size: number; mtimeMs: number }
export type NoteMetadata = Omit<Note, 'content'>;
export interface FolderEntry { path: string; name: string }
export interface Vault { name: string; root: string; files: NoteSummary[] }
export interface BridgeError { code: string; message: string; reason?: string | null; path?: string | null }
export type Result<T> = ({ ok: true } & T) | { ok: false; canceled?: boolean; error?: BridgeError };

/** Literal search request; mirrors the core `SearchQuery`. */
export interface SearchQuery { text: string; caseSensitive?: boolean; maxResults?: number | null }
/** One matching line; `start`/`end` are byte offsets into `line` (end exclusive). */
export interface SearchMatch { relativePath: string; lineNumber: number; line: string; start: number; end: number }
/** A wiki (`[[target]]`) or inline Markdown link found in a note. */
export interface NoteLink { kind: 'wiki' | 'markdown'; target: string; heading: string | null; text: string | null; line: number }
/** A note that links to the open note. */
export interface Backlink { relativePath: string; line: number; text: string | null }
export interface FrontmatterProperty { key: string; value: string }
/** Flat frontmatter subset parsed by the core; `bodyStart` is a byte offset. */
export interface Frontmatter { present: boolean; bodyStart: number; properties: FrontmatterProperty[]; tags: string[] }

export interface VaultBridge {
  openVault(): Promise<Result<{ vault: Vault }>>;
  listNotes(): Promise<Result<{ files: NoteSummary[] }>>;
  readNote(path: string): Promise<Result<{ note: Note }>>;
  writeNote(path: string, content: string, expectedVersion: string | null): Promise<Result<{ note: NoteMetadata }>>;
  statNote(path: string): Promise<Result<{ note: NoteMetadata | null }>>;
  createNote(path: string, content: string): Promise<Result<{ note: NoteMetadata }>>;
  renameNote(from: string, to: string): Promise<Result<{ note: NoteMetadata }>>;
  /** Moves a note to a folder that must already exist; the core never creates parents. */
  moveNote(from: string, to: string): Promise<Result<{ note: NoteMetadata }>>;
  deleteNote(path: string): Promise<Result<{ deleted?: boolean }>>;
  createFolder(path: string): Promise<Result<{ folder: FolderEntry }>>;
  renameFolder(from: string, to: string): Promise<Result<{ folder: FolderEntry }>>;
  deleteFolder(path: string, recursive: boolean): Promise<Result<{ deleted?: boolean; recursive?: boolean }>>;
  searchNotes(query: SearchQuery): Promise<Result<{ matches: SearchMatch[] }>>;
  noteLinks(path: string): Promise<Result<{ links: NoteLink[] }>>;
  noteBacklinks(path: string): Promise<Result<{ backlinks: Backlink[] }>>;
  noteFrontmatter(path: string): Promise<Result<{ frontmatter: Frontmatter }>>;
}
export type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

function bridgeError(error: unknown): BridgeError {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
    const e = error as { code: string; message?: string; reason?: string | null; path?: string | null };
    return { ...e, message: e.message ?? e.code };
  }
  return { code: 'BRIDGE_ERROR', message: error instanceof Error ? error.message : String(error) };
}

/** Only this adapter invokes native commands. Results are serializable envelopes. */
export function createBridge(invoke: Invoke): VaultBridge {
  async function call<T>(command: string, args?: Record<string, unknown>): Promise<Result<T>> {
    try { return await invoke<Result<T>>(command, args); }
    catch (error) { return { ok: false, error: bridgeError(error) }; }
  }
  return {
    openVault: () => call('vault_open'),
    listNotes: () => call('vault_list'),
    readNote: path => call('vault_read', { path }),
    writeNote: (path, content, expectedVersion) => call('vault_write', { path, content, expectedVersion }),
    statNote: path => call('vault_stat', { path }),
    createNote: (path, content) => call('vault_create', { path, content }),
    renameNote: (from, to) => call('vault_rename', { from, to }),
    moveNote: (from, to) => call('vault_move_note', { from, to }),
    deleteNote: path => call('vault_delete_note', { path }),
    createFolder: path => call('vault_create_folder', { path }),
    renameFolder: (from, to) => call('vault_rename_folder', { from, to }),
    deleteFolder: (path, recursive) => call('vault_delete_folder', { path, recursive }),
    searchNotes: query => call('vault_search', {
      query: {
        text: query?.text ?? '',
        caseSensitive: query?.caseSensitive === true,
        maxResults: query?.maxResults ?? null,
      },
    }),
    noteLinks: path => call('vault_links', { path }),
    noteBacklinks: path => call('vault_backlinks', { path }),
    noteFrontmatter: path => call('vault_frontmatter', { path }),
  };
}
