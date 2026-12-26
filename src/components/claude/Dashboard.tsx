// Claude Code dashboard: the sessions of all projects that need the user, run,
// have stopped or finished today. The list is on the left, the selected session
// with what it waits for on the right.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { EDIT_TOOLS, requestTitle } from "../../lib/claudeTools";
import { basename, relative } from "../../lib/paths";
import { storage, useStore } from "../../lib/store";
import { conversationsStore, entryStatus, historyStore, isOpenRead, listAllEntries, needsGoAhead, newChat, respondPermission, type ConversationSummary } from "../../state/claude";
import { projectStore } from "../../state/project";
import { setDashboard, setPanel, uiStore } from "../../state/ui";
import { Check, ChevronRight, LoaderCircle, Pencil, ShieldCheck, Square, SquarePen, X } from "../icons";
import { ClaudeMark } from "./ClaudeMark";
import { roughSpan, shortDate } from "./dates";
import { focusComposer } from "./focus";
import { doing, SessionDetail, stoppedAt, useCalm, type Row } from "./SessionDetail";
import { ToolIcon, useNow } from "./ToolViews";

type Kind = Row["kind"];

const GROUPS: { kind: Kind; title: string }[] = [
  { kind: "waiting", title: "Needs you" },
  { kind: "running", title: "Running" },
  { kind: "stopped", title: "Stopped" },
  { kind: "done", title: "Finished today" },
];

const CLOSED = "an.dashboard.closed";

export function Dashboard() {
  const open = useStore(uiStore, (s) => s.dashboard);
  return open ? <DashboardPanel /> : null;
}

// ---------------------------------------------------------------------------
// The rows
// ---------------------------------------------------------------------------

/** What a session waits for: a row for each answer. Files to read share one. */
function waitingRows({ id, root, title, requests }: ConversationSummary): Extract<Row, { kind: "waiting" }>[] {
  const row = { kind: "waiting" as const, id, root, name: title };
  const reads = requests.filter(isOpenRead);
  return [...requests.filter((r) => !isOpenRead(r)).map((r) => ({ ...row, key: r.id, requests: [r] })), ...(reads.length ? [{ ...row, key: `${id} reads`, requests: reads }] : [])];
}

function useRows(): Row[] {
  const live = useStore(conversationsStore, (s) => s.live);
  const version = useStore(historyStore, (s) => s.version);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const saved = useMemo(() => listAllEntries().filter((e) => !e.archived), [version]);
  const today = new Date().toDateString();
  return useMemo(() => {
    const past = (kind: "stopped" | "done", statuses: string[]): Row[] => saved.filter((e) => statuses.includes(entryStatus(e))).map((entry) => ({ kind, key: entry.id, id: entry.id, root: entry.root, name: entry.title, entry }));
    return [
      ...live.flatMap(waitingRows).sort((a, b) => a.requests[0].askedAt - b.requests[0].askedAt),
      ...live
        .filter((c) => !c.requests.length)
        .sort((a, b) => a.startedAt - b.startedAt)
        .map((session): Row => ({ kind: "running", key: session.id, id: session.id, root: session.root, name: session.title, session })),
      ...past("stopped", ["interrupted", "error"]),
      ...past("done", ["done"]).filter((r) => r.kind === "done" && new Date(r.entry.at).toDateString() === today),
    ];
  }, [live, saved, today]);
}

function textOf(row: Row, now: number): { icon: ReactNode; title: string; line: string; time: string } {
  switch (row.kind) {
    case "waiting": {
      const [{ toolName, input, askedAt }] = row.requests;
      const files = row.requests.length;
      return {
        icon: EDIT_TOOLS.has(toolName) ? <Pencil size={15} /> : <ToolIcon name={toolName} path={String(input.file_path ?? "")} size={17} />,
        title: toolName === "Read" ? `Read ${files === 1 ? basename(String(input.file_path ?? "a file")) : `${files} files`}` : requestTitle(toolName, input, (p) => relative(row.root, p)),
        line: row.name,
        time: roughSpan(now - askedAt),
      };
    }
    case "running":
      return { icon: <LoaderCircle size={17} className="spin" />, title: row.name, line: doing(row.session), time: row.session.stalled ? "" : "Now" };
    default: {
      const failed = entryStatus(row.entry) === "error";
      return {
        icon: row.kind === "done" ? <Check size={18} strokeWidth={2.6} /> : failed ? <X size={18} strokeWidth={2.6} /> : <Square size={13} fill="currentColor" />,
        title: row.name,
        line: row.kind === "done" ? (row.entry.lastStep ?? "") : failed ? "Ended with an error" : stoppedAt(row.entry),
        time: shortDate(row.entry.at),
      };
    }
  }
}

// ---------------------------------------------------------------------------
// The selection
// ---------------------------------------------------------------------------

interface Place {
  key: string;
  /** The session. */
  id: string;
  kind: Kind;
  /** In its group. */
  index: number;
}

/** The selected row. Once a request is answered, the next one follows. A session is
 *  followed to where it goes on. */
function rowAt(rows: Row[], at: Place | null, closed: Kind[]): Row | undefined {
  if (at) {
    const group = rows.filter((r) => r.kind === at.kind);
    const next = group[Math.min(at.index, group.length - 1)];
    const itself = rows.find((r) => r.id === at.id);
    const found = rows.find((r) => r.key === at.key) ?? (at.kind === "waiting" ? (next ?? itself) : (itself ?? next));
    if (found) return found;
  }
  return rows.find((r) => !closed.includes(r.kind));
}

function DashboardPanel() {
  const root = useStore(projectStore, (s) => s.root);
  const rows = useRows();
  const now = useNow(rows.some((r) => r.kind === "waiting" || r.kind === "running"));
  const [closed, setClosed] = useState(() => storage.get<Kind[]>(CLOSED, ["done"]));
  const [at, setAt] = useState<Place | null>(() => {
    const id = uiStore.get().dashboardSession;
    return id ? { key: "", id, kind: "running", index: -1 } : null;
  });
  const ref = useRef<HTMLDivElement>(null);

  const row = rowAt(rows, at, closed);
  const key = row?.key;
  const close = () => setDashboard(false);

  const select = (row: Row) => setAt({ key: row.key, id: row.id, kind: row.kind, index: rows.filter((r) => r.kind === row.kind).indexOf(row) });
  const buttonOf = (key: string | undefined) => [...ref.current!.querySelectorAll<HTMLElement>(".dash-row")].find((b) => b.dataset.key === key);
  // The keyboard goes on from the list when what it was in is gone.
  const focusList = () => (buttonOf(key) ?? ref.current!).focus();

  useEffect(() => {
    const index = row ? rows.filter((r) => r.kind === row.kind).indexOf(row) : -1;
    if (row && (row.key !== at?.key || row.kind !== at.kind || index !== at.index)) select(row);
  });

  useEffect(() => {
    if (document.activeElement === document.body) focusList();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, row?.kind]);

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    focusList();
    return () => {
      // Back to where the user was, unless something else took the focus on purpose.
      if (document.activeElement === document.body) before?.focus?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggle = (kind: Kind) => {
    const next = closed.includes(kind) ? closed.filter((k) => k !== kind) : [...closed, kind];
    storage.set(CLOSED, next);
    setClosed(next);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (e.key === "Escape") {
      e.stopPropagation();
      // While typing an answer, Esc only leaves the text field.
      if (target.matches("textarea, input[type=text], input:not([type])")) focusList();
      else close();
      return;
    }
    const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (!step || (target !== ref.current && !target.closest(".dash-list"))) return;
    e.preventDefault();
    const shown = rows.filter((r) => !closed.includes(r.kind));
    const next = shown[(row ? shown.indexOf(row) : -1) + step];
    if (!next) return;
    select(next);
    buttonOf(next.key)?.focus();
  };

  /** From the list to what can be done on the right. */
  const enter = () => {
    const detail = ref.current!.querySelector(".dash-detail");
    (
      detail?.querySelector<HTMLElement>(".ask-option input:checked") ??
      detail?.querySelector<HTMLElement>(".ask-option input, textarea.ask-option") ??
      detail?.querySelector<HTMLElement>(".dash-foot .primary") ??
      detail?.querySelector<HTMLElement>(".dash-foot button")
    )?.focus();
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="dash" ref={ref} role="dialog" aria-modal="true" aria-label="Claude Code dashboard" tabIndex={-1} onKeyDown={onKeyDown}>
        <div className="dash-side">
          <header className="dash-head">
            <ClaudeMark size={17} />
            <h2>Claude Code</h2>
            {root && (
              <button
                className="dash-round"
                title="New session"
                aria-label="New session"
                onClick={() => {
                  close();
                  setPanel("claude", true);
                  void newChat().then(focusComposer);
                }}
              >
                <SquarePen size={16} />
              </button>
            )}
          </header>
          <nav className="dash-list" aria-label="Sessions">
            {GROUPS.map(({ kind, title }) => {
              const group = rows.filter((r) => r.kind === kind);
              if (!group.length) return null;
              const open = !closed.includes(kind);
              return (
                <section key={kind} aria-label={title}>
                  <button
                    className="dash-group"
                    aria-expanded={open}
                    onClick={(e) => {
                      // The row with the keyboard may be about to go.
                      e.currentTarget.focus();
                      toggle(kind);
                    }}
                  >
                    {title}
                    <ChevronRight size={13} strokeWidth={2.6} className={open ? "open" : ""} />
                    <span className={`dash-count is-${kind}`}>{group.length}</span>
                  </button>
                  {open && kind === "waiting" && <AllowAll rows={group} />}
                  {open &&
                    group.map((r) => (
                      <RowButton
                        key={r.key}
                        row={r}
                        now={now}
                        selected={r === row}
                        // One of them can be reached with Tab, the others with the arrow keys.
                        reachable={r === row || (!row && r === group[0])}
                        project={r.root === root ? null : basename(r.root)}
                        onClick={() => select(r)}
                        onEnter={enter}
                      />
                    ))}
                </section>
              );
            })}
          </nav>
        </div>
        {row ? (
          // A file that joins makes it another question.
          <SessionDetail key={row.key + (row.kind === "waiting" ? row.requests.length : row.kind)} row={row} now={now} />
        ) : (
          <div className="dash-none">
            <ClaudeMark size={44} />
            <h3>Nothing is running</h3>
            <p>Sessions that run, stop or need you show up here.</p>
          </div>
        )}
        <button className="dash-round dash-close" title="Close (Esc)" aria-label="Close" onClick={close}>
          <X size={17} />
        </button>
      </div>
    </div>
  );
}

interface RowButtonProps {
  row: Row;
  now: number;
  selected: boolean;
  reachable: boolean;
  /** Where it runs, unless that is the open project. */
  project: string | null;
  onClick: () => void;
  onEnter: () => void;
}

function RowButton({ row, now, selected, reachable, project, onClick, onEnter }: RowButtonProps) {
  const { icon, title, line, time } = textOf(row, now);
  return (
    <button
      className={`dash-row is-${row.kind}${selected ? " on" : ""}`}
      data-key={row.key}
      aria-current={selected || undefined}
      tabIndex={reachable ? 0 : -1}
      title={`${title}\n${line}`}
      onClick={(e) => {
        e.currentTarget.focus();
        // The return key on the selected row goes on to its answers.
        if (selected && e.detail === 0) onEnter();
        else onClick();
      }}
    >
      <span className="dash-tile">{icon}</span>
      <b>{title || "Untitled"}</b>
      <span className="dash-line">
        {line}
        {project && ` · ${project}`}
      </span>
      <span className="dash-time">{time}</span>
    </button>
  );
}

/** Allows what only needs a go-ahead. Questions and plans keep waiting. */
function AllowAll({ rows }: { rows: Row[] }) {
  const asks = rows.filter((r): r is Extract<Row, { kind: "waiting" }> => r.kind === "waiting" && needsGoAhead(r.requests[0]));
  return asks.length > 1 ? <AllowAllButton key={asks.map((r) => r.key + r.requests.length).join()} rows={asks} /> : null;
}

function AllowAllButton({ rows }: { rows: Extract<Row, { kind: "waiting" }>[] }) {
  return (
    <button
      className="btn dash-all"
      title={rows.map((r) => textOf(r, 0).title).join("\n")}
      {...useCalm()}
      onClick={() => {
        for (const row of rows) for (const request of row.requests) respondPermission(request.id, "allow", {}, row.id);
      }}
    >
      <ShieldCheck size={17} />
      {rows.length === 2 ? "Allow both permissions" : `Allow all ${rows.length} permissions`}
    </button>
  );
}
