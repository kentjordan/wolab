// Jupyter (.ipynb) notebooks: the document lives here (parsed nbformat 4),
// code runs in a kernel of the project's Jupyter server (jupyterServer.ts).
//
// The file on disk is shared with Claude Code (its NotebookEdit tool) and any
// other editor: external changes are merged cell by cell (notebookMerge.ts) and
// shown as reviewable changes, and our own saves re-read the file first so
// they never overwrite an edit made in the meantime.
import { overwriteLines } from "../lib/ansi";
import { errorMessage, ipc } from "../lib/ipc";
import {
  newCellId,
  outputText,
  parseNotebook,
  parseOutput,
  serializeNotebook,
  specsFromOutputs,
  type JCell,
  type JCellType,
  type JOutput,
  type ParsedNotebook,
} from "../lib/nbformat";
import { keepUnchanged, mergeNotebook, savedCells, type AgentCellChange, type RemovedCell, type SavedCells } from "../lib/notebookMerge";
import { basename, isInside, rebase } from "../lib/paths";
import { createStore, type Store } from "../lib/store";
import { agentActivity, currentAuthor, nameAuthor } from "./agentActivity";
import { editorStore } from "./editor";
import { HostError, hostRunning, listenToHost, rpc } from "./jupyterHost";
import { ensureJupyterServer, jupyterServerStore, refreshRunningKernels, reportServerFailure, resetJupyterServer, serverHooks } from "./jupyterServer";
import { projectStore } from "./project";
import { setUpPython } from "./pythonSetup";
import { confirmDialog, notify, notifyDeleted } from "./ui";
import { vizOnCellOutput } from "./viz";

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

const KERNEL_ENDED = "The kernel was shut down outside this window, so its variables are gone. Running a cell starts a new one.";

/** "missing": the project's Python has no ipykernel. */
export type KernelState = "off" | "starting" | "idle" | "busy" | "restarting" | "reconnecting" | "dead" | "missing" | "error";

/** The kernel a notebook runs in. */
export interface KernelInfo {
  /** Name of its kernelspec on the server, e.g. "python3". */
  kernel: string;
  display_name: string;
  language: string;
  version: string;
  /** It was already running, e.g. started from JupyterLab. */
  attached: boolean;
}

export interface JupyterState {
  status: "loading" | "ready" | "error";
  error: string | null;
  /** Why the file can't be used right now, e.g. a script left it unfinished. Nothing is saved until it can. */
  fileProblem: { missing: boolean; text: string } | null;
  kernel: KernelState;
  kernelError: string | null;
  /** Something about the kernel the user should know, e.g. that it was restarted after a crash. */
  kernelNotice: string | null;
  kernelInfo: KernelInfo | null;
  cells: JCell[];
  metadata: Record<string, unknown>;
  nbformatMinor: number;
  /** Cells waiting for or running in the kernel. */
  run: Record<string, "queued" | "running">;
  /** Source of each cell when it last started running. */
  ranSource: Record<string, string>;
  /** Duration of each cell's last run (ms). */
  durations: Record<string, number>;
  agentChanges: Record<string, AgentCellChange>;
  removed: RemovedCell[];
  saving: boolean;
}

const SAVE_DELAY = 700;
/** A file that is being written is complete after this time. */
const WRITE_TIME = 600;
/** Time for a script that rebuilt the notebook to run it as well. */
const RERUN_TIME = 20_000;

const wait = (ms: number) => new Promise((r) => window.setTimeout(r, ms));

export class JupyterSession {
  readonly store: Store<JupyterState>;
  /** The file as last read or written: its text, cells and metadata. */
  private lastDisk: string | null = null;
  private saved: SavedCells = new Map();
  private savedMetadata = "";
  private saveTimer: number | undefined;
  /** Reading and writing the file, one after the other. */
  private fileWork: Promise<void> = Promise.resolve();
  private clearOnNext = new Set<string>();
  private startedAt = new Map<string, number>();
  private waiters = new Map<string, (() => void)[]>();
  private displays = new Map<string, string>(); // display_id -> cell id
  private closed = false;
  private settling: number | undefined;
  private kernelStart: Promise<boolean> | null = null;
  /** Shut down while it was still starting. */
  private unwanted = false;
  /** The kernel ended with the server: start it again when the server is back. */
  private resumeKernel = false;

  constructor(public path: string) {
    this.store = createStore<JupyterState>({
      status: "loading",
      error: null,
      fileProblem: null,
      kernel: "off",
      kernelError: null,
      kernelNotice: null,
      kernelInfo: null,
      cells: [],
      metadata: {},
      nbformatMinor: 5,
      run: {},
      ranSource: {},
      durations: {},
      agentChanges: {},
      removed: [],
      saving: false,
    });
    void this.load();
  }

  get state() {
    return this.store.get();
  }

  private set(patch: Partial<JupyterState> | ((s: JupyterState) => Partial<JupyterState>)) {
    if (!this.closed) this.store.set(patch);
  }

  // ----- document -------------------------------------------------------

  async load() {
    try {
      const file = await ipc.readTextFile(this.path);
      const nb = parseNotebook(file.content);
      this.rememberFile(file.content, nb, savedCells(nb.cells));
      this.set({ status: "ready", error: null, fileProblem: null, cells: nb.cells, metadata: nb.metadata, nbformatMinor: nb.nbformatMinor });
      void this.ensureKernel();
    } catch (err) {
      this.set({ status: "error", error: errorMessage(err).replace(/^BINARY: /, "") });
    }
  }

  private rememberFile(content: string, { metadata }: Pick<ParsedNotebook, "metadata">, cells: SavedCells) {
    this.lastDisk = content;
    this.saved = cells;
    this.savedMetadata = JSON.stringify(metadata);
  }

  /** The file changed on disk, or may have: take over what is new in it. */
  async onDiskChange() {
    if (this.state.status !== "ready") {
      if (this.state.status === "error") void this.load();
      return;
    }
    this.fileWork = this.fileWork.then(async () => void (await this.sync()));
    return this.fileWork;
  }

  /** Takes over what changed in the file. Resolves to its time stamp, or to null if it can't be used right now. */
  private async sync(): Promise<{ mtimeMs: number } | null> {
    let fileProblem: JupyterState["fileProblem"] = null;
    for (let tries = 0; tries < 3; tries++) {
      if (tries) await wait(WRITE_TIME); // perhaps it is being written
      let changed: ParsedNotebook | null = null;
      try {
        const { content, mtimeMs } = await ipc.readTextFile(this.path);
        if (content !== this.lastDisk) {
          // A notebook that is open doesn't turn into an empty one by itself.
          if (!content.trim()) throw new Error("The file is empty.");
          changed = parseNotebook(content);
        }
        if (changed) this.merge(content, changed);
        if (this.state.fileProblem) this.set({ fileProblem: null });
        return { mtimeMs };
      } catch (err) {
        const st = await ipc.stat(this.path).catch(() => null);
        if (!st) return null; // the project is being closed
        fileProblem = st.exists ? { missing: false, text: errorMessage(err).replace(/^BINARY: /, "") } : { missing: true, text: "The file was moved or deleted." };
      }
    }
    this.set({ fileProblem });
    return null;
  }

  /** Merge an external version of the file into the open document. */
  private merge(content: string, file: ParsedNotebook) {
    const s = this.state;
    const by = currentAuthor();
    const started = Date.now();
    const { cells, saved, changes, removed, unsaved } = mergeNotebook({ cells: s.cells, saved: this.saved, changes: s.agentChanges, removed: s.removed }, file.cells, by, (id) => id in s.run);
    const metadataChanged = JSON.stringify(s.metadata) !== this.savedMetadata; // here, e.g. another kernel was picked
    this.rememberFile(content, file, saved);
    // How long it took isn't known for outputs that came with the file.
    const outputsBefore = new Map(s.cells.map((c) => [c.id, c.outputs]));
    const durations = { ...s.durations };
    for (const c of cells) if (c.outputs.length && outputsBefore.get(c.id) !== c.outputs) delete durations[c.id];
    this.set({ cells, metadata: metadataChanged ? s.metadata : file.metadata, nbformatMinor: file.nbformatMinor, agentChanges: changes, removed, durations });
    for (const c of cells) if (c.type === "code" && c.outputs.length) vizOnCellOutput(this.path, c.id, specsFromOutputs(c.outputs));
    this.settle(by ? 0 : RERUN_TIME);
    void nameAuthor(this.store, this.path, started);
    if (unsaved || metadataChanged) this.scheduleSave();
  }

  /** Outputs that were only removed from the file stay until Claude is done, or for `ms`: new ones often follow. */
  private settle(ms: number) {
    const waiting = (c: JCell) => c.previous?.source === c.source && !(c.id in this.state.run);
    if (!this.state.cells.some(waiting)) return;
    const until = Date.now() + ms;
    window.clearInterval(this.settling);
    this.settling = window.setInterval(() => {
      if ((agentActivity.busy() || Date.now() < until) && !this.closed) return;
      window.clearInterval(this.settling);
      this.settling = undefined;
      this.set((s) => ({ cells: s.cells.map((c) => (waiting(c) ? { ...c, previous: undefined } : c)) }));
    }, 1500);
  }

  private scheduleSave(delay = SAVE_DELAY) {
    window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => void this.save(), delay);
  }

  /** Edits not written to disk yet. */
  get hasPendingSave() {
    return this.saveTimer !== undefined || this.state.saving;
  }

  /** Write the notebook, merging any external change first. */
  save(): Promise<void> {
    window.clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    this.fileWork = this.fileWork.then(async () => {
      if (this.closed || this.state.status !== "ready") return;
      this.set({ saving: true });
      try {
        await this.write();
      } catch (err) {
        console.warn("notebook save failed", err);
      } finally {
        this.set({ saving: false });
      }
    });
    return this.fileWork;
  }

  private async write(tries = 3): Promise<void> {
    const file = await this.sync();
    if (!file) return; // Claude or the user has to fix the file first: see `fileProblem`
    const s = this.state;
    const out = serializeNotebook(s.cells, s.metadata, s.nbformatMinor);
    const before = this.lastDisk;
    if (out !== before) {
      this.lastDisk = out; // the watcher may report our own change before the write returns
      try {
        await ipc.writeTextFile(this.path, out, file.mtimeMs);
      } catch (err) {
        this.lastDisk = before;
        // Someone else was faster.
        if (tries > 1 && errorMessage(err).startsWith("CONFLICT")) return this.write(tries - 1);
        throw err;
      }
    }
    this.rememberFile(out, s, savedCells(s.cells));
    // Every cell has an id in the file now.
    if (s.cells.some((c) => c.fileId === null)) this.set(({ cells }) => ({ cells: cells.map((c) => (c.fileId === null ? { ...c, fileId: undefined } : c)) }));
  }

  /** Writes what is on screen over a file that is damaged or gone. */
  async replaceFile() {
    const s = this.state;
    const out = serializeNotebook(s.cells, s.metadata, s.nbformatMinor);
    this.lastDisk = out;
    try {
      await ipc.writeTextFile(this.path, out, undefined, true);
      this.rememberFile(out, s, savedCells(s.cells));
      this.set({ fileProblem: null });
    } catch (err) {
      notify("error", `Could not save ${basename(this.path)}`, errorMessage(err));
    }
  }

  /** Save now if anything is pending (before Claude reads the file). */
  async flush() {
    if (this.saveTimer !== undefined) await this.save();
    else await this.fileWork;
  }

  private patchCell(id: string, patch: Partial<JCell> | ((c: JCell) => Partial<JCell>)) {
    this.set((s) => ({ cells: s.cells.map((c) => (c.id === id ? { ...c, ...(typeof patch === "function" ? patch(c) : patch) } : c)) }));
  }

  setSource(id: string, source: string) {
    this.edit(id, source);
    this.scheduleSave();
  }

  private edit(id: string, source: string) {
    this.patchCell(id, (c) => {
      // With the code they came from, earlier outputs count again.
      const again = c.previous?.source === source && !c.outputs.length && !this.startedAt.has(id);
      return again ? { source, outputs: c.previous!.outputs, previous: undefined } : { source };
    });
  }

  setType(id: string, type: JCellType) {
    this.patchCell(id, type === "code" ? { type } : { type, outputs: [], executionCount: null, previous: undefined });
    this.scheduleSave();
  }

  addCell(afterId: string | null, type: JCellType = "code", source = ""): string {
    const cell: JCell = { id: newCellId(), type, source, outputs: [], executionCount: null, metadata: {} };
    this.set((s) => {
      const cells = [...s.cells];
      const at = afterId === null ? cells.length : cells.findIndex((c) => c.id === afterId) + 1;
      cells.splice(at, 0, cell);
      return { cells };
    });
    this.scheduleSave();
    return cell.id;
  }

  deleteCell(id: string) {
    const index = this.state.cells.findIndex((c) => c.id === id);
    const cell = this.state.cells[index];
    if (!cell) return;
    this.set((s) => {
      const changes = { ...s.agentChanges };
      delete changes[id];
      return { cells: s.cells.filter((c) => c.id !== id), agentChanges: changes };
    });
    this.scheduleSave();
    if (cell.source.trim()) notifyDeleted(() => this.putBack(cell, index));
  }

  private putBack(cell: JCell, index: number) {
    this.set((s) => ({ cells: [...s.cells.slice(0, index), cell, ...s.cells.slice(index)] }));
    this.saved.delete(cell.id);
    this.scheduleSave();
  }

  /** `index`: the cell's position afterwards. */
  moveCell(id: string, index: number) {
    this.set((s) => {
      const cell = s.cells.find((c) => c.id === id);
      if (!cell) return {};
      const cells = s.cells.filter((c) => c !== cell);
      cells.splice(index, 0, cell);
      return { cells };
    });
    this.scheduleSave();
  }

  /** Collapse or open a cell's code. Kept where JupyterLab keeps it too. */
  setSourceHidden(id: string, hidden: boolean) {
    this.patchCell(id, ({ metadata: { jupyter, ...metadata } }) => {
      const { source_hidden: _, ...rest } = (jupyter ?? {}) as Record<string, unknown>;
      const next = hidden ? { ...rest, source_hidden: true } : rest;
      return { metadata: Object.keys(next).length ? { ...metadata, jupyter: next } : metadata };
    });
    this.scheduleSave();
  }

  clearOutputs(id?: string) {
    this.set((s) => ({ cells: s.cells.map((c) => (!id || c.id === id ? { ...c, outputs: [], previous: undefined, executionCount: c.type === "code" && !id ? null : c.executionCount } : c)) }));
    this.scheduleSave();
  }

  // ----- review of external (agent) changes ---------------------------------

  acceptChange(id: string) {
    this.set((s) => {
      const changes = { ...s.agentChanges };
      delete changes[id];
      return { agentChanges: changes };
    });
  }

  acceptAll() {
    this.set({ agentChanges: {}, removed: [] });
  }

  revertChange(id: string) {
    const change = this.state.agentChanges[id];
    if (!change) return;
    if (change.kind === "added") this.deleteCell(id);
    else this.edit(id, change.prevSource);
    this.acceptChange(id);
    this.scheduleSave();
  }

  restoreRemoved(id: string) {
    const r = this.state.removed.find((x) => x.id === id);
    if (!r) return;
    this.dismissRemoved(id);
    // Without the outputs of an edit that came before the cell was deleted.
    this.putBack(r.cell.source === r.source ? r.cell : { ...r.cell, source: r.source, outputs: [], executionCount: null, previous: undefined }, r.index);
  }

  dismissRemoved(id: string) {
    this.set((s) => ({ removed: s.removed.filter((x) => x.id !== id) }));
  }

  // ----- kernel -------------------------------------------------------------

  /** The kernel this notebook asks for (its kernelspec name). */
  get kernelName(): string | null {
    const spec = this.state.metadata.kernelspec as { name?: unknown } | undefined;
    return typeof spec?.name === "string" ? spec.name : null;
  }

  /** Language of the code cells. */
  get language(): string {
    const info = this.state.metadata.language_info as { name?: unknown } | undefined;
    const spec = this.state.metadata.kernelspec as { language?: unknown } | undefined;
    return String(this.state.kernelInfo?.language || info?.name || spec?.language || "python").toLowerCase();
  }

  /** Start the kernel if it isn't running. Resolves true when it is ready. */
  ensureKernel(): Promise<boolean> {
    const k = this.state.kernel;
    if (k === "idle" || k === "busy") return Promise.resolve(true);
    if (this.kernelStart) return this.unwanted ? this.kernelStart.then(() => this.ensureKernel()) : this.kernelStart;
    this.resumeKernel = this.unwanted = false;
    const checkWanted = () => {
      if (this.unwanted) throw new HostError("The kernel was shut down.", "STOPPED");
    };
    this.kernelStart = (async () => {
      this.set({ kernel: "starting", kernelError: null });
      try {
        await ensureJupyterServer();
        checkWanted();
        const info = await rpc<KernelInfo>("start", { key: this.path, kernel: this.kernelName });
        checkWanted();
        this.set((s) => ({ kernel: s.kernel === "busy" ? "busy" : "idle", kernelInfo: info }));
        void refreshRunningKernels();
        return true;
      } catch (err) {
        const code = err instanceof HostError ? err.code : undefined;
        // Stopped on purpose while the kernel was starting: that's not an error.
        if (code === "STOPPED" || code === "NO_SERVER") this.set({ kernel: "off" });
        else this.set({ kernel: code === "NO_IPYKERNEL" || code === "NO_PYTHON" ? "missing" : "error", kernelError: errorMessage(err) });
        reportServerFailure(err);
        return false;
      } finally {
        this.kernelStart = null;
      }
    })();
    return this.kernelStart;
  }

  /** Run this notebook with another kernel of the server. */
  async setKernel(name: string) {
    const spec = jupyterServerStore.get().info?.kernelspecs.find((k) => k.name === name);
    if (!spec) return;
    if (this.kernelName !== name) {
      const metadata: Record<string, unknown> = { ...this.state.metadata, kernelspec: { display_name: spec.display_name, language: spec.language, name } };
      const info = metadata.language_info as { name?: string } | undefined;
      if (info?.name?.toLowerCase() !== spec.language.toLowerCase()) metadata.language_info = { name: spec.language };
      this.set({ metadata });
      this.scheduleSave();
    }
    await this.kernelStart; // one start at a time
    this.set({ kernel: "off", kernelNotice: null, kernelInfo: null });
    await this.ensureKernel();
  }

  dismissNotice() {
    this.set({ kernelNotice: null });
  }

  async shutdownKernel() {
    this.resumeKernel = false;
    this.unwanted = !!this.kernelStart;
    this.set({ kernel: "off", kernelError: null, kernelNotice: null });
    this.finishAll();
    if (hostRunning()) await rpc("shutdown", { key: this.path }).catch(() => undefined);
    await refreshRunningKernels();
  }

  /** Run cells in order; resolves when all of them finished. */
  async run(ids: string[]): Promise<void> {
    const cells = this.state.cells.filter((c) => ids.includes(c.id));
    const code = cells.filter((c) => c.type === "code" && c.source.trim());
    // Markdown/raw cells have nothing to run; empty code cells just reset.
    for (const c of cells) if (c.type === "code" && !c.source.trim()) this.patchCell(c.id, { outputs: [], executionCount: null });
    if (!code.length) return;
    if (!(await this.ensureKernel())) return;
    const done = code.map((c) => new Promise<void>((res) => this.waiters.set(c.id, [...(this.waiters.get(c.id) ?? []), res])));
    this.set((s) => {
      const run = { ...s.run };
      const ranSource = { ...s.ranSource };
      for (const c of code) {
        run[c.id] = "queued";
        ranSource[c.id] = c.source;
      }
      return { run, ranSource };
    });
    for (const c of code) {
      try {
        await rpc("execute", { key: this.path, cell: c.id, code: c.source });
      } catch (err) {
        this.finishCell(c.id);
        this.set({ kernelError: errorMessage(err) });
      }
    }
    await Promise.all(done);
  }

  runAll() {
    return this.run(this.state.cells.map((c) => c.id));
  }

  runFrom(id: string, direction: "above" | "below") {
    const cells = this.state.cells;
    const i = cells.findIndex((c) => c.id === id);
    return this.run((direction === "above" ? cells.slice(0, i) : cells.slice(i)).map((c) => c.id));
  }

  async interrupt() {
    try {
      await rpc("interrupt", { key: this.path });
    } catch {
      /* not running */
    }
  }

  async restart(thenRunAll = false) {
    this.set({ kernelNotice: null, kernelError: null });
    const running = this.state.kernel === "idle" || this.state.kernel === "busy";
    if (!running) {
      if (this.state.kernel !== "starting") this.set({ kernel: "off" });
      if (!(await this.ensureKernel())) return;
    } else {
      try {
        await rpc("restart", { key: this.path });
      } catch (err) {
        this.set({ kernelError: errorMessage(err) });
        return;
      }
    }
    if (thenRunAll) await this.runAll();
  }

  /** For buttons: asks first if the kernel has variables to lose. */
  async askRestart() {
    const { kernel, ranSource } = this.state;
    const used = (kernel === "idle" || kernel === "busy") && Object.keys(ranSource).length > 0;
    if (used && !(await confirmDialog("Restart the kernel?", `The variables of ${basename(this.path)} will be lost. Code and outputs stay.`, "Restart"))) return;
    await this.restart();
  }

  private finishCell(id: string) {
    const started = this.startedAt.get(id);
    this.startedAt.delete(id);
    this.clearOnNext.delete(id);
    if (started) this.patchCell(id, { previous: undefined });
    this.set((s) => {
      const run = { ...s.run };
      delete run[id];
      return { run, ...(started ? { durations: { ...s.durations, [id]: Date.now() - started } } : {}) };
    });
    const ws = this.waiters.get(id);
    this.waiters.delete(id);
    ws?.forEach((w) => w());
  }

  onKernelEvent(ev: Record<string, unknown>) {
    const cell = typeof ev.cell === "string" ? ev.cell : null;
    switch (ev.event) {
      case "status": {
        const st = ev.state as string;
        if (this.state.kernel === "off" && !this.kernelStart) break; // shut down meanwhile
        if (st === "dead") {
          this.set({
            kernel: "dead",
            kernelError: ev.reason === "ended" ? KERNEL_ENDED : "The kernel stopped and could not be reached again. Running a cell starts a new one.",
          });
        } else if (this.kernelStart) {
          // Still starting: `start` reports when it is ready to use.
          if (st === "busy") this.set({ kernel: "busy" });
        } else this.set({ kernel: st as KernelState });
        break;
      }
      case "kernel_restarted":
        this.set({
          kernelNotice:
            ev.reason === "outside"
              ? "The kernel was restarted outside this window, so its variables are gone. Run the cells again."
              : "The kernel crashed and was restarted, so its variables are gone. Run the cells again. This often means the code ran out of memory.",
        });
        break;
      case "started":
        if (!cell) break;
        this.startedAt.set(cell, Date.now());
        this.set((s) => ({ run: { ...s.run, [cell]: "running" } }));
        this.patchCell(cell, (c) => ({
          outputs: [],
          executionCount: (ev.execution_count as number) ?? null,
          previous: c.outputs.length ? { outputs: c.outputs, source: c.source } : c.previous,
        }));
        break;
      case "output": {
        if (!cell) break;
        const out = parseOutput(ev.output as Record<string, unknown>);
        if (!out) break;
        if (ev.display_id) this.displays.set(String(ev.display_id), cell);
        const reset = this.clearOnNext.delete(cell);
        this.patchCell(cell, (c) => ({ outputs: appendOutput(reset ? [] : c.outputs, keepUnchanged([out], c)[0]) }));
        this.afterOutput(cell);
        break;
      }
      case "update_display": {
        const target = (typeof ev.cell === "string" && ev.cell) || this.displays.get(String(ev.display_id));
        const out = parseOutput(ev.output as Record<string, unknown>);
        if (!target || !out || out.output_type !== "display_data") break;
        // Replace the latest display output of that cell.
        this.patchCell(target, (c) => {
          const outputs = [...c.outputs];
          for (let i = outputs.length - 1; i >= 0; i--) {
            const o = outputs[i];
            if (o.output_type === "display_data") {
              outputs[i] = out;
              break;
            }
          }
          return { outputs };
        });
        this.afterOutput(target);
        break;
      }
      case "clear":
        if (!cell) break;
        if (ev.wait) this.clearOnNext.add(cell);
        else this.patchCell(cell, { outputs: [], previous: undefined });
        break;
      case "reply":
        if (cell && typeof ev.execution_count === "number") this.patchCell(cell, { executionCount: ev.execution_count });
        break;
      case "done":
        if (!cell) break;
        this.finishCell(cell);
        this.scheduleSave(1200);
        break;
    }
  }

  private afterOutput(cellId: string) {
    const c = this.state.cells.find((x) => x.id === cellId);
    if (c) vizOnCellOutput(this.path, cellId, specsFromOutputs(c.outputs));
  }

  private finishAll() {
    for (const id of Object.keys(this.state.run)) this.finishCell(id);
  }

  /** The server stopped or another one takes over: the kernel is gone. */
  onServerStopped() {
    const k = this.state.kernel;
    if (k !== "off" && k !== "missing" && k !== "error") this.resumeKernel = true;
    this.finishAll();
    if (k !== "missing") this.set({ kernel: "off", kernelError: null, kernelNotice: null, kernelInfo: null });
  }

  onServerStarted() {
    const k = this.state.kernel;
    if (this.resumeKernel || k === "error" || k === "missing") void this.ensureKernel();
  }

  /** What Claude Code calls a cell: its id in the file, or its position if it has none. */
  cellName(cell: JCell): string {
    return cell.fileId === null ? `cell-${this.state.cells.indexOf(cell)}` : (cell.fileId ?? cell.id);
  }

  /** The cell Claude means, by its name or its number (from 1). */
  findCell(name: string): JCell | undefined {
    const { cells } = this.state;
    return cells.find((c) => this.cellName(c) === name) ?? cells.find((c) => c.id === name) ?? cells[Number(name) - 1] ?? cells[Number(/^cell-(\d+)$/.exec(name)?.[1])];
  }

  /** Cell status for the UI and for Claude. */
  cellStatus(id: string): "queued" | "running" | "edited" | "error" | "ok" | "idle" {
    const s = this.state;
    if (s.run[id]) return s.run[id];
    const c = s.cells.find((x) => x.id === id);
    if (!c || c.type !== "code") return "idle";
    if (isEdited(c, s.ranSource[id])) return "edited";
    if (c.outputs.some((o) => o.output_type === "error")) return "error";
    return c.executionCount != null ? "ok" : "idle";
  }

  async close() {
    if (this.closed) return;
    await this.flush().catch(() => undefined);
    this.closed = true;
    window.clearTimeout(this.saveTimer);
    for (const id of [...this.waiters.keys()]) this.finishCell(id);
    if (hostRunning()) void rpc("shutdown", { key: this.path }).catch(() => undefined);
  }

  /** The file was renamed or moved: the notebook keeps its kernel. */
  renamed(path: string) {
    const from = this.path;
    this.path = path;
    if (hostRunning()) void rpc("rename", { key: from, new_key: path }).catch(() => undefined);
  }
}

/** The code changed since it last ran. */
export function isEdited(cell: JCell, ranSource: string | undefined): boolean {
  return (ranSource !== undefined && ranSource !== cell.source) || (!!cell.previous && cell.previous.source !== cell.source);
}

/** Consecutive stream chunks of the same name merge (as Jupyter does). */
function appendOutput(outputs: JOutput[], out: JOutput): JOutput[] {
  const last = outputs[outputs.length - 1];
  if (out.output_type === "stream" && last?.output_type === "stream" && last.name === out.name) {
    return [...outputs.slice(0, -1), { ...last, text: overwriteLines(last.text + out.text) }];
  }
  if (out.output_type === "stream") return [...outputs, { ...out, text: overwriteLines(out.text) }];
  return [...outputs, out];
}

const sessions = new Map<string, JupyterSession>();
/** Paths of the open notebooks (the sessions have their own stores). */
export const jupyterSessionsStore = createStore<{ open: string[] }>({ open: [] });
const sessionsChanged = () => jupyterSessionsStore.set({ open: [...sessions.keys()] });

export function getJupyterSession(path: string): JupyterSession {
  let s = sessions.get(path);
  if (!s) {
    s = new JupyterSession(path);
    sessions.set(path, s);
    queueMicrotask(sessionsChanged); // may be called while rendering
  }
  return s;
}

listenToHost({
  onEvent(ev) {
    if (ev.key) sessions.get(ev.key)?.onKernelEvent(ev);
  },
});
serverHooks.stopped = () => sessions.forEach((s) => s.onServerStopped());
serverHooks.started = () => sessions.forEach((s) => s.onServerStarted());

/** Install ipykernel into the project's environment and start the waiting kernels. */
export async function installIpykernel() {
  await setUpPython(["ipykernel"]);
}

// ipykernel was installed (here, in the terminal or by Claude): start what waited for it.
let hadIpykernel = false;
projectStore.subscribe(() => {
  const has = !!projectStore.get().env?.ipykernelVersion;
  if (has === hadIpykernel) return;
  hadIpykernel = has;
  if (has) for (const s of sessions.values()) if (s.state.kernel === "missing") void s.ensureKernel();
});

export function peekJupyterSession(path: string): JupyterSession | undefined {
  return sessions.get(path);
}

export function allJupyterSessions(): JupyterSession[] {
  return [...sessions.values()];
}

export function closeJupyterSession(path: string) {
  const s = sessions.get(path);
  if (!s) return;
  sessions.delete(path);
  void s.close();
  sessionsChanged();
}

/** Close every notebook and the project's server. */
export function closeAllJupyterSessions() {
  for (const path of [...sessions.keys()]) closeJupyterSession(path);
  resetJupyterServer();
}

/** Keep the sessions of notebooks that are renamed or moved. Call it before the
 *  editor tabs change, or their sessions would be closed. */
export function jupyterOnPathRenamed(from: string, to: string) {
  for (const [path, session] of [...sessions]) {
    const next = rebase(path, from, to);
    if (!next) continue;
    sessions.delete(path);
    sessions.set(next, session);
    session.renamed(next);
  }
  sessionsChanged();
}

export async function flushAllJupyter() {
  await Promise.all([...sessions.values()].map((s) => s.flush().catch(() => undefined)));
}

export function jupyterHasPendingSaves() {
  return [...sessions.values()].some((s) => s.hasPendingSave);
}

export function jupyterOnDiskChange(paths: string[]) {
  for (const s of sessions.values()) if (paths.some((p) => isInside(p, s.path))) void s.onDiskChange();
}

// Close a notebook's session (and kernel) when its tab goes away.
editorStore.subscribe(() => {
  const open = new Set(editorStore.get().tabs.filter((t) => t.isJupyter).map((t) => t.path));
  for (const path of [...sessions.keys()]) if (!open.has(path)) closeJupyterSession(path);
});

/** A summary of a notebook for Claude: cells, status and outputs. */
export function describeJupyter(session: JupyterSession, opts: { outputs?: boolean } = {}): string {
  const s = session.state;
  const lines: string[] = [
    `Jupyter notebook ${session.path}`,
    `Kernel: ${s.kernel}${s.kernelInfo ? ` (${s.kernelInfo.display_name}, ${s.kernelInfo.language} ${s.kernelInfo.version})` : ""}${s.kernelError ? ` — ${s.kernelError}` : ""}`,
    `${s.cells.length} cells:`,
  ];
  s.cells.forEach((c, i) => {
    const status = session.cellStatus(c.id);
    const count = c.type === "code" ? ` [${c.executionCount ?? " "}]` : "";
    lines.push(`--- cell ${i + 1} id=${session.cellName(c)} ${c.type}${count} ${c.type === "code" ? status : ""}`.trimEnd());
    lines.push(c.source.length > 1500 ? c.source.slice(0, 1500) + "\n… (truncated)" : c.source);
    if (opts.outputs !== false && c.outputs.length) {
      lines.push("output:");
      for (const o of c.outputs.slice(0, 6)) lines.push(outputText(o, 1200));
    }
  });
  return lines.join("\n");
}
