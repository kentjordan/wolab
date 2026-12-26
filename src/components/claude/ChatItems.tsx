import { memo, useContext, useMemo, useState } from "react";
import { EDIT_TOOLS, readableResult, toolTarget, toolVerb } from "../../lib/claudeTools";
import { basename, dirname, extname } from "../../lib/paths";
import { useStore } from "../../lib/store";
import { authStore } from "../../state/auth";
import { claudeStore, isOpenQuestion, openSignIn, sendAgain, sendMessage, type ChatItem } from "../../state/claude";
import { openReview } from "../../state/reviews";
import { Markdown } from "../common/Markdown";
import { openProjectPath } from "../common/openPath";
import {
  Brain,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleX,
  FileDiff,
  FileText,
  Globe,
  Image,
  ListTodo,
  LoaderCircle,
  Maximize2,
  Search,
  ShieldExclamationPoint,
  Sparkles,
  SquareTerminal,
  TriangleExclamationPoint,
  Wrench,
  Info,
} from "../icons";
import { AttachmentChip, Picture } from "./Attachments";
import { ApprovalDecision, PlanDecision } from "./Decision";
import { mayTakeFocus } from "./focus";
import { QuestionCard } from "./QuestionCard";
import { ConversationScope, useRel, useRespond } from "./scope";
import { diffStat, formatDuration, ToolInputView, TodoFromInput, useNow, CodeBox } from "./ToolViews";

type ToolItem = Extract<ChatItem, { kind: "tool" }>;
type PermissionItem = Extract<ChatItem, { kind: "permission" }>;

function ToolIcon({ name, path }: { name: string; path: string }) {
  switch (name) {
    case "Bash":
      return <SquareTerminal size={13} />;
    case "Read":
      return PICTURES.has(extname(path)) ? <Image size={15} /> : <FileText size={15} />;
    case "Write":
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return <FileDiff size={13} />;
    case "Glob":
    case "Grep":
      return <Search size={13} />;
    case "WebFetch":
    case "WebSearch":
      return <Globe size={13} />;
    case "TodoWrite":
      return <ListTodo size={13} />;
    case "Task":
    case "Agent":
      return <Sparkles size={13} />;
    default:
      return <Wrench size={13} />;
  }
}

const PICTURES = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "tif", "tiff", "ico", "heic", "avif"]);
const FILE_INPUT_TOOLS = new Set(["Read", "Write", "Edit", "MultiEdit", "NotebookEdit"]);

export const ChatItemView = memo(function ChatItemView({
  item,
  childItems,
  permission,
}: {
  item: ChatItem;
  childItems?: ChatItem[];
  /** Status of the permission prompt for this tool call, if any. */
  permission?: string;
}) {
  switch (item.kind) {
    case "user": {
      const attachments = item.attachments ?? [];
      const chips = attachments.filter((a) => a.kind !== "picture");
      return (
        <div className="msg user">
          <div className="msg-author">
            <span className="msg-avatar you">You</span>
            <span className="msg-name">You</span>
          </div>
          {item.text && <div className="msg-user-text">{item.text}</div>}
          {chips.length > 0 && (
            <div className="msg-attached">
              {chips.map((a, i) => (
                <AttachmentChip key={i} attachment={a} />
              ))}
            </div>
          )}
          {attachments.map((a) => a.kind === "picture" && <Picture key={a.path} path={a.path} />)}
          {item.contextLabel && <div className="msg-context">with context · {item.contextLabel}</div>}
        </div>
      );
    }
    case "text":
      return (
        <div className="msg assistant">
          <div className="msg-author">
            <span className="msg-avatar claude">
              <Sparkles size={11} />
            </span>
            <span className="msg-name">Claude</span>
          </div>
          <Markdown text={item.text} />
          {item.streaming && <span className="caret" />}
        </div>
      );
    case "thinking":
      return <ThinkingView text={item.text} streaming={item.streaming} />;
    case "tool":
      return <ToolCard item={item} childItems={childItems} permission={permission} />;
    case "permission":
      return <PermissionCard item={item} />;
    case "notice":
      return (
        <div className={`msg notice ${item.level}`}>
          {item.level === "error" ? <TriangleExclamationPoint size={13} /> : <Info size={13} />}
          <pre>{item.text}</pre>
          {(item.failed || item.signIn) && <AfterFailure id={item.id} signIn={!!item.signIn} />}
        </div>
      );
    case "result":
      return (
        <div className={`msg result${item.ok ? "" : " failed"}`}>
          {item.ok ? <CircleCheck size={12} /> : <CircleX size={12} />}
          <span>
            {item.ok ? "Done" : item.subtype === "error_during_execution" ? "Stopped" : "Ended with an error"} in {formatDuration(item.durationMs)}
            {item.turns ? ` · ${item.turns} turn${item.turns === 1 ? "" : "s"}` : ""}
            {item.costUsd ? ` · $${item.costUsd.toFixed(4)}` : ""}
          </span>
        </div>
      );
  }
});

/** How a failed turn can go on: with the same message again or, if Claude was
 *  already at work, from there. Null once the conversation went on. */
function wayOn(items: ChatItem[], failure: string): "again" | "continue" | null {
  const at = items.findIndex((it) => it.id === failure);
  if (at < 0 || items.slice(at + 1).some((it) => it.kind === "user")) return null;
  let start = at;
  while (start > 0 && items[start].kind !== "user") start--;
  return items.slice(start + 1, at).some((it) => it.kind === "tool" || it.kind === "text") ? "continue" : "again";
}

/** What to do about a request that failed: sign in if that was the reason, then go on. */
function AfterFailure({ id, signIn }: { id: string; signIn: boolean }) {
  // Not below the sign-in screen, which offers the same.
  const signedOut = useStore(authStore, (s) => signIn && s.signedIn === false);
  const way = useStore(claudeStore, (s) => (s.phase === "idle" ? wayOn(s.items, id) : null));
  if (signedOut || !way) return null;
  return (
    <span className="notice-actions">
      {signIn && (
        <button className="btn tiny" onClick={openSignIn}>
          Sign in again
        </button>
      )}
      <button className="btn tiny" onClick={() => void (way === "again" ? sendAgain() : sendMessage("Continue"))}>
        {way === "continue" ? "Continue" : signIn ? "Send again" : "Try again"}
      </button>
    </span>
  );
}

/** While Claude is thinking, its last lines are shown as they come. A click shows everything. */
function ThinkingView({ text, streaming }: { text: string; streaming: boolean }) {
  // null = automatic (open only while Claude is thinking) until the user toggles it.
  const [open, setOpen] = useState<boolean | null>(null);
  const thought = text.trim();
  if (!thought && !streaming) return null;
  const shown = open ?? streaming;
  const live = open === null;
  return (
    <div className="msg thinking">
      <button className="thinking-toggle" onClick={() => setOpen(!shown)} disabled={!thought}>
        <Brain size={12} /> {streaming ? "Thinking…" : "Thought"}
        {thought && (shown ? <ChevronDown size={12} /> : <ChevronRight size={12} />)}
      </button>
      {thought && shown && (
        <div className={`thinking-text${live ? " live" : ""}${live && thought.length > 350 ? " long" : ""}`} onClick={live ? () => setOpen(true) : undefined}>
          <Markdown text={thought} />
        </div>
      )}
    </div>
  );
}

const PERMISSION_BADGE: Record<string, string> = { allowed: "approved", session: "allowed this session", always: "always allowed" };

function ToolCard({ item, childItems, permission }: { item: ToolItem; childItems?: ChatItem[]; permission?: string }) {
  const rel = useRel();
  const scope = useContext(ConversationScope);
  const isTodo = item.name === "TodoWrite";
  // null = automatic (expanded only for errors) until the user toggles it.
  const [open, setOpen] = useState<boolean | null>(null);
  const running = item.status === "running" || item.status === "streaming";
  const now = useNow(running);
  const target = toolTarget(item.name, item.input, rel);
  const stat = useMemo(() => diffStat(item.name, item.input), [item.name, item.input]);
  const filePath = FILE_INPUT_TOOLS.has(item.name) ? String(item.input.file_path ?? item.input.notebook_path ?? "") : "";
  const isRead = item.name === "Read" && !!filePath;
  const folder = dirname(target);
  const elapsed = (item.endedAt ?? now) - item.startedAt;
  // Claude Code reports what the user declined as an error, but nothing failed.
  const declined = permission === "denied";
  const waiting = permission === "pending";
  const failed = item.status === "error" && !declined;
  const showOpen = open ?? failed;
  // The diff of an edit says it all, unless the edit failed.
  const isEdit = item.name === "Edit" || item.name === "Write" || item.name === "MultiEdit";
  const result = showOpen && item.result && (!isEdit || item.status === "error") ? readableResult(item.result) : "";

  if (isTodo) {
    return (
      <div className="tool-card todo-card">
        <div className="tool-head static">
          <ListTodo size={13} />
          <span className="tool-verb">Plan</span>
        </div>
        <TodoFromInput input={item.input} />
      </div>
    );
  }

  return (
    <div className={`tool-card ${declined ? "declined" : item.status}${isRead ? " read" : ""}`}>
      <div className="tool-head" onClick={() => setOpen(!showOpen)}>
        <span className="tool-icon">
          <ToolIcon name={item.name} path={filePath} />
        </span>
        <span className="tool-verb">{toolVerb(item.name, item.input)}</span>
        {filePath ? (
          <button
            className="tool-target link"
            onClick={(e) => {
              e.stopPropagation();
              void openProjectPath(filePath);
            }}
            title={filePath}
          >
            {isRead ? <b>{basename(filePath)}</b> : target}
            {isRead && !target.startsWith("/") && folder !== "/" && ` ${folder}`}
          </button>
        ) : item.name === "ExitPlanMode" && target ? (
          <button
            className="tool-target link"
            onClick={(e) => {
              e.stopPropagation();
              void openReview(item.id, scope);
            }}
            title="Open the plan in the editor"
          >
            {target}
          </button>
        ) : (
          <span className="tool-target" title={target}>
            {target || (item.partialJson ? "…" : "")}
          </span>
        )}
        {stat && (
          <button
            className="diffstat"
            title="Show the diff"
            aria-label={`Show the diff: ${stat.add} added, ${stat.del} removed`}
            disabled={item.status === "streaming"}
            onClick={(e) => {
              e.stopPropagation();
              void openReview(item.id, scope);
            }}
          >
            <span className="add">+{stat.add}</span> <span className="del">−{stat.del}</span>
          </button>
        )}
        {permission && !waiting && (
          <span className={`perm-badge ${permission}`} title="Your answer to the permission prompt">
            {PERMISSION_BADGE[permission] ?? (declined && item.name === "ExitPlanMode" ? "sent back" : permission)}
          </span>
        )}
        <span className="tool-status">
          {waiting ? (
            <span className="tool-waiting">Waiting for you</span>
          ) : running ? (
            <>
              <LoaderCircle size={12} className="spin" />
              {elapsed > 1500 && <span className="tool-time">{formatDuration(elapsed)}</span>}
            </>
          ) : declined ? null : item.status === "error" ? (
            <CircleX size={12} className="err" />
          ) : (
            <CircleCheck size={12} className="ok" />
          )}
        </span>
        {showOpen ? <ChevronDown size={12} className="chev" /> : <ChevronRight size={12} className="chev" />}
      </div>
      {showOpen && (
        <div className="tool-body">
          <ToolInputView name={item.name} input={item.input} />
          {result && <CodeBox className={failed ? "error" : "output"}>{result.length > 12000 ? result.slice(0, 12000) + "\n…" : result}</CodeBox>}
          {childItems && childItems.length > 0 && (
            <div className="subagent">
              {childItems.map((c) => (
                <ChatItemView key={c.id} item={c} />
              ))}
            </div>
          )}
        </div>
      )}
      {!showOpen && childItems && childItems.length > 0 && <div className="subagent-summary">{childItems.filter((c) => c.kind === "tool").length} subagent steps</div>}
    </div>
  );
}

function PermissionCard({ item }: { item: PermissionItem }) {
  if (item.toolName === "AskUserQuestion" && (item.status !== "pending" || isOpenQuestion(item))) return <QuestionCard item={item} />;
  if (item.toolName === "ExitPlanMode") return <PlanCard item={item} />;
  return <ApprovalCard item={item} />;
}

function ApprovalCard({ item }: { item: PermissionItem }) {
  const rel = useRel();
  const respond = useRespond();
  const scope = useContext(ConversationScope);
  const inPanel = scope === null;
  const [takeFocus] = useState(() => inPanel && mayTakeFocus());
  const pending = item.status === "pending";
  const target = toolTarget(item.toolName, item.input, rel);
  return (
    <div className={`permission-card ${item.status}`}>
      <div className="permission-head">
        <ShieldExclamationPoint size={14} />
        <span>
          {pending ? "Allow Claude to " : ""}
          <b>{toolVerb(item.toolName, item.input).toLowerCase()}</b> {target && <span className="perm-target">{target}</span>}
          {pending ? "?" : ""}
        </span>
        {!pending && <span className={`perm-status ${item.status}`}>{statusLabel(item.status)}</span>}
        {EDIT_TOOLS.has(item.toolName) && (
          <button className="btn tiny" onClick={() => void openReview(item.id, scope)} title="Show the whole change in the editor">
            <Maximize2 size={11} /> Show the diff
          </button>
        )}
      </div>
      {pending && (
        <>
          <div className="permission-body">
            <ToolInputView name={item.toolName} input={item.input} />
          </div>
          <ApprovalDecision id={item.id} suggestions={item.suggestions} respond={respond} takeFocus={takeFocus} />
        </>
      )}
    </div>
  );
}

function statusLabel(status: PermissionItem["status"]) {
  switch (status) {
    case "allowed":
      return "Allowed";
    case "session":
      return "Allowed this session";
    case "always":
      return "Always allowed";
    case "denied":
      return "Denied";
    case "cancelled":
      return "Cancelled";
    default:
      return "";
  }
}

function PlanCard({ item }: { item: PermissionItem }) {
  const respond = useRespond();
  const scope = useContext(ConversationScope);
  const pending = item.status === "pending";
  return (
    <div className={`permission-card plan ${item.status}`}>
      <div className="permission-head">
        <ListTodo size={14} />
        <span>Proposed plan</span>
        {!pending && <span className={`perm-status ${item.status}`}>{item.status === "denied" ? "Revising" : statusLabel(item.status)}</span>}
        <button className="btn tiny" onClick={() => void openReview(item.id, scope)} title="Show the plan at full size in the editor">
          <Maximize2 size={11} /> Open in editor
        </button>
      </div>
      <div className="plan-body">
        <Markdown text={typeof item.input.plan === "string" ? item.input.plan : ""} />
      </div>
      {pending && <PlanDecision id={item.id} suggestions={item.suggestions} respond={respond} />}
    </div>
  );
}
