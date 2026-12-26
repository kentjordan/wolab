// Claude Code in the IDE: which conversation the panel shows, the ones working
// in the background, the settings they start with, and the saved ones.
//
// `claudeStore` mirrors the active conversation, so the panel only ever deals
// with one. `conversationsStore` describes everything that is running, for the
// dashboard.
import { getCurrentWindow } from "@tauri-apps/api/window";
import { attachmentFor, attachmentLabel, sameAttachment, savePicture, type Attachment, type Lines } from "../lib/attachments";
import { errorMessage, ipc, type ClaudeInfo } from "../lib/ipc";
import { toolTarget, toolVerb, type Todo, type ToolInput } from "../lib/claudeTools";
import type { ClaudeModel } from "../lib/models";
import { basename, relative } from "../lib/paths";
import { createStore, storage } from "../lib/store";
import {
  Conversation,
  emptyState,
  lastStep,
  type BackgroundTask,
  type ChatItem,
  type ConversationHost,
  type ConversationInit,
  type ConversationSettings,
  type ConversationState,
  type ConversationStatus,
  type Decision,
  type PermissionItem,
  type PermissionMode,
  type QueuedMessage,
} from "./conversation";
import {
  archiveEntry,
  currentId,
  findEntry,
  listEntries,
  loadMessages,
  removeEntry,
  saveEntry,
  saveMessages,
  setCurrentId,
  type ConversationEntry,
  type SavedMessages,
} from "./conversationHistory";
import { agentActivity } from "./agentActivity";
import { authStore, canSignOut, cancelSignIn, checkSignIn, planLabel, removeSignIn, signIn, type SignInMethod } from "./auth";
import { activeFile, editorStore, getTab, saveAll } from "./editor";
import { getCursorLine, getSelectionInfo } from "./editorView";
import { flushAllJupyter, peekJupyterSession } from "./jupyter";
import { marimoStore } from "./marimo";
import { flushAllNotebooks, peekNotebookSession } from "./notebook";
import { projectStore } from "./project";
import { confirmDialog, notify, setDashboard, setPanel, uiStore } from "./ui";

export { awaitedInput, conversationStatus, isOpenQuestion, isOpenRead, lastSaid, needsGoAhead, WITH_ANSWER, type ChatItem, type ConversationStatus, type Decision, type PermissionItem, type PermissionMode, type Phase } from "./conversation";
export { historyStore, listAllEntries, type ConversationEntry } from "./conversationHistory";

interface ClaudeState extends ConversationState {
  conversationId: string | null;
  info: ClaudeInfo | null;
  includeContext: boolean;
  saveBeforeSend: boolean;
  /** Load the user's own MCP servers and claude.ai connectors (slower startup). */
  useUserMcp: boolean;
  /** What Claude Code offered last; empty until it first ran. */
  models: ClaudeModel[];
}

/** How a new conversation starts. Another effort or mode counts for the one it was chosen in. */
const startSettings = (): ConversationSettings => ({
  model: storage.get("an.claude.model", ""),
  effort: "xhigh",
  permissionMode: "default",
});

export const claudeStore = createStore<ClaudeState>({
  ...emptyState(startSettings()),
  conversationId: null,
  info: null,
  includeContext: storage.get("an.claude.includeContext", true),
  saveBeforeSend: storage.get("an.claude.saveBeforeSend", true),
  useUserMcp: storage.get("an.claude.useUserMcp", false),
  models: storage.get<ClaudeModel[]>("an.claude.models", []),
});

/** A conversation at work, as the dashboard shows it. */
export interface ConversationSummary {
  id: string;
  root: string;
  project: string;
  title: string;
  status: ConversationStatus;
  activity: string | null;
  stalled: boolean;
  startedAt: number;
  /** Unanswered approvals and questions. */
  requests: PermissionItem[];
  todos: Todo[];
  /** The panel shows it right now. */
  active: boolean;
}

export const conversationsStore = createStore<{ live: ConversationSummary[] }>({ live: [] });

// ---------------------------------------------------------------------------
// Live conversations: the active one and those working in the background
// ---------------------------------------------------------------------------

const live = new Map<string, Conversation>();
let active: Conversation | null = null;

const host: ConversationHost = {
  changed(conv, patch) {
    if (conv === active) claudeStore.set(patch);
    if (!live.has(conv.id)) return;
    scheduleSave(conv);
    scheduleSummaries();
  },
  needsInput(conv, request) {
    void saveConversation(conv);
    if (conv === active) setPanel("claude", true);
    else if (!uiStore.get().dashboard) {
      const question = request.toolName === "AskUserQuestion";
      notify("warning", question ? "Claude has a question" : "Claude needs your approval", describe(conv), 15_000, {
        label: "Review",
        session: true,
        run: () => setDashboard(true, conv.id),
      });
    }
  },
  settled(conv, reason) {
    void saveConversation(conv);
    if (conv === active || conv.busy) return;
    if (reason === "turn") announce(conv);
    // A finished background conversation no longer needs its process. After a
    // background task Claude usually goes on by itself, so give it a moment.
    window.setTimeout(() => {
      if (conv === active || conv.busy || !live.has(conv.id)) return;
      if (reason === "tasks") announce(conv);
      void retire(conv);
    }, 6000);
  },
  signInFailed() {
    void checkSignIn();
  },
  isActive: (conv) => conv === active,
  useUserMcp: () => claudeStore.get().useUserMcp,
  modelsKnown(models) {
    storage.set("an.claude.models", models);
    claudeStore.set({ models });
  },
};

/** Claude is changing the open project right now. */
agentActivity.busy = () => {
  const { root } = projectStore.get();
  return [...live.values()].some((c) => c.root === root && c.state.phase !== "idle");
};

function describe(conv: Conversation) {
  return conv.root === projectStore.get().root ? conv.title : `${conv.title}\n${conv.project}`;
}

/** Opens a conversation in its project; set by `workspace.ts`, which can switch projects. */
export const conversationOpener: { open: (root: string, id: string) => Promise<boolean> } = { open: async () => false };

/** Tell the user how a background conversation ended (not when they stopped it). */
function announce(conv: Conversation) {
  if (uiStore.get().dashboard) return;
  const open = { label: "Open", session: true, run: () => void conversationOpener.open(conv.root, conv.id) };
  if (conv.status === "done") notify("success", "Claude finished", describe(conv), 10_000, open);
  else if (conv.status === "error") notify("error", "Claude stopped with an error", describe(conv), 15_000, open);
}

/** End a conversation that isn't needed any more. It stays in the history. */
async function retire(conv: Conversation) {
  if (!live.has(conv.id)) return;
  await saveConversation(conv).catch(() => undefined);
  if (conv === active || conv.busy) return;
  live.delete(conv.id);
  scheduleSummaries();
  await conv.stop();
}

function create(init: Omit<ConversationInit, "settings">, saved?: SavedMessages | null): Conversation {
  const { model, effort, permissionMode } = startSettings();
  return new Conversation(
    {
      ...init,
      settings: { model, effort: saved?.effort ?? effort, permissionMode: saved?.permissionMode ?? permissionMode },
      items: saved?.items ?? init.items,
      todos: saved?.todos,
      draft: saved?.draft ?? init.draft,
      attachments: saved?.attachments ?? init.attachments,
    },
    host,
  );
}

/** Show a conversation in the panel. The previous one goes on in the background
 *  if it is busy, and is saved and ended otherwise. */
function activate(conv: Conversation) {
  const previous = active;
  if (previous === conv) return;
  active = conv;
  live.set(conv.id, conv);
  setCurrentId(conv.root, conv.isEmpty ? null : conv.id);
  claudeStore.set({ ...conv.state, conversationId: conv.id });
  scheduleSummaries();
  if (previous) leave(previous);
}

function leave(conv: Conversation) {
  if (conv.busy) void saveConversation(conv);
  else void retire(conv);
}

let summaryTimer: number | undefined;

function scheduleSummaries() {
  if (summaryTimer !== undefined) return;
  summaryTimer = window.setTimeout(() => {
    summaryTimer = undefined;
    const next = [...live.values()]
      .filter((c) => c.busy)
      .map(summarize)
      .sort((a, b) => b.startedAt - a.startedAt);
    const previous = conversationsStore.get().live;
    if (next.length === previous.length && next.every((n, i) => sameSummary(n, previous[i]))) return;
    conversationsStore.set({ live: next });
  }, 120);
}

function backgroundActivity(tasks: BackgroundTask[]) {
  return tasks.length === 1 ? `In the background: ${tasks[0].description}` : `${tasks.length} background tasks`;
}

function summarize(conv: Conversation): ConversationSummary {
  const s = conv.state;
  const idle = s.phase === "idle";
  return {
    id: conv.id,
    root: conv.root,
    project: conv.project,
    title: conv.title,
    status: conv.status,
    activity: idle ? backgroundActivity(s.tasks) : s.activity,
    stalled: s.stalled,
    startedAt: idle ? Math.min(...s.tasks.map((t) => t.startedAt)) : s.turnStartedAt,
    requests: conv.requests,
    todos: s.todos,
    active: conv === active,
  };
}

function progress(conv: Conversation) {
  const { todos } = conv.state;
  return todos.length ? { done: todos.filter((t) => t.status === "completed").length, total: todos.length } : null;
}

function sameSummary(a: ConversationSummary, b: ConversationSummary) {
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.status === b.status &&
    a.activity === b.activity &&
    a.stalled === b.stalled &&
    a.startedAt === b.startedAt &&
    a.active === b.active &&
    a.todos === b.todos &&
    a.requests.length === b.requests.length &&
    a.requests.every((r, i) => r === b.requests[i])
  );
}

window.setInterval(() => live.forEach((c) => c.checkStalled()), 5000);

/** Conversations that are working or waiting for an answer. */
export function busyConversations(): Conversation[] {
  return [...live.values()].filter((c) => c.busy);
}

// ---------------------------------------------------------------------------
// Saving
// ---------------------------------------------------------------------------

const saveTimers = new Map<string, number>();

/** Save soon. Changes keep coming while Claude writes, so this doesn't wait for a pause. */
function scheduleSave(conv: Conversation) {
  if (conv.isEmpty || saveTimers.has(conv.id)) return;
  saveTimers.set(
    conv.id,
    window.setTimeout(() => void saveConversation(conv), 2500),
  );
}

let saveFailed = false;

async function saveConversation(conv: Conversation) {
  window.clearTimeout(saveTimers.get(conv.id));
  saveTimers.delete(conv.id);
  if (conv.isEmpty) return;
  const { sessionId, todos, effort, permissionMode } = conv.state;
  saveEntry({
    id: conv.id,
    root: conv.root,
    sessionId,
    title: conv.title,
    status: conv.status,
    at: conv.at,
    lastStep: lastStep(conv.messages, conv.root),
    todos: progress(conv) ?? undefined,
  });
  if (conv === active) setCurrentId(conv.root, conv.id);
  try {
    await saveMessages(conv.id, {
      items: conv.messages,
      todos,
      ...conv.unsent,
      effort,
      // "Allow all" has to be chosen again.
      permissionMode: permissionMode === "bypassPermissions" ? undefined : permissionMode,
    });
    saveFailed = false;
  } catch (err) {
    console.error("Could not save a conversation", err);
    if (!saveFailed) notify("error", "This conversation could not be saved", String((err as Error)?.message ?? err));
    saveFailed = true;
  }
}

/** Write what is not saved yet (before the app quits). */
export async function flushConversations() {
  await Promise.all([...live.values()].map((c) => saveConversation(c)));
}

// ---------------------------------------------------------------------------
// The active conversation
// ---------------------------------------------------------------------------

function buildIdeContext(attachments: Attachment[] = []): { block: string; label: string } | null {
  const lines: string[] = [];
  let label = "";
  const root = projectStore.get().root;
  const rel = (p: string) => (root ? relative(root, p) : p);
  const file = activeFile(editorStore.get());
  const tabs = editorStore.get().tabs.filter((t) => !t.review);
  if (file) {
    const tab = getTab(file);
    const kind = tab?.isMarimo
      ? ` (marimo notebook, ${tab.view === "notebook" ? "notebook view" : "source view"})`
      : tab?.isJupyter
        ? ` (Jupyter notebook, ${tab.view === "notebook" ? "notebook view" : "JSON view"})`
        : "";
    lines.push(`Active file: ${rel(file)}${kind}${tab?.dirty ? " [has unsaved changes]" : ""}`);
    label = rel(file);
    const sel = getSelectionInfo(file);
    const attached = (lines: Lines) => attachments.some((a) => sameAttachment(a, { kind: "file", path: file, lines }));
    if (sel && !attached([sel.startLine, sel.endLine])) {
      const text = sel.text.length > 6000 ? sel.text.slice(0, 6000) + "\n… (truncated)" : sel.text;
      lines.push(`Selected lines ${sel.startLine}-${sel.endLine}:\n\`\`\`\n${text}\n\`\`\``);
      label += ` L${sel.startLine}-${sel.endLine}`;
    } else {
      const line = getCursorLine(file);
      if (line) lines.push(`Cursor at line ${line}`);
    }
  }
  const jnb = file ? peekJupyterSession(file) : undefined;
  if (jnb && jnb.state.status === "ready") {
    const st = jnb.state;
    lines.push(`Live Jupyter kernel: ${st.kernel}${st.kernelInfo ? ` (${st.kernelInfo.display_name}, ${st.kernelInfo.language} ${st.kernelInfo.version})` : ""}. Cells (id, type, [execution count], status):`);
    st.cells.slice(0, 80).forEach((c, i) => {
      const err = c.outputs.find((o) => o.output_type === "error");
      const first = c.source.split("\n").find((l) => l.trim()) ?? "";
      const status = c.type === "code" ? ` [${c.executionCount ?? " "}] ${jnb.cellStatus(c.id)}` : "";
      lines.push(`  [${i + 1}] ${c.id} ${c.type}${status}${err && err.output_type === "error" ? ` ${err.ename}: ${err.evalue.slice(0, 100)}` : ""} — ${first.slice(0, 70)}`);
    });
  }
  const nb = file ? peekNotebookSession(file) : undefined;
  if (nb && nb.state.status === "ready") {
    const st = nb.state;
    lines.push(`Live notebook: notebook_id=${st.notebookId} (use with \`marimo pair --notebook\`)`);
    const cellLines = st.order.slice(0, 60).map((id, i) => {
      const cell = st.cells[id];
      const status = nb.cellStatus(id);
      const shown = st.shownExec[id] ? st.executions[st.shownExec[id]] : undefined;
      const err = shown?.outcome?.kind === "failed" ? ` ${shown.outcome.error?.name ?? "error"}: ${(shown.outcome.error?.message ?? "").slice(0, 120)}` : "";
      const defs = st.analysis[id]?.defs?.length ? ` defines ${st.analysis[id].defs.slice(0, 8).join(", ")}` : "";
      const first = (cell?.code ?? "").split("\n").find((l) => l.trim()) ?? "";
      return `  [${i + 1}] ${id} (${status}${err})${defs} — ${first.slice(0, 70)}`;
    });
    if (cellLines.length) lines.push(`Notebook cells:\n${cellLines.join("\n")}`);
    const vars = Object.entries(st.variables)
      .filter(([, v]) => v.type)
      .slice(0, 40)
      .map(([k, v]) => `${k}: ${v.type}`);
    if (vars.length) lines.push(`Kernel variables: ${vars.join(", ")}`);
  }
  const others = tabs.filter((t) => t.path !== file).map((t) => rel(t.path));
  if (others.length) lines.push(`Other open tabs: ${others.join(", ")}`);
  const marimo = marimoStore.get();
  if (marimo.status === "running" && marimo.info) {
    lines.push(`marimo server: url=${marimo.info.url} token_file=${marimo.info.tokenFile} marimo=${marimo.info.launcher}`);
  }
  const env = projectStore.get().env;
  if (env?.python) lines.push(`Python: ${env.python}${env.pythonVersion ? ` (${env.pythonVersion})` : ""}`);
  if (!lines.length) return null;
  return { block: `<ide_context>\n${lines.join("\n")}\n</ide_context>`, label };
}

/** Send what is in the prompt. While Claude is working it is queued. */
export async function sendDraft() {
  const conv = active;
  if (!conv) return;
  const { draft, attachments } = conv.state;
  const text = draft.trim();
  if (!text && !attachments.length) return;
  // At once: a second Enter must not send it again.
  conv.patch({ draft: "", attachments: [] });
  // Claude Code's commands for its terminal, which it can't run in a session of the SDK.
  if (text === "/login") openSignIn();
  else if (text === "/logout") await signOut();
  else await deliver(conv, text, attachments);
}

/** Send a message of the app's own, such as "Continue", unless Claude is working already. */
export async function sendMessage(text: string, attachments: Attachment[] = []) {
  if (active) await deliver(active, text, attachments, false);
}

async function deliver(conv: Conversation, text: string, attachments: Attachment[], mayQueue = true) {
  const { saveBeforeSend, includeContext } = claudeStore.get();
  if (saveBeforeSend) {
    await saveAll();
    await Promise.all([flushAllNotebooks(), flushAllJupyter()]);
  }
  if (!mayQueue && conv.state.phase !== "idle") return;
  const sending = conv.send(text, attachments, includeContext ? buildIdeContext(attachments) : null);
  void saveConversation(conv);
  // Writing in an archived conversation takes it out of the archive.
  if (findEntry(conv.root, conv.id)?.archived) archiveEntry(conv.root, conv.id, false);
  await sending;
}

/** Send the active conversation's last message again, e.g. after signing in. */
export async function sendAgain() {
  await active?.sendAgain(claudeStore.get().includeContext ? buildIdeContext() : null);
}

/** The messages of a conversation that is open or still running. */
export function conversationItems(id: string): ChatItem[] | null {
  return live.get(id)?.state.items ?? (claudeStore.get().conversationId === id ? claudeStore.get().items : null);
}

/** The messages of a conversation as they are now, or else as they were saved. */
export async function readConversation(root: string, id: string): Promise<ChatItem[]> {
  return conversationItems(id) ?? (await loadMessages(root, id))?.items ?? [];
}

/** Stop the active conversation's turn, or that of a given one. */
export async function interrupt(id?: string) {
  await (id ? live.get(id) : active)?.interrupt();
}

/** Stop what Claude is doing and let it go on with the queued messages. */
export async function sendQueuedNow() {
  await active?.interrupt(true);
}

/** Put a queued message back into the prompt. */
export async function editQueued(message: QueuedMessage) {
  await active?.withdraw([message], true);
}

export async function removeQueued(message: QueuedMessage) {
  await active?.withdraw([message], false);
}

export function respondPermission(
  id: string,
  decision: Decision,
  opts: { updatedInput?: ToolInput; message?: string } = {},
  conversationId?: string | null,
) {
  (conversationId ? live.get(conversationId) : active)?.respond(id, decision, opts);
}

export async function setPermissionMode(mode: PermissionMode) {
  await active?.setPermissionMode(mode);
}

export async function setModel(model: string) {
  storage.set("an.claude.model", model);
  if (active) await active.setModel(model);
  else claudeStore.set({ model });
}

export async function setEffort(effort: string) {
  await active?.setEffort(effort);
}

export function setIncludeContext(v: boolean) {
  storage.set("an.claude.includeContext", v);
  claudeStore.set({ includeContext: v });
}

export function setUseUserMcp(v: boolean) {
  storage.set("an.claude.useUserMcp", v);
  claudeStore.set({ useUserMcp: v });
  live.forEach((c) => c.requireRestart());
}

export function setSaveBeforeSend(v: boolean) {
  storage.set("an.claude.saveBeforeSend", v);
  claudeStore.set({ saveBeforeSend: v });
}

export function setDraft(draft: string) {
  if (active) active.patch({ draft });
  else claudeStore.set({ draft });
}

/** Add something to the next message, unless it is there already. */
export function addAttachment(added: Attachment) {
  const attachments = active?.state.attachments;
  if (attachments && !attachments.some((a) => sameAttachment(a, added))) active?.patch({ attachments: [...attachments, added] });
}

async function attach(name: string, attachment: Promise<Attachment>) {
  try {
    addAttachment(await attachment);
  } catch (err) {
    notify("error", `${name} could not be added`, errorMessage(err));
  }
}

/** Add files, folders and pictures to the next message. */
export async function attachPaths(paths: string[]) {
  for (const path of paths) await attach(basename(path), attachmentFor(path));
}

/** Add pictures that are not files, e.g. from the clipboard. */
export async function attachPictures(pictures: Blob[]) {
  for (const picture of pictures) await attach("This picture", savePicture(picture).then((path) => ({ kind: "picture", path })));
}

export function removeAttachment(removed: Attachment) {
  active?.patch({ attachments: active.state.attachments.filter((a) => a !== removed) });
}

/** Start the session ahead of the first message (hides startup time). */
export function prewarm() {
  if (claudeStore.get().info?.runtime && projectStore.get().root && authStore.get().signedIn !== false) active?.prewarm();
}

/** Abandon a stalled request: stop the session (it is resumed on the next message). */
export async function restartSession() {
  await active?.restart();
}

/** Start a new conversation. A running one goes on in the background. */
export async function newChat() {
  const { root } = projectStore.get();
  if (!root || !active || (active.isEmpty && !active.busy && !active.messages.length)) return;
  const previous = active;
  // A message that wasn't sent moves along.
  const { draft, attachments } = previous.state;
  if (draft || attachments.length) previous.patch({ draft: "", attachments: [] });
  activate(create({ root, draft, attachments }));
  if (previous.busy) {
    const waiting = previous.state.awaitingPermission;
    notify("info", waiting ? "Waiting for you in the background" : "Still running in the background", previous.title, 6000, {
      label: "Dashboard",
      session: true,
      run: () => setDashboard(true, previous.id),
    });
  }
}

/** The conversation as Markdown (for copying or saving). */
export function exportTranscript(): string {
  const root = active?.root ?? "";
  const out: string[] = [];
  for (const it of active?.messages ?? []) {
    if (it.kind === "user") out.push(["## You", it.text, it.attachments?.length && `Attached: ${it.attachments.map(attachmentLabel).join(", ")}`].filter(Boolean).join("\n\n"));
    else if (it.kind === "text" && !it.parent) out.push(`## Claude\n\n${it.text}`);
    else if (it.kind === "tool" && !it.parent) out.push(`> ${toolVerb(it.name, it.input)} ${toolTarget(it.name, it.input, (p) => relative(root, p))}`.trim());
  }
  return out.join("\n\n") + "\n";
}

// ---------------------------------------------------------------------------
// Saved conversations
// ---------------------------------------------------------------------------

/** How a saved conversation stands now. One that was cut off by quitting the app was interrupted. */
export function entryStatus(entry: ConversationEntry): ConversationStatus {
  const conv = live.get(entry.id);
  if (conv) return conv.status;
  return entry.status === "running" || entry.status === "needs-input" ? "interrupted" : entry.status;
}

/** The saved conversations of the open project. */
export function listHistory(): ConversationEntry[] {
  const { root } = projectStore.get();
  return root ? listEntries(root) : [];
}

let opening = 0;

/** Show a conversation of the open project: live if it is running, otherwise its
 *  saved messages (the next message resumes its session). */
export async function openConversation(id: string): Promise<boolean> {
  const { root } = projectStore.get();
  if (!root) return false;
  const request = ++opening;
  let conv = live.get(id) ?? null;
  if (!conv) {
    const entry = findEntry(root, id);
    if (!entry) return false;
    let saved: SavedMessages | null;
    try {
      saved = await loadMessages(root, id);
    } catch (err) {
      notify("error", "This conversation could not be read", String((err as Error)?.message ?? err));
      return false;
    }
    if (request !== opening || projectStore.get().root !== root) return false;
    const missing: ChatItem = { kind: "notice", id: "notice-missing", level: "info", text: "The messages of this conversation are no longer stored here. Claude still has them: your next message continues it." };
    conv = live.get(id) ?? create({ id, root, title: entry.title, sessionId: entry.sessionId, at: entry.at, items: [missing] }, saved);
  }
  if (conv.root !== root) return false;
  // A first message that wasn't sent would be lost.
  if (active?.isEmpty) {
    const { draft, attachments } = active.state;
    if ((draft || attachments.length) && !conv.state.draft && !conv.state.attachments.length) conv.patch({ draft, attachments });
  }
  activate(conv);
  return true;
}

export function setHistoryArchived(entry: ConversationEntry, archived: boolean) {
  archiveEntry(entry.root, entry.id, archived);
}

export async function deleteHistory(entry: ConversationEntry) {
  const conv = live.get(entry.id);
  if (conv) {
    if (conv.busy) return;
    if (conv === active) await newChat();
    live.delete(conv.id);
    window.clearTimeout(saveTimers.get(conv.id));
    saveTimers.delete(conv.id);
    await conv.stop();
  }
  await removeEntry(entry.root, entry.id);
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

/** Show a project's conversation: the given one, or the one that was open last. */
export async function loadChat(root: string, id?: string) {
  // A project's settings can say how Claude Code signs in there.
  if (claudeStore.get().info?.runtime) void checkSignIn();
  const wanted = id ?? currentId(root);
  if (wanted && (await openConversation(wanted))) return;
  activate(create({ root }));
}

/** No project is open any more. What is running goes on in the background. */
export async function resetClaude() {
  const previous = active;
  opening++;
  active = null;
  claudeStore.set({ ...emptyState(startSettings()), conversationId: null });
  scheduleSummaries();
  if (previous) leave(previous);
}

export async function loadClaudeInfo() {
  try {
    const info = await ipc.claudeInfo();
    claudeStore.set({ info });
    if (info.runtime) void checkSignIn();
  } catch {
    claudeStore.set({ info: { runtime: null, runtimePath: null, cliPath: null } });
  }
}

// ---------------------------------------------------------------------------
// Signing in and out
// ---------------------------------------------------------------------------

/** Show the sign-in screen, also to switch to another account. */
export function openSignIn() {
  authStore.set({ dialog: true, error: null });
}

export function closeSignIn() {
  authStore.set({ dialog: false });
  cancelSignIn();
}

export async function startSignIn(method: SignInMethod) {
  if (!(await signIn(method))) return;
  authStore.set({ dialog: false });
  const { account } = authStore.get();
  notify("success", "Signed in to Claude Code", account ? [planLabel(account), account.email].filter(Boolean).join(" · ") : undefined);
  // The user is still looking at the browser.
  void getCurrentWindow()
    .setFocus()
    .catch(() => undefined);
}

export async function signOut() {
  const { account } = authStore.get();
  if (!canSignOut(account)) {
    notify("info", account ? `Claude Code uses: ${planLabel(account)}` : "Claude Code is not signed in", account ? "This is set outside of Claude Code, so there is no account to sign out of." : undefined);
    return;
  }
  const busy = busyConversations().length;
  const ok = await confirmDialog(
    "Sign out of Claude Code?",
    `Claude Code is then signed out everywhere on this Mac, also in the terminal.${busy ? ` ${busy === 1 ? "The conversation that is still running stops." : `The ${busy} conversations that are still running stop.`}` : ""} Your conversations are kept.`,
    "Sign Out",
    true,
  );
  if (!ok || authStore.get().signingOut) return;
  authStore.set({ signingOut: true });
  try {
    await Promise.all([...live.values()].map((c) => c.stop()));
    await removeSignIn();
    notify("success", "Signed out of Claude Code");
  } catch (err) {
    notify("error", "Could not sign out of Claude Code", errorMessage(err));
  } finally {
    authStore.set({ signingOut: false });
  }
}

/** Sessions read the sign-in when they start, so those that wait for a message start again. */
let seenSignIn: string | null = null;
authStore.subscribe(() => {
  const { signedIn, account, changes } = authStore.get();
  if (signedIn === null) return;
  const now = JSON.stringify([signedIn, account?.method, account?.email, account?.organization, changes]);
  if (now === seenSignIn) return;
  const first = seenSignIn === null;
  seenSignIn = now;
  if (first) return;
  for (const conv of live.values()) {
    if (conv.busy) conv.requireRestart();
    else if (conv.state.procId) void conv.stop();
  }
});

// Somebody may have signed in from the terminal meanwhile.
window.addEventListener("focus", () => {
  const { signedIn, attempt } = authStore.get();
  if (signedIn === false && !attempt) void checkSignIn();
});
