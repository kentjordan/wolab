// Integrated terminal sessions. Each session is rendered by a TerminalView that
// owns the xterm instance and the backing PTY.
import { ipc } from "../lib/ipc";
import { createStore } from "../lib/store";
import { setPanel } from "./ui";

export interface TermSession {
  key: string;
  title: string;
  ptyId: number | null;
  exited: boolean;
  exitCode: number | null;
  initialCommand?: string;
  cwd?: string;
}

interface TerminalState {
  sessions: TermSession[];
  active: string | null;
}

export const terminalStore = createStore<TerminalState>({ sessions: [], active: null });

let counter = 0;

export function newTerminal(opts: { command?: string; title?: string; cwd?: string } = {}): string {
  const key = `t${++counter}`;
  const session: TermSession = {
    key,
    title: opts.title ?? `zsh ${counter}`,
    ptyId: null,
    exited: false,
    exitCode: null,
    initialCommand: opts.command,
    cwd: opts.cwd,
  };
  terminalStore.set((s) => ({ sessions: [...s.sessions, session], active: key }));
  setPanel("terminal", true);
  return key;
}

export function patchSession(key: string, patch: Partial<TermSession>) {
  terminalStore.set((s) => ({ sessions: s.sessions.map((t) => (t.key === key ? { ...t, ...patch } : t)) }));
}

export function closeTerminal(key: string) {
  const session = terminalStore.get().sessions.find((s) => s.key === key);
  if (session?.ptyId != null && !session.exited) void ipc.ptyKill(session.ptyId);
  terminalStore.set((s) => {
    const idx = s.sessions.findIndex((t) => t.key === key);
    const sessions = s.sessions.filter((t) => t.key !== key);
    const active = s.active === key ? (sessions[Math.min(idx, sessions.length - 1)]?.key ?? null) : s.active;
    return { sessions, active };
  });
}

export function setActiveTerminal(key: string) {
  terminalStore.set({ active: key });
}

/** Run a command in the active terminal (or a new one if none is usable). */
export async function runInTerminal(command: string, opts: { newSession?: boolean; title?: string } = {}) {
  setPanel("terminal", true);
  const { sessions, active } = terminalStore.get();
  const current = sessions.find((s) => s.key === active);
  if (!opts.newSession && current && current.ptyId != null && !current.exited) {
    await ipc.ptyWrite(current.ptyId, command + "\r");
    return;
  }
  newTerminal({ command, title: opts.title });
}

export function resetTerminals() {
  for (const s of terminalStore.get().sessions) {
    if (s.ptyId != null && !s.exited) void ipc.ptyKill(s.ptyId);
  }
  terminalStore.set({ sessions: [], active: null });
}
