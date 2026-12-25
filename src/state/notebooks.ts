// The project's notebook files, for the Notebooks panel. Kept up to date while
// the panel is open.
import { listen } from "@tauri-apps/api/event";
import { ipc, type FsChangeBatch, type NotebookFile } from "../lib/ipc";
import { createStore } from "../lib/store";
import { projectStore } from "./project";

export const notebooksStore = createStore<{ files: NotebookFile[] | null; root: string | null }>({ files: null, root: null });

let watching = false;
let timer: number | undefined;

export async function refreshNotebooks() {
  window.clearTimeout(timer);
  const { root } = projectStore.get();
  if (!root) return;
  if (notebooksStore.get().root !== root) notebooksStore.set({ files: null, root });
  try {
    const files = await ipc.listNotebooks();
    if (projectStore.get().root === root) notebooksStore.set({ files, root });
  } catch {
    if (projectStore.get().root === root) notebooksStore.set({ files: [], root });
  }
}

/** Keep the list current until the returned function is called. */
export function watchNotebooks(): () => void {
  watching = true;
  void refreshNotebooks();
  return () => {
    watching = false;
    window.clearTimeout(timer);
  };
}

void listen<FsChangeBatch>("fs-changed", (e) => {
  if (!watching || e.payload.root !== projectStore.get().root) return;
  // A folder (no extension) may have brought or taken notebooks with it.
  if (!e.payload.paths.some((p) => /(\.ipynb|\.py|\/[^./]+)$/.test(p))) return;
  window.clearTimeout(timer);
  timer = window.setTimeout(() => void refreshNotebooks(), 400);
});
