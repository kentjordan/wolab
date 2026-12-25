// Adding lines from an editor to the message for Claude: with ⌘L, from the
// context menu, or with the button that appears at a selection.
import type { Attachment, Lines } from "../../lib/attachments";
import { monaco, selectedLines } from "../../lib/monaco";
import { addAttachment } from "../../state/claude";
import { setPanel } from "../../state/ui";
import { focusComposer } from "./focus";

/** Add something to the message and go on writing it. */
export function addToMessage(attachment: Attachment) {
  setPanel("claude", true);
  addAttachment(attachment);
  focusComposer();
}

/** Add a notebook cell, or only some of its lines. */
export function addCell(cell: Pick<Extract<Attachment, { kind: "cell" }>, "path" | "cell" | "number" | "language">, code: string, lines: Lines | null) {
  addToMessage({ kind: "cell", ...cell, lines: lines ?? undefined, code: lines ? code.split("\n").slice(lines[0] - 1, lines[1]).join("\n") : code });
}

/** `add` gets the selected lines, or null for everything. */
export function offerLines(editor: monaco.editor.IStandaloneCodeEditor, add: (lines: Lines | null) => void): monaco.IDisposable {
  const run = () => {
    hide();
    add(selectedLines(editor));
  };

  const button = document.createElement("button");
  button.className = "add-lines";
  button.title = "Add these lines to your message for Claude";
  button.innerHTML = "Add to Claude <kbd>⌘L</kbd>";
  // The editor keeps its focus and its selection.
  button.addEventListener("mousedown", (e) => e.preventDefault());
  button.addEventListener("click", run);

  let at: monaco.IPosition | null = null;
  const widget: monaco.editor.IContentWidget = {
    allowEditorOverflow: true,
    getId: () => "claude.addLines",
    getDomNode: () => button,
    getPosition: () => at && { position: at, preference: [monaco.editor.ContentWidgetPositionPreference.ABOVE, monaco.editor.ContentWidgetPositionPreference.BELOW] },
  };

  let timer: number | undefined;
  const hide = () => {
    window.clearTimeout(timer);
    if (at) editor.removeContentWidget(widget);
    at = null;
  };
  // Once the selection rests, and only for whole lines: a double-clicked word is rarely meant for Claude.
  const show = () => {
    const sel = editor.getSelection();
    const model = editor.getModel();
    if (!sel || !model || sel.isEmpty() || !editor.hasTextFocus()) return;
    if (sel.startLineNumber === sel.endLineNumber && model.getValueInRange(sel).trim() !== model.getLineContent(sel.startLineNumber).trim()) return;
    at = { lineNumber: sel.startLineNumber, column: model.getLineFirstNonWhitespaceColumn(sel.startLineNumber) || 1 };
    editor.addContentWidget(widget);
  };

  const parts = [
    editor.addAction({
      id: "claude.addLines",
      label: "Add to Claude",
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyL],
      contextMenuGroupId: "0_claude",
      contextMenuOrder: 1,
      run,
    }),
    editor.onDidChangeCursorSelection(() => {
      hide();
      timer = window.setTimeout(show, 300);
    }),
    editor.onDidBlurEditorText(hide),
  ];
  return {
    dispose() {
      hide();
      for (const part of parts) part.dispose();
    },
  };
}
