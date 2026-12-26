// One Claude Code conversation: its SDK process, its messages and its state.
//
// Conversations run through the Claude Code Python SDK (claude-agent-sdk) in a
// sidecar bridge (src-tauri/resources/claude_bridge.py), which forwards SDK
// messages and the permission prompts of the SDK's `can_use_tool` callback.
//
// Several conversations can run at the same time. `claude.ts` decides which one
// the panel shows; the others keep working in the background.
import { attachmentLabel, attachmentText, sameAttachment, type Attachment } from "../lib/attachments";
import { Channel, errorMessage, ipc, type ClaudeEvent } from "../lib/ipc";
import type { ClaudeModel } from "../lib/models";
import { changesPackages, currentTask, modifiedPath, questionsFrom, resultText, todosFrom, toolTarget, toolVerb, type Todo, type ToolInput } from "../lib/claudeTools";
import { basename, relative } from "../lib/paths";
import { onDiskChange } from "./editor";
import { performIdeAction } from "./ideActions";
import { jupyterOnDiskChange } from "./jupyter";
import { marimoOnDiskChange } from "./notebook";
import { handleFsChanges, markAgentTouched, projectStore, refreshEnv } from "./project";
import { SYSTEM_PROMPT } from "./systemPrompt";

export type PermissionMode = "default" | "acceptEdits" | "plan" | "auto" | "bypassPermissions";

export type ChatItem =
  | { kind: "user"; id: string; text: string; attachments?: Attachment[]; contextLabel?: string }
  | { kind: "text"; id: string; text: string; streaming: boolean; parent: string | null }
  | { kind: "thinking"; id: string; text: string; streaming: boolean; parent: string | null }
  | {
      kind: "tool";
      id: string;
      name: string;
      input: ToolInput;
      partialJson: string;
      status: "streaming" | "running" | "done" | "error";
      result?: string;
      parent: string | null;
      startedAt: number;
      endedAt?: number;
    }
  | {
      kind: "permission";
      id: string;
      toolName: string;
      toolUseId?: string;
      input: ToolInput;
      suggestions: unknown[];
      description?: string;
      /** What Claude said right before: why it asks. */
      said: string;
      askedAt: number;
      status: "pending" | "allowed" | "session" | "always" | "denied" | "cancelled";
    }
  | {
      kind: "notice";
      id: string;
      level: "info" | "warning" | "error";
      text: string;
      /** Claude could not be asked: offer to send the message again or to go on. */
      failed?: boolean;
      /** Because Claude Code could not use its sign-in: offer to sign in, too. */
      signIn?: boolean;
    }
  | { kind: "result"; id: string; ok: boolean; subtype: string; durationMs: number; costUsd: number; turns: number };

export type PermissionItem = Extract<ChatItem, { kind: "permission" }>;

/** An answer to a request: just this once, until the session ends, or as Claude Code suggests. */
export type Decision = "allow" | "session" | "always" | "deny";

const ANSWERED = { allow: "allowed", session: "session", always: "always", deny: "denied" } as const;

export type Phase = "idle" | "starting" | "working";

export type ConversationStatus = "running" | "needs-input" | "interrupted" | "error" | "done";

/** A message sent while Claude is working. Claude takes it up with its next step. */
export interface QueuedMessage {
  id: string;
  text: string;
  attachments: Attachment[];
  contextLabel?: string;
}

/** Work Claude left running after answering (a dev server, a long job, an agent). */
export interface BackgroundTask {
  id: string;
  description: string;
  startedAt: number;
}

export interface ConversationState {
  procId: string | null;
  sessionId: string | null;
  phase: Phase;
  activity: string | null;
  awaitingPermission: boolean;
  /** When the current turn began (0: there is none). */
  turnStartedAt: number;
  items: ChatItem[];
  queue: QueuedMessage[];
  todos: Todo[];
  tasks: BackgroundTask[];
  model: string;
  effort: string;
  permissionMode: PermissionMode;
  activeModel: string | null;
  costUsd: number;
  sdkVersion: string | null;
  /** No events for a while during a turn: likely a stalled request. */
  stalled: boolean;
  /** Requests to Claude fail and are being repeated: why, and how often so far. */
  trouble: string | null;
  /** The next message: what was typed, and what was added to it. */
  draft: string;
  attachments: Attachment[];
  stderr: string[];
}

export type ConversationSettings = Pick<ConversationState, "model" | "effort" | "permissionMode">;

export function emptyState(settings: ConversationSettings): ConversationState {
  return {
    procId: null,
    sessionId: null,
    phase: "idle",
    activity: null,
    awaitingPermission: false,
    turnStartedAt: 0,
    items: [],
    queue: [],
    todos: [],
    tasks: [],
    ...settings,
    activeModel: null,
    costUsd: 0,
    sdkVersion: null,
    stalled: false,
    trouble: null,
    draft: "",
    attachments: [],
    stderr: [],
  };
}

/** What a conversation needs from the app around it. */
export interface ConversationHost {
  /** State changed. Message updates arrive at most once per frame. */
  changed(conv: Conversation, patch: Partial<ConversationState>): void;
  /** Claude asks for approval or an answer. */
  needsInput(conv: Conversation, request: PermissionItem): void;
  /** A turn ended ("turn"), or the last background task did ("tasks"; Claude may
   *  go on by itself then). */
  settled(conv: Conversation, reason: "turn" | "tasks"): void;
  /** Claude Code turned a message down because nobody is signed in (any more). */
  signInFailed(conv: Conversation): void;
  isActive(conv: Conversation): boolean;
  useUserMcp(): boolean;
  /** Which models this Claude Code offers. */
  modelsKnown(models: ClaudeModel[]): void;
}

/** Tools that need the user's answer, not just a go-ahead. */
const INTERACTIVE_TOOLS = new Set(["AskUserQuestion", "ExitPlanMode"]);

/** The conversation was stopped on purpose while something waited for it. */
class StoppedError extends Error {
  constructor() {
    super("The Claude session was stopped.");
  }
}

/** Claude Code has deleted the session that was to go on (it keeps them for 30 days). */
class SessionGoneError extends Error {
  constructor() {
    super("Claude Code no longer has this conversation.");
  }
}

/** Run once with the next frame, or shortly after while the window is hidden
 *  (the webview draws no frames then). */
function onNextFrame(fn: () => void) {
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    cancelAnimationFrame(frame);
    window.clearTimeout(timer);
    fn();
  };
  const frame = requestAnimationFrame(run);
  const timer = window.setTimeout(run, 200);
}

/** A tool call in a few words: "Edit helpers/pricing.py". */
function describeTool(name: string, input: ToolInput, root: string) {
  // Claude describes its commands ("Run the tests"); that needs no "Run" in front.
  if (name === "Bash" && typeof input.description === "string" && input.description.trim()) return input.description.trim();
  if (name === "TodoWrite") return currentTask(todosFrom(input)) ?? "Planning…";
  return `${toolVerb(name, input)} ${toolTarget(name, input, (p) => relative(root, p))}`.trim();
}

/** Why a request to Claude failed, by its HTTP status (none: there was no answer at all). */
function requestProblem(status: unknown): string {
  if (typeof status !== "number") return "No connection to Claude.";
  if (status === 429) return "Too many requests to Claude.";
  if (status === 503 || status === 529) return "Claude's servers are busy.";
  return `Claude's servers report error ${status}.`;
}

/** Until Claude says or does something after an answer. */
export const WITH_ANSWER = "Working with your answer";

/** What the user is asked for, as the current activity. */
function waitingFor(toolName: string, input?: ToolInput): string {
  if (toolName === "AskUserQuestion") return "Waiting for your answer";
  if (toolName === "ExitPlanMode") return "Waiting for you to review the plan";
  return `Waiting for approval: ${toolVerb(toolName, input)}`;
}

/** Whether Claude waits for an answer to its questions or for an approval. */
export function awaitedInput(s: Pick<ConversationState, "awaitingPermission" | "items">): "answer" | "approval" | null {
  if (!s.awaitingPermission) return null;
  const first = s.items.find((it) => it.kind === "permission" && it.status === "pending");
  return first?.kind === "permission" && first.toolName === "AskUserQuestion" ? "answer" : "approval";
}

/** Questions from Claude that wait for an answer. */
export const isOpenQuestion = (it: ChatItem): boolean =>
  it.kind === "permission" && it.status === "pending" && it.toolName === "AskUserQuestion" && questionsFrom(it.input).length > 0;

/** Whether a request can be allowed as it is, without an answer of the user's own. */
export const needsGoAhead = (it: PermissionItem): boolean => !INTERACTIVE_TOOLS.has(it.toolName);

/** Files that Claude waits to read. */
export const isOpenRead = (it: ChatItem): boolean => it.kind === "permission" && it.status === "pending" && it.toolName === "Read";

/** How a conversation's last turn stands. `live` is the state of its session, if it has one. */
export function conversationStatus(list: ChatItem[], live?: { phase: Phase; awaiting: boolean }): ConversationStatus {
  if (live?.awaiting) return "needs-input";
  if (live && live.phase !== "idle") return "running";
  let lastUser = -1;
  list.forEach((it, i) => it.kind === "user" && (lastUser = i));
  const turn = list.slice(lastUser + 1);
  const interrupted = turn.some((it) => it.kind === "notice" && /^Interrupted/.test(it.text));
  const result = [...turn].reverse().find((it) => it.kind === "result");
  if (interrupted || (result?.kind === "result" && result.subtype === "error_during_execution")) return "interrupted";
  if (result?.kind === "result") return result.ok ? "done" : "error";
  if (lastUser === -1) return "done";
  // The turn never finished: it failed, or it was cut off (restarted, or the app quit).
  return turn.some((it) => it.kind === "notice" && it.level === "error") ? "error" : "interrupted";
}

/** What Claude said last in the current turn. */
export function lastSaid(list: ChatItem[]): string {
  for (let i = list.length - 1; i >= 0 && list[i].kind !== "user"; i--) {
    const it = list[i];
    if (it.kind === "text" && !it.parent && it.text.trim()) return it.text.trim();
  }
  return "";
}

/** What Claude said right before it uses a tool. Nothing if it has done something else since. */
function saidBefore(list: ChatItem[], toolUseId: unknown): string {
  const tool = list.find((it) => it.id === toolUseId);
  const startedAt = tool?.kind === "tool" ? tool.startedAt : Date.now();
  for (let i = list.length - 1; i >= 0; i--) {
    const it = list[i];
    if (it.kind === "text" && !it.parent) return it.text.trim();
    if (it.kind === "user" || (it.kind === "tool" && it.endedAt && it.endedAt < startedAt)) break;
  }
  return "";
}

/** What Claude did last, in a few words. */
export function lastStep(list: ChatItem[], root: string): string {
  for (let i = list.length - 1; i >= 0; i--) {
    const it = list[i];
    if (it.kind === "user") break;
    if (it.kind === "tool" && !it.parent && it.name !== "TodoWrite") return describeTool(it.name, it.input, root).slice(0, 160);
    if (it.kind === "notice" && it.level === "error") return it.text.split("\n")[0].slice(0, 160);
    if (it.kind === "text" && !it.parent && it.text.trim()) {
      const line = it.text.trim().split("\n").pop() ?? "";
      return line.replace(/[*_`#>]+/g, "").trim().slice(0, 160);
    }
  }
  return "";
}

/** Why Claude Code could not use its sign-in. It answers for the terminal: "Not logged in · Please run /login". */
function signInProblem(answer: string): string {
  const reason = answer.replace(/\s*·?\s*Please run \/login\.?/i, "").trim();
  if (!reason || /^not logged in$/i.test(reason)) return "Claude Code is not signed in, or its sign-in is no longer valid.";
  return `Claude Code could not use its sign-in: ${reason}`;
}

/** Why a request failed, as Claude Code puts it, without the technical parts: "API Error: Connection dropped (ECONNRESET). …" */
function failureText(answer: string): string {
  const text = answer
    .replace(/^API Error:\s*(\d{3}\s+)?/, "")
    .replace(/\s*\((?:E[A-Z_]{3,}|\d{3})\)/g, "")
    .trim();
  return text || "Claude could not be reached.";
}

/** Saved messages of a session that is no longer running. */
function reviveItems(items: ChatItem[]): ChatItem[] {
  return items.map((it) => {
    if (it.kind === "tool" && (it.status === "running" || it.status === "streaming")) return { ...it, status: "error" as const };
    if (it.kind === "permission" && it.status === "pending") return { ...it, status: "cancelled" as const };
    if ((it.kind === "text" || it.kind === "thinking") && it.streaming) return { ...it, streaming: false };
    return it;
  });
}

/** What was queued, in front of what is being typed. */
function backToDraft(queue: QueuedMessage[], { draft, attachments }: Pick<ConversationState, "draft" | "attachments">) {
  const all = [...queue.flatMap((m) => m.attachments), ...attachments];
  return {
    draft: [...queue.map((m) => m.text), draft].filter((text) => text.trim()).join("\n\n"),
    attachments: all.filter((a, i) => all.findIndex((b) => sameAttachment(a, b)) === i),
  };
}

let noticeCounter = 0;
let requestCounter = 0;

interface Waiter {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}

export interface ConversationInit {
  id?: string;
  root: string;
  settings: ConversationSettings;
  title?: string;
  sessionId?: string | null;
  items?: ChatItem[];
  todos?: Todo[];
  draft?: string;
  attachments?: Attachment[];
  at?: number;
}

export class Conversation {
  readonly id: string;
  /** The project folder Claude works in. */
  readonly root: string;
  state: ConversationState;
  /** Time of the last message, answer or prompt. */
  at: number;

  private savedTitle: string;
  /** The current messages; `state.items` follows once per frame. */
  private items: ChatItem[];
  private flushQueued = false;
  /** Bumped whenever the process changes, so late events of an old one are ignored. */
  private generation = 0;
  private starting: Promise<string> | null = null;
  private ready: Waiter | null = null;
  private restartNeeded = false;
  private readonly pending = new Map<string, Waiter>();
  /** Next content block per assistant message id. */
  private readonly blockCursor = new Map<string, number>();
  private currentMessageId: string | null = null;
  private lastEventAt = Date.now();
  /** Bumped when a turn begins or ends, so late results of an older one are ignored. */
  private turn = 0;
  /** The turn in which the user answered a question, until Claude says or does something. */
  private answered: number | null = null;
  /** The messages on their way to Claude Code, which gets them in the order they were sent. */
  private outbox: Promise<unknown> = Promise.resolve();
  /** The bridge already explained why it is about to exit. */
  private failureShown = false;
  /** Starting ahead of a message failed. Only a message tries again. */
  private prewarmFailed = false;

  constructor(
    init: ConversationInit,
    private readonly host: ConversationHost,
  ) {
    this.id = init.id ?? crypto.randomUUID();
    this.root = init.root;
    this.at = init.at ?? Date.now();
    this.savedTitle = init.title ?? "";
    this.items = reviveItems(init.items ?? []);
    this.state = {
      ...emptyState(init.settings),
      sessionId: init.sessionId ?? null,
      items: this.items,
      todos: init.todos ?? [],
      draft: init.draft ?? "",
      attachments: init.attachments ?? [],
    };
  }

  // -------------------------------------------------------------------------
  // What it is
  // -------------------------------------------------------------------------

  /** The first message, on one line. */
  get title(): string {
    if (!this.savedTitle) {
      const first = this.items.find((i) => i.kind === "user");
      if (first?.kind === "user") {
        const said = first.text || (first.attachments ?? []).map(attachmentLabel).join(", ");
        this.savedTitle = said.replace(/\s+/g, " ").trim().slice(0, 120);
      }
    }
    return this.savedTitle;
  }

  get project(): string {
    return basename(this.root);
  }

  /** Nothing has been said yet. */
  get isEmpty(): boolean {
    return !this.title;
  }

  /** The newest messages, including those not flushed to `state` yet. */
  get messages(): ChatItem[] {
    return this.items;
  }

  /** Something is happening: a turn, or work left running in the background. */
  get busy(): boolean {
    return this.state.phase !== "idle" || this.state.tasks.length > 0;
  }

  get status(): ConversationStatus {
    if (!this.state.awaitingPermission && this.state.phase === "idle" && this.state.tasks.length) return "running";
    return conversationStatus(this.items, { phase: this.state.phase, awaiting: this.state.awaitingPermission });
  }

  /** What was written but did not reach Claude yet. */
  get unsent(): Pick<ConversationState, "draft" | "attachments"> {
    return backToDraft(this.state.queue, this.state);
  }

  get requests(): PermissionItem[] {
    return this.items.filter((it): it is PermissionItem => it.kind === "permission" && it.status === "pending");
  }

  // -------------------------------------------------------------------------
  // State and messages
  // -------------------------------------------------------------------------

  patch(patch: Partial<ConversationState>) {
    this.state = { ...this.state, ...patch };
    this.host.changed(this, patch);
  }

  private setItems(next: ChatItem[]) {
    this.items = next;
    if (this.flushQueued) return;
    this.flushQueued = true;
    // Batched per frame, to keep streaming smooth.
    onNextFrame(() => this.flushItems());
  }

  private flushItems() {
    this.flushQueued = false;
    if (this.state.items !== this.items) this.patch({ items: this.items });
  }

  private findIndex(id: string) {
    for (let i = this.items.length - 1; i >= 0; i--) if (this.items[i].id === id) return i;
    return -1;
  }

  private upsert(item: ChatItem) {
    const i = this.findIndex(item.id);
    this.setItems(i === -1 ? [...this.items, item] : this.items.map((it, j) => (j === i ? item : it)));
  }

  private update<K extends ChatItem["kind"]>(id: string, fn: (it: Extract<ChatItem, { kind: K }>) => ChatItem) {
    const i = this.findIndex(id);
    if (i === -1) return;
    this.setItems(this.items.map((it, j) => (j === i ? fn(it as Extract<ChatItem, { kind: K }>) : it)));
  }

  notice(level: "info" | "warning" | "error", text: string) {
    this.upsert({ kind: "notice", id: `notice-${Date.now()}-${++noticeCounter}`, level, text });
  }

  private setActivity(activity: string | null) {
    if (this.state.activity !== activity) this.patch({ activity });
  }

  private get thinking() {
    return this.answered === this.turn ? WITH_ANSWER : "Thinking…";
  }

  // -------------------------------------------------------------------------
  // Process lifecycle and control protocol
  // -------------------------------------------------------------------------

  private async ensureProcess(): Promise<string> {
    if (!this.restartNeeded) {
      if (this.starting) return this.starting;
      if (this.state.procId) return this.state.procId;
    }
    // Whoever asks from here on waits for the same new process.
    this.restartNeeded = false;
    const ended = this.starting || this.state.procId ? this.endProcess() : undefined;
    const start = this.start(++this.generation, ended);
    this.starting = start;
    try {
      return await start;
    } finally {
      if (this.starting === start) this.starting = null;
    }
  }

  /** Start a process once the one it replaces has ended. */
  private async start(generation: number, ended?: Promise<void>): Promise<string> {
    this.failureShown = false;
    // The backend starts sessions in the open project's folder.
    if (projectStore.get().root !== this.root) throw new Error(`Open the project "${this.project}" to continue this conversation.`);
    await ended;
    if (generation !== this.generation) throw new StoppedError();
    const s = this.state;
    const channel = new Channel<ClaudeEvent>();
    channel.onmessage = (ev) => {
      if (generation === this.generation) this.handleEvent(ev);
    };
    const ready = new Promise<void>((resolve, reject) => {
      // Seconds, usually. A very busy Mac may need longer.
      const timer = window.setTimeout(() => reject(new Error("The Claude Code SDK did not start in time.")), 2 * 60_000);
      this.ready = {
        resolve: () => {
          window.clearTimeout(timer);
          resolve();
        },
        reject: (e) => {
          window.clearTimeout(timer);
          reject(e);
        },
      };
    });
    ready.catch(() => undefined);
    let procId: string;
    try {
      procId = await ipc.claudeStart(
        {
          root: this.root,
          model: s.model || undefined,
          effort: s.effort || undefined,
          permissionMode: s.permissionMode,
          resume: s.sessionId ?? undefined,
          appendSystemPrompt: SYSTEM_PROMPT,
          useUserMcp: this.host.useUserMcp(),
        },
        channel,
      );
    } catch (err) {
      if (generation === this.generation) this.settleReady(new Error(errorMessage(err)));
      throw err;
    }
    if (generation !== this.generation) {
      // Stopped while it was being launched.
      void ipc.claudeStop(procId).catch(() => undefined);
      throw new StoppedError();
    }
    this.patch({ procId, stderr: [] });
    // What was chosen while it was being launched.
    const { model, effort, permissionMode } = this.state;
    const chosen = [
      model !== s.model && this.setModel(model),
      effort !== s.effort && this.setEffort(effort),
      permissionMode !== s.permissionMode && this.setPermissionMode(permissionMode),
    ];
    await ready;
    await Promise.all(chosen);
    this.prewarmFailed = false;
    return procId;
  }

  /** The session's process, started again without the old session if that is gone. */
  private async runningProcess(): Promise<string> {
    try {
      return await this.ensureProcess();
    } catch (err) {
      if (err instanceof SessionGoneError) return this.ensureProcess();
      throw err;
    }
  }

  private settleReady(error?: Error) {
    const waiter = this.ready;
    this.ready = null;
    if (error) waiter?.reject(error);
    else waiter?.resolve(undefined);
  }

  /** Detach from the current process and end it. */
  private async endProcess() {
    const { procId } = this.state;
    this.generation++;
    this.starting = null;
    this.settleReady(new StoppedError());
    this.rejectPending(new StoppedError());
    this.patch({ procId: null, tasks: [] });
    if (procId) await ipc.claudeStop(procId).catch(() => undefined);
  }

  private rejectPending(error: Error) {
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const p of waiting) p.reject(error);
  }

  /** End the session's process. The next message resumes the conversation. */
  async stop() {
    this.turn++;
    this.cancelRequests();
    this.finishStreaming("error");
    const ending = this.endProcess();
    this.patch({ phase: "idle", activity: null, awaitingPermission: false, turnStartedAt: 0, stalled: false, trouble: null, queue: [], ...this.unsent });
    await ending;
  }

  /** Send a bridge command and wait for its `control_result`. */
  private control(procId: string, request: Record<string, unknown>, timeoutMs = 15_000): Promise<unknown> {
    const requestId = `req_${++requestCounter}_${Date.now().toString(36)}`;
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`Claude did not answer "${String(request.type)}" in time`));
      }, timeoutMs);
      const settle = (fn: () => void) => {
        window.clearTimeout(timer);
        this.pending.delete(requestId);
        fn();
      };
      this.pending.set(requestId, {
        resolve: (v) => settle(() => resolve(v)),
        reject: (e) => settle(() => reject(e)),
      });
      ipc.claudeSend(procId, { ...request, request_id: requestId }).catch((e) => settle(() => reject(new Error(errorMessage(e)))));
    });
  }

  // -------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------

  /** Start the session ahead of the first message (hides the startup time). */
  prewarm() {
    if (this.state.procId || this.starting || this.state.phase !== "idle" || this.prewarmFailed) return;
    this.runningProcess().catch((err) => {
      if (!(err instanceof StoppedError)) this.prewarmFailed = true;
    });
  }

  /** Send a message. While Claude is working it is queued. */
  async send(text: string, attachments: Attachment[], context: { block: string; label: string } | null) {
    const message: QueuedMessage = { id: crypto.randomUUID(), text, attachments, contextLabel: context?.label || undefined };
    const post = (procId: string) =>
      ipc.claudeSend(procId, {
        type: "user",
        id: message.id,
        context: context?.block,
        text: [text, attachmentText(attachments, this.root)].filter(Boolean).join("\n\n"),
        pictures: attachments.filter((a) => a.kind === "picture"),
      });
    if (this.state.phase !== "idle") {
      this.patch({ queue: [...this.state.queue, message] });
      return this.enqueue(message, post);
    }
    const turn = ++this.turn;
    this.upsert({ kind: "user", ...message });
    this.lastEventAt = this.at = Date.now();
    this.patch({
      phase: "starting",
      activity: this.state.procId && !this.starting ? "Thinking…" : "Starting Claude Code…",
      turnStartedAt: Date.now(),
      stalled: false,
      trouble: null,
    });
    try {
      const sent = this.runningProcess().then((procId) => {
        if (turn !== this.turn) return;
        this.patch({ phase: "working", activity: "Thinking…" });
        return post(procId);
      });
      this.outbox = sent.catch(() => undefined);
      await sent;
    } catch (err) {
      if (turn !== this.turn) return; // stopped, or the exit was reported already
      const tail = this.state.stderr.slice(-6).join("\n");
      this.notice("error", `${errorMessage(err)}${tail ? `\n${tail}` : ""}`);
      this.endTurn();
    }
  }

  /** Pass a queued message on to Claude Code, which keeps it until Claude takes it up. */
  private async enqueue(message: QueuedMessage, post: (procId: string) => Promise<void>) {
    const waiting = () => this.state.queue.some((m) => m.id === message.id);
    const sent = this.outbox.then(async () => {
      const { procId } = this.state;
      if (procId && waiting()) await post(procId);
    });
    this.outbox = sent.catch(() => undefined);
    try {
      await sent;
    } catch (err) {
      if (!waiting()) return;
      this.dequeue([message], true);
      this.notice("error", errorMessage(err));
    }
  }

  private dequeue(messages: QueuedMessage[], toDraft: boolean) {
    this.patch({ queue: this.state.queue.filter((m) => !messages.includes(m)), ...(toDraft ? backToDraft(messages, this.state) : {}) });
  }

  /** Take queued messages back, unless Claude is just taking them up: into the prompt, or away for good. */
  async withdraw(messages: QueuedMessage[], toDraft: boolean) {
    await this.outbox;
    for (const message of messages) {
      const { procId, queue } = this.state;
      if (!queue.includes(message)) continue;
      if (procId && !(await this.control(procId, { type: "withdraw", id: message.id }, 5000).catch(() => false))) continue;
      this.dequeue([message], toDraft);
    }
  }

  /** Claude takes up a queued message: it is part of the conversation from here on. */
  private takeUp(id: string) {
    const message = this.state.queue.find((m) => m.id === id);
    if (!message) return;
    this.upsert({ kind: "user", ...message });
    this.patch({ items: this.items, queue: this.state.queue.filter((m) => m !== message) });
    this.continueTurn();
  }

  /** Send the last message again, in place of the attempt that failed. */
  async sendAgain(context: { block: string; label: string } | null) {
    if (this.state.phase !== "idle") return;
    const index = this.items.map((it) => it.kind).lastIndexOf("user");
    const last = this.items[index];
    if (last?.kind !== "user") return;
    this.setItems(this.items.slice(0, index));
    await this.send(last.text, last.attachments ?? [], context);
  }

  /** Stop the turn. Queued messages go back into the prompt, or Claude goes on with them right away. */
  async interrupt(goOnWithQueue = false) {
    const { procId, phase, tasks } = this.state;
    if (phase === "idle") {
      if (!tasks.length) return;
      // The answer is finished; ending the session ends what it left running.
      await this.stop();
      this.notice("info", "Stopped what was still running in the background.");
      this.host.settled(this, "tasks");
      return;
    }
    const turn = this.turn;
    const giveUp = async () => {
      if (turn !== this.turn || this.state.phase === "idle") return;
      await this.stop();
      this.notice("info", "Interrupted.");
      this.host.settled(this, "turn");
    };
    if (phase === "starting" || !procId) return giveUp();
    this.patch({ activity: "Stopping…", awaitingPermission: false });
    this.cancelRequests();
    try {
      if (!goOnWithQueue) await this.withdraw([...this.state.queue].reverse(), true);
      await this.control(procId, { type: "interrupt" }, 8000);
      // The turn's result follows; don't wait for it forever.
      window.setTimeout(() => void giveUp(), 10_000);
    } catch {
      await giveUp();
    }
  }

  respond(id: string, decision: Decision, opts: { updatedInput?: ToolInput; message?: string } = {}) {
    const item = this.items[this.findIndex(id)];
    const { procId } = this.state;
    if (!item || item.kind !== "permission" || item.status !== "pending" || !procId) return;
    void ipc.claudeSend(procId, {
      type: "permission_response",
      id,
      behavior: decision === "deny" ? "deny" : "allow",
      always: decision === "session" ? "session" : decision === "always",
      updated_input: decision === "deny" ? undefined : (opts.updatedInput ?? item.input),
      message: decision === "deny" ? opts.message || "The user denied this action." : undefined,
    });
    this.lastEventAt = this.at = Date.now();
    this.update<"permission">(id, (it) => ({
      ...it,
      status: ANSWERED[decision],
      input: decision === "deny" ? it.input : (opts.updatedInput ?? it.input), // keeps the answers to questions
    }));
    this.answered = decision !== "deny" && item.toolName === "AskUserQuestion" ? this.turn : null;
    const runs = decision !== "deny" && !INTERACTIVE_TOOLS.has(item.toolName);
    this.requestSettled(runs ? describeTool(item.toolName, item.input, this.root) : this.thinking);
  }

  private requestSettled(activity: string) {
    const next = this.requests[0];
    this.patch(next ? { activity: waitingFor(next.toolName, next.input) } : { awaitingPermission: false, activity });
  }

  async setPermissionMode(mode: PermissionMode) {
    this.patch({ permissionMode: mode });
    if (mode === "bypassPermissions") {
      for (const it of this.requests) if (!INTERACTIVE_TOOLS.has(it.toolName)) this.respond(it.id, "allow");
    }
    await this.applyLive({ type: "set_permission_mode", mode });
  }

  async setModel(model: string) {
    this.patch({ model });
    await this.applyLive({ type: "set_model", model: model || null });
  }

  async setEffort(effort: string) {
    this.patch({ effort });
    await this.applyLive({ type: "set_effort", effort });
  }

  /** Change a running session, or restart it before the next message if that fails. */
  private async applyLive(request: Record<string, unknown>) {
    const { procId } = this.state;
    if (!procId) return;
    try {
      await this.control(procId, request);
    } catch {
      this.restartNeeded = true;
    }
  }

  /** A setting changed that only applies to a new process. */
  requireRestart() {
    if (this.state.procId || this.starting) this.restartNeeded = true;
  }

  /** Abandon a stalled request; the next message resumes the conversation. */
  async restart() {
    await this.stop();
    this.notice("info", "Session restarted. Your next message continues the conversation.");
  }

  /** No events while a turn is running usually means a stalled request. */
  checkStalled() {
    const s = this.state;
    const stalled = s.phase === "working" && !s.awaitingPermission && Date.now() - this.lastEventAt > 90_000;
    if (stalled !== s.stalled) this.patch({ stalled });
  }

  // -------------------------------------------------------------------------
  // Turns
  // -------------------------------------------------------------------------

  /** Claude continues by itself, e.g. when a background task has finished. */
  private continueTurn() {
    if (this.state.phase !== "idle") return;
    this.turn++;
    this.patch({ phase: "working", activity: "Thinking…", turnStartedAt: Date.now(), stalled: false });
  }

  private endTurn(patch: Partial<ConversationState> = {}) {
    this.turn++;
    this.at = Date.now();
    this.currentMessageId = null;
    this.cancelRequests();
    this.patch({ phase: "idle", items: this.items, activity: null, awaitingPermission: false, turnStartedAt: 0, stalled: false, trouble: null, queue: [], ...this.unsent, ...patch });
    this.host.settled(this, "turn");
  }

  /** The turn is over, and Claude Code goes on with what is queued. */
  private nextTurn(patch: Partial<ConversationState>) {
    this.turn++;
    this.at = Date.now();
    this.currentMessageId = null;
    this.cancelRequests();
    this.patch({ phase: "working", items: this.items, activity: "Thinking…", awaitingPermission: false, turnStartedAt: Date.now(), stalled: false, trouble: null, ...patch });
  }

  private cancelRequests() {
    if (!this.requests.length) return;
    this.setItems(this.items.map((it) => (it.kind === "permission" && it.status === "pending" ? { ...it, status: "cancelled" } : it)));
  }

  private finishStreaming(toolStatus: "done" | "error") {
    const open = (it: ChatItem) =>
      it.kind === "tool" ? it.status === "running" || it.status === "streaming" : (it.kind === "text" || it.kind === "thinking") && it.streaming;
    if (!this.items.some(open)) return;
    this.setItems(
      this.items.map((it) => {
        if (!open(it)) return it;
        if (it.kind === "tool") return { ...it, status: toolStatus, endedAt: Date.now() };
        return { ...it, streaming: false } as ChatItem;
      }),
    );
  }

  // -------------------------------------------------------------------------
  // Incoming events
  // -------------------------------------------------------------------------

  private handleEvent(ev: ClaudeEvent) {
    this.lastEventAt = Date.now();
    if (ev.type === "stderr") {
      this.patch({ stderr: [...this.state.stderr.slice(-40), ev.line] });
      return;
    }
    if (ev.type === "exit") return this.handleExit(ev.code);
    let msg: Record<string, any>;
    try {
      msg = JSON.parse(ev.line);
    } catch {
      return;
    }
    try {
      this.handleMessage(msg);
    } catch (err) {
      console.error("Failed to handle Claude message", err, msg);
    }
  }

  private handleExit(code: number | null) {
    const wasWorking = this.state.phase !== "idle";
    const suffix = code != null ? ` (code ${code})` : "";
    this.generation++;
    this.starting = null;
    this.settleReady(new Error(`The Claude Code SDK bridge exited${suffix}.`));
    this.rejectPending(new Error("Claude exited"));
    this.finishStreaming("error");
    this.patch({ procId: null, tasks: [] });
    if ((wasWorking || code) && !this.failureShown) {
      const tail = this.state.stderr.slice(-6).join("\n");
      this.notice("error", `Claude Code exited${suffix}.${tail ? `\n${tail}` : ""}`);
    }
    if (wasWorking) this.endTurn();
    else this.host.settled(this, "tasks");
  }

  private handleMessage(msg: Record<string, any>) {
    // Claude answers again.
    if (this.state.trouble && (msg.type === "stream_event" || msg.type === "assistant" || msg.type === "user")) this.patch({ trouble: null });
    switch (msg.type) {
      case "stream_event":
        this.handleStreamEvent(msg.event, msg.parent_tool_use_id ?? null);
        break;
      case "assistant":
        // Claude Code itself reports a failed request, in a message of its own.
        if (msg.error && !msg.parent_tool_use_id && (msg.error === "authentication_failed" || msg.message?.model === "<synthetic>")) this.handleFailure(msg.error, msg.message);
        else this.handleAssistant(msg.message, msg.parent_tool_use_id ?? null);
        break;
      case "user":
        this.handleUser(msg);
        break;
      case "system":
        this.handleSystem(msg);
        break;
      case "result":
        this.handleResult(msg);
        break;
      case "ready":
        this.settleReady();
        this.patch({ sdkVersion: msg.sdk_version ?? null });
        this.host.modelsKnown(Array.isArray(msg.models) ? msg.models : []);
        break;
      case "command_lifecycle":
        if (msg.state === "started") this.takeUp(msg.command_uuid);
        break;
      case "permission_request":
        this.handlePermissionRequest(msg);
        break;
      case "permission_withdrawn":
        if (!this.requests.some((it) => it.id === msg.id)) break; // answered just before
        this.setItems(this.items.filter((it) => it.id !== msg.id));
        this.requestSettled("Thinking…");
        break;
      case "ide_action": {
        const { procId } = this.state;
        void performIdeAction(String(msg.action), msg.params ?? {}, { root: this.root, background: !this.host.isActive(this) })
          .catch((err) => ({ ok: false, message: errorMessage(err) }))
          .then((result) => {
            if (procId) void ipc.claudeSend(procId, { type: "ide_action_result", id: msg.id, ...result }).catch(() => undefined);
          });
        break;
      }
      case "control_result": {
        const waiter = this.pending.get(msg.request_id);
        if (msg.ok) waiter?.resolve(msg.value);
        else waiter?.reject(new Error(msg.error ?? "Request failed"));
        break;
      }
      case "bridge_error": {
        const message = String(msg.message ?? "Claude Code SDK error");
        if (msg.fatal && this.state.sessionId && /No conversation found with session ID/i.test(message)) {
          this.failureShown = true;
          this.restartNeeded = true;
          this.patch({ sessionId: null });
          this.notice("warning", "Claude Code has deleted its copy of this conversation, so Claude doesn't remember what is above. You can still go on from here.");
          this.settleReady(new SessionGoneError());
          break;
        }
        if (!msg.fatal) {
          this.notice("error", message);
          break;
        }
        // The process is about to end. The next message starts another one.
        this.failureShown = true;
        this.restartNeeded = true;
        this.finishStreaming("error");
        this.upsert({ kind: "notice", id: `notice-${Date.now()}-${++noticeCounter}`, level: "error", text: message, failed: this.state.phase === "working" });
        if (this.state.phase !== "idle") this.endTurn();
        this.settleReady(new Error(message));
        break;
      }
      default:
        break;
    }
  }

  private handleStreamEvent(event: Record<string, any>, parent: string | null) {
    if (!event) return;
    switch (event.type) {
      case "message_start":
        this.currentMessageId = event.message?.id ?? null;
        if (!parent) this.continueTurn();
        this.setActivity(this.thinking);
        break;
      case "content_block_start": {
        if (!this.currentMessageId) break;
        const block = event.content_block ?? {};
        const key = `${this.currentMessageId}:${event.index}`;
        if (block.type !== "thinking") this.answered = null;
        if (block.type === "text") {
          this.upsert({ kind: "text", id: key, text: block.text ?? "", streaming: true, parent });
          this.setActivity("Writing…");
        } else if (block.type === "thinking") {
          this.upsert({ kind: "thinking", id: key, text: block.thinking ?? "", streaming: true, parent });
          this.setActivity(this.thinking);
        } else if (block.type === "tool_use" && block.id) {
          this.upsert({ kind: "tool", id: block.id, name: block.name, input: {}, partialJson: "", status: "streaming", parent, startedAt: Date.now() });
          this.setActivity(`Preparing ${toolVerb(block.name)}…`);
        }
        break;
      }
      case "content_block_delta": {
        if (!this.currentMessageId) break;
        const key = `${this.currentMessageId}:${event.index}`;
        const d = event.delta ?? {};
        if (d.type === "text_delta") this.update<"text">(key, (it) => ({ ...it, text: it.text + d.text }));
        else if (d.type === "thinking_delta") this.update<"thinking">(key, (it) => ({ ...it, text: it.text + d.thinking }));
        else if (d.type === "input_json_delta") {
          const tool = [...this.items].reverse().find((it) => it.kind === "tool" && it.status === "streaming");
          if (tool) this.update<"tool">(tool.id, (it) => ({ ...it, partialJson: it.partialJson + (d.partial_json ?? "") }));
        }
        break;
      }
      case "content_block_stop": {
        const it = this.items[this.findIndex(`${this.currentMessageId}:${event.index}`)];
        if (it && (it.kind === "text" || it.kind === "thinking")) this.update<"text">(it.id, (x) => ({ ...x, streaming: false }));
        break;
      }
      default:
        break;
    }
  }

  private handleAssistant(message: Record<string, any>, parent: string | null) {
    if (!message?.content || !Array.isArray(message.content)) return;
    const msgId: string = message.id ?? `msg-${Date.now()}`;
    // Claude Code's own messages, e.g. about an error, name "<synthetic>" as their model.
    if (message.model && !message.model.startsWith("<") && message.model !== this.state.activeModel) this.patch({ activeModel: message.model });
    for (const block of message.content) {
      const index = this.blockCursor.get(msgId) ?? 0;
      this.blockCursor.set(msgId, index + 1);
      if (block.type !== "thinking") this.answered = null;
      const key = `${msgId}:${index}`;
      if (block.type === "text") {
        if (block.text) this.upsert({ kind: "text", id: key, text: block.text, streaming: false, parent });
      } else if (block.type === "thinking") {
        if (block.thinking) this.upsert({ kind: "thinking", id: key, text: block.thinking, streaming: false, parent });
      } else if (block.type === "tool_use") {
        const input = (block.input ?? {}) as ToolInput;
        const found = this.items[this.findIndex(block.id)];
        const prev = found?.kind === "tool" ? found : null;
        const status = prev && (prev.status === "done" || prev.status === "error") ? prev.status : "running";
        this.upsert({
          kind: "tool",
          id: block.id,
          name: block.name,
          input,
          partialJson: "",
          status,
          result: prev?.result,
          parent,
          startedAt: prev?.startedAt ?? Date.now(),
        });
        if (block.name === "TodoWrite") this.patch({ todos: todosFrom(input) });
        if (status === "running") this.setActivity(describeTool(block.name, input, this.root));
      }
    }
  }

  private handleFailure(error: string, message: Record<string, any>) {
    const answer = resultText(message?.content);
    const signIn = error === "authentication_failed";
    this.upsert({
      kind: "notice",
      id: `notice-${Date.now()}-${++noticeCounter}`,
      level: "error",
      text: signIn ? signInProblem(answer) : failureText(answer),
      failed: true,
      signIn: signIn || error === "oauth_org_not_allowed",
    });
    if (signIn) this.host.signInFailed(this);
  }

  private handleUser(msg: Record<string, any>) {
    const content = msg.message?.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (block.type === "tool_result") {
        const tool = this.items[this.findIndex(block.tool_use_id)];
        if (tool?.kind !== "tool") continue;
        const text = resultText(block.content);
        this.update<"tool">(tool.id, (it) => ({
          ...it,
          status: block.is_error ? "error" : "done",
          result: text.length > 40_000 ? text.slice(0, 40_000) + "\n… (truncated)" : text,
          endedAt: Date.now(),
        }));
        const path = modifiedPath(tool.name, tool.input);
        if (path && !block.is_error && projectStore.get().root === this.root) {
          // Sync immediately instead of waiting for the watcher.
          markAgentTouched(path);
          handleFsChanges([path]);
          void onDiskChange(path);
          jupyterOnDiskChange([path]);
          marimoOnDiskChange([path]);
        }
        if (tool.name === "Bash" && changesPackages(String(tool.input.command)) && projectStore.get().root === this.root) void refreshEnv();
        this.setActivity(this.thinking);
      } else if (block.type === "text" && typeof block.text === "string" && /^\[Request interrupted by user/.test(block.text)) {
        this.notice("info", "Interrupted.");
      }
    }
  }

  private handleSystem(msg: Record<string, any>) {
    switch (msg.subtype) {
      case "init":
        this.patch({
          sessionId: msg.session_id ?? this.state.sessionId,
          activeModel: msg.model ?? null,
          ...(msg.permissionMode ? { permissionMode: msg.permissionMode as PermissionMode } : {}),
        });
        break;
      case "status":
        if (msg.permissionMode) this.patch({ permissionMode: msg.permissionMode as PermissionMode });
        if (msg.status === "requesting") {
          this.continueTurn();
          this.setActivity(this.thinking);
        } else if (msg.status === "compacting") this.setActivity("Compacting conversation…");
        break;
      case "api_retry": {
        const trouble = `${requestProblem(msg.error_status)} Trying again (${msg.attempt} of ${msg.max_retries})…`;
        this.setActivity(trouble);
        // The first repetition usually succeeds at once.
        if (msg.attempt > 1 || Date.now() - this.state.turnStartedAt > 8000) this.patch({ trouble });
        break;
      }
      case "compact_boundary":
        this.notice("info", "Conversation compacted to free up context.");
        break;
      case "background_tasks_changed": {
        const list = Array.isArray(msg.tasks) ? (msg.tasks as Record<string, unknown>[]) : [];
        const had = this.state.tasks.length > 0;
        this.patch({
          tasks: list.map((t) => ({
            id: String(t.task_id),
            description: String(t.description ?? "A background task"),
            startedAt: Number(t.start_time) || Date.now(),
          })),
        });
        if (had && !list.length && this.state.phase === "idle") this.host.settled(this, "tasks");
        break;
      }
      default:
        break;
    }
  }

  private handleResult(msg: Record<string, any>) {
    const ok = msg.subtype === "success" && !msg.is_error;
    this.finishStreaming(ok ? "done" : "error");
    this.upsert({
      kind: "result",
      id: `result-${msg.uuid ?? Date.now()}`,
      ok,
      subtype: msg.subtype ?? "",
      durationMs: msg.duration_ms ?? 0,
      costUsd: msg.total_cost_usd ?? 0,
      turns: msg.num_turns ?? 0,
    });
    if (!ok && msg.subtype !== "error_during_execution" && Array.isArray(msg.errors) && msg.errors.length) {
      this.notice("error", msg.errors.join("\n"));
    }
    const patch = { costUsd: this.state.costUsd + (msg.total_cost_usd ?? 0), sessionId: msg.session_id ?? this.state.sessionId };
    if (this.state.queue.length) this.nextTurn(patch);
    else this.endTurn(patch);
  }

  private handlePermissionRequest(msg: Record<string, any>) {
    const { procId, permissionMode } = this.state;
    // Claude Code only knows its own tools for edits.
    const allowed = permissionMode === "bypassPermissions" ? !INTERACTIVE_TOOLS.has(msg.tool_name) : permissionMode === "acceptEdits" && msg.tool_name === "mcp__ade__arrange_cells";
    if (allowed && procId) {
      void ipc.claudeSend(procId, { type: "permission_response", id: msg.id, behavior: "allow", always: false, updated_input: msg.input ?? {} });
      return;
    }
    const request: PermissionItem = {
      kind: "permission",
      id: msg.id,
      toolName: msg.tool_name,
      toolUseId: msg.tool_use_id ?? undefined,
      input: (msg.input ?? {}) as ToolInput,
      suggestions: Array.isArray(msg.suggestions) ? msg.suggestions : [],
      description: msg.title ?? msg.description ?? undefined,
      said: saidBefore(this.items, msg.tool_use_id),
      askedAt: Date.now(),
      status: "pending",
    };
    this.upsert(request);
    this.at = Date.now();
    this.patch({
      awaitingPermission: true,
      activity: waitingFor(msg.tool_name, msg.input),
    });
    this.host.needsInput(this, request);
  }
}
