// Native Jupyter (.ipynb) notebook UI on top of a Jupyter server (see state/jupyter.ts).
// Shares the look of the marimo notebook view (nb-* styles).
import { memo, useCallback, useContext, useMemo, useRef, useState, type MouseEvent } from "react";
import { addedLineRanges } from "../../lib/lineDiff";
import { ansiToHtml, stripAnsi } from "../../lib/ansi";
import { monacoLanguage } from "../../lib/fileKinds";
import { bestMime, sourceHidden, vizOf, type JCell } from "../../lib/nbformat";
import { shownOutputs, type AgentCellChange } from "../../lib/notebookMerge";
import { basename, dirname, relative } from "../../lib/paths";
import { useStore } from "../../lib/store";
import type { VizSpec } from "../../lib/viz";
import { getJupyterSession, installIpykernel, isEdited, type JupyterSession, type KernelInfo, type KernelState } from "../../state/jupyter";
import { jupyterServerStore, openJupyterLab } from "../../state/jupyterServer";
import { setView } from "../../state/editor";
import { revealNotebookCell } from "../../state/notebookNav";
import { projectStore } from "../../state/project";
import { installError, isInstalling, pythonSetupStore } from "../../state/pythonSetup";
import { openContextMenu, showSideView } from "../../state/ui";
import { Guard } from "../common/Guard";
import { Markdown } from "../common/Markdown";
import { VizOutput } from "../viz/VizOutput";
import { Banner } from "./Banner";
import { CellGrip, CellMoveContext, useCellMove, useStableOrder } from "./cellMove";
import { CodeBox } from "./CodeBox";
import { PythonError, type CellRef } from "./ErrorCard";
import { CellDiff, changeLabel, changeSummary } from "./NotebookView";
import { OutputView } from "./Outputs";
import { enterCell, useCellNavigation } from "./scrolling";
import {
  ChevronDown,
  ChevronUp,
  ChevronsDownUp,
  ChevronsUpDown,
  Code,
  Eraser,
  FileText,
  LoaderCircle,
  Play,
  Plus,
  RotateCw,
  Sparkles,
  Square,
  Trash,
  TriangleExclamationPoint,
  X,
} from "../icons";

function formatMs(ms: number) {
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)}s`;
  return `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`;
}

const KERNEL: Record<KernelState, { label: string; dot: string }> = {
  off: { label: "No kernel", dot: "" },
  starting: { label: "Starting…", dot: "starting" },
  idle: { label: "Idle", dot: "running" },
  busy: { label: "Busy", dot: "starting" },
  restarting: { label: "Restarting…", dot: "starting" },
  reconnecting: { label: "Reconnecting…", dot: "starting" },
  dead: { label: "Kernel stopped", dot: "error" },
  missing: { label: "No ipykernel", dot: "error" },
  error: { label: "No kernel", dot: "error" },
};

/** "Python 3 (.venv)" with the exact version: "Python 3.13.15 (.venv)". */
function kernelName(info: KernelInfo) {
  return info.version ? info.display_name.replace(/^Python 3\b(?!\.)/, `Python ${info.version}`) : info.display_name;
}

export function JupyterView({ path }: { path: string }) {
  const session = useMemo(() => getJupyterSession(path), [path]);
  const status = useStore(session.store, (s) => s.status);
  const error = useStore(session.store, (s) => s.error);
  if (status === "loading") {
    return (
      <div className="nb">
        <div className="notebook-status">
          <LoaderCircle size={22} className="spin" />
          <div className="notebook-status-title">Opening notebook…</div>
        </div>
      </div>
    );
  }
  if (status === "error") {
    return (
      <div className="nb">
        <div className="notebook-status">
          <TriangleExclamationPoint size={22} className="warn" />
          <div className="notebook-status-title">This notebook could not be opened</div>
          <div className="notebook-status-text">{error}</div>
          <div className="row gap">
            <button className="btn primary" onClick={() => void session.load()}>
              <RotateCw size={13} /> Retry
            </button>
            <button className="btn" onClick={() => setView(path, "code")}>
              Open as text
            </button>
          </div>
        </div>
      </div>
    );
  }

  return <JupyterNotebook session={session} path={path} />;
}

function JupyterNotebook({ session, path }: { session: JupyterSession; path: string }) {
  const st = useStore(session.store, (s) => s);
  const [focused, setFocused] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const order = useMemo(() => st.cells.map((c) => c.id), [st.cells]);
  const move = useCellMove(path, scrollRef, order, (id, index) => session.moveCell(id, index));
  const shown = useStableOrder(order);
  useCellNavigation(path, scrollRef, order.length, setFocused);
  const enter = useCallback((id: string) => {
    setFocused(id);
    enterCell(scrollRef.current, id);
  }, []);

  const add = useCallback(
    (afterId: string | null, type: JCell["type"] = "code") => {
      const id = session.addCell(afterId, type);
      setFocused(id);
      return id;
    },
    [session],
  );

  const running = Object.keys(st.run).length > 0;
  const changedCount = Object.keys(st.agentChanges).length + st.removed.length;
  const anyBy = Object.values(st.agentChanges)[0]?.by ?? st.removed[0]?.by;
  const language = monacoLanguage(session.language);
  return (
    <div className="nb jnb">
      <div className="nb-toolbar">
        <button className="btn small" onClick={() => void session.runAll()} title="Run all cells">
          <Play size={12} /> Run all
        </button>
        <button className="icon-btn" onClick={() => void session.interrupt()} title="Interrupt the kernel" disabled={!running}>
          <Square size={13} />
        </button>
        <button className="icon-btn" onClick={() => void session.askRestart()} title="Restart the kernel">
          <RotateCw size={14} />
        </button>
        <button className="btn small ghost" onClick={() => void session.restart(true)} title="Restart the kernel and run all cells">
          Restart &amp; run all
        </button>
        <button className="icon-btn" onClick={() => session.clearOutputs()} title="Clear all outputs">
          <Eraser size={14} />
        </button>
        <div className="spacer" />
        {st.saving && <span className="nb-saving">Saving…</span>}
        <KernelButton session={session} state={st.kernel} info={st.kernelInfo} />
      </div>

      <FileBanner session={session} />
      <KernelBanner session={session} />

      <div className="nb-scroll" ref={scrollRef}>
        <div>
        {changedCount > 0 && (
          <div className="nb-banner">
            <Sparkles size={14} className="claude-mark" />
            <span>
              {changeSummary(anyBy, changedCount)} Changes are highlighted below.
            </span>
            <button className="btn small" onClick={() => session.acceptAll()}>
              Accept all
            </button>
          </div>
        )}
        <CellMoveContext.Provider value={move}>
          <div className="nb-cells">
            {shown.map((id) => {
              const index = order.indexOf(id);
              const cell = st.cells[index];
              return (
                <JCellView
                  key={id}
                  session={session}
                  cell={cell}
                  language={language}
                  index={index}
                  isLast={index === order.length - 1}
                  focused={focused === id}
                  onFocus={setFocused}
                  onEnter={enter}
                  onAdd={add}
                  change={st.agentChanges[id]}
                  runState={st.run[id]}
                  edited={isEdited(cell, st.ranSource[id])}
                  duration={st.durations[id]}
                />
              );
            })}
            {st.removed.map((r) => (
              <div key={`removed-${r.id}-${r.at}`} className="nb-cell deleted">
                <div className="nb-gutter">
                  <Trash size={12} className="err" />
                </div>
                <div className="nb-body">
                  <div className="nb-cell-meta">
                    <span className="nb-agent-badge">
                      <Sparkles size={11} /> {changeLabel(r.by, "deleted")}
                    </span>
                    <span className="spacer" />
                    <button className="link-btn" onClick={() => session.restoreRemoved(r.id)}>
                      Restore
                    </button>
                    <button className="link-btn" onClick={() => session.dismissRemoved(r.id)}>
                      Dismiss
                    </button>
                  </div>
                  <div className="nb-code">
                    <pre className="nb-deleted-code">{r.source}</pre>
                  </div>
                </div>
              </div>
            ))}
            <div className="nb-end">
              <button className="btn small" onClick={() => add(null, "code")}>
                <Plus size={12} /> Code
              </button>
              <button className="btn small ghost" onClick={() => add(null, "markdown")}>
                <Plus size={12} /> Markdown
              </button>
            </div>
          </div>
        </CellMoveContext.Provider>
        </div>
      </div>
    </div>
  );
}

/** The kernel's state; click to pick another kernel, restart it or go to the server. */
function KernelButton({ session, state, info }: { session: JupyterSession; state: KernelState; info: KernelInfo | null }) {
  const specs = useStore(jupyterServerStore, (s) => s.info?.kernelspecs);
  const python = useStore(projectStore, (s) => s.env?.python);
  const { label, dot } = KERNEL[state];
  const alive = state === "idle" || state === "busy";
  const current = info?.kernel ?? session.kernelName;

  const menu = (e: MouseEvent) =>
    openContextMenu(e, [
      ...(specs ?? []).map((k) => ({ label: `${k.name === current ? "✓ " : "   "}${k.display_name}`, action: () => void session.setKernel(k.name) })),
      ...(specs?.length ? [{ separator: true, label: "" }] : []),
      { label: alive ? "Restart Kernel" : "Start Kernel", action: () => void session.askRestart() },
      { label: "Shut Down Kernel", disabled: !alive, action: () => void session.shutdownKernel() },
      { separator: true, label: "" },
      { label: "Open in JupyterLab", action: () => void openJupyterLab(session.path) },
      { label: "Jupyter Server…", action: () => showSideView("notebooks") },
    ]);

  return (
    <button className="nb-kernel" title={info?.kernel === "python3" && python ? python : (info?.display_name ?? "Kernel")} onClick={menu}>
      <span className={`status-dot ${dot}`} />
      <span>{label}</span>
      {info && <span className="nb-kernel-name">{kernelName(info)}</span>}
      <ChevronDown size={12} />
    </button>
  );
}

/** Why the notebook's file can't be used, e.g. after Claude left it unfinished. */
function FileBanner({ session }: { session: JupyterSession }) {
  const problem = useStore(session.store, (s) => s.fileProblem);
  if (!problem) return null;
  return (
    <Banner
      kind="warning"
      actions={
        <>
          {!problem.missing && (
            <button className="btn small ghost" onClick={() => setView(session.path, "code")}>
              Open as text
            </button>
          )}
          <button className="btn small" title="Write the notebook as you see it here to the file" onClick={() => void session.replaceFile()}>
            {problem.missing ? "Save it again" : "Replace the file"}
          </button>
        </>
      }
    >
      <b>Changes aren't being saved.</b> {problem.text} This is the notebook as it was before.
    </Banner>
  );
}

/** Why the notebook can't run, and what to do about it. */
function KernelBanner({ session }: { session: JupyterSession }) {
  const kernel = useStore(session.store, (s) => s.kernel);
  const error = useStore(session.store, (s) => s.kernelError);
  const notice = useStore(session.store, (s) => s.kernelNotice);
  const env = useStore(projectStore, (s) => s.env);
  const setup = useStore(jupyterServerStore, (s) => (s.status === "starting" ? s.setup : null));
  const installing = useStore(pythonSetupStore, (s) => isInstalling(s, "ipykernel"));
  const step = useStore(pythonSetupStore, (s) => s.step);
  const log = useStore(pythonSetupStore, (s) => s.log);
  const failed = useStore(pythonSetupStore, (s) => installError(s, "ipykernel"));

  if (kernel === "starting" && setup) {
    return (
      <Banner kind="info">
        Setting up Jupyter for the first time. <span className="muted">{stripAnsi(setup)}</span>
      </Banner>
    );
  }
  if (kernel === "missing" && installing) {
    return (
      <Banner kind="info">
        {step}
        {log.length > 0 && <pre className="jnb-install-log">{stripAnsi(log.slice(-6).join("\n"))}</pre>}
      </Banner>
    );
  }
  if (kernel === "missing") {
    return (
      <Banner
        kind="warning"
        actions={
          <button className="btn small primary" onClick={() => void installIpykernel()}>
            {failed ? "Try again" : env?.venv ? "Install ipykernel" : "Create .venv with ipykernel"}
          </button>
        }
      >
        {env?.venv ? (
          <>
            <b>ipykernel is missing</b> from {basename(env.venv)}. This notebook needs it to run.
          </>
        ) : (
          <>
            <b>This project has no .venv yet.</b> Create one with ipykernel to run this notebook.
          </>
        )}
        {failed && <pre className="jnb-install-log">{stripAnsi(failed)}</pre>}
      </Banner>
    );
  }
  if ((kernel === "error" || kernel === "dead") && error) {
    return (
      <Banner
        kind="error"
        actions={
          <>
            <button className="btn small ghost" onClick={() => showSideView("notebooks")}>
              Jupyter server
            </button>
            <button className="btn small" onClick={() => void session.restart()}>
              <RotateCw size={12} /> {kernel === "dead" ? "Start kernel" : "Try again"}
            </button>
          </>
        }
      >
        <pre className="jnb-kernel-error">{stripAnsi(error)}</pre>
      </Banner>
    );
  }
  if (notice) {
    return (
      <Banner
        kind="warning"
        actions={
          <button className="icon-btn small" title="Dismiss" aria-label="Dismiss" onClick={() => session.dismissNotice()}>
            <X size={13} />
          </button>
        }
      >
        {notice}
      </Banner>
    );
  }
  return null;
}

const JCellView = memo(function JCellView({
  session,
  cell,
  language,
  index,
  isLast,
  focused,
  onFocus,
  onEnter,
  onAdd,
  change,
  runState,
  edited,
  duration,
}: {
  session: JupyterSession;
  cell: JCell;
  /** Editor language of code cells. */
  language: string;
  index: number;
  isLast: boolean;
  focused: boolean;
  onFocus: (id: string | null) => void;
  /** Also moves the keyboard there. */
  onEnter: (id: string) => void;
  onAdd: (afterId: string | null, type?: JCell["type"]) => string;
  change?: AgentCellChange;
  runState?: "queued" | "running";
  edited: boolean;
  duration?: number;
}) {
  const { grab, step } = useContext(CellMoveContext);
  const [showDiff, setShowDiff] = useState(false);
  const [editingMd, setEditingMd] = useState(false);
  const id = cell.id;
  const isCode = cell.type === "code";
  const isMd = cell.type === "markdown";
  const changedLines = useMemo(() => (change ? addedLineRanges(change.prevSource, cell.source) : undefined), [change, cell.source]);
  const hasError = cell.outputs.some((o) => o.output_type === "error");
  const status = runState ?? (edited ? "edited" : hasError ? "error" : cell.executionCount != null ? "done" : "idle");

  const run = useCallback(
    (advance: boolean) => {
      if (cell.type === "markdown") setEditingMd(false);
      void session.run([id]);
      if (!advance) return;
      const cells = session.state.cells;
      const next = cells[cells.findIndex((c) => c.id === id) + 1];
      if (next) onEnter(next.id);
      else onAdd(id, "code");
    },
    [session, id, cell.type, onEnter, onAdd],
  );
  const onChange = useCallback((v: string) => session.setSource(id, v), [session, id]);
  const onCellFocus = useCallback(() => onFocus(id), [onFocus, id]);
  const onEscape = useCallback(() => {
    setEditingMd(false);
    onFocus(null);
  }, [onFocus]);
  const collapsed = !isMd && sourceHidden(cell);
  const onCollapse = useCallback(
    (hidden: boolean) => {
      // Collapsed Markdown is the rendered text.
      if (isMd) setEditingMd(false);
      else session.setSourceHidden(id, hidden);
    },
    [session, id, isMd],
  );

  const showMdEditor = isMd && (editingMd || !cell.source.trim());

  return (
    <>
      <div
        className={`nb-cell jnb-cell ${status} type-${cell.type}${focused ? " focused" : ""}${change ? " agent-changed" : ""}`}
        style={{ order: index * 2 }}
        data-cell-id={id}
        data-flip-id={id}
        onMouseDown={() => !focused && onFocus(id)}
      >
        <CellGrip id={id} />
        <div className="nb-gutter grab" onPointerDown={grab}>
          {isCode ? (
            <>
              <button className="nb-run" onClick={() => run(false)} title="Run cell (⌘↩) · run and advance (⇧↩)">
                {runState === "running" ? <LoaderCircle size={13} className="spin" /> : <Play size={13} />}
              </button>
              <span className="jnb-count" title="Execution count">
                [{runState ? "*" : (cell.executionCount ?? " ")}]
              </span>
            </>
          ) : (
            <span className="jnb-kind">{isMd ? "MD" : "RAW"}</span>
          )}
        </div>
        <div className="nb-body">
          <div className="nb-cell-actions">
            <button className="icon-btn" title="Move up" onClick={() => step(id, -1)} disabled={index === 0}>
              <ChevronUp size={13} />
            </button>
            <button className="icon-btn" title="Move down" onClick={() => step(id, 1)} disabled={isLast}>
              <ChevronDown size={13} />
            </button>
            {!isMd && (
              <button className="icon-btn" title={collapsed ? "Show code" : "Collapse code"} onClick={() => onCollapse(!collapsed)}>
                {collapsed ? <ChevronsUpDown size={13} /> : <ChevronsDownUp size={13} />}
              </button>
            )}
            <button
              className="icon-btn"
              title={isCode ? "Convert to Markdown" : "Convert to code"}
              onClick={() => session.setType(id, isCode ? "markdown" : "code")}
            >
              {isCode ? <FileText size={13} /> : <Code size={13} />}
            </button>
            {isCode && (cell.outputs.length > 0 || cell.previous) && (
              <button className="icon-btn" title="Clear output" onClick={() => session.clearOutputs(id)}>
                <Eraser size={13} />
              </button>
            )}
            <button className="icon-btn" title="Add cell below" onClick={() => onAdd(id, "code")}>
              <Plus size={13} />
            </button>
            <button className="icon-btn" title="Delete cell" onClick={() => session.deleteCell(id)}>
              <Trash size={12} />
            </button>
          </div>
          {change && (
            <div className="nb-cell-meta nb-agent-row">
              <span className="nb-agent-badge">
                <Sparkles size={11} /> {changeLabel(change.by, change.kind === "added" ? "added" : "edited")}
              </span>
              {change.kind === "changed" && (
                <button className="link-btn" onClick={() => setShowDiff(!showDiff)}>
                  {showDiff ? "Hide diff" : "Show diff"}
                </button>
              )}
              <button className="link-btn" onClick={() => session.revertChange(id)}>
                Revert
              </button>
              <button className="link-btn" onClick={() => session.acceptChange(id)}>
                Accept
              </button>
            </div>
          )}
          {isMd && !showMdEditor ? (
            <div
              className="jnb-markdown"
              title="Double-click to edit"
              tabIndex={0}
              onDoubleClick={() => setEditingMd(true)}
              onFocus={onCellFocus}
              onKeyDown={(e) => {
                if (e.key !== "Enter" || e.target !== e.currentTarget) return;
                e.preventDefault();
                if (e.shiftKey) run(true);
                else setEditingMd(true);
              }}
            >
              <Markdown text={cell.source} />
            </div>
          ) : (
            <CodeBox
              cellId={id}
              code={cell.source}
              language={isCode ? language : isMd ? "markdown" : "plaintext"}
              collapsed={collapsed}
              onCollapse={onCollapse}
              changedLines={changedLines}
              autoFocus={(focused && !cell.source) || (isMd && editingMd)}
              onChange={onChange}
              onRun={run}
              onFocus={onCellFocus}
              onEscape={onEscape}
            />
          )}
          {change && showDiff && change.kind === "changed" && <CellDiff before={change.prevSource} after={cell.source} />}
          {isCode && (
            <Guard what="This output" place="line" retryOn={cell.outputs}>
              <JupyterOutputs cell={cell} session={session} />
            </Guard>
          )}
          {isCode && (
            <div className="nb-cell-meta">
              {status === "edited" && <span className="muted">edited · ⌘↩ to run</span>}
              {cell.previous && !runState && !edited && <span className="muted">output of an earlier run</span>}
              {runState === "queued" && <span>queued…</span>}
              {runState === "running" && <span>running…</span>}
              {duration != null && !runState && <span>{formatMs(duration)}</span>}
            </div>
          )}
        </div>
      </div>
      <div className="nb-add" style={{ order: index * 2 + 1 }} data-flip-id={`${id}-add`}>
        <button onClick={() => onAdd(id, "code")}>
          <Plus size={10} /> Code
        </button>
        <button onClick={() => onAdd(id, "markdown")}>
          <Plus size={10} /> Markdown
        </button>
      </div>
    </>
  );
});

const noop = () => undefined;

/** Python code that gives `name` a value. */
function defines(source: string, name: string) {
  const n = name.replace(/[^\w]/g, "");
  return new RegExp(String.raw`^\s*(?:${n}\s*(?::[^=\n]+)?=(?!=)|(?:async\s+)?def\s+${n}\b|class\s+${n}\b|(?:from\s+\S+\s+)?import\s.*\b${n}\b|with\s.*\bas\s+${n}\b|for\s+${n}\b)`, "m").test(source);
}

function JupyterError({ session, cellId, name, message, traceback }: { session: JupyterSession; cellId: string; name: string; message: string; traceback: string }) {
  const root = useStore(projectStore, (s) => s.root);
  // Tracebacks name cells by execution count, which changes with every run.
  const counts = useStore(session.store, (s) => s.cells.map((c) => `${c.executionCount ?? ""}`).join());
  const otherCell = useCallback(
    (count: string): CellRef | null => {
      const cells = session.state.cells;
      if (String(cells.find((c) => c.id === cellId)?.executionCount) === count) return null;
      const cell = cells.find((c) => String(c.executionCount) === count);
      return cell ? { id: cell.id, label: `Cell [${count}]` } : { id: null, label: `An earlier run [${count}]` };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [session, cellId, counts],
  );
  const goTo = useCallback((id: string) => void revealNotebookCell(session.path, id), [session]);
  const definedElsewhere = useCallback((n: string) => session.state.cells.some((c) => c.id !== cellId && c.type === "code" && defines(c.source, n)), [session, cellId]);
  return (
    <PythonError
      name={name}
      message={message}
      traceback={traceback}
      engine="jupyter"
      cwd={root ? relative(dirname(root), dirname(session.path)) : undefined}
      otherCell={otherCell}
      onGoToCell={goTo}
      definedElsewhere={definedElsewhere}
    />
  );
}

/** Earlier outputs stay, dimmed, until new ones take their place. Then only what
 *  changed is drawn again: a chart keeps its place, its size and its zoom. */
const JupyterOutputs = memo(
  function JupyterOutputs({ cell, session }: { cell: JCell; session: JupyterSession }) {
    const outputs = shownOutputs(cell);
    if (!outputs.length) return null;
    const { path } = session;
    const cellId = cell.id;
    let chart = 0;
    const view = (o: (typeof outputs)[number]["output"]) => {
      if (o.output_type === "stream") return <pre className={`jnb-stream ${o.name}`} dangerouslySetInnerHTML={{ __html: ansiToHtml(o.text) }} />;
      if (o.output_type === "error") return <JupyterError session={session} cellId={cellId} name={o.ename} message={o.evalue} traceback={o.traceback.join("\n")} />;
      const spec = vizOf(o.data);
      if (spec) return <ChartOutput spec={spec} path={path} cellId={cellId} index={chart++} />;
      const mime = bestMime(o.data);
      if (!mime) return null;
      const data = o.data[mime];
      if (mime === "text/markdown") {
        return (
          <div className="jnb-md-output">
            <Markdown text={String(data)} />
          </div>
        );
      }
      if (mime === "text/plain") return <pre className="jnb-text" dangerouslySetInnerHTML={{ __html: ansiToHtml(String(data)) }} />;
      return <RichOutput mimetype={mime} data={data} path={path} cellId={cellId} />;
    };
    return (
      <div className="nb-output jnb-output">
        {outputs.map(({ key, output, old }) => (
          <div key={key} className={old ? "jnb-old" : undefined}>
            {view(output)}
          </div>
        ))}
      </div>
    );
  },
  (a, b) => a.session === b.session && a.cell.id === b.cell.id && a.cell.outputs === b.cell.outputs && a.cell.previous === b.cell.previous,
);

const ChartOutput = memo(function ChartOutput({ spec, path, cellId, index }: { spec: VizSpec; path: string; cellId: string; index: number }) {
  const source = useMemo(() => ({ path, cellId, index }), [path, cellId, index]);
  return <VizOutput spec={spec} source={source} />;
});

const RichOutput = memo(function RichOutput({ mimetype, data, path, cellId }: { mimetype: string; data: unknown; path: string; cellId: string }) {
  const output = useMemo(() => ({ channel: "output", mimetype, data }), [mimetype, data]);
  const source = useMemo(() => ({ path, cellId }), [path, cellId]);
  return <OutputView output={output} onUIValue={noop} vizSource={source} />;
});
