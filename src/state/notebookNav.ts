// Cross-component navigation into notebooks (e.g. "go to the cell that made this chart").
import { createStore } from "../lib/store";
import { openFile } from "./editor";

export const notebookNavStore = createStore<{ request: { path: string; cellId: string; at: number } | null }>({ request: null });

export async function revealNotebookCell(path: string, cellId: string) {
  await openFile(path, { view: "notebook" });
  notebookNavStore.set({ request: { path, cellId, at: Date.now() } });
}
