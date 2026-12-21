/**
 * CodeMirror 6 editor engine for Pumice.
 *
 * Supports:
 *  - Source mode (syntax-highlighted Markdown, optional line numbers, soft wrap,
 *    bracket pairing, undo/redo, heading folding, Find & Replace Ctrl+F / Ctrl+H)
 *  - Live Preview mode (hides Markdown syntax outside the active cursor line)
 *  - Exact line-ending preservation (`LF` / `CRLF`) + mixed-ending detection
 *  - `[[` wikilink autocomplete and `#` tag autocomplete via pluggable providers
 *  - Paste / drop file hook (`onDropOrPasteFiles`)
 *  - Exact-line task checkbox toggling (`toggleTaskAtLine`)
 */

import { Compartment, EditorState, type Extension } from '@codemirror/state';
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  foldService,
} from '@codemirror/language';
import { markdown } from '@codemirror/lang-markdown';
import { languages } from '@codemirror/language-data';
import {
  closeSearchPanel,
  highlightSelectionMatches,
  openSearchPanel,
  search,
  searchKeymap,
} from '@codemirror/search';
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete';

import { pumiceEditorTheme } from './editor-theme';
import {
  createTagCompletion,
  createWikilinkCompletion,
  type NoteCompletionItem,
  type TagCompletionItem,
} from './editor/autocomplete';
import {
  computeDocumentStats,
  detectLineEnding,
  detectMixedLineEndings,
  lineSeparatorFor,
  toggleTaskAtLineInText,
  type EditorStats,
  type LineEnding,
  type MixedLineEndingsInfo,
} from './editor/line-endings';
import { createLivePreviewExtension } from './editor/live-preview';
import { createPasteDropExtension } from './editor/paste-drop';

export type EditorMode = 'source' | 'live';

export type {
  EditorStats,
  LineEnding,
  MixedLineEndingsInfo,
  NoteCompletionItem,
  TagCompletionItem,
};

export {
  applyLineEnding,
  computeDocumentStats,
  detectLineEnding,
  detectMixedLineEndings,
  getLineCharRange,
  lineSeparatorFor,
  splitLinesPreservingEndings,
  toggleTaskAtLineInText,
  toggleTaskCheckboxInLine,
} from './editor/line-endings';

export {
  filterNoteCompletions,
  filterTagCompletions,
  matchTagQuery,
  matchWikilinkQuery,
} from './editor/autocomplete';

export interface PumiceEditorOptions {
  /** Initial document text. */
  initialDoc?: string;
  /** Initial explicit line ending; otherwise detected from `initialDoc`. */
  lineEnding?: LineEnding;
  /** Initial mode (`'source'` default). */
  mode?: EditorMode;
  /** Optional gutter line numbers (`false` default for calm prose editing). */
  lineNumbers?: boolean;
  /** Optional vault-relative path of the active note (for relative image previews). */
  notePath?: string | null;
  /** Read-only toggle. */
  readOnly?: boolean;
  /** Called whenever document text changes from user edits. */
  onChange?: (text: string) => void;
  /** Called whenever cursor/selection/word stats change. */
  onStatsChange?: (stats: EditorStats) => void;
  /** Called when mixed line endings are detected on load (without normalizing). */
  onMixedLineEndings?: (info: MixedLineEndingsInfo) => void;
  /** Provider for `[[` wikilink autocomplete. */
  getNotes?: () => NoteCompletionItem[];
  /** Provider for `#` tag autocomplete. */
  getTags?: () => TagCompletionItem[];
  /** Called when a wikilink is clicked in Live Preview. */
  onOpenNote?: (target: string) => void;
  /** Called when a task checkbox is clicked in Live Preview. */
  onToggleTask?: (line: number, checked: boolean) => void;
  /** Optional resolver indicating whether a wikilink target exists in the vault. */
  isResolved?: (target: string) => boolean;
  /** Optional safe image URL resolver override for Live Preview inline images. */
  imageUrl?: (src: string, notePath?: string | null) => string;
  /** Paste / drop files hook (images, PDFs, etc.). */
  onDropOrPasteFiles?: (files: File[]) => void;
}

const HEADING_LEVEL_RE = /^(#{1,6})\s+/;

/**
 * Fold service for Markdown headings: folds from end of heading line until
 * the line immediately before the next heading of equal or higher level.
 */
const markdownHeadingFold = foldService.of((state, lineStart) => {
  const line = state.doc.lineAt(lineStart);
  const match = HEADING_LEVEL_RE.exec(line.text);
  if (!match) return null;
  const level = match[1].length;
  let endPos = line.to;
  let foundBody = false;

  for (let ln = line.number + 1; ln <= state.doc.lines; ln += 1) {
    const nextLine = state.doc.line(ln);
    const nextHeading = HEADING_LEVEL_RE.exec(nextLine.text);
    if (nextHeading && nextHeading[1].length <= level) {
      break;
    }
    if (nextLine.text.trim() !== '') foundBody = true;
    endPos = nextLine.to;
  }

  if (!foundBody || endPos <= line.to) return null;
  return { from: line.to, to: endPos };
});

export class PumiceEditor {
  private view: EditorView | null = null;
  private parent: HTMLElement | null = null;
  private options: PumiceEditorOptions = {};
  private mode: EditorMode = 'source';
  private showLineNumbers = false;
  private lineEnding: LineEnding = 'LF';
  private notePath: string | null = null;

  // Preserves exact original text when a loaded document has mixed line endings
  // and the user has not edited it yet (never silently normalizes).
  private mixedSourceText: string | null = null;
  private mixedInfo: MixedLineEndingsInfo = {
    mixed: false,
    lfCount: 0,
    crlfCount: 0,
    crCount: 0,
    primary: 'LF',
  };
  private suppressChange = false;

  private notesProvider: () => NoteCompletionItem[] = () => [];
  private tagsProvider: () => TagCompletionItem[] = () => [];
  private staticNotes: NoteCompletionItem[] | null = null;
  private staticTags: TagCompletionItem[] | null = null;

  private readonly modeCompartment = new Compartment();
  private readonly lineNumbersCompartment = new Compartment();
  private readonly readOnlyCompartment = new Compartment();

  mount(parent: HTMLElement, options: PumiceEditorOptions = {}): void {
    this.destroy();
    this.parent = parent;
    this.options = options;
    this.mode = options.mode ?? 'source';
    this.showLineNumbers = options.lineNumbers ?? false;
    this.notePath = options.notePath ?? null;
    this.notesProvider = options.getNotes ?? (() => []);
    this.tagsProvider = options.getTags ?? (() => []);
    this.staticNotes = null;
    this.staticTags = null;

    const initialDoc = options.initialDoc ?? '';
    this.mixedInfo = detectMixedLineEndings(initialDoc);
    this.lineEnding = options.lineEnding ?? this.mixedInfo.primary;
    this.mixedSourceText = this.mixedInfo.mixed ? initialDoc : null;

    if (this.mixedInfo.mixed) {
      options.onMixedLineEndings?.(this.mixedInfo);
    }

    const state = EditorState.create({
      doc: initialDoc,
      extensions: this.buildExtensions(),
    });

    this.view = new EditorView({
      state,
      parent,
    });
  }

  private buildExtensions(): Extension[] {
    const wikilinkSource = createWikilinkCompletion(() =>
      this.staticNotes ?? this.notesProvider(),
    );
    const tagSource = createTagCompletion(() =>
      this.staticTags ?? this.tagsProvider(),
    );

    const updateListener = EditorView.updateListener.of((update) => {
      if (update.docChanged && !this.suppressChange) {
        this.mixedSourceText = null;
        this.options.onChange?.(this.getText());
      }
      if (update.docChanged || update.selectionSet) {
        this.options.onStatsChange?.(this.getStats());
      }
    });

    // `EditorState.lineSeparator` stays unset on purpose. Setting it makes
    // CodeMirror split pasted or inserted text on that separator only, so LF
    // text pasted into a CRLF note would land on one line. `getText()` puts
    // the note's own endings back.
    return [
      // The desktop CSP refuses the <style> elements CodeMirror adds, and with
      // them the whole editor layout, unless they carry the page's nonce.
      EditorView.cspNonce.of(document.querySelector<HTMLStyleElement>('style[nonce]')?.nonce ?? ''),
      this.lineNumbersCompartment.of(
        this.showLineNumbers ? [lineNumbers(), highlightActiveLineGutter()] : [],
      ),
      this.readOnlyCompartment.of(EditorState.readOnly.of(Boolean(this.options.readOnly))),
      history(),
      drawSelection(),
      highlightActiveLine(),
      EditorView.lineWrapping,
      bracketMatching(),
      closeBrackets(),
      foldGutter(),
      markdownHeadingFold,
      markdown({ codeLanguages: languages }),
      search({ top: true }),
      highlightSelectionMatches(),
      autocompletion({
        override: [wikilinkSource, tagSource],
        activateOnTyping: true,
        maxRenderedOptions: 20,
      }),
      pumiceEditorTheme(),
      this.modeCompartment.of(this.modeExtension(this.mode)),
      createPasteDropExtension(() => this.options.onDropOrPasteFiles),
      keymap.of([
        ...closeBracketsKeymap,
        ...searchKeymap,
        ...foldKeymap,
        ...completionKeymap,
        ...historyKeymap,
        ...defaultKeymap,
        indentWithTab,
      ]),
      updateListener,
    ];
  }

  private modeExtension(mode: EditorMode): Extension {
    if (mode !== 'live') return [];
    return createLivePreviewExtension({
      getNotePath: () => this.notePath,
      onOpenNote: this.options.onOpenNote,
      onToggleTask: this.options.onToggleTask,
      isResolved: this.options.isResolved,
      imageUrl: this.options.imageUrl,
    });
  }

  setDocument(
    text: string,
    lineEnding?: LineEnding,
    options: { preserveHistory?: boolean; preserveSelection?: boolean } = {},
  ): void {
    const source = typeof text === 'string' ? text : '';
    this.mixedInfo = detectMixedLineEndings(source);
    this.lineEnding = lineEnding ?? this.mixedInfo.primary;
    this.mixedSourceText = this.mixedInfo.mixed ? source : null;

    if (this.mixedInfo.mixed) {
      this.options.onMixedLineEndings?.(this.mixedInfo);
    }

    if (!this.view) return;

    this.suppressChange = true;
    try {
      if (options.preserveHistory) {
        const currentLen = this.view.state.doc.length;
        const prevAnchor = this.view.state.selection.main.anchor;
        const insert = this.view.state.toText(source);
        const nextAnchor = options.preserveSelection ? Math.min(prevAnchor, insert.length) : 0;
        this.view.dispatch({
          changes: { from: 0, to: currentLen, insert },
          selection: { anchor: nextAnchor },
        });
      } else {
        // Recreate EditorState on note switch so Undo (Ctrl+Z) can never leak
        // a previous note's content into the newly opened note.
        this.view.setState(
          EditorState.create({
            doc: source,
            selection: { anchor: 0 },
            extensions: this.buildExtensions(),
          }),
        );
      }
    } finally {
      this.suppressChange = false;
    }
    this.options.onStatsChange?.(this.getStats());
  }

  getText(): string {
    if (this.mixedSourceText !== null) {
      return this.mixedSourceText;
    }
    if (!this.view) return '';
    return this.view.state.doc.sliceString(0, this.view.state.doc.length, lineSeparatorFor(this.lineEnding));
  }

  getLineEnding(): LineEnding {
    return this.lineEnding;
  }

  getMixedLineEndingsInfo(): MixedLineEndingsInfo {
    return this.mixedInfo;
  }

  setMode(mode: EditorMode): void {
    this.mode = mode;
    if (!this.view) return;
    this.view.dispatch({
      effects: this.modeCompartment.reconfigure(this.modeExtension(mode)),
    });
  }

  getMode(): EditorMode {
    return this.mode;
  }

  setLineNumbers(enabled: boolean): void {
    this.showLineNumbers = Boolean(enabled);
    if (!this.view) return;
    this.view.dispatch({
      effects: this.lineNumbersCompartment.reconfigure(
        this.showLineNumbers ? [lineNumbers(), highlightActiveLineGutter()] : [],
      ),
    });
  }

  setReadOnly(readOnly: boolean): void {
    this.options.readOnly = readOnly;
    if (!this.view) return;
    this.view.dispatch({
      effects: this.readOnlyCompartment.reconfigure(EditorState.readOnly.of(Boolean(readOnly))),
    });
  }

  setNotePath(notePath: string | null): void {
    this.notePath = notePath;
  }

  setNotes(notes: NoteCompletionItem[]): void {
    this.staticNotes = notes;
  }

  setTags(tags: TagCompletionItem[]): void {
    this.staticTags = tags;
  }

  focus(): void {
    this.view?.focus();
  }

  scrollToLine(line: number): void {
    if (!this.view || !Number.isInteger(line) || line < 1) return;
    const clamped = Math.min(line, this.view.state.doc.lines);
    const target = this.view.state.doc.line(clamped);
    this.view.dispatch({
      selection: { anchor: target.from },
      effects: EditorView.scrollIntoView(target.from, { y: 'center' }),
    });
  }

  replaceSelection(text: string): void {
    if (!this.view) return;
    this.mixedSourceText = null;
    this.view.dispatch(this.view.state.replaceSelection(text));
  }

  toggleTaskAtLine(line: number, checked?: boolean): boolean {
    if (!this.view) {
      if (this.mixedSourceText === null) return false;
      const result = toggleTaskAtLineInText(this.mixedSourceText, line, checked);
      if (!result.changed) return false;
      this.mixedSourceText = result.text;
      this.options.onChange?.(this.mixedSourceText);
      return true;
    }

    if (!Number.isInteger(line) || line < 1 || line > this.view.state.doc.lines) {
      return false;
    }

    // If the document originally had mixed line endings and hasn't been touched via CM6,
    // update using the exact line-ending-preserving helper so untouched lines keep their terminators.
    if (this.mixedSourceText !== null) {
      const updated = toggleTaskAtLineInText(this.mixedSourceText, line, checked);
      if (!updated.changed) return false;
      const nextMixed = updated.text;
      this.suppressChange = true;
      try {
        const target = this.view.state.doc.line(line);
        const lineUpdated = toggleTaskAtLineInText(target.text, 1, checked);
        this.view.dispatch({
          changes: { from: target.from, to: target.to, insert: lineUpdated.text },
        });
      } finally {
        this.suppressChange = false;
      }
      this.mixedSourceText = nextMixed;
      this.options.onChange?.(nextMixed);
      return true;
    }

    const target = this.view.state.doc.line(line);
    const result = toggleTaskAtLineInText(target.text, 1, checked);
    if (!result.changed) return false;
    this.view.dispatch({
      changes: { from: target.from, to: target.to, insert: result.text },
    });
    return true;
  }

  openFind(replace = false): void {
    if (!this.view) return;
    openSearchPanel(this.view);
    if (replace) {
      const replaceInput = this.parent?.querySelector(
        '.cm-panel.cm-search input[name="replace"]',
      ) as HTMLInputElement | null;
      replaceInput?.focus();
    }
  }

  closeFind(): void {
    if (!this.view) return;
    closeSearchPanel(this.view);
  }

  getStats(): EditorStats {
    if (!this.view) {
      return computeDocumentStats(this.mixedSourceText ?? '', 0, 0);
    }
    const sel = this.view.state.selection.main;
    // Use CM6's internal LF-indexed text for accurate line/col/selection offsets on CRLF docs.
    const cmStats = computeDocumentStats(this.view.state.doc.toString(), sel.from, sel.to);
    return {
      ...cmStats,
      chars: this.getText().length,
    };
  }

  getView(): EditorView | null {
    return this.view;
  }

  destroy(): void {
    if (this.view) {
      this.view.destroy();
      this.view = null;
    }
    this.parent = null;
  }
}

export function createPumiceEditor(
  parent?: HTMLElement,
  options?: PumiceEditorOptions,
): PumiceEditor {
  const editor = new PumiceEditor();
  if (parent) {
    editor.mount(parent, options);
  }
  return editor;
}
