// Claude Code dashboard: every conversation that is running, waiting for the
// user or was interrupted, across all projects.
import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { useStore } from "../../lib/store";
import { basename } from "../../lib/paths";
import {
  conversationsStore,
  entryStatus,
  historyStore,
  interrupt,
  isOpenRead,
  listAllEntries,
  newChat,
  setHistoryArchived,
  type ConversationEntry,
  type ConversationSummary,
} from "../../state/claude";
import { projectStore } from "../../state/project";
import { setDashboard, setPanel, uiStore } from "../../state/ui";
import { openConversationIn, resumeConversation } from "../../state/workspace";
import { Archive, CircleExclamationPoint, CircleStop, CircleX, LoaderCircle, Play, Plus, Square, X } from "../icons";
import { ChatItemView } from "./ChatItems";
import { ClaudeMark } from "./ClaudeMark";
import { focusComposer } from "./focus";
import { ReadRequest } from "./ReadRequest";
import { shortDate } from "./dates";
import { ConversationScope } from "./scope";
import { formatElapsed, useNow } from "./ToolViews";

export function Dashboard() {
  const open = useStore(uiStore, (s) => s.dashboard);
  return open ? <DashboardPanel /> : null;
}

function DashboardPanel() {
  const live = useStore(conversationsStore, (s) => s.live);
  const version = useStore(historyStore, (s) => s.version);
  const root = useStore(projectStore, (s) => s.root);
  const now = useNow(live.length > 0);
  const ref = useRef<HTMLDivElement>(null);
  const close = () => setDashboard(false);

  const running = live.filter((c) => c.status !== "needs-input");
  const waiting = live.filter((c) => c.status === "needs-input").sort((a, b) => a.awaitingSince - b.awaitingSince);
  const interrupted = useMemo(
    () => listAllEntries().filter((e) => !e.archived && (entryStatus(e) === "interrupted" || entryStatus(e) === "error")),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [version, live],
  );

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    return () => {
      // Back to where the user was, unless something else took the focus on purpose.
      if (document.activeElement === document.body) before?.focus?.();
    };
  }, []);

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div
        className="dash"
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label="Claude Code dashboard"
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.key !== "Escape") return;
          e.stopPropagation();
          // While typing an answer, Esc only leaves the text field.
          if (e.target instanceof HTMLTextAreaElement || (e.target instanceof HTMLInputElement && e.target.type === "text")) ref.current?.focus();
          else close();
        }}
      >
        <header className="dash-head">
          <ClaudeMark size={18} />
          <h2>Claude Code</h2>
          <span className="spacer" />
          {root && (
            <button
              className="btn small"
              onClick={() => {
                close();
                setPanel("claude", true);
                void newChat().then(focusComposer);
              }}
            >
              <Plus size={13} /> New session
            </button>
          )}
          <button className="icon-btn" title="Close (Esc)" aria-label="Close" onClick={close}>
            <X size={15} />
          </button>
        </header>
        <div className="dash-columns">
          <Column kind="running" title="Running" icon={<LoaderCircle size={14} />} count={running.length} empty="Nothing is running">
            {running.map((c) => (
              <RunningCard key={c.id} conversation={c} now={now} />
            ))}
          </Column>
          <Column kind="needs-input" title="Needs input" icon={<CircleExclamationPoint size={14} />} count={waiting.length} empty="Nothing is waiting for you">
            {waiting.map((c) => (
              <WaitingCard key={c.id} conversation={c} now={now} />
            ))}
          </Column>
          <Column kind="interrupted" title="Interrupted" icon={<CircleStop size={14} />} count={interrupted.length} empty="No interrupted conversations">
            {interrupted.map((e) => (
              <InterruptedCard key={e.id} entry={e} />
            ))}
          </Column>
        </div>
      </div>
    </div>
  );
}

function Column({ kind, title, icon, count, empty, children }: { kind: string; title: string; icon: ReactNode; count: number; empty: string; children: ReactNode }) {
  return (
    <section className={`dash-col is-${kind}${count ? "" : " is-empty"}`} aria-label={title}>
      <div className="dash-col-head">
        <span className={`history-status${count ? ` st-${kind}` : ""}`}>{icon}</span>
        <h3>{title}</h3>
        {count > 0 && <span className="dash-count">{count}</span>}
      </div>
      <div className="dash-list">{count ? children : <div className="dash-empty">{empty}</div>}</div>
    </section>
  );
}

/** Title, project and time: the same on every card. */
function CardHead({ title, root, active, time, timeTitle, onOpen }: { title: string; root: string; active?: boolean; time: string; timeTitle?: string; onOpen: () => void }) {
  return (
    <>
      <button className="dash-title" title={`Open: ${title}`} onClick={onOpen}>
        <span>{title || "Untitled"}</span>
      </button>
      <div className="dash-meta">
        <span className="dash-project" title={root}>
          {basename(root)}
        </span>
        {active && <span className="dash-tag">Open in panel</span>}
        <span className="dash-time" title={timeTitle}>
          {time}
        </span>
      </div>
    </>
  );
}

function Progress({ todos }: { todos: { done: number; total: number } | null | undefined }) {
  if (!todos?.total) return null;
  return (
    <div className="dash-progress" title={`${todos.done} of ${todos.total} tasks done`}>
      <span className="todo-progress">
        <span style={{ width: `${(todos.done / todos.total) * 100}%` }} />
      </span>
      <span>
        {todos.done}/{todos.total}
      </span>
    </div>
  );
}

function RunningCard({ conversation: c, now }: { conversation: ConversationSummary; now: number }) {
  return (
    <article className="dash-card">
      <CardHead title={c.title} root={c.root} active={c.active} time={formatElapsed(now - c.startedAt)} timeTitle={`Since ${new Date(c.startedAt).toLocaleTimeString()}`} onOpen={() => void openConversationIn(c.root, c.id)} />
      <div className={`dash-activity${c.stalled ? " stalled" : ""}`} title={c.activity ?? undefined}>
        {c.stalled ? "No response for a while. It may be stuck." : (c.activity ?? "Working…")}
      </div>
      <Progress todos={c.todos} />
      <div className="dash-actions">
        <button className="btn small" onClick={() => void interrupt(c.id)}>
          <Square size={10} /> Stop
        </button>
      </div>
    </article>
  );
}

function WaitingCard({ conversation: c, now }: { conversation: ConversationSummary; now: number }) {
  const reads = c.requests.filter(isOpenRead);
  return (
    <article className="dash-card">
      <CardHead title={c.title} root={c.root} active={c.active} time={`Waiting ${formatElapsed(now - c.awaitingSince)}`} onOpen={() => void openConversationIn(c.root, c.id)} />
      <Progress todos={c.todos} />
      {/* The same cards as in the panel: the full command, diff or question. */}
      <ConversationScope.Provider value={{ id: c.id, root: c.root }}>
        {reads.length > 0 && <ReadRequest requests={reads} named />}
        {c.requests.map((r) => !isOpenRead(r) && <ChatItemView key={r.id} item={r} />)}
      </ConversationScope.Provider>
    </article>
  );
}

function InterruptedCard({ entry }: { entry: ConversationEntry }) {
  const failed = entryStatus(entry) === "error";
  return (
    <article className="dash-card">
      <CardHead title={entry.title} root={entry.root} time={shortDate(entry.at)} timeTitle={new Date(entry.at).toLocaleString()} onOpen={() => void openConversationIn(entry.root, entry.id)} />
      {(failed || entry.lastStep) && (
        <div className={`dash-activity still${failed ? " failed" : ""}`} title={entry.lastStep}>
          {failed && <CircleX size={12} />}
          <span>{failed ? (entry.lastStep ? `Ended with an error: ${entry.lastStep}` : "Ended with an error") : `Last step: ${entry.lastStep}`}</span>
        </div>
      )}
      <Progress todos={entry.todos} />
      <div className="dash-actions">
        <button className="btn small" onClick={() => setHistoryArchived(entry, true)}>
          <Archive size={12} /> Archive
        </button>
        <button className="btn small" onClick={() => void resumeConversation(entry.root, entry.id)} title={entry.sessionId ? "Open it and let Claude continue" : "Open it and ask again"}>
          <Play size={11} /> {entry.sessionId ? "Resume" : "Try again"}
        </button>
      </div>
    </article>
  );
}
