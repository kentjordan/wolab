// Connection to the Jupyter host: one Python process per window
// (src-tauri/resources/jupyter_host.py) that runs the project's Jupyter server
// and talks to its kernels. Requests are JSON lines answered by id; everything
// else it sends is an event.
import { Channel, errorMessage, ipc, type JupyterHostEvent } from "../lib/ipc";

export type HostEvent = Record<string, unknown> & { event: string; key?: string };

/** An error reported by the host; `code` tells them apart (e.g. NO_IPYKERNEL). */
export class HostError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

interface Listener {
  onEvent?(event: HostEvent): void;
  /** The process ended: the server and every kernel it started are gone. */
  onExit?(): void;
  /** Download progress while Jupyter is set up on first use. */
  onSetup?(line: string | null): void;
}

const listeners = new Set<Listener>();
export function listenToHost(listener: Listener) {
  listeners.add(listener);
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: HostError) => void;
}

interface Host {
  ready: Promise<void>;
  pending: Map<number, Pending>;
}

let host: Host | null = null;
let nextId = 1;

function connect(): Host {
  if (host) return host;
  const pending = new Map<number, Pending>();
  let markReady!: () => void;
  let markFailed!: (e: HostError) => void;
  const ready = new Promise<void>((resolve, reject) => {
    markReady = resolve;
    markFailed = reject;
  });
  // The failure reaches whoever made a request; nobody else has to handle it.
  ready.catch(() => undefined);
  const current: Host = { ready, pending };
  host = current;
  let started = false;
  const stderr: string[] = [];

  const end = (error: HostError) => {
    markFailed(error);
    for (const p of pending.values()) p.reject(error);
    pending.clear();
    if (host !== current) return; // replaced or stopped on purpose
    host = null;
    for (const l of listeners) l.onExit?.();
  };

  const channel = new Channel<JupyterHostEvent>();
  channel.onmessage = (ev) => {
    if (ev.type === "exit") {
      const details = stderr.slice(-6).join("\n");
      end(new HostError(`Jupyter could not run.${details ? `\n${details}` : ""}`, "HOST_EXIT"));
      return;
    }
    if (ev.type === "stderr") {
      stderr.push(ev.line);
      if (stderr.length > 30) stderr.shift();
      if (!started && host === current) for (const l of listeners) l.onSetup?.(ev.line.trim());
      return;
    }
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(ev.line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.event === "ready") {
      started = true;
      markReady();
      if (host === current) for (const l of listeners) l.onSetup?.(null);
    } else if (typeof msg.id === "number") {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if ("error" in msg) p?.reject(new HostError(String(msg.error), (msg.code as string | null) ?? undefined));
      else p?.resolve(msg.result);
    } else if (typeof msg.event === "string" && host === current) {
      for (const l of listeners) l.onEvent?.(msg as HostEvent);
    }
  };
  ipc.jupyterStart(channel).catch((err) => end(new HostError(errorMessage(err), "HOST_START")));
  return current;
}

/** Send a request, starting the host if it isn't running. */
export async function rpc<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const target = connect();
  await target.ready;
  return new Promise<T>((resolve, reject) => {
    const id = nextId++;
    target.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
    ipc.jupyterSend(JSON.stringify({ id, method, params })).catch((err) => {
      target.pending.delete(id);
      reject(new HostError(errorMessage(err)));
    });
  });
}

export function hostRunning() {
  return host !== null;
}

/** Stop the host, its server and the kernels (e.g. when the project closes). */
export function stopHost() {
  if (!host) return;
  host = null;
  void ipc.jupyterStop().catch(() => undefined);
}
