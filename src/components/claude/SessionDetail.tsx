// The right side of the dashboard: a session with what it waits for, does or did
// last, and what the user can do about it.
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { alwaysLabel, alwaysMeans, currentTask, EDIT_TOOLS, purposeOf, questionsFrom, requestQuestion, toolVerb } from "../../lib/claudeTools";
import { basename } from "../../lib/paths";
import { useStore } from "../../lib/store";
import {
  entryStatus,
  interrupt,
  isOpenQuestion,
  isOpenRead,
  lastSaid,
  readConversation,
  setHistoryArchived,
  WITH_ANSWER,
  type ChatItem,
  type ConversationEntry,
  type ConversationSummary,
  type Decision,
  type PermissionItem,
} from "../../state/claude";
import { projectStore } from "../../state/project";
import { openReview } from "../../state/reviews";
import { openConversationIn, resumeConversation } from "../../state/workspace";
import { Markdown } from "../common/Markdown";
import { ExternalLink, Maximize2 } from "../icons";
import { roughSpan, shortDate } from "./dates";
import { PlanDecision } from "./Decision";
import { OpenQuestions } from "./QuestionCard";
import { aboutReads } from "./ReadRequest";
import { ConversationScope, useRel, useRespond } from "./scope";
import { CodeBox, RequestSubject, TodoList } from "./ToolViews";

/** A row of the dashboard: something a session waits for, or a session. */
export type Row = { key: string; id: string; root: string; /** The session's title. */ name: string } & (
  | { kind: "waiting"; requests: PermissionItem[] }
  | { kind: "running"; session: ConversationSummary }
  | { kind: "stopped" | "done"; entry: ConversationEntry }
);

/** For what has just taken another's place: a click in that moment, or a key that is
 *  still held down, was meant for what was there before. */
export function useCalm() {
  const since = useRef(0);
  useLayoutEffect(() => {
    since.current = Date.now();
  }, []);
  return {
    onClickCapture: (e: MouseEvent) => {
      if (Date.now() - since.current > 400) return;
      e.preventDefault();
      e.stopPropagation();
    },
    onKeyDownCapture: (e: KeyboardEvent) => {
      if (e.repeat && e.key === "Enter" && e.target instanceof HTMLButtonElement) e.preventDefault();
    },
  };
}

export function SessionDetail({ row, now }: { row: Row; now: number }) {
  const openRoot = useStore(projectStore, (s) => s.root);
  const { id, root, name } = row;
  const scope = useMemo(() => ({ id, root }), [id, root]);
  return (
    <section className="dash-detail" aria-label={name} {...useCalm()}>
      <header className="dash-top">
        <div>
          <h3 title={name}>{name || "Untitled"}</h3>
          <p className={`is-${row.kind}`}>
            {stateOf(row, now)}
            {root !== openRoot && ` · ${basename(root)}`}
          </p>
        </div>
        <button className="btn dash-open" onClick={() => void openConversationIn(root, id)}>
          <ExternalLink size={14} /> Open session
        </button>
      </header>
      <ConversationScope.Provider value={scope}>
        {row.kind === "waiting" ? <Waiting requests={row.requests} /> : row.kind === "running" ? <Running session={row.session} /> : <Past entry={row.entry} done={row.kind === "done"} />}
      </ConversationScope.Provider>
    </section>
  );
}

function stateOf(row: Row, now: number): string {
  if (row.kind === "waiting") return `Waiting ${roughSpan(now - row.requests[0].askedAt)}`;
  if (row.kind === "running") return `Running ${roughSpan(now - row.session.startedAt)}`;
  return `${row.kind === "done" ? "Finished" : "Stopped"} ${shortDate(row.entry.at).replace("Yesterday", "yesterday")}`;
}

/** What it is about. Below it, in a line or two: why, or what happened. */
function Heading({ title, action, children }: { title: string; action?: ReactNode; children?: ReactNode }) {
  return (
    <div className="dash-ask">
      <h2>{title}</h2>
      {action}
      {children && <div className="dash-why">{children}</div>}
    </div>
  );
}

/** The last paragraph of what Claude said, without code. */
function lastWords(text: string): string {
  const paragraphs = text.replace(/```[\s\S]*?(```|$)/g, "").trim().split(/\n\s*\n/);
  return paragraphs[paragraphs.length - 1];
}

/** Why Claude needs something: its words right before, or else what it gave as the purpose. */
function reasonFor({ toolName, input, said }: PermissionItem): string {
  return lastWords(said) || purposeOf(toolName, input);
}

// ---------------------------------------------------------------------------
// Waiting for the user
// ---------------------------------------------------------------------------

function Waiting({ requests }: { requests: PermissionItem[] }) {
  const [request] = requests;
  if (isOpenQuestion(request)) return <OpenQuestions item={request} />;
  if (request.toolName === "ExitPlanMode") return <Plan request={request} />;
  return <Permission requests={requests} />;
}

/** Opens a plan or a change at full size, with the session. */
function InEditor({ request, label }: { request: PermissionItem; label: string }) {
  const scope = useContext(ConversationScope);
  return (
    <button className="btn small" onClick={() => void openReview(request.id, scope)}>
      <Maximize2 size={12} /> {label}
    </button>
  );
}

function Plan({ request }: { request: PermissionItem }) {
  const respond = useRespond();
  return (
    <>
      <div className="dash-body">
        <Heading title="Approve this plan?" action={<InEditor request={request} label="Open in editor" />} />
        <div className="dash-plan">
          <Markdown text={String(request.input.plan ?? "")} />
        </div>
      </div>
      <footer className="dash-foot plan">
        <PlanDecision id={request.id} suggestions={request.suggestions} respond={respond} />
      </footer>
    </>
  );
}

function Permission({ requests }: { requests: PermissionItem[] }) {
  const rel = useRel();
  const respond = useRespond();
  const [request] = requests;
  const { toolName, input } = request;
  const reads = isOpenRead(request) ? aboutReads(requests, rel) : null;
  const suggestions = requests.flatMap((r) => r.suggestions);
  const label = reads?.offer?.label ?? alwaysLabel(suggestions, input.command, true);
  const means = reads?.offer ? `read anything in ${reads.offer.where}` : alwaysMeans(suggestions, input.command);
  const reason = reasonFor(request);
  const answer = (decision: Decision) => requests.forEach((r) => respond(r.id, decision));
  return (
    <>
      <div className="dash-body">
        <Heading title={reads?.title ?? requestQuestion(toolName, input, rel)} action={EDIT_TOOLS.has(toolName) && <InEditor request={request} label="Show the diff" />}>
          {reason && <Markdown text={reason} />}
        </Heading>
        {reads ? <CodeBox>{reads.files.map(rel).join("\n")}</CodeBox> : <RequestSubject name={toolName} input={input} />}
      </div>
      <footer className="dash-foot">
        <button className="btn" onClick={() => answer("deny")}>
          Deny
        </button>
        {label && (
          <button className="btn" title={means ? `Until this session ends, Claude can ${means} without asking.` : label} onClick={() => answer("session")}>
            <span>{label}</span>
          </button>
        )}
        <button className="btn primary" onClick={() => answer("allow")}>
          Allow once
        </button>
      </footer>
    </>
  );
}

// ---------------------------------------------------------------------------
// Running, stopped, finished
// ---------------------------------------------------------------------------

/** What a running session does: its task says more than the single step. */
export function doing({ stalled, activity, todos }: ConversationSummary): string {
  if (stalled) return "No response for a while";
  return (activity !== WITH_ANSWER && currentTask(todos)) || activity || "Working…";
}

function Running({ session }: { session: ConversationSummary }) {
  return (
    <>
      <div className="dash-body">
        <Heading title={doing(session)}>{session.stalled && "It may be stuck. You can stop it and resume it from here."}</Heading>
        {session.todos.length > 0 && <TodoList todos={session.todos} />}
      </div>
      <footer className="dash-foot">
        <button className="btn" onClick={() => void interrupt(session.id)}>
          Stop
        </button>
      </footer>
    </>
  );
}

/** How a session that was cut off ended: "Stopped at a question". */
export function stoppedAt({ lastStep }: ConversationEntry): string {
  if (!lastStep) return "Stopped before the first step";
  if (lastStep.startsWith(toolVerb("AskUserQuestion"))) return "Stopped at a question";
  if (lastStep.startsWith(toolVerb("ExitPlanMode"))) return "Stopped at a plan";
  return `Stopped at: ${lastStep}`;
}

function Past({ entry, done }: { entry: ConversationEntry; done: boolean }) {
  const [items, setItems] = useState<ChatItem[]>([]);
  const { id, root, at, sessionId, lastStep } = entry;
  useEffect(() => {
    let current = true;
    readConversation(root, id).then(
      (list) => current && setItems(list),
      () => undefined, // opening it says why it can't be read
    );
    return () => {
      current = false;
    };
  }, [id, root, at]);

  const said = lastSaid(items);
  const archive = (
    <button className="btn" onClick={() => setHistoryArchived(entry, true)}>
      Archive
    </button>
  );
  if (done)
    return (
      <>
        <div className="dash-body">
          <Markdown text={said || (lastStep ?? "")} />
        </div>
        <footer className="dash-foot">{archive}</footer>
      </>
    );

  const turn = items.slice(items.map((it) => it.kind).lastIndexOf("user") + 1).reverse();
  const failed = entryStatus(entry) === "error";
  const failure = turn.find((it) => it.kind === "notice" && it.level === "error");
  const asked = turn.find((it): it is PermissionItem => it.kind === "permission" && (it.status === "cancelled" || it.status === "pending"));
  // Its last step may be the words that are shown below.
  const talking = !!lastStep && said.includes(lastStep);
  const text = failed ? failure?.kind === "notice" && failure.text : asked && questionsFrom(asked.input)[0]?.question;
  return (
    <>
      <div className="dash-body">
        <Heading title={failed ? "Ended with an error" : talking ? "Stopped before it was done" : stoppedAt(entry)}>{text || (said && <Markdown text={lastWords(said)} />)}</Heading>
        {asked?.toolName === "Bash" && <RequestSubject name="Bash" input={asked.input} />}
      </div>
      <footer className="dash-foot">
        {archive}
        <button className="btn primary" onClick={() => void resumeConversation(root, id)} title={sessionId ? "Open it and let Claude continue" : "Open it and ask again"}>
          {sessionId ? "Resume" : "Try again"}
        </button>
      </footer>
    </>
  );
}
