// Project explorer state: lazily loaded directory listings kept in sync with
// the filesystem watcher.
import { errorMessage, ipc, type DirEntry, type PythonEnvInfo } from "../lib/ipc";
import { dirname, isInside, rebase } from "../lib/paths";
import { createStore, storage } from "../lib/store";
import { notify } from "./ui";

export type InlineEdit =
  | { mode: "new-file" | "new-folder" | "new-notebook" | "new-jupyter"; dir: string }
  | { mode: "rename"; path: string };

interface ProjectState {
  root: string | null;
  name: string | null;
  dirs: Record<string, DirEntry[]>;
  expanded: Record<string, boolean>;
  selected: string | null;
  inlineEdit: InlineEdit | null;
  /** path -> time of last observed change (drives a brief highlight). */
  changedAt: Record<string, number>;
  /** Files modified by Claude Code in this session (badge until opened). */
  agentTouched: Record<string, number>;
  env: PythonEnvInfo | null;
  showIgnored: boolean;
  showDotfiles: boolean;
  recent: string[];
  /** path -> when it was last used, for the recent projects. */
  usedAt: Record<string, number>;
}

export const projectStore = createStore<ProjectState>({
  root: null,
  name: null,
  dirs: {},
  expanded: {},
  selected: null,
  inlineEdit: null,
  changedAt: {},
  agentTouched: {},
  env: null,
  showIgnored: storage.get("an.showIgnored", false),
  showDotfiles: storage.get("an.showDotfiles", true),
  recent: storage.get<string[]>("an.recentProjects", []),
  usedAt: storage.get<Record<string, number>>("an.recentUsedAt", {}),
});

/** When a project opens, and again when it closes. */
export function addRecent(root: string) {
  const recent = [root, ...projectStore.get().recent.filter((r) => r !== root)].slice(0, 10);
  const { usedAt: before } = projectStore.get();
  const usedAt: Record<string, number> = {};
  for (const r of recent) if (before[r]) usedAt[r] = before[r];
  usedAt[root] = Date.now();
  storage.set("an.recentProjects", recent);
  storage.set("an.recentUsedAt", usedAt);
  projectStore.set({ recent, usedAt });
}

export function removeRecent(root: string) {
  const recent = projectStore.get().recent.filter((r) => r !== root);
  storage.set("an.recentProjects", recent);
  projectStore.set({ recent });
}

export function clearRecent() {
  storage.set("an.recentProjects", []);
  storage.set("an.recentUsedAt", {});
  projectStore.set({ recent: [], usedAt: {} });
}

const inflight = new Map<string, Promise<void>>();

export async function refreshDir(dir: string): Promise<void> {
  const running = inflight.get(dir);
  if (running) return running;
  const p = (async () => {
    try {
      const entries = await ipc.listDir(dir);
      projectStore.set((s) => {
        const dirs = { ...s.dirs, [dir]: entries };
        const expanded = { ...s.expanded };
        // Prune listings of sub-directories that no longer exist.
        const present = new Set(entries.filter((e) => e.isDir).map((e) => e.path));
        const prev = s.dirs[dir] ?? [];
        for (const old of prev) {
          if (old.isDir && !present.has(old.path)) {
            for (const key of Object.keys(dirs)) if (isInside(old.path, key)) delete dirs[key];
            for (const key of Object.keys(expanded)) if (isInside(old.path, key)) delete expanded[key];
          }
        }
        return { dirs, expanded };
      });
    } catch (err) {
      const msg = errorMessage(err);
      // The directory vanished: drop it from the tree.
      projectStore.set((s) => {
        const dirs = { ...s.dirs };
        delete dirs[dir];
        return { dirs };
      });
      if (dir === projectStore.get().root) notify("error", "Cannot read project folder", msg);
    } finally {
      inflight.delete(dir);
    }
  })();
  inflight.set(dir, p);
  return p;
}

export async function toggleDir(dir: string, open?: boolean) {
  const isOpen = open ?? !projectStore.get().expanded[dir];
  projectStore.set((s) => ({ expanded: { ...s.expanded, [dir]: isOpen } }));
  if (isOpen && !projectStore.get().dirs[dir]) await refreshDir(dir);
  persistExpanded();
}

/** Expand every ancestor of `path` so it becomes visible in the tree. */
export async function revealInTree(path: string) {
  const root = projectStore.get().root;
  if (!root || !isInside(root, path)) return;
  const chain: string[] = [];
  for (let d = dirname(path); isInside(root, d) && d !== root; d = dirname(d)) chain.unshift(d);
  for (const d of chain) await toggleDir(d, true);
  projectStore.set({ selected: path });
}

export function setSelected(path: string | null) {
  projectStore.set({ selected: path });
}

export function setInlineEdit(edit: InlineEdit | null) {
  projectStore.set({ inlineEdit: edit });
}

export function setShowIgnored(v: boolean) {
  storage.set("an.showIgnored", v);
  projectStore.set({ showIgnored: v });
}

export function setShowDotfiles(v: boolean) {
  storage.set("an.showDotfiles", v);
  projectStore.set({ showDotfiles: v });
}

let expandTimer: number | undefined;
function persistExpanded() {
  const root = projectStore.get().root;
  if (!root) return;
  window.clearTimeout(expandTimer);
  expandTimer = window.setTimeout(() => {
    const expanded = Object.entries(projectStore.get().expanded)
      .filter(([, v]) => v)
      .map(([k]) => k);
    storage.set(`an.expanded:${root}`, expanded);
  }, 400);
}

export async function loadTree(root: string, name: string) {
  const saved = storage.get<string[]>(`an.expanded:${root}`, []).filter((p) => isInside(root, p));
  const expanded: Record<string, boolean> = { [root]: true };
  for (const p of saved) expanded[p] = true;
  projectStore.set({ root, name, dirs: {}, expanded, selected: null, changedAt: {}, agentTouched: {}, env: null });
  await refreshDir(root);
  await Promise.all(saved.filter((p) => p !== root).map((p) => refreshDir(p)));
  void refreshEnv();
}

export async function refreshEnv() {
  try {
    const env = await ipc.pythonEnvInfo();
    projectStore.set({ env });
  } catch {
    projectStore.set({ env: null });
  }
}

export function resetProject() {
  projectStore.set({ root: null, name: null, dirs: {}, expanded: {}, selected: null, changedAt: {}, agentTouched: {}, env: null });
}

/** Refresh affected listings after a batch of filesystem changes. */
export function handleFsChanges(paths: string[]) {
  const { dirs, root } = projectStore.get();
  if (!root) return;
  const toRefresh = new Set<string>();
  const now = Date.now();
  const changedAt: Record<string, number> = {};
  let envChanged = false;
  for (const p of paths) {
    if (!isInside(root, p)) continue;
    const parent = dirname(p);
    if (dirs[parent]) toRefresh.add(parent);
    if (dirs[p]) toRefresh.add(p);
    changedAt[p] = now;
    if (/\/(\.venv|venv|pyproject\.toml|uv\.lock)$/.test(p)) envChanged = true;
  }
  projectStore.set((s) => ({ changedAt: { ...pruneOld(s.changedAt, now), ...changedAt } }));
  toRefresh.forEach((d) => void refreshDir(d));
  if (envChanged) void refreshEnv();
}

function pruneOld(map: Record<string, number>, now: number) {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(map)) if (now - v < 5000) out[k] = v;
  return out;
}

export function markAgentTouched(path: string) {
  projectStore.set((s) => ({ agentTouched: { ...s.agentTouched, [path]: Date.now() } }));
}

export function clearAgentTouched(path: string) {
  if (!projectStore.get().agentTouched[path]) return;
  projectStore.set((s) => {
    const agentTouched = { ...s.agentTouched };
    delete agentTouched[path];
    return { agentTouched };
  });
}

/** Keep expanded/selected state consistent after a rename. */
export function onTreeRenamed(from: string, to: string) {
  projectStore.set((s) => {
    const expanded: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(s.expanded)) expanded[rebase(k, from, to) ?? k] = v;
    return { expanded, selected: s.selected ? (rebase(s.selected, from, to) ?? s.selected) : null };
  });
}
