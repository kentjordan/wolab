import { useEffect, useMemo, useRef, useState } from "react";
import { ipc } from "../lib/ipc";
import { basename, join } from "../lib/paths";
import { useStore } from "../lib/store";
import { openFile } from "../state/editor";
import { projectStore, revealInTree } from "../state/project";
import { CHAT_STYLES, setChatStyle, setClaudeDock, setConnectJupyter, setDashboard, setTheme, showSideView, togglePanel, uiStore } from "../state/ui";
import { openJupyterLab, restartJupyterServer, stopJupyterServer } from "../state/jupyterServer";
import { ensureServer, stopServer } from "../state/marimo";
import { newTerminal } from "../state/terminal";
import { newChat, openSignIn, signOut } from "../state/claude";
import { closeProject, pickAndOpenProject, startNewEntry } from "../state/workspace";
import { FileIcon } from "./explorer/Explorer";
import { Search } from "./icons";

interface Command {
  label: string;
  run: () => void;
}

const COMMANDS: Command[] = [
  { label: "Toggle Side Panel", run: () => togglePanel("explorer") },
  { label: "Show Files", run: () => showSideView("explorer") },
  { label: "Show Notebooks and Servers", run: () => showSideView("notebooks") },
  { label: "Toggle Claude Code", run: () => togglePanel("claude") },
  { label: "Toggle Terminal", run: () => togglePanel("terminal") },
  { label: "New Terminal", run: () => newTerminal() },
  { label: "New File", run: () => startNewEntry("new-file") },
  { label: "New Folder", run: () => startNewEntry("new-folder") },
  { label: "New Jupyter Notebook", run: () => startNewEntry("new-jupyter") },
  { label: "New marimo Notebook", run: () => startNewEntry("new-notebook") },
  { label: "Jupyter: Open JupyterLab in Browser", run: () => void openJupyterLab() },
  { label: "Jupyter: Connect to Another Server…", run: () => setConnectJupyter(true) },
  { label: "Jupyter: Restart Server", run: () => void restartJupyterServer() },
  { label: "Jupyter: Stop Server", run: () => void stopJupyterServer() },
  { label: "marimo: Restart Server", run: () => void ensureServer(true) },
  { label: "marimo: Stop Server", run: () => void stopServer() },
  { label: "Claude: Dashboard", run: () => setDashboard(true) },
  { label: "Claude: New Chat", run: () => void newChat() },
  { label: "Claude: Sign In or Switch Account…", run: openSignIn },
  { label: "Claude: Sign Out…", run: () => void signOut() },
  { label: "Claude: Dock Left", run: () => setClaudeDock("left") },
  { label: "Claude: Dock Right", run: () => setClaudeDock("right") },
  { label: "Claude: Dock Top", run: () => setClaudeDock("top") },
  { label: "Claude: Dock Bottom", run: () => setClaudeDock("bottom") },
  { label: "Claude: Floating Window", run: () => setClaudeDock("floating") },
  ...CHAT_STYLES.map((cs) => ({ label: `Claude Style: ${cs.label}`, run: () => setChatStyle(cs.id) })),
  { label: "Theme: Dark", run: () => setTheme("dark") },
  { label: "Theme: Light", run: () => setTheme("light") },
  { label: "Open Folder…", run: () => void pickAndOpenProject() },
  { label: "Close Project", run: () => void closeProject() },
];

/** Subsequence match score (higher is better), or -1 when not matching. */
function score(query: string, candidate: string): number {
  const q = query.toLowerCase();
  const c = candidate.toLowerCase();
  if (!q) return 0;
  const name = basename(c);
  if (name.startsWith(q)) return 1000 - name.length;
  if (name.includes(q)) return 800 - name.length;
  if (c.includes(q)) return 600 - c.length;
  let qi = 0;
  let s = 0;
  let last = -2;
  for (let i = 0; i < c.length && qi < q.length; i++) {
    if (c[i] === q[qi]) {
      s += last === i - 1 ? 6 : 2;
      if (i === 0 || "/_-. ".includes(c[i - 1])) s += 4;
      last = i;
      qi++;
    }
  }
  return qi === q.length ? s - c.length * 0.05 : -1;
}

export function QuickOpen() {
  const open = useStore(uiStore, (s) => s.quickOpen);
  if (!open) return null;
  return <QuickOpenInner />;
}

function QuickOpenInner() {
  const root = useStore(projectStore, (s) => s.root);
  const [query, setQuery] = useState(commandMode.next ? ">" : "");
  const [files, setFiles] = useState<string[]>([]);
  const [index, setIndex] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    commandMode.next = false;
    if (root) void ipc.listProjectFiles().then(setFiles).catch(() => setFiles([]));
  }, [root]);

  const isCommand = query.startsWith(">");
  const results = useMemo(() => {
    if (isCommand) {
      const q = query.slice(1).trim();
      return COMMANDS.map((c) => ({ c, s: score(q, c.label) }))
        .filter((x) => x.s >= 0)
        .sort((a, b) => b.s - a.s)
        .map((x) => ({ key: x.c.label, label: x.c.label, detail: "", run: x.c.run, file: null as string | null }));
    }
    const scored = files
      .map((f) => ({ f, s: score(query, f) }))
      .filter((x) => x.s >= 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, 80);
    return scored.map(({ f }) => ({
      key: f,
      label: basename(f),
      detail: f.slice(0, -basename(f).length - 1), // its folder
      file: f,
      run: () => {
        if (!root) return;
        const abs = join(root, f);
        void openFile(abs).then(() => revealInTree(abs));
      },
    }));
  }, [query, files, isCommand, root]);

  useEffect(() => setIndex(0), [query]);
  useEffect(() => {
    listRef.current?.querySelector(".qo-item.selected")?.scrollIntoView({ block: "nearest" });
  }, [index]);

  const close = () => uiStore.set({ quickOpen: false });
  const choose = (i: number) => {
    const r = results[i];
    if (!r) return;
    close();
    r.run();
  };

  return (
    <div className="modal-backdrop top" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="quick-open">
        <div className="qo-input">
          <Search size={14} />
          <input
            autoFocus
            value={query}
            placeholder={root ? "Search files by name  ·  type > for commands" : "Type > for commands"}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") close();
              else if (e.key === "ArrowDown") {
                e.preventDefault();
                setIndex((i) => Math.min(i + 1, results.length - 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setIndex((i) => Math.max(i - 1, 0));
              } else if (e.key === "Enter") {
                e.preventDefault();
                choose(index);
              }
            }}
            spellCheck={false}
          />
        </div>
        <div className="qo-list" ref={listRef}>
          {results.map((r, i) => (
            <div key={r.key} className={`qo-item${i === index ? " selected" : ""}`} onMouseEnter={() => setIndex(i)} onMouseDown={() => choose(i)}>
              {r.file ? <FileIcon name={r.label} /> : <span className="qo-cmd">›</span>}
              <span className="qo-label">{r.label}</span>
              {r.detail && <span className="qo-detail">{r.detail}</span>}
            </div>
          ))}
          {results.length === 0 && <div className="qo-empty">No matches</div>}
        </div>
      </div>
    </div>
  );
}

/** Set before opening to start the palette in command mode. */
export const commandMode = { next: false };

export function openQuickOpen(commands = false) {
  commandMode.next = commands;
  uiStore.set({ quickOpen: true });
}
