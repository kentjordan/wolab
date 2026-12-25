import { memo, useEffect, useRef } from "react";
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { openUrl } from "@tauri-apps/plugin-opener";
import "@xterm/xterm/css/xterm.css";
import { Channel, errorMessage, ipc, type PtyEvent } from "../../lib/ipc";
import { useStore } from "../../lib/store";
import { closeTerminal, newTerminal, patchSession, setActiveTerminal, terminalStore, type TermSession } from "../../state/terminal";
import { projectStore } from "../../state/project";
import { setPanel, uiStore, type Theme } from "../../state/ui";
import { ChevronDown, Plus, SquareTerminal, Trash, X } from "../icons";

const THEMES: Record<Theme, ITheme> = {
  dark: {
    background: "#141518",
    foreground: "#d6d8e0",
    cursor: "#c8ccff",
    cursorAccent: "#141518",
    selectionBackground: "#3b417088",
    black: "#1f2026",
    red: "#ef6b6b",
    green: "#4cc38a",
    yellow: "#e5b454",
    blue: "#7c8cff",
    magenta: "#c099ff",
    cyan: "#5ccfe6",
    white: "#d6d8e0",
    brightBlack: "#5d606c",
    brightRed: "#ff8b8b",
    brightGreen: "#6ee0a6",
    brightYellow: "#f5cd7a",
    brightBlue: "#9ca8ff",
    brightMagenta: "#d4b3ff",
    brightCyan: "#8ee3f2",
    brightWhite: "#ffffff",
  },
  light: {
    background: "#fbfbfa",
    foreground: "#2b2d33",
    cursor: "#4552d6",
    selectionBackground: "#c7cdf888",
    black: "#2b2d33",
    red: "#c93c3c",
    green: "#2e8a57",
    yellow: "#a46a00",
    blue: "#3b4fd6",
    magenta: "#8a3fd1",
    cyan: "#0b7f99",
    white: "#d8d9de",
    brightBlack: "#7a7d87",
    brightRed: "#e05656",
    brightGreen: "#3aa56b",
    brightYellow: "#c08a1e",
    brightBlue: "#5b6cf0",
    brightMagenta: "#a15ee6",
    brightCyan: "#1898b5",
    brightWhite: "#ffffff",
  },
};

export function TerminalPanel() {
  const sessions = useStore(terminalStore, (s) => s.sessions);
  const active = useStore(terminalStore, (s) => s.active);
  const root = useStore(projectStore, (s) => s.root);
  const visible = useStore(uiStore, (s) => s.panels.terminal);

  // Open a first shell when the panel is shown for a project.
  useEffect(() => {
    if (visible && root && terminalStore.get().sessions.length === 0) newTerminal();
  }, [visible, root]);

  return (
    <div className="pane terminal-panel">
      <div className="terminal-header">
        <div className="terminal-tabs">
          {sessions.map((s) => (
            <div
              key={s.key}
              className={`terminal-tab${s.key === active ? " active" : ""}${s.exited ? " exited" : ""}`}
              onClick={() => setActiveTerminal(s.key)}
            >
              <SquareTerminal size={13} />
              <span>{s.title}</span>
              <button
                className="icon-btn tiny"
                onClick={(e) => {
                  e.stopPropagation();
                  closeTerminal(s.key);
                }}
                aria-label="Close terminal"
              >
                <X size={11} />
              </button>
            </div>
          ))}
        </div>
        <div className="pane-actions">
          <button className="icon-btn" title="New terminal" onClick={() => newTerminal()} disabled={!root}>
            <Plus size={15} />
          </button>
          <button className="icon-btn" title="Kill terminal" onClick={() => active && closeTerminal(active)} disabled={!active}>
            <Trash size={14} />
          </button>
          <button className="icon-btn" title="Hide panel ⌘J" onClick={() => setPanel("terminal", false)}>
            <ChevronDown size={15} />
          </button>
        </div>
      </div>
      <div className="terminal-body">
        {sessions.map((s) => (
          <TerminalView key={s.key} session={s} active={s.key === active} />
        ))}
        {sessions.length === 0 && (
          <div className="terminal-empty muted">{root ? "No terminals. Press + to start a shell." : "Open a project to use the terminal."}</div>
        )}
      </div>
    </div>
  );
}

const TerminalView = memo(function TerminalView({ session, active }: { session: TermSession; active: boolean }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const theme = useStore(uiStore, (s) => s.theme);

  useEffect(() => {
    const host = hostRef.current!;
    const term = new Terminal({
      fontFamily: '"JetBrains Mono", "SF Mono", Menlo, monospace',
      fontSize: 12.5,
      lineHeight: 1.2,
      cursorBlink: true,
      scrollback: 10000,
      allowProposedApi: true,
      macOptionIsMeta: true,
      theme: THEMES[uiStore.get().theme],
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon((_e, uri) => void openUrl(uri)));
    term.open(host);
    termRef.current = term;
    fitRef.current = fit;
    try {
      fit.fit();
    } catch {
      /* not visible yet */
    }

    let ptyId: number | null = null;
    let disposed = false;
    const channel = new Channel<PtyEvent>();
    channel.onmessage = (ev) => {
      if (ev.type === "data") term.write(ev.data);
      else {
        term.write(`\r\n\x1b[2m[process exited${ev.code != null ? ` with code ${ev.code}` : ""}]\x1b[0m\r\n`);
        patchSession(session.key, { exited: true, exitCode: ev.code });
      }
    };

    ipc
      .ptySpawn({ cols: term.cols, rows: term.rows, command: session.initialCommand, cwd: session.cwd }, channel)
      .then((id) => {
        if (disposed) {
          void ipc.ptyKill(id);
          return;
        }
        ptyId = id;
        patchSession(session.key, { ptyId: id });
      })
      .catch((err) => term.write(`\x1b[31mCould not start shell: ${errorMessage(err)}\x1b[0m\r\n`));

    term.onData((data) => {
      if (ptyId != null) void ipc.ptyWrite(ptyId, data).catch(() => undefined);
    });
    term.onResize(({ cols, rows }) => {
      if (ptyId != null) void ipc.ptyResize(ptyId, cols, rows).catch(() => undefined);
    });
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return true;
      if (e.metaKey && e.key === "c" && term.hasSelection()) {
        void navigator.clipboard.writeText(term.getSelection());
        return false;
      }
      if (e.metaKey && e.key === "k") {
        term.clear();
        return false;
      }
      // Let app-level shortcuts (⌘P, ⌘B, ⌘J, ⌘I, ...) through.
      if (e.metaKey && e.key !== "v") return false;
      return true;
    });

    const ro = new ResizeObserver(() => {
      if (host.offsetWidth > 0 && host.offsetHeight > 0) {
        try {
          fit.fit();
        } catch {
          /* ignore */
        }
      }
    });
    ro.observe(host);

    return () => {
      disposed = true;
      ro.disconnect();
      term.dispose();
      termRef.current = null;
    };
  }, [session.key]);

  useEffect(() => {
    if (termRef.current) termRef.current.options.theme = THEMES[theme];
  }, [theme]);

  useEffect(() => {
    if (!active) return;
    const id = window.setTimeout(() => {
      try {
        fitRef.current?.fit();
      } catch {
        /* ignore */
      }
      termRef.current?.focus();
    }, 0);
    return () => window.clearTimeout(id);
  }, [active]);

  return <div ref={hostRef} className="terminal-view" style={{ display: active ? "block" : "none" }} />;
});
