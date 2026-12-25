// Shows a change right in the code editor: the lines that are gone in red where
// they were, the new ones in green.
import { diffLines } from "../../lib/lineDiff";
import { monaco } from "../../lib/monaco";

interface Removed {
  /** The line of the current code they were behind (0: at the start). */
  after: number;
  lines: string[];
}

function changes(before: string, after: string) {
  const added: monaco.Range[] = [];
  const removed: Removed[] = [];
  let line = 0;
  for (const op of diffLines(before, after)) {
    if (op.type === "del") {
      const last = removed[removed.length - 1];
      if (last?.after === line) last.lines.push(op.text);
      else removed.push({ after: line, lines: [op.text] });
      continue;
    }
    line++;
    if (op.type === "add") added.push(new monaco.Range(line, 1, line, 1));
  }
  // A new cell replaces nothing.
  return { added, removed: before ? removed : [] };
}

export class InlineDiff implements monaco.IDisposable {
  private readonly added: monaco.editor.IEditorDecorationsCollection;
  private readonly layoutSub: monaco.IDisposable;
  private removed: { after: number; node: HTMLElement; margin: HTMLElement }[] = [];
  private zones: string[] = [];
  /** What `removed` was drawn from. */
  private drawn = "";
  private width = 0;

  constructor(private readonly editor: monaco.editor.ICodeEditor) {
    this.added = editor.createDecorationsCollection();
    // Lines wrap anew in another width.
    this.layoutSub = editor.onDidLayoutChange((info) => {
      if (info.contentWidth !== this.width && this.removed.length) this.place();
    });
  }

  /** Show how `after`, the editor's code, came about from `before`; null: no change to show. */
  show(before: string | null, after: string) {
    const { added, removed } = before === null ? { added: [], removed: [] } : changes(before, after);
    this.added.set(added.map((range) => ({ range, options: { isWholeLine: true, className: "cell-diff-added", linesDecorationsClassName: "cell-diff-gutter" } })));
    const drawn = JSON.stringify(removed);
    if (drawn === this.drawn) return;
    this.drawn = drawn;
    void this.draw(removed, drawn);
  }

  private async draw(removed: Removed[], drawn: string) {
    const language = this.editor.getModel()?.getLanguageId() ?? "plaintext";
    const html = await Promise.all(removed.map((r) => monaco.editor.colorize(r.lines.join("\n"), language, { tabSize: 4 })));
    if (drawn !== this.drawn) return; // changed again meanwhile
    this.removed = removed.map(({ after }, i) => {
      const node = document.createElement("div");
      node.className = "cell-diff-removed";
      node.innerHTML = html[i].replace(/<br\s*\/?>$/, "");
      this.editor.applyFontInfo(node);
      const margin = document.createElement("div");
      margin.className = "cell-diff-removed-margin";
      return { after, node, margin };
    });
    this.place();
  }

  /** Put the removed lines between the others, as high as they are. */
  private place() {
    const host = this.editor.getContainerDomNode();
    const lineHeight = this.editor.getOption(monaco.editor.EditorOption.lineHeight);
    this.width = this.editor.getLayoutInfo().contentWidth;
    const ruler = document.createElement("div");
    ruler.style.cssText = `position:absolute;visibility:hidden;width:${this.width}px`;
    host.append(ruler);
    this.editor.changeViewZones((accessor) => {
      for (const id of this.zones) accessor.removeZone(id);
      this.zones = this.removed.map(({ after, node, margin }) => {
        node.removeAttribute("style");
        this.editor.applyFontInfo(node);
        ruler.replaceChildren(node);
        const heightInPx = Math.max(lineHeight, node.offsetHeight);
        return accessor.addZone({ afterLineNumber: after, heightInPx, domNode: node, marginDomNode: margin });
      });
    });
    ruler.remove();
  }

  dispose() {
    this.drawn = "";
    this.layoutSub.dispose();
  }
}
