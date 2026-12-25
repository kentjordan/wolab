// A cell's code: its editor or, when collapsed, only the first line.
// Double-clicking the line numbers collapses it.
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { reducedMotion } from "../../lib/flip";
import { monaco } from "../../lib/monaco";
import { useStore } from "../../lib/store";
import { uiStore } from "../../state/ui";
import { CellEditor, type CellEditorProps } from "./CellEditor";

interface CodeBoxProps extends Omit<CellEditorProps, "onFold" | "focusKey"> {
  collapsed: boolean;
  onCollapse: (collapsed: boolean) => void;
  /** What to show for collapsed code instead of its first line. */
  label?: string;
}

/** `text` with the editor's colours, as HTML. */
function useColorized(text: string, language: string) {
  const theme = useStore(uiStore, (s) => s.theme);
  const [html, setHtml] = useState<{ text: string; html: string } | null>(null);
  useEffect(() => {
    let current = true;
    void monaco.editor.colorize(text, language, { tabSize: 4 }).then((out) => {
      if (current) setHtml({ text, html: out.replace(/<br\s*\/?>$/, "") });
    });
    return () => {
      current = false;
    };
  }, [text, language, theme]);
  return html?.text === text ? html.html : null;
}

export const CodeBox = memo(function CodeBox({ collapsed, onCollapse, label, ...editor }: CodeBoxProps) {
  const box = useRef<HTMLDivElement>(null);
  const fold = useRef<HTMLButtonElement>(null);
  const heightBefore = useRef<number | null>(null);
  const [focusKey, setFocusKey] = useState(0);
  const folded = collapsed && editor.code.trim() !== "";
  // A cell that is collapsed from the start gets its editor when it is first opened.
  const [opened, setOpened] = useState(!folded);
  if (!folded && !opened) setOpened(true);

  const toggle = useCallback(
    (next: boolean) => {
      heightBefore.current = box.current?.offsetHeight ?? null;
      if (!next) setFocusKey((k) => k + 1);
      onCollapse(next);
    },
    [onCollapse],
  );
  const onFold = useCallback(() => toggle(true), [toggle]);

  useLayoutEffect(() => {
    const el = box.current;
    const from = heightBefore.current;
    heightBefore.current = null;
    if (!el || from === null) return;
    if (folded) fold.current?.focus({ preventScroll: true });
    if (!reducedMotion()) el.animate([{ height: `${from}px` }, { height: `${el.offsetHeight}px` }], { duration: 200, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" });
  }, [folded]);

  return (
    <div ref={box} className={`nb-code${folded ? " collapsed" : ""}`}>
      {opened && (
        <div className="nb-code-editor" inert={folded}>
          <CellEditor {...editor} onFold={onFold} focusKey={focusKey} />
        </div>
      )}
      {folded && <FoldedCode ref={fold} code={editor.code} language={editor.language ?? "python"} label={label} onOpen={() => toggle(false)} onRun={editor.onRun} />}
    </div>
  );
});

function FoldedCode({
  ref,
  code,
  language,
  label,
  onOpen,
  onRun,
}: {
  ref: React.Ref<HTMLButtonElement>;
  code: string;
  language: string;
  label?: string;
  onOpen: () => void;
  onRun: (advance: boolean) => void;
}) {
  const lines = code.trimEnd().split("\n");
  const first = Math.max(0, lines.findIndex((l) => l.trim()));
  const more = lines.length - 1;
  const html = useColorized(lines[first], language);
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey || e.shiftKey)) return;
    e.preventDefault();
    onRun(e.shiftKey);
  };
  return (
    // The end of a double click that collapsed the code must not open it again.
    <button ref={ref} className="nb-fold" aria-expanded={false} title="Show the code" onClick={(e) => e.detail < 2 && onOpen()} onKeyDown={onKeyDown}>
      <span className="nb-fold-num">{first + 1}</span>
      {label ? (
        <span className="nb-fold-label">{label}</span>
      ) : html !== null ? (
        <span className="nb-fold-code" dangerouslySetInnerHTML={{ __html: html }} />
      ) : (
        <span className="nb-fold-code">{lines[first]}</span>
      )}
      {more > 0 && (
        <span className="nb-fold-more">
          {more} more line{more === 1 ? "" : "s"}
        </span>
      )}
    </button>
  );
}
