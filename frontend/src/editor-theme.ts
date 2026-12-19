/**
 * CodeMirror 6 theme for Pumice.
 *
 * Consumes ONLY Pumice semantic CSS custom properties so Light ("Warm Tuff")
 * and Dark ("Basalt") themes switch live without recreating the editor view.
 */

import { EditorView } from '@codemirror/view';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import type { Extension } from '@codemirror/state';

export const pumiceEditorBaseTheme = EditorView.theme({
  '&': {
    backgroundColor: 'var(--bg-canvas)',
    color: 'var(--text-primary)',
    fontFamily: 'var(--font-editor)',
    fontSize: 'var(--editor-font-size, 15px)',
    lineHeight: 'var(--editor-line-height, 1.65)',
    height: '100%',
  },
  '&.cm-focused': {
    outline: 'none',
  },
  '.cm-scroller': {
    fontFamily: 'inherit',
    lineHeight: 'inherit',
    overflow: 'auto',
    height: '100%',
  },
  '.cm-content': {
    maxWidth: 'var(--editor-measure, 70ch)',
    margin: '0 auto',
    padding: '28px 36px 96px',
    caretColor: 'var(--accent)',
    minHeight: '100%',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'var(--accent)',
    borderLeftWidth: '2px',
  },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'var(--accent-soft)',
  },
  '.cm-activeLine': {
    backgroundColor: 'var(--bg-hover)',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--bg-sidebar)',
    color: 'var(--text-muted)',
    borderRight: '1px solid var(--border-subtle)',
    fontFamily: 'var(--font-mono)',
    fontSize: '12px',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'var(--bg-hover)',
    color: 'var(--text-secondary)',
  },
  '.cm-foldGutter .cm-gutterElement': {
    color: 'var(--text-muted)',
    cursor: 'pointer',
    padding: '0 4px',
  },
  '.cm-foldGutter .cm-gutterElement:hover': {
    color: 'var(--accent)',
  },
  '.cm-line': {
    padding: '0 2px',
  },
  // Search panel
  '.cm-panels': {
    backgroundColor: 'var(--bg-elevated)',
    color: 'var(--text-primary)',
    borderColor: 'var(--border-subtle)',
  },
  '.cm-panels.cm-panels-top': {
    borderBottom: '1px solid var(--border-subtle)',
  },
  '.cm-panels.cm-panels-bottom': {
    borderTop: '1px solid var(--border-subtle)',
  },
  '.cm-panel.cm-search': {
    padding: '8px 12px',
    display: 'flex',
    flexWrap: 'wrap',
    gap: '6px',
    alignItems: 'center',
  },
  '.cm-textfield': {
    backgroundColor: 'var(--bg-canvas)',
    color: 'var(--text-primary)',
    border: '1px solid var(--border-subtle)',
    borderRadius: '6px',
    padding: '3px 8px',
    fontSize: '13px',
    outline: 'none',
  },
  '.cm-textfield:focus': {
    borderColor: 'var(--focus-ring)',
    boxShadow: '0 0 0 2px var(--accent-soft)',
  },
  '.cm-button': {
    backgroundColor: 'var(--bg-sidebar)',
    backgroundImage: 'none',
    color: 'var(--text-primary)',
    border: '1px solid var(--border-subtle)',
    borderRadius: '6px',
    padding: '3px 9px',
    fontSize: '12px',
    cursor: 'pointer',
  },
  '.cm-button:hover': {
    backgroundColor: 'var(--bg-hover)',
    borderColor: 'var(--accent)',
  },
  '.cm-searchMatch': {
    backgroundColor: 'var(--highlight-mark)',
    borderRadius: '2px',
  },
  '.cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'var(--accent-soft)',
    outline: '1px solid var(--accent)',
  },
  // Autocomplete tooltip
  '.cm-tooltip': {
    backgroundColor: 'var(--bg-elevated)',
    color: 'var(--text-primary)',
    border: '1px solid var(--border-subtle)',
    borderRadius: '8px',
    boxShadow: '0 12px 32px rgba(20, 16, 12, 0.14)',
    overflow: 'hidden',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul': {
    fontFamily: 'var(--font-editor)',
    fontSize: '13px',
    maxHeight: '240px',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li': {
    padding: '5px 10px',
    color: 'var(--text-primary)',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]': {
    backgroundColor: 'var(--bg-active)',
    color: 'var(--accent)',
  },
  '.cm-completionDetail': {
    color: 'var(--text-muted)',
    fontStyle: 'normal',
    marginLeft: '8px',
    fontSize: '12px',
  },
  '.cm-completionMatchedText': {
    color: 'var(--accent)',
    textDecoration: 'none',
    fontWeight: '600',
  },
  // Matching brackets
  '.cm-matchingBracket': {
    backgroundColor: 'var(--accent-soft)',
    outline: '1px solid var(--accent)',
    borderRadius: '2px',
  },
  // Live preview decorations
  '.cm-lp-h1': {
    fontSize: '1.85em',
    fontWeight: '650',
    lineHeight: '1.25',
    letterSpacing: '-0.02em',
    color: 'var(--text-primary)',
  },
  '.cm-lp-h2': {
    fontSize: '1.45em',
    fontWeight: '650',
    lineHeight: '1.3',
    letterSpacing: '-0.015em',
    color: 'var(--text-primary)',
  },
  '.cm-lp-h3': {
    fontSize: '1.2em',
    fontWeight: '650',
    lineHeight: '1.35',
    color: 'var(--text-primary)',
  },
  '.cm-lp-h4, .cm-lp-h5, .cm-lp-h6': {
    fontSize: '1.05em',
    fontWeight: '650',
    lineHeight: '1.4',
    color: 'var(--text-secondary)',
  },
  '.cm-lp-strong': {
    fontWeight: '700',
  },
  '.cm-lp-em': {
    fontStyle: 'italic',
  },
  '.cm-lp-strike': {
    textDecoration: 'line-through',
    color: 'var(--text-muted)',
  },
  '.cm-lp-highlight': {
    backgroundColor: 'var(--highlight-mark)',
    borderRadius: '3px',
    padding: '0 2px',
  },
  '.cm-lp-code': {
    fontFamily: 'var(--font-mono)',
    fontSize: '0.9em',
    backgroundColor: 'var(--bg-sidebar)',
    border: '1px solid var(--border-subtle)',
    borderRadius: '4px',
    padding: '0.08em 0.35em',
  },
  '.cm-lp-wikilink': {
    color: 'var(--accent)',
    textDecoration: 'underline',
    textDecorationStyle: 'dotted',
    textUnderlineOffset: '2px',
    cursor: 'pointer',
  },
  '.cm-lp-wikilink.is-unresolved': {
    textDecorationStyle: 'dashed',
    opacity: '0.72',
  },
  '.cm-lp-tag': {
    backgroundColor: 'var(--accent-soft)',
    color: 'var(--accent)',
    borderRadius: '999px',
    padding: '1px 7px',
    fontSize: '0.88em',
  },
  '.cm-lp-blockquote': {
    borderLeft: '3px solid var(--border-subtle)',
    paddingLeft: '12px',
    color: 'var(--text-secondary)',
  },
  '.cm-lp-callout': {
    borderLeft: '3px solid var(--accent)',
    backgroundColor: 'var(--bg-sidebar)',
    paddingLeft: '12px',
    borderRadius: '0 6px 6px 0',
  },
  '.cm-lp-callout-label': {
    fontWeight: '600',
    color: 'var(--accent)',
    textTransform: 'capitalize',
    marginRight: '6px',
  },
  '.cm-lp-hr': {
    display: 'block',
    borderTop: '1px solid var(--border-subtle)',
    margin: '10px 0',
    height: '1px',
  },
  '.cm-lp-checkbox': {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '15px',
    height: '15px',
    marginRight: '6px',
    borderRadius: '4px',
    border: '1.5px solid var(--text-muted)',
    verticalAlign: '-2px',
    cursor: 'pointer',
    backgroundColor: 'var(--bg-canvas)',
    color: 'var(--bg-canvas)',
    fontSize: '11px',
    lineHeight: '1',
    userSelect: 'none',
  },
  '.cm-lp-checkbox.is-checked': {
    backgroundColor: 'var(--accent)',
    borderColor: 'var(--accent)',
  },
  '.cm-lp-image-widget': {
    display: 'inline-block',
    maxWidth: '100%',
    borderRadius: '6px',
    border: '1px solid var(--border-subtle)',
    margin: '6px 0',
  },
  '.cm-lp-source-hidden': {
    fontSize: '0',
    width: '0',
  },
});

export const pumiceHighlightStyle = HighlightStyle.define([
  { tag: t.heading1, fontWeight: '650', color: 'var(--text-primary)' },
  { tag: t.heading2, fontWeight: '650', color: 'var(--text-primary)' },
  { tag: t.heading3, fontWeight: '650', color: 'var(--text-primary)' },
  { tag: [t.heading4, t.heading5, t.heading6], fontWeight: '600', color: 'var(--text-secondary)' },
  { tag: t.strong, fontWeight: '700', color: 'var(--text-primary)' },
  { tag: t.emphasis, fontStyle: 'italic', color: 'var(--text-primary)' },
  { tag: t.strikethrough, textDecoration: 'line-through', color: 'var(--text-muted)' },
  { tag: [t.link, t.url], color: 'var(--accent)', textDecoration: 'underline' },
  { tag: t.monospace, fontFamily: 'var(--font-mono)', color: 'var(--accent-warm)' },
  { tag: t.quote, color: 'var(--text-secondary)', fontStyle: 'italic' },
  { tag: [t.meta, t.processingInstruction], color: 'var(--text-muted)' },
  { tag: t.comment, color: 'var(--text-muted)', fontStyle: 'italic' },
  { tag: t.keyword, color: 'var(--accent)', fontWeight: '600' },
  { tag: t.string, color: 'var(--accent-warm)' },
  { tag: [t.number, t.bool, t.null], color: 'var(--accent-warm)' },
  { tag: t.variableName, color: 'var(--text-primary)' },
  { tag: [t.function(t.variableName), t.propertyName], color: 'var(--accent)' },
  { tag: t.typeName, color: 'var(--text-secondary)', fontWeight: '600' },
  { tag: t.punctuation, color: 'var(--text-muted)' },
  { tag: t.contentSeparator, color: 'var(--text-muted)' },
]);

export function pumiceEditorTheme(): Extension {
  return [pumiceEditorBaseTheme, syntaxHighlighting(pumiceHighlightStyle)];
}
