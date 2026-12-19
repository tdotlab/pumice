/**
 * Paste and drag-drop file handler extension for CodeMirror 6.
 *
 * Delegates file persistence completely to the caller (`onDropOrPasteFiles`)
 * so the editor engine stays pure and never touches the filesystem directly.
 */

import { EditorView } from '@codemirror/view';
import type { Extension } from '@codemirror/state';

function extractFiles(dataTransfer: DataTransfer | null): File[] {
  if (!dataTransfer) return [];
  const files: File[] = [];
  if (dataTransfer.files && dataTransfer.files.length > 0) {
    for (let i = 0; i < dataTransfer.files.length; i += 1) {
      files.push(dataTransfer.files[i]);
    }
    return files;
  }
  if (dataTransfer.items && dataTransfer.items.length > 0) {
    for (let i = 0; i < dataTransfer.items.length; i += 1) {
      const item = dataTransfer.items[i];
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
  }
  return files;
}

export function createPasteDropExtension(
  getHandler: () => ((files: File[]) => void) | null | undefined,
): Extension {
  return EditorView.domEventHandlers({
    paste(event: ClipboardEvent) {
      const handler = getHandler();
      if (!handler) return false;
      const files = extractFiles(event.clipboardData);
      if (files.length === 0) return false;
      event.preventDefault();
      handler(files);
      return true;
    },
    drop(event: DragEvent) {
      const handler = getHandler();
      if (!handler) return false;
      const files = extractFiles(event.dataTransfer);
      if (files.length === 0) return false;
      event.preventDefault();
      handler(files);
      return true;
    },
    dragover(event: DragEvent) {
      const handler = getHandler();
      if (!handler) return false;
      const hasFiles = event.dataTransfer?.types
        ? Array.from(event.dataTransfer.types).includes('Files')
        : false;
      if (!hasFiles) return false;
      event.preventDefault();
      return true;
    },
  });
}
