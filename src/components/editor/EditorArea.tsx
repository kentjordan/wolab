import { useEffect, useRef, useState } from "react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { APP_NAME } from "../../lib/app";
import { TAB_MIME } from "../../lib/dragTypes";
import { basename, isInside, relative } from "../../lib/paths";
import { isPython } from "../../lib/fileKinds";
import { useStore } from "../../lib/store";
import {
  addTabToGroup,
  closeTab,
  closeTabGroup,
  createTabGroup,
  editorStore,
  getDoc,
  GROUP_COLORS,
  keepMine,
  moveTab,
  moveTabToGroupStart,
  reloadFromDisk,
  removeTabFromGroup,
  renameTabGroup,
  restoreTabs,
  saveFile,
  setActive,
  setRenamingGroup,
  setTabGroupColor,
  setView,
  toggleTabGroup,
  ungroupTabs,
  type EditorTab,
  type GroupColor,
  type TabGroup,
} from "../../state/editor";
import { getEditorInstance } from "../../state/editorView";
import { clearAgentTouched, projectStore, revealInTree } from "../../state/project";
import { openContextMenu, openDiff } from "../../state/ui";
import { checkNotebook, pickAndOpenProject, runPythonFile } from "../../state/workspace";
import { FileIcon } from "../explorer/Explorer";
import { Guard } from "../common/Guard";
import { CodeEditor } from "./CodeEditor";
import { NotebookView } from "../notebook/NotebookView";
import { JupyterView } from "../notebook/JupyterView";
import { ReviewTab } from "../claude/ReviewTab";
import { FilePreview } from "../preview/FilePreview";
import { previewById } from "../preview/PreviewRegistry";
import { Code, Eye, FileDiff, ListTodo, NotebookPen, Play, Save, TriangleExclamationPoint, Wand2, X } from "../icons";

/** This many notebooks stay loaded behind other tabs, with their charts and where they were scrolled to. */
const LOADED_NOTEBOOKS = 3;

/** The notebook in front and the last ones that were, in a fixed order: charts reload when their element moves. */
function useLoadedNotebooks(tabs: EditorTab[], front: EditorTab | null): EditorTab[] {
  const recent = useRef<string[]>([]);
  if (front && recent.current[0] !== front.path) recent.current = [front.path, ...recent.current.filter((p) => p !== front.path)];
  recent.current = recent.current.filter((p) => tabs.some((t) => t.path === p && (t.isMarimo || t.isJupyter))).slice(0, LOADED_NOTEBOOKS);
  return tabs.filter((t) => recent.current.includes(t.path)).sort((a, b) => (a.path < b.path ? -1 : 1));
}

export function EditorArea() {
  const tabs = useStore(editorStore, (s) => s.tabs);
  const active = useStore(editorStore, (s) => s.active);
  const tab = tabs.find((t) => t.path === active) ?? null;

  const showCode = !!tab && !tab.loading && !tab.error && tab.view === "code";
  const showNotebook = !!tab && !tab.loading && !tab.error && tab.isMarimo && tab.view === "notebook";
  const showJupyter = !!tab && !tab.loading && !tab.error && !!tab.isJupyter && tab.view === "notebook";
  const showPreview = !!tab && !tab.loading && !tab.error && tab.view === "preview";
  const notebooks = useLoadedNotebooks(tabs, showNotebook || showJupyter ? tab : null);

  useEffect(() => {
    if (active) clearAgentTouched(active);
  }, [active]);

  return (
    <div className="editor-area">
      {tabs.length > 0 && <TabStrip tabs={tabs} active={active} />}
      {tab && !tab.review && <EditorToolbar tab={tab} />}
      {tab && (tab.conflict || (tab.deleted && !showJupyter)) && <ConflictBar tab={tab} />}
      <div className="editor-body">
        <CodeEditor visible={showCode} />
        {notebooks.map((t) => (
          <div key={t.path} hidden={t !== tab || !(showNotebook || showJupyter)}>
            <Guard what="This notebook" retryOn={t.diskVersion}>
              {t.isJupyter ? <JupyterView path={t.path} /> : <NotebookView path={t.path} />}
            </Guard>
          </div>
        ))}
        {tab?.review && (
          <Guard key={tab.path} what={tab.review.kind === "plan" ? "This plan" : "This change"}>
            <ReviewTab doc={tab.review} />
          </Guard>
        )}
        {showPreview && (
          <Guard key={tab!.path} what="The preview" retryOn={tab!.diskVersion}>
            <FilePreview path={tab!.path} previewId={tab!.previewId} version={tab!.diskVersion} />
          </Guard>
        )}
        {tab?.loading && <div className="editor-placeholder muted">Loading…</div>}
        {tab?.error && (
          <div className="editor-placeholder">
            <TriangleExclamationPoint size={22} className="warn" />
            <div>{tab.error}</div>
            <button className="btn" onClick={() => void revealItemInDir(tab.path)}>
              Reveal in Finder
            </button>
          </div>
        )}
        {!tab && <EmptyEditor />}
      </div>
    </div>
  );
}

const GROUP_LABEL: Record<GroupColor, string> = {
  blue: "Blue",
  purple: "Purple",
  green: "Green",
  orange: "Orange",
  pink: "Pink",
  cyan: "Cyan",
  red: "Red",
  yellow: "Yellow",
  grey: "Grey",
};

type Segment = { kind: "tab"; tab: EditorTab } | { kind: "group"; group: TabGroup; tabs: EditorTab[] };

function TabStrip({ tabs, active }: { tabs: EditorTab[]; active: string | null }) {
  const groups = useStore(editorStore, (s) => s.groups);
  const renaming = useStore(editorStore, (s) => s.renamingGroup);
  const stripRef = useRef<HTMLDivElement>(null);
  const [drop, setDrop] = useState<{ path: string | null; side: "before" | "after" } | null>(null);
  useEffect(() => {
    stripRef.current?.querySelector(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active]);
  const names = new Map<string, number>();
  for (const t of tabs) if (!t.review) names.set(basename(t.path), (names.get(basename(t.path)) ?? 0) + 1);
  const root = projectStore.get().root ?? "";

  const segments: Segment[] = [];
  for (const t of tabs) {
    const group = t.group ? groups.find((g) => g.id === t.group) : undefined;
    if (!group) segments.push({ kind: "tab", tab: t });
    else {
      const last = segments[segments.length - 1];
      if (last?.kind === "group" && last.group.id === group.id) last.tabs.push(t);
      else segments.push({ kind: "group", group, tabs: [t] });
    }
  }

  const tabMenu = (e: React.MouseEvent, t: EditorTab) => {
    const others = groups.filter((g) => g.id !== t.group);
    openContextMenu(e, [
      { label: "Close", shortcut: "⌘W", action: () => void closeTab(t.path) },
      { label: "Close Others", action: () => tabs.filter((o) => o.path !== t.path).forEach((o) => void closeTab(o.path)) },
      { separator: true, label: "" },
      { label: "Add to New Group", action: () => createTabGroup([t.path]) },
      ...others.map((g) => ({ label: `Add to Group “${g.name || GROUP_LABEL[g.color]}”`, swatch: `var(--group-${g.color})`, action: () => addTabToGroup(t.path, g.id) })),
      ...(t.group ? [{ label: "Remove from Group", action: () => removeTabFromGroup(t.path) }] : []),
      ...(t.review
        ? []
        : [
            { separator: true, label: "" },
            { label: "Reveal in Explorer", action: () => void revealInTree(t.path) },
            { label: "Reveal in Finder", action: () => void revealItemInDir(t.path) },
            { label: "Copy Relative Path", action: () => void navigator.clipboard.writeText(relative(root, t.path)) },
          ]),
    ]);
  };

  const groupMenu = (e: React.MouseEvent, g: TabGroup) =>
    openContextMenu(e, [
      { label: "Rename Group", action: () => setRenamingGroup(g.id) },
      { label: g.collapsed ? "Expand Group" : "Collapse Group", action: () => toggleTabGroup(g.id) },
      { separator: true, label: "" },
      ...GROUP_COLORS.map((c) => ({ label: `${GROUP_LABEL[c]}${c === g.color ? "  ✓" : ""}`, swatch: `var(--group-${c})`, action: () => setTabGroupColor(g.id, c) })),
      { separator: true, label: "" },
      { label: "Ungroup", action: () => ungroupTabs(g.id) },
      { label: "Close Group", danger: true, action: () => void closeTabGroup(g.id) },
    ]);

  const dragged = (e: React.DragEvent) => e.dataTransfer.types.includes(TAB_MIME);

  const renderTab = (t: EditorTab) => {
    const name = t.review?.title ?? basename(t.path);
    const ambiguous = !t.review && (names.get(name) ?? 0) > 1;
    const marker = drop?.path === t.path ? ` drop-${drop.side}` : "";
    return (
      <div
        key={t.path}
        className={`tab${t.path === active ? " active" : ""}${t.deleted ? " deleted" : ""}${marker}`}
        draggable
        onDragStart={(e) => {
          e.dataTransfer.setData(TAB_MIME, t.path);
          e.dataTransfer.effectAllowed = "copyMove";
        }}
        onDragOver={(e) => {
          if (!dragged(e)) return;
          e.preventDefault();
          e.stopPropagation();
          const r = e.currentTarget.getBoundingClientRect();
          const side = e.clientX < r.left + r.width / 2 ? "before" : "after";
          if (drop?.path !== t.path || drop.side !== side) setDrop({ path: t.path, side });
        }}
        onDrop={(e) => {
          if (!dragged(e)) return;
          e.preventDefault();
          e.stopPropagation();
          const r = e.currentTarget.getBoundingClientRect();
          moveTab(e.dataTransfer.getData(TAB_MIME), t.path, e.clientX < r.left + r.width / 2 ? "before" : "after");
          setDrop(null);
        }}
        onMouseDown={(e) => {
          if (e.button === 1) {
            e.preventDefault();
            void closeTab(t.path);
          }
        }}
        onClick={() => setActive(t.path)}
        onContextMenu={(e) => tabMenu(e, t)}
        title={t.review ? `${t.review.kind === "plan" ? "Plan from Claude" : "Change by Claude"}: ${name}` : relative(root, t.path)}
      >
        {t.review?.kind === "plan" ? <ListTodo size={14} /> : t.review ? <FileDiff size={14} /> : <FileIcon name={name} notebook={t.isMarimo || t.isJupyter} />}
        <span className="tab-name">{name}</span>
        {t.review?.kind === "diff" && <span className="tab-dir">diff</span>}
        {ambiguous && <span className="tab-dir">{basename(t.path.slice(0, t.path.lastIndexOf("/")))}</span>}
        {t.conflict && <TriangleExclamationPoint size={12} className="warn" />}
        <button
          className={`tab-close${t.dirty ? " dirty" : ""}`}
          onClick={(e) => {
            e.stopPropagation();
            void closeTab(t.path);
          }}
          aria-label="Close tab"
        >
          <span className="tab-dirty-dot" />
          <X size={12} className="tab-x" />
        </button>
      </div>
    );
  };

  return (
    <div
      className={`tab-strip${drop?.path === null ? " drop-end" : ""}`}
      ref={stripRef}
      onDragOver={(e) => {
        if (!dragged(e)) return;
        e.preventDefault();
        if (drop?.path !== null) setDrop({ path: null, side: "after" });
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDrop(null);
      }}
      onDrop={(e) => {
        if (!dragged(e)) return;
        e.preventDefault();
        moveTab(e.dataTransfer.getData(TAB_MIME), null);
        setDrop(null);
      }}
      onDragEnd={() => setDrop(null)}
    >
      {segments.map((seg) =>
        seg.kind === "tab" ? (
          renderTab(seg.tab)
        ) : (
          <div
            key={`g-${seg.group.id}`}
            className={`tab-group${seg.group.collapsed ? " collapsed" : ""}${seg.tabs.some((t) => t.path === active) ? " has-active" : ""}`}
            style={{ "--g": `var(--group-${seg.group.color})` } as React.CSSProperties}
          >
            <GroupChip
              group={seg.group}
              count={seg.tabs.length}
              editing={renaming === seg.group.id}
              onMenu={(e) => groupMenu(e, seg.group)}
              onDropTab={(path) => {
                moveTabToGroupStart(path, seg.group.id);
                setDrop(null);
              }}
            />
            {(seg.group.collapsed ? seg.tabs.filter((t) => t.path === active) : seg.tabs).map(renderTab)}
          </div>
        ),
      )}
    </div>
  );
}

function GroupChip({
  group,
  count,
  editing,
  onMenu,
  onDropTab,
}: {
  group: TabGroup;
  count: number;
  editing: boolean;
  onMenu: (e: React.MouseEvent) => void;
  onDropTab: (path: string) => void;
}) {
  const [name, setName] = useState(group.name);
  const [over, setOver] = useState(false);
  useEffect(() => setName(group.name), [group.name, editing]);
  const finish = (save: boolean) => {
    if (save) renameTabGroup(group.id, name);
    setRenamingGroup(null);
  };
  if (editing) {
    return (
      <input
        className="tab-group-input"
        autoFocus
        value={name}
        placeholder="Name this group"
        onChange={(e) => setName(e.target.value)}
        onFocus={(e) => e.currentTarget.select()}
        onBlur={() => finish(true)}
        onKeyDown={(e) => {
          if (e.key === "Enter") finish(true);
          else if (e.key === "Escape") finish(false);
        }}
        spellCheck={false}
      />
    );
  }
  return (
    <button
      className={`tab-group-chip${group.name ? "" : " unnamed"}${over ? " drop-target" : ""}`}
      title={`${group.collapsed ? "Expand" : "Collapse"} group · double-click to rename · right-click for options`}
      onClick={() => toggleTabGroup(group.id)}
      onDoubleClick={() => setRenamingGroup(group.id)}
      onContextMenu={onMenu}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes(TAB_MIME)) return;
        e.preventDefault();
        e.stopPropagation();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        if (!e.dataTransfer.types.includes(TAB_MIME)) return;
        e.preventDefault();
        e.stopPropagation();
        setOver(false);
        onDropTab(e.dataTransfer.getData(TAB_MIME));
      }}
    >
      {group.name && <span className="tab-group-name">{group.name}</span>}
      {group.collapsed && <span className="tab-group-count">{count}</span>}
    </button>
  );
}

function EditorToolbar({ tab }: { tab: EditorTab }) {
  const root = useStore(projectStore, (s) => s.root) ?? "";
  const crumbs = isInside(root, tab.path) ? relative(root, tab.path).split("/") : [tab.path];
  const py = isPython(tab.path);

  return (
    <div className="editor-toolbar">
      <div className="breadcrumbs">
        {crumbs.map((c, i) => (
          <span key={i} className={i === crumbs.length - 1 ? "crumb last" : "crumb"}>
            {c}
          </span>
        ))}
        {tab.dirty && <span className="crumb-state">● unsaved</span>}
      </div>
      <div className="toolbar-actions">
        {(tab.isMarimo || tab.isJupyter) && (
          <div className="segmented" role="tablist">
            <button className={tab.view === "notebook" ? "on" : ""} onClick={() => setView(tab.path, "notebook")} title={tab.isJupyter ? "Jupyter notebook view" : "marimo notebook view"}>
              <NotebookPen size={13} /> Notebook
            </button>
            <button className={tab.view === "code" ? "on" : ""} onClick={() => setView(tab.path, "code")} title={tab.isJupyter ? "Notebook JSON" : "Python source view"}>
              <Code size={13} /> Source
            </button>
          </div>
        )}
        {!tab.isMarimo && tab.previewId && !tab.previewOnly && (
          <div className="segmented" role="tablist">
            <button className={tab.view === "preview" ? "on" : ""} onClick={() => setView(tab.path, "preview")} title="Rendered preview">
              <Eye size={13} /> {previewById(tab.previewId)?.label ?? "Preview"}
            </button>
            <button className={tab.view === "code" ? "on" : ""} onClick={() => setView(tab.path, "code")} title="Edit the source">
              <Code size={13} /> Source
            </button>
          </div>
        )}
        {tab.isMarimo && (
          <button className="btn small ghost" title="Validate with `marimo check`" onClick={() => void checkNotebook(tab.path)}>
            Check
          </button>
        )}
        {py && tab.view === "code" && (
          <button
            className="icon-btn"
            title="Format document (ruff) ⇧⌥F"
            onClick={() => void getEditorInstance()?.getAction("editor.action.formatDocument")?.run()}
          >
            <Wand2 size={14} />
          </button>
        )}
        {tab.view === "code" && !tab.error && (
          <button className="icon-btn" title="Save ⌘S" disabled={!tab.dirty} onClick={() => void saveFile(tab.path)}>
            <Save size={14} />
          </button>
        )}
        {py && (
          <button className="btn small run" title="Run in terminal" onClick={() => void runPythonFile(tab.path)}>
            <Play size={12} /> Run
          </button>
        )}
      </div>
    </div>
  );
}

function ConflictBar({ tab }: { tab: EditorTab }) {
  const name = basename(tab.path);
  if (tab.deleted) {
    return (
      <div className="conflict-bar">
        <TriangleExclamationPoint size={14} className="warn" />
        <span>
          <b>{name}</b> was deleted on disk.{!tab.previewOnly && " Save to recreate it, or close the tab."}
        </span>
        <div className="row gap">
          <button className="btn small" onClick={() => void closeTab(tab.path, { force: true })}>
            Close
          </button>
          {!tab.previewOnly && (
            <button className="btn small primary" onClick={() => void saveFile(tab.path, { force: true })}>
              Save
            </button>
          )}
        </div>
      </div>
    );
  }
  return (
    <div className="conflict-bar">
      <TriangleExclamationPoint size={14} className="warn" />
      <span>
        <b>{name}</b> was changed {tab.changedBy ? `by ${tab.changedBy}` : "outside wolab"} while you had unsaved edits.
      </span>
      <div className="row gap">
        <button
          className="btn small"
          onClick={() => {
            const doc = getDoc(tab.path);
            if (doc?.pendingDisk)
              openDiff({
                title: `${name}: disk version ↔ your unsaved edits`,
                language: doc.model.getLanguageId(),
                original: doc.pendingDisk.content,
                modified: doc.model.getValue(),
              });
          }}
        >
          Compare
        </button>
        <button className="btn small" onClick={() => keepMine(tab.path)}>
          Keep mine
        </button>
        <button className="btn small primary" onClick={() => void reloadFromDisk(tab.path)}>
          Load disk version
        </button>
      </div>
    </div>
  );
}

function EmptyEditor() {
  const root = useStore(projectStore, (s) => s.root);
  const lastTabs = useStore(editorStore, (s) => s.lastTabs);
  return (
    <div className="empty-editor">
      <div className="empty-title">{APP_NAME}</div>
      <div className="shortcuts">
        {root ? (
          <>
            <Shortcut keys="⌘ P" label="Go to file" />
            <Shortcut keys="⌘ I" label="Ask Claude Code" />
            <Shortcut keys="⌘ J" label="Toggle terminal" />
            <Shortcut keys="⌘ B" label="Toggle explorer" />
            <Shortcut keys="⇧ ⌘ P" label="Commands" />
            {lastTabs > 0 && (
              <button className="link-btn" onClick={() => void restoreTabs()}>
                {lastTabs === 1 ? "Reopen the last file" : `Reopen the last ${lastTabs} files`}
              </button>
            )}
          </>
        ) : (
          <button className="btn primary" onClick={() => void pickAndOpenProject()}>
            Open Folder…
          </button>
        )}
      </div>
    </div>
  );
}

function Shortcut({ keys, label }: { keys: string; label: string }) {
  return (
    <div className="shortcut">
      <span>{label}</span>
      <kbd>{keys}</kbd>
    </div>
  );
}
