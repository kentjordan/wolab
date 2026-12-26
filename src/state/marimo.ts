// marimo server lifecycle as seen by the UI. One server per project serves
// every notebook; notebook tabs embed `<server>/?file=<path>`.
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import { errorMessage, ipc, type MarimoInfo, type MarimoNotebook } from "../lib/ipc";
import { createStore } from "../lib/store";
import type { ServerStatus } from "./jupyterServer";
import { notify, uiStore } from "./ui";

export type MarimoStatus = "idle" | "starting" | "running" | "error" | "stopped";

interface MarimoState {
  status: MarimoStatus;
  info: MarimoInfo | null;
  error: string | null;
  log: string[];
  /** The notebooks whose kernel runs, whoever started it. */
  kernels: MarimoNotebook[];
}

export const marimoStore = createStore<MarimoState>({ status: "idle", info: null, error: null, log: [], kernels: [] });

/** Its status in the words that the Jupyter server uses. */
export function marimoServerStatus({ status, error }: MarimoState): ServerStatus {
  if (status === "idle" || status === "stopped") return error ? "error" : "stopped";
  return status;
}

let starting: Promise<MarimoInfo | null> | null = null;

export function ensureServer(restart = false): Promise<MarimoInfo | null> {
  const { status, info } = marimoStore.get();
  if (!restart && status === "running" && info) return Promise.resolve(info);
  if (starting && !restart) return starting;
  marimoStore.set({ status: "starting", error: null, ...(restart ? { info: null, kernels: [] } : {}) });
  const run = ipc
    .marimoStart(restart, uiStore.get().theme)
    .then((info) => {
      marimoStore.set({ status: "running", info, error: null });
      return info;
    })
    .catch((err) => {
      marimoStore.set({ status: "error", info: null, error: errorMessage(err) });
      return null;
    })
    .finally(() => {
      if (starting === run) starting = null;
    });
  starting = run;
  return run;
}

export async function stopServer() {
  starting = null;
  await ipc.marimoStop().catch(() => undefined);
  marimoStore.set({ status: "stopped", info: null, error: null, kernels: [] });
}

const hasKernel = (n: MarimoNotebook) => n.runtime === "starting" || n.runtime === "ready";

/** An open notebook knows at once when its kernel starts or ends. */
export function kernelChanged(notebook: MarimoNotebook) {
  marimoStore.set(({ kernels }) => {
    const known = kernels.some((k) => k.id === notebook.id);
    return { kernels: (known ? kernels.map((k) => (k.id === notebook.id ? notebook : k)) : [...kernels, notebook]).filter(hasKernel) };
  });
}

/** Refresh the list of kernels running on the server. */
export async function refreshMarimoKernels() {
  const { status, info } = marimoStore.get();
  if (status !== "running") return;
  try {
    const notebooks = await ipc.marimoCatalog();
    if (marimoStore.get().info === info) marimoStore.set({ kernels: notebooks.filter(hasKernel) });
  } catch {
    /* the server is going away; its state changes separately */
  }
}

export async function shutDownMarimoKernel(id: string) {
  const res = await ipc.marimoApi("DELETE", `/notebooks/${encodeURIComponent(id)}/runtime`).catch((err) => ({ status: 0, body: errorMessage(err) }));
  if (res.status < 200 || res.status >= 300) notify("error", "Could not shut down the kernel", typeof res.body === "string" ? res.body : undefined);
  await refreshMarimoKernels();
}

export function resetMarimo() {
  starting = null;
  marimoStore.set({ status: "idle", info: null, error: null, log: [], kernels: [] });
}

/** Open marimo's own interface in the browser. */
export async function openMarimo() {
  const info = await ensureServer();
  if (info) await openUrl(`${info.url}/?access_token=${encodeURIComponent(info.token)}`);
}

export function notebookUrl(info: MarimoInfo, path: string): string {
  const params = new URLSearchParams({ file: path, access_token: info.token });
  return `${info.url}/?${params.toString()}`;
}

void listen<{ generation: number; line: string }>("marimo-log", (e) => {
  marimoStore.set((s) => ({ log: [...s.log.slice(-299), e.payload.line] }));
});

void listen<{ generation: number }>("marimo-exit", (e) => {
  const { info, status } = marimoStore.get();
  if (info && info.generation === e.payload.generation && status === "running") {
    marimoStore.set({ status: "stopped", info: null, error: "The marimo server stopped.", kernels: [] });
  }
});
