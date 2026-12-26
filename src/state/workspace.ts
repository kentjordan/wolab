// Orchestrates project-level actions across the stores (open/close project,
// file operations, filesystem change routing).
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { APP_NAME } from "../lib/app";
import { errorMessage, ipc, type FsChangeBatch } from "../lib/ipc";
import { isPython, marimoTemplate } from "../lib/fileKinds";
import { emptyNotebookJson } from "../lib/nbformat";
import { basename, dirname, isInside, join, relative, shellQuote } from "../lib/paths";
import { storage } from "../lib/store";
import { busyConversations, conversationOpener, flushConversations, loadChat, openConversation, resetClaude, sendMessage } from "./claude";
import { findEntry, loadMessages } from "./conversationHistory";
import {
  closeAllTabs,
  editorStore,
  onDiskChange,
  onPathDeleted,
  onPathRenamed,
  openFile,
  resetEditor,
  restoreTabs,
  saveFile,
  startWithoutTabs,
} from "./editor";
import { resetMarimo, stopServer } from "./marimo";
import {
  addRecent,
  handleFsChanges,
  loadTree,
  onTreeRenamed,
  projectStore,
  refreshDir,
  resetProject,
  revealInTree,
  setInlineEdit,
  toggleDir,
} from "./project";
import { resetTerminals, runInTerminal } from "./terminal";
import { closeAllNotebookSessions, flushAllNotebooks, marimoOnDiskChange } from "./notebook";
import { closeAllJupyterSessions, flushAllJupyter, jupyterOnDiskChange, jupyterOnPathRenamed } from "./jupyter";
import { loadJupyterServer } from "./jupyterServer";
import { vizOnPathRenamed, vizStore } from "./viz";
import { confirmDialog, notify, resetLayout, setDashboard, setPanel, showSideView } from "./ui";

let opening = false;

/** Notebooks save themselves shortly after an edit; write what is still pending
 *  while the project is open (the backend only writes inside it). */
async function flushNotebooks() {
  await Promise.all([flushAllNotebooks(), flushAllJupyter()]).catch(() => undefined);
}

interface OpenProjectOptions {
  /** The Claude Code conversation to show, instead of the last open one. */
  conversation?: string;
  /** Go on where the app was closed: same panels and tabs. */
  resume?: boolean;
}

export async function openProject(path: string, opts: OpenProjectOptions = {}) {
  if (opening) return;
  if (projectStore.get().root === path) return;
  opening = true;
  try {
    await flushNotebooks();
    if (!(await closeAllTabs())) return;
    const info = await ipc.openProject(path);
    closeAllNotebookSessions();
    closeAllJupyterSessions();
    vizStore.set({ windows: [], focused: null });
    resetEditor();
    resetTerminals();
    resetMarimo();
    if (!opts.resume) resetLayout();
    await loadTree(info.root, info.name);
    loadJupyterServer(info.root);
    addRecent(info.root);
    storage.set("an.lastProject", info.root);
    await loadChat(info.root, opts.conversation);
    if (opts.resume) await restoreTabs(info.root);
    else startWithoutTabs(info.root);
    void getCurrentWindow()
      .setTitle(`${info.name} — ${APP_NAME}`)
      .catch(() => undefined);
  } catch (err) {
    notify("error", "Could not open folder", errorMessage(err));
  } finally {
    opening = false;
  }
}

export async function pickAndOpenProject() {
  const selected = await openDialog({ directory: true, multiple: false, title: "Open project folder" });
  if (typeof selected === "string") await openProject(selected);
}

export async function closeProject() {
  await flushNotebooks();
  if (!(await closeAllTabs())) return;
  await resetClaude();
  closeAllNotebookSessions();
  closeAllJupyterSessions();
  vizStore.set({ windows: [], focused: null });
  resetTerminals();
  await stopServer();
  resetMarimo();
  resetEditor();
  const { root } = projectStore.get();
  if (root) addRecent(root);
  resetProject();
  storage.remove("an.lastProject");
  await ipc.closeProject();
  void getCurrentWindow()
    .setTitle(APP_NAME)
    .catch(() => undefined);
}

/** Show a conversation in the Claude panel, opening its project first if needed. */
export async function openConversationIn(root: string, id: string): Promise<boolean> {
  if (projectStore.get().root !== root) {
    await openProject(root, { conversation: id });
    if (projectStore.get().root !== root) return false; // not found, or unsaved changes kept it open
  } else if (!(await openConversation(id))) return false;
  setDashboard(false);
  setPanel("claude", true);
  return true;
}
conversationOpener.open = openConversationIn;

/** Go on with an interrupted conversation. */
export async function resumeConversation(root: string, id: string) {
  const entry = findEntry(root, id);
  if (!entry || !(await openConversationIn(root, id))) return;
  if (entry.sessionId) return sendMessage("Continue where you left off.");
  // It was cut off before Claude Code had a session to continue: ask again.
  const saved = await loadMessages(root, id).catch(() => null);
  const last = saved?.items.filter((i) => i.kind === "user").pop();
  if (last?.kind === "user") await sendMessage(last.text, last.attachments);
}

const lastProject = () => storage.get<string | null>("an.lastProject", null);
export const hasLastProject = () => lastProject() !== null;

export async function restoreLastProject() {
  const last = lastProject();
  if (!last || projectStore.get().root) return;
  await openProject(last, { resume: true });
  if (!projectStore.get().root) storage.remove("an.lastProject");
}

// Route watcher events to the explorer and the open editors.
void listen<FsChangeBatch>("fs-changed", (event) => {
  const { root } = projectStore.get();
  if (!root || event.payload.root !== root) return;
  const paths = event.payload.paths;
  handleFsChanges(paths);
  jupyterOnDiskChange(paths);
  marimoOnDiskChange(paths);
  for (const tab of editorStore.get().tabs) {
    if (paths.some((p) => isInside(p, tab.path))) void onDiskChange(tab.path);
  }
});

// ---------------------------------------------------------------------------
// File operations used by the explorer
// ---------------------------------------------------------------------------

function validName(name: string) {
  return name.length > 0 && !name.includes("/") && name !== "." && name !== "..";
}

export async function createEntry(dir: string, name: string, kind: "file" | "folder" | "notebook" | "jupyter") {
  // Allow "sub/dir/file.py" style names to create intermediate folders.
  const parts = name.split("/").filter(Boolean);
  if (!parts.length || parts.some((p) => !validName(p))) {
    notify("error", "Invalid name", name);
    return;
  }
  let finalName = parts.join("/");
  // "New File" with an .ipynb name means a notebook, not a 0-byte file.
  if (kind === "file" && /\.ipynb$/i.test(finalName)) kind = "jupyter";
  if (kind === "notebook" && !finalName.endsWith(".py")) finalName += ".py";
  if (kind === "jupyter" && !finalName.endsWith(".ipynb")) finalName += ".ipynb";
  const path = join(dir, finalName);
  try {
    if (kind === "folder") {
      await ipc.createDir(path);
    } else if (kind === "notebook") {
      await ipc.createFile(path, marimoTemplate(projectStore.get().env?.marimoVersion));
    } else if (kind === "jupyter") {
      await ipc.createFile(path, emptyNotebookJson());
    } else {
      await ipc.createFile(path, "");
    }
    await refreshDir(dirname(path));
    await revealInTree(path);
    if (kind === "file") await openFile(path);
    if (kind === "notebook" || kind === "jupyter") await openFile(path, { view: "notebook" });
  } catch (err) {
    notify("error", `Could not create ${finalName}`, errorMessage(err));
  }
}

export async function renameEntry(path: string, newName: string) {
  if (!validName(newName) || newName === basename(path)) return;
  await moveEntry(path, join(dirname(path), newName));
}

export async function moveEntry(from: string, to: string) {
  if (from === to) return;
  try {
    // A pending save would write the notebook to its old name again.
    await flushNotebooks();
    await ipc.renamePath(from, to);
    jupyterOnPathRenamed(from, to);
    onPathRenamed(from, to);
    onTreeRenamed(from, to);
    vizOnPathRenamed(from, to);
    await Promise.all([refreshDir(dirname(from)), refreshDir(dirname(to))]);
    projectStore.set({ selected: to });
  } catch (err) {
    notify("error", "Could not move", errorMessage(err));
  }
}

export async function deleteEntry(path: string) {
  const root = projectStore.get().root;
  const label = root ? relative(root, path) : path;
  const ok = await confirmDialog(`Delete ${basename(path)}?`, `"${label}" will be moved to the Trash.`, "Move to Trash", true);
  if (!ok) return;
  try {
    await ipc.deletePath(path);
    onPathDeleted(path);
    await refreshDir(dirname(path));
  } catch (err) {
    notify("error", `Could not delete ${basename(path)}`, errorMessage(err));
  }
}

export function startNewEntry(mode: "new-file" | "new-folder" | "new-notebook" | "new-jupyter", dir?: string) {
  const root = projectStore.get().root;
  if (!root) return;
  const target = dir ?? root;
  showSideView("explorer");
  void toggleDir(target, true);
  setInlineEdit({ mode, dir: target });
}

/** Run a Python file in the integrated terminal using the project interpreter. */
export async function runPythonFile(path: string) {
  const { root, env } = projectStore.get();
  if (!root || !isPython(path)) return;
  if (!(await saveIfDirty(path))) return;
  const python = env?.python ?? "python3";
  await runInTerminal(`${shellQuote(python)} ${shellQuote(relative(root, path))}`);
}

export async function checkNotebook(path: string) {
  const { root, env } = projectStore.get();
  if (!root) return;
  const marimo = env?.marimo ? [env.marimo.program, ...env.marimo.args].map(shellQuote).join(" ") : "marimo";
  await runInTerminal(`${marimo} check ${shellQuote(relative(root, path))}`);
}

async function saveIfDirty(path: string) {
  const tab = editorStore.get().tabs.find((t) => t.path === path);
  if (!tab?.dirty) return true;
  return saveFile(path);
}

export async function quitApp() {
  const running = busyConversations().length;
  if (running) {
    const ok = await confirmDialog(
      running === 1 ? "Claude is still working" : `Claude is still working in ${running} conversations`,
      `Quitting stops ${running === 1 ? "it" : "them"}. You can resume later from the Claude Code dashboard, under Stopped.`,
      "Quit anyway",
      true,
    );
    if (!ok) return;
  }
  await flushNotebooks();
  if (!(await closeAllTabs())) return;
  await flushConversations();
  await invoke("quit_app");
}
