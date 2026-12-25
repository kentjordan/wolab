// marimo's failures as readable cards: Python exceptions, problems with the
// notebook's structure (duplicate names, cycles), and cells that did not run.
import { memo, useCallback, useMemo } from "react";
import { basename } from "../../lib/paths";
import { useStore } from "../../lib/store";
import type { NbError, NbExecution, NbRelated, NotebookSession } from "../../state/notebook";
import { revealNotebookCell } from "../../state/notebookNav";
import { projectStore } from "../../state/project";
import { CircleStop } from "../icons";
import { ErrorShell, PythonError, type CellRef } from "./ErrorCard";

/** marimo sends tracebacks as highlighted HTML; this is their text. */
export function tracebackText(html: string): string {
  return new DOMParser().parseFromString(html, "text/html").body.textContent ?? "";
}

function useCellRefs(session: NotebookSession, cellId: string) {
  const order = useStore(session.store, (s) => s.order);
  const otherCell = useCallback(
    (id: string): CellRef | null => {
      if (id === cellId) return null;
      const i = order.indexOf(id);
      return i < 0 ? { id: null, label: "A deleted cell" } : { id, label: `Cell ${i + 1}` };
    },
    [order, cellId],
  );
  const goTo = useCallback((id: string) => void revealNotebookCell(session.path, id), [session]);
  return { otherCell, goTo };
}

function CellLinks({ cells, goTo }: { cells: CellRef[]; goTo: (id: string) => void }) {
  if (!cells.length) return null;
  return (
    <div className="err-foot">
      {cells.map((c) => (
        <button key={c.id} className="link-btn" onClick={() => c.id && goTo(c.id)}>
          Go to {c.label.toLowerCase()}
        </button>
      ))}
    </div>
  );
}

const lower = (label: string) => label[0].toLowerCase() + label.slice(1);

/** "Depends on nWHF through cyc_b" -> "this cell uses `cyc_b` from cell 14". */
function cycleText(related: NbRelated[], otherCell: (id: string) => CellRef | null): string {
  const name = (id: string) => {
    const other = otherCell(id);
    return other ? lower(other.label) : "this cell";
  };
  const parts = related.flatMap((r) => {
    const m = /^Depends on (\S+)(?: through (.+))?$/.exec(r.message);
    if (!m) return [];
    const vars = m[2]
      ?.split(", ")
      .map((v) => `\`${v}\``)
      .join(", ");
    return [`${name(r.cell_id)} ${vars ? `uses ${vars} from` : "depends on"} ${name(m[1])}`];
  });
  const text = parts.join(", and ");
  return text ? `${text[0].toUpperCase()}${text.slice(1)}. Break the loop, for example by moving the shared part into one cell.` : "Break the loop, for example by moving the shared part into one cell.";
}

export const MarimoError = memo(function MarimoError({ session, cellId, error }: { session: NotebookSession; cellId: string; error: NbError }) {
  const { otherCell, goTo } = useCellRefs(session, cellId);
  const project = useStore(projectStore, (s) => s.root);
  const traceback = useMemo(() => {
    if (error.traceback?.data) return error.traceback.mimetype === "text/html" ? tracebackText(error.traceback.data) : error.traceback.data;
    return error.kind === "invalid-syntax" ? (error.message ?? null) : null;
  }, [error]);
  const others = (error.related ?? []).map((r) => otherCell(r.cell_id)).filter((c): c is CellRef => !!c?.id);
  const message = error.message ?? "";

  if (error.kind === "multiple-definitions") {
    const names = message.replace(/^Multiple cells define /, "");
    return (
      <ErrorShell
        title={`\`${names}\` is defined in more than one cell`}
        hint="In marimo each variable belongs to one cell. Rename one of them, or start the name with `_` to keep it private to its cell."
      >
        <CellLinks cells={others} goTo={goTo} />
      </ErrorShell>
    );
  }
  if (error.kind === "cycle-dependencies") {
    return (
      <ErrorShell title="These cells depend on each other in a loop" hint={cycleText(error.related ?? [], otherCell)}>
        <CellLinks cells={others} goTo={goTo} />
      </ErrorShell>
    );
  }
  if (error.kind === "import-star") {
    return <ErrorShell title="`import *` isn't allowed in marimo notebooks" hint="marimo has to know which names each cell defines. Import the ones you need, for example `from math import sqrt`." />;
  }
  return (
    <PythonError
      // Syntax errors carry their text in the message; the parser reads name and message from it.
      name={error.kind === "invalid-syntax" ? "" : (error.name ?? "")}
      message={error.kind === "invalid-syntax" ? "" : message}
      traceback={traceback}
      engine="marimo"
      cwd={project ? basename(project) : undefined}
      otherCell={otherCell}
      onGoToCell={goTo}
    />
  );
});

/** A traceback printed to the console by a cell that did not fail itself. */
export const ConsoleTraceback = memo(function ConsoleTraceback({ session, cellId, html }: { session: NotebookSession; cellId: string; html: string }) {
  const { otherCell, goTo } = useCellRefs(session, cellId);
  const text = useMemo(() => tracebackText(html), [html]);
  return <PythonError name="" message="" traceback={text} engine="marimo" otherCell={otherCell} onGoToCell={goTo} />;
});

/** Why a cell did not run. */
export function SkippedNote({ session, cellId, outcome }: { session: NotebookSession; cellId: string; outcome: NonNullable<NbExecution["outcome"]> }) {
  const { otherCell, goTo } = useCellRefs(session, cellId);
  const cause = (outcome.related ?? []).map((r) => otherCell(r.cell_id)).find((c) => c?.id);
  const link = cause?.id ? (
    <button className="link-btn" onClick={() => goTo(cause.id as string)}>
      {lower(cause.label)}
    </button>
  ) : (
    "a cell it depends on"
  );
  return (
    <div className="err-skipped">
      <CircleStop size={13} />
      <span>
        {outcome.reason === "upstream-failed" ? (
          <>Not run, because {link} has an error.</>
        ) : outcome.reason === "upstream-stopped" ? (
          <>
            Not run, because {link} stopped with <code>mo.stop</code>.
          </>
        ) : (
          (outcome.message ?? "Not run.")
        )}
      </span>
    </div>
  );
}
