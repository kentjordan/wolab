import { useEffect, useRef } from "react";
import { monaco } from "../../lib/monaco";
import { useStore } from "../../lib/store";
import { closeDiff, uiStore } from "../../state/ui";
import { X } from "../icons";

/** Modal side-by-side diff (used to compare disk changes with unsaved edits). */
export function DiffView() {
  const diff = useStore(uiStore, (s) => s.diff);
  const theme = useStore(uiStore, (s) => s.theme);
  const hostRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!diff || !hostRef.current) return;
    const editor = monaco.editor.createDiffEditor(hostRef.current, {
      readOnly: true,
      automaticLayout: true,
      renderSideBySide: true,
      theme: theme === "light" ? "agentic-light" : "agentic-dark",
      fontFamily: '"JetBrains Mono", "SF Mono", Menlo, monospace',
      fontSize: 12.5,
      minimap: { enabled: false },
    });
    const original = monaco.editor.createModel(diff.original, diff.language);
    const modified = monaco.editor.createModel(diff.modified, diff.language);
    editor.setModel({ original, modified });
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && closeDiff();
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      editor.dispose();
      original.dispose();
      modified.dispose();
    };
  }, [diff, theme]);

  if (!diff) return null;
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && closeDiff()}>
      <div className="diff-modal">
        <div className="diff-head">
          <span>{diff.title}</span>
          <button className="icon-btn" onClick={closeDiff} aria-label="Close">
            <X size={14} />
          </button>
        </div>
        <div className="diff-labels">
          <span>On disk</span>
          <span>Your edits</span>
        </div>
        <div ref={hostRef} className="diff-host" />
      </div>
    </div>
  );
}
