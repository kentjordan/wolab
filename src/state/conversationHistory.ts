// Saved conversations of every project.
//
// Each project has a light index in localStorage (titles, status, dates), which
// the lists and the dashboard read directly. The messages themselves are in
// IndexedDB: they are only needed when a conversation is opened, and
// localStorage has no room for many long ones.
import { idb } from "../lib/idb";
import type { Todo } from "../lib/claudeTools";
import { createStore, storage } from "../lib/store";
import { conversationStatus, lastStep, type ChatItem, type ConversationState, type ConversationStatus } from "./conversation";

export interface ConversationEntry {
  id: string;
  /** The project folder it belongs to. */
  root: string;
  sessionId: string | null;
  title: string;
  /** How it stood when it was last saved. */
  status: ConversationStatus;
  at: number;
  /** Hidden from the recent list; shown under "Archived". */
  archived?: boolean;
  /** What Claude did last. */
  lastStep?: string;
  todos?: { done: number; total: number };
}

export interface SavedMessages extends Partial<Pick<ConversationState, "attachments" | "effort" | "permissionMode">> {
  items: ChatItem[];
  todos: Todo[];
  draft: string;
}

/** As stored: older versions kept the messages inside the index. */
type StoredEntry = Omit<ConversationEntry, "root" | "id" | "status"> & { id?: string; status?: ConversationStatus; items?: ChatItem[] };

const INDEX = "an.chatHistory:";
/** The conversation last open in a project. */
const CURRENT = "an.chat:";
const MAX_RECENT = 60;
const MAX_ARCHIVED = 200;
const MAX_ITEMS = 600;
const MAX_RESULT = 20_000;

/** `version` changes whenever a saved list does. */
export const historyStore = createStore<{ version: number }>({ version: 0 });

function touch() {
  historyStore.set((s) => ({ version: s.version + 1 }));
}

function readIndex(root: string): StoredEntry[] {
  const list = storage.get<StoredEntry[]>(INDEX + root, []);
  return Array.isArray(list) ? list : [];
}

function writeIndex(root: string, entries: StoredEntry[]) {
  const sorted = [...entries].sort((a, b) => b.at - a.at);
  const kept = [...sorted.filter((h) => !h.archived).slice(0, MAX_RECENT), ...sorted.filter((h) => h.archived).slice(0, MAX_ARCHIVED)];
  for (const dropped of sorted) if (dropped.id && !kept.includes(dropped)) void idb.remove(dropped.id).catch(() => undefined);
  storage.set(INDEX + root, kept);
  touch();
}

function toEntry(root: string, h: StoredEntry): ConversationEntry {
  const { items, ...rest } = h;
  return {
    ...rest,
    id: h.id ?? `${h.sessionId ?? "local"}-${h.at}`,
    root,
    status: h.status ?? conversationStatus(items ?? []),
    lastStep: h.lastStep ?? (items ? lastStep(items, root) : undefined),
  };
}

export function listEntries(root: string): ConversationEntry[] {
  return readIndex(root).map((h) => toEntry(root, h));
}

function storedRoots(): string[] {
  const roots = new Set<string>();
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i) ?? "";
    if (key.startsWith(INDEX)) roots.add(key.slice(INDEX.length));
    else if (key.startsWith(CURRENT)) roots.add(key.slice(CURRENT.length));
  }
  return [...roots];
}

/** The saved conversations of all projects, newest first. */
export function listAllEntries(): ConversationEntry[] {
  return storedRoots()
    .flatMap(listEntries)
    .sort((a, b) => b.at - a.at);
}

export function findEntry(root: string, id: string): ConversationEntry | null {
  return listEntries(root).find((h) => h.id === id) ?? null;
}

/** Add or update an entry. Fields it leaves out keep their saved value. */
export function saveEntry(entry: Omit<ConversationEntry, "archived">) {
  const { root, ...fields } = entry;
  const all = readIndex(root);
  const i = all.findIndex((h) => h.id === entry.id);
  if (i === -1) return writeIndex(root, [fields, ...all]);
  const next = { ...all[i], ...fields };
  if (JSON.stringify(next) === JSON.stringify(all[i])) return;
  writeIndex(root, all.map((h, j) => (j === i ? next : h)));
}

export function archiveEntry(root: string, id: string, archived: boolean) {
  writeIndex(root, readIndex(root).map((h) => (h.id === id ? { ...h, archived } : h)));
}

export async function removeEntry(root: string, id: string) {
  writeIndex(root, readIndex(root).filter((h) => h.id !== id));
  await idb.remove(id).catch(() => undefined);
}

/** The conversation last open in a project. */
export function currentId(root: string): string | null {
  return storage.get<{ id?: string | null } | null>(CURRENT + root, null)?.id ?? null;
}

export function setCurrentId(root: string, id: string | null) {
  if (currentId(root) !== id) storage.set(CURRENT + root, { id });
}

export async function saveMessages(id: string, messages: SavedMessages) {
  const items = messages.items
    .slice(-MAX_ITEMS)
    .map((it) => (it.kind === "tool" && it.result && it.result.length > MAX_RESULT ? { ...it, result: it.result.slice(0, MAX_RESULT) + "\n… (truncated)" } : it));
  await idb.set(id, { ...messages, items } satisfies SavedMessages);
}

/** The saved messages, or null if there are none. Throws if they can't be read. */
export async function loadMessages(root: string, id: string): Promise<SavedMessages | null> {
  await migrated;
  const saved = await idb.get<SavedMessages>(id);
  if (saved) return saved;
  const items = readIndex(root).find((h) => h.id === id)?.items;
  return items ? { items, todos: [], draft: "" } : null;
}

// ---------------------------------------------------------------------------
// Older versions kept the messages in localStorage
// ---------------------------------------------------------------------------

/** When something last happened in a conversation saved without a date. */
function lastActivity(items: ChatItem[]): number {
  let at = 0;
  for (const it of items) {
    if (it.kind === "user") at = Math.max(at, Number(/^user-(\d+)/.exec(it.id)?.[1]) || 0);
    else if (it.kind === "tool") at = Math.max(at, it.endedAt ?? it.startedAt ?? 0);
  }
  return at || Date.now();
}

/** Give every entry an id, and move a project's open conversation into its index. */
function upgradeIndex(root: string) {
  const entries = readIndex(root);
  let changed = false;
  for (const h of entries) {
    if (h.id) continue;
    h.id = crypto.randomUUID();
    changed = true;
  }
  const current = storage.get<{ id?: string | null; sessionId?: string | null; items?: ChatItem[] } | null>(CURRENT + root, null);
  let list = entries;
  if (current?.items) {
    const first = current.items.find((i) => i.kind === "user");
    let id: string | null = null;
    if (first?.kind === "user") {
      const copy = entries.find((h) => h.sessionId && h.sessionId === current.sessionId);
      id = copy?.id ?? crypto.randomUUID();
      const entry: StoredEntry = {
        id,
        sessionId: current.sessionId ?? null,
        title: first.text.replace(/\s+/g, " ").trim().slice(0, 120),
        status: conversationStatus(current.items),
        at: lastActivity(current.items),
        items: current.items,
      };
      list = [entry, ...entries.filter((h) => h !== copy)];
      changed = true;
    }
    if (changed) writeIndex(root, list);
    // Only drop the old copy once the new one is really stored.
    if (!id || readIndex(root).some((h) => h.id === id)) storage.set(CURRENT + root, { id });
  } else if (changed) writeIndex(root, list);
}

/** Move messages out of the indexes. Each copy is only dropped once it is stored. */
async function moveMessages(roots: string[]) {
  for (const root of roots) {
    for (const h of readIndex(root)) {
      if (!h.items || !h.id) continue;
      const { id, items } = h;
      try {
        if (!(await idb.get(id))) await saveMessages(id, { items, todos: [], draft: "" });
      } catch (err) {
        console.error("Could not move a saved conversation", err);
        return;
      }
      writeIndex(
        root,
        readIndex(root).map((x) => {
          if (x.id !== id) return x;
          const { items: moved, ...light } = x;
          return { ...light, status: x.status ?? conversationStatus(moved ?? items), lastStep: x.lastStep ?? lastStep(moved ?? items, root) };
        }),
      );
    }
  }
}

// The indexes are upgraded right away: opening a project replaces its old
// single-conversation record.
const roots = storedRoots();
for (const root of roots) {
  try {
    upgradeIndex(root);
  } catch (err) {
    console.error("Could not upgrade the saved conversations of", root, err);
  }
}
const migrated: Promise<void> = moveMessages(roots).catch((err) => console.error("Could not move the saved conversations", err));
