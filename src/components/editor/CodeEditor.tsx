import { useEffect, useRef, useState } from "react";
import { monaco, selectedLines } from "../../lib/monaco";
import { useStore } from "../../lib/store";
import { editorStore, externalChangeListeners, getDoc, revealRequests } from "../../state/editor";
import { setEditorInstance } from "../../state/editorView";
import { uiStore } from "../../state/ui";
import { addToMessage, offerLines } from "../claude/addLines";
import { Sparkles } from "../icons";

/** The single Monaco instance; switches models as the active tab changes. */
export function CodeEditor({ visible }: { visible: boolean }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const currentPath = useRef<string | null>(null);
  const active = useStore(editorStore, (s) => s.active);
  const activeTab = useStore(editorStore, (s) => s.tabs.find((t) => t.path === s.active));
  const theme = useStore(uiStore, (s) => s.theme);
  const [flash, setFlash] = useState(0);

  useEffect(() => {
    const editor = monaco.editor.create(containerRef.current!, {
      model: null,
      theme: uiStore.get().theme === "light" ? "agentic-light" : "agentic-dark",
      automaticLayout: true,
      fontFamily: '"JetBrains Mono", "SF Mono", Menlo, Monaco, monospace',
      fontSize: 13,
      lineHeight: 20,
      fontLigatures: true,
      minimap: { enabled: true, renderCharacters: false, maxColumn: 100 },
      scrollBeyondLastLine: false,
      smoothScrolling: true,
      cursorBlinking: "smooth",
      cursorSmoothCaretAnimation: "on",
      renderLineHighlight: "all",
      bracketPairColorization: { enabled: true },
      guides: { bracketPairs: "active", indentation: true },
      stickyScroll: { enabled: true },
      padding: { top: 8 },
      rulers: [],
      wordWrap: "off",
      tabSize: 4,
      formatOnPaste: false,
      fixedOverflowWidgets: true,
      "semanticHighlighting.enabled": false,
    });
    editorRef.current = editor;
    setEditorInstance(editor);

    const cursorSub = editor.onDidChangeCursorSelection((e) => {
      const model = editor.getModel();
      if (!model) return;
      const sel = e.selection;
      const selected = sel.isEmpty() ? 0 : model.getValueLengthInRange(sel);
      uiStore.set({ cursor: { path: model.uri.path, line: sel.positionLineNumber, column: sel.positionColumn, selected, lines: selectedLines(editor) } });
    });
    const offer = offerLines(editor, (lines) => {
      const path = editor.getModel()?.uri.path;
      if (path) addToMessage({ kind: "file", path, lines: lines ?? undefined });
    });

    // Briefly highlight lines changed on disk by another process (e.g. Claude).
    let decorations = editor.createDecorationsCollection();
    let clearTimer: number | undefined;
    const onExternal = (path: string, startLine: number, endLine: number) => {
      if (editor.getModel()?.uri.path !== path) return;
      decorations.clear();
      decorations = editor.createDecorationsCollection([
        {
          range: new monaco.Range(startLine, 1, endLine, 1),
          options: { isWholeLine: true, className: "external-change-line", linesDecorationsClassName: "external-change-gutter" },
        },
      ]);
      const top = editor.getVisibleRanges()[0];
      if (top && (startLine < top.startLineNumber || startLine > top.endLineNumber)) editor.revealLineInCenterIfOutsideViewport(startLine);
      setFlash(Date.now());
      window.clearTimeout(clearTimer);
      clearTimer = window.setTimeout(() => decorations.clear(), 4000);
    };
    externalChangeListeners.add(onExternal);

    return () => {
      externalChangeListeners.delete(onExternal);
      window.clearTimeout(clearTimer);
      cursorSub.dispose();
      offer.dispose();
      setEditorInstance(null);
      editor.dispose();
    };
  }, []);

  useEffect(() => {
    monaco.editor.setTheme(theme === "light" ? "agentic-light" : "agentic-dark");
  }, [theme]);

  // Swap models when the active tab (or its loading state) changes.
  const ready = activeTab && !activeTab.loading && !activeTab.error;
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const prev = currentPath.current;
    if (prev && prev !== active) {
      const prevDoc = getDoc(prev);
      if (prevDoc) prevDoc.viewState = editor.saveViewState();
    }
    const doc = active ? getDoc(active) : undefined;
    if (!doc) {
      if (editor.getModel()) editor.setModel(null);
      currentPath.current = null;
      return;
    }
    if (editor.getModel() !== doc.model) {
      editor.setModel(doc.model);
      if (doc.viewState) editor.restoreViewState(doc.viewState);
    }
    currentPath.current = active;
    const line = active ? revealRequests.get(active) : undefined;
    if (active && line) {
      revealRequests.delete(active);
      editor.revealLineInCenter(line);
      editor.setPosition({ lineNumber: line, column: 1 });
    }
  }, [active, ready]);

  // Focus the editor when it becomes visible.
  useEffect(() => {
    if (visible && ready) {
      const id = window.setTimeout(() => editorRef.current?.focus(), 0);
      return () => window.clearTimeout(id);
    }
  }, [visible, ready, active]);

  const showFlash = activeTab && activeTab.externalAt > 0 && Date.now() - activeTab.externalAt < 3500;

  return (
    <div className="code-editor" style={{ display: visible ? "block" : "none" }}>
      <div ref={containerRef} className="monaco-host" />
      {showFlash && (
        <div key={`${activeTab.externalAt}-${flash}`} className="external-pill">
          <Sparkles size={12} /> Updated from disk
        </div>
      )}
    </div>
  );
}
