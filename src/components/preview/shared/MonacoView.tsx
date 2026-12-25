// Read-only Monaco editor for raw/formatted views inside viewers.
import { useEffect, useRef } from "react";
import { monaco } from "../../../lib/monaco";
import { useStore } from "../../../lib/store";
import { uiStore } from "../../../state/ui";
import { useKeptRef } from "./useKept";
import "./shared.css";

export interface MonacoMarker {
  line: number;
  column?: number;
  message: string;
}

export interface MonacoViewProps {
  /** The file shown: its position is kept while it is open. */
  path: string;
  value: string;
  language: string;
  /** Error location to highlight (1-based). */
  marker?: MonacoMarker | null;
  /** Reveal this line whenever `revealToken` changes. */
  revealLine?: number;
  revealToken?: number;
  wordWrap?: boolean;
  minimap?: boolean;
}

const themeName = (t: string) => (t === "light" ? "agentic-light" : "agentic-dark");

export function MonacoView({ path, value, language, marker, revealLine, revealToken, wordWrap, minimap = true }: MonacoViewProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const modelRef = useRef<monaco.editor.ITextModel | null>(null);
  const decoRef = useRef<monaco.editor.IEditorDecorationsCollection | null>(null);
  const place = useKeptRef<monaco.editor.ICodeEditorViewState | null>(path, "view", null);
  const theme = useStore(uiStore, (s) => s.theme);

  useEffect(() => {
    const model = monaco.editor.createModel(value, language);
    modelRef.current = model;
    const editor = monaco.editor.create(hostRef.current!, {
      model,
      readOnly: true,
      domReadOnly: true,
      readOnlyMessage: { value: "Preview is read-only. Switch to Source to edit." },
      theme: themeName(uiStore.get().theme),
      automaticLayout: true,
      fontFamily: '"JetBrains Mono", "SF Mono", Menlo, Monaco, monospace',
      fontSize: 12.5,
      lineHeight: 19,
      minimap: { enabled: minimap, renderCharacters: false, maxColumn: 100 },
      scrollBeyondLastLine: false,
      renderLineHighlight: "none",
      folding: true,
      showFoldingControls: "mouseover",
      glyphMargin: false,
      wordWrap: wordWrap ? "on" : "off",
      padding: { top: 8 },
      stickyScroll: { enabled: true },
      guides: { indentation: true },
      contextmenu: true,
      fixedOverflowWidgets: true,
      "semanticHighlighting.enabled": false,
    });
    editorRef.current = editor;
    decoRef.current = editor.createDecorationsCollection();
    if (place.current) editor.restoreViewState(place.current);
    return () => {
      place.current = editor.saveViewState();
      editor.dispose();
      model.dispose();
      editorRef.current = null;
      modelRef.current = null;
    };
    // The editor is created once; later prop changes are applied below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // New content (file changed on disk): keep scroll and folding where possible.
  useEffect(() => {
    const editor = editorRef.current;
    const model = modelRef.current;
    if (!editor || !model || model.getValue() === value) return;
    const view = editor.saveViewState();
    model.setValue(value);
    if (view) editor.restoreViewState(view);
  }, [value]);

  useEffect(() => {
    const model = modelRef.current;
    if (model && model.getLanguageId() !== language) monaco.editor.setModelLanguage(model, language);
  }, [language]);

  useEffect(() => {
    editorRef.current?.updateOptions({ wordWrap: wordWrap ? "on" : "off", minimap: { enabled: minimap } });
  }, [wordWrap, minimap]);

  useEffect(() => {
    monaco.editor.setTheme(themeName(theme));
  }, [theme]);

  useEffect(() => {
    const model = modelRef.current;
    const deco = decoRef.current;
    if (!model || !deco) return;
    if (!marker) {
      monaco.editor.setModelMarkers(model, "preview", []);
      deco.clear();
      return;
    }
    const line = Math.min(Math.max(1, marker.line), model.getLineCount());
    const col = Math.max(1, marker.column ?? 1);
    monaco.editor.setModelMarkers(model, "preview", [
      {
        severity: monaco.MarkerSeverity.Error,
        message: marker.message,
        startLineNumber: line,
        startColumn: col,
        endLineNumber: line,
        endColumn: Math.max(col + 1, model.getLineMaxColumn(line)),
      },
    ]);
    deco.set([
      {
        range: new monaco.Range(line, 1, line, 1),
        options: { isWholeLine: true, className: "pv-monaco-error-line" },
      },
    ]);
  }, [marker, value]);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !revealLine || !revealToken) return;
    editor.revealLineInCenter(revealLine);
    editor.setPosition({ lineNumber: revealLine, column: 1 });
  }, [revealLine, revealToken]);

  return <div ref={hostRef} className="pv-monaco" />;
}
