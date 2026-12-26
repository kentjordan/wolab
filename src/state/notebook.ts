// Native marimo notebook sessions. Each open notebook gets a session that drives
// marimo's kernel through the host API (proxied by Rust): it mirrors the
// document (cells, order), executions, outputs and console from the event
// stream, sends edits/runs, and records external edits (e.g. by Claude Code)
// so the UI can show them live as diffs.
import { CellIds } from "../lib/cellIds";
import type { CellText } from "../lib/cellMatch";
import { REWRITE_TIME } from "../lib/fileKinds";
import { Channel, errorMessage, ipc, type Author, type MarimoStreamEvent } from "../lib/ipc";
import { isInside, relative } from "../lib/paths";
import { createStore, type Store } from "../lib/store";
import { extractPlotlyFigure, vizFromMarimoElement, vizFromMimeOutput, type VizSpec } from "../lib/viz";
import { currentAuthor, nameAuthor } from "./agentActivity";
import { editorStore } from "./editor";
import { ensureServer, kernelChanged, marimoStore } from "./marimo";
import { projectStore } from "./project";
import { notify, notifyDeleted } from "./ui";
import { hasLiveViz, vizOnCellOutput } from "./viz";

export interface NbCellConfig {
  hide_code?: boolean;
  disabled?: boolean;
  column?: number | null;
  expand_output?: boolean;
}

export interface NbCell {
  id: string;
  code: string;
  name: string;
  config: NbCellConfig;
  etag?: string;
  codeFingerprint?: string | null;
}

/** Another cell an error or skipped run refers to. */
export interface NbRelated {
  cell_id: string;
  message: string;
}

export interface NbError {
  kind?: string;
  name?: string | null;
  message?: string;
  traceback?: { mimetype: string; data: string } | null;
  related?: NbRelated[];
}

export interface NbExecution {
  id: string;
  cellId: string | null;
  /** The kernel it ran in. */
  runtimeId: string | null;
  codeFingerprint?: string | null;
  createdAt?: number;
  status: "queued" | "running" | "completed";
  startedAt?: number;
  completedAt?: number;
  outcome?: {
    kind: "succeeded" | "failed" | "cancelled" | "skipped" | string;
    error?: NbError;
    /** Why a run was skipped: "upstream-failed", "upstream-stopped", ... */
    reason?: string;
    message?: string;
    related?: NbRelated[];
  };
}

export interface NbMedia {
  mimetype: string;
  data: unknown;
}

export interface NbConsole {
  id: string;
  executionId: string;
  seq: number;
  stream?: "stdout" | "stderr" | "stdin" | string;
  text?: string;
  media?: NbMedia;
}

export interface AgentChange {
  kind: "changed" | "added";
  prevCode: string;
  at: number;
  by: Author;
}

export type CellStatus = "idle" | "queued" | "running" | "stale" | "error" | "cancelled" | "edited";

export interface NotebookState {
  path: string;
  status: "connecting" | "ready" | "error" | "stopped" | "closed";
  error: string | null;
  notebookId: string | null;
  /** The kernel that runs, or the last one. */
  runtimeId: string | null;
  runtimeStatus: string | null;
  /** Why the kernel stopped by itself or could not start. */
  kernelError: string | null;
  order: string[];
  orderEtag: string | null;
  saved: boolean;
  cells: Record<string, NbCell>;
  executions: Record<string, NbExecution>;
  /** cellId -> newest execution id */
  latestExec: Record<string, string>;
  /** cellId -> execution whose output is displayed (last finished one) */
  shownExec: Record<string, string>;
  outputs: Record<string, NbMedia>;
  consoles: Record<string, NbConsole[]>;
  analysis: Record<string, { defs: string[]; refs: string[] }>;
  variables: Record<string, { preview: string | null; type: string | null }>;
  /** Local edits not yet sent to the kernel. */
  local: Record<string, string>;
  agentChanges: Record<string, AgentChange>;
  /** Cells deleted elsewhere: their code before anyone else changed it, and at the end. */
  removed: { id: string; code: string; last: string; index: number; at: number; by: Author }[];
  running: boolean;
}

/** marimo keeps a notebook's setup cell (`with app.setup:`) at the top. */
export const SETUP_CELL = "setup";

const API = (id: string) => `/notebooks/${encodeURIComponent(id)}`;

/** How long a kernel may take to start; the packages it needs can be large. */
const START_TIME = 180_000;

const wait = (ms: number) => new Promise((r) => window.setTimeout(r, ms));

/** `record` with `key` set to `value`, or without it if there is none. */
function put<T>(record: Record<string, T>, key: string, value: T | undefined): Record<string, T> {
  const { [key]: _, ...rest } = record;
  return value === undefined ? rest : { ...rest, [key]: value };
}

const cellText = (id: string, cell: { code?: string; name?: string } | undefined): CellText => ({
  id,
  // Only one cell can be the setup cell.
  type: cell?.name === SETUP_CELL ? SETUP_CELL : "code",
  source: cell?.code ?? "",
});

function asTime(v: unknown): number | undefined {
  if (typeof v === "number") return v < 1e12 ? v * 1000 : v;
  if (typeof v === "string") {
    const t = Date.parse(v);
    return Number.isNaN(t) ? undefined : t;
  }
  return undefined;
}

/** Events that wait until it is clear which cell is which. */
interface HeldEvents {
  events: { event: string; data: any }[];
  why:
    | { kind: "snapshot" } // the server sends the whole notebook
    | { kind: "kernel"; id: string } // it starts this kernel
    | { kind: "file" } // it reads the file again, as asked
    | { kind: "change" }; // someone else changed the notebook
}

interface CellMove {
  id: string;
  /** The cell's position afterwards. */
  index: number;
}

function moved(order: string[], { id, index }: CellMove): string[] {
  if (!order.includes(id)) return order;
  const next = order.filter((x) => x !== id);
  next.splice(index, 0, id);
  return next;
}

/** What came of running cells. */
export type RunResult = "done" | "running" | "failed";

export class NotebookSession {
  readonly store: Store<NotebookState>;
  private sub: number | null = null;
  private cursor: string | null = null;
  private disposed = false;
  private ids = new CellIds();
  private held: HeldEvents | null = null;
  /** This user's edits that the server has, but the file does not: what the file said before, and the new text. */
  private unsaved = new Map<string, { was: string; code: string }>();
  /** The file as last seen while no kernel was running. */
  private fileText: string | null = null;
  private ourKeys = new Set<string>();
  private editTimers = new Map<string, number>();
  private flushes = new Map<string, Promise<void>>();
  /** Cell moves on their way to the server, one after the other. */
  private moves: Promise<void> = Promise.resolve();
  private movesToSend: CellMove[] = [];
  private saveTimer: number | undefined;
  private reconnectTimer: number | undefined;
  private generation = -1;
  private freshRuntime = false;
  /** Executions the server has forgotten, but whose output is still shown. */
  private outdated = new Set<string>();
  /** Where events go: usually the store, but a copy of it for a notebook that the server sends once more. */
  private doc: Store<NotebookState>;

  constructor(readonly path: string) {
    this.store = createStore<NotebookState>({
      path,
      status: "connecting",
      error: null,
      notebookId: null,
      runtimeId: null,
      runtimeStatus: null,
      kernelError: null,
      order: [],
      orderEtag: null,
      saved: true,
      cells: {},
      executions: {},
      latestExec: {},
      shownExec: {},
      outputs: {},
      consoles: {},
      analysis: {},
      variables: {},
      local: {},
      agentChanges: {},
      removed: [],
      running: false,
    });
    this.doc = this.store;
  }

  get state() {
    return this.store.get();
  }

  // -------------------------------------------------------------------------
  // Connection
  // -------------------------------------------------------------------------

  async connect() {
    if (this.disposed) return;
    this.store.set({ status: "connecting", error: null });
    this.cursor = null;
    this.hold({ kind: "snapshot" });
    try {
      const info = await ensureServer();
      if (!info) throw new Error(marimoStore.get().error ?? "The marimo server is not running");
      this.generation = info.generation;
      const root = projectStore.get().root ?? "";
      const rel = relative(root, this.path);
      let entry = (await ipc.marimoCatalog()).find((n) => n.path === rel || n.path === this.path);
      if (!entry) {
        // Freshly created files can take a moment to appear in the catalog.
        await new Promise((r) => setTimeout(r, 800));
        entry = (await ipc.marimoCatalog()).find((n) => n.path === rel || n.path === this.path);
      }
      if (!entry) throw new Error(`marimo does not list ${rel} as a notebook`);
      const notebookId = entry.id;
      this.store.set({ notebookId });
      const rt = await this.api("PUT", `${API(notebookId)}/runtime`, {});
      this.freshRuntime = rt.status === 202;
      await this.subscribe();
    } catch (err) {
      this.store.set({ status: "error", error: errorMessage(err) });
    }
  }

  private async subscribe() {
    const id = this.state.notebookId;
    if (!id || this.disposed) return;
    if (!this.cursor) this.hold({ kind: "snapshot" }); // it starts with the whole notebook
    const channel = new Channel<MarimoStreamEvent>();
    channel.onmessage = (msg) => {
      if (msg.type === "event") this.onEvent(msg.event, msg.id, msg.data);
      else this.onClosed();
    };
    this.sub = await ipc.marimoEventsOpen(id, this.cursor, channel);
  }

  private onClosed() {
    this.sub = null;
    if (this.disposed) return;
    window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = window.setTimeout(() => {
      const { info, status } = marimoStore.get();
      if (status === "stopped") {
        // Stopped on purpose: wait until someone starts it again.
        this.store.set({ status: "stopped", running: false, runtimeStatus: null });
        return;
      }
      // Another server: it sends the notebook from the start.
      if (!info || info.generation !== this.generation) {
        void this.connect();
      } else {
        void this.subscribe().catch(() => this.onClosed());
      }
    }, 1000);
  }

  dispose() {
    this.disposed = true;
    window.clearTimeout(this.reconnectTimer);
    window.clearTimeout(this.saveTimer);
    if (this.sub != null) void ipc.marimoEventsClose(this.sub);
    this.store.set({ status: "closed" });
  }

  private async api<T = any>(method: string, path: string, body?: unknown) {
    const key = crypto.randomUUID();
    this.ourKeys.add(key);
    if (this.ourKeys.size > 400) this.ourKeys.delete(this.ourKeys.values().next().value as string);
    const res = await ipc.marimoApi<T>(method, path, body, key);
    if (res.status >= 400) {
      const b = res.body as { detail?: string; title?: string } | string;
      const detail = typeof b === "string" ? b : (b?.detail ?? b?.title ?? `HTTP ${res.status}`);
      throw Object.assign(new Error(detail), { status: res.status, body: res.body });
    }
    return res;
  }

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------

  private onEvent(event: string, id: string | null, data: any) {
    if (id) this.cursor = id;
    if (event === "reset") return this.hold({ kind: "snapshot" });
    if (event === "ready") this.cursor = data?.cursor ?? data?.ready?.cursor ?? this.cursor;
    if (!this.held && this.fromElsewhere(data) && (event === "cell" || event === "cell.removed")) this.hold({ kind: "change" }, REWRITE_TIME);
    if (!this.held) {
      this.apply(event, data, false);
      if (event === "runtime") this.holdWhileStarting();
      return;
    }
    const { events, why } = this.held;
    const runtime = event === "runtime" ? (data.runtime ?? data) : null;
    if (why.kind === "kernel" && runtime?.id === why.id && runtime.state?.status === "starting") return this.onRuntime(runtime); // its progress
    events.push({ event, data });
    if (why.kind === "snapshot") {
      if (event === "ready") this.release();
    } else if (why.kind === "kernel") {
      if ((runtime ?? (event === "runtime.removed" && data))?.id === why.id) this.release();
    } else if (why.kind === "change" && event === "document") {
      // The change is complete. But if most of the cells are gone, the file is probably being written.
      const now = this.state.order.length;
      const left = this.sentCells(this.held)?.length ?? now;
      if (left * 2 > now || now < 3) this.release();
    }
  }

  /** Whether an event doesn't come from a request of this session. */
  private fromElsewhere(data: any): boolean {
    return !(data?.request_id && this.ourKeys.has(data.request_id));
  }

  /** From now on, events wait until `release`, for `ms` at most. */
  private hold(why: HeldEvents["why"], ms?: number) {
    const held: HeldEvents = { events: [], why };
    this.held = held;
    if (ms) window.setTimeout(() => this.held === held && this.release(), ms);
  }

  /** A kernel that starts can read the file again, and then the cells get other ids. */
  private holdWhileStarting() {
    const { runtimeId: id, runtimeStatus } = this.state;
    if (id && runtimeStatus === "starting") this.hold({ kind: "kernel", id });
  }

  /** The cells the server has now, with its own ids; null if they are the same as before. */
  private sentCells({ events, why }: HeldEvents): CellText[] | null {
    const { order, cells } = this.state;
    const sent = new Map<string, CellText>();
    if (why.kind !== "snapshot") for (const id of order) sent.set(this.ids.theirs(id), cellText(this.ids.theirs(id), cells[id]));
    let sentOrder = [...sent.keys()];
    let changed = why.kind === "snapshot";
    for (const { event, data } of events) {
      if (event === "document") sentOrder = (data.document ?? data).order ?? sentOrder;
      else if (event === "cell") {
        const cell = data.cell ?? data;
        sent.set(cell.id, cellText(cell.id, cell));
        if (!sentOrder.includes(cell.id)) sentOrder = [...sentOrder, cell.id];
        changed = true;
      } else if (event === "cell.removed") {
        sent.delete(data.id);
        sentOrder = sentOrder.filter((id) => id !== data.id);
        changed = true;
      }
    }
    return changed ? sentOrder.flatMap((id) => sent.get(id) ?? []) : null;
  }

  /** Carries on with the events held back, now that it is clear which cell is which. */
  private release() {
    if (!this.held) return;
    const started = Date.now();
    const { events, why } = this.held;
    const sent = this.sentCells(this.held);
    this.held = null;
    const whole = why.kind === "snapshot";
    const { order, cells } = this.state;
    if (sent) {
      this.ids.match(
        order.map((id) => cellText(id, cells[id])),
        sent,
      );
    }
    if (whole) {
      const nothing: Partial<NotebookState> = { order: [], cells: {}, executions: {}, latestExec: {}, shownExec: {}, outputs: {}, consoles: {}, analysis: {}, variables: {}, running: false };
      this.doc = createStore<NotebookState>({ ...this.state, ...nothing });
    } else if (sent) {
      for (const id of order) if (!this.ids.has(id)) this.onCellRemoved(id, true);
    }
    const exists = new Set(sent?.map((c) => c.id));
    const lastOrder = events.filter((e) => e.event === "document").pop();
    for (const e of events) {
      if (e.event === "document" && e !== lastOrder) continue;
      if (e.event === "cell.removed" || (e.event === "cell" && !exists.has((e.data.cell ?? e.data).id))) continue;
      this.apply(e.event, e.data, !whole && (why.kind === "file" || this.fromElsewhere(e.data)));
    }
    if (whole) this.takeOver();
    void nameAuthor(this.store, this.path, started);
    this.holdWhileStarting();
    if (whole && this.freshRuntime) {
      this.freshRuntime = false;
      void this.runAll();
    }
  }

  /** Resolves once it is clear which cell is which, so that nothing happens to the wrong one. */
  private async steady() {
    while (this.held && !this.disposed && this.state.status !== "error" && this.state.status !== "stopped") await wait(30);
  }

  private apply(event: string, data: any, external: boolean) {
    switch (event) {
      case "document":
        return this.onDocument(data.document ?? data);
      case "cell":
        return this.onCell(data.cell ?? data, external);
      case "cell.removed":
        return this.onCellRemoved(this.ids.ours(data.id), external);
      case "analysis":
        return this.onAnalysis(data.analysis ?? data);
      case "runtime":
        return this.onRuntime(data.runtime ?? data);
      case "run": {
        const run = data.run ?? data;
        this.doc.set({ running: run?.state?.status === "queued" || run?.state?.status === "running" });
        return;
      }
      case "execution":
        return this.onExecution(data.execution ?? data);
      case "execution.removed":
        return this.onExecutionRemoved(data.id);
      case "output":
        return this.onOutput(data.output ?? data);
      case "console":
        return this.onConsole(data.console ?? data);
      case "variable": {
        const v = data.variable ?? data;
        if (v?.name) this.doc.set((s) => ({ variables: { ...s.variables, [v.name]: { preview: v.preview ?? null, type: v.type ?? null } } }));
        return;
      }
      case "variable.removed":
        this.doc.set((s) => {
          const variables = { ...s.variables };
          delete variables[data.id];
          return { variables };
        });
        return;
      default:
        return;
    }
  }

  private onRuntime({ id, state }: any) {
    const failed = state?.outcome?.kind === "failed";
    this.doc.set({
      runtimeId: id ?? null,
      runtimeStatus: state?.status ?? null,
      kernelError: failed ? (state.outcome.message ?? "The kernel stopped unexpectedly.") : null,
      ...(state?.status === "ended" ? { running: false } : {}),
    });
    const { notebookId } = this.state;
    if (notebookId) kernelChanged({ id: notebookId, path: this.path, runtime: state?.status ?? null });
  }

  /** Puts the notebook the server has sent on screen, in one step. */
  private takeOver() {
    const shown = this.state;
    const next = this.doc.get();
    this.doc = this.store;
    const patch: NotebookState = { ...next, status: "ready", error: null, local: {}, agentChanges: {}, removed: shown.removed };
    for (const id of next.order) {
      if (shown.order.length) {
        const { mark, local } = this.changedElsewhere(id, shown.cells[id]?.code, next.cells[id]?.code ?? "");
        if (mark) patch.agentChanges[id] = mark;
        if (local !== undefined) patch.local[id] = local;
      }
      // Until a cell has run again, its last output stays.
      const last = shown.shownExec[id];
      if (!last || next.shownExec[id]) continue;
      this.outdated.add(last);
      patch.shownExec = { ...patch.shownExec, [id]: last };
      patch.executions = { ...patch.executions, [last]: shown.executions[last] };
      if (shown.outputs[last]) patch.outputs = { ...patch.outputs, [last]: shown.outputs[last] };
      if (shown.consoles[last]) patch.consoles = { ...patch.consoles, [last]: shown.consoles[last] };
    }
    for (const id of shown.order) {
      if (next.cells[id]) continue;
      patch.removed = [...patch.removed, ...removedCell(shown, id)];
      this.unsaved.delete(id);
    }
    this.store.set(patch);
    for (const id of next.order) this.emitViz(id);
    for (const id of Object.keys(patch.local)) void this.flushCell(id);
  }

  /** Someone else gave a cell the text `code`: how it is marked now, and what this user has still to add to it. */
  private changedElsewhere(id: string, before: string | undefined, code: string): { mark?: AgentChange; local?: string } {
    const { agentChanges, local } = this.state;
    const mark = agentChanges[id];
    if (before === code) return { mark, local: local[id] };
    const mine = this.unsaved.get(id);
    this.unsaved.delete(id);
    // It is only the file that doesn't have this user's last edit yet.
    if (mine?.was === code) return { mark, local: local[id] ?? mine.code };
    // Otherwise the file wins over an edit of the same cell.
    const kind = mark?.kind ?? (before === undefined ? "added" : "changed");
    const prevCode = mark?.prevCode ?? before ?? "";
    return kind === "changed" && prevCode === code ? {} : { mark: { kind, prevCode, at: Date.now(), by: currentAuthor() } };
  }

  private onDocument(doc: any) {
    if (!doc) return;
    const order: string[] = Array.isArray(doc.order) ? doc.order.map((id: string) => this.ids.ours(id)) : this.doc.get().order;
    this.doc.set({ order: this.movesToSend.reduce(moved, order), orderEtag: doc.order_etag ?? this.doc.get().orderEtag, saved: !doc.etag || doc.etag === doc.saved_etag });
  }

  private onCell(c: any, external: boolean) {
    if (!c?.id) return;
    const id = this.ids.ours(c.id);
    const now = this.doc.get();
    const cell: NbCell = {
      id,
      code: c.code ?? "",
      name: c.name ?? "_",
      config: c.config ?? {},
      etag: c.etag,
      codeFingerprint: c.code_fingerprint ?? null,
    };
    const patch: Partial<NotebookState> = { cells: { ...now.cells, [id]: cell } };
    if (!now.order.includes(id)) patch.order = [...now.order, id];
    const before = now.cells[id]?.code;
    const back = external && before === undefined ? now.removed.find((r) => r.last === cell.code) : undefined;
    if (back) {
      patch.removed = now.removed.filter((r) => r !== back);
      if (back.code !== cell.code) patch.agentChanges = put(now.agentChanges, id, { kind: "changed", prevCode: back.code, at: Date.now(), by: back.by });
    } else if (external && before !== cell.code) {
      const { mark, local } = this.changedElsewhere(id, before, cell.code);
      patch.agentChanges = put(now.agentChanges, id, mark);
      patch.local = put(now.local, id, local);
      window.clearTimeout(this.editTimers.get(id));
      if (local !== undefined) this.editTimers.set(id, window.setTimeout(() => void this.flushCell(id), 0));
    }
    this.doc.set(patch);
  }

  private onCellRemoved(id: string, external: boolean) {
    window.clearTimeout(this.editTimers.get(id));
    this.unsaved.delete(id);
    this.doc.set((s) => ({
      ...[s.latestExec[id], s.shownExec[id]].reduce(withoutExecution, s),
      cells: put(s.cells, id, undefined),
      latestExec: put(s.latestExec, id, undefined),
      shownExec: put(s.shownExec, id, undefined),
      agentChanges: put(s.agentChanges, id, undefined),
      local: put(s.local, id, undefined),
      removed: external ? [...s.removed, ...removedCell(s, id)] : s.removed,
      order: s.order.filter((x) => x !== id),
    }));
  }

  private onAnalysis(a: any) {
    const cells = a?.cells;
    if (!cells || typeof cells !== "object") return;
    const analysis: NotebookState["analysis"] = {};
    for (const [id, info] of Object.entries<any>(cells)) analysis[this.ids.ours(id)] = { defs: info?.defs ?? [], refs: info?.refs ?? [] };
    this.doc.set({ analysis });
  }

  private onExecution(e: any) {
    if (!e?.id) return;
    const prev = this.doc.get().executions[e.id];
    const st = e.state ?? {};
    const exec: NbExecution = {
      id: e.id,
      cellId: e.cell_id == null ? null : this.ids.ours(e.cell_id),
      runtimeId: e.runtime_id ?? prev?.runtimeId ?? null,
      codeFingerprint: e.code_fingerprint ?? prev?.codeFingerprint ?? null,
      createdAt: asTime(e.created_at) ?? prev?.createdAt ?? Date.now(),
      status: st.status ?? "queued",
      startedAt: asTime(st.started_at) ?? prev?.startedAt,
      completedAt: asTime(st.completed_at) ?? (st.status === "completed" ? Date.now() : undefined),
      outcome: st.outcome && this.outcome(st.outcome),
    };
    this.doc.set((s) => {
      const executions = { ...s.executions, [exec.id]: exec };
      const patch: Partial<NotebookState> = { executions };
      if (exec.cellId) {
        const current = s.latestExec[exec.cellId] ? s.executions[s.latestExec[exec.cellId]] : undefined;
        if (!current || current.id === exec.id || (exec.createdAt ?? 0) >= (current.createdAt ?? 0)) {
          patch.latestExec = { ...s.latestExec, [exec.cellId]: exec.id };
        }
        if (exec.status === "completed") {
          const last = s.shownExec[exec.cellId];
          patch.shownExec = { ...s.shownExec, [exec.cellId]: exec.id };
          if (last !== exec.id && this.outdated.delete(last)) Object.assign(patch, withoutExecution({ ...s, executions }, last));
        }
      }
      return patch;
    });
    if (exec.cellId && exec.status === "completed") this.emitViz(exec.cellId);
  }

  /** With our ids of the cells it names. */
  private outcome(outcome: NonNullable<NbExecution["outcome"]>): NbExecution["outcome"] {
    const named = (cells: NbRelated[] | undefined) => cells?.map((c) => ({ ...c, cell_id: this.ids.ours(c.cell_id) }));
    const { error } = outcome;
    return {
      ...outcome,
      related: named(outcome.related),
      error: error && { ...error, related: named(error.related), traceback: error.traceback && this.traceback(error.traceback) },
    };
  }

  private traceback<T extends { data: unknown }>(media: T): T {
    return typeof media.data === "string" ? { ...media, data: this.ids.inTraceback(media.data) } : media;
  }

  private onExecutionRemoved(id: string) {
    this.doc.set((s) => {
      // After a restart of the kernel, the last output of a cell stays until the cell has run again.
      if (Object.values(s.shownExec).includes(id)) {
        this.outdated.add(id);
        return {};
      }
      return withoutExecution(s, id);
    });
  }

  private onOutput(o: any) {
    if (!o?.execution_id) return;
    const exec = this.doc.get().executions[o.execution_id];
    this.doc.set((s) => {
      const outputs = { ...s.outputs, [o.execution_id]: o.media as NbMedia };
      const patch: Partial<NotebookState> = { outputs };
      if (exec?.cellId) patch.shownExec = { ...s.shownExec, [exec.cellId]: o.execution_id };
      return patch;
    });
    if (exec?.cellId) this.emitViz(exec.cellId);
  }

  private onConsole(c: any) {
    if (!c?.execution_id) return;
    const content = c.content ?? {};
    const item: NbConsole = {
      id: c.id,
      executionId: c.execution_id,
      seq: c.seq ?? 0,
      stream: content.stream,
      text: content.kind === "text" ? this.ids.inTraceback(content.text ?? "") : undefined,
      media: content.kind === "media" && content.media ? this.traceback(content.media) : undefined,
    };
    this.doc.set((s) => {
      const list = (s.consoles[c.execution_id] ?? []).filter((x) => x.id !== item.id);
      list.push(item);
      list.sort((a, b) => a.seq - b.seq);
      return { consoles: { ...s.consoles, [c.execution_id]: list } };
    });
  }

  // -------------------------------------------------------------------------
  // Derived data
  // -------------------------------------------------------------------------

  /** The cell with this id or number (from 1). */
  findCell(name: string): string | undefined {
    const { order } = this.state;
    return order.includes(name) ? name : order[Number(name) - 1];
  }

  cellStatus(cellId: string): CellStatus {
    const s = this.state;
    if (s.local[cellId] !== undefined) return "edited";
    const exec = s.latestExec[cellId] ? s.executions[s.latestExec[cellId]] : undefined;
    if (exec?.status === "queued") return "queued";
    if (exec?.status === "running") return "running";
    const cell = s.cells[cellId];
    const shown = s.shownExec[cellId] ? s.executions[s.shownExec[cellId]] : exec;
    if (shown?.outcome?.kind === "failed") return "error";
    if (shown?.outcome?.kind === "cancelled") return "cancelled";
    if (!shown || (cell?.codeFingerprint && shown.codeFingerprint && cell.codeFingerprint !== shown.codeFingerprint)) return "stale";
    if (shown.runtimeId !== s.runtimeId) return "stale"; // it hasn't run in this kernel yet
    return "idle";
  }

  /** Visualizations in a cell's current output. */
  vizSpecs(cellId: string): VizSpec[] {
    const execId = this.state.shownExec[cellId];
    const media = execId ? this.state.outputs[execId] : undefined;
    return media ? specsFromMedia(media) : [];
  }

  private emitViz(cellId: string) {
    if (!hasLiveViz(this.path)) return;
    const specs = this.vizSpecs(cellId);
    if (specs.length) vizOnCellOutput(this.path, cellId, specs);
  }

  // -------------------------------------------------------------------------
  // Commands
  // -------------------------------------------------------------------------

  private get id() {
    const id = this.state.notebookId;
    if (!id) throw new Error("The notebook is not connected");
    return id;
  }

  /** Sends changes of the notebook; `changes` names the cells with the ids it is given. */
  private async edit(changes: (theirs: (id: string) => string) => unknown[]) {
    await this.steady();
    return this.api("POST", `${API(this.id)}/edits`, { changes: changes((id) => this.ids.theirs(id)) });
  }

  /** Local edit; sent to the kernel shortly after typing stops, then saved. */
  setCode(cellId: string, code: string) {
    this.store.set((s) => ({ local: { ...s.local, [cellId]: code } }));
    window.clearTimeout(this.editTimers.get(cellId));
    this.editTimers.set(cellId, window.setTimeout(() => void this.flushCell(cellId), 400));
  }

  /** Sends a cell's local edit. One at a time per cell, so an earlier edit can
   *  never arrive after a later one, and a run waits for edits on their way. */
  private flushCell(cellId: string): Promise<void> {
    const next = (this.flushes.get(cellId) ?? Promise.resolve()).then(() => this.sendEdit(cellId));
    this.flushes.set(cellId, next);
    return next;
  }

  private async sendEdit(cellId: string) {
    await this.steady();
    window.clearTimeout(this.editTimers.get(cellId));
    const code = this.state.local[cellId];
    const cell = this.state.cells[cellId];
    if (code === undefined || !cell) return;
    try {
      await this.edit((id) => [{ kind: "replace_cell", base_etag: "*", cell: { id: id(cellId), code, name: cell.name, config: cell.config } }]);
      this.unsaved.set(cellId, { was: this.unsaved.get(cellId)?.was ?? cell.code, code });
      this.store.set((s) => {
        if (s.local[cellId] !== code) return {};
        const local = { ...s.local };
        delete local[cellId];
        // The event stream may already have delivered the new version of the cell.
        const now = s.cells[cellId] ?? cell;
        return { local, cells: { ...s.cells, [cellId]: now.code === code ? now : { ...now, code, codeFingerprint: null } } };
      });
      this.scheduleSave();
    } catch (err) {
      // Without a server, the edit waits for the next one.
      if (marimoStore.get().status === "running") notify("error", "Could not update the cell", errorMessage(err));
    }
  }

  async flushAll() {
    await Promise.all(Object.keys(this.state.local).map((id) => this.flushCell(id)));
    if (!this.state.saved) await this.save();
  }

  scheduleSave() {
    window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => void this.save(), 500);
  }

  async save() {
    window.clearTimeout(this.saveTimer);
    await this.steady();
    const saving = [...this.unsaved];
    try {
      await this.api("POST", `${API(this.id)}/save`, {});
    } catch (err) {
      // Without a kernel, marimo doesn't follow the file: someone else changed it.
      if ((err as { status?: number }).status === 409 && this.kernelStopped) await this.readFile();
      else notify("error", "Could not save the notebook", errorMessage(err));
      return;
    }
    for (const [id, edit] of saving) {
      const now = this.unsaved.get(id);
      if (now === edit) this.unsaved.delete(id);
      else if (now) now.was = edit.code;
    }
    if (this.kernelStopped) this.fileText = await this.readText();
  }

  private readText() {
    return ipc.readTextFile(this.path).then((f) => f.content, () => null);
  }

  /** The file may have changed. While a kernel runs, marimo follows it by itself. */
  async onDiskChange() {
    if (!this.kernelStopped || this.held || this.state.status !== "ready") return;
    const text = await this.readText();
    if (text !== null && text !== this.fileText) await this.readFile();
  }

  /** Has the server read the file again, and adds this user's edits that are not in it. */
  private async readFile() {
    await this.steady();
    this.hold({ kind: "file" });
    try {
      const { body } = await this.api("POST", `${API(this.id)}/save`, { decisions: { file: "reload" } });
      this.fileText = await this.readText();
      // The answer can be faster than the events.
      const arrived = () => this.held?.events.some((e) => e.event === "document" && (e.data.document ?? e.data).etag === body.document?.etag);
      for (const start = Date.now(); !arrived() && Date.now() - start < 1000; ) await wait(30);
    } catch (err) {
      notify("error", "Could not read the notebook again", errorMessage(err));
    } finally {
      if (this.held?.why.kind === "file") this.release();
    }
  }

  /** Runs cells, and the kernel first if there is none. Resolves to whether that worked. */
  async run(cellIds: string[]): Promise<boolean> {
    if (!cellIds.length) return true;
    try {
      await Promise.all(cellIds.map((id) => this.flushCell(id)));
      await this.steady();
      if (this.kernelStopped) await this.startKernel();
      await this.api("POST", `${API(this.id)}/runtime/runs`, { cells: cellIds.map((id) => ({ id: this.ids.theirs(id) })) });
      return true;
    } catch (err) {
      notify("error", "Could not run", errorMessage(err));
      return false;
    }
  }

  /** Starts a kernel, or stops the one that runs and starts another. */
  private async startKernel(timeoutMs = START_TIME) {
    const { body } = await (this.kernelStopped ? this.api("PUT", `${API(this.id)}/runtime`, {}) : this.api("POST", `${API(this.id)}/runtime/restart`));
    const started = () => this.state.runtimeId === body.id && !this.held;
    for (const start = Date.now(); !started(); ) {
      if (this.disposed || Date.now() - start > timeoutMs) throw new Error("The kernel took too long to start.");
      await wait(30);
    }
    if (this.state.runtimeStatus !== "ready") throw new Error(this.state.kernelError ?? "The kernel stopped again.");
  }

  /** Runs cells and waits until they are done, or for `timeoutMs`. */
  async runAndWait(cellIds: string[], timeoutMs: number): Promise<RunResult> {
    const before = this.state.latestExec;
    if (!(await this.run(cellIds))) return "failed";
    const ran = (id: string) => {
      const { latestExec, executions } = this.state;
      return latestExec[id] !== before[id] && executions[latestExec[id]]?.status === "completed";
    };
    const started = Date.now();
    let quietSince = started;
    while (this.state.running || !cellIds.every(ran)) {
      if (this.kernelStopped) return "failed";
      if (Date.now() - started > timeoutMs) return "running";
      if (this.state.running) quietSince = Date.now();
      else if (Date.now() - quietSince > 3000) return "done"; // disabled cells never run
      await wait(150);
    }
    return "done";
  }

  runAll() {
    return this.run(this.enabledCells);
  }

  private get enabledCells() {
    return this.state.order.filter((id) => !this.state.cells[id]?.config?.disabled);
  }

  runStale() {
    return this.run(this.state.order.filter((id) => ["stale", "edited"].includes(this.cellStatus(id))));
  }

  async interrupt() {
    await this.api("POST", `${API(this.id)}/runtime/interrupt`).catch((err) => notify("error", "Could not interrupt", errorMessage(err)));
  }

  /** Stop the kernel. It starts again when a cell runs. */
  async shutdownKernel() {
    await this.api("DELETE", `${API(this.id)}/runtime`).catch((err) => notify("error", "Could not shut down the kernel", errorMessage(err)));
  }

  get kernelStopped() {
    return this.state.runtimeStatus === "ended" || this.state.runtimeStatus === "stopping";
  }

  /** Restarts the kernel and runs all cells. Resolves like `runAndWait`. */
  async restart(timeoutMs = 600_000): Promise<RunResult> {
    const end = Date.now() + timeoutMs;
    try {
      await Promise.all(Object.keys(this.state.local).map((id) => this.flushCell(id)));
      await this.steady();
      await this.startKernel(Math.min(timeoutMs, START_TIME));
    } catch (err) {
      notify("error", "Could not restart the kernel", errorMessage(err));
      return "failed";
    }
    return this.runAndWait(this.enabledCells, end - Date.now());
  }

  /** After the given cell, at `index`, or at the end. */
  async createCell(afterId: string | null, code = "", opts: { index?: number; name?: string; config?: NbCell["config"] } = {}): Promise<string | null> {
    await this.moves;
    await this.steady();
    const id = this.ids.create();
    const order = [...this.state.order];
    order.splice(opts.index ?? (afterId ? order.indexOf(afterId) + 1 : order.length), 0, id);
    try {
      await this.edit((theirs) => [
        { kind: "create_cell", cell: { id: theirs(id), code, name: opts.name ?? "_", config: opts.config ?? {} } },
        { kind: "set_order", base_etag: this.state.orderEtag ?? "*", order: order.map(theirs) },
      ]);
      this.scheduleSave();
      return id;
    } catch (err) {
      notify("error", "Could not add a cell", errorMessage(err));
      return null;
    }
  }

  async deleteCell(id: string) {
    const { cells, local, order } = this.state;
    const code = local[id] ?? cells[id]?.code ?? "";
    const { name, config } = cells[id] ?? {};
    const index = order.indexOf(id);
    try {
      await this.edit((theirs) => [{ kind: "delete_cell", base_etag: "*", id: theirs(id) }]);
      this.scheduleSave();
    } catch (err) {
      notify("error", "Could not delete the cell", errorMessage(err));
      return;
    }
    if (code.trim()) notifyDeleted(() => void this.putBack(code, { index, name, config }));
  }

  private async putBack(code: string, opts: { index: number; name?: string; config?: NbCell["config"] }) {
    const id = await this.createCell(null, code, opts);
    if (id) await this.run([id]);
  }

  /** `index`: the cell's position afterwards. Shown at once, then sent. */
  moveCell(id: string, index: number): Promise<void> {
    const { order: before, cells } = this.state;
    const isSetup = (id: string) => cells[id]?.name === SETUP_CELL;
    if (isSetup(id)) return Promise.resolve();
    const move = { id, index: isSetup(before[0]) ? Math.max(1, index) : index };
    const order = moved(before, move);
    if (order === before) return Promise.resolve();
    this.store.set({ order });
    this.movesToSend.push(move);
    this.moves = this.moves.then(async () => {
      try {
        await this.edit((theirs) => [{ kind: "set_order", base_etag: "*", order: this.state.order.map(theirs) }]);
        this.scheduleSave();
      } catch (err) {
        if (this.state.order === order) this.store.set({ order: before });
        notify("error", "Could not move the cell", errorMessage(err));
      }
      this.movesToSend = this.movesToSend.filter((m) => m !== move);
    });
    return this.moves;
  }

  async setCellConfig(id: string, config: NbCellConfig) {
    const cell = this.state.cells[id];
    if (!cell) return;
    const show = (config: NbCellConfig) => this.store.set((s) => (s.cells[id] ? { cells: { ...s.cells, [id]: { ...s.cells[id], config } } } : {}));
    const next = { ...cell.config, ...config };
    show(next);
    try {
      await this.edit((theirs) => {
        const now = this.state.cells[id] ?? cell;
        return [{ kind: "replace_cell", base_etag: "*", cell: { id: theirs(id), code: this.state.local[id] ?? now.code, name: now.name, config: next } }];
      });
      this.scheduleSave();
    } catch (err) {
      show(cell.config);
      notify("error", "Could not update the cell", errorMessage(err));
    }
  }

  /** Set a UI element's value (slider, dropdown, ...); marimo re-runs dependents. */
  async setUIValue(objectId: string, value: unknown) {
    const code = [
      "import json as _json",
      "import marimo._code_mode as _cm",
      "from types import SimpleNamespace as _NS",
      "async with _cm.get_context() as _ctx:",
      `    _ctx.set_ui_value(_NS(_id=${JSON.stringify(objectId)}), _json.loads(${JSON.stringify(JSON.stringify(value))}))`,
    ].join("\n");
    await this.api("POST", `${API(this.id)}/runtime/execute`, { code }).catch((err) => notify("error", "Could not update the widget", errorMessage(err)));
  }

  // Agent change review ---------------------------------------------------------

  acceptChange(id: string) {
    this.store.set((s) => {
      const agentChanges = { ...s.agentChanges };
      delete agentChanges[id];
      return { agentChanges };
    });
  }

  acceptAll() {
    this.store.set({ agentChanges: {}, removed: [] });
  }

  dismissRemoved(id: string) {
    this.store.set((s) => ({ removed: s.removed.filter((r) => r.id !== id) }));
  }

  async revertChange(id: string) {
    const change = this.state.agentChanges[id];
    if (!change) return;
    if (change.kind === "added") await this.deleteCell(id);
    else {
      this.setCode(id, change.prevCode);
      await this.flushCell(id);
      await this.run([id]);
    }
    this.acceptChange(id);
  }

  async restoreRemoved(id: string) {
    const r = this.state.removed.find((x) => x.id === id);
    if (!r) return;
    this.dismissRemoved(id);
    await this.putBack(r.code, { index: r.index });
  }
}

type Results = Pick<NotebookState, "executions" | "outputs" | "consoles">;

function withoutExecution({ executions, outputs, consoles }: Results, id: string | undefined): Results {
  if (id === undefined) return { executions, outputs, consoles };
  return { executions: put(executions, id, undefined), outputs: put(outputs, id, undefined), consoles: put(consoles, id, undefined) };
}

/** The entry for a cell that someone else deletes, unless it is empty or they had added it themselves. */
function removedCell({ cells, local, order, agentChanges }: NotebookState, id: string): NotebookState["removed"] {
  const last = local[id] ?? cells[id]?.code ?? "";
  const code = agentChanges[id]?.prevCode ?? last;
  return code.trim() ? [{ id, code, last, index: order.indexOf(id), at: Date.now(), by: currentAuthor() }] : [];
}

/** Visualizations contained in an output media payload. */
export function specsFromMedia(media: NbMedia): VizSpec[] {
  let { mimetype, data } = media;
  if (mimetype === "application/vnd.marimo+mimebundle") {
    const bundle = (typeof data === "string" ? safeJson(data) : data) as Record<string, unknown> | null;
    if (!bundle) return [];
    const best = ["application/vnd.vegalite.v6+json", "application/vnd.vegalite.v5+json", "image/svg+xml", "image/png", "image/jpeg", "text/html"].find((m) => m in bundle);
    if (!best) return [];
    mimetype = best;
    data = bundle[best];
  }
  const direct = vizFromMimeOutput(mimetype, data);
  if (direct) return [direct];
  if (mimetype === "text/html" && typeof data === "string" && (data.includes("<iframe") || data.includes("marimo-plotly") || data.includes("marimo-vega"))) {
    const doc = new DOMParser().parseFromString(data, "text/html");
    const specs: VizSpec[] = [];
    doc.querySelectorAll("iframe, marimo-plotly, marimo-vega").forEach((el) => {
      if (el.tagName.toLowerCase() === "iframe") {
        const srcdoc = el.getAttribute("srcdoc");
        if (srcdoc) specs.push(extractPlotlyFigure(srcdoc) ?? { kind: "html", html: srcdoc });
      } else {
        const spec = vizFromMarimoElement(el);
        if (spec) specs.push(spec);
      }
    });
    return specs;
  }
  return [];
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Session registry
// ---------------------------------------------------------------------------

const sessions = new Map<string, NotebookSession>();
/** Paths of the open notebooks (the sessions have their own stores). */
export const notebookSessionsStore = createStore<{ open: string[] }>({ open: [] });
const sessionsChanged = () => notebookSessionsStore.set({ open: [...sessions.keys()] });

export function getNotebookSession(path: string): NotebookSession {
  let s = sessions.get(path);
  if (!s) {
    s = new NotebookSession(path);
    sessions.set(path, s);
    queueMicrotask(sessionsChanged); // may be called while rendering
    void s.connect();
  }
  return s;
}

export function peekNotebookSession(path: string): NotebookSession | undefined {
  return sessions.get(path);
}

export function closeNotebookSession(path: string) {
  sessions.get(path)?.dispose();
  if (sessions.delete(path)) sessionsChanged();
}

export function closeAllNotebookSessions() {
  for (const path of [...sessions.keys()]) closeNotebookSession(path);
}

/** Files changed on disk. */
export function marimoOnDiskChange(paths: string[]) {
  for (const s of sessions.values()) if (paths.some((p) => isInside(p, s.path))) void s.onDiskChange();
}

/** Push pending notebook edits to disk (before Claude reads files). */
export async function flushAllNotebooks() {
  await Promise.all([...sessions.values()].filter((s) => s.state.status === "ready").map((s) => s.flushAll().catch(() => undefined)));
}

export function allNotebookSessions() {
  return [...sessions.values()];
}

// The server runs again (started from the panel, or by another notebook).
marimoStore.subscribe(() => {
  if (marimoStore.get().status !== "running") return;
  for (const s of sessions.values()) if (s.state.status === "stopped") void s.connect();
});

// Close a notebook's session when its last tab goes away.
editorStore.subscribe(() => {
  const open = new Set(editorStore.get().tabs.filter((t) => t.isMarimo).map((t) => t.path));
  for (const path of [...sessions.keys()]) if (!open.has(path)) closeNotebookSession(path);
});
