// Claude's requests opened as an editor tab, with room to read them: a proposed
// plan, or the full diff of a change. The tab offers the same decision as the
// card in the chat and follows the conversation: a revised plan, or the next
// change that needs approval, takes the place of the one before.
import { EDIT_TOOLS, modifiedPath, type ToolInput } from "../lib/claudeTools";
import { languageForPath } from "../lib/fileKinds";
import { ipc } from "../lib/ipc";
import { basename } from "../lib/paths";
import { createStore } from "../lib/store";
import { claudeStore, conversationItems, conversationsStore, type ChatItem, type PermissionItem } from "./claude";
import { editorStore, openReviewTab, updateReviewTab, type ReviewDoc } from "./editor";
import { setDashboard } from "./ui";
import { openConversationIn } from "./workspace";

/** Unsent feedback on plans, by request: the card and the tab share it. */
export const planFeedback = createStore<Record<string, string | undefined>>({});

type ToolItem = Extract<ChatItem, { kind: "tool" }>;

const isPlan = (it: ChatItem): it is PermissionItem => it.kind === "permission" && it.toolName === "ExitPlanMode";
const isEdit = (it: ChatItem): it is PermissionItem => it.kind === "permission" && EDIT_TOOLS.has(it.toolName);

/** The first heading, as a name for the plan. */
function planTitle(text: string): string {
  const heading = /^#{1,3}\s+(.+)$/m.exec(text)?.[1] ?? "";
  return heading.replace(/^plan:\s*/i, "").replace(/[*_`]/g, "").trim() || "Plan";
}

const text = (v: unknown) => (typeof v === "string" ? v : "");

interface Change {
  language: string;
  original: string;
  modified: string;
  /** What the texts are, when they aren't the whole file. */
  part?: string;
}

interface Replacement {
  old_string?: unknown;
  new_string?: unknown;
  replace_all?: unknown;
}

function count(haystack: string, needle: string): number {
  return needle ? haystack.split(needle).length - 1 : 0;
}

/** Apply an edit; undoing one works only where its text is unmistakable. */
function replace(content: string, edit: Replacement, undo: boolean): string | null {
  const [from, to] = undo ? [text(edit.new_string), text(edit.old_string)] : [text(edit.old_string), text(edit.new_string)];
  const n = count(content, from);
  if (!undo && !content && !from) return to; // a new file
  if (n === 0 || (undo && n > 1)) return null;
  return edit.replace_all === true ? content.split(from).join(to) : content.replace(from, () => to);
}

/** Both sides of a change: before it is made, or afterwards from the file as it is now. */
async function changeOf(name: string, input: ToolInput, done: boolean): Promise<Change> {
  const file = modifiedPath(name, input) ?? "";
  const language = languageForPath(file);
  const disk = await ipc.readTextFile(file).then(
    (f) => f.content,
    () => null, // new, or not a text file of this project
  );

  if (name === "Write") return { language, original: done ? "" : (disk ?? ""), modified: text(input.content) };

  if (name === "NotebookEdit") {
    const modified = input.edit_mode === "delete" ? "" : text(input.new_source);
    let original = "";
    let index = -1;
    let type = text(input.cell_type) || "code";
    try {
      const cells = (JSON.parse(disk ?? "{}").cells ?? []) as { id?: string; cell_type?: string; source?: string | string[] }[];
      const id = text(input.cell_id);
      index = cells.findIndex((c) => c.id === id);
      if (index < 0 && /^cell-\d+$/.test(id)) index = Number(id.slice(5));
      const cell = cells[index];
      if (cell && input.edit_mode !== "insert") {
        type = cell.cell_type ?? type;
        if (!done) original = Array.isArray(cell.source) ? cell.source.join("") : text(cell.source);
      }
    } catch {
      /* not readable: only the new source is shown */
    }
    const part = input.edit_mode === "insert" ? "New cell" : index >= 0 ? `Cell ${index + 1}` : "Cell";
    return { language: type === "markdown" ? "markdown" : "python", original, modified, part };
  }

  const edits = (name === "MultiEdit" && Array.isArray(input.edits) ? input.edits : [input]) as Replacement[];
  let other: string | null = disk ?? (done ? null : "");
  for (const edit of done ? [...edits].reverse() : edits) other = other === null ? null : replace(other, edit, done);
  if (other !== null) return done ? { language, original: other, modified: disk ?? "" } : { language, original: disk ?? "", modified: other };
  // The file changed since, or can't be read here: show the replaced text alone.
  const side = (key: keyof Replacement) => edits.map((e) => text(e[key])).join("\n⋯\n");
  return { language, original: side("old_string"), modified: side("new_string"), part: "Changed lines" };
}

function base(conversationId: string, it: PermissionItem | ToolItem) {
  const request = it.kind === "permission" ? it : null;
  return { conversationId, requestId: it.id, status: request?.status ?? null, suggestions: request?.suggestions ?? [] };
}

async function reviewOf(conversationId: string, it: PermissionItem | ToolItem, latest: boolean): Promise<ReviewDoc> {
  const name = it.kind === "permission" ? it.toolName : it.name;
  if (name === "ExitPlanMode") {
    const plan = text(it.input.plan);
    return { ...base(conversationId, it), latest, kind: "plan", title: planTitle(plan), text: plan };
  }
  const file = modifiedPath(name, it.input) ?? "";
  const pending = it.kind === "permission" && (it.status === "pending" || it.status === "denied" || it.status === "cancelled");
  return { ...base(conversationId, it), latest, kind: "diff", title: basename(file), file, toolName: name, ...(await changeOf(name, it.input, !pending)) };
}

/** Open a plan or a change in the editor, by its approval request or its tool call. */
export async function openReview(id: string, conversation?: { id: string; root: string } | null) {
  if (conversation && !(await openConversationIn(conversation.root, conversation.id))) return;
  const conversationId = conversation?.id ?? claudeStore.get().conversationId;
  if (!conversationId) return;
  const items = conversationItems(conversationId) ?? [];
  const tool = items.find((it): it is ToolItem => it.kind === "tool" && it.id === id);
  const request = items.find((it): it is PermissionItem => it.kind === "permission" && (it.id === id || it.toolUseId === id));
  const item = request ?? tool;
  if (!item) return;
  const newest = [...items].reverse().find(isPlan(item) ? isPlan : isEdit);
  const doc = await reviewOf(conversationId, item, item === newest);
  setDashboard(false);
  openReviewTab(doc);
}

/** Bring open reviews up to date with their conversation. */
function sync() {
  for (const { path, review } of editorStore.get().tabs) {
    if (!review) continue;
    const items = conversationItems(review.conversationId) ?? [];
    let item = items.find((it): it is PermissionItem => it.kind === "permission" && it.id === review.requestId);
    if (review.latest && item?.status !== "pending") {
      item = review.kind === "plan" ? [...items].reverse().find(isPlan) : (items.find((it) => isEdit(it) && it.status === "pending") as PermissionItem | undefined) ?? item;
    }
    if (!item) continue;
    if (item.id === review.requestId) {
      if (item.status !== review.status) updateReviewTab(path, { ...review, status: item.status });
    } else if (loading.get(path) !== item.id) {
      const next = item;
      loading.set(path, next.id);
      void reviewOf(review.conversationId, next, true)
        .then((doc) => updateReviewTab(path, doc))
        .finally(() => loading.delete(path));
    }
  }
}
const loading = new Map<string, string>();
claudeStore.subscribe(sync);
conversationsStore.subscribe(sync);
