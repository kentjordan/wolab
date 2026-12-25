// Window chrome: title bar, activity bar, status bar and welcome screen.
import { APP_NAME } from "../lib/app";
import { useStore } from "../lib/store";
import { basename } from "../lib/paths";
import { languageForPath } from "../lib/fileKinds";
import { awaitedInput, claudeStore, conversationsStore } from "../state/claude";
import { editorStore } from "../state/editor";
import { jupyterServerStore } from "../state/jupyterServer";
import { marimoStore } from "../state/marimo";
import { projectStore, refreshEnv } from "../state/project";
import { openContextMenu, setDashboard, setTheme, togglePanel, toggleSideView, uiStore } from "../state/ui";
import { pickAndOpenProject } from "../state/workspace";
import { TEMPLATES, openNewProject } from "../state/newProject";
import { openQuickOpen } from "./QuickOpen";
import { Files, FolderOpen, LayoutDashboard, Moon, NotebookText, Search, Sparkles, SquareTerminal, Sun } from "./icons";

export function TitleBar() {
  const name = useStore(projectStore, (s) => s.name);
  const claudeOpen = useStore(uiStore, (s) => s.panels.claude);
  const claudeBusy = useStore(claudeStore, (s) => s.phase !== "idle");
  const awaiting = useStore(claudeStore, (s) => s.awaitingPermission);
  return (
    // "deep": any non-interactive spot in the title bar drags the window.
    <header className="titlebar" data-tauri-drag-region="deep">
      <div className="titlebar-traffic" />
      <div className="titlebar-center">
        {name ? (
          <button className="search-box" onClick={() => openQuickOpen()}>
            <Search size={13} />
            <span>{name}</span>
            <kbd>⌘P</kbd>
          </button>
        ) : (
          <span className="titlebar-title">{APP_NAME}</span>
        )}
      </div>
      <div className="titlebar-right">
        <button
          className="icon-btn"
          title="New project or open folder"
          onClick={(e) =>
            openContextMenu(e, [
              ...TEMPLATES.map((t) => ({ label: `New Project: ${t.title}…`, action: () => openNewProject(t.id) })),
              { separator: true, label: "" },
              { label: "Open Folder…", shortcut: "⌘O", action: () => void pickAndOpenProject() },
            ])
          }
        >
          <FolderOpen size={15} />
        </button>
        <DashboardButton />
        {name && (
          <button
            className={`titlebar-claude${claudeOpen ? " on" : ""}`}
            title={`${claudeOpen ? "Hide" : "Show"} Claude Code ⌘I`}
            onClick={() => togglePanel("claude")}
          >
            <Sparkles size={15} />
            {(claudeBusy || awaiting) && <span className={`activity-badge${awaiting ? " warn" : ""}`} />}
          </button>
        )}
      </div>
    </header>
  );
}

/** Opens the Claude Code dashboard. Shows how many conversations wait for the
 *  user, or else how many are running. */
function DashboardButton() {
  const open = useStore(uiStore, (s) => s.dashboard);
  const waiting = useStore(conversationsStore, (s) => s.live.filter((c) => c.status === "needs-input").length);
  const running = useStore(conversationsStore, (s) => s.live.length) - waiting;
  const state = waiting ? `${waiting} need${waiting === 1 ? "s" : ""} input` : running ? `${running} running` : "";
  return (
    <button className={`titlebar-claude${open ? " on" : ""}`} title={`Claude Code dashboard${state ? ` (${state})` : ""} ⇧⌘D`} aria-label="Claude Code dashboard" onClick={() => setDashboard(!open)}>
      <LayoutDashboard size={15} />
      {state && <span className={`count-badge${waiting ? " warn" : ""}`}>{waiting || running}</span>}
    </button>
  );
}

export function ActivityBar() {
  const panels = useStore(uiStore, (s) => s.panels);
  const sideView = useStore(uiStore, (s) => s.sideView);
  const theme = useStore(uiStore, (s) => s.theme);
  const root = useStore(projectStore, (s) => s.root);
  return (
    <nav className="activity-bar">
      {root && (
        <>
          <button className={`activity-btn${panels.explorer && sideView === "explorer" ? " on" : ""}`} title="Files" aria-label="Files" onClick={() => toggleSideView("explorer")}>
            <Files size={19} />
          </button>
          <button className="activity-btn" title="Go to file ⌘P" aria-label="Go to file" onClick={() => openQuickOpen()}>
            <Search size={18} />
          </button>
          <NotebooksButton on={panels.explorer && sideView === "notebooks"} />
          <button className={`activity-btn${panels.terminal ? " on" : ""}`} title="Terminal ⌘J" aria-label="Terminal" onClick={() => togglePanel("terminal")}>
            <SquareTerminal size={18} />
          </button>
        </>
      )}
      <div className="spacer" />
      <button className="activity-btn" title={theme === "dark" ? "Light theme" : "Dark theme"} onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>
        {theme === "dark" ? <Sun size={17} /> : <Moon size={17} />}
      </button>
    </nav>
  );
}

/** Opens the notebooks and their servers; a dot shows when a server is running,
 *  starting or failed. */
function NotebooksButton({ on }: { on: boolean }) {
  const jupyter = useStore(jupyterServerStore, (s) => s.status);
  const marimo = useStore(marimoStore, (s) => (s.status === "stopped" && s.error ? "error" : s.status));
  const states = [jupyter, marimo];
  const dot = states.includes("error") ? "error" : states.includes("starting") ? "starting" : states.includes("running") ? "running" : null;
  const running = [jupyter === "running" && "Jupyter", marimo === "running" && "marimo"].filter(Boolean).join(" and ");
  const title = `Notebooks${dot === "error" ? " (a server is not running)" : dot === "starting" ? " (starting a server)" : running ? ` (${running} running)` : ""}`;
  return (
    <button className={`activity-btn${on ? " on" : ""}`} title={title} aria-label="Notebooks" onClick={() => toggleSideView("notebooks")}>
      <NotebookText size={18} />
      {dot && <span className={`status-dot activity-dot ${dot}`} />}
    </button>
  );
}

export function StatusBar() {
  const root = useStore(projectStore, (s) => s.root);
  const env = useStore(projectStore, (s) => s.env);
  const activity = useStore(claudeStore, (s) => s.activity);
  const phase = useStore(claudeStore, (s) => s.phase);
  const awaiting = useStore(claudeStore, awaitedInput);
  const dirtyCount = useStore(editorStore, (s) => s.tabs.filter((t) => t.dirty).length);

  if (!root) return <footer className="statusbar" />;
  return (
    <footer className="statusbar">
      <div className="status-left">
        <button className="status-item" title={env?.python ?? "No Python interpreter"} onClick={() => void refreshEnv()}>
          <span className="py-dot" />
          {env?.pythonVersion ?? "Python"}
          {env?.venv && <span className="muted">({basename(env.venv)})</span>}
        </button>
        {dirtyCount > 0 && <span className="status-item muted">{dirtyCount} unsaved</span>}
      </div>
      <div className="status-right">
        {phase !== "idle" && (
          <button className={`status-item claude${awaiting ? " warn" : ""}`} onClick={() => togglePanel("claude")}>
            <Sparkles size={11} />
            <span>{awaiting === "answer" ? "Claude has a question" : awaiting ? "Claude needs approval" : (activity ?? "Claude working…")}</span>
          </button>
        )}
        <OpenFileStatus />
      </div>
    </footer>
  );
}

/** Where the cursor is in the open file and what language it is, or the kind of notebook. */
function OpenFileStatus() {
  const tab = useStore(editorStore, (s) => s.tabs.find((t) => t.path === s.active));
  const cursor = useStore(uiStore, (s) => s.cursor);
  if (!tab || tab.loading || tab.error || tab.view === "preview" || tab.view === "review") return null;
  if (tab.view === "notebook" && (tab.isJupyter || tab.isMarimo)) return <span className="status-item">{tab.isJupyter ? "Jupyter" : "marimo"} notebook</span>;
  return (
    <>
      {cursor && (
        <span className="status-item">
          Ln {cursor.line}, Col {cursor.column}
          {cursor.selected ? ` (${cursor.selected} selected)` : ""}
        </span>
      )}
      <span className="status-item">{languageForPath(tab.path)}</span>
      <span className="status-item">UTF-8</span>
    </>
  );
}
