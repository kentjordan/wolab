import { createContext, memo, useContext, useEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent } from "react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import type { DirEntry } from "../../lib/ipc";
import { basename, dirname, extname, isInside, join, relative, shellQuote } from "../../lib/paths";
import { useStore } from "../../lib/store";
import { editorStore, openFile } from "../../state/editor";
import {
  clearAgentTouched,
  projectStore,
  refreshDir,
  setInlineEdit,
  setSelected,
  setShowDotfiles,
  setShowIgnored,
  toggleDir,
} from "../../state/project";
import { newTerminal, runInTerminal } from "../../state/terminal";
import { setUpPython, pythonSetupStore } from "../../state/pythonSetup";
import { notify, openContextMenu, setPanel, type ContextMenuItem } from "../../state/ui";
import { claudeStore, setDraft } from "../../state/claude";
import { focusComposer } from "../claude/focus";
import {
  closeProject,
  createEntry,
  deleteEntry,
  moveEntry,
  pickAndOpenProject,
  renameEntry,
  runPythonFile,
  startNewEntry,
} from "../../state/workspace";
import {
  ChevronDown,
  ChevronRight,
  Ellipsis,
  File,
  FileBraces,
  FileCode,
  FilePlus,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  NotebookPen,
  RefreshCw,
} from "../icons";

const DirtyContext = createContext<Set<string>>(new Set());

export function FileIcon({ name, isDir, open, notebook }: { name: string; isDir?: boolean; open?: boolean; notebook?: boolean }) {
  if (isDir) return open ? <FolderOpen size={15} className="ficon folder" /> : <Folder size={15} className="ficon folder" />;
  if (notebook) return <NotebookPen size={14} className="ficon notebook" />;
  const ext = extname(name);
  if (ext === "py" || ext === "pyi") return <FileCode size={14} className="ficon py" />;
  if (["json", "toml", "yaml", "yml", "lock", "cfg", "ini", "ipynb"].includes(ext)) return <FileBraces size={14} className="ficon cfg" />;
  if (["md", "txt", "rst", "csv"].includes(ext)) return <FileText size={14} className="ficon txt" />;
  return <File size={14} className="ficon" />;
}

export function Explorer() {
  const root = useStore(projectStore, (s) => s.root);
  const name = useStore(projectStore, (s) => s.name);
  const showIgnored = useStore(projectStore, (s) => s.showIgnored);
  const showDotfiles = useStore(projectStore, (s) => s.showDotfiles);
  const tabs = useStore(editorStore, (s) => s.tabs);
  const dirty = useMemo(() => new Set(tabs.filter((t) => t.dirty).map((t) => t.path)), [tabs]);
  const [dropTarget, setDropTarget] = useState(false);

  if (!root) return null;

  const moreMenu = (e: MouseEvent) =>
    openContextMenu(e, [
      { label: "Open Folder…", shortcut: "⌘O", action: () => void pickAndOpenProject() },
      { label: "Close Project", action: () => void closeProject() },
      { separator: true, label: "" },
      { label: `${showDotfiles ? "Hide" : "Show"} dotfiles`, action: () => setShowDotfiles(!showDotfiles) },
      { label: `${showIgnored ? "Hide" : "Show"} ignored files`, action: () => setShowIgnored(!showIgnored) },
      { separator: true, label: "" },
      { label: "Reveal in Finder", action: () => void revealItemInDir(root) },
      { label: "Open in Terminal", action: () => newTerminal() },
    ]);

  return (
    <DirtyContext.Provider value={dirty}>
      <div className="pane explorer">
        <div className="pane-header">
          <span className="pane-title" title={root}>
            {name}
          </span>
          <div className="pane-actions">
            <button className="icon-btn" title="New file" onClick={() => startNewEntry("new-file", selectedDir(root))}>
              <FilePlus size={15} />
            </button>
            <button className="icon-btn" title="New folder" onClick={() => startNewEntry("new-folder", selectedDir(root))}>
              <FolderPlus size={15} />
            </button>
            <button className="icon-btn" title="New marimo notebook" onClick={() => startNewEntry("new-notebook", selectedDir(root))}>
              <NotebookPen size={15} />
            </button>
            <button className="icon-btn" title="Refresh" onClick={() => void refreshDir(root)}>
              <RefreshCw size={14} />
            </button>
            <button className="icon-btn" title="More" onClick={moreMenu}>
              <Ellipsis size={15} />
            </button>
          </div>
        </div>
        <div
          className={`tree${dropTarget ? " drop-target" : ""}`}
          onClick={(e) => e.target === e.currentTarget && setSelected(null)}
          onContextMenu={(e) => {
            if (e.target === e.currentTarget) openContextMenu(e, dirMenuItems(root, root));
          }}
          onDragOver={(e) => {
            if (e.target === e.currentTarget && e.dataTransfer.types.includes("application/x-an-path")) {
              e.preventDefault();
              setDropTarget(true);
            }
          }}
          onDragLeave={() => setDropTarget(false)}
          onDrop={(e) => {
            setDropTarget(false);
            const from = e.dataTransfer.getData("application/x-an-path");
            if (from && e.target === e.currentTarget) void moveEntry(from, join(root, from.split("/").pop()!));
          }}
        >
          <TreeChildren dir={root} depth={0} />
        </div>
        <EnvFooter />
      </div>
    </DirtyContext.Provider>
  );
}

/** Where the buttons at the top create things: in the selected folder, or next to the selected file. */
function selectedDir(root: string): string {
  const { selected, dirs } = projectStore.get();
  const parent = selected ? dirname(selected) : root;
  const entry = dirs[parent]?.find((e) => e.path === selected);
  if (!entry) return root;
  return entry.isDir ? entry.path : parent;
}

function dirMenuItems(dir: string, root: string): ContextMenuItem[] {
  return [
    { label: "New File…", action: () => startNewEntry("new-file", dir) },
    { label: "New Folder…", action: () => startNewEntry("new-folder", dir) },
    { label: "New marimo Notebook…", action: () => startNewEntry("new-notebook", dir) },
    { label: "New Jupyter Notebook…", action: () => startNewEntry("new-jupyter", dir) },
    { separator: true, label: "" },
    { label: "Open in Terminal", action: () => newTerminal({ cwd: dir }) },
    { label: "Reveal in Finder", action: () => void revealItemInDir(dir) },
    { label: "Copy Path", action: () => void navigator.clipboard.writeText(dir) },
    { label: "Refresh", action: () => void refreshDir(dir) },
    ...(dir !== root
      ? [
          { separator: true, label: "" },
          { label: "Rename…", shortcut: "F2", action: () => setInlineEdit({ mode: "rename", path: dir }) },
          { label: "Delete", danger: true, action: () => void deleteEntry(dir) },
        ]
      : []),
  ];
}

function fileMenuItems(path: string, root: string): ContextMenuItem[] {
  const py = /\.pyw?$/.test(path);
  return [
    { label: "Open", action: () => void openFile(path) },
    ...(py ? [{ label: "Run Python File", action: () => void runPythonFile(path) }] : []),
    {
      label: "Ask Claude About This File",
      action: () => {
        const draft = claudeStore.get().draft;
        setDraft(`${draft ? draft + " " : ""}@${relative(root, path)} `);
        setPanel("claude", true);
        focusComposer();
      },
    },
    { separator: true, label: "" },
    { label: "Reveal in Finder", action: () => void revealItemInDir(path) },
    { label: "Copy Path", action: () => void navigator.clipboard.writeText(path) },
    { label: "Copy Relative Path", action: () => void navigator.clipboard.writeText(relative(root, path)) },
    ...(py
      ? [{ label: "Open Python REPL Here", action: () => void runInTerminal(`${shellQuote(projectStore.get().env?.python ?? "python3")} -i ${shellQuote(relative(root, path))}`, { newSession: true }) }]
      : []),
    { separator: true, label: "" },
    { label: "Rename…", shortcut: "F2", action: () => setInlineEdit({ mode: "rename", path }) },
    { label: "Delete", danger: true, action: () => void deleteEntry(path) },
  ];
}

const TreeChildren = memo(function TreeChildren({ dir, depth }: { dir: string; depth: number }) {
  const entries = useStore(projectStore, (s) => s.dirs[dir]);
  const showIgnored = useStore(projectStore, (s) => s.showIgnored);
  const showDotfiles = useStore(projectStore, (s) => s.showDotfiles);
  const inlineEdit = useStore(projectStore, (s) => s.inlineEdit);

  const visible = useMemo(
    () => (entries ?? []).filter((e) => (showIgnored || !e.ignored) && (showDotfiles || !e.hidden || showIgnored)),
    [entries, showIgnored, showDotfiles],
  );

  if (!entries) return <div className="tree-loading" style={{ paddingLeft: 18 + depth * 12 }}>Loading…</div>;

  const creating = inlineEdit && inlineEdit.mode !== "rename" && inlineEdit.dir === dir ? inlineEdit : null;
  return (
    <>
      {creating && (
        <div className="tree-row editing" style={{ paddingLeft: 8 + depth * 12 + 16 }}>
          <FileIcon name="x" isDir={creating.mode === "new-folder"} notebook={creating.mode === "new-notebook" || creating.mode === "new-jupyter"} />
          <InlineInput
            initial=""
            placeholder={creating.mode === "new-folder" ? "folder name" : creating.mode === "new-notebook" ? "notebook.py" : creating.mode === "new-jupyter" ? "notebook.ipynb" : "file name"}
            onCommit={(value) => {
              setInlineEdit(null);
              if (value)
                void createEntry(
                  dir,
                  value,
                  creating.mode === "new-folder" ? "folder" : creating.mode === "new-notebook" ? "notebook" : creating.mode === "new-jupyter" ? "jupyter" : "file",
                );
            }}
          />
        </div>
      )}
      {visible.map((entry) => (
        <TreeNode key={entry.path} entry={entry} depth={depth} />
      ))}
      {visible.length === 0 && !creating && depth === 0 && <div className="tree-empty">This folder is empty.</div>}
    </>
  );
});

const TreeNode = memo(function TreeNode({ entry, depth }: { entry: DirEntry; depth: number }) {
  const root = useStore(projectStore, (s) => s.root)!;
  const expanded = useStore(projectStore, (s) => !!s.expanded[entry.path]);
  const selected = useStore(projectStore, (s) => s.selected === entry.path);
  const renaming = useStore(projectStore, (s) => s.inlineEdit?.mode === "rename" && s.inlineEdit.path === entry.path);
  const changedAt = useStore(projectStore, (s) => s.changedAt[entry.path]);
  const touched = useStore(projectStore, (s) => !!s.agentTouched[entry.path]);
  const isActive = useStore(editorStore, (s) => s.active === entry.path);
  const isNotebook = useStore(editorStore, (s) => s.tabs.find((t) => t.path === entry.path)?.isMarimo ?? false);
  const dirty = useContext(DirtyContext).has(entry.path);
  const agentInside = useStore(projectStore, (s) => entry.isDir && !expanded && Object.keys(s.agentTouched).some((p) => isInside(entry.path, p)));
  const [dragOver, setDragOver] = useState(false);
  const recentlyChanged = changedAt !== undefined && Date.now() - changedAt < 3000;

  const onClick = () => {
    setSelected(entry.path);
    if (entry.isDir) void toggleDir(entry.path);
    else {
      clearAgentTouched(entry.path);
      void openFile(entry.path);
    }
  };

  const onDragStart = (e: DragEvent) => {
    e.dataTransfer.setData("application/x-an-path", entry.path);
    e.dataTransfer.effectAllowed = "move";
  };
  const canDrop = (e: DragEvent) => entry.isDir && e.dataTransfer.types.includes("application/x-an-path");

  return (
    <>
      <div
        className={`tree-row${selected ? " selected" : ""}${isActive ? " active" : ""}${entry.ignored ? " ignored" : ""}${dragOver ? " drop-target" : ""}`}
        style={{ paddingLeft: 8 + depth * 12 }}
        onClick={renaming ? undefined : onClick}
        onContextMenu={(e) => {
          setSelected(entry.path);
          openContextMenu(e, entry.isDir ? dirMenuItems(entry.path, root) : fileMenuItems(entry.path, root));
        }}
        draggable={!renaming}
        onDragStart={onDragStart}
        onDragOver={(e) => {
          if (canDrop(e)) {
            e.preventDefault();
            e.stopPropagation();
            setDragOver(true);
          }
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          setDragOver(false);
          if (!canDrop(e)) return;
          e.preventDefault();
          e.stopPropagation();
          const from = e.dataTransfer.getData("application/x-an-path");
          if (from && from !== entry.path && !isInside(from, entry.path)) void moveEntry(from, join(entry.path, from.split("/").pop()!));
        }}
        onKeyDown={(e) => {
          if (e.key === "F2") setInlineEdit({ mode: "rename", path: entry.path });
        }}
        tabIndex={-1}
        title={relative(root, entry.path)}
      >
        {recentlyChanged && <span key={changedAt} className="tree-flash" />}
        <span className="tree-chevron">
          {entry.isDir ? expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} /> : null}
        </span>
        <FileIcon name={entry.name} isDir={entry.isDir} open={expanded} notebook={isNotebook} />
        {renaming ? (
          <InlineInput
            initial={entry.name}
            onCommit={(value) => {
              setInlineEdit(null);
              if (value && value !== entry.name) void renameEntry(entry.path, value);
            }}
          />
        ) : (
          <span className="tree-name">{entry.name}</span>
        )}
        {dirty && <span className="dot dirty" title="Unsaved changes" />}
        {(touched || agentInside) && <span className="dot agent" title="Changed by Claude Code" />}
      </div>
      {entry.isDir && expanded && <TreeChildren dir={entry.path} depth={depth + 1} />}
    </>
  );
});

export function InlineInput({ initial, placeholder, onCommit }: { initial: string; placeholder?: string; onCommit: (v: string) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    const dot = initial.lastIndexOf(".");
    el.setSelectionRange(0, dot > 0 ? dot : initial.length);
  }, [initial]);
  const commit = (v: string) => {
    if (done.current) return;
    done.current = true;
    onCommit(v.trim());
  };
  return (
    <input
      ref={ref}
      className="inline-input"
      defaultValue={initial}
      placeholder={placeholder}
      spellCheck={false}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") commit(e.currentTarget.value);
        if (e.key === "Escape") commit("");
      }}
      onBlur={(e) => commit(e.currentTarget.value)}
    />
  );
}

/** The project's Python, and a way to create its .venv. */
function EnvFooter() {
  const env = useStore(projectStore, (s) => s.env);
  const installing = useStore(pythonSetupStore, (s) => s.packages !== null);
  if (!env) return null;
  return (
    <div className="env-footer">
      <div className="env-row" title={env.python ?? "No Python interpreter found"}>
        <span className="env-label">Python</span>
        <span className="env-value">
          {env.pythonVersion?.replace("Python ", "") ?? "not found"}
          {env.venv && <span className="env-chip">{basename(env.venv)}</span>}
        </span>
        {!env.venv && (
          <button className="link-btn" disabled={installing} title="Create a virtual environment for this project" onClick={() => void createVenv()}>
            {installing ? "Creating…" : "Create .venv"}
          </button>
        )}
      </div>
    </div>
  );
}

async function createVenv() {
  if (await setUpPython([])) return;
  const { failed } = pythonSetupStore.get();
  if (failed) notify("error", "Could not create the .venv", failed.error);
}
