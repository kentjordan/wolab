// A small Monaco SQL editor for the database Query tab: ⌘↵ runs the selection
// (or the whole buffer), and table/column names are offered as completions.
import { useEffect, useRef } from "react";
import { monaco } from "../../../lib/monaco";
import { useStore } from "../../../lib/store";
import { uiStore } from "../../../state/ui";

export interface SqlEditorApi {
  /** The selected text, or the whole buffer when nothing is selected. */
  runnableText(): string;
  setValue(text: string): void;
  focus(): void;
}

interface Schema {
  tables: string[];
  columns: string[];
}

// Completion data per editor model (the provider is registered once, globally).
const schemas = new Map<string, Schema>();
let providerRegistered = false;

function ensureCompletionProvider() {
  if (providerRegistered) return;
  providerRegistered = true;
  monaco.languages.registerCompletionItemProvider("sql", {
    provideCompletionItems(model, position) {
      const schema = schemas.get(model.uri.toString());
      if (!schema) return { suggestions: [] };
      const word = model.getWordUntilPosition(position);
      const range = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn);
      const quote = (n: string) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(n) ? n : `"${n.replace(/"/g, '""')}"`);
      return {
        suggestions: [
          ...schema.tables.map((t) => ({ label: t, kind: monaco.languages.CompletionItemKind.Struct, insertText: quote(t), range, detail: "table" })),
          ...schema.columns.map((c) => ({ label: c, kind: monaco.languages.CompletionItemKind.Field, insertText: quote(c), range, detail: "column" })),
        ],
      };
    },
  });
}

let editorSeq = 0;

export function SqlEditor({
  initialValue,
  onChange,
  onRun,
  onReady,
  tables,
  columns,
}: {
  initialValue: string;
  onChange: (value: string) => void;
  onRun: (sql: string) => void;
  onReady?: (api: SqlEditorApi) => void;
  tables: string[];
  columns: string[];
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const handlers = useRef({ onChange, onRun });
  handlers.current = { onChange, onRun };
  const uriRef = useRef(monaco.Uri.parse(`inmemory://data-query/${++editorSeq}.sql`));
  const theme = useStore(uiStore, (s) => s.theme);

  useEffect(() => {
    ensureCompletionProvider();
    const host = hostRef.current!;
    const model = monaco.editor.createModel(initialValue, "sql", uriRef.current);
    const editor = monaco.editor.create(host, {
      model,
      theme: uiStore.get().theme === "light" ? "agentic-light" : "agentic-dark",
      fontFamily: '"JetBrains Mono", "SF Mono", Menlo, monospace',
      fontSize: 12.5,
      lineHeight: 19,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      lineNumbers: "on",
      lineNumbersMinChars: 3,
      glyphMargin: false,
      folding: false,
      renderLineHighlight: "line",
      lineDecorationsWidth: 6,
      wordWrap: "on",
      automaticLayout: false,
      padding: { top: 8, bottom: 8 },
      fixedOverflowWidgets: true,
      overviewRulerLanes: 0,
      scrollbar: { verticalScrollbarSize: 8, horizontalScrollbarSize: 8, alwaysConsumeMouseWheel: false },
      stickyScroll: { enabled: false },
      tabSize: 2,
    });
    editorRef.current = editor;
    const runnable = () => {
      const sel = editor.getSelection();
      const text = sel && !sel.isEmpty() ? model.getValueInRange(sel) : model.getValue();
      return text;
    };
    // Not `addCommand`: its keys count for all editors, and the newest one gets them.
    const runAction = editor.addAction({
      id: "sql.run",
      label: "Run the Query",
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, monaco.KeyMod.Shift | monaco.KeyCode.Enter],
      run: () => handlers.current.onRun(runnable()),
    });
    const sub = model.onDidChangeContent(() => handlers.current.onChange(model.getValue()));
    const ro = new ResizeObserver(() => editor.layout({ width: host.clientWidth, height: host.clientHeight }));
    ro.observe(host);
    onReady?.({
      runnableText: runnable,
      setValue: (text) => {
        model.pushEditOperations([], [{ range: model.getFullModelRange(), text }], () => null);
        editor.setPosition(model.getPositionAt(text.length));
      },
      focus: () => editor.focus(),
    });
    return () => {
      ro.disconnect();
      sub.dispose();
      runAction.dispose();
      editor.dispose();
      model.dispose();
      schemas.delete(uriRef.current.toString());
      editorRef.current = null;
    };
    // The editor is created once; later prop changes are applied through refs/effects.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    schemas.set(uriRef.current.toString(), { tables, columns });
  }, [tables, columns]);

  useEffect(() => {
    monaco.editor.setTheme(theme === "light" ? "agentic-light" : "agentic-dark");
  }, [theme]);

  return <div className="db-editor-host" ref={hostRef} />;
}
