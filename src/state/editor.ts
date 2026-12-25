// Open editor tabs and their documents.
//
// Each open file owns a Monaco model. `diskContent`/`diskMtime` track the last
// version known to be on disk. External changes (Claude Code, terminal, marimo
// autosave, git, ...) are applied to the model automatically when the user has
// no unsaved edits; otherwise the tab enters a conflict state that the user
// resolves explicitly. Saves are guarded by an mtime check on the backend.
import { errorMessage, ipc, type Author } from "../lib/ipc";
import { isMarimoSource, languageForPath, REWRITE_TIME } from "../lib/fileKinds";
import { findPreview } from "../components/preview/PreviewRegistry";
import { isVizArtifact, openVizArtifact } from "./viz";
import { minimalEdit, monaco } from "../lib/monaco";
import { basename, rebase, relative } from "../lib/paths";
import { createStore, storage } from "../lib/store";
import { findAuthor } from "./agentActivity";
import type { PermissionItem } from "./conversation";
import { notify, showDialog } from "./ui";

export type TabView = "code" | "notebook" | "preview" | "review";

export interface EditorTab {
  path: string;
  isMarimo: boolean;
  /** A Jupyter notebook (.ipynb), shown in the native notebook view. */
  isJupyter?: boolean;
  view: TabView;
  dirty: boolean;
  /** The file changed on disk while there were unsaved edits. */
  conflict: boolean;
  /** Who made that change. */
  changedBy?: Author;
  deleted: boolean;
  /** Unreadable file (binary, too large, permission). */
  error: string | null;
  loading: boolean;
  /** Timestamp of the last automatic reload from disk. */
  externalAt: number;
  /** File viewer for this tab (see components/preview/PreviewRegistry). */
  previewId?: string;
  /** No text document: the file is only shown through its viewer. */
  previewOnly?: boolean;
  /** Increments on every change on disk (viewers reload on change). */
  diskVersion: number;
  /** Tab group this tab belongs to (see TabGroup). */
  group?: string;
  /** Not a file: a plan or a change from Claude (see state/reviews.ts). */
  review?: ReviewDoc;
}

/** A plan or a change Claude proposed, opened for reading and deciding. */
export type ReviewDoc = {
  conversationId: string;
  /** The approval request (or the tool call, when there was none). */
  requestId: string;
  title: string;
  status: PermissionItem["status"] | null;
  suggestions: unknown[];
  /** Follow the conversation to the next request of this kind. */
  latest: boolean;
} & (
  | { kind: "plan"; text: string }
  | {
      kind: "diff";
      file: string;
      toolName: string;
      language: string;
      original: string;
      modified: string;
      /** What the texts are, when they aren't the whole file. */
      part?: string;
    }
);

export const GROUP_COLORS = ["blue", "purple", "green", "orange", "pink", "cyan", "red", "yellow", "grey"] as const;
export type GroupColor = (typeof GROUP_COLORS)[number];

/** A named, colored set of adjacent tabs that can be collapsed. */
export interface TabGroup {
  id: string;
  name: string;
  color: GroupColor;
  collapsed: boolean;
}

interface EditorState {
  tabs: EditorTab[];
  active: string | null;
  groups: TabGroup[];
  /** Group whose name is being edited in the tab strip. */
  renamingGroup: string | null;
  /** Files that were open when this project was last closed, until something is opened. */
  lastTabs: number;
}

interface Doc {
  model: monaco.editor.ITextModel;
  savedVersionId: number;
  diskContent: string;
  diskMtime: number;
  pendingDisk: { content: string; mtimeMs: number } | null;
  viewState: monaco.editor.ICodeEditorViewState | null;
  listener: monaco.IDisposable;
}

export const editorStore = createStore<EditorState>({ tabs: [], active: null, groups: [], renamingGroup: null, lastTabs: 0 });

const docs = new Map<string, Doc>();
let projectRoot: string | null = null;

export function getDoc(path: string): Doc | undefined {
  return docs.get(path);
}

export function getTab(path: string): EditorTab | undefined {
  return editorStore.get().tabs.find((t) => t.path === path);
}

function patchTab(path: string, patch: Partial<EditorTab>) {
  editorStore.set((s) => ({
    tabs: s.tabs.map((t) => (t.path === path ? { ...t, ...patch } : t)),
  }));
}

function isDirty(doc: Doc) {
  return doc.model.getAlternativeVersionId() !== doc.savedVersionId;
}

function createDoc(path: string, content: string, mtimeMs: number): Doc {
  const uri = monaco.Uri.file(path);
  monaco.editor.getModel(uri)?.dispose();
  const model = monaco.editor.createModel(content, languageForPath(path), uri);
  const isPy = model.getLanguageId() === "python";
  model.updateOptions({ tabSize: isPy ? 4 : 2, insertSpaces: true });
  const doc: Doc = {
    model,
    savedVersionId: model.getAlternativeVersionId(),
    diskContent: content,
    diskMtime: mtimeMs,
    pendingDisk: null,
    viewState: null,
    listener: model.onDidChangeContent(() => {
      const dirty = isDirty(doc);
      const tab = getTab(path);
      if (tab && tab.dirty !== dirty) patchTab(path, { dirty });
    }),
  };
  return doc;
}

function disposeDoc(path: string) {
  const doc = docs.get(path);
  if (!doc) return;
  doc.listener.dispose();
  doc.model.dispose();
  docs.delete(path);
}

/** Listeners notified when a file's text was replaced from disk (line range in the new text). */
export const externalChangeListeners = new Set<(path: string, startLine: number, endLine: number) => void>();

/** Replace the model text with a minimal edit so undo history and cursor survive. */
function applyText(doc: Doc, text: string): { startLine: number; endLine: number } | null {
  const edit = minimalEdit(doc.model, text);
  if (!edit) return null;
  doc.model.pushStackElement();
  doc.model.pushEditOperations([], [{ range: edit.range, text: edit.text, forceMoveMarkers: true }], () => null);
  doc.model.pushStackElement();
  const startLine = edit.range.startLineNumber;
  return { startLine, endLine: startLine + Math.max(0, edit.text.split("\n").length - 1) };
}

export interface OpenOptions {
  view?: TabView;
  line?: number;
  /** Do not focus/activate (used when restoring). */
  background?: boolean;
}

/** Pending "reveal line" requests consumed by the code editor component. */
export const revealRequests = new Map<string, number>();

export async function openFile(path: string, opts: OpenOptions = {}) {
  if (isVizArtifact(path)) {
    await openVizArtifact(path);
    return;
  }
  const existing = getTab(path);
  if (opts.line) revealRequests.set(path, opts.line);
  if (existing) {
    const patch: Partial<EditorTab> = {};
    if (opts.view && (existing.isMarimo || existing.isJupyter || (existing.previewId && opts.view !== "notebook"))) patch.view = opts.view;
    if (opts.line && existing.view !== "code" && !existing.previewOnly) patch.view = "code";
    if (Object.keys(patch).length) patchTab(path, patch);
    if (!opts.background) editorStore.set({ active: path });
    return;
  }
  const isJupyter = /\.ipynb$/i.test(path);
  const tab: EditorTab = {
    path,
    isMarimo: false,
    ...(isJupyter ? { isJupyter: true } : {}),
    view: isJupyter && !opts.line && opts.view !== "code" ? "notebook" : "code",
    dirty: false,
    conflict: false,
    deleted: false,
    error: null,
    loading: true,
    externalAt: 0,
    diskVersion: 0,
  };
  const preview = findPreview(path);
  if (preview && !preview.editable) {
    // Binary / data formats: only a viewer, never a text document.
    tab.loading = false;
    tab.view = "preview";
    tab.previewId = preview.id;
    tab.previewOnly = true;
  }
  editorStore.set((s) => ({ tabs: [...s.tabs, tab], active: opts.background ? s.active ?? path : path, lastTabs: 0 }));
  if (tab.previewOnly) return;
  try {
    const file = await ipc.readTextFile(path);
    if (!getTab(path)) return; // closed while loading
    docs.set(path, createDoc(path, file.content, file.mtimeMs));
    const isMarimo = isMarimoSource(file.content);
    let view: TabView = "code";
    if (isJupyter) view = opts.line || opts.view === "code" ? "code" : "notebook";
    else if (isMarimo) view = opts.line ? "code" : opts.view === "code" ? "code" : "notebook";
    else if (preview) view = opts.line ? "code" : (opts.view ?? (preview.previewByDefault ? "preview" : "code"));
    patchTab(path, { loading: false, isMarimo, view, previewId: isJupyter ? undefined : preview?.id });
  } catch (err) {
    const msg = errorMessage(err);
    if (preview) {
      // Too large or not text: fall back to the viewer alone.
      patchTab(path, { loading: false, view: "preview", previewOnly: true, previewId: preview.id });
    } else {
      patchTab(path, { loading: false, error: msg.replace(/^BINARY: /, "") });
    }
  }
}

/** One tab per conversation for its plans, and one for its changes. */
export function openReviewTab(review: ReviewDoc) {
  const path = `${review.kind}:${review.conversationId}`;
  if (getTab(path)) patchTab(path, { review });
  else {
    const tab: EditorTab = { path, review, view: "review", isMarimo: false, dirty: false, conflict: false, deleted: false, error: null, loading: false, externalAt: 0, diskVersion: 0 };
    editorStore.set((s) => ({ tabs: [...s.tabs, tab] }));
  }
  editorStore.set({ active: path });
}

export function updateReviewTab(path: string, review: ReviewDoc) {
  patchTab(path, { review });
}

/** The file in front; null when the active tab isn't a file. */
export function activeFile(s: EditorState): string | null {
  return s.active !== null && s.tabs.some((t) => t.path === s.active && t.review) ? null : s.active;
}

export function setActive(path: string) {
  if (getTab(path)) editorStore.set({ active: path });
}

export function setView(path: string, view: TabView) {
  patchTab(path, { view });
}

export async function saveFile(path: string, opts: { force?: boolean } = {}): Promise<boolean> {
  const doc = docs.get(path);
  const tab = getTab(path);
  if (!doc || !tab) return false;
  const content = doc.model.getValue();
  const versionAtSave = doc.model.getAlternativeVersionId();
  try {
    const expected = tab.deleted ? undefined : doc.diskMtime;
    const stat = await ipc.writeTextFile(path, content, expected, opts.force);
    doc.diskContent = content;
    doc.diskMtime = stat.mtimeMs;
    doc.savedVersionId = versionAtSave;
    doc.pendingDisk = null;
    patchTab(path, {
      dirty: doc.model.getAlternativeVersionId() !== versionAtSave,
      conflict: false,
      deleted: false,
      isMarimo: isMarimoSource(content),
    });
    return true;
  } catch (err) {
    const msg = errorMessage(err);
    if (msg.startsWith("CONFLICT")) {
      const { button } = await showDialog({
        title: `${basename(path)} changed on disk`,
        message: "Another process (for example Claude Code) modified this file after you opened it. Overwrite it with your version?",
        buttons: [
          { id: "cancel", label: "Cancel" },
          { id: "reload", label: "Load disk version" },
          { id: "overwrite", label: "Overwrite", variant: "danger" },
        ],
      });
      if (button === "overwrite") return saveFile(path, { force: true });
      if (button === "reload") await reloadFromDisk(path);
      return false;
    }
    notify("error", `Could not save ${basename(path)}`, msg);
    return false;
  }
}

export async function saveAll(): Promise<boolean> {
  const dirty = editorStore.get().tabs.filter((t) => t.dirty);
  let ok = true;
  for (const t of dirty) ok = (await saveFile(t.path)) && ok;
  return ok;
}

export async function reloadFromDisk(path: string) {
  const doc = docs.get(path);
  if (!doc) return;
  try {
    const file = await ipc.readTextFile(path);
    applyText(doc, file.content);
    doc.diskContent = file.content;
    doc.diskMtime = file.mtimeMs;
    doc.savedVersionId = doc.model.getAlternativeVersionId();
    doc.pendingDisk = null;
    patchTab(path, { dirty: false, conflict: false, deleted: false, isMarimo: isMarimoSource(file.content) });
  } catch (err) {
    notify("error", `Could not reload ${basename(path)}`, errorMessage(err));
  }
}

/** Resolve a conflict by keeping the editor's version (the next save overwrites disk). */
export function keepMine(path: string) {
  const doc = docs.get(path);
  if (!doc) return;
  if (doc.pendingDisk) doc.diskMtime = doc.pendingDisk.mtimeMs;
  doc.pendingDisk = null;
  patchTab(path, { conflict: false });
}

/** Called when the watcher (or an agent tool result) reports a change to `path`. */
export async function onDiskChange(path: string) {
  const doc = docs.get(path);
  const current = getTab(path);
  if (current) patchTab(path, { diskVersion: current.diskVersion + 1 });
  if (!doc) {
    if (current?.previewOnly) {
      const st = await ipc.stat(path).catch(() => null);
      patchTab(path, { deleted: !!st && !st.exists });
      return;
    }
    // A previously unreadable tab might now be readable.
    const tab = getTab(path);
    if (tab?.error) {
      closeTab(path, { force: true });
      void openFile(path, { background: editorStore.get().active !== path });
    }
    return;
  }
  let file;
  try {
    file = await ipc.readTextFile(path);
  } catch {
    const st = await ipc.stat(path).catch(() => null);
    if (st && !st.exists) patchTab(path, { deleted: true });
    return;
  }
  const tab = getTab(path);
  if (!tab) return;
  if (tab.deleted) patchTab(path, { deleted: false });
  if (file.content === doc.diskContent) {
    doc.diskMtime = file.mtimeMs;
    return;
  }
  if (doc.model.getValue() === file.content) {
    // The editor already holds exactly what is on disk.
    doc.diskContent = file.content;
    doc.diskMtime = file.mtimeMs;
    doc.savedVersionId = doc.model.getAlternativeVersionId();
    patchTab(path, { dirty: false, conflict: false });
    return;
  }
  if (!isDirty(doc)) {
    const changed = applyText(doc, file.content);
    if (changed) externalChangeListeners.forEach((l) => l(path, changed.startLine, changed.endLine));
    doc.diskContent = file.content;
    doc.diskMtime = file.mtimeMs;
    doc.savedVersionId = doc.model.getAlternativeVersionId();
    const isMarimo = isMarimoSource(file.content);
    // Someone may be writing the notebook right now: it stays open for a moment.
    const keep = !isMarimo && tab.isMarimo && tab.view === "notebook";
    patchTab(path, { dirty: false, conflict: false, externalAt: Date.now(), isMarimo: isMarimo || keep });
    if (keep) window.setTimeout(() => patchTab(path, { isMarimo: isMarimoSource(doc.diskContent) }), REWRITE_TIME);
  } else {
    doc.pendingDisk = { content: file.content, mtimeMs: file.mtimeMs };
    patchTab(path, { conflict: true, changedBy: null });
    patchTab(path, { changedBy: await findAuthor(path, Date.now()) });
  }
}

export async function closeTab(path: string, opts: { force?: boolean } = {}): Promise<boolean> {
  const tab = getTab(path);
  if (!tab) return true;
  if (tab.dirty && !opts.force) {
    const { button } = await showDialog({
      title: `Save changes to ${basename(path)}?`,
      message: "Your changes will be lost if you don't save them.",
      buttons: [
        { id: "cancel", label: "Cancel" },
        { id: "discard", label: "Don't Save", variant: "danger" },
        { id: "save", label: "Save", variant: "primary" },
      ],
    });
    if (button === "save") {
      if (!(await saveFile(path))) return false;
    } else if (button !== "discard") {
      return false;
    }
  }
  editorStore.set((s) => {
    const idx = s.tabs.findIndex((t) => t.path === path);
    const tabs = s.tabs.filter((t) => t.path !== path);
    let active = s.active;
    if (active === path) {
      // Prefer a neighbour that is visible (not inside a collapsed group).
      const collapsed = new Set(s.groups.filter((g) => g.collapsed).map((g) => g.id));
      const visible = (t: EditorTab | undefined) => !!t && !(t.group && collapsed.has(t.group));
      const after = tabs.slice(idx).find(visible);
      const before = tabs.slice(0, idx).reverse().find(visible);
      active = (after ?? before ?? tabs[Math.min(idx, tabs.length - 1)])?.path ?? null;
    }
    return { tabs, active, groups: pruneGroups(s.groups, tabs) };
  });
  disposeDoc(path);
  revealRequests.delete(path);
  return true;
}

export async function closeAllTabs(): Promise<boolean> {
  for (const t of [...editorStore.get().tabs]) {
    if (!(await closeTab(t.path))) return false;
  }
  return true;
}

/** Keep tabs pointing at the right files after a rename/move in the explorer. */
export function onPathRenamed(from: string, to: string) {
  const { tabs, active } = editorStore.get();
  let changed = false;
  const next = tabs.map((t) => {
    const np = rebase(t.path, from, to);
    if (!np) return t;
    changed = true;
    const doc = docs.get(t.path);
    if (doc) {
      const value = doc.model.getValue();
      const wasDirty = isDirty(doc);
      const fresh = createDoc(np, value, doc.diskMtime);
      fresh.diskContent = doc.diskContent;
      if (wasDirty) fresh.savedVersionId = -1;
      disposeDoc(t.path);
      docs.set(np, fresh);
    }
    return { ...t, path: np };
  });
  if (!changed) return;
  editorStore.set({ tabs: next, active: active ? (rebase(active, from, to) ?? active) : null });
}

export function onPathDeleted(path: string) {
  for (const t of editorStore.get().tabs) {
    if (rebase(t.path, path, path) !== null) {
      if (t.dirty) patchTab(t.path, { deleted: true });
      else void closeTab(t.path, { force: true });
    }
  }
}

// ---------------------------------------------------------------------------
// Persistence of open tabs per project
// ---------------------------------------------------------------------------

interface SavedTabs {
  tabs: { path: string; view: TabView; group?: string }[];
  active: string | null;
  groups?: TabGroup[];
}

let persistTimer: number | undefined;
editorStore.subscribe(() => {
  if (!projectRoot) return;
  window.clearTimeout(persistTimer);
  const root = projectRoot;
  persistTimer = window.setTimeout(() => {
    const { tabs, active, groups, lastTabs } = editorStore.get();
    if (!tabs.length && lastTabs) return; // keep them for `restoreTabs`
    const kept = tabs.filter((t) => !t.error && !t.review);
    storage.set(`an.tabs:${root}`, {
      tabs: kept.map((t) => ({ path: t.path, view: t.view, ...(t.group ? { group: t.group } : {}) })),
      active,
      groups: pruneGroups(groups, kept),
    } satisfies SavedTabs);
  }, 300);
});

/** Open a project with nothing in the editor. Its last tabs can still be restored. */
export function startWithoutTabs(root: string) {
  projectRoot = root;
  editorStore.set({ lastTabs: storage.get<SavedTabs>(`an.tabs:${root}`, { tabs: [], active: null }).tabs.length });
}

/** Open the files that were open when the project was last closed. */
export async function restoreTabs(root = projectRoot) {
  if (!root) return;
  projectRoot = root;
  const saved = storage.get<SavedTabs>(`an.tabs:${root}`, { tabs: [], active: null });
  editorStore.set({ groups: saved.groups ?? [], lastTabs: 0 });
  for (const t of saved.tabs) {
    const st = await ipc.stat(t.path).catch(() => null);
    if (st && !st.exists) continue;
    await openFile(t.path, { view: t.view, background: true });
    const tab = getTab(t.path);
    if (tab?.error) void closeTab(t.path, { force: true });
    else if (tab && t.group) patchTab(t.path, { group: t.group });
  }
  commitTabs(editorStore.get().tabs);
  if (saved.active && getTab(saved.active)) editorStore.set({ active: saved.active });
}

export function resetEditor() {
  for (const path of [...docs.keys()]) disposeDoc(path);
  projectRoot = null;
  editorStore.set({ tabs: [], active: null, groups: [], renamingGroup: null, lastTabs: 0 });
}

export function relativeToProject(path: string): string {
  return projectRoot ? relative(projectRoot, path) : path;
}

// ---------------------------------------------------------------------------
// Tab order and tab groups. Tabs of a group are always adjacent in `tabs`.
// ---------------------------------------------------------------------------

function pruneGroups(groups: TabGroup[], tabs: EditorTab[]): TabGroup[] {
  const used = new Set(tabs.map((t) => t.group).filter(Boolean));
  return groups.length && groups.some((g) => !used.has(g.id)) ? groups.filter((g) => used.has(g.id)) : groups;
}

/** Re-establish adjacency: each group's tabs follow its first tab. */
function compact(tabs: EditorTab[]): EditorTab[] {
  const out: EditorTab[] = [];
  const placed = new Set<string>();
  for (const t of tabs) {
    if (!t.group) out.push(t);
    else if (!placed.has(t.group)) {
      placed.add(t.group);
      out.push(...tabs.filter((o) => o.group === t.group));
    }
  }
  return out;
}

function commitTabs(tabs: EditorTab[], groups?: TabGroup[]) {
  editorStore.set((s) => {
    const next = compact(tabs);
    return { tabs: next, groups: pruneGroups(groups ?? s.groups, next) };
  });
}

function nextGroupColor(groups: TabGroup[]): GroupColor {
  const used = new Set(groups.map((g) => g.color));
  return GROUP_COLORS.find((c) => !used.has(c)) ?? GROUP_COLORS[groups.length % GROUP_COLORS.length];
}

export function getGroup(id: string | undefined): TabGroup | undefined {
  return id ? editorStore.get().groups.find((g) => g.id === id) : undefined;
}

/** Put the given tabs into a new group (placed where the first of them is). */
export function createTabGroup(paths: string[], name = ""): string | null {
  const { tabs, groups } = editorStore.get();
  const members = tabs.filter((t) => paths.includes(t.path));
  if (!members.length) return null;
  const group: TabGroup = { id: crypto.randomUUID(), name, color: nextGroupColor(groups), collapsed: false };
  const anchor = tabs.indexOf(members[0]);
  const rest = tabs.filter((t) => !paths.includes(t.path));
  const before = rest.filter((t) => tabs.indexOf(t) < anchor);
  const after = rest.filter((t) => tabs.indexOf(t) > anchor);
  // Keep the new group out of the middle of another group.
  commitTabs([...before, ...members.map((t) => ({ ...t, group: group.id })), ...after], [...groups, group]);
  editorStore.set({ renamingGroup: group.id });
  return group.id;
}

export function addTabToGroup(path: string, groupId: string) {
  const { tabs } = editorStore.get();
  const tab = tabs.find((t) => t.path === path);
  if (!tab || !getGroup(groupId)) return;
  const rest = tabs.filter((t) => t.path !== path);
  let last = -1;
  rest.forEach((t, i) => t.group === groupId && (last = i));
  rest.splice(last + 1, 0, { ...tab, group: groupId });
  commitTabs(rest);
}

export function removeTabFromGroup(path: string) {
  const { tabs } = editorStore.get();
  const tab = tabs.find((t) => t.path === path);
  if (!tab?.group) return;
  const rest = tabs.filter((t) => t.path !== path);
  let last = -1;
  rest.forEach((t, i) => t.group === tab.group && (last = i));
  rest.splice(last === -1 ? rest.length : last + 1, 0, { ...tab, group: undefined });
  commitTabs(rest);
}

/** Drag and drop: place `path` next to `target` and join the target's group
 *  (`target` null: the end of the strip, outside any group). */
export function moveTab(path: string, target: string | null, side: "before" | "after" = "before") {
  if (path === target) return;
  const { tabs } = editorStore.get();
  const tab = tabs.find((t) => t.path === path);
  if (!tab) return;
  const rest = tabs.filter((t) => t.path !== path);
  if (target === null) {
    commitTabs([...rest, { ...tab, group: undefined }]);
    return;
  }
  const at = rest.findIndex((t) => t.path === target);
  if (at === -1) return;
  rest.splice(side === "before" ? at : at + 1, 0, { ...tab, group: rest[at].group });
  commitTabs(rest);
}

/** Drop onto a group's label: join the group as its first tab. */
export function moveTabToGroupStart(path: string, groupId: string) {
  const first = editorStore.get().tabs.find((t) => t.group === groupId);
  if (first) moveTab(path, first.path, "before");
}

function patchGroup(id: string, patch: Partial<TabGroup>) {
  editorStore.set((s) => ({ groups: s.groups.map((g) => (g.id === id ? { ...g, ...patch } : g)) }));
}

export function renameTabGroup(id: string, name: string) {
  patchGroup(id, { name: name.trim() });
}

export function setTabGroupColor(id: string, color: GroupColor) {
  patchGroup(id, { color });
}

export function setRenamingGroup(id: string | null) {
  editorStore.set({ renamingGroup: id });
}

export function toggleTabGroup(id: string) {
  const group = getGroup(id);
  if (!group) return;
  const collapsed = !group.collapsed;
  const { tabs, active, groups } = editorStore.get();
  // Collapsing the group of the active tab moves focus to the nearest tab
  // outside it. With no such tab, the active tab stays shown beside the label.
  if (collapsed && active && tabs.find((t) => t.path === active)?.group === id) {
    const hidden = new Set([id, ...groups.filter((g) => g.collapsed).map((g) => g.id)]);
    const idx = tabs.findIndex((t) => t.path === active);
    const pick = [...tabs.slice(idx), ...tabs.slice(0, idx).reverse()].find((t) => !(t.group && hidden.has(t.group)));
    if (pick) editorStore.set({ active: pick.path });
  }
  patchGroup(id, { collapsed });
}

export function ungroupTabs(id: string) {
  commitTabs(editorStore.get().tabs.map((t) => (t.group === id ? { ...t, group: undefined } : t)));
}

export async function closeTabGroup(id: string) {
  for (const t of editorStore.get().tabs.filter((t) => t.group === id)) {
    if (!(await closeTab(t.path))) return;
  }
}
