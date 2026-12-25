// Viewer for SQLite and DuckDB files: a sidebar of tables and views with
// their schemas, the Data Explorer for the selected table, and a read-only
// SQL query tab whose results open in the same grid.
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { ChevronDown, ChevronRight, Database, Eye, KeyRound, Play, RefreshCw, SquareTerminal, Table2 } from "lucide-react";
import { dataApi, type Cell, type ColumnInfo, type DbTable } from "../../../lib/dataApi";
import { errorMessage } from "../../../lib/ipc";
import { PreviewMessage, PreviewToolbar, ToolbarButton, ToolbarSeparator } from "../PreviewToolbar";
import { useKept } from "../shared/useKept";
import type { PreviewProps } from "../types";
import { DataExplorer, newExplorerMemory, type ExplorerMemory } from "./DataExplorer";
import { DataGrid } from "./DataGrid";
import { localFetcher } from "./localData";
import { SqlEditor, type SqlEditorApi } from "./SqlEditor";
import { ErrorState, KindIcon, LoadingState, markServiceAnswered, Spinner, useRequest } from "./common";
import { fmtCompact, fmtInt, formatBytes, inferKinds } from "./format";
import "./data.css";

const QUERY_LIMIT = 1000;
const SQLITE_EXPLORER_LIMIT = 500_000;

interface DatabaseMemory {
  mode: Mode;
  table: string | null;
  sql: string | null;
  result: QueryResultState | null;
  tables: Map<string, ExplorerMemory>;
}

type Mode = "table" | "query";

function quoteIdent(name: string): string {
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return name;
  if (/^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return name; // schema.table
  return `"${name.replace(/"/g, '""')}"`;
}

function rowCount(n: number | null): string {
  if (n == null) return "?";
  return n >= 100_000 ? fmtCompact(n) : fmtInt(n);
}

function startDrag(e: ReactMouseEvent, axis: "x" | "y", start: number, set: (v: number) => void, min: number, max: number) {
  e.preventDefault();
  const origin = axis === "x" ? e.clientX : e.clientY;
  const move = (ev: MouseEvent) => set(Math.max(min, Math.min(max, start + (axis === "x" ? ev.clientX : ev.clientY) - origin)));
  const up = () => {
    window.removeEventListener("mousemove", move);
    window.removeEventListener("mouseup", up);
    document.body.style.cursor = "";
  };
  window.addEventListener("mousemove", move);
  window.addEventListener("mouseup", up);
  document.body.style.cursor = axis === "x" ? "col-resize" : "row-resize";
}

// ---------------------------------------------------------------------------
// Sidebar
// ---------------------------------------------------------------------------

function TableItem({
  t,
  on,
  expanded,
  onSelect,
  onToggle,
  onQuery,
}: {
  t: DbTable;
  on: boolean;
  expanded: boolean;
  onSelect: () => void;
  onToggle: () => void;
  onQuery: () => void;
}) {
  return (
    <>
      <div className={`db-item${on ? " on" : ""}`}>
        <button className="db-item-chevron" onClick={onToggle} aria-label={expanded ? `Hide columns of ${t.name}` : `Show columns of ${t.name}`} aria-expanded={expanded}>
          {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        </button>
        <button
          className="db-item-main"
          onClick={onSelect}
          onKeyDown={(e) => {
            if (e.key === "ArrowRight" && !expanded) onToggle();
            else if (e.key === "ArrowLeft" && expanded) onToggle();
          }}
          title={`${t.name} · ${t.type} · ${t.rows == null ? "unknown" : fmtInt(t.rows)} rows · ${t.columns.length} columns`}
          aria-current={on}
        >
          <span className="db-item-icon">{t.type === "view" ? <Eye size={13} /> : <Table2 size={13} />}</span>
          <span className="db-item-name">{t.name}</span>
          <span className="db-item-count">{rowCount(t.rows)}</span>
        </button>
        <button className="icon-btn tiny db-item-query" title={`Query ${t.name}`} aria-label={`Query ${t.name}`} onClick={onQuery}>
          <SquareTerminal size={11} />
        </button>
      </div>
      {expanded && (
        <div className="db-cols">
          {t.columns.map((c) => (
            <div key={c.name} className="db-col" title={`${c.name} ${c.type}${c.pk ? " · primary key" : ""}`}>
              <span className="db-col-icon">
                <KindIcon kind={c.kind} size={11} />
              </span>
              <span className="db-col-name">{c.name}</span>
              {c.pk && (
                <span className="db-col-pk" title="Primary key">
                  <KeyRound size={11} />
                </span>
              )}
              <span className="db-col-type">{c.type || "—"}</span>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Query tab
// ---------------------------------------------------------------------------

interface QueryResultState {
  id: number;
  columns: ColumnInfo[];
  rows: Cell[][];
  truncated: boolean;
  ms: number;
}

function QueryPanel({
  path,
  tables,
  defaultSql,
  memory,
  onReady,
}: {
  path: string;
  tables: DbTable[];
  defaultSql: string;
  memory: DatabaseMemory;
  onReady: (api: { run: (sql: string) => void; editor: SqlEditorApi | null }) => void;
}) {
  const [editorH, setEditorH] = useState(170);
  const [result, setResult] = useState(memory.result);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const runId = useRef(memory.result?.id ?? 0);
  const editorApi = useRef<SqlEditorApi | null>(null);
  const runningRef = useRef(false);

  const run = useCallback(
    async (text: string) => {
      const sql = text.trim();
      if (!sql || runningRef.current) return;
      runningRef.current = true;
      setRunning(true);
      setError(null);
      const id = ++runId.current;
      const t0 = performance.now();
      try {
        const res = await dataApi.dbQuery(path, sql, QUERY_LIMIT);
        markServiceAnswered();
        if (id !== runId.current) return;
        memory.result = { id, columns: inferKinds(res.columns, res.rows), rows: res.rows, truncated: res.truncated, ms: performance.now() - t0 };
        setResult(memory.result);
      } catch (err) {
        markServiceAnswered();
        if (id !== runId.current) return;
        setError(errorMessage(err));
      } finally {
        runningRef.current = false;
        setRunning(false);
      }
    },
    [path, memory],
  );

  const fetchPage = useMemo(() => (result ? localFetcher(result.columns, result.rows) : null), [result]);
  const tableNames = useMemo(() => tables.map((t) => t.name), [tables]);
  const columnNames = useMemo(() => [...new Set(tables.flatMap((t) => t.columns.map((c) => c.name)))], [tables]);

  const readyRef = useRef(onReady);
  readyRef.current = onReady;

  return (
    <div className="db-query">
      <div className="db-editor" style={{ height: editorH }}>
        <SqlEditor
          initialValue={memory.sql ?? defaultSql}
          onChange={(sql) => {
            memory.sql = sql;
          }}
          onRun={(sql) => void run(sql)}
          tables={tableNames}
          columns={columnNames}
          onReady={(api) => {
            editorApi.current = api;
            readyRef.current({ run: (sql) => void run(sql), editor: api });
          }}
        />
      </div>
      <div className="db-hsplit" onMouseDown={(e) => startDrag(e, "y", editorH, setEditorH, 60, 800)} title="Drag to resize" />
      <div className="db-runbar">
        <button className="btn small run" onClick={() => void run(editorApi.current?.runnableText() ?? "")} disabled={running} title="Run the selection, or the whole query (⌘↵)">
          {running ? <Spinner size={12} /> : <Play size={12} />} Run
        </button>
        <span className="muted">
          <kbd>⌘</kbd> <kbd>↵</kbd>
        </span>
        {result && !error && (
          <span>
            {fmtInt(result.rows.length)} row{result.rows.length === 1 ? "" : "s"} · {result.columns.length} column{result.columns.length === 1 ? "" : "s"} · {Math.round(result.ms)} ms
          </span>
        )}
        {result?.truncated && !error && <span className="dg-warn">Truncated: showing the first {fmtInt(QUERY_LIMIT)} rows</span>}
        <span className="spacer" />
        <span className="muted">Read-only connection</span>
      </div>
      <div className="db-results">
        {error ? (
          <div className="db-query-error" role="alert">
            <div className="db-query-error-title">Query failed</div>
            <div className="dx-error-text">{error}</div>
          </div>
        ) : result && fetchPage ? (
          result.columns.length ? (
            <DataGrid
              key={result.id}
              columns={result.columns}
              fetchPage={fetchPage}
              totalRows={result.rows.length}
              statusExtra={result.truncated ? <span className="dg-warn">· truncated at {fmtInt(QUERY_LIMIT)} rows</span> : undefined}
            />
          ) : (
            <div className="db-empty">The statement ran and returned no result set.</div>
          )
        ) : (
          <div className="db-empty">
            {running ? "Running…" : "Write a SQL query and press ⌘↵ to run it. The database is opened read-only, so queries can't modify it."}
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Viewer
// ---------------------------------------------------------------------------

function memoFor<T>(map: Map<string, T>, key: string, make: () => T): T {
  let v = map.get(key);
  if (!v) {
    v = make();
    map.set(key, v);
  }
  return v;
}

export default function DatabaseViewer({ path, version }: PreviewProps) {
  const [nonce, setNonce] = useState(0);
  const reloadKey = `${version}:${nonce}`;
  const desc = useRequest(`${path}|${reloadKey}`, () => dataApi.describe(path));
  const kept = useKept<DatabaseMemory>(path, () => ({ mode: "table", table: null, sql: null, result: null, tables: new Map() }));
  const [selected, setSelected] = useState(kept.table);
  const [mode, setMode] = useState(kept.mode);
  const [queryVisited, setQueryVisited] = useState(mode === "query");
  const [sideW, setSideW] = useState(250);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [filter, setFilter] = useState("");
  const queryApi = useRef<{ run: (sql: string) => void; editor: SqlEditorApi | null } | null>(null);
  const pendingQuery = useRef<string | null>(null);
  useEffect(() => {
    kept.table = selected;
    kept.mode = mode;
  }, [kept, selected, mode]);

  const d = desc.data;
  const tables: DbTable[] = useMemo(() => (d?.kind === "database" ? d.tables : []), [d]);
  const current = tables.find((t) => t.name === selected) ?? tables.find((t) => t.type === "table") ?? tables[0];
  const currentName = current?.name;
  const source = useMemo(() => (currentName ? { path, table: currentName } : null), [path, currentName]);

  const defaultSql = useMemo(() => {
    const first = tables.find((t) => t.type === "table") ?? tables[0];
    return first ? `SELECT *\nFROM ${quoteIdent(first.name)}\nLIMIT 100;\n` : "SELECT 1;\n";
  }, [tables]);

  if (!d) {
    if (desc.error) return <ErrorState title="Could not open this database" error={desc.error} onRetry={desc.reload} />;
    return <LoadingState label="Reading database…" />;
  }
  if (d.kind !== "database") return <ErrorState error={`Unexpected ${d.kind} file`} />;

  const openQuery = () => {
    setMode("query");
    setQueryVisited(true);
  };

  const queryTable = (t: DbTable) => {
    const sql = `SELECT *\nFROM ${quoteIdent(t.name)}\nLIMIT 100;\n`;
    openQuery();
    if (queryApi.current?.editor) {
      queryApi.current.editor.setValue(sql);
      queryApi.current.run(sql);
    } else {
      // The Query tab mounts on first use; run once its editor is ready.
      kept.sql = sql;
      pendingQuery.current = sql;
    }
  };

  const toggle = (name: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });

  const q = filter.trim().toLowerCase();
  const visible = q ? tables.filter((t) => t.name.toLowerCase().includes(q)) : tables;
  const baseTables = visible.filter((t) => t.type === "table");
  const views = visible.filter((t) => t.type === "view");
  const nTables = tables.filter((t) => t.type === "table").length;
  const nViews = tables.length - nTables;
  const sqlite = d.format !== "duckdb";
  const limited = sqlite && current && (current.rows ?? 0) > SQLITE_EXPLORER_LIMIT;

  const renderItem = (t: DbTable) => (
    <TableItem
      key={t.name}
      t={t}
      on={mode === "table" && t.name === current?.name}
      expanded={expanded.has(t.name)}
      onSelect={() => {
        setSelected(t.name);
        setMode("table");
      }}
      onToggle={() => toggle(t.name)}
      onQuery={() => queryTable(t)}
    />
  );

  return (
    <>
      <PreviewToolbar
        info={
          <span className="row gap">
            {desc.loading && <Spinner size={12} />}
            Read-only
          </span>
        }
      >
        <span className="dx-format" title="Database format">
          {d.format === "duckdb" ? "DUCKDB" : "SQLITE"}
        </span>
        <span className="dx-head-meta">
          <span>{formatBytes(d.size)}</span>
          <span className="dg-dot">·</span>
          <span>
            {nTables} table{nTables === 1 ? "" : "s"}
            {nViews > 0 && `, ${nViews} view${nViews === 1 ? "" : "s"}`}
          </span>
        </span>
        <ToolbarSeparator />
        <div className="segmented" role="tablist" aria-label="Database view">
          <button role="tab" aria-selected={mode === "table"} className={mode === "table" ? "on" : undefined} onClick={() => setMode("table")} disabled={!current} title="Explore the selected table">
            <Table2 size={12} /> {current ? current.name : "Table"}
          </button>
          <button role="tab" aria-selected={mode === "query"} className={mode === "query" ? "on" : undefined} onClick={openQuery} title="Run read-only SQL">
            <SquareTerminal size={12} /> Query
          </button>
        </div>
        <ToolbarButton title="Reload from disk" onClick={() => setNonce((n) => n + 1)}>
          <RefreshCw size={13} />
        </ToolbarButton>
      </PreviewToolbar>
      <div className="db-body">
        <aside className="db-sidebar" style={{ width: sideW }} aria-label="Tables and views">
          {tables.length > 6 && (
            <div className="db-side-search">
              <input className="text-input small" placeholder="Filter tables" value={filter} onChange={(e) => setFilter(e.target.value)} spellCheck={false} aria-label="Filter tables" />
            </div>
          )}
          <div className="db-side-list">
            {!tables.length && <div className="ci-note" style={{ padding: 10 }}>No tables or views.</div>}
            {baseTables.length > 0 && (
              <div className="db-group">
                <Database size={11} /> Tables <span className="muted">{baseTables.length}</span>
              </div>
            )}
            {baseTables.map(renderItem)}
            {views.length > 0 && (
              <div className="db-group">
                <Eye size={11} /> Views <span className="muted">{views.length}</span>
              </div>
            )}
            {views.map(renderItem)}
            {q && !visible.length && <div className="ci-note" style={{ padding: 10 }}>No matches.</div>}
          </div>
        </aside>
        <div className="db-splitter" onMouseDown={(e) => startDrag(e, "x", sideW, setSideW, 160, 520)} title="Drag to resize" />
        <div className="db-main">
          <div className="dx-layers">
            <div className={`dx-layer${mode === "table" ? "" : " hidden"}`}>
              {current && source ? (
                <DataExplorer
                  key={current.name}
                  source={source}
                  reloadKey={reloadKey}
                  columns={current.columns}
                  rowCount={current.rows}
                  format={d.format}
                  memory={memoFor(kept.tables, current.name, newExplorerMemory)}
                  leading={
                    <span className="db-title" title={`${current.type} ${current.name}`}>
                      {current.type === "view" ? <Eye size={13} /> : <Table2 size={13} />}
                      {current.name}
                    </span>
                  }
                  notice={limited ? <span className="dx-notice">Explorer reads the first {fmtInt(SQLITE_EXPLORER_LIMIT)} rows of large SQLite tables</span> : undefined}
                />
              ) : (
                <PreviewMessage title="This database has no tables or views">
                  <button className="btn small" onClick={openQuery}>
                    <SquareTerminal size={13} /> Open a query
                  </button>
                </PreviewMessage>
              )}
            </div>
            {queryVisited && (
              <div className={`dx-layer${mode === "query" ? "" : " hidden"}`}>
                <QueryPanel
                  path={path}
                  tables={tables}
                  defaultSql={defaultSql}
                  memory={kept}
                  onReady={(api) => {
                    queryApi.current = api;
                    const pending = pendingQuery.current;
                    pendingQuery.current = null;
                    if (pending) api.run(pending);
                    else api.editor?.focus();
                  }}
                />
              </div>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
