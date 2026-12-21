/**
 * Rich, sanitised Markdown rendering for Pumice.
 *
 * Rendering is `marked` (CommonMark + GFM tables + strikethrough + custom
 * Pumice extensions) followed by strict `DOMPurify` sanitisation. Every string
 * that reaches the live DOM passes through DOMPurify first.
 *
 * Supported syntax:
 *  - CommonMark + GFM tables, strikethrough, autolinks
 *  - Wikilinks: `[[Note]]`, `[[Note#Heading]]`, `[[Note|Alias]]`, `[[Note#^block]]`
 *  - Embeds: `![[Note]]`, `![[Note#Heading]]`, `![[image.png|300]]` (with cycle/depth guard)
 *  - Callouts: `> [!note]`, `[!info]`, `[!tip]`, `[!success]`, `[!warning]`, `[!danger]`
 *    with optional foldable `+` / `-` rendered as `<details>` / `<summary>`
 *  - Interactive task checkboxes (`data-task-line` + click/keyboard toggle callback)
 *  - Highlights (`==text==`), comments (`%%...%%` stripped in reading view), footnotes (`[^id]`)
 *  - Fenced code blocks (`highlight.js` + language badge + copy button via enhancer)
 *  - Math (`$...$`, `$$...$$`) via lazy-loaded KaTeX (enhancer)
 *  - Mermaid (` ```mermaid `) via lazy-loaded Mermaid (`securityLevel: 'strict'`, enhancer)
 *
 * Security policy enforced on top of DOMPurify's allowlist:
 *  - No scripts, event handlers, frames, forms, inputs, raw SVGs, or embedded objects
 *  - Links keep only `http:`, `https:` and `mailto:` targets; every other scheme loses `href`
 *  - No navigation happens in this module: clicks emit CustomEvents / callbacks
 *  - Images must be vault-relative paths (note-relative `./` / `../` resolved safely)
 *  - Trusted callout SVG icons and code copy buttons are added in a post-sanitize DOM pass
 */

import { Marked } from 'marked';
import createDOMPurify from 'dompurify';
import { resolveNoteRelativePath } from './asset-url';

export const WIKI_LINK_EVENT = 'pumice:open-note';
export const EXTERNAL_LINK_EVENT = 'pumice:open-external';
export const TASK_TOGGLE_EVENT = 'pumice:toggle-task';

/** Notes above this many characters are not rendered; the pane says why. */
export const MAX_PREVIEW_CHARS = 200_000;

export const TOO_LARGE_NOTICE = 'This note is too large to preview (over 200,000 characters).';
export const EMPTY_NOTICE = 'This note is empty.';

export const DEFAULT_MAX_EMBED_DEPTH = 3;

const SAFE_LINK_SCHEMES = new Set(['http:', 'https:', 'mailto:']);
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico']);

const SANITIZE_CONFIG = {
  ADD_TAGS: ['mark', 'details', 'summary', 'section', 'sup', 'sub'],
  ADD_ATTR: [
    'role', 'tabindex', 'rel', 'decoding', 'open', 'width', 'height', 'id',
    'aria-checked', 'aria-label',
  ],
  FORBID_TAGS: [
    'style', 'form', 'input', 'button', 'select', 'option', 'textarea',
    'iframe', 'frame', 'frameset', 'object', 'embed', 'applet',
    'svg', 'math', 'dialog', 'template', 'link', 'meta', 'base', 'noscript',
  ],
  FORBID_ATTR: ['style', 'srcset', 'formaction', 'action', 'ping', 'background'],
  ALLOW_DATA_ATTR: true,
  KEEP_CONTENT: true,
};

const SVG_SANITIZE_CONFIG = {
  USE_PROFILES: { svg: true, svgFilters: false },
  FORBID_TAGS: ['script', 'foreignObject', 'iframe', 'object', 'embed', 'animate', 'set', 'style'],
  FORBID_ATTR: ['style', 'onclick', 'onload', 'onerror', 'onmouseover', 'onfocus'],
  ADD_ATTR: [
    'fill', 'stroke', 'stroke-width', 'stroke-dasharray', 'stroke-linecap', 'stroke-linejoin',
    'marker-end', 'marker-start', 'transform', 'text-anchor', 'dominant-baseline',
    'font-size', 'font-family', 'font-weight', 'opacity', 'fill-opacity', 'stroke-opacity',
    'rx', 'ry', 'd', 'points', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r',
    'width', 'height', 'viewBox', 'preserveAspectRatio', 'class', 'id', 'aria-roledescription',
  ],
};

const MATHML_SANITIZE_CONFIG = {
  ADD_TAGS: [
    'math', 'semantics', 'mrow', 'mi', 'mo', 'mn', 'msup', 'msub', 'msubsup',
    'mfrac', 'msqrt', 'mroot', 'mover', 'munder', 'munderover', 'mtable', 'mtr',
    'mtd', 'mtext', 'mspace', 'mstyle', 'mpadded', 'mphantom', 'menclose',
    'annotation', 'span',
  ],
  ADD_ATTR: [
    'class', 'aria-hidden', 'display', 'xmlns', 'encoding', 'mathvariant',
    'stretchy', 'fence', 'separator', 'lspace', 'rspace', 'accent', 'accentunder',
    'columnalign', 'rowspacing', 'columnspacing', 'linethickness', 'scriptlevel',
  ],
  FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed'],
  FORBID_ATTR: ['style', 'onclick', 'onload', 'onerror'],
};

const CALLOUT_ALIASES: Record<string, string> = {
  note: 'note',
  example: 'note',
  quote: 'note',
  info: 'info',
  abstract: 'info',
  summary: 'info',
  tldr: 'info',
  todo: 'info',
  tip: 'tip',
  hint: 'tip',
  important: 'tip',
  success: 'success',
  check: 'success',
  done: 'success',
  warning: 'warning',
  warn: 'warning',
  caution: 'warning',
  attention: 'warning',
  question: 'warning',
  faq: 'warning',
  danger: 'danger',
  error: 'danger',
  fail: 'danger',
  failure: 'danger',
  bug: 'danger',
};

// Original mineral-toned 1.75px stroke SVG icons (16x16 viewBox, stroke=currentColor).
const CALLOUT_ICON_PATHS: Record<string, string> = {
  note: '<path d="M4 3.5h8a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1Z"/><path d="M5.5 6.5h5M5.5 9h3.5"/>',
  info: '<circle cx="8" cy="8" r="5.5"/><path d="M8 7.25v3.5M8 5.1h.01"/>',
  tip: '<path d="M8 2.5a3.7 3.7 0 0 0-2.1 6.75c.4.3.6.75.6 1.25h3c0-.5.2-.95.6-1.25A3.7 3.7 0 0 0 8 2.5Z"/><path d="M6.5 12.5h3M7 14h2"/>',
  success: '<circle cx="8" cy="8" r="5.5"/><path d="m5.5 8.1 1.7 1.7 3.3-3.5"/>',
  warning: '<path d="M8 2.75 13.5 12.5h-11Z"/><path d="M8 6.5v3M8 11h.01"/>',
  danger: '<path d="m5.6 2.75 4.8 0 2.85 2.85v4.8l-2.85 2.85h-4.8L2.75 10.4V5.6Z"/><path d="m6.2 6.2 3.6 3.6M9.8 6.2l-3.6 3.6"/>',
};

export interface ParsedWikilink {
  rawTarget: string;
  note: string;
  heading: string | null;
  block: string | null;
  alias: string;
}

export interface RenderMarkdownOptions {
  document?: Document;
  notePath?: string | null;
  isResolved?: (target: string) => boolean;
  resolveEmbed?: (target: string, depth: number) => string | null | undefined;
  maxEmbedDepth?: number;
}

export interface EnhanceMarkdownOptions {
  theme?: 'light' | 'dark';
  enableHighlight?: boolean;
  enableMath?: boolean;
  enableMermaid?: boolean;
  copyToClipboard?: (text: string) => Promise<void> | void;
}

function escapeAttribute(value: any): string {
  const text = typeof value === 'string' ? value : '';
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** Lower-case URL scheme, `null` for scheme-less (relative) references. */
export function schemeOf(reference: any): string | null {
  const text = typeof reference === 'string' ? reference.trim() : '';
  const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(text);
  return match ? `${match[1].toLowerCase()}:` : null;
}

/**
 * A vault-relative asset path. Absolute (`/x`, `C:\x`), protocol-relative
 * (`//host/x`) and scheme-carrying (`https:`, `data:`, `file:`) references are
 * refused so the preview never reaches for anything outside the vault.
 */
export function isVaultRelativePath(reference: any): boolean {
  const text = typeof reference === 'string' ? reference.trim() : '';
  if (text === '') return false;
  if (
    text.startsWith('//') ||
    text.startsWith('/') ||
    text.startsWith('\\') ||
    /^[a-zA-Z]:/.test(text)
  ) {
    return false;
  }
  if (schemeOf(text)) return false;
  return true;
}

/**
 * Parse a wikilink inner payload (`Note#Heading|Alias`, `Note#^block`, `[[#H]]`).
 */
export function parseWikilinkInner(inner: string): ParsedWikilink | null {
  const bar = inner.indexOf('|');
  const rawTarget = (bar === -1 ? inner : inner.slice(0, bar)).trim();
  if (rawTarget === '') return null;
  const aliasPart = bar === -1 ? '' : inner.slice(bar + 1).trim();

  let note = rawTarget;
  let heading: string | null = null;
  let block: string | null = null;

  const hashIdx = rawTarget.indexOf('#');
  if (hashIdx !== -1) {
    note = rawTarget.slice(0, hashIdx).trim();
    const frag = rawTarget.slice(hashIdx + 1).trim();
    if (frag.startsWith('^')) {
      block = frag.slice(1).trim() || null;
    } else if (frag !== '') {
      heading = frag;
    }
  }

  const defaultAlias = rawTarget;
  return {
    rawTarget,
    note,
    heading,
    block,
    alias: aliasPart === '' ? defaultAlias : aliasPart,
  };
}

function isImageTarget(target: string): boolean {
  const clean = target.split('#')[0].trim();
  const dot = clean.lastIndexOf('.');
  if (dot === -1) return false;
  return IMAGE_EXTENSIONS.has(clean.slice(dot + 1).toLowerCase());
}

function parseImageSize(sizeSpec: string): { width?: number; height?: number } {
  const trimmed = sizeSpec.trim();
  const match = /^(\d{1,5})(?:x(\d{1,5}))?$/i.exec(trimmed);
  if (!match) return {};
  const width = Number(match[1]);
  const height = match[2] ? Number(match[2]) : undefined;
  const out: { width?: number; height?: number } = {};
  if (Number.isFinite(width) && width > 0 && width <= 10_000) out.width = width;
  if (height !== undefined && Number.isFinite(height) && height > 0 && height <= 10_000) {
    out.height = height;
  }
  return out;
}

/**
 * Strip `%%...%%` comments outside fenced code blocks and inline code spans,
 * preserving newlines so task line numbers stay exact.
 */
export function stripComments(markdown: string): string {
  const lines = markdown.split('\n');
  let inFence = false;
  let fenceChar = '';
  const processed: string[] = [];

  // Join lines outside fences only when searching for multi-line comments.
  let buffer: string[] = [];
  const flushBuffer = () => {
    if (buffer.length === 0) return;
    const chunk = buffer.join('\n');
    buffer = [];
    processed.push(stripCommentsInProse(chunk));
  };

  for (const line of lines) {
    const fence = /^\s*(```+|~~~+)/.exec(line);
    if (fence) {
      if (!inFence) {
        flushBuffer();
        inFence = true;
        fenceChar = fence[1][0];
        processed.push(line);
      } else if (fence[1][0] === fenceChar) {
        inFence = false;
        fenceChar = '';
        processed.push(line);
      } else {
        processed.push(line);
      }
      continue;
    }
    if (inFence) {
      processed.push(line);
    } else {
      buffer.push(line);
    }
  }
  flushBuffer();
  return processed.join('\n');
}

function stripCommentsInProse(text: string): string {
  let out = '';
  let i = 0;
  let inCode = false;
  let codeTicks = 0;

  while (i < text.length) {
    if (text[i] === '`') {
      let count = 0;
      while (i + count < text.length && text[i + count] === '`') count += 1;
      if (!inCode) {
        inCode = true;
        codeTicks = count;
      } else if (count === codeTicks) {
        inCode = false;
        codeTicks = 0;
      }
      out += text.slice(i, i + count);
      i += count;
      continue;
    }

    if (!inCode && text[i] === '%' && text[i + 1] === '%') {
      const end = text.indexOf('%%', i + 2);
      if (end !== -1) {
        const inner = text.slice(i + 2, end);
        // Keep newlines so source line numbers stay aligned.
        for (let j = 0; j < inner.length; j += 1) {
          if (inner[j] === '\n') out += '\n';
        }
        i = end + 2;
        continue;
      }
    }

    out += text[i];
    i += 1;
  }

  return out;
}

/**
 * Extract footnote definitions (`[^id]: text`) outside fenced code blocks,
 * keeping placeholder blank lines so source line numbers remain exact.
 */
function extractFootnoteDefinitions(markdown: string): {
  body: string;
  definitions: Map<string, string>;
} {
  const lines = markdown.split('\n');
  const definitions = new Map<string, string>();
  const out: string[] = [];
  let inFence = false;
  let fenceChar = '';
  let activeId: string | null = null;
  let activeLines: string[] = [];

  const flushDef = () => {
    if (activeId !== null) {
      definitions.set(activeId, activeLines.join('\n').trim());
      activeId = null;
      activeLines = [];
    }
  };

  for (const line of lines) {
    const fence = /^\s*(```+|~~~+)/.exec(line);
    if (fence) {
      flushDef();
      if (!inFence) {
        inFence = true;
        fenceChar = fence[1][0];
      } else if (fence[1][0] === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }

    const defMatch = /^\[\^([^\]\s]+)\]:\s*(.*)$/.exec(line);
    if (defMatch) {
      flushDef();
      activeId = defMatch[1];
      activeLines = [defMatch[2]];
      out.push('');
      continue;
    }

    if (activeId !== null) {
      if (line.startsWith('    ') || line.startsWith('\t')) {
        activeLines.push(line.replace(/^(?:    |\t)/, ''));
        out.push('');
        continue;
      }
      flushDef();
    }

    out.push(line);
  }
  flushDef();

  return { body: out.join('\n'), definitions };
}

interface TaskLineEntry {
  line: number;
  checked: boolean;
  text: string;
}

const TASK_LINE_RE = /^\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+\[([ xX])\](?:\s+|$)(.*)$/;

/**
 * Strip a leading YAML frontmatter block (`---` ... `---` or `...`) so Reading
 * view never renders raw YAML as `<hr>` + heading text. Returns the stripped
 * body and the 0-based line offset to add back to source line numbers.
 */
export function stripLeadingFrontmatter(markdown: string): { body: string; lineOffset: number } {
  const lines = markdown.split('\n');
  if ((lines[0] ?? '').trim() !== '---') return { body: markdown, lineOffset: 0 };
  for (let i = 1; i < lines.length; i += 1) {
    const marker = lines[i].trim();
    if (marker === '---' || marker === '...') {
      return {
        body: lines.slice(i + 1).join('\n'),
        lineOffset: i + 1,
      };
    }
  }
  return { body: markdown, lineOffset: 0 };
}

function indexTaskLines(markdown: string, lineOffset = 0): TaskLineEntry[] {
  const lines = markdown.split('\n');
  const entries: TaskLineEntry[] = [];
  let inFence = false;
  let fenceChar = '';

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const fence = /^\s*(```+|~~~+)/.exec(line);
    if (fence) {
      if (!inFence) {
        inFence = true;
        fenceChar = fence[1][0];
      } else if (fence[1][0] === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      continue;
    }
    if (inFence) continue;

    const match = TASK_LINE_RE.exec(line);
    if (match) {
      entries.push({
        line: lineOffset + i + 1,
        checked: match[1].toLowerCase() === 'x',
        text: match[2].trim(),
      });
    }
  }
  return entries;
}

/**
 * Source line of a rendered task item. The line scan also finds lines that
 * only look like tasks (indented code, footnotes), so skip ahead to the entry
 * with the same text. Without a match the checkbox stays read-only, because a
 * wrong line would change another task.
 */
function takeTaskLine(queue: TaskLineEntry[], item: any): number | null {
  const first = String(item.text ?? '').split('\n')[0].replace(/^\[[ xX]\]\s*/, '').trim();
  const index = queue.findIndex(
    (entry) => entry.checked === Boolean(item.checked) && entry.text === first,
  );
  if (index === -1) return null;
  const [entry] = queue.splice(0, index + 1).slice(-1);
  return entry.line;
}

interface RenderContext {
  document: Document;
  notePath: string | null;
  isResolved?: (target: string) => boolean;
  resolveEmbed?: (target: string, depth: number) => string | null | undefined;
  maxEmbedDepth: number;
  depth: number;
  visitedEmbeds: Set<string>;
  taskQueue: TaskLineEntry[];
  footnoteOrder: string[];
  footnoteIndex: Map<string, number>;
  footnoteDefs: Map<string, string>;
}

function buildMarkedInstance(ctx: RenderContext): Marked {
  const instance = new Marked({ gfm: true });

  const embedExtension = {
    name: 'embed',
    level: 'inline' as const,
    start(source: string) {
      return source.indexOf('![[');
    },
    tokenizer(source: string) {
      const match = /^!\[\[([^[\]\n]+?)\]\]/.exec(source);
      if (!match) return undefined;
      const parsed = parseWikilinkInner(match[1]);
      if (!parsed) return undefined;
      return {
        type: 'embed',
        raw: match[0],
        ...parsed,
        sizeSpec: match[1].includes('|') ? match[1].slice(match[1].indexOf('|') + 1).trim() : '',
      };
    },
    renderer(token: any) {
      const target: string = token.rawTarget;
      if (isImageTarget(target)) {
        const cleanPath = target.split('#')[0].trim();
        if (!isVaultRelativePath(cleanPath)) {
          return `<img src="${escapeAttribute(cleanPath)}" alt="${escapeAttribute(token.alias)}" class="md-embed-image">`;
        }
        const resolvedPath = ctx.notePath
          ? resolveNoteRelativePath(cleanPath, ctx.notePath) || cleanPath
          : cleanPath;
        const size = parseImageSize(token.sizeSpec || '');
        const attrs = [
          `src="${escapeAttribute(resolvedPath)}"`,
          `alt="${escapeAttribute(token.sizeSpec && !size.width ? token.sizeSpec : cleanPath)}"`,
          `class="md-embed-image"`,
          `data-embed-target="${escapeAttribute(target)}"`,
        ];
        if (size.width) attrs.push(`width="${size.width}"`);
        if (size.height) attrs.push(`height="${size.height}"`);
        return `<img ${attrs.join(' ')}>`;
      }

      // Note embed with cycle & max-depth guard.
      const key = target.toLowerCase();
      if (ctx.depth >= ctx.maxEmbedDepth || ctx.visitedEmbeds.has(key)) {
        return (
          `<div class="md-embed md-embed-cycle" data-embed-target="${escapeAttribute(target)}" data-embed-error="cycle">` +
          `<span class="md-embed-error-label">Embed cycle or depth limit reached: </span>` +
          `<a class="wiki-link" role="link" tabindex="0" data-wiki-target="${escapeAttribute(target)}" data-wikilink="${escapeAttribute(target)}">` +
          `${escapeHtml(token.alias)}</a></div>`
        );
      }

      let embeddedMd: string | null | undefined;
      if (ctx.resolveEmbed) {
        try {
          embeddedMd = ctx.resolveEmbed(target, ctx.depth + 1);
        } catch {
          embeddedMd = null;
        }
      }

      if (typeof embeddedMd === 'string') {
        const nextVisited = new Set(ctx.visitedEmbeds);
        nextVisited.add(key);
        const innerHtml = renderMarkdownInternal(embeddedMd, {
          document: ctx.document,
          notePath: target.includes('/') ? target : ctx.notePath,
          isResolved: ctx.isResolved,
          resolveEmbed: ctx.resolveEmbed,
          maxEmbedDepth: ctx.maxEmbedDepth,
          depth: ctx.depth + 1,
          visitedEmbeds: nextVisited,
        });
        return (
          `<div class="md-embed" data-embed-target="${escapeAttribute(target)}" data-embed-depth="${ctx.depth + 1}">` +
          `<div class="md-embed-title">` +
          `<a class="wiki-link" role="link" tabindex="0" data-wiki-target="${escapeAttribute(target)}" data-wikilink="${escapeAttribute(target)}">` +
          `${escapeHtml(token.alias)}</a></div>` +
          `<div class="md-embed-body">${innerHtml}</div></div>`
        );
      }

      return (
        `<div class="md-embed md-embed-unresolved" data-embed-target="${escapeAttribute(target)}">` +
        `<a class="wiki-link is-unresolved" role="link" tabindex="0" data-wiki-target="${escapeAttribute(target)}" data-wikilink="${escapeAttribute(target)}">` +
        `${escapeHtml(token.alias)}</a></div>`
      );
    },
  };

  const wikiLinkExtension = {
    name: 'wikiLink',
    level: 'inline' as const,
    start(source: string) {
      return source.indexOf('[[');
    },
    tokenizer(source: string) {
      const match = /^\[\[([^[\]\n]+?)\]\]/.exec(source);
      if (!match) return undefined;
      const parsed = parseWikilinkInner(match[1]);
      if (!parsed) return undefined;
      return {
        type: 'wikiLink',
        raw: match[0],
        ...parsed,
      };
    },
    renderer(token: any) {
      const target: string = token.rawTarget;
      let cls = 'wiki-link';
      if (ctx.isResolved) {
        cls += ctx.isResolved(target) ? ' is-resolved' : ' is-unresolved';
      }
      const attrs = [
        `class="${cls}"`,
        `role="link"`,
        `tabindex="0"`,
        `data-wiki-target="${escapeAttribute(target)}"`,
        `data-wikilink="${escapeAttribute(target)}"`,
      ];
      if (token.note) attrs.push(`data-wiki-note="${escapeAttribute(token.note)}"`);
      if (token.heading) attrs.push(`data-wiki-heading="${escapeAttribute(token.heading)}"`);
      if (token.block) attrs.push(`data-wiki-block="${escapeAttribute(token.block)}"`);
      return `<a ${attrs.join(' ')}>${escapeAttribute(token.alias)}</a>`;
    },
  };

  const highlightExtension = {
    name: 'highlight',
    level: 'inline' as const,
    start(source: string) {
      return source.indexOf('==');
    },
    tokenizer(source: string) {
      const match = /^==(?=\S)([^=\n]+?(?<=\S))==/.exec(source);
      if (!match) return undefined;
      return {
        type: 'highlight',
        raw: match[0],
        tokens: (this as any).lexer.inlineTokens(match[1]),
      };
    },
    renderer(token: any) {
      return `<mark class="md-highlight">${(this as any).parser.parseInline(token.tokens)}</mark>`;
    },
  };

  const footnoteRefExtension = {
    name: 'footnoteRef',
    level: 'inline' as const,
    start(source: string) {
      return source.indexOf('[^');
    },
    tokenizer(source: string) {
      const match = /^\[\^([^\]\s]+)\]/.exec(source);
      if (!match) return undefined;
      return {
        type: 'footnoteRef',
        raw: match[0],
        id: match[1],
      };
    },
    renderer(token: any) {
      const id: string = token.id;
      let num = ctx.footnoteIndex.get(id);
      if (num === undefined) {
        num = ctx.footnoteOrder.length + 1;
        ctx.footnoteIndex.set(id, num);
        ctx.footnoteOrder.push(id);
      }
      return (
        `<sup class="footnote-ref">` +
        `<a role="link" tabindex="0" data-footnote-ref="${escapeAttribute(id)}" id="fnref-${escapeAttribute(id)}">${num}</a>` +
        `</sup>`
      );
    },
  };

  const mathBlockExtension = {
    name: 'mathBlock',
    level: 'block' as const,
    start(source: string) {
      return source.indexOf('$$');
    },
    tokenizer(source: string) {
      const multi = /^\$\$([ \t]*)\n([\s\S]*?)\n\$\$(?:[ \t]*)(?:\n|$)/.exec(source);
      if (multi) {
        return { type: 'mathBlock', raw: multi[0], tex: multi[2].trim() };
      }
      const single = /^\$\$([^$\n]+?)\$\$(?:[ \t]*)(?:\n|$)/.exec(source);
      if (single) {
        return { type: 'mathBlock', raw: single[0], tex: single[1].trim() };
      }
      return undefined;
    },
    renderer(token: any) {
      const tex: string = token.tex;
      return `<div class="math-block" data-math="${escapeAttribute(tex)}" data-math-display="true">${escapeHtml(tex)}</div>\n`;
    },
  };

  const mathInlineExtension = {
    name: 'mathInline',
    level: 'inline' as const,
    start(source: string) {
      return source.indexOf('$');
    },
    tokenizer(source: string) {
      if (source.startsWith('$$')) return undefined;
      const match = /^\$(?!\s)((?:\\\$|[^$\n])+?)(?<!\s)\$(?!\d)/.exec(source);
      if (!match) return undefined;
      return { type: 'mathInline', raw: match[0], tex: match[1] };
    },
    renderer(token: any) {
      const tex: string = token.tex;
      return `<span class="math-inline" data-math="${escapeAttribute(tex)}">${escapeHtml(tex)}</span>`;
    },
  };

  const calloutExtension = {
    name: 'callout',
    level: 'block' as const,
    start(source: string) {
      const idx = source.search(/^>[ \t]*\[!/m);
      return idx === -1 ? undefined : idx;
    },
    tokenizer(source: string) {
      const match = /^(?:>[ \t]*\[!([A-Za-z-]+)\]([+-]?)(?:[ \t]+([^\n]*))?(?:\n|$)((?:>[^\n]*(?:\n|$))*))/.exec(source);
      if (!match) return undefined;
      const rawType = match[1].toLowerCase();
      const fold = match[2] || '';
      const customTitle = (match[3] || '').trim();
      const rawBody = (match[4] || '')
        .split('\n')
        .map((line) => line.replace(/^>[ \t]?/, ''))
        .join('\n');
      return {
        type: 'callout',
        raw: match[0],
        calloutType: CALLOUT_ALIASES[rawType] ?? 'note',
        rawType,
        fold,
        title: customTitle !== '' ? customTitle : rawType.charAt(0).toUpperCase() + rawType.slice(1),
        tokens: (this as any).lexer.blockTokens(rawBody),
      };
    },
    renderer(token: any) {
      const type: string = token.calloutType;
      const body = (this as any).parser.parse(token.tokens);
      const titleHtml =
        `<span class="callout-icon" data-callout-icon="${escapeAttribute(type)}" aria-hidden="true"></span>` +
        `<span class="callout-title-text">${escapeHtml(token.title)}</span>`;

      if (token.fold === '+' || token.fold === '-') {
        const openAttr = token.fold === '+' ? ' open' : '';
        return (
          `<details class="callout callout-${escapeAttribute(type)}" data-callout="${escapeAttribute(type)}"${openAttr}>` +
          `<summary class="callout-title">${titleHtml}</summary>` +
          `<div class="callout-body">${body}</div>` +
          `</details>\n`
        );
      }
      return (
        `<div class="callout callout-${escapeAttribute(type)}" data-callout="${escapeAttribute(type)}">` +
        `<div class="callout-title">${titleHtml}</div>` +
        `<div class="callout-body">${body}</div>` +
        `</div>\n`
      );
    },
  };

  instance.use({
    extensions: [
      calloutExtension,
      mathBlockExtension,
      embedExtension,
      wikiLinkExtension,
      highlightExtension,
      footnoteRefExtension,
      mathInlineExtension,
    ],
    renderer: {
      code({ text, lang }: { text: string; lang?: string }) {
        const language = (lang || '').trim().split(/\s+/)[0];
        if (language.toLowerCase() === 'mermaid') {
          return `<pre class="mermaid-source" data-mermaid="true"><code class="language-mermaid">${escapeHtml(text)}</code></pre>\n`;
        }
        const cls = language ? ` class="language-${escapeAttribute(language)}"` : '';
        return `<pre><code${cls}>${escapeHtml(text)}</code></pre>\n`;
      },
      listitem(item: any) {
        if (item.task) {
          const line = takeTaskLine(ctx.taskQueue, item);
          const checked = Boolean(item.checked);
          // Line numbers inside an embed belong to the embedded note, and a
          // toggle writes to the open one, so embedded tasks are read-only.
          const lineAttr = line !== null && ctx.depth === 0 ? ` data-task-line="${line}"` : '';
          const body = (this as any).parser.parse(item.tokens);
          const checkbox =
            `<span class="task-checkbox${checked ? ' is-checked' : ''}" role="checkbox"` +
            ` aria-checked="${checked}" tabindex="0"${lineAttr} data-task-checked="${checked}"></span>`;
          return (
            `<li class="task-list-item${checked ? ' is-checked' : ''}"${lineAttr} data-task-checked="${checked}">` +
            `${checkbox} ${body}</li>\n`
          );
        }
        return false;
      },
    },
  });

  return instance;
}

// One sanitiser per document: DOMPurify binds to a window, and the tests build
// a fresh jsdom per case. A WeakMap keeps the browser on a single instance.
const sanitizers = new WeakMap<Document, ReturnType<typeof createDOMPurify>>();

function sanitizerFor(document: Document) {
  const window = document.defaultView;
  if (!window) throw new TypeError('the document has no window');
  let purify = sanitizers.get(document);
  if (purify) return purify;

  purify = createDOMPurify(window as any);
  purify.addHook('afterSanitizeAttributes', (node: Element) => {
    if (node.nodeName === 'A') {
      const href = node.getAttribute('href');
      node.removeAttribute('target');
      if (href === null) return;
      const scheme = schemeOf(href);
      if (scheme === null) {
        // A relative link cannot navigate the app; clicks are reported instead.
        node.setAttribute('data-relative-link', 'true');
        return;
      }
      if (!SAFE_LINK_SCHEMES.has(scheme)) {
        node.removeAttribute('href');
        return;
      }
      node.setAttribute('rel', 'noopener noreferrer nofollow');
      node.setAttribute('data-external', 'true');
    }

    if (node.nodeName === 'IMG') {
      const src = node.getAttribute('src');
      if (src === null || src.trim() === '') {
        node.removeAttribute('src');
        node.setAttribute('data-media-blocked', 'empty');
        return;
      }
      if (!isVaultRelativePath(src)) {
        node.removeAttribute('src');
        node.setAttribute('data-blocked-src', src);
        node.setAttribute('data-media-blocked', schemeOf(src) ? 'remote' : 'absolute');
        return;
      }
      node.setAttribute('decoding', 'async');
    }
  });
  sanitizers.set(document, purify);
  return purify;
}

// Separate sanitizer instance for Mermaid SVGs so raw SVG in notes stays blocked.
const svgSanitizers = new WeakMap<Document, ReturnType<typeof createDOMPurify>>();

function svgSanitizerFor(document: Document) {
  const window = document.defaultView;
  if (!window) throw new TypeError('the document has no window');
  let purify = svgSanitizers.get(document);
  if (purify) return purify;
  purify = createDOMPurify(window as any);
  svgSanitizers.set(document, purify);
  return purify;
}

function renderMarkdownInternal(
  markdown: string,
  options: {
    document: Document;
    notePath: string | null;
    isResolved?: (target: string) => boolean;
    resolveEmbed?: (target: string, depth: number) => string | null | undefined;
    maxEmbedDepth: number;
    depth: number;
    visitedEmbeds: Set<string>;
  },
): string {
  const normalized = (typeof markdown === 'string' ? markdown : '').replace(/\r\n?/g, '\n');
  const { body: withoutFrontmatter, lineOffset } = stripLeadingFrontmatter(normalized);
  const withoutComments = stripComments(withoutFrontmatter);
  const taskQueue = indexTaskLines(withoutComments, lineOffset);
  const { body, definitions } = extractFootnoteDefinitions(withoutComments);

  const ctx: RenderContext = {
    document: options.document,
    notePath: options.notePath,
    isResolved: options.isResolved,
    resolveEmbed: options.resolveEmbed,
    maxEmbedDepth: options.maxEmbedDepth,
    depth: options.depth,
    visitedEmbeds: options.visitedEmbeds,
    taskQueue,
    footnoteOrder: [],
    footnoteIndex: new Map(),
    footnoteDefs: definitions,
  };

  const parser = buildMarkedInstance(ctx);
  let html = String(parser.parse(body, { async: false }));

  if (ctx.footnoteOrder.length > 0) {
    const items: string[] = [];
    for (const id of ctx.footnoteOrder) {
      const defText = ctx.footnoteDefs.get(id) ?? '';
      const defHtml = defText
        ? String(parser.parse(defText, { async: false }))
        : `<p>${escapeHtml(id)}</p>`;
      items.push(
        `<li id="fn-${escapeAttribute(id)}" data-footnote-def="${escapeAttribute(id)}">` +
          `${defHtml} <a class="footnote-backref" role="link" tabindex="0" data-footnote-backref="${escapeAttribute(id)}" aria-label="Back to reference">↩</a></li>`,
      );
    }
    html += `<section class="footnotes" data-footnotes="true"><ol>${items.join('')}</ol></section>\n`;
  }

  return sanitizerFor(options.document).sanitize(html, SANITIZE_CONFIG);
}

/**
 * Markdown -> sanitised HTML. Backwards-compatible export for tests and callers
 * passing `(document, markdown, options?)`.
 */
export function renderMarkdownHtml(
  document: Document,
  markdown: any,
  options: Omit<RenderMarkdownOptions, 'document'> = {},
): string {
  if (!document) throw new TypeError('document is required');
  const text = typeof markdown === 'string' ? markdown : '';
  const visited = new Set<string>();
  if (typeof options.notePath === 'string' && options.notePath.trim() !== '') {
    visited.add(options.notePath.trim().toLowerCase());
  }
  return renderMarkdownInternal(text, {
    document,
    notePath: typeof options.notePath === 'string' ? options.notePath : null,
    isResolved: options.isResolved,
    resolveEmbed: options.resolveEmbed,
    maxEmbedDepth: options.maxEmbedDepth ?? DEFAULT_MAX_EMBED_DEPTH,
    depth: 0,
    visitedEmbeds: visited,
  });
}

/**
 * Public clean synchronous renderer returning sanitised HTML string.
 */
export function renderMarkdown(
  markdown: string,
  options: RenderMarkdownOptions = {},
): string {
  const doc = options.document ?? (typeof document !== 'undefined' ? document : null);
  if (!doc) throw new TypeError('document is required');
  return renderMarkdownHtml(doc, markdown, options);
}

/**
 * Inject trusted mineral-toned SVG icons into callout icon slots after sanitization.
 */
function injectCalloutIcons(container: Element, doc: Document): void {
  const slots = Array.from(container.querySelectorAll('.callout-icon[data-callout-icon]'));
  for (const slot of slots) {
    if (slot.firstChild) continue;
    const kind = slot.getAttribute('data-callout-icon') || 'note';
    const body = CALLOUT_ICON_PATHS[kind] ?? CALLOUT_ICON_PATHS.note;
    const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '16');
    svg.setAttribute('height', '16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.75');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.innerHTML = body;
    slot.appendChild(svg);
  }
}

let mermaidSequence = 0;

/**
 * Async post-render enhancer for rendered Markdown containers.
 *
 * - Injects trusted callout SVG icons
 * - Wraps fenced code blocks with language badge + copy button + `highlight.js`
 * - Lazy-loads KaTeX only when math elements are present
 * - Lazy-loads Mermaid (`securityLevel: 'strict'`) only when mermaid blocks are present
 */
export async function enhanceRenderedMarkdown(
  container: Element,
  options: EnhanceMarkdownOptions = {},
): Promise<void> {
  const doc = container.ownerDocument;
  if (!doc) return;

  const enableHighlight = options.enableHighlight ?? true;
  const enableMath = options.enableMath ?? true;
  const enableMermaid = options.enableMermaid ?? true;

  // 1. Trusted callout icons
  injectCalloutIcons(container, doc);

  // 2. Code block badges, copy button, and syntax highlighting
  const codeBlocks = Array.from(container.querySelectorAll('pre > code')).filter(
    (code) => !code.classList.contains('language-mermaid'),
  );
  if (codeBlocks.length > 0) {
    let hljs: any = null;
    if (enableHighlight) {
      try {
        const mod = await import('highlight.js');
        hljs = mod.default ?? mod;
      } catch {
        hljs = null;
      }
    }

    for (const code of codeBlocks) {
      const pre = code.parentElement;
      if (!pre || pre.getAttribute('data-enhanced') === 'true') continue;
      pre.setAttribute('data-enhanced', 'true');

      const rawText = code.textContent ?? '';
      const langClass = Array.from(code.classList).find((c) => c.startsWith('language-'));
      const lang = langClass ? langClass.slice('language-'.length) : '';

      if (hljs && lang && typeof hljs.getLanguage === 'function' && hljs.getLanguage(lang)) {
        try {
          const highlighted = hljs.highlight(rawText, { language: lang, ignoreIllegals: true });
          const clean = sanitizerFor(doc).sanitize(highlighted.value, {
            ALLOWED_TAGS: ['span'],
            ALLOWED_ATTR: ['class'],
          });
          code.innerHTML = clean;
          code.classList.add('hljs');
        } catch {
          // Leave unhighlighted plain code on error.
        }
      }

      if (!pre.parentElement?.classList.contains('code-block')) {
        const wrapper = doc.createElement('div');
        wrapper.className = 'code-block';
        if (lang) wrapper.setAttribute('data-language', lang);

        const header = doc.createElement('div');
        header.className = 'code-block-header';

        const badge = doc.createElement('span');
        badge.className = 'code-block-lang';
        badge.textContent = lang || 'text';
        header.appendChild(badge);

        const copyBtn = doc.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'code-copy-btn';
        copyBtn.setAttribute('aria-label', 'Copy code');
        copyBtn.textContent = 'Copy';
        copyBtn.addEventListener('click', async () => {
          try {
            if (options.copyToClipboard) {
              await options.copyToClipboard(rawText);
            } else if (doc.defaultView?.navigator?.clipboard?.writeText) {
              await doc.defaultView.navigator.clipboard.writeText(rawText);
            }
            copyBtn.textContent = 'Copied';
            setTimeout(() => {
              copyBtn.textContent = 'Copy';
            }, 1400);
          } catch {
            copyBtn.textContent = 'Copy failed';
          }
        });
        header.appendChild(copyBtn);

        pre.parentNode?.insertBefore(wrapper, pre);
        wrapper.appendChild(header);
        wrapper.appendChild(pre);
      }
    }
  }

  // 3. Lazy-loaded KaTeX
  if (enableMath) {
    const mathNodes = Array.from(container.querySelectorAll('.math-inline, .math-block')).filter(
      (el) => el.getAttribute('data-math-rendered') !== 'true',
    );
    if (mathNodes.length > 0) {
      try {
        const mod = await import('katex');
        const katex = mod.default ?? mod;
        for (const el of mathNodes) {
          const tex = el.getAttribute('data-math') ?? el.textContent ?? '';
          const displayMode = el.getAttribute('data-math-display') === 'true';
          try {
            const rendered = katex.renderToString(tex, {
              displayMode,
              throwOnError: false,
              trust: false,
              strict: 'ignore',
              output: 'mathml',
            });
            el.innerHTML = sanitizerFor(doc).sanitize(rendered, MATHML_SANITIZE_CONFIG);
            el.setAttribute('data-math-rendered', 'true');
          } catch {
            el.setAttribute('data-math-error', 'true');
          }
        }
      } catch {
        // Keep raw TeX text fallback if KaTeX fails to load.
      }
    }
  }

  // 4. Lazy-loaded Mermaid (strict mode + SVG sanitization)
  if (enableMermaid) {
    const mermaidPres = Array.from(container.querySelectorAll('pre.mermaid-source[data-mermaid="true"]')).filter(
      (el) => el.getAttribute('data-mermaid-rendered') !== 'true',
    );
    if (mermaidPres.length > 0) {
      try {
        const mod = await import('mermaid');
        const mermaid = mod.default ?? mod;
        const isDark = options.theme === 'dark';
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          theme: 'base',
          darkMode: isDark,
          sequence: { useMaxWidth: true },
          themeVariables: isDark
            ? {
                background: 'transparent',
                primaryColor: '#2a3334',
                primaryTextColor: '#e7e2da',
                primaryBorderColor: '#63b0b3',
                lineColor: '#9e9589',
                secondaryColor: '#24211e',
                tertiaryColor: '#1f1d1b',
                textColor: '#e7e2da',
                fontFamily: 'ui-sans-serif, system-ui, sans-serif',
              }
            : {
                background: 'transparent',
                primaryColor: '#e7f0f0',
                primaryTextColor: '#24211d',
                primaryBorderColor: '#2f6b6e',
                lineColor: '#6f675e',
                secondaryColor: '#f3eee6',
                tertiaryColor: '#faf8f4',
                textColor: '#24211d',
                fontFamily: 'ui-sans-serif, system-ui, sans-serif',
              },
        });
        for (const pre of mermaidPres) {
          const source = pre.textContent ?? '';
          mermaidSequence += 1;
          const id = `pumice-mermaid-${mermaidSequence}`;
          try {
            const { svg } = await mermaid.render(id, source);
            // Mermaid v13 draws SVG text natively (no foreignObject). Promote
            // safe paint/text props from inline style="..." to real SVG
            // attributes so strict CSP (`style-src 'self'`) preserves colors.
            const rawDoc = new (doc.defaultView?.DOMParser ?? DOMParser)().parseFromString(svg, 'image/svg+xml');
            const safeProps = new Set([
              'fill', 'stroke', 'stroke-width', 'stroke-dasharray', 'stroke-linecap',
              'stroke-linejoin', 'opacity', 'fill-opacity', 'stroke-opacity',
              'font-size', 'font-family', 'font-weight', 'text-anchor', 'dominant-baseline',
            ]);
            for (const node of Array.from(rawDoc.querySelectorAll('[style]'))) {
              const inline = node.getAttribute('style') ?? '';
              for (const part of inline.split(';')) {
                const colon = part.indexOf(':');
                if (colon === -1) continue;
                const prop = part.slice(0, colon).trim().toLowerCase();
                const val = part.slice(colon + 1).replace(/!important/gi, '').trim();
                if (safeProps.has(prop) && val && !/url\s*\(|expression|javascript:/i.test(val)) {
                  node.setAttribute(prop, val);
                }
              }
              node.removeAttribute('style');
            }
            const promotedSvg = rawDoc.documentElement ? rawDoc.documentElement.outerHTML : svg;
            const cleanSvg = svgSanitizerFor(doc).sanitize(promotedSvg, SVG_SANITIZE_CONFIG);
            const wrapper = doc.createElement('div');
            wrapper.className = 'mermaid-diagram';
            wrapper.setAttribute('data-mermaid-rendered', 'true');
            wrapper.innerHTML = cleanSvg;
            pre.replaceWith(wrapper);
          } catch {
            pre.setAttribute('data-mermaid-error', 'true');
          }
        }
      } catch {
        // Keep code fallback if Mermaid cannot run (e.g., offline test DOM).
      }
    }
  }
}

function mediaPlaceholder(
  document: Document,
  { source, alt, reason }: { source: string; alt: string; reason: string },
) {
  const box = document.createElement('div');
  box.className = 'media-missing';
  box.setAttribute('data-testid', 'preview-missing-image');
  box.setAttribute('data-reason', reason);
  if (source) box.setAttribute('data-src', source);

  const label = document.createElement('span');
  label.className = 'media-missing-label';
  label.textContent =
    reason === 'not-found' ? 'Image not found' : 'Image not loaded (not a vault-relative path)';
  box.append(label);

  const detail = document.createElement('span');
  detail.className = 'media-missing-path';
  const name = alt && alt.trim() !== '' ? `${alt.trim()} — ` : '';
  detail.textContent = `${name}${source || 'no path'}`;
  box.append(detail);
  return box;
}

function noticeFor(document: Document, message: string) {
  const paragraph = document.createElement('p');
  paragraph.className = 'preview-notice';
  paragraph.textContent = message;
  return paragraph;
}

/**
 * The preview pane. Owns nothing outside `container`: no navigation, no
 * filesystem access, no network. Events leave through `CustomEvent`s that
 * bubble to `document`, where the app can decide what to do.
 */
export function createMarkdownPreview({
  document,
  container,
  onOpenNote = () => {},
  onOpenExternal = () => {},
  onToggleTask = () => {},
  imageUrl = null,
  isResolved,
  resolveEmbed,
  maxEmbedDepth = DEFAULT_MAX_EMBED_DEPTH,
}: {
  document?: any;
  container?: any;
  onOpenNote?: (detail: { path: string | null; target: string }) => void;
  onOpenExternal?: (detail: { path: string | null; href: string }) => void;
  onToggleTask?: (detail: { path: string | null; line: number; checked: boolean }) => void;
  /**
   * Maps a sanitised, vault-relative image path to the shell's local asset
   * URL. Returning an empty string leaves the original reference in place.
   * The callback never decides whether an image is allowed; the sanitiser has
   * already stripped remote and absolute references before this runs.
   */
  imageUrl?: ((path: string, notePath?: string | null) => string) | null;
  isResolved?: (target: string) => boolean;
  resolveEmbed?: (target: string, depth: number) => string | null | undefined;
  maxEmbedDepth?: number;
} = {}) {
  if (!document) throw new TypeError('document is required');
  if (!container || typeof container.replaceChildren !== 'function') {
    throw new TypeError('container must be an element');
  }

  const state = { notePath: null as string | null, renderedChars: 0 };
  let destroyed = false;

  function emit(name: string, detail: any) {
    const window = document.defaultView;
    const EventConstructor = window?.CustomEvent;
    if (!EventConstructor) return;
    container.dispatchEvent(
      new EventConstructor(name, { detail, bubbles: true, composed: true, cancelable: true }),
    );
  }

  function replaceBlockedImages() {
    for (const image of Array.from<Element>(container.querySelectorAll('img[data-media-blocked]'))) {
      const kind = image.getAttribute('data-media-blocked');
      image.replaceWith(
        mediaPlaceholder(document, {
          source: image.getAttribute('data-blocked-src') || image.getAttribute('alt') || '',
          alt: image.getAttribute('alt') || '',
          reason: kind === 'remote' ? 'remote' : kind === 'empty' ? 'empty' : 'absolute',
        }),
      );
    }
  }

  function handleBrokenImage(event: Event) {
    const target = event.target as HTMLElement | null;
    if (!target || target.tagName !== 'IMG' || !container.contains(target)) return;
    if (target.dataset.broken === 'true') return;
    target.dataset.broken = 'true';
    const source =
      target.getAttribute('data-vault-src') ||
      target.getAttribute('src') ||
      target.getAttribute('data-src') ||
      '';
    target.replaceWith(
      mediaPlaceholder(document, { source, alt: target.getAttribute('alt') || '', reason: 'not-found' }),
    );
  }

  function showNotice(message: string) {
    container.replaceChildren(noticeFor(document, message));
  }

  /**
   * Render Markdown into the pane. `notePath` is the note the text came from;
   * it is reported with every link/task event so the app can resolve targets.
   */
  function render(markdown: any, notePath: string | null = null) {
    if (destroyed) return;
    state.notePath = typeof notePath === 'string' ? notePath : null;
    const text = typeof markdown === 'string' ? markdown : '';
    state.renderedChars = text.length;

    if (text.length > MAX_PREVIEW_CHARS) {
      showNotice(TOO_LARGE_NOTICE);
      return;
    }
    if (text.trim() === '') {
      showNotice(EMPTY_NOTICE);
      return;
    }

    // `renderMarkdownHtml` returns DOMPurify output, never raw vault text.
    container.innerHTML = renderMarkdownHtml(document, text, {
      notePath: state.notePath,
      isResolved,
      resolveEmbed,
      maxEmbedDepth,
    });

    if (imageUrl) {
      for (const image of Array.from<Element>(container.querySelectorAll('img[src]'))) {
        const source = image.getAttribute('src');
        if (!source) continue;
        let resolved = '';
        try {
          resolved = imageUrl(source, state.notePath);
        } catch {
          resolved = '';
        }
        if (typeof resolved === 'string' && resolved !== '') {
          let label = source;
          try {
            label = decodeURIComponent(source);
          } catch {
            // A literal `%` that marked left unescaped is already a label.
          }
          image.setAttribute('data-vault-src', label);
          image.setAttribute('src', resolved);
        }
      }
    }

    replaceBlockedImages();
    injectCalloutIcons(container, document);
  }

  function clear() {
    state.notePath = null;
    state.renderedChars = 0;
    container.replaceChildren();
  }

  function linkFrom(event: Event) {
    const start = event.target as HTMLElement | null;
    const anchor = start && typeof start.closest === 'function' ? start.closest('a') : null;
    if (!anchor || !container.contains(anchor)) return null;
    return anchor;
  }

  function taskCheckboxFrom(event: Event) {
    const start = event.target as HTMLElement | null;
    const box = start && typeof start.closest === 'function'
      ? start.closest('[data-task-line].task-checkbox')
      : null;
    if (!box || !container.contains(box)) return null;
    return box;
  }

  function toggleTaskElement(box: Element, event: Event) {
    if (typeof event.preventDefault === 'function') event.preventDefault();
    const lineAttr = box.getAttribute('data-task-line');
    const line = lineAttr ? Number(lineAttr) : NaN;
    if (!Number.isInteger(line) || line < 1) return;
    const current = box.getAttribute('aria-checked') === 'true';
    const next = !current;
    box.setAttribute('aria-checked', String(next));
    box.setAttribute('data-task-checked', String(next));
    box.classList.toggle('is-checked', next);
    const parentItem = box.closest('.task-list-item');
    if (parentItem) {
      parentItem.setAttribute('data-task-checked', String(next));
      parentItem.classList.toggle('is-checked', next);
    }
    const detail = { path: state.notePath, line, checked: next };
    onToggleTask(detail);
    emit(TASK_TOGGLE_EVENT, detail);
  }

  function follow(anchor: Element, event: Event) {
    if (typeof event.preventDefault === 'function') event.preventDefault();
    const wikiTarget = anchor.getAttribute('data-wiki-target');
    if (wikiTarget) {
      const detail = { path: state.notePath, target: wikiTarget };
      onOpenNote(detail);
      emit(WIKI_LINK_EVENT, detail);
      return;
    }
    const footnoteRef = anchor.getAttribute('data-footnote-ref');
    if (footnoteRef) {
      const target = container.querySelector(`#fn-${footnoteRef}`);
      target?.scrollIntoView?.({ block: 'nearest' });
      return;
    }
    const footnoteBack = anchor.getAttribute('data-footnote-backref');
    if (footnoteBack) {
      const target = container.querySelector(`#fnref-${footnoteBack}`);
      target?.scrollIntoView?.({ block: 'nearest' });
      return;
    }
    const href = anchor.getAttribute('href');
    if (href !== null) {
      const detail = { path: state.notePath, href };
      onOpenExternal(detail);
      emit(EXTERNAL_LINK_EVENT, detail);
    }
  }

  function handleClick(event: Event) {
    if (destroyed) return;
    const checkbox = taskCheckboxFrom(event);
    if (checkbox) {
      toggleTaskElement(checkbox, event);
      return;
    }
    const anchor = linkFrom(event);
    if (anchor) follow(anchor, event);
  }

  function handleKeydown(event: KeyboardEvent) {
    if (destroyed || (event.key !== 'Enter' && event.key !== ' ')) return;
    const checkbox = taskCheckboxFrom(event);
    if (checkbox) {
      toggleTaskElement(checkbox, event);
      return;
    }
    const anchor = linkFrom(event);
    if (!anchor || anchor.getAttribute('href') !== null) return;
    follow(anchor, event);
  }

  container.addEventListener('click', handleClick);
  container.addEventListener('keydown', handleKeydown);
  container.addEventListener('error', handleBrokenImage, true);

  function destroy() {
    destroyed = true;
    container.removeEventListener('click', handleClick);
    container.removeEventListener('keydown', handleKeydown);
    container.removeEventListener('error', handleBrokenImage, true);
  }

  function getState() {
    return {
      notePath: state.notePath,
      renderedChars: state.renderedChars,
      missingImages: container.querySelectorAll('[data-testid="preview-missing-image"]').length,
      empty: container.childElementCount === 0,
    };
  }

  return { clear, destroy, getState, render };
}
