/**
 * Offline-safe CodeMirror 6 autocomplete sources for `[[wikilinks]]` and `#tags`.
 *
 * Driven by pluggable callbacks (`getNotes`, `getTags`) so editor tests and
 * offline vaults stay fast and decoupled from IPC.
 */

import type { Completion, CompletionContext, CompletionResult, CompletionSource } from '@codemirror/autocomplete';

export interface NoteCompletionItem {
  /** Vault-relative note path, e.g. `notes/daily.md`. */
  path: string;
  /** Optional display title / basename without extension. */
  title?: string;
  /** Optional YAML aliases for fuzzy matching. */
  aliases?: string[];
}

export interface TagCompletionItem {
  /** Tag name without leading `#`, e.g. `project/pumice`. */
  tag: string;
  /** Optional note count shown as completion detail. */
  count?: number;
}

export interface WikilinkQueryMatch {
  /** Start offset inside `lineBeforeCursor` where query text begins (after `[[`). */
  queryStart: number;
  /** Current text typed after `[[` (or `![[`). */
  query: string;
  /** Whether the trigger was an embed (`![[`). */
  isEmbed: boolean;
}

export interface TagQueryMatch {
  /** Start offset inside `lineBeforeCursor` where `#` begins. */
  hashStart: number;
  /** Current text typed after `#`. */
  query: string;
}

const MARKDOWN_EXT_RE = /\.(?:markdown|mdown|mkd|md)$/i;

function stripMdExt(path: string): string {
  return path.replace(MARKDOWN_EXT_RE, '');
}

/**
 * Pure matcher for `[[` (or `![[`) wikilink completion queries.
 * Returns `null` when the cursor is not inside an open wikilink bracket.
 */
export function matchWikilinkQuery(lineBeforeCursor: string): WikilinkQueryMatch | null {
  const openIdx = lineBeforeCursor.lastIndexOf('[[');
  if (openIdx === -1) return null;
  const afterOpen = lineBeforeCursor.slice(openIdx + 2);
  // Already closed before cursor, or contains another bracket/newline.
  if (afterOpen.includes(']]') || afterOpen.includes('[') || afterOpen.includes('\n')) {
    return null;
  }
  // Ignore heading/block/alias suffixes inside the same link (`[[Note#...` or `[[Note|...`).
  if (afterOpen.includes('|') || afterOpen.includes('#')) {
    return null;
  }
  const isEmbed = openIdx > 0 && lineBeforeCursor[openIdx - 1] === '!';
  return {
    queryStart: openIdx + 2,
    query: afterOpen,
    isEmbed,
  };
}

/**
 * Pure matcher for inline `#tag` completion queries.
 * Avoids Markdown headings (`# `), URL fragments (`https://...#anchor`),
 * and mid-word `#`.
 */
export function matchTagQuery(lineBeforeCursor: string): TagQueryMatch | null {
  const match = /(^|[\s([{\u2014-])#([A-Za-z0-9_/-]*)$/.exec(lineBeforeCursor);
  if (!match) return null;
  const prefix = match[1];
  const query = match[2];
  const hashStart = lineBeforeCursor.length - query.length - 1;
  // Require non-heading context: if at start of line and query is empty, wait for at least 1 char
  // so typing `# Heading` doesn't immediately pop up tag autocomplete.
  if (prefix === '' && lineBeforeCursor.trimStart() === '#' && query === '') {
    return null;
  }
  // Skip bare hex-like tokens preceded by URLs or code backticks.
  const beforeHash = lineBeforeCursor.slice(0, hashStart);
  if (beforeHash.includes('://') && !/\s/.test(beforeHash.slice(beforeHash.lastIndexOf('://')))) {
    return null;
  }
  // Simple inline-code parity check: odd number of backticks before cursor means inside code span.
  let backticks = 0;
  for (let i = 0; i < beforeHash.length; i += 1) {
    if (beforeHash[i] === '`') backticks += 1;
  }
  if (backticks % 2 === 1) return null;

  return { hashStart, query };
}

/**
 * Build completion candidates for a wikilink query (also exported for unit tests).
 */
export function filterNoteCompletions(
  notes: NoteCompletionItem[],
  query: string,
  hasClosingBrackets = false,
): Completion[] {
  const needle = query.trim().toLowerCase();
  const options: Completion[] = [];

  for (const item of notes) {
    if (!item || typeof item.path !== 'string' || item.path.trim() === '') continue;
    const withoutExt = stripMdExt(item.path);
    const baseName = withoutExt.split('/').pop() || withoutExt;
    const label = item.title && item.title.trim() !== '' ? item.title.trim() : baseName;
    const aliases = Array.isArray(item.aliases) ? item.aliases.filter((a) => typeof a === 'string') : [];
    const haystack = [item.path, withoutExt, label, ...aliases].join(' ').toLowerCase();

    if (needle !== '' && !haystack.includes(needle)) continue;

    // Prefer shortest note path when unique? Keep full path without extension when in a subfolder
    // so autocomplete never creates ambiguous links.
    const insertTarget = withoutExt;
    const suffix = hasClosingBrackets ? '' : ']]';
    const boost =
      needle === ''
        ? 0
        : label.toLowerCase() === needle
          ? 20
          : label.toLowerCase().startsWith(needle)
            ? 10
            : baseName.toLowerCase().startsWith(needle)
              ? 8
              : 0;

    options.push({
      label,
      detail: item.path !== `${label}.md` ? item.path : undefined,
      type: 'text',
      apply: `${insertTarget}${suffix}`,
      boost,
    });
  }

  options.sort((a, b) => (b.boost ?? 0) - (a.boost ?? 0) || a.label.localeCompare(b.label));
  return options.slice(0, 50);
}

/**
 * Build completion candidates for a `#tag` query (also exported for unit tests).
 */
export function filterTagCompletions(tags: TagCompletionItem[], query: string): Completion[] {
  const needle = query.trim().replace(/^#/, '').toLowerCase();
  const seen = new Set<string>();
  const options: Completion[] = [];

  for (const item of tags) {
    const raw = typeof item === 'string' ? item : item?.tag;
    if (typeof raw !== 'string') continue;
    const tag = raw.trim().replace(/^#/, '');
    if (tag === '' || seen.has(tag.toLowerCase())) continue;
    seen.add(tag.toLowerCase());
    if (needle !== '' && !tag.toLowerCase().includes(needle)) continue;

    const count = typeof item === 'object' && typeof item?.count === 'number' ? item.count : undefined;
    const boost = tag.toLowerCase().startsWith(needle) ? 10 : 0;

    options.push({
      label: `#${tag}`,
      detail: count !== undefined ? String(count) : undefined,
      type: 'keyword',
      apply: `#${tag}`,
      boost,
    });
  }

  options.sort((a, b) => (b.boost ?? 0) - (a.boost ?? 0) || a.label.localeCompare(b.label));
  return options.slice(0, 50);
}

/**
 * CM6 completion source for `[[wikilinks]]` and `![[embeds]]`.
 */
export function createWikilinkCompletion(
  getNotes: () => NoteCompletionItem[],
): CompletionSource {
  return (context: CompletionContext): CompletionResult | null => {
    const line = context.state.doc.lineAt(context.pos);
    const before = line.text.slice(0, context.pos - line.from);
    const match = matchWikilinkQuery(before);
    if (!match) return null;

    const after = line.text.slice(context.pos - line.from);
    const hasClosingBrackets = after.startsWith(']]');
    const options = filterNoteCompletions(getNotes(), match.query, hasClosingBrackets);
    if (options.length === 0) return null;

    return {
      from: line.from + match.queryStart,
      to: context.pos,
      options,
      validFor: /^[^[\]|#\n]*$/,
    };
  };
}

/**
 * CM6 completion source for `#tags` (including nested `#parent/child`).
 */
export function createTagCompletion(
  getTags: () => TagCompletionItem[],
): CompletionSource {
  return (context: CompletionContext): CompletionResult | null => {
    const line = context.state.doc.lineAt(context.pos);
    const before = line.text.slice(0, context.pos - line.from);
    const match = matchTagQuery(before);
    if (!match) return null;
    if (match.query === '' && !context.explicit) {
      // Allow immediate popup when typing `#` after whitespace only if tags exist.
      const tags = getTags();
      if (tags.length === 0) return null;
    }

    const options = filterTagCompletions(getTags(), match.query);
    if (options.length === 0) return null;

    return {
      from: line.from + match.hashStart,
      to: context.pos,
      options,
      validFor: /^#[A-Za-z0-9_/-]*$/,
    };
  };
}
