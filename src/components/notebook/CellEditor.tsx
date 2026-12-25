// A Monaco editor sized to its content, used for each notebook cell.
import { memo, useEffect, useRef, useState } from "react";
import type { Lines } from "../../lib/attachments";
import { minimalEdit, monaco } from "../../lib/monaco";
import { useStore } from "../../lib/store";
import { uiStore } from "../../state/ui";
import { offerLines } from "../claude/addLines";
import { InlineDiff } from "./inlineDiff";

export interface CellEditorProps {
  cellId: string;
  code: string;
  /** Monaco language (default python). */
  language?: string;
  /** The code before a change from outside, to show what is different ("" for a new cell). */
  before?: string;
  autoFocus?: boolean;
  onChange: (code: string) => void;
  onRun: (advance: boolean) => void;
  onFocus?: () => void;
  onEscape?: () => void;
  /** Add these lines, or all, to the message for Claude. */
  onAddLines: (lines: Lines | null) => void;
  /** The line numbers were double-clicked. */
  onFold?: () => void;
  /** Focuses the editor whenever it changes. */
  focusKey?: number;
}

const LINE_HEIGHT = 19;

/** Numbers the editors: cell ids are only unique within one notebook. */
let editorCount = 0;

export const CellEditor = memo(function CellEditor({ cellId, code, language = "python", before, autoFocus, onChange, onRun, onFocus, onEscape, onAddLines, onFold, focusKey }: CellEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const diffRef = useRef<InlineDiff | null>(null);
  const handlers = useRef({ onChange, onRun, onFocus, onEscape, onAddLines, onFold });
  handlers.current = { onChange, onRun, onFocus, onEscape, onAddLines, onFold };
  const applyingExternal = useRef(false);
  const theme = useStore(uiStore, (s) => s.theme);
  // Close to the final height, so the notebook doesn't jump when the editor appears.
  const [initialHeight] = useState(() => code.split("\n").length * LINE_HEIGHT + 12);

  useEffect(() => {
    const host = hostRef.current!;
    const ext = language === "python" ? "py" : language === "markdown" ? "md" : "txt";
    const model = monaco.editor.createModel(code, language, monaco.Uri.parse(`inmemory://cell/${++editorCount}.${ext}`));
    model.updateOptions({ tabSize: 4, insertSpaces: true });
    const editor = monaco.editor.create(host, {
      model,
      theme: uiStore.get().theme === "light" ? "agentic-light" : "agentic-dark",
      fontFamily: '"JetBrains Mono", "SF Mono", Menlo, monospace',
      fontSize: 12.5,
      lineHeight: LINE_HEIGHT,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      scrollbar: { vertical: "hidden", horizontal: "auto", alwaysConsumeMouseWheel: false, horizontalScrollbarSize: 6 },
      overviewRulerLanes: 0,
      hideCursorInOverviewRuler: true,
      lineNumbers: "on",
      lineNumbersMinChars: 3,
      glyphMargin: false,
      folding: false,
      renderLineHighlight: "none",
      lineDecorationsWidth: 6,
      wordWrap: "on",
      automaticLayout: false,
      padding: { top: 6, bottom: 6 },
      fixedOverflowWidgets: true,
      contextmenu: true,
      guides: { indentation: false },
      stickyScroll: { enabled: false },
    });
    editorRef.current = editor;
    diffRef.current = new InlineDiff(editor);

    const layout = () => {
      if (!host.clientWidth) return; // behind another tab
      const height = Math.max(LINE_HEIGHT + 12, editor.getContentHeight());
      host.style.height = `${height}px`;
      editor.layout({ width: host.clientWidth, height });
    };
    const sizeSub = editor.onDidContentSizeChange(layout);
    const ro = new ResizeObserver(layout);
    ro.observe(host);
    layout();

    const changeSub = model.onDidChangeContent(() => {
      if (!applyingExternal.current) handlers.current.onChange(model.getValue());
    });
    const focusSub = editor.onDidFocusEditorText(() => handlers.current.onFocus?.());
    // Not `addCommand`: its keys count for all editors, and the newest one gets them.
    const actions = [
      editor.addAction({
        id: "cell.runAndAdvance",
        label: "Run the Cell and Go to the Next",
        keybindings: [monaco.KeyMod.Shift | monaco.KeyCode.Enter],
        run: () => handlers.current.onRun(true),
      }),
      editor.addAction({
        id: "cell.run",
        label: "Run the Cell",
        keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter],
        run: () => handlers.current.onRun(false),
      }),
      editor.addAction({
        id: "cell.leave",
        label: "Leave the Cell",
        keybindings: [monaco.KeyCode.Escape],
        keybindingContext: "!suggestWidgetVisible && !findWidgetVisible && !editorHasMultipleSelections",
        run: () => {
          (document.activeElement as HTMLElement | null)?.blur();
          handlers.current.onEscape?.();
        },
      }),
      offerLines(editor, (lines) => handlers.current.onAddLines(lines)),
    ];
    if (autoFocus) editor.focus();

    // Both clicks of a double click have to be on the line numbers: the first
    // one may have been on something else that made room for the editor.
    let pressed = false;
    const onNumbers = (e: MouseEvent) => e.button === 0 && e.clientX - host.getBoundingClientRect().left < editor.getLayoutInfo().contentLeft;
    const onPress = (e: MouseEvent) => {
      if (e.detail < 2) pressed = onNumbers(e);
    };
    const onDoubleClick = (e: MouseEvent) => {
      if (!pressed || !onNumbers(e) || !handlers.current.onFold) return;
      pressed = false;
      // The first click selected the line.
      editor.setPosition({ lineNumber: editor.getSelection()?.startLineNumber ?? 1, column: 1 });
      handlers.current.onFold();
    };
    host.addEventListener("mousedown", onPress, true);
    host.addEventListener("dblclick", onDoubleClick, true);
    host.querySelector(".margin")?.setAttribute("title", "Double-click to collapse the code");

    return () => {
      host.removeEventListener("mousedown", onPress, true);
      host.removeEventListener("dblclick", onDoubleClick, true);
      ro.disconnect();
      sizeSub.dispose();
      changeSub.dispose();
      focusSub.dispose();
      for (const action of actions) action.dispose();
      diffRef.current?.dispose();
      editor.dispose();
      model.dispose();
    };
    // The editor is created once per cell; later code changes arrive via the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cellId, language]);

  useEffect(() => {
    if (focusKey) editorRef.current?.focus();
  }, [focusKey]);

  // Apply code changes that did not originate in this editor (agent / file edits).
  // Only the part that differs, so the cursor and the selection stay where they are.
  useEffect(() => {
    const model = editorRef.current?.getModel();
    const edit = model && minimalEdit(model, code);
    if (!edit) return;
    applyingExternal.current = true;
    model.pushEditOperations([], [{ range: edit.range, text: edit.text }], () => null);
    applyingExternal.current = false;
  }, [code]);

  useEffect(() => {
    diffRef.current?.show(before ?? null, code);
  }, [before, code, cellId, language]);

  // Monaco themes are global; this keeps cells right if only notebooks are open.
  useEffect(() => {
    monaco.editor.setTheme(theme === "light" ? "agentic-light" : "agentic-dark");
  }, [theme]);

  return <div ref={hostRef} className="cell-editor" style={{ height: initialHeight }} />;
});
