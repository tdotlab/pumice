/**
 * CodeMirror 6 Live Preview ViewPlugin for Pumice.
 *
 * Hides Markdown formatting syntax outside the active cursor/selection line(s)
 * and renders crisp inline styling and safe interactive widgets:
 *  - headings (`#`..`######`)
 *  - bold (`**`/`__`), italic (`*`/`_`), strikethrough (`~~`), highlight (`==`)
 *  - inline code (`` `code` ``)
 *  - clickable wikilinks (`[[Note]]`, `[[Note|Alias]]`, `[[Note#Heading]]`)
 *  - clickable task checkboxes (`- [ ]`, `- [x]`)
 *  - inline `#tags` / `#parent/child`
 *  - callout markers (`> [!note]`, `[!tip]+`, etc.) & blockquotes (`> `)
 *  - horizontal rules (`---`, `***`, `___`)
 *  - safe vault-relative inline images (`![alt](src)`)
 */

import { RangeSetBuilder } from '@codemirror/state';
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view';
import type { Extension } from '@codemirror/state';
import { vaultImageSrc } from '../asset-url';
import { isVaultRelativePath } from '../markdown';

export interface LivePreviewCallbacks {
  getNotePath: () => string | null;
  onOpenNote?: (target: string) => void;
  onToggleTask?: (line: number, checked: boolean) => void;
  isResolved?: (target: string) => boolean;
  imageUrl?: (src: string, notePath?: string | null) => string;
}

class CheckboxWidget extends WidgetType {
  constructor(
    readonly checked: boolean,
    readonly lineNumber: number,
    readonly onToggle: (lineNumber: number, nextChecked: boolean) => void,
  ) {
    super();
  }

  eq(other: CheckboxWidget): boolean {
    return this.checked === other.checked && this.lineNumber === other.lineNumber;
  }

  toDOM(): HTMLElement {
    const box = document.createElement('span');
    box.className = this.checked ? 'cm-lp-checkbox is-checked' : 'cm-lp-checkbox';
    box.setAttribute('role', 'checkbox');
    box.setAttribute('aria-checked', String(this.checked));
    box.setAttribute('data-task-line', String(this.lineNumber));
    box.textContent = this.checked ? '✓' : '';
    box.addEventListener('mousedown', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.onToggle(this.lineNumber, !this.checked);
    });
    return box;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

class HorizontalRuleWidget extends WidgetType {
  toDOM(): HTMLElement {
    const rule = document.createElement('span');
    rule.className = 'cm-lp-hr';
    rule.setAttribute('aria-hidden', 'true');
    return rule;
  }
}

class CalloutBadgeWidget extends WidgetType {
  constructor(readonly kind: string) {
    super();
  }

  eq(other: CalloutBadgeWidget): boolean {
    return this.kind === other.kind;
  }

  toDOM(): HTMLElement {
    const badge = document.createElement('span');
    badge.className = `cm-lp-callout-label cm-lp-callout-${this.kind}`;
    badge.textContent = this.kind;
    return badge;
  }
}

class ImageWidget extends WidgetType {
  constructor(
    readonly url: string,
    readonly alt: string,
    readonly source: string,
  ) {
    super();
  }

  eq(other: ImageWidget): boolean {
    return this.url === other.url && this.alt === other.alt && this.source === other.source;
  }

  toDOM(): HTMLElement {
    const img = document.createElement('img');
    img.className = 'cm-lp-image-widget';
    img.src = this.url;
    img.alt = this.alt;
    img.decoding = 'async';
    img.setAttribute('data-vault-src', this.source);
    return img;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

const HEADING_RE = /^(#{1,6})(\s+)/;
const HR_RE = /^\s*(?:---+|\*\*\*+|___+)\s*$/;
const TASK_RE = /^(\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+)(\[([ xX])\])(?=\s|$)/;
const CALLOUT_RE = /^(\s*>\s*)(\[!([A-Za-z-]+)\]([+-]?))(?:\s|$)/;
const BLOCKQUOTE_RE = /^(\s*>\s?)/;
const FENCE_RE = /^\s*(```+|~~~+)/;

const INLINE_TOKEN_RE =
  /(`[^`\n]+`)|(!\[([^\]]*)\]\(([^)\s]+)\))|(\[\[([^[\]\n]+)\]\])|(\*\*([^*\n]+)\*\*)|(__([^_\n]+)__)|(~~([^~\n]+)~~)|(==([^=\n]+)==)|(\*([^*\n]+)\*)|((?:^|(?<=[\s([{\u2014-]))_([^_\n]+)_(?=$|[\s).,!?;:\]}]))|((?:^|(?<=[\s([{\u2014-]))#([A-Za-z][A-Za-z0-9_/-]*))/g;

function activeLineNumbers(view: EditorView): Set<number> {
  const active = new Set<number>();
  for (const range of view.state.selection.ranges) {
    const startLine = view.state.doc.lineAt(range.from).number;
    const endLine = view.state.doc.lineAt(range.to).number;
    for (let ln = startLine; ln <= endLine; ln += 1) {
      active.add(ln);
    }
  }
  return active;
}

interface PendingDecoration {
  from: number;
  to: number;
  side: number;
  deco: Decoration;
}

function buildLivePreviewDecorations(
  view: EditorView,
  callbacks: LivePreviewCallbacks,
): DecorationSet {
  const pending: PendingDecoration[] = [];
  const activeLines = activeLineNumbers(view);
  const doc = view.state.doc;
  const notePath = callbacks.getNotePath();

  const toggleTask = (lineNumber: number, nextChecked: boolean) => {
    // CodeMirror keeps an equal checkbox (and this closure) across edits, so
    // look the line up in the document of the click, not of the last build.
    const current = view.state.doc;
    if (lineNumber > current.lines) return;
    const line = current.line(lineNumber);
    const match = TASK_RE.exec(line.text);
    if (!match) return;
    const bracketFrom = line.from + match[1].length + 1;
    const marker = nextChecked ? 'x' : ' ';
    view.dispatch({
      changes: { from: bracketFrom, to: bracketFrom + 1, insert: marker },
    });
    callbacks.onToggleTask?.(lineNumber, nextChecked);
  };

  let inFence = false;
  let fenceChar = '';
  let inCalloutBody = false;

  // Detect leading YAML frontmatter block (`---` ... `---` or `...`) so it is
  // never decorated as `<hr>`, huge headings, or underlined Markdown links.
  let frontmatterEndLine = 0;
  if (doc.lines >= 2 && doc.line(1).text.trim() === '---') {
    for (let ln = 2; ln <= doc.lines; ln += 1) {
      const marker = doc.line(ln).text.trim();
      if (marker === '---' || marker === '...') {
        frontmatterEndLine = ln;
        break;
      }
    }
  }

  const push = (from: number, to: number, deco: Decoration, side = 0) => {
    pending.push({ from, to, side, deco });
  };

  for (let ln = 1; ln <= doc.lines; ln += 1) {
    const line = doc.line(ln);
    const text = line.text;

    if (ln <= frontmatterEndLine) {
      push(line.from, line.from, Decoration.line({ class: 'cm-lp-frontmatter' }), -1);
      continue;
    }

    const fenceMatch = FENCE_RE.exec(text);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = marker;
      } else if (marker === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      continue;
    }
    if (inFence) continue;

    const isActive = activeLines.has(ln);

    // Headings
    const headingMatch = HEADING_RE.exec(text);
    if (headingMatch) {
      const level = headingMatch[1].length;
      push(line.from, line.from, Decoration.line({ class: `cm-lp-h${level}` }), -1);
      if (!isActive) {
        push(line.from, line.from + headingMatch[0].length, Decoration.replace({}));
      }
    }

    // Horizontal rules
    if (HR_RE.test(text) && !isActive && text.length > 0) {
      push(line.from, line.to, Decoration.replace({ widget: new HorizontalRuleWidget() }));
      continue;
    }

    // Callouts
    const calloutMatch = CALLOUT_RE.exec(text);
    if (calloutMatch) {
      const kind = calloutMatch[3].toLowerCase();
      inCalloutBody = true;
      push(line.from, line.from, Decoration.line({ class: `cm-lp-callout cm-lp-callout-${kind}` }), -1);
      if (!isActive) {
        push(line.from, line.from + calloutMatch[1].length, Decoration.replace({}));
        push(
          line.from + calloutMatch[1].length,
          line.from + calloutMatch[1].length + calloutMatch[2].length,
          Decoration.replace({ widget: new CalloutBadgeWidget(kind) }),
        );
      }
    } else if (BLOCKQUOTE_RE.test(text)) {
      const quoteMatch = BLOCKQUOTE_RE.exec(text)!;
      push(
        line.from,
        line.from,
        Decoration.line({ class: inCalloutBody ? 'cm-lp-callout-body' : 'cm-lp-blockquote' }),
        -1,
      );
      if (!isActive) {
        push(line.from, line.from + quoteMatch[1].length, Decoration.replace({}));
      }
    } else {
      inCalloutBody = false;
    }

    // Task checkboxes (hide the leading `- ` bullet prefix when inactive so
    // the checkbox reads cleanly without a stray hyphen).
    const taskMatch = TASK_RE.exec(text);
    if (taskMatch) {
      const checked = taskMatch[3].toLowerCase() === 'x';
      const boxFrom = line.from + taskMatch[1].length;
      const boxTo = boxFrom + taskMatch[2].length;
      if (!isActive) {
        const leadingIndent = /^\s*(?:>\s*)*/.exec(taskMatch[1])?.[0] ?? '';
        const replaceFrom = line.from + leadingIndent.length;
        push(
          replaceFrom,
          boxTo,
          Decoration.replace({ widget: new CheckboxWidget(checked, ln, toggleTask) }),
        );
      }
    }

    // Inline formatting tokens
    INLINE_TOKEN_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = INLINE_TOKEN_RE.exec(text)) !== null) {
      const start = line.from + m.index;
      const end = start + m[0].length;

      // Inline code: `code`
      if (m[1]) {
        if (!isActive) {
          push(start, start + 1, Decoration.replace({}));
          push(start + 1, end - 1, Decoration.mark({ class: 'cm-lp-code' }));
          push(end - 1, end, Decoration.replace({}));
        } else {
          push(start, end, Decoration.mark({ class: 'cm-lp-code' }));
        }
        continue;
      }

      // Safe inline image: ![alt](src)
      if (m[2]) {
        const alt = m[3] || '';
        const src = m[4] || '';
        if (!isActive && isVaultRelativePath(src)) {
          const resolvedUrl = callbacks.imageUrl
            ? callbacks.imageUrl(src, notePath)
            : vaultImageSrc(src, notePath);
          if (resolvedUrl) {
            push(start, end, Decoration.replace({ widget: new ImageWidget(resolvedUrl, alt, src) }));
          }
        }
        continue;
      }

      // Wikilink: [[target]] or [[target|alias]]
      if (m[5]) {
        const inner = m[6];
        const bar = inner.indexOf('|');
        const target = (bar === -1 ? inner : inner.slice(0, bar)).trim();
        if (!target) continue;
        const resolved = callbacks.isResolved ? callbacks.isResolved(target) : true;
        const cls = resolved ? 'cm-lp-wikilink' : 'cm-lp-wikilink is-unresolved';
        const attrs = { 'data-wikilink': target };
        if (!isActive) {
          push(start, start + 2, Decoration.replace({}));
          if (bar !== -1) {
            push(start + 2, start + 2 + bar + 1, Decoration.replace({}));
            push(start + 2 + bar + 1, end - 2, Decoration.mark({ class: cls, attributes: attrs }));
          } else {
            push(start + 2, end - 2, Decoration.mark({ class: cls, attributes: attrs }));
          }
          push(end - 2, end, Decoration.replace({}));
        } else {
          push(start, end, Decoration.mark({ class: cls, attributes: attrs }));
        }
        continue;
      }

      // Bold: **text** or __text__
      if (m[7] || m[9]) {
        if (!isActive) {
          push(start, start + 2, Decoration.replace({}));
          push(start + 2, end - 2, Decoration.mark({ class: 'cm-lp-strong' }));
          push(end - 2, end, Decoration.replace({}));
        } else {
          push(start, end, Decoration.mark({ class: 'cm-lp-strong' }));
        }
        continue;
      }

      // Strikethrough: ~~text~~
      if (m[11]) {
        if (!isActive) {
          push(start, start + 2, Decoration.replace({}));
          push(start + 2, end - 2, Decoration.mark({ class: 'cm-lp-strike' }));
          push(end - 2, end, Decoration.replace({}));
        } else {
          push(start, end, Decoration.mark({ class: 'cm-lp-strike' }));
        }
        continue;
      }

      // Highlight: ==text==
      if (m[13]) {
        if (!isActive) {
          push(start, start + 2, Decoration.replace({}));
          push(start + 2, end - 2, Decoration.mark({ class: 'cm-lp-highlight' }));
          push(end - 2, end, Decoration.replace({}));
        } else {
          push(start, end, Decoration.mark({ class: 'cm-lp-highlight' }));
        }
        continue;
      }

      // Italic: *text* or _text_
      if (m[15] || m[17]) {
        if (!isActive) {
          push(start, start + 1, Decoration.replace({}));
          push(start + 1, end - 1, Decoration.mark({ class: 'cm-lp-em' }));
          push(end - 1, end, Decoration.replace({}));
        } else {
          push(start, end, Decoration.mark({ class: 'cm-lp-em' }));
        }
        continue;
      }

      // Inline tag: #tag or #parent/child
      if (m[19]) {
        push(start, end, Decoration.mark({ class: 'cm-lp-tag', attributes: { 'data-tag': m[20] } }));
      }
    }
  }

  // RangeSetBuilder requires ascending `(from, startSide, to)`.
  pending.sort((a, b) => a.from - b.from || a.side - b.side || a.to - b.to);

  const builder = new RangeSetBuilder<Decoration>();
  let lastReplaceTo = -1;
  for (const item of pending) {
    const isLine = item.side === -1;
    // Avoid overlapping replace decorations inside the same span.
    if (!isLine && item.from < lastReplaceTo && item.deco.spec?.widget !== undefined) {
      continue;
    }
    try {
      builder.add(item.from, item.to, item.deco);
      if (!isLine && item.deco.spec?.widget === undefined && item.deco.spec?.class === undefined) {
        if (item.to > lastReplaceTo) lastReplaceTo = item.to;
      }
    } catch {
      // Skip conflicting decoration cleanly instead of throwing during view update.
    }
  }
  return builder.finish();
}

export function createLivePreviewExtension(callbacks: LivePreviewCallbacks): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildLivePreviewDecorations(view, callbacks);
      }
      update(update: ViewUpdate) {
        if (update.docChanged || update.selectionSet || update.viewportChanged) {
          this.decorations = buildLivePreviewDecorations(update.view, callbacks);
        }
      }
    },
    {
      decorations: (value) => value.decorations,
      eventHandlers: {
        mousedown(event: MouseEvent) {
          const target = event.target as HTMLElement | null;
          if (!target) return false;
          const link = target.closest?.('[data-wikilink]') as HTMLElement | null;
          if (link && callbacks.onOpenNote) {
            const noteTarget = link.getAttribute('data-wikilink');
            if (noteTarget) {
              event.preventDefault();
              callbacks.onOpenNote(noteTarget);
              return true;
            }
          }
          return false;
        },
      },
    },
  );

  return plugin;
}
