// The Jupyter server behind the project's .ipynb notebooks: the project's own
// (started on demand, with the project's Python) or another server the user
// connected to. JupyterLab in a browser uses the same server and kernels.
import { openUrl } from "@tauri-apps/plugin-opener";
import { errorMessage, ipc } from "../lib/ipc";
import { relative } from "../lib/paths";
import { createStore, storage } from "../lib/store";
import { HostError, hostRunning, listenToHost, rpc, stopHost } from "./jupyterHost";
import { projectStore } from "./project";
import { notify } from "./ui";

export interface KernelSpec {
  name: string;
  display_name: string;
  language: string;
}

export interface JupyterServerInfo {
  kind: "local" | "remote";
  url: string;
  token: string;
  /** Folder the server shows; notebooks inside it share their kernel with JupyterLab. */
  root_dir: string | null;
  version: string;
  default: string;
  kernelspecs: KernelSpec[];
}

/** A kernel running on the server, whoever started it. */
export interface RunningKernel {
  id: string;
  type: string;
  path: string;
  name: string;
  kernel: string | null;
  state: string | null;
  connections: number | null;
  /** The notebook open in this window that uses it. */
  key: string | null;
}

export interface FoundServer {
  url: string;
  token: string;
  root_dir: string | null;
  pid: number;
  version: string | null;
}

/** Another server chosen for this project. Its token is never stored. */
export interface ExternalServer {
  url: string;
  rootDir: string | null;
}

export type ServerStatus = "stopped" | "starting" | "running" | "error";

interface JupyterServerState {
  status: ServerStatus;
  info: JupyterServerInfo | null;
  error: string | null;
  /** What is being downloaded when Jupyter is used for the first time. */
  setup: string | null;
  external: ExternalServer | null;
  running: RunningKernel[];
}

export const jupyterServerStore = createStore<JupyterServerState>({ status: "stopped", info: null, error: null, setup: null, external: null, running: [] });

const externalKey = (root: string) => `an.jupyter.server:${root}`;

/** What the open notebooks do when the server changes; set by jupyter.ts. */
export const serverHooks = { started: () => {}, stopped: () => {} };

let starting: Promise<JupyterServerInfo> | null = null;
/** Counts server changes, so an attempt that finishes after the user stopped or
 *  switched the server doesn't bring the old state back. */
let epoch = 0;

/** The server is gone or another one takes over. */
function serverChanged(state: Partial<JupyterServerState>) {
  epoch++;
  starting = null;
  jupyterServerStore.set({ info: null, error: null, setup: null, running: [], ...state });
}

async function connect(): Promise<JupyterServerInfo> {
  const { external } = jupyterServerStore.get();
  if (external) return rpc<JupyterServerInfo>("server_connect", { url: external.url, root_dir: external.rootDir });
  const { root } = projectStore.get();
  if (!root) throw new HostError("No project is open.");
  const python = await ipc.projectPython();
  if (!python) throw new HostError("No Python was found for this project. Create a .venv, or install Python 3.", "NO_PYTHON");
  return rpc<JupyterServerInfo>("server_start", { root, python });
}

/** The running server, started or connected to if needed. Throws a readable error. */
export function ensureJupyterServer(): Promise<JupyterServerInfo> {
  if (starting) return starting;
  const { status, info, external } = jupyterServerStore.get();
  if (status === "running" && info && external) return Promise.resolve(info);
  // Asking for the project's own server again is cheap: it then uses a .venv created meanwhile.
  if (status !== "running") jupyterServerStore.set({ status: "starting", error: null, info: null, setup: null });
  const at = epoch;
  const attempt = connect().then(
    (result) => {
      if (epoch !== at) throw new HostError("The Jupyter server was stopped.", "STOPPED");
      jupyterServerStore.set({ status: "running", info: result, error: null, setup: null });
      return result;
    },
    (err: unknown) => {
      if (epoch !== at) throw new HostError("The Jupyter server was stopped.", "STOPPED");
      jupyterServerStore.set({ status: "error", info: null, error: errorMessage(err), setup: null, running: [] });
      throw err;
    },
  );
  starting = attempt;
  const done = () => {
    if (starting === attempt) starting = null;
  };
  attempt.then(done, done);
  return attempt;
}

/** Start the server and the kernels of the open notebooks. */
export async function startJupyterServer() {
  try {
    await ensureJupyterServer();
    serverHooks.started();
  } catch {
    /* the control panel shows why */
  }
}

export async function stopJupyterServer() {
  serverChanged({ status: "stopped" });
  serverHooks.stopped();
  if (hostRunning()) await rpc("server_stop").catch(() => undefined);
}

export async function restartJupyterServer() {
  await stopJupyterServer();
  await startJupyterServer();
}

/** Use a server that is already running somewhere. Throws when it can't be used;
 *  the current server keeps running until the new one has answered. */
export async function connectJupyterServer(url: string, rootDir: string | null = null) {
  const { root } = projectStore.get();
  if (!root) return;
  const info = await rpc<JupyterServerInfo>("server_connect", { url, root_dir: rootDir });
  if (projectStore.get().root !== root) return;
  const external = { url: info.url, rootDir: info.root_dir };
  storage.set(externalKey(root), external);
  serverChanged({ status: "running", info, external });
  serverHooks.stopped();
  serverHooks.started();
}

/** Go back to the project's own server. */
export async function useProjectJupyterServer() {
  const { root } = projectStore.get();
  if (root) storage.remove(externalKey(root));
  await stopJupyterServer();
  jupyterServerStore.set({ external: null });
  await startJupyterServer();
}

/** A request failed because the server can't be reached any more. */
export function reportServerFailure(err: unknown) {
  const code = err instanceof HostError ? err.code : undefined;
  if (code === "UNREACHABLE" || code === "AUTH" || code === "NOT_JUPYTER") serverChanged({ status: "error", error: errorMessage(err) });
}

/** Jupyter servers running on this Mac that aren't ours. */
export async function discoverJupyterServers(): Promise<FoundServer[]> {
  return (await rpc<{ servers: FoundServer[] }>("server_discover")).servers;
}

export async function jupyterServerLog(): Promise<string[]> {
  if (!hostRunning()) return [];
  return (await rpc<{ lines: string[] }>("server_log")).lines;
}

let lastRefresh = 0;
/** Refresh the list of kernels running on the server. */
export async function refreshRunningKernels() {
  if (jupyterServerStore.get().status !== "running" || !hostRunning()) return;
  const mine = ++lastRefresh;
  const at = epoch;
  try {
    const { sessions } = await rpc<{ sessions: RunningKernel[] }>("sessions");
    if (mine === lastRefresh && at === epoch) jupyterServerStore.set({ running: sessions });
  } catch {
    /* the server is going away; its state changes separately */
  }
}

export async function shutDownKernel(id: string) {
  try {
    await rpc("end_session", { id });
  } catch (err) {
    notify("error", "Could not shut down the kernel", errorMessage(err));
  }
  await refreshRunningKernels();
}

/** Path of a file on the server, or null when it is outside the server's folder. */
export function pathOnServer(info: JupyterServerInfo, path: string): string | null {
  if (!info.root_dir) return null;
  const rel = relative(info.root_dir, path);
  return rel === path || rel.startsWith("..") ? null : rel;
}

/** Open JupyterLab in the browser, at a notebook when it is on the server. */
export async function openJupyterLab(path?: string) {
  try {
    const info = await ensureJupyterServer();
    const rel = path ? pathOnServer(info, path) : null;
    const tree = rel ? `/tree/${rel.split("/").map(encodeURIComponent).join("/")}` : "";
    await openUrl(`${info.url}/lab${tree}${info.token ? `?token=${encodeURIComponent(info.token)}` : ""}`);
  } catch (err) {
    notify("error", "Could not open JupyterLab", errorMessage(err));
  }
}

/** `localhost:8888`, or the full address for other hosts. */
export function shortAddress(url: string): string {
  return url.replace(/^https?:\/\//, "");
}

/** A project was opened: use the server chosen for it earlier, if any. */
export function loadJupyterServer(root: string) {
  jupyterServerStore.set({ external: storage.get<ExternalServer | null>(externalKey(root), null) });
}

/** The project closes: its server and kernels end with it. */
export function resetJupyterServer() {
  stopHost();
  serverChanged({ status: "stopped", external: null });
}

listenToHost({
  onEvent(ev) {
    if (ev.event !== "server") return;
    serverChanged({ status: "error", error: String(ev.error ?? "The Jupyter server stopped.") });
    serverHooks.stopped();
  },
  onExit() {
    if (jupyterServerStore.get().status === "running") serverChanged({ status: "error", error: "Jupyter stopped unexpectedly." });
    serverHooks.stopped();
  },
  onSetup(line) {
    if (jupyterServerStore.get().status === "starting") jupyterServerStore.set({ setup: line });
  },
});
