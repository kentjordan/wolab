// "Ask Claude" composer: prompt box with attach/mention, command palette
// (session, model, effort, settings) and permission-mode picker.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { attachmentLabel, mention, sameAttachment, type Lines } from "../../lib/attachments";
import { ipc } from "../../lib/ipc";
import { EFFORT_LABEL, effortIn, modelChoices, modelEfforts, modelName, type ClaudeModel } from "../../lib/models";
import { basename } from "../../lib/paths";
import { useStore } from "../../lib/store";
import { authStore, canSignOut, planLabel } from "../../state/auth";
import {
  attachPaths,
  attachPictures,
  claudeStore,
  editQueued,
  exportTranscript,
  interrupt,
  listHistory,
  newChat,
  openConversation,
  openSignIn,
  removeAttachment,
  removeQueued,
  restartSession,
  sendDraft,
  sendQueuedNow,
  setDraft,
  setEffort,
  setIncludeContext,
  setModel,
  setPermissionMode,
  setSaveBeforeSend,
  setUseUserMcp,
  signOut,
  type PermissionMode,
} from "../../state/claude";
import { activeFile, editorStore } from "../../state/editor";
import { getSelectionInfo } from "../../state/editorView";
import { runInTerminal } from "../../state/terminal";
import { notify, uiStore } from "../../state/ui";
import {
  ArrowUp,
  AtSign,
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  Code,
  FileCode,
  Hand,
  Plus,
  Square,
  SquareSlash,
  TextCursorInput,
  Upload,
  ShieldExclamationPoint,
  Wand2,
  X,
} from "../icons";
import { AttachmentChip, PictureThumb } from "./Attachments";
import { addToMessage } from "./addLines";
import { focusComposer } from "./focus";

export const MODES: { id: PermissionMode; label: string; hint: string; Icon: typeof Hand }[] = [
  { id: "default", label: "Manual", hint: "Asks before edits and most commands", Icon: Hand },
  { id: "acceptEdits", label: "Accept edits", hint: "Edits and deletes project files without asking", Icon: Code },
  { id: "plan", label: "Plan", hint: "Explores and presents a plan before editing", Icon: ClipboardList },
  { id: "auto", label: "Auto", hint: "Runs what it judges lower-risk, blocks the rest, rarely asks", Icon: Wand2 },
  { id: "bypassPermissions", label: "Allow all", hint: "Runs every command and edit without asking", Icon: ShieldExclamationPoint },
];

/** Shift+Tab never lands on "Allow all"; pick it from the menu on purpose. */
const CYCLE = MODES.filter((m) => m.id !== "bypassPermissions");

type Menu = "attach" | "commands" | "mode" | "model" | "mention" | null;

function insertAtCursor(el: HTMLTextAreaElement | null, inserted: string) {
  const text = claudeStore.get().draft;
  const start = el?.selectionStart ?? text.length;
  const end = el?.selectionEnd ?? text.length;
  const sep = start > 0 && !/\s$/.test(text.slice(0, start)) ? " " : "";
  const before = text.slice(0, start) + sep + inserted + " ";
  setDraft(before + text.slice(end));
  requestAnimationFrame(() => {
    el?.focus();
    el?.setSelectionRange(before.length, before.length);
  });
}

/** "app.py L10-24" */
const withLines = (path: string, lines?: Lines | null) => attachmentLabel({ kind: "file", path, lines: lines ?? undefined });

export function Composer() {
  const draft = useStore(claudeStore, (s) => s.draft);
  const attachments = useStore(claudeStore, (s) => s.attachments);
  const queued = useStore(claudeStore, (s) => s.queue.length > 0);
  const phase = useStore(claudeStore, (s) => s.phase);
  const mode = useStore(claudeStore, (s) => s.permissionMode);
  const model = useStore(claudeStore, (s) => modelName(s.models, s.model, s.activeModel));
  const effort = useStore(claudeStore, (s) => effortIn(modelEfforts(s.models, s.model), s.effort));
  const includeContext = useStore(claudeStore, (s) => s.includeContext);
  const active = useStore(editorStore, activeFile);
  const selected = useStore(uiStore, (s) => (s.cursor && s.cursor.path === active ? s.cursor.lines : null));
  const [menu, setMenu] = useState<Menu>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const busy = phase !== "idle";
  const chips = attachments.filter((a) => a.kind !== "picture");
  const pictures = attachments.filter((a) => a.kind === "picture");
  const canSend = !!draft.trim() || attachments.length > 0;
  // The active file's chip doesn't repeat what was added from it.
  const isAdded = (lines?: Lines) => !!active && attachments.some((a) => sameAttachment(a, { kind: "file", path: active, lines }));
  const lines = selected && !isAdded(selected) ? selected : null;
  const showActive = includeContext && active && (lines || !isAdded());
  const close = () => {
    setMenu(null);
    ref.current?.focus();
  };

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [draft]);

  useEffect(() => {
    if (!menu) return;
    const onDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setMenu(null);
    };
    // A menu opened with the mouse doesn't have the focus.
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [menu]);


  const cycleMode = () => {
    const i = CYCLE.findIndex((m) => m.id === mode);
    void setPermissionMode(CYCLE[(i + 1) % CYCLE.length].id);
  };

  const modeInfo = MODES.find((m) => m.id === mode) ?? { id: mode, label: mode, hint: "", Icon: Hand };

  return (
    <div className="cc-composer-wrap" ref={boxRef}>
      {menu === "attach" && <AttachMenu close={close} openMention={() => setMenu("mention")} />}
      {menu === "mention" && <MentionPicker textarea={ref} close={close} />}
      {menu === "commands" && <CommandPalette close={close} openMention={() => setMenu("mention")} />}
      {menu === "mode" && <ModeMenu close={close} />}
      {menu === "model" && <ModelMenu />}
      <div className="cc-composer">
        {queued && <Queue />}
        {(showActive || chips.length > 0) && (
          <div className="cc-context">
            {showActive && (
              <span className="cc-chip" title="The active file, selection and open tabs are shared with Claude">
                <span className="cc-chip-label">
                  <FileCode size={11} />
                  <span>{withLines(active, lines)}</span>
                </span>
                <button className="cc-chip-remove" onClick={() => setIncludeContext(false)} aria-label="Don't share editor context" title="Don't share">
                  <X size={10} />
                </button>
              </span>
            )}
            {chips.map((a, i) => (
              <AttachmentChip key={i} attachment={a} onRemove={() => removeAttachment(a)} />
            ))}
          </div>
        )}
        {pictures.length > 0 && (
          <div className="cc-pictures">
            {pictures.map((p) => (
              <PictureThumb key={p.path} path={p.path} onRemove={() => removeAttachment(p)} />
            ))}
          </div>
        )}
        <textarea
          ref={ref}
          value={draft}
          rows={1}
          placeholder={busy ? "Add a message for Claude…" : "Ask Claude"}
          onChange={(e) => setDraft(e.target.value)}
          onPaste={(e) => {
            const copied = Array.from(e.clipboardData.files).filter((f) => f.type.startsWith("image/"));
            // Tables and formatted text come with a picture of themselves.
            if (!copied.length || e.clipboardData.getData("text/plain")) return;
            e.preventDefault();
            void attachPictures(copied);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void sendDraft();
            } else if (e.key === "Tab" && e.shiftKey) {
              e.preventDefault();
              cycleMode();
            } else if (e.key === "Escape") {
              if (!menu && busy) void interrupt();
            } else if (e.key === "/" && !draft) {
              e.preventDefault();
              setMenu("commands");
            } else if (e.key === "ArrowUp" && !draft && queued) {
              e.preventDefault();
              void editQueued(claudeStore.get().queue.slice(-1)[0]);
            } else if (e.key === "@" && (!draft || /\s$/.test(draft))) {
              e.preventDefault();
              setMenu("mention");
            }
          }}
          spellCheck={false}
        />
        <div className="cc-bar">
          <button className={`cc-icon${menu === "attach" ? " on" : ""}`} title="Attach or mention a file" onClick={() => setMenu(menu === "attach" ? null : "attach")}>
            <Plus size={15} />
          </button>
          <button className={`cc-icon boxed${menu === "commands" ? " on" : ""}`} title="Commands (/)" onClick={() => setMenu(menu === "commands" ? null : "commands")}>
            <SquareSlash size={14} />
          </button>
          {!includeContext && active && (
            <button className="cc-icon" title={`Share ${basename(active)} with Claude`} onClick={() => setIncludeContext(true)}>
              <AtSign size={13} />
            </button>
          )}
          <div className="spacer" />
          <button className={`cc-model${menu === "model" ? " on" : ""}`} title="Model and effort" onClick={() => setMenu(menu === "model" ? null : "model")}>
            {model}
            {effort && <span className="cc-model-effort">{EFFORT_LABEL[effort]}</span>}
          </button>
          <button className={`cc-mode mode-${mode}${menu === "mode" ? " on" : ""}`} title={`${modeInfo.hint} (Shift+Tab to switch)`} onClick={() => setMenu(menu === "mode" ? null : "mode")}>
            <modeInfo.Icon size={13} /> {modeInfo.label}
          </button>
          {busy && (
            <button className="cc-send stop" onClick={() => void interrupt()} title="Interrupt (Esc)" aria-label="Interrupt Claude">
              <Square size={11} />
            </button>
          )}
          {(!busy || canSend) && (
            <button className="cc-send" onClick={() => void sendDraft()} disabled={!canSend} title={busy ? "Queue (Enter)" : "Send (Enter)"} aria-label={busy ? "Queue the message" : "Send"}>
              <ArrowUp size={15} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/** Messages sent while Claude is working, until it takes them up. */
function Queue() {
  const queue = useStore(claudeStore, (s) => s.queue);
  return (
    <div className="cc-queue">
      <div className="cc-queue-head">
        <span>Queued for Claude's next step</span>
        <button className="link-btn" onClick={() => void sendQueuedNow()} title="Interrupt Claude and send this now">
          Send now
        </button>
      </div>
      {queue.map((m) => (
        <div key={m.id} className="cc-queued">
          <button className="cc-queued-text" title="Edit" onClick={() => void editQueued(m).then(focusComposer)}>
            {m.text || m.attachments.map(attachmentLabel).join(", ")}
          </button>
          {m.text && m.attachments.length > 0 && <span className="cc-queued-more">+{m.attachments.length}</span>}
          <button className="cc-chip-remove" onClick={() => void removeQueued(m)} aria-label="Remove this message" title="Remove">
            <X size={11} />
          </button>
        </div>
      ))}
    </div>
  );
}

/** A menu above the prompt. The arrow keys go through its rows. */
function Popover({ children, className }: { children: ReactNode; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current!;
    if (!el.contains(document.activeElement)) el.querySelector<HTMLElement>("button.cc-row")?.focus();
  }, []);
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
    const rows = [...e.currentTarget.querySelectorAll<HTMLElement>("input, button.cc-row")];
    e.preventDefault();
    rows[rows.indexOf(document.activeElement as HTMLElement) + (e.key === "ArrowDown" ? 1 : -1)]?.focus();
  };
  return (
    <div ref={ref} className={`cc-popover ${className ?? ""}`} onKeyDown={onKeyDown}>
      {children}
    </div>
  );
}

function MenuRow({
  icon,
  label,
  hint,
  onClick,
  right,
  active,
  className,
}: {
  icon?: ReactNode;
  label: ReactNode;
  hint?: ReactNode;
  onClick?: () => void;
  right?: ReactNode;
  active?: boolean;
  className?: string;
}) {
  return (
    <button className={`cc-row${active ? " active" : ""}${className ? ` ${className}` : ""}`} onClick={onClick}>
      {icon && <span className="cc-row-icon">{icon}</span>}
      <span className="cc-row-label">{label}</span>
      {hint && <span className="cc-row-hint">{hint}</span>}
      {right && <span className="cc-row-right">{right}</span>}
    </button>
  );
}

async function attachFromComputer() {
  const picked = await openDialog({ multiple: true, title: "Attach files" });
  await attachPaths(Array.isArray(picked) ? picked : picked ? [picked] : []);
  focusComposer();
}

function AttachMenu({ close, openMention }: { close: () => void; openMention: () => void }) {
  const active = activeFile(editorStore.get());
  const sel = active ? getSelectionInfo(active) : null;
  const lines = sel && ([sel.startLine, sel.endLine] satisfies Lines);
  return (
    <Popover className="cc-attach">
      <MenuRow icon={<Upload size={14} />} label="Attach file" hint="From your computer" onClick={() => { close(); void attachFromComputer(); }} />
      <MenuRow icon={<FileCode size={14} />} label="Mention file" hint="From this project" onClick={openMention} />
      <MenuRow
        icon={<TextCursorInput size={14} />}
        label="Add selected lines"
        hint={active && lines ? withLines(active, lines) : "Select code first, then press ⌘L"}
        onClick={() => {
          if (!active || !lines) return;
          close();
          addToMessage({ kind: "file", path: active, lines });
        }}
      />
    </Popover>
  );
}

function MentionPicker({ textarea, close }: { textarea: React.RefObject<HTMLTextAreaElement | null>; close: () => void }) {
  const [files, setFiles] = useState<string[]>([]);
  const [q, setQ] = useState("");
  const [index, setIndex] = useState(0);
  useEffect(() => {
    void ipc.listProjectFiles().then(setFiles).catch(() => setFiles([]));
  }, []);
  const results = useMemo(() => {
    const needle = q.toLowerCase();
    return files
      .filter((f) => f.toLowerCase().includes(needle))
      .sort((a, b) => Number(!basename(a).toLowerCase().startsWith(needle)) - Number(!basename(b).toLowerCase().startsWith(needle)) || a.length - b.length)
      .slice(0, 40);
  }, [files, q]);
  const pick = (f: string) => {
    close();
    insertAtCursor(textarea.current, mention(f));
  };
  const onType = (text: string) => {
    // Not a file, e.g. "@app.cell is …": back to the prompt with it.
    if (/\s$/.test(text) && !files.some((f) => f.toLowerCase().includes(text.toLowerCase()))) return pick(text.trim());
    setQ(text);
    setIndex(0);
  };
  return (
    <Popover className="cc-palette">
      <input
        className="cc-filter"
        autoFocus
        placeholder="Mention a file from this project…"
        value={q}
        onChange={(e) => onType(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") (e.preventDefault(), setIndex((i) => Math.min(i + 1, results.length - 1)));
          else if (e.key === "ArrowUp") (e.preventDefault(), setIndex((i) => Math.max(i - 1, 0)));
          else if (e.key === "Enter") (e.preventDefault(), pick(results[index] ?? q.trim()));
          else if (e.key === "Escape" && q.trim()) pick(q.trim());
        }}
      />
      <div className="cc-palette-list">
        {results.map((f, i) => (
          <MenuRow key={f} icon={<FileCode size={13} />} label={basename(f)} hint={f} active={i === index} onClick={() => pick(f)} />
        ))}
        {!results.length && <div className="cc-empty-row">No matching files</div>}
      </div>
    </Popover>
  );
}

function CommandPalette({ close, openMention }: { close: () => void; openMention: () => void }) {
  const [q, setQ] = useState("");
  const saveBeforeSend = useStore(claudeStore, (s) => s.saveBeforeSend);
  const useUserMcp = useStore(claudeStore, (s) => s.useUserMcp);
  const info = useStore(claudeStore, (s) => s.info);
  const sessionId = useStore(claudeStore, (s) => s.sessionId);
  const account = useStore(authStore, (s) => s.account);
  const listRef = useRef<HTMLDivElement>(null);
  const [showHistory, setShowHistory] = useState(false);
  const history = useMemo(() => listHistory().filter((h) => !h.archived), []);
  const match = (...texts: string[]) => !q || texts.some((t) => t.toLowerCase().includes(q.toLowerCase()));

  const sections: { title: string; rows: ReactNode[] }[] = [
    {
      title: "Context",
      rows: [
        match("attach file computer") && <MenuRow key="attach" label="Attach file" hint="From your computer" onClick={() => { close(); void attachFromComputer(); }} />,
        match("mention file project") && <MenuRow key="mention" label="Mention file from this project" onClick={openMention} />,
      ],
    },
    {
      title: "Session",
      rows: [
        match("clear session new") && <MenuRow key="clear" label="Clear session" hint="Start a new session" onClick={() => { close(); void newChat(); }} />,
        match("history resume previous") && (
          <MenuRow key="history" label="Resume previous" hint={`${history.length} saved`} onClick={() => setShowHistory(!showHistory)} />
        ),
        ...(showHistory
          ? history.map((h) => (
              <MenuRow
                key={h.id}
                label={<span className="cc-indent cc-ellipsis">{h.title}</span>}
                hint={new Date(h.at).toLocaleDateString([], { month: "short", day: "numeric" })}
                onClick={() => {
                  close();
                  void openConversation(h.id);
                }}
              />
            ))
          : []),
        match("export session copy transcript") && (
          <MenuRow
            key="export"
            label="Export session"
            hint="Copy as Markdown"
            onClick={() => {
              close();
              void navigator.clipboard.writeText(exportTranscript()).then(() => notify("success", "Conversation copied as Markdown"));
            }}
          />
        ),
        match("restart session") && <MenuRow key="restart" label="Restart session" hint="Stop and resume on the next message" onClick={() => { close(); void restartSession(); }} />,
        info?.cliPath && match("terminal continue cli") && (
          <MenuRow key="term" label="Continue in terminal" hint="Claude Code CLI" onClick={() => { close(); void runInTerminal(sessionId ? `claude --resume ${sessionId}` : "claude", { newSession: true, title: "claude" }); }} />
        ),
      ],
    },
    {
      title: "Settings",
      rows: [
        match("mcp servers connectors tools") && (
          <MenuRow key="mcp" label="Use my MCP servers and connectors" hint="Slower startup" right={useUserMcp ? <Check size={13} /> : null} onClick={() => setUseUserMcp(!useUserMcp)} />
        ),
        match("save files before sending") && (
          <MenuRow key="save" label="Save open files before sending" right={saveBeforeSend ? <Check size={13} /> : null} onClick={() => setSaveBeforeSend(!saveBeforeSend)} />
        ),
      ],
    },
    {
      title: "Account",
      rows: [
        match("login sign in switch account") && (
          <MenuRow key="login" label={account ? "Switch account" : "Sign in"} hint={account ? planLabel(account) : "With your Anthropic account"} onClick={() => { close(); openSignIn(); }} />
        ),
        canSignOut(account) && match("logout sign out account") && (
          <MenuRow key="logout" label="Sign out" hint="Everywhere on this Mac" onClick={() => { close(); void signOut(); }} />
        ),
      ],
    },
  ];

  return (
    <Popover className="cc-palette">
      <input
        className="cc-filter"
        autoFocus
        placeholder="Filter commands…"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && q.trim()) (e.preventDefault(), listRef.current?.querySelector<HTMLButtonElement>(".cc-row")?.click());
        }}
      />
      <div className="cc-palette-list" ref={listRef}>
        {sections.map((sec) => {
          const rows = sec.rows.filter(Boolean);
          if (!rows.length) return null;
          return (
            <div key={sec.title} className="cc-section">
              <div className="cc-section-title">{sec.title}</div>
              {rows}
            </div>
          );
        })}
      </div>
    </Popover>
  );
}

function ModelMenu() {
  const models = useStore(claudeStore, (s) => s.models);
  const model = useStore(claudeStore, (s) => s.model);
  const chosenEffort = useStore(claudeStore, (s) => s.effort);
  const choices = modelChoices(models);
  const older = choices.filter((m) => m.older);
  const [showOlder, setShowOlder] = useState(older.some((m) => m.id === model));
  const efforts = modelEfforts(models, model);
  const effort = effortIn(efforts, chosenEffort);
  const row = (m: Pick<ClaudeModel, "id" | "name">, hint?: string) => (
    <MenuRow key={m.id || "default"} label={m.name} hint={hint} right={m.id === model ? <Check size={14} /> : null} onClick={() => void setModel(m.id)} />
  );
  const standard = modelName(models, "");
  return (
    <Popover className="cc-model-menu">
      <div className="cc-section-title">Model</div>
      <div className="cc-model-list">
        {row({ id: "", name: "Default" }, standard === "Default" ? "Your Claude Code default" : standard)}
        {choices.filter((m) => !m.older).map((m) => row(m))}
        {older.length > 0 && <MenuRow label="Earlier versions" right={showOlder ? <ChevronDown size={14} /> : <ChevronRight size={14} />} onClick={() => setShowOlder(!showOlder)} />}
        {showOlder && older.map((m) => row(m))}
      </div>
      {effort && (
        <>
          <div className="cc-section-title cc-divider">Effort</div>
          <div className="cc-row static">
            <span className="cc-row-label">{EFFORT_LABEL[effort]}</span>
            <span className="cc-row-right">
              <span className="cc-effort" role="radiogroup" aria-label="Effort">
                {efforts.map((e, i) => (
                  <button
                    key={e}
                    className={`cc-effort-dot${efforts.indexOf(effort) >= i ? " on" : ""}${effort === e ? " current" : ""}`}
                    title={EFFORT_LABEL[e] ?? e}
                    onClick={() => void setEffort(e)}
                  />
                ))}
              </span>
            </span>
          </div>
        </>
      )}
    </Popover>
  );
}

function ModeMenu({ close }: { close: () => void }) {
  const mode = useStore(claudeStore, (s) => s.permissionMode);
  return (
    <Popover className="cc-modes">
      <div className="cc-section-title row">
        Mode
        <span className="spacer" />
        <span className="cc-kbd-hint">
          <kbd>Shift</kbd> <kbd>Tab</kbd> to switch
        </span>
      </div>
      {MODES.map((m) => (
        <MenuRow
          key={m.id}
          className={m.id === "bypassPermissions" ? "cc-row-danger" : undefined}
          icon={<m.Icon size={16} />}
          label={
            <span className="cc-mode-text">
              <span>{m.label}</span>
              <span className="cc-mode-hint">{m.hint}</span>
            </span>
          }
          right={m.id === mode ? <Check size={15} /> : null}
          onClick={() => {
            void setPermissionMode(m.id);
            close();
          }}
        />
      ))}
    </Popover>
  );
}
