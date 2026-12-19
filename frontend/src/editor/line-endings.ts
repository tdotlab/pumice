/**
 * Line-ending preservation, mixed-ending detection, document statistics,
 * and exact-line task checkbox toggling helpers.
 *
 * Pure TypeScript with zero DOM or CodeMirror dependencies so tests run fast.
 */

export type LineEnding = 'LF' | 'CRLF';

export interface MixedLineEndingsInfo {
  mixed: boolean;
  lfCount: number;
  crlfCount: number;
  crCount: number;
  primary: LineEnding;
}

export interface EditorStats {
  line: number;
  col: number;
  words: number;
  chars: number;
  selectionLen: number;
  lines: number;
}

/**
 * Count LF, CRLF, and lone CR line breaks in a document string.
 */
export function detectMixedLineEndings(text: string): MixedLineEndingsInfo {
  const source = typeof text === 'string' ? text : '';
  let lfCount = 0;
  let crlfCount = 0;
  let crCount = 0;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source.charCodeAt(i);
    if (ch === 13) {
      if (i + 1 < source.length && source.charCodeAt(i + 1) === 10) {
        crlfCount += 1;
        i += 1;
      } else {
        crCount += 1;
      }
    } else if (ch === 10) {
      lfCount += 1;
    }
  }

  const kinds = (lfCount > 0 ? 1 : 0) + (crlfCount > 0 ? 1 : 0) + (crCount > 0 ? 1 : 0);
  const primary: LineEnding = crlfCount > lfCount && crlfCount >= crCount ? 'CRLF' : 'LF';
  return {
    mixed: kinds > 1 || crCount > 0,
    lfCount,
    crlfCount,
    crCount,
    primary,
  };
}

/**
 * Detect the dominant/exact line ending of a text string.
 * Defaults to `'LF'` for empty or single-line documents.
 */
export function detectLineEnding(text: string): LineEnding {
  return detectMixedLineEndings(text).primary;
}

/**
 * Return the raw separator string for a `LineEnding` token.
 */
export function lineSeparatorFor(lineEnding: LineEnding): string {
  return lineEnding === 'CRLF' ? '\r\n' : '\n';
}

/**
 * Normalize text explicitly to a target `LineEnding` (never called silently
 * when loading an existing note; only for deliberate conversions).
 */
export function applyLineEnding(text: string, lineEnding: LineEnding): string {
  const sep = lineSeparatorFor(lineEnding);
  return text.replace(/\r\n|\r|\n/g, sep);
}

/**
 * Split a document into lines while preserving each line's exact terminator.
 */
export function splitLinesPreservingEndings(text: string): Array<{ content: string; ending: string }> {
  const out: Array<{ content: string; ending: string }> = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    if (ch === 13) {
      const isCrlf = i + 1 < text.length && text.charCodeAt(i + 1) === 10;
      out.push({
        content: text.slice(start, i),
        ending: isCrlf ? '\r\n' : '\r',
      });
      if (isCrlf) i += 1;
      start = i + 1;
    } else if (ch === 10) {
      out.push({
        content: text.slice(start, i),
        ending: '\n',
      });
      start = i + 1;
    }
  }
  out.push({ content: text.slice(start), ending: '' });
  return out;
}

/**
 * Compute cursor line/col (1-based), word count, char count, and selection length.
 */
export function computeDocumentStats(
  text: string,
  selectionFrom = 0,
  selectionTo = selectionFrom,
): EditorStats {
  const source = typeof text === 'string' ? text : '';
  const from = Math.max(0, Math.min(source.length, selectionFrom));
  const to = Math.max(0, Math.min(source.length, selectionTo));
  const head = to;
  const selectionLen = Math.abs(to - from);

  let line = 1;
  let lineStart = 0;
  let lines = 1;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source.charCodeAt(i);
    if (ch === 13) {
      const isCrlf = i + 1 < source.length && source.charCodeAt(i + 1) === 10;
      if (isCrlf) i += 1;
      lines += 1;
      if (i < head) {
        line += 1;
        lineStart = i + 1;
      }
    } else if (ch === 10) {
      lines += 1;
      if (i < head) {
        line += 1;
        lineStart = i + 1;
      }
    }
  }

  const col = head - lineStart + 1;
  const trimmed = source.trim();
  const words = trimmed === '' ? 0 : trimmed.split(/\s+/).length;

  return {
    line,
    col,
    words,
    chars: source.length,
    selectionLen,
    lines,
  };
}

const TASK_LINE_RE = /^(\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\](?:\s|$))/;

export interface TaskToggleResult {
  changed: boolean;
  text: string;
  checked: boolean;
}

/**
 * Toggle or set a Markdown task checkbox inside a single line of text.
 */
export function toggleTaskCheckboxInLine(lineText: string, checked?: boolean): TaskToggleResult {
  const match = TASK_LINE_RE.exec(lineText);
  if (!match) {
    return { changed: false, text: lineText, checked: false };
  }
  const current = match[2].toLowerCase() === 'x';
  const next = typeof checked === 'boolean' ? checked : !current;
  const marker = next ? 'x' : ' ';
  const updated = `${match[1]}${marker}${match[3]}${lineText.slice(match[0].length)}`;
  return {
    changed: updated !== lineText,
    text: updated,
    checked: next,
  };
}

/**
 * Toggle or set the Markdown task checkbox at a 1-based line number while
 * preserving the exact line ending of EVERY line in the document.
 */
export function toggleTaskAtLineInText(
  text: string,
  lineNumber: number,
  checked?: boolean,
): TaskToggleResult {
  if (!Number.isInteger(lineNumber) || lineNumber < 1) {
    return { changed: false, text, checked: false };
  }
  const parts = splitLinesPreservingEndings(text);
  const idx = lineNumber - 1;
  if (idx >= parts.length) {
    return { changed: false, text, checked: false };
  }
  const result = toggleTaskCheckboxInLine(parts[idx].content, checked);
  if (!result.changed) {
    return { changed: false, text, checked: result.checked };
  }
  parts[idx] = { content: result.text, ending: parts[idx].ending };
  return {
    changed: true,
    text: parts.map((p) => `${p.content}${p.ending}`).join(''),
    checked: result.checked,
  };
}

/**
 * Map a plain string's line number (1-based) to character range `[from, to]`
 * excluding line terminator.
 */
export function getLineCharRange(text: string, lineNumber: number): { from: number; to: number } | null {
  if (!Number.isInteger(lineNumber) || lineNumber < 1) return null;
  const parts = splitLinesPreservingEndings(text);
  const idx = lineNumber - 1;
  if (idx >= parts.length) return null;
  let offset = 0;
  for (let i = 0; i < idx; i += 1) {
    offset += parts[i].content.length + parts[i].ending.length;
  }
  return { from: offset, to: offset + parts[idx].content.length };
}
