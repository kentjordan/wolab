import { useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent, type ReactNode } from "react";
import { PATH_MIME, TAB_MIME } from "../../lib/dragTypes";
import { ipc } from "../../lib/ipc";
import { useStore } from "../../lib/store";
import { authStore, canSignOut, planLabel } from "../../state/auth";
import {
  attachPaths,
  attachPictures,
  awaitedInput,
  claudeStore,
  conversationsStore,
  deleteHistory,
  entryStatus,
  historyStore,
  interrupt,
  isOpenQuestion,
  isOpenRead,
  listHistory,
  loadClaudeInfo,
  newChat,
  openConversation,
  openSignIn,
  prewarm,
  restartSession,
  setHistoryArchived,
  signOut,
  type ChatItem,
  type ConversationEntry,
  type ConversationStatus,
  type PermissionItem,
} from "../../state/claude";
import { projectStore } from "../../state/project";
import { storage } from "../../lib/store";
import {
  notify,
  openContextMenu,
  setClaudeDock,
  CHAT_STYLES,
  setChatStyle,
  setFloatingFade,
  setFloatingFadeLevel,
  setPanel,
  uiStore,
  type ClaudeDock,
  type FloatingFade,
  type FloatingFadeLevel,
} from "../../state/ui";
import { runInTerminal } from "../../state/terminal";
import { Guard } from "../common/Guard";
import { ChatItemView } from "./ChatItems";
import { ClaudeMark } from "./ClaudeMark";
import { Composer } from "./Composer";
import { shortDate } from "./dates";
import { focusComposer } from "./focus";
import { QuestionSheet } from "./QuestionCard";
import { ReadRequest } from "./ReadRequest";
import { SignIn } from "./SignIn";
import { TodoList } from "./ToolViews";
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  CircleCheck,
  CircleExclamationPoint,
  CircleStop,
  CircleX,
  LoaderCircle,
  ClockFading,
  Ellipsis,
  PanelBottom,
  PanelLeft,
  PanelRight,
  PanelTop,
  PictureInPicture2,
  Plus,
  Search,
  Square,
  Trash2,
  TriangleExclamationPoint,
  X,
} from "../icons";

export const DOCKS: { id: ClaudeDock; label: string; Icon: typeof PanelLeft }[] = [
  { id: "left", label: "Dock left", Icon: PanelLeft },
  { id: "right", label: "Dock right", Icon: PanelRight },
  { id: "top", label: "Dock top", Icon: PanelTop },
  { id: "bottom", label: "Dock bottom", Icon: PanelBottom },
  { id: "floating", label: "Floating window", Icon: PictureInPicture2 },
];

const FADE_MODES: { id: FloatingFade; label: string }[] = [
  { id: "off", label: "Stay opaque" },
  { id: "unfocused", label: "Blur when unfocused" },
  { id: "unhovered", label: "Blur when the mouse leaves" },
  { id: "both", label: "Blur when unfocused and not hovered" },
];

const FADE_LEVELS: { id: FloatingFadeLevel; label: string }[] = [
  { id: "light", label: "light" },
  { id: "medium", label: "medium" },
  { id: "strong", label: "strong" },
];

export function ClaudePanel() {
  const info = useStore(claudeStore, (s) => s.info);
  const root = useStore(projectStore, (s) => s.root);
  const phase = useStore(claudeStore, (s) => s.phase);
  const awaiting = useStore(claudeStore, awaitedInput);
  const sessionId = useStore(claudeStore, (s) => s.sessionId);
  const sdkVersion = useStore(claudeStore, (s) => s.sdkVersion);
  const dock = useStore(uiStore, (s) => s.claudeDock);
  const chatStyle = useStore(uiStore, (s) => s.chatStyle);
  const visible = useStore(uiStore, (s) => s.panels.claude);
  const procId = useStore(claudeStore, (s) => s.procId);
  const conversationId = useStore(claudeStore, (s) => s.conversationId);
  const started = useStore(claudeStore, (s) => s.items.length > 0);
  const signedOut = useStore(authStore, (s) => s.signedIn === false);
  const DockIcon = (DOCKS.find((d) => d.id === dock) ?? DOCKS[0]).Icon;
  const [historyOpen, setHistoryOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const canWrite = !!root && (!info || info.runtime) && !signedOut;

  useEffect(() => {
    if (!info) void loadClaudeInfo();
  }, [info]);

  // Start the agent ahead of the first message so it answers quickly (again
  // after a new or restarted session), but not for each one passed by on the way.
  useEffect(() => {
    if (!visible || !root || !info?.runtime || signedOut || procId || phase !== "idle") return;
    const timer = window.setTimeout(prewarm, 400);
    return () => window.clearTimeout(timer);
  }, [visible, root, info, signedOut, procId, phase, conversationId]);

  const check = (on: boolean) => (on ? "✓ " : "   ");

  const dockMenu = (e: MouseEvent) => {
    const { floatingFade, floatingFadeLevel } = uiStore.get();
    openContextMenu(e, [
      ...DOCKS.map((d) => ({ label: `${check(d.id === dock)}${d.label}`, action: () => setClaudeDock(d.id) })),
      ...(dock === "floating"
        ? [
            { separator: true, label: "" },
            { label: "When the floating window is inactive:", disabled: true },
            ...FADE_MODES.map((m) => ({ label: `${check(m.id === floatingFade)}${m.label}`, action: () => setFloatingFade(m.id) })),
            ...(floatingFade !== "off"
              ? [
                  { separator: true, label: "" },
                  ...FADE_LEVELS.map((l) => ({ label: `${check(l.id === floatingFadeLevel)}Transparency: ${l.label}`, action: () => setFloatingFadeLevel(l.id) })),
                ]
              : []),
          ]
        : []),
    ]);
  };

  const accountMenu = () => {
    const { signedIn, account } = authStore.get();
    if (signedIn === null) return [];
    return [
      { separator: true, label: "" },
      ...(account ? [{ label: [account.email, planLabel(account)].filter(Boolean).join(" · "), disabled: true }] : []),
      ...(!account ? [{ label: "Sign in…", action: openSignIn }] : []),
      ...(canSignOut(account)
        ? [
            { label: "Switch account…", action: openSignIn },
            { label: "Sign out…", action: () => void signOut() },
          ]
        : []),
    ];
  };

  const moreMenu = (e: MouseEvent) =>
    openContextMenu(e, [
      ...CHAT_STYLES.map((cs) => ({ label: `${check(cs.id === chatStyle)}Style: ${cs.label} — ${cs.hint}`, action: () => setChatStyle(cs.id) })),
      { separator: true, label: "" },
      { label: "Restart session", action: () => void restartSession() },
      ...(info?.cliPath
        ? [{ label: "Continue this session in the terminal", action: () => void runInTerminal(sessionId ? `claude --resume ${sessionId}` : "claude", { newSession: true, title: "claude" }) }]
        : []),
      ...accountMenu(),
      { separator: true, label: "" },
      { label: `Claude Code Python SDK ${sdkVersion ?? ""}`.trim(), disabled: true },
    ]);

  return (
    <div className={`pane claude-panel dock-${dock} chat-${chatStyle}`} onDragEnter={(e) => canWrite && isAttachable(e) && setDragOver(true)}>
      <div className="pane-header cc-header" data-drag-handle title={dock === "floating" ? "Drag to move" : undefined}>
        <span className="cc-title">
          <ClaudeMark size={17} />
          <span>Claude Code</span>
          {(phase !== "idle" || awaiting) && (
            <span className={`status-pill ${awaiting ? "awaiting" : "working"}`}>{awaiting === "answer" ? "Needs answer" : awaiting ? "Needs approval" : "Working"}</span>
          )}
        </span>
        <div className="pane-actions">
          <button
            className={`icon-btn ${historyOpen ? "active" : ""}`}
            title="Previous conversations"
            data-history-toggle
            onClick={() => setHistoryOpen((o) => !o)}
          >
            <ClockFading size={15} />
          </button>
          <button
            className="icon-btn"
            title={phase === "idle" ? "New session" : "New session (this one goes on in the background)"}
            onClick={() => void newChat().then(focusComposer)}
          >
            <Plus size={16} />
          </button>
          <button className="icon-btn" title="Move panel: left, right, top, bottom or floating" onClick={dockMenu}>
            <DockIcon size={14} />
          </button>
          <button className="icon-btn" title="More" onClick={moreMenu}>
            <Ellipsis size={15} />
          </button>
          <button className="icon-btn" title="Hide (⌘I)" onClick={() => setPanel("claude", false)}>
            <X size={14} />
          </button>
        </div>
      </div>
      {historyOpen && root && <HistoryPopover onClose={() => setHistoryOpen(false)} />}
      {!root ? (
        <div className="claude-empty muted">Open a project to start working with Claude Code.</div>
      ) : info && !info.runtime ? (
        <SetupCard />
      ) : signedOut && !started ? (
        <SignIn place="panel" />
      ) : signedOut ? (
        <>
          <MessageList />
          <SignIn place="below" />
        </>
      ) : (
        <>
          <TodoBar />
          <MessageList />
          <TroubleNotice />
          <Prompt />
        </>
      )}
      {dragOver && <DropZone onDone={() => setDragOver(false)} />}
    </div>
  );
}

/** Files from the explorer, the tabs or the Finder, and pictures from other apps. */
const isAttachable = (e: DragEvent) => [PATH_MIME, TAB_MIME, "Files"].some((type) => e.dataTransfer.types.includes(type));

async function attachDropped(e: DragEvent) {
  // Only readable during the event itself.
  const path = e.dataTransfer.getData(PATH_MIME) || e.dataTransfer.getData(TAB_MIME);
  const files = Array.from(e.dataTransfer.files);
  // The webview keeps back where dropped files are, so ask the system.
  const paths = path ? [path] : await ipc.droppedPaths().catch(() => []);
  const pictures = files.filter((f) => f.type.startsWith("image/"));
  if (paths.length) await attachPaths(paths);
  else if (pictures.length) await attachPictures(pictures);
  else notify("info", "This can't be added", "Drop files, folders or pictures here.");
  focusComposer();
}

/** Covers the panel while something is dragged over it. */
function DropZone({ onDone }: { onDone: () => void }) {
  return (
    <div
      className="cc-drop"
      onDragOver={(e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={onDone}
      onDrop={(e) => {
        e.preventDefault();
        onDone();
        void attachDropped(e);
      }}
    >
      <Plus size={20} />
      Add to your message
    </div>
  );
}

const STATUS_INFO: Record<ConversationStatus, { label: string; Icon: typeof CircleCheck }> = {
  running: { label: "Running", Icon: LoaderCircle },
  "needs-input": { label: "Needs your input", Icon: CircleExclamationPoint },
  interrupted: { label: "Interrupted", Icon: CircleStop },
  error: { label: "Ended with an error", Icon: CircleX },
  done: { label: "Done", Icon: CircleCheck },
};

function StatusIcon({ status }: { status: ConversationStatus }) {
  const { label, Icon } = STATUS_INFO[status];
  return (
    <span className={`history-status st-${status}`} title={label} aria-label={label}>
      <Icon size={14} />
    </span>
  );
}

/** Saved conversations of this project: Recent and Archived lists. */
function HistoryPopover({ onClose }: { onClose: () => void }) {
  const version = useStore(historyStore, (s) => s.version);
  const live = useStore(conversationsStore, (s) => s.live);
  const currentId = useStore(claudeStore, (s) => s.conversationId);
  const [tab, setTab] = useState<"recent" | "archived">("recent");
  const [q, setQ] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const all = useMemo(() => listHistory(), [version, live]);
  const archivedCount = all.filter((h) => h.archived).length;
  const rows = all
    .filter((h) => (tab === "archived" ? h.archived : !h.archived) && (!q || h.title.toLowerCase().includes(q.toLowerCase())))
    // The open conversation heads the list.
    .sort((a, b) => Number(b.id === currentId) - Number(a.id === currentId));

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      if (!ref.current?.contains(t) && !t.closest("[data-history-toggle]")) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  const open = (h: ConversationEntry) => {
    onClose();
    void openConversation(h.id);
  };

  return (
    <div className="history-pop" ref={ref} role="dialog" aria-label="Previous conversations">
      <div className="history-head">
        <div className="segmented history-tabs" role="tablist">
          <button role="tab" aria-selected={tab === "recent"} className={tab === "recent" ? "on" : ""} onClick={() => setTab("recent")}>
            <ClockFading size={12} /> Recent
          </button>
          <button role="tab" aria-selected={tab === "archived"} className={tab === "archived" ? "on" : ""} onClick={() => setTab("archived")}>
            <Archive size={12} /> Archived
            {archivedCount > 0 && <span className="history-count">{archivedCount}</span>}
          </button>
        </div>
        <label className="history-search">
          <Search size={13} />
          <input placeholder="Search conversations" value={q} onChange={(e) => setQ(e.target.value)} autoFocus spellCheck={false} />
        </label>
      </div>
      <div className={`history-list is-${tab}`}>
        {rows.length === 0 ? (
          <div className="history-empty">
            {q ? "No matching conversations" : tab === "archived" ? "No archived conversations" : "No previous conversations in this project"}
          </div>
        ) : (
          rows.map((h) => {
            const current = h.id === currentId;
            const status = entryStatus(h);
            const busy = status === "running" || status === "needs-input";
            return (
              <div
                key={h.id}
                className={`history-row ${current ? "current" : ""}`}
                role="button"
                tabIndex={0}
                title={h.title}
                onClick={() => open(h)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && e.target === e.currentTarget) open(h);
                }}
              >
                <StatusIcon status={status} />
                <span className="history-title">{h.title || "Untitled"}</span>
                <span className="history-date" title={new Date(h.at).toLocaleString()}>
                  {current ? "Now" : shortDate(h.at)}
                </span>
                <span className="history-actions">
                  {h.archived ? (
                    <>
                      <RowAction title="Unarchive" onClick={() => setHistoryArchived(h, false)}>
                        <ArchiveRestore size={13} />
                      </RowAction>
                      {!busy && (
                        <RowAction title="Delete permanently" danger onClick={() => void deleteHistory(h)}>
                          <Trash2 size={13} />
                        </RowAction>
                      )}
                    </>
                  ) : busy ? (
                    <RowAction title="Stop" onClick={() => void interrupt(h.id)}>
                      <Square size={11} />
                    </RowAction>
                  ) : (
                    !current && (
                      <RowAction title="Archive" onClick={() => setHistoryArchived(h, true)}>
                        <Archive size={13} />
                      </RowAction>
                    )
                  )}
                </span>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

function RowAction({ title, danger, onClick, children }: { title: string; danger?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      className={`icon-btn${danger ? " danger" : ""}`}
      title={title}
      aria-label={title}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
    >
      {children}
    </button>
  );
}

function SetupCard() {
  return (
    <div className="claude-empty">
      <div className="setup-title">Claude Code Python SDK unavailable</div>
      <p className="muted small">
        The agent runs on the Claude Code Python SDK (<code>claude-agent-sdk</code>). Install <b>uv</b> so the IDE can set the SDK up
        automatically, or install the SDK into your Python with pip.
      </p>
      <button className="btn" onClick={() => void runInTerminal("curl -LsSf https://astral.sh/uv/install.sh | sh", { newSession: true })}>
        Install uv in terminal
      </button>
      <button className="btn" onClick={() => void runInTerminal("python3 -m pip install --user claude-agent-sdk", { newSession: true })}>
        pip install claude-agent-sdk
      </button>
      <button className="btn ghost" onClick={() => void loadClaudeInfo()}>
        Check again
      </button>
    </div>
  );
}

function TodoBar() {
  const todos = useStore(claudeStore, (s) => s.todos);
  const done = todos.filter((t) => t.status === "completed").length;
  if (!todos.length || done === todos.length) return null;
  const current = todos.find((t) => t.status === "in_progress");
  return (
    <details className="todo-bar">
      <summary>
        <span className="todo-progress">
          <span style={{ width: `${(done / todos.length) * 100}%` }} />
        </span>
        <span className="todo-count">
          {done}/{todos.length}
        </span>
        <span className="todo-current">{current ? (current.activeForm ?? current.content) : "Planned tasks"}</span>
        <ChevronDown size={12} />
      </summary>
      <TodoList todos={todos} />
    </details>
  );
}

function Welcome() {
  const name = useStore(projectStore, (s) => s.name);
  const [tipHidden, setTipHidden] = useState(() => storage.get("an.claude.tipHidden", false));
  return (
    <div className="cc-welcome">
      <div className="cc-wordmark">
        <ClaudeMark size={30} />
        <span>Claude Code</span>
      </div>
      <div className="cc-welcome-sub">
        Working in <b>{name}</b>.
      </div>
      {!tipHidden && (
        <div className="cc-tip">
          <span>
            Ask about the open file or notebook. <kbd>/</kbd> for commands, <kbd>@</kbd> to mention a file, <kbd>⇧</kbd>
            <kbd>⇥</kbd> to switch modes.
          </span>
          <button
            className="icon-btn small"
            onClick={() => {
              storage.set("an.claude.tipHidden", true);
              setTipHidden(true);
            }}
            aria-label="Dismiss"
          >
            <X size={13} />
          </button>
        </div>
      )}
    </div>
  );
}

function MessageList() {
  const items = useStore(claudeStore, (s) => s.items);
  const conversationId = useStore(claudeStore, (s) => s.conversationId);
  const listRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const shown = useRef(conversationId);

  const { top, children, permissions } = useMemo(() => {
    const children = new Map<string, ChatItem[]>();
    const top: ChatItem[] = [];
    const toolIds = new Set(items.filter((i) => i.kind === "tool").map((i) => i.id));
    // Permission prompts are shown as a badge on their tool card.
    // Questions have a card of their own, with the answers, instead of the tool's
    // (except those answered before the answers were kept).
    const permissions = new Map<string, string>();
    const questions = new Set<string>();
    for (const it of items) {
      if (it.kind !== "permission" || !it.toolUseId || !toolIds.has(it.toolUseId)) continue;
      if (it.toolName === "AskUserQuestion" && (it.status !== "allowed" || it.input.answers)) questions.add(it.toolUseId);
      else permissions.set(it.toolUseId, it.status);
    }
    for (const it of items) {
      if (isOpenQuestion(it) || isOpenRead(it)) continue; // see Prompt
      if (it.kind === "permission" && it.status !== "pending" && it.toolUseId && permissions.has(it.toolUseId)) continue;
      if (it.kind === "tool" && questions.has(it.id)) continue;
      const parent = "parent" in it ? it.parent : null;
      if (parent && toolIds.has(parent)) {
        const arr = children.get(parent) ?? [];
        arr.push(it);
        children.set(parent, arr);
      } else top.push(it);
    }
    return { top, children, permissions };
  }, [items]);

  useLayoutEffect(() => {
    // Another conversation starts at its newest message.
    if (shown.current !== conversationId) {
      shown.current = conversationId;
      stick.current = true;
    }
    const el = listRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [items, conversationId]);

  // Sizes also change without a new message: highlighted code, a notice above the prompt, the panel itself.
  useEffect(() => {
    const el = listRef.current!;
    const observer = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
      else stick.current = nearEnd(el);
    });
    observer.observe(el);
    observer.observe(el.firstElementChild!);
    return () => observer.disconnect();
  }, []);

  // Moving the panel to another dock resets scroll positions; restore it.
  useEffect(() => {
    const onRelayout = () => {
      const el = listRef.current;
      if (el && stick.current) requestAnimationFrame(() => (el.scrollTop = el.scrollHeight));
    };
    window.addEventListener("an:relayout", onRelayout);
    return () => window.removeEventListener("an:relayout", onRelayout);
  }, []);

  return (
    <div
      className="message-list"
      ref={listRef}
      onScroll={(e) => {
        stick.current = nearEnd(e.currentTarget);
      }}
      onClickCapture={(e) => {
        // Whoever opens a card wants to read it from its top.
        if ((e.target as Element).closest(".tool-head, .thinking-toggle, .thinking-text.live, summary")) stick.current = false;
      }}
    >
      <div className="message-items">
        {top.length === 0 ? (
          <Welcome />
        ) : (
          top.map((it) => (
            <Guard key={it.id} what="This entry" place="line" retryOn={it}>
              <ChatItemView item={it} childItems={children.get(it.id)} permission={permissions.get(it.id)} />
            </Guard>
          ))
        )}
      </div>
    </div>
  );
}

const NOTHING: ChatItem[] = [];

/** The message box. A question or a file to read takes its place, unless there is something in it. */
function Prompt() {
  const items = useStore(claudeStore, (s) => (s.awaitingPermission ? s.items : NOTHING));
  const filled = useStore(claudeStore, (s) => !!s.draft || s.attachments.length > 0);
  const [filledFor, setFilledFor] = useState<string>();
  const first = items.find((it): it is PermissionItem => isOpenQuestion(it) || isOpenRead(it));
  if (first && filled && filledFor !== first.id) setFilledFor(first.id);
  const reads = first && isOpenRead(first) ? items.filter((it): it is PermissionItem => isOpenRead(it)) : [];
  // Those of subagents are out of sight.
  const listed = (r: PermissionItem) => items.some((it) => it.kind === "tool" && it.id === r.toolUseId && !it.parent);
  return (
    <>
      {first && (reads.length ? <ReadRequest key="read" requests={reads} docked named={!reads.every(listed)} /> : <QuestionSheet key={first.id} item={first} />)}
      {(!first || filledFor === first.id) && <Composer />}
    </>
  );
}

const nearEnd = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight < 80;

/** Shown only when requests fail or one seems stuck. */
function TroubleNotice() {
  const stalled = useStore(claudeStore, (s) => s.stalled && s.phase !== "idle");
  const trouble = useStore(claudeStore, (s) => s.trouble);
  if (!stalled && trouble)
    return (
      <div className="stalled-notice" role="status">
        <LoaderCircle size={13} className="spin" />
        <span>{trouble}</span>
      </div>
    );
  if (!stalled) return null;
  return (
    <div className="stalled-notice">
      <TriangleExclamationPoint size={13} />
      <span>No response from Claude for a while. The request may be stuck.</span>
      <button className="btn tiny" onClick={() => void restartSession()} title="Stop this request. Your next message resumes the conversation.">
        Restart session
      </button>
    </div>
  );
}
