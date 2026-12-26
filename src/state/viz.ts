// In-app visualization windows: charts opened from notebook outputs (by the
// user or by Claude) as movable, resizable workspace windows. A window bound to
// a notebook cell stays live: when the cell re-runs, its chart refreshes.
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { errorMessage, ipc } from "../lib/ipc";
import { basename, dirname, extname, join, relative } from "../lib/paths";
import { createStore } from "../lib/store";
import { vizTitle, type VizSpec } from "../lib/viz";
import { projectStore, refreshDir } from "./project";
import { notify } from "./ui";

export interface VizSource {
  /** Notebook file the chart comes from. */
  path: string;
  cellId: string;
  /** Which visualization within the cell's output (a cell may produce several). */
  index: number;
}

export interface VizRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface VizWindow {
  id: string;
  title: string;
  spec: VizSpec;
  source?: VizSource;
  rect: VizRect;
  mode: "normal" | "minimized" | "maximized";
  z: number;
  /** Follow the source cell's latest output. */
  live: boolean;
  updatedAt: number;
  /** Saved artifact file, if any. */
  artifactPath?: string;
}

interface VizState {
  windows: VizWindow[];
  focused: string | null;
}

export const vizStore = createStore<VizState>({ windows: [], focused: null });

let counter = 0;
let zTop = 1;

function cascadeRect(): VizRect {
  const n = vizStore.get().windows.length % 6;
  const w = Math.min(860, window.innerWidth - 160);
  const h = Math.min(560, window.innerHeight - 160);
  return { x: 120 + n * 28, y: 70 + n * 28, w, h };
}

function sameSource(a?: VizSource, b?: VizSource) {
  return !!a && !!b && a.path === b.path && a.cellId === b.cellId && a.index === b.index;
}

export function openViz(spec: VizSpec, opts: { title?: string; source?: VizSource; artifactPath?: string } = {}): string {
  const existing = vizStore.get().windows.find((w) => (opts.source && sameSource(w.source, opts.source)) || (opts.artifactPath && w.artifactPath === opts.artifactPath));
  if (existing) {
    updateWindow(existing.id, { spec, mode: existing.mode === "minimized" ? "normal" : existing.mode, updatedAt: Date.now() });
    focusViz(existing.id);
    return existing.id;
  }
  const id = `viz-${++counter}`;
  const title = opts.title ?? vizTitle(spec, opts.source ? `${basename(opts.source.path)} · chart` : "Visualization");
  const win: VizWindow = {
    id,
    title,
    spec,
    source: opts.source,
    rect: cascadeRect(),
    mode: "normal",
    z: ++zTop,
    live: !!opts.source,
    updatedAt: Date.now(),
    artifactPath: opts.artifactPath,
  };
  vizStore.set((s) => ({ windows: [...s.windows, win], focused: id }));
  return id;
}

function updateWindow(id: string, patch: Partial<VizWindow>) {
  vizStore.set((s) => ({ windows: s.windows.map((w) => (w.id === id ? { ...w, ...patch } : w)) }));
}

export function focusViz(id: string) {
  updateWindow(id, { z: ++zTop });
  vizStore.set({ focused: id });
}

export function closeViz(id: string) {
  vizStore.set((s) => ({ windows: s.windows.filter((w) => w.id !== id), focused: s.focused === id ? null : s.focused }));
}

export function closeAllViz() {
  vizStore.set({ windows: [], focused: null });
}

export function setVizRect(id: string, rect: VizRect) {
  updateWindow(id, { rect });
}

export function setVizMode(id: string, mode: VizWindow["mode"]) {
  updateWindow(id, { mode });
  if (mode !== "minimized") focusViz(id);
}

export function toggleVizLive(id: string) {
  const w = vizStore.get().windows.find((x) => x.id === id);
  if (w) updateWindow(id, { live: !w.live });
}

export function cycleViz(delta: number) {
  const { windows, focused } = vizStore.get();
  if (!windows.length) return;
  const i = Math.max(0, windows.findIndex((w) => w.id === focused));
  const next = windows[(i + delta + windows.length) % windows.length];
  if (next.mode === "minimized") setVizMode(next.id, "normal");
  else focusViz(next.id);
}

/** A chart of this notebook is open in a window. */
export function hasLiveViz(path: string) {
  return vizStore.get().windows.some((w) => w.live && w.source?.path === path);
}

/** Called by notebook sessions whenever a cell's output changes. */
export function vizOnCellOutput(path: string, cellId: string, specs: VizSpec[]) {
  const { windows } = vizStore.get();
  if (!windows.some((w) => w.live && w.source?.path === path && w.source.cellId === cellId)) return;
  vizStore.set((s) => ({
    windows: s.windows.map((w) => {
      if (!w.live || w.source?.path !== path || w.source.cellId !== cellId) return w;
      const spec = specs[w.source.index] ?? specs[0];
      return spec ? { ...w, spec, updatedAt: Date.now() } : w;
    }),
  }));
}

/** Keep windows pointing at the right notebook after renames. */
export function vizOnPathRenamed(from: string, to: string) {
  vizStore.set((s) => ({
    windows: s.windows.map((w) => (w.source?.path === from ? { ...w, source: { ...w.source, path: to } } : w)),
  }));
}

// ---------------------------------------------------------------------------
// Files that charts make when their own save button is clicked
// ---------------------------------------------------------------------------

/** What the chart libraries call the picture of a chart that has no name. */
const UNNAMED = /^(newplot|visualization|bokeh_plot)?$/;

function fileName(file: Blob, name: string, title: string) {
  const kind = /^image\/(\w+)/.exec(file.type)?.[1].replace("jpeg", "jpg");
  const ending = extname(name).replace("jpeg", "jpg");
  const given = ending && (!kind || ending === kind) ? name.slice(0, name.lastIndexOf(".")) : name;
  const text = (UNNAMED.test(given) ? title : given).replace(/[/:\\\s]+/g, " ").replace(/^[ .]+/, "").slice(0, 80).trim();
  return `${text || "chart"}.${kind ?? (ending || "txt")}`;
}

let asking = false;
let lastFolder: string | null = null;

/** The frame of a chart can't save anything itself. So the user is asked where the file should go. */
export async function saveFromFrame(file: Blob, name: string, title: string) {
  if (asking) return;
  asking = true;
  try {
    const folder = lastFolder ?? projectStore.get().root ?? "/";
    const path = await ipc.saveAs(new Uint8Array(await file.arrayBuffer()), join(folder, fileName(file, name, title)));
    if (!path) return;
    lastFolder = dirname(path);
    notify("success", `Saved ${basename(path)}`, `in ${lastFolder.replace(/^\/Users\/[^/]+/, "~")}`, 8000, { label: "Show in Finder", run: () => void revealItemInDir(path) });
  } catch (err) {
    notify("error", "The file could not be saved", errorMessage(err));
  } finally {
    asking = false;
  }
}

// ---------------------------------------------------------------------------
// Artifacts: `.ade/visualizations/<name>.viz.json` in the project
// ---------------------------------------------------------------------------

export interface VizArtifact {
  format: "ade-visualization";
  version: 1;
  title: string;
  savedAt: string;
  spec: VizSpec;
  source?: { path: string; cellId: string; index: number };
}

function slug(s: string) {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 50) || "chart"
  );
}

export async function saveVizArtifact(id: string): Promise<string | null> {
  const w = vizStore.get().windows.find((x) => x.id === id);
  const root = projectStore.get().root;
  if (!w || !root) return null;
  const artifact: VizArtifact = {
    format: "ade-visualization",
    version: 1,
    title: w.title,
    savedAt: new Date().toISOString(),
    spec: w.spec,
    source: w.source ? { ...w.source, path: relative(root, w.source.path) } : undefined,
  };
  const content = JSON.stringify(artifact, null, 2);
  try {
    let path = w.artifactPath;
    if (path) {
      await ipc.writeTextFile(path, content, undefined, true);
    } else {
      const dir = join(root, ".ade", "visualizations");
      const base = slug(w.title);
      for (let i = 0; ; i++) {
        path = join(dir, `${base}${i ? `-${i}` : ""}.viz.json`);
        const st = await ipc.stat(path);
        if (!st.exists) break;
      }
      await ipc.createFile(path, content);
      updateWindow(id, { artifactPath: path });
    }
    void refreshDir(dirname(path));
    notify("success", "Visualization saved", relative(root, path));
    return path;
  } catch (err) {
    notify("error", "Could not save the visualization", errorMessage(err));
    return null;
  }
}

export function isVizArtifact(path: string) {
  return path.toLowerCase().endsWith(".viz.json");
}

export async function openVizArtifact(path: string) {
  const root = projectStore.get().root;
  try {
    const file = await ipc.readTextFile(path);
    const artifact = JSON.parse(file.content) as VizArtifact;
    if (artifact.format !== "ade-visualization" || !artifact.spec) throw new Error("Not a visualization artifact");
    const source = artifact.source && root ? { ...artifact.source, path: join(root, artifact.source.path) } : undefined;
    openViz(artifact.spec, { title: artifact.title, source, artifactPath: path });
  } catch (err) {
    notify("error", "Could not open the visualization", errorMessage(err));
  }
}
