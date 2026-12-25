// Which AI agent changed a file, for the views that name who made a change.
import { ipc, type Author } from "../lib/ipc";
import type { Store } from "../lib/store";

/** Whether Claude is working on the open project in this window. `claude.ts` provides
 *  the answer, which spares the notebook modules from importing it. */
export const agentActivity = { busy: () => false };

/** Who is changing the project's files from this window right now. */
export const currentAuthor = (): Author => (agentActivity.busy() ? "Claude Code" : null);

/** The agent that changed a file at `from` or later: the one in this window, or one
 *  that works elsewhere, e.g. Claude Code in a terminal. */
export async function findAuthor(path: string, from: number): Promise<Author> {
  const since = new Date(from - 10_000).toISOString();
  const by = currentAuthor() ?? (await ipc.agentThatChanged(path, since));
  if (by) return by;
  // Its record can be a little late.
  await new Promise((r) => window.setTimeout(r, 1000));
  return ipc.agentThatChanged(path, since);
}

interface Change {
  by: Author;
  at: number;
}

/** Names the author in changes of a notebook that were made at `from` or later and don't have one yet. */
export async function nameAuthor<C extends Change, R extends Change>(store: Store<{ agentChanges: Record<string, C>; removed: R[] }>, path: string, from: number) {
  const unnamed = (c: Change) => !c.by && c.at >= from;
  const { agentChanges, removed } = store.get();
  if (![...Object.values(agentChanges), ...removed].some(unnamed)) return;
  const by = await findAuthor(path, from);
  if (!by) return;
  const named = <T extends Change>(c: T): T => (unnamed(c) ? { ...c, by } : c);
  store.set((s) => ({
    agentChanges: Object.fromEntries(Object.entries(s.agentChanges).map(([id, c]) => [id, named(c)])),
    removed: s.removed.map(named),
  }));
}
