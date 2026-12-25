// Monaco bootstrap: bundled web workers, themes and lightweight Python
// language features (outline, go-to-definition, formatting via ruff/black).
import * as monaco from "monaco-editor";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";
import JsonWorker from "monaco-editor/language/json/json.worker?worker";
import CssWorker from "monaco-editor/language/css/css.worker?worker";
import HtmlWorker from "monaco-editor/language/html/html.worker?worker";
import TsWorker from "monaco-editor/language/typescript/ts.worker?worker";
import { errorMessage, ipc } from "./ipc";
import { diffRange } from "./textDiff";
import { notify } from "../state/ui";

declare global {
  interface Window {
    MonacoEnvironment?: monaco.Environment;
  }
}

self.MonacoEnvironment = {
  getWorker(_workerId: string, label: string) {
    switch (label) {
      case "json":
        return new JsonWorker();
      case "css":
      case "scss":
      case "less":
        return new CssWorker();
      case "html":
      case "handlebars":
      case "razor":
        return new HtmlWorker();
      case "typescript":
      case "javascript":
        return new TsWorker();
      default:
        return new EditorWorker();
    }
  },
};

monaco.editor.defineTheme("agentic-dark", {
  base: "vs-dark",
  inherit: true,
  rules: [
    { token: "comment", foreground: "6b7080", fontStyle: "italic" },
    { token: "keyword", foreground: "c099ff" },
    { token: "string", foreground: "a8d08d" },
    { token: "number", foreground: "f0a070" },
    { token: "type", foreground: "7dcfff" },
    { token: "tag", foreground: "e0af68" },
    { token: "delimiter", foreground: "9aa0b4" },
  ],
  colors: {
    "editor.background": "#1a1b1f",
    "editor.foreground": "#d9dbe3",
    "editor.lineHighlightBackground": "#212229",
    "editor.lineHighlightBorder": "#00000000",
    "editorLineNumber.foreground": "#4a4d59",
    "editorLineNumber.activeForeground": "#a3a6b4",
    "editor.selectionBackground": "#3b4170",
    "editor.inactiveSelectionBackground": "#2d3150",
    "editorIndentGuide.background1": "#2a2c34",
    "editorIndentGuide.activeBackground1": "#454857",
    "editorGutter.background": "#1a1b1f",
    "editorWidget.background": "#202127",
    "editorWidget.border": "#30323b",
    "editorSuggestWidget.background": "#202127",
    "editorSuggestWidget.border": "#30323b",
    "editorSuggestWidget.selectedBackground": "#2e3242",
    "input.background": "#17181c",
    "input.border": "#30323b",
    "focusBorder": "#7c8cff",
    "minimap.background": "#1a1b1f",
    "scrollbarSlider.background": "#ffffff14",
    "scrollbarSlider.hoverBackground": "#ffffff24",
    "scrollbarSlider.activeBackground": "#ffffff30",
    "editorCursor.foreground": "#c8ccff",
    "diffEditor.insertedTextBackground": "#4cc38a22",
    "diffEditor.removedTextBackground": "#ef6b6b22",
    "menu.background": "#202127",
    "menu.foreground": "#d9dbe3",
    "menu.border": "#30323b",
    "menu.selectionBackground": "#2e3242",
    "menu.selectionForeground": "#ffffff",
    "menu.separatorBackground": "#30323b",
  },
});

monaco.editor.defineTheme("agentic-light", {
  base: "vs",
  inherit: true,
  rules: [
    { token: "comment", foreground: "8a8f9c", fontStyle: "italic" },
    { token: "keyword", foreground: "7c3aed" },
    { token: "string", foreground: "3f7d3a" },
    { token: "number", foreground: "b45309" },
    { token: "type", foreground: "0e7490" },
    { token: "tag", foreground: "a16207" },
  ],
  colors: {
    "editor.background": "#fdfdfc",
    "editor.lineHighlightBackground": "#f3f3f1",
    "editorLineNumber.foreground": "#b3b5bc",
    "editorLineNumber.activeForeground": "#55585f",
    "editorGutter.background": "#fdfdfc",
    "minimap.background": "#fdfdfc",
    "focusBorder": "#5b6cf0",
    "menu.background": "#ffffff",
    "menu.foreground": "#22242a",
    "menu.border": "#d9d9d5",
    "menu.selectionBackground": "#ecedfb",
    "menu.selectionForeground": "#22242a",
    "menu.separatorBackground": "#e6e6e2",
  },
});

// Monaco defines its colours on the editor element but puts the context menu
// beside it, in the container, where it would be transparent without them.
monaco.editor.onDidCreateEditor((editor) => editor.getContainerDomNode().classList.add("monaco-component"));

// ---------------------------------------------------------------------------
// Python language features
// ---------------------------------------------------------------------------

const DEF_RE = /^(\s*)(async\s+def|def|class)\s+([A-Za-z_]\w*)/;

function blockEnd(model: monaco.editor.ITextModel, startLine: number, indent: number): number {
  let end = startLine;
  const count = model.getLineCount();
  for (let i = startLine + 1; i <= count; i++) {
    const text = model.getLineContent(i);
    const trimmed = text.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const lineIndent = text.length - text.trimStart().length;
    if (lineIndent <= indent) break;
    end = i;
  }
  return end;
}

function cellLabel(model: monaco.editor.ITextModel, defLine: number, end: number): string {
  for (let i = defLine + 1; i <= end; i++) {
    const t = model.getLineContent(i).trim();
    if (t && !t.startsWith("#") && !t.startsWith("return")) return `cell: ${t.slice(0, 48)}`;
  }
  return "cell";
}

monaco.languages.registerDocumentSymbolProvider("python", {
  provideDocumentSymbols(model) {
    const roots: monaco.languages.DocumentSymbol[] = [];
    const stack: { indent: number; symbol: monaco.languages.DocumentSymbol; isClass: boolean }[] = [];
    const count = model.getLineCount();
    for (let line = 1; line <= count; line++) {
      const text = model.getLineContent(line);
      const m = DEF_RE.exec(text);
      const assign = !m && /^([A-Za-z_]\w*)\s*(:[^=]+)?=(?!=)/.exec(text);
      if (!m && !assign) continue;
      const indent = m ? m[1].length : 0;
      while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
      const parent = stack[stack.length - 1];
      let symbol: monaco.languages.DocumentSymbol;
      if (m) {
        const isClass = m[2] === "class";
        const end = blockEnd(model, line, indent);
        let name = m[3];
        if (name === "_" && /^\s*@app\.cell/.test(model.getLineContent(Math.max(1, line - 1)))) {
          name = cellLabel(model, line, end);
        }
        const col = text.indexOf(m[3], m[1].length + m[2].length) + 1;
        symbol = {
          name,
          detail: "",
          kind: isClass
            ? monaco.languages.SymbolKind.Class
            : parent?.isClass
              ? monaco.languages.SymbolKind.Method
              : monaco.languages.SymbolKind.Function,
          tags: [],
          range: new monaco.Range(line, 1, end, model.getLineMaxColumn(end)),
          selectionRange: new monaco.Range(line, col, line, col + m[3].length),
          children: [],
        };
        (parent ? parent.symbol.children! : roots).push(symbol);
        stack.push({ indent, symbol, isClass });
      } else if (assign && !parent) {
        const name = assign[1];
        symbol = {
          name,
          detail: "",
          kind: /^[A-Z_][A-Z0-9_]*$/.test(name)
            ? monaco.languages.SymbolKind.Constant
            : monaco.languages.SymbolKind.Variable,
          tags: [],
          range: new monaco.Range(line, 1, line, model.getLineMaxColumn(line)),
          selectionRange: new monaco.Range(line, 1, line, 1 + name.length),
        };
        roots.push(symbol);
      }
    }
    return roots;
  },
});

function findDefinition(model: monaco.editor.ITextModel, word: string): monaco.languages.Location | null {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(`^\\s*(?:async\\s+def|def|class)\\s+(${escaped})\\b`),
    new RegExp(`^(${escaped})\\s*(?::[^=]+)?=(?!=)`),
    new RegExp(`^\\s*(?:from\\s+\\S+\\s+)?import\\s+.*\\b(${escaped})\\b`),
  ];
  for (const re of patterns) {
    for (let line = 1; line <= model.getLineCount(); line++) {
      const text = model.getLineContent(line);
      const m = re.exec(text);
      if (m) {
        const col = text.indexOf(m[1]) + 1;
        return { uri: model.uri, range: new monaco.Range(line, col, line, col + word.length) };
      }
    }
  }
  return null;
}

monaco.languages.registerDefinitionProvider("python", {
  provideDefinition(model, position) {
    const word = model.getWordAtPosition(position)?.word;
    if (!word) return null;
    const local = findDefinition(model, word);
    if (local && local.range.startLineNumber !== position.lineNumber) return local;
    for (const other of monaco.editor.getModels()) {
      if (other === model || other.getLanguageId() !== "python") continue;
      const found = findDefinition(other, word);
      if (found) return found;
    }
    return local;
  },
});

/** First and last line of the selection. A line it only touches the start of doesn't count. */
export function selectedLines(editor: monaco.editor.ICodeEditor): [number, number] | null {
  const sel = editor.getSelection();
  if (!sel || sel.isEmpty()) return null;
  const touched = sel.endColumn === 1 && sel.endLineNumber > sel.startLineNumber;
  return [sel.startLineNumber, touched ? sel.endLineNumber - 1 : sel.endLineNumber];
}

/** A single edit turning the model's text into `text` (keeps cursor and undo sane). */
export function minimalEdit(model: monaco.editor.ITextModel, text: string): monaco.languages.TextEdit | null {
  const change = diffRange(model.getValue(), text);
  if (!change) return null;
  return {
    range: monaco.Range.fromPositions(model.getPositionAt(change.start), model.getPositionAt(change.oldEnd)),
    text: text.slice(change.start, change.newEnd),
  };
}

monaco.languages.registerDocumentFormattingEditProvider("python", {
  displayName: "ruff",
  async provideDocumentFormattingEdits(model) {
    if (model.uri.scheme !== "file") return []; // notebook cell editors have no file
    try {
      const formatted = await ipc.formatPython(model.uri.path, model.getValue());
      const edit = minimalEdit(model, formatted);
      return edit ? [edit] : [];
    } catch (err) {
      notify("error", "Format failed", errorMessage(err));
      return [];
    }
  },
});

export { monaco };
