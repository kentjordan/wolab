// Access to the single code editor instance (for selection context, focus, actions).
import type { monaco } from "../lib/monaco";

let instance: monaco.editor.IStandaloneCodeEditor | null = null;

export function setEditorInstance(editor: monaco.editor.IStandaloneCodeEditor | null) {
  instance = editor;
}

export function getEditorInstance() {
  return instance;
}

function attachedTo(path: string) {
  const model = instance?.getModel();
  return model && model.uri.path === path ? model : null;
}

export function getSelectionInfo(path: string): { startLine: number; endLine: number; text: string } | null {
  const model = attachedTo(path);
  const sel = instance?.getSelection();
  if (!model || !sel || sel.isEmpty()) return null;
  return { startLine: sel.startLineNumber, endLine: sel.endLineNumber, text: model.getValueInRange(sel) };
}

export function getCursorLine(path: string): number | null {
  if (!attachedTo(path)) return null;
  return instance?.getPosition()?.lineNumber ?? null;
}
