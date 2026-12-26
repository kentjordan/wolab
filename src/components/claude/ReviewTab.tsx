// A plan or a change from Claude at full size, as an editor tab.
import { useEffect, useRef, useState } from "react";
import { countLines, toolVerb } from "../../lib/claudeTools";
import { monaco } from "../../lib/monaco";
import { relative } from "../../lib/paths";
import { useStore } from "../../lib/store";
import { respondPermission } from "../../state/claude";
import type { ReviewDoc } from "../../state/editor";
import { projectStore } from "../../state/project";
import { uiStore } from "../../state/ui";
import { Markdown } from "../common/Markdown";
import { ChevronDown, ChevronUp } from "../icons";
import { ApprovalDecision, PlanDecision } from "./Decision";
import type { useRespond } from "./scope";

type DiffDoc = Extract<ReviewDoc, { kind: "diff" }>;

const PLAN_STATUS = { pending: "Needs approval", allowed: "Approved", session: "Approved", always: "Approved", denied: "Revising", cancelled: "Cancelled" };
const DIFF_STATUS = { pending: "Needs approval", allowed: "Allowed", session: "Allowed", always: "Allowed", denied: "Denied", cancelled: "Cancelled" };

export function ReviewTab({ doc }: { doc: ReviewDoc }) {
  const root = useStore(projectStore, (s) => s.root) ?? "";
  const respond: ReturnType<typeof useRespond> = (id, decision, opts) => respondPermission(id, decision, opts, doc.conversationId);
  const pending = doc.status === "pending";
  const label = doc.status && (doc.kind === "diff" ? DIFF_STATUS[doc.status] : doc.status === "denied" && !doc.latest ? "Sent back" : PLAN_STATUS[doc.status]);
  const status = label && <span className={`perm-status ${doc.status}`}>{label}</span>;
  const decision = { id: doc.requestId, suggestions: doc.suggestions, respond };

  if (doc.kind === "plan") {
    return (
      <div className="review">
        <div className="editor-toolbar">
          <div className="breadcrumbs">
            <span className="crumb">Plan</span>
            <span className="crumb last">{doc.title}</span>
          </div>
          <div className="toolbar-actions">{status}</div>
        </div>
        <div className="review-scroll" key={doc.requestId}>
          <article className="review-page">
            <Markdown text={doc.text} />
          </article>
        </div>
        {pending && (
          <div className="review-footer plan">
            <PlanDecision {...decision} />
          </div>
        )}
      </div>
    );
  }
  const name = relative(root, doc.file);
  return (
    <div className="review">
      <DiffBody doc={doc} name={name} status={status} />
      {pending && (
        <div className="review-footer">
          <span className="review-question">
            Allow Claude to <b>{toolVerb(doc.toolName).toLowerCase()}</b> <span className="perm-target">{name}</span>?
          </span>
          <ApprovalDecision {...decision} />
        </div>
      )}
    </div>
  );
}

const EDITOR_OPTIONS = {
  readOnly: true,
  automaticLayout: true,
  fontFamily: '"JetBrains Mono", "SF Mono", Menlo, Monaco, monospace',
  fontSize: 13,
  lineHeight: 20,
  minimap: { enabled: false },
  scrollBeyondLastLine: false,
  padding: { top: 8 },
} satisfies monaco.editor.IStandaloneEditorConstructionOptions;

interface DiffInfo {
  added: number;
  removed: number;
  /** Separate places that changed. */
  changes: number;
}

function DiffBody({ doc, name, status }: { doc: DiffDoc; name: string; status: React.ReactNode }) {
  const theme = useStore(uiStore, (s) => s.theme);
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<monaco.editor.IStandaloneDiffEditor | null>(null);
  const [info, setInfo] = useState<DiffInfo | null>(null);
  const { original, modified, language } = doc;

  useEffect(() => monaco.editor.setTheme(theme === "light" ? "agentic-light" : "agentic-dark"), [theme]);

  useEffect(() => {
    setInfo(null);
    // A new or deleted text has only one side: show it as a whole, marked.
    if (!original || !modified) {
      const added = !original;
      const model = monaco.editor.createModel(original || modified, language);
      const ed = monaco.editor.create(host.current!, { ...EDITOR_OPTIONS, model, renderLineHighlight: "none" });
      const lines = countLines(original || modified);
      if (lines) {
        ed.createDecorationsCollection([
          {
            range: new monaco.Range(1, 1, lines, 1),
            options: { isWholeLine: true, className: added ? "review-add" : "review-del", linesDecorationsClassName: added ? "review-sign add" : "review-sign del" },
          },
        ]);
      }
      setInfo({ added: added ? lines : 0, removed: added ? 0 : lines, changes: 1 });
      return () => {
        ed.dispose();
        model.dispose();
      };
    }

    const model = { original: monaco.editor.createModel(original, language), modified: monaco.editor.createModel(modified, language) };
    const ed = monaco.editor.createDiffEditor(host.current!, { ...EDITOR_OPTIONS, renderOverviewRuler: false, renderMarginRevertIcon: false });
    editor.current = ed;
    let shown = false;
    const sub = ed.onDidUpdateDiff(() => {
      const changes = ed.getLineChanges() ?? [];
      const size = (from: number, to: number) => (to >= from && to > 0 ? to - from + 1 : 0);
      setInfo({
        added: changes.reduce((n, c) => n + size(c.modifiedStartLineNumber, c.modifiedEndLineNumber), 0),
        removed: changes.reduce((n, c) => n + size(c.originalStartLineNumber, c.originalEndLineNumber), 0),
        changes: changes.length,
      });
      if (!shown && changes.length) ed.getModifiedEditor().revealLineInCenter(Math.max(1, changes[0].modifiedStartLineNumber));
      shown = true;
    });
    ed.setModel(model);
    return () => {
      editor.current = null;
      sub.dispose();
      ed.dispose();
      model.original.dispose();
      model.modified.dispose();
    };
  }, [original, modified, language]);

  return (
    <>
      <div className="editor-toolbar">
        <div className="breadcrumbs">
          {name.split("/").map((c, i, all) => (
            <span key={i} className={i === all.length - 1 ? "crumb last" : "crumb"}>
              {c}
            </span>
          ))}
          {doc.part && <span className="crumb-state">{doc.part}</span>}
        </div>
        <div className="toolbar-actions">
          {info && (
            <span className="diffstat">
              <span className="add">+{info.added}</span> <span className="del">−{info.removed}</span>
            </span>
          )}
          {info && info.changes > 1 && (
            <>
              <button className="icon-btn" title="Previous change" aria-label="Previous change" onClick={() => editor.current?.goToDiff("previous")}>
                <ChevronUp size={14} />
              </button>
              <button className="icon-btn" title="Next change" aria-label="Next change" onClick={() => editor.current?.goToDiff("next")}>
                <ChevronDown size={14} />
              </button>
            </>
          )}
          {status}
        </div>
      </div>
      <div className="review-diff" ref={host} />
    </>
  );
}
