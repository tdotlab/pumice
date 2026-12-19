/**
 * Original Pumice icon set & volcanic-pebble brand mark.
 *
 * Brand mark: a softly rounded volcanic pebble with layered pumice strata
 * and subtle concave pores — warm mineral tones, no sharp facets, no purple.
 * UI icons: uniform 24x24 viewBox, 1.75px rounded strokes.
 */

export type IconName =
  | 'files'
  | 'search'
  | 'tag'
  | 'bookmark'
  | 'bookmark-filled'
  | 'graph'
  | 'settings'
  | 'plus'
  | 'folder-plus'
  | 'folder'
  | 'folder-open'
  | 'file-text'
  | 'collapse'
  | 'chevron'
  | 'chevron-right'
  | 'chevron-down'
  | 'close'
  | 'pin'
  | 'split-h'
  | 'split-v'
  | 'outline'
  | 'backlink'
  | 'outgoing'
  | 'properties'
  | 'sun'
  | 'moon'
  | 'monitor'
  | 'calendar'
  | 'template'
  | 'trash'
  | 'copy'
  | 'check'
  | 'warning'
  | 'info'
  | 'tip'
  | 'danger'
  | 'source'
  | 'live'
  | 'reading'
  | 'menu'
  | 'sidebar-left'
  | 'sidebar-right'
  | 'edit'
  | 'external'
  | 'more'
  | 'command'
  | 'refresh'
  | 'save'
  | 'keyboard'
  | 'arrow-up-right'
  | 'undo';

const ICON_PATHS: Record<IconName, string> = {
  files: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z"/><path d="M14 3v5h5"/><path d="M9 13h6"/><path d="M9 17h4"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/>',
  tag: '<path d="M12.6 3.6H5.2A1.6 1.6 0 0 0 3.6 5.2v7.4c0 .4.2.8.5 1.1l6.2 6.2a1.6 1.6 0 0 0 2.2 0l7.4-7.4a1.6 1.6 0 0 0 0-2.2l-6.2-6.2a1.6 1.6 0 0 0-1.1-.5Z"/><circle cx="8.2" cy="8.2" r="1.2" fill="currentColor" stroke="none"/>',
  bookmark: '<path d="M6.5 4.5a1.5 1.5 0 0 1 1.5-1.5h8a1.5 1.5 0 0 1 1.5 1.5V20l-5.5-3.4L6.5 20V4.5Z"/>',
  'bookmark-filled': '<path fill="currentColor" d="M6.5 4.5a1.5 1.5 0 0 1 1.5-1.5h8a1.5 1.5 0 0 1 1.5 1.5V20l-5.5-3.4L6.5 20V4.5Z"/>',
  graph: '<circle cx="6" cy="12" r="2.2"/><circle cx="17.5" cy="6.5" r="2.2"/><circle cx="17.5" cy="17.5" r="2.2"/><path d="M8 11 15.5 7.5"/><path d="m8 13 7.5 3.5"/><path d="M17.5 8.7v6.6"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z"/>',
  plus: '<path d="M12 5v14"/><path d="M5 12h14"/>',
  'folder-plus': '<path d="M3.5 7.5a2 2 0 0 1 2-2h3.6l2 2h7.4a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2v-10Z"/><path d="M12 11v5"/><path d="M9.5 13.5h5"/>',
  folder: '<path d="M3.5 7.5a2 2 0 0 1 2-2h3.6l2 2h7.4a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2v-10Z"/>',
  'folder-open': '<path d="M3.5 7.5a2 2 0 0 1 2-2h3.6l2 2h7.4a2 2 0 0 1 2 2v1.5H7.2a2 2 0 0 0-1.9 1.4L3.5 18V7.5Z"/><path d="m3.5 18 1.9-5.6A1.5 1.5 0 0 1 6.8 11.4H20a1 1 0 0 1 .9 1.4l-1.9 5.3a1.5 1.5 0 0 1-1.4 1H4.5a1 1 0 0 1-1-1.1Z"/>',
  'file-text': '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z"/><path d="M14 3v5h5"/><path d="M9 13h6"/><path d="M9 17h4"/>',
  collapse: '<path d="m8 10 4-4 4 4"/><path d="m8 14 4 4 4-4"/>',
  chevron: '<path d="m9 6 6 6-6 6"/>',
  'chevron-right': '<path d="m9 6 6 6-6 6"/>',
  'chevron-down': '<path d="m6 9 6 6 6-6"/>',
  close: '<path d="m6 6 12 12"/><path d="M18 6 6 18"/>',
  pin: '<path d="m14.5 4.5 5 5-2 2-1.5-.5-4 4 .5 2.5-1.5 1.5-3-3-4 4 4-4-3-3 1.5-1.5 2.5.5 4-4-.5-1.5 2-2Z"/>',
  'split-h': '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M12 4.5v15"/>',
  'split-v': '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M3.5 12h17"/>',
  outline: '<path d="M4.5 6.5h15"/><path d="M8.5 11h11"/><path d="M8.5 15.5h8"/><path d="M4.5 11h1"/><path d="M4.5 15.5h1"/>',
  backlink: '<path d="M9.5 14.5 5 10l4.5-4.5"/><path d="M5 10h9a5 5 0 0 1 5 5v4"/>',
  outgoing: '<path d="M14.5 5.5 19 10l-4.5 4.5"/><path d="M19 10h-9a5 5 0 0 0-5 5v4"/>',
  properties: '<path d="M4 7h4"/><path d="M12 7h8"/><circle cx="10" cy="7" r="2"/><path d="M4 12h10"/><path d="M18 12h2"/><circle cx="16" cy="12" r="2"/><path d="M4 17h2"/><path d="M10 17h10"/><circle cx="8" cy="17" r="2"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 3v2"/><path d="M12 19v2"/><path d="M3 12h2"/><path d="M19 12h2"/><path d="m5.6 5.6 1.4 1.4"/><path d="m17 17 1.4 1.4"/><path d="m5.6 18.4 1.4-1.4"/><path d="m17 7 1.4-1.4"/>',
  moon: '<path d="M20 14.5A8 8 0 1 1 9.5 4a6.2 6.2 0 0 0 10.5 10.5Z"/>',
  monitor: '<rect x="3" y="4.5" width="18" height="12" rx="2"/><path d="M8.5 20h7"/><path d="M12 16.5V20"/>',
  calendar: '<rect x="3.5" y="5" width="17" height="15.5" rx="2"/><path d="M8 3v4"/><path d="M16 3v4"/><path d="M3.5 10h17"/>',
  template: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M4 9.5h16"/><path d="M9.5 9.5V20"/>',
  trash: '<path d="M4.5 7h15"/><path d="M9 7V4.8a1.3 1.3 0 0 1 1.3-1.3h3.4A1.3 1.3 0 0 1 15 4.8V7"/><path d="m6.8 7 .9 12.2A1.8 1.8 0 0 0 9.5 21h5a1.8 1.8 0 0 0 1.8-1.8L17.2 7"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M6 15H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v1"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  warning: '<path d="M10.4 4.2 3.2 17a1.8 1.8 0 0 0 1.6 2.7h14.4a1.8 1.8 0 0 0 1.6-2.7L13.6 4.2a1.8 1.8 0 0 0-3.2 0Z"/><path d="M12 9.2v4.3"/><circle cx="12" cy="16.4" r=".7" fill="currentColor" stroke="none"/>',
  info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11.2v5"/><circle cx="12" cy="8" r=".8" fill="currentColor" stroke="none"/>',
  tip: '<path d="M12 3.5a6 6 0 0 0-3.6 10.8c.6.5 1 1.2 1.1 2h5c.1-.8.5-1.5 1.1-2A6 6 0 0 0 12 3.5Z"/><path d="M9.8 19.5h4.4"/><path d="M10.3 16.5h3.4"/>',
  danger: '<circle cx="12" cy="12" r="8.5"/><path d="m9 9 6 6"/><path d="m15 9-6 6"/>',
  source: '<path d="m8 8-4 4 4 4"/><path d="m16 8 4 4-4 4"/><path d="m13.5 6-3 12"/>',
  live: '<path d="M15.5 4.5 19.5 8.5 9.5 18.5H5.5v-4l10-10Z"/><path d="m13.2 6.8 4 4"/>',
  reading: '<path d="M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="2.7"/>',
  menu: '<path d="M4 7h16"/><path d="M4 12h16"/><path d="M4 17h16"/>',
  'sidebar-left': '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M9.5 4.5v15"/>',
  'sidebar-right': '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M14.5 4.5v15"/>',
  edit: '<path d="M15.2 4.8a2.2 2.2 0 0 1 3.1 3.1L8.8 17.4 4.5 18.5l1.1-4.3 9.6-9.4Z"/>',
  external: '<path d="M14 4h6v6"/><path d="M20 4 11 13"/><path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/>',
  more: '<circle cx="6" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="18" cy="12" r="1.4" fill="currentColor" stroke="none"/>',
  command: '<path d="M18 3a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3 3 3 0 0 0 3-3 3 3 0 0 0-3-3H6a3 3 0 0 0-3 3 3 3 0 0 0 3 3 3 3 0 0 0 3-3V6a3 3 0 0 0-3-3 3 3 0 0 0-3 3 3 3 0 0 0 3 3h12a3 3 0 0 0 3-3 3 3 0 0 0-3-3Z"/>',
  refresh: '<path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3L20 9.5"/><path d="M20 4.5v5h-5"/>',
  save: '<path d="M5 4.5h11l3 3V19a1.5 1.5 0 0 1-1.5 1.5h-12A1.5 1.5 0 0 1 4 19V6a1.5 1.5 0 0 1 1-1.5Z"/><path d="M8 4.5v5h7v-5"/><path d="M8 20.5v-6h8v6"/>',
  keyboard: '<rect x="3" y="6" width="18" height="12" rx="2"/><path d="M7 10h1"/><path d="M11 10h1"/><path d="M15 10h1"/><path d="M8 14h8"/>',
  'arrow-up-right': '<path d="M7 17 17 7"/><path d="M9 7h8v8"/>',
  undo: '<path d="M4.5 9.5H14a5 5 0 0 1 0 10h-2"/><path d="M8.5 5.5 4.5 9.5l4 4"/>',
};

export const ICON_NAMES: IconName[] = Object.keys(ICON_PATHS) as IconName[];

export interface IconOptions {
  size?: number;
  className?: string;
  strokeWidth?: number;
  label?: string;
}

/**
 * Returns an inline SVG string for a uniform Pumice stroke icon.
 */
export function iconSvg(name: IconName, options: IconOptions = {}): string {
  const size = options.size ?? 16;
  const strokeWidth = options.strokeWidth ?? 1.75;
  const cls = options.className ? ` class="pumice-icon ${options.className}"` : ' class="pumice-icon"';
  const a11y = options.label
    ? ` role="img" aria-label="${escapeAttr(options.label)}"`
    : ' aria-hidden="true"';
  const body = ICON_PATHS[name] ?? '';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round"${cls}${a11y}>${body}</svg>`;
}

/**
 * Creates a DOM SVGElement for a Pumice icon (safe, no innerHTML with untrusted data).
 */
export function createIconElement(doc: Document, name: IconName, options: IconOptions = {}): SVGElement {
  const holder = doc.createElement('span');
  holder.innerHTML = iconSvg(name, options);
  return holder.firstElementChild as SVGElement;
}

/**
 * Original Pumice brand mark: rounded volcanic pebble with layered mineral
 * strata and three subtle concave pores. Warm stone & caldera-teal accents.
 */
export function pumiceLogoSvg(size = 24, className = 'pumice-logo'): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 32 32" fill="none" class="${escapeAttr(className)}" aria-hidden="true">
  <path d="M7.2 10.6C8.8 6.9 13.4 5 17.8 5.4c4.9.5 8.9 3.6 9.6 8.3.7 4.4-1.3 9.7-5.4 11.7-4.4 2.1-10.6 1.5-14-1.9-3.1-3.1-2.5-8.9-.8-12.9Z" fill="var(--brand-stone, #d9cfc0)" stroke="var(--brand-outline, #2f6b6e)" stroke-width="1.6" stroke-linejoin="round"/>
  <path d="M6.4 17.6c3.8 1.6 8.2 1.8 12.6.9 3-.6 5.9-1.7 8.4-3.1-.5 4.2-2.6 8.1-6.2 9.7-4.2 1.9-10 1.3-13.2-1.8-1.4-1.4-1.9-3.5-1.6-5.7Z" fill="var(--brand-strata, #2f6b6e)" opacity="0.22"/>
  <ellipse cx="13.2" cy="11.8" rx="2.3" ry="1.65" transform="rotate(-14 13.2 11.8)" fill="var(--brand-pore, #2f6b6e)" opacity="0.82"/>
  <ellipse cx="20.4" cy="14.2" rx="1.65" ry="1.3" transform="rotate(18 20.4 14.2)" fill="var(--brand-pore, #2f6b6e)" opacity="0.62"/>
  <ellipse cx="13.8" cy="20.4" rx="1.45" ry="1.05" transform="rotate(-8 13.8 20.4)" fill="var(--brand-pore, #2f6b6e)" opacity="0.5"/>
</svg>`;
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
