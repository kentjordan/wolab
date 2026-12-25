// marimo server lifecycle as seen by the UI. One server per project serves
// every notebook; notebook tabs embed `<server>/?file=<path>`.
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import { errorMessage, ipc, type MarimoInfo } from "../lib/ipc";
import { createStore } from "../lib/store";
import { uiStore } from "./ui";

export type MarimoStatus = "idle" | "starting" | "running" | "error" | "stopped";

interface MarimoState {
  status: MarimoStatus;
  info: MarimoInfo | null;
  error: string | null;
  log: string[];
}

export const marimoStore = createStore<MarimoState>({ status: "idle", info: null, error: null, log: [] });

let starting: Promise<MarimoInfo | null> | null = null;

export function ensureServer(restart = false): Promise<MarimoInfo | null> {
  const { status, info } = marimoStore.get();
  if (!restart && status === "running" && info) return Promise.resolve(info);
  if (starting && !restart) return starting;
  marimoStore.set({ status: "starting", error: null, ...(restart ? { info: null } : {}) });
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
  marimoStore.set({ status: "stopped", info: null, error: null });
}

export function resetMarimo() {
  starting = null;
  marimoStore.set({ status: "idle", info: null, error: null, log: [] });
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
    marimoStore.set({ status: "stopped", info: null, error: "The marimo server stopped." });
  }
});
