// Native notebook UI on top of a marimo kernel (see state/notebook.ts).
import { memo, useCallback, useContext, useMemo, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { addedLineRanges, diffLines } from "../../lib/lineDiff";
import { useStore } from "../../lib/store";
import { getNotebookSession, SETUP_CELL, specsFromMedia, type NbConsole, type NbError, type NbMedia, type NotebookSession } from "../../state/notebook";
import { marimoStore, notebookUrl } from "../../state/marimo";
import { ensureServer } from "../../state/marimo";
import { Guard } from "../common/Guard";
import { Banner } from "./Banner";
import { CellGrip, CellMoveContext, useCellMove, useStableOrder } from "./cellMove";
import { CodeBox } from "./CodeBox";
import { ConsoleTraceback, MarimoError, SkippedNote } from "./MarimoErrors";
import { ConsoleView, OutputView, type CellOutput } from "./Outputs";
import { enterCell, useCellNavigation } from "./scrolling";
import { VizOutput } from "../viz/VizOutput";
import {
  ChevronDown,
  ChevronUp,
  ChevronsDownUp,
  ChevronsUpDown,
  ExternalLink,
  LoaderCircle,
  Play,
  Plus,
  RotateCw,
  Sparkles,
  Square,
  Trash,
  TriangleExclamationPoint,
} from "../icons";

function formatMs(ms: number) {
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)}s`;
  return `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`;
}

const RUNTIME_LABEL: Record<string, string> = { ready: "Idle", starting: "Starting…", stopping: "Stopping…", ended: "No kernel" };

export function NotebookView({ path }: { path: string }) {
  const session = useMemo(() => getNotebookSession(path), [path]);
  const loaded = useStore(session.store, (s) => s.status === "ready" || s.order.length > 0);
  return loaded ? <MarimoNotebook session={session} path={path} /> : <NotebookStatus session={session} />;
}

/** Instead of the notebook, before there is anything to show. */
function NotebookStatus({ session }: { session: NotebookSession }) {
  const status = useStore(session.store, (s) => s.status);
  const error = useStore(session.store, (s) => s.error);
  if (status === "stopped") {
    return (
      <div className="nb">
        <div className="notebook-status">
          <div className="notebook-status-title">The marimo server is stopped</div>
          <div className="muted">Start it to see and run this notebook.</div>
          <button className="btn primary" onClick={() => void session.connect()}>
            <Play size={13} /> Start server
          </button>
        </div>
      </div>
    );
  }
  if (status === "error") {
    return (
      <div className="nb">
        <div className="notebook-status">
          <TriangleExclamationPoint size={22} className="warn" />
          <div className="notebook-status-title">The notebook could not start</div>
          <pre className="log-tail">{error}</pre>
          <div className="row gap">
            <button className="btn primary" onClick={() => void session.connect()}>
              <RotateCw size={13} /> Retry
            </button>
            <button className="btn" onClick={() => void ensureServer(true).then(() => session.connect())}>
              Restart marimo
            </button>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="nb">
      <div className="notebook-status">
        <LoaderCircle size={22} className="spin" />
        <div className="notebook-status-title">Starting the notebook kernel…</div>
      </div>
    </div>
  );
}

/** Above the notebook, when it lost its server or its kernel: what is there stays readable. */
function ConnectionBanner({ session }: { session: NotebookSession }) {
  const status = useStore(session.store, (s) => s.status);
  const error = useStore(session.store, (s) => s.error);
  const kernelError = useStore(session.store, (s) => s.kernelError);
  if (status === "stopped") {
    return (
      <Banner
        kind="warning"
        actions={
          <button className="btn small primary" onClick={() => void session.connect()}>
            <Play size={12} /> Start server
          </button>
        }
      >
        <b>The marimo server is stopped.</b> Start it to run or change this notebook.
      </Banner>
    );
  }
  if (status === "error") {
    return (
      <Banner
        kind="error"
        actions={
          <>
            <button className="btn small ghost" onClick={() => void ensureServer(true).then(() => session.connect())}>
              Restart marimo
            </button>
            <button className="btn small" onClick={() => void session.connect()}>
              <RotateCw size={12} /> Try again
            </button>
          </>
        }
      >
        <pre className="jnb-kernel-error">{error}</pre>
      </Banner>
    );
  }
  if (kernelError) {
    return (
      <Banner
        kind="error"
        actions={
          <button className="btn small" onClick={() => void session.restart()}>
            <RotateCw size={12} /> Restart
          </button>
        }
      >
        {kernelError}
      </Banner>
    );
  }
  return null;
}

function MarimoNotebook({ session, path }: { session: NotebookSession; path: string }) {
  const st = useStore(session.store, (s) => s);
  const [focused, setFocused] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const marimoInfo = useStore(marimoStore, (s) => s.info);
  const firstCell = st.cells[st.order[0]]?.name === SETUP_CELL ? 1 : 0;
  const move = useCellMove(path, scrollRef, st.order, (id, index) => void session.moveCell(id, index), firstCell);
  const shown = useStableOrder(st.order);
  useCellNavigation(path, scrollRef, st.order.length, setFocused);
  const enter = useCallback((id: string) => {
    setFocused(id);
    enterCell(scrollRef.current, id);
  }, []);

  const changedCount = Object.keys(st.agentChanges).length + st.removed.length;
  const anyBy = Object.values(st.agentChanges)[0]?.by ?? st.removed[0]?.by;
  const connecting = st.status === "connecting";

  return (
    <div className="nb">
      <div className="nb-toolbar">
        <button className="btn small" onClick={() => void session.runAll()} title="Run all cells">
          <Play size={12} /> Run all
        </button>
        <button className="btn small ghost" onClick={() => void session.runStale()} title="Run cells whose code changed since they last ran">
          Run stale
        </button>
        <button className="icon-btn" onClick={() => void session.interrupt()} title="Interrupt" disabled={!st.running}>
          <Square size={13} />
        </button>
        <button className="icon-btn" onClick={() => void session.restart()} title="Restart kernel and run all">
          <RotateCw size={14} />
        </button>
        <div className="spacer" />
        <span className="nb-kernel" title={`Kernel: ${st.runtimeStatus ?? "unknown"}`}>
          <span className={`status-dot ${connecting || st.running ? "starting" : st.runtimeStatus === "ready" ? "running" : "stopped"}`} />
          {connecting ? "Reconnecting…" : st.running ? "Running" : (RUNTIME_LABEL[st.runtimeStatus ?? ""] ?? "Kernel")}
          {!st.saved && <span className="muted"> · saving…</span>}
        </span>
        {marimoInfo && (
          <button className="icon-btn" title="Open in marimo's web editor (browser)" onClick={() => void openUrl(notebookUrl(marimoInfo, path))}>
            <ExternalLink size={14} />
          </button>
        )}
      </div>
      <ConnectionBanner session={session} />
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
          {shown.map((id) =>
            st.cells[id] ? (
              <CellView
                key={id}
                session={session}
                cellId={id}
                index={st.order.indexOf(id)}
                isFirst={st.order.indexOf(id) <= firstCell}
                focused={focused === id}
                onFocus={setFocused}
                onEnter={enter}
              />
            ) : null,
          )}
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
                  <button className="link-btn" onClick={() => void session.restoreRemoved(r.id)}>
                    Restore
                  </button>
                  <button className="link-btn" onClick={() => session.dismissRemoved(r.id)}>
                    Dismiss
                  </button>
                </div>
                <div className="nb-code">
                  <pre className="nb-deleted-code">{r.code}</pre>
                </div>
              </div>
            </div>
          ))}
          <div className="nb-end">
            <button className="btn small" onClick={() => void session.createCell(null, "").then((id) => id && enter(id))}>
              <Plus size={12} /> Python cell
            </button>
            <button
              className="btn small ghost"
              onClick={() => void session.createCell(null, 'mo.md(r"""\nWrite **markdown** here.\n""")').then((id) => id && enter(id))}
            >
              <Plus size={12} /> Markdown cell
            </button>
          </div>
        </div>
        </CellMoveContext.Provider>
        </div>
      </div>
    </div>
  );
}

const CellView = memo(function CellView({
  session,
  cellId,
  index,
  isFirst,
  focused,
  onFocus,
  onEnter,
}: {
  session: NotebookSession;
  cellId: string;
  index: number;
  isFirst: boolean;
  focused: boolean;
  onFocus: (id: string | null) => void;
  /** Also moves the keyboard there. */
  onEnter: (id: string) => void;
}) {
  const cell = useStore(session.store, (s) => s.cells[cellId]);
  const local = useStore(session.store, (s) => s.local[cellId]);
  const latestId = useStore(session.store, (s) => s.latestExec[cellId]);
  const shownId = useStore(session.store, (s) => s.shownExec[cellId]);
  const latest = useStore(session.store, (s) => (latestId ? s.executions[latestId] : undefined));
  const shown = useStore(session.store, (s) => (shownId ? s.executions[shownId] : undefined));
  const output = useStore(session.store, (s) => (shownId ? s.outputs[shownId] : undefined));
  const consoleShown = useStore(session.store, (s) => (shownId ? s.consoles[shownId] : undefined));
  const consoleLive = useStore(session.store, (s) => (latestId && latestId !== shownId ? s.consoles[latestId] : undefined));
  const change = useStore(session.store, (s) => s.agentChanges[cellId]);
  const defs = useStore(session.store, (s) => s.analysis[cellId]?.defs);
  const isLast = useStore(session.store, (s) => s.order[s.order.length - 1] === cellId);
  const runtimeId = useStore(session.store, (s) => s.runtimeId);
  // Re-derive status whenever the inputs above change.
  const status = useMemo(() => session.cellStatus(cellId), [session, cellId, cell, local, latest, shown, runtimeId]); // eslint-disable-line react-hooks/exhaustive-deps
  const [showDiff, setShowDiff] = useState(false);
  const { grab, step } = useContext(CellMoveContext);

  const code = local ?? cell?.code ?? "";
  const collapsed = !!cell?.config?.hide_code;
  const changedLines = useMemo(() => (change ? addedLineRanges(change.prevCode, code) : undefined), [change, code]);

  const run = useCallback(
    (advance: boolean) => {
      void session.run([cellId]);
      if (!advance) return;
      const order = session.state.order;
      const next = order[order.indexOf(cellId) + 1];
      if (next) onEnter(next);
      else void session.createCell(cellId, "").then((id) => id && onEnter(id));
    },
    [session, cellId, onEnter],
  );

  const onChange = useCallback((v: string) => session.setCode(cellId, v), [session, cellId]);
  const onCellFocus = useCallback(() => onFocus(cellId), [onFocus, cellId]);
  const onEscape = useCallback(() => onFocus(null), [onFocus]);
  const onCollapse = useCallback((hide_code: boolean) => void session.setCellConfig(cellId, { hide_code }), [session, cellId]);

  if (!cell) return null;
  const error: NbError | undefined = shown?.outcome?.kind === "failed" ? shown.outcome.error : undefined;
  const duration = shown?.startedAt && shown.completedAt ? shown.completedAt - shown.startedAt : null;
  const skipped = shown?.outcome?.kind === "skipped" ? shown.outcome : undefined;
  const setup = cell.name === SETUP_CELL;
  const consoleItems = [...(consoleShown ?? []), ...(consoleLive ?? [])];
  // The error card already shows the traceback that marimo repeats in the console.
  const printed = consoleItems.filter((c) => !isTraceback(c));
  const tracebacks = error ? [] : consoleItems.filter(isTraceback);

  return (
    <>
      <div
        className={`nb-cell ${status}${focused ? " focused" : ""}${change ? " agent-changed" : ""}`}
        style={{ order: index * 2 }}
        data-cell-id={cellId}
        data-flip-id={cellId}
        onMouseDown={() => !focused && onFocus(cellId)}
      >
        {!setup && <CellGrip id={cellId} />}
        <div className={`nb-gutter${setup ? "" : " grab"}`} onPointerDown={grab}>
          <button className="nb-run" onClick={() => run(false)} title="Run cell (⌘↩) · run and advance (⇧↩)">
            {status === "running" ? <LoaderCircle size={13} className="spin" /> : <Play size={13} />}
          </button>
          <span className="nb-status-dot" title={status} />
        </div>
        <div className="nb-body">
          <div className="nb-cell-actions">
            <button className="icon-btn" title="Move up" onClick={() => step(cellId, -1)} disabled={isFirst}>
              <ChevronUp size={13} />
            </button>
            <button className="icon-btn" title="Move down" onClick={() => step(cellId, 1)} disabled={setup || isLast}>
              <ChevronDown size={13} />
            </button>
            <button className="icon-btn" title={collapsed ? "Show code" : "Collapse code"} onClick={() => onCollapse(!collapsed)}>
              {collapsed ? <ChevronsUpDown size={13} /> : <ChevronsDownUp size={13} />}
            </button>
            <button className="icon-btn" title="Add cell below" onClick={() => void session.createCell(cellId, "").then((id) => id && onEnter(id))}>
              <Plus size={13} />
            </button>
            <button className="icon-btn" title="Delete cell" onClick={() => void session.deleteCell(cellId)}>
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
              <button className="link-btn" onClick={() => void session.revertChange(cellId)}>
                Revert
              </button>
              <button className="link-btn" onClick={() => session.acceptChange(cellId)}>
                Accept
              </button>
            </div>
          )}
          <CodeBox
            cellId={cellId}
            code={code}
            collapsed={collapsed}
            onCollapse={onCollapse}
            label={/^\s*mo\.md\(/.test(code) ? "Markdown" : undefined}
            changedLines={changedLines}
            autoFocus={focused && !cell.code}
            onChange={onChange}
            onRun={run}
            onFocus={onCellFocus}
            onEscape={onEscape}
          />
          {change && showDiff && change.kind === "changed" && <CellDiff before={change.prevCode} after={code} />}
          {error && <MarimoError session={session} cellId={cellId} error={error} />}
          {skipped && <SkippedNote session={session} cellId={cellId} outcome={skipped} />}
          <Guard what="This output" place="line" retryOn={output}>
            <CellOutputArea session={session} cellId={cellId} output={output} />
          </Guard>
          {printed.length > 0 && <ConsoleView entries={printed.map(toConsoleOutput)} />}
          {tracebacks.map((c) => (
            <ConsoleTraceback key={c.id} session={session} cellId={cellId} html={String(c.media?.data ?? "")} />
          ))}
          <div className="nb-cell-meta">
            {status === "stale" && <span className="warn">stale · run to update</span>}
            {status === "edited" && <span className="muted">edited · ⌘↩ to run</span>}
            {status === "queued" && <span>queued…</span>}
            {status === "running" && <span>running…</span>}
            {status === "cancelled" && <span className="muted">interrupted</span>}
            {duration != null && status !== "running" && <span>{formatMs(duration)}</span>}
            {defs && defs.length > 0 && <span className="nb-defs">defines {defs.slice(0, 6).join(", ")}{defs.length > 6 ? "…" : ""}</span>}
          </div>
        </div>
      </div>
      <div className="nb-add" style={{ order: index * 2 + 1 }} data-flip-id={`${cellId}-add`}>
        <button onClick={() => void session.createCell(cellId, "").then((id) => id && onEnter(id))}>
          <Plus size={10} /> Add cell
        </button>
      </div>
    </>
  );
});

function isTraceback(c: NbConsole) {
  return c.media?.mimetype === "application/vnd.marimo+traceback";
}

function toConsoleOutput(c: NbConsole): CellOutput {
  if (c.media) return { channel: c.stream ?? "stderr", mimetype: c.media.mimetype, data: c.media.data };
  return { channel: c.stream ?? "stdout", mimetype: "text/plain", data: c.text ?? "" };
}

function CellOutputArea({ session, cellId, output }: { session: NotebookSession; cellId: string; output?: NbMedia }) {
  const onUIValue = useCallback((objectId: string, value: unknown) => void session.setUIValue(objectId, value), [session]);
  const specs = useMemo(() => (output ? specsFromMedia(output) : []), [output]);
  const path = session.path;
  return (
    <div className="nb-output">
      {output &&
        (specs.length > 0 && isPureViz(output) ? (
          specs.map((spec, i) => <VizOutput key={i} spec={spec} source={{ path, cellId, index: i }} />)
        ) : (
          <OutputView output={{ channel: "output", mimetype: output.mimetype, data: output.data }} onUIValue={onUIValue} vizSource={{ path, cellId }} />
        ))}
    </div>
  );
}

/** Outputs that are only a chart (rendered with the visualization pipeline). */
function isPureViz(media: NbMedia) {
  if (media.mimetype === "text/html" && typeof media.data === "string") {
    const html = media.data.trim();
    return /^<iframe[\s\S]*<\/iframe>$/.test(html) || /^<marimo-(plotly|vega)/.test(html) || /^<marimo-ui-element[^>]*>\s*<marimo-(plotly|vega)/.test(html);
  }
  return true;
}

/** Who changed a cell: Claude, or an edit to the file made outside the IDE. */
export function changeLabel(by: "claude" | "external", what: "added" | "edited" | "deleted") {
  return by === "claude" ? `Claude ${what} this cell` : `${what[0].toUpperCase()}${what.slice(1)} outside the IDE`;
}

export function changeSummary(by: "claude" | "external" | undefined, count: number) {
  const cells = `${count} cell${count === 1 ? "" : "s"}`;
  return by === "claude" ? `Claude changed ${cells}.` : `${cells} changed outside the IDE.`;
}

export function CellDiff({ before, after }: { before: string; after: string }) {
  const ops = useMemo(() => diffLines(before, after), [before, after]);
  return (
    <div className="diff-block nb-diff">
      {ops.map((op, i) => (
        <div key={i} className={`diff-line ${op.type === "add" ? "add" : op.type === "del" ? "del" : ""}`}>
          <span className="diff-sign">{op.type === "add" ? "+" : op.type === "del" ? "−" : " "}</span>
          {op.text || " "}
        </div>
      ))}
    </div>
  );
}
