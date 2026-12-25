// Data Explorer: "Data" (virtualized grid), "Profile" and "Columns" tabs over
// one data source (a file, a worksheet or a database table).
import { useCallback, useMemo, useState, type ReactNode } from "react";
import { ChartColumn, Columns3, Table2 } from "lucide-react";
import { dataApi, type ColumnInfo, type DataSource } from "../../../lib/dataApi";
import { ColumnInspector } from "./ColumnInspector";
import { DataGrid, newGridViewState, type FetchPage, type GridViewState } from "./DataGrid";
import { ProfileView } from "./ProfileView";
import { ErrorState, LoadingState, useRequest } from "./common";
import { fmtInt } from "./format";

export type ExplorerTab = "data" | "profile" | "columns";

/** Explorer state kept by the host so it survives remounts (e.g. switching tables). */
export interface ExplorerMemory {
  tab: ExplorerTab;
  column: string | null;
  grid: GridViewState;
}

export function newExplorerMemory(): ExplorerMemory {
  return { tab: "data", column: null, grid: newGridViewState() };
}

export interface DataExplorerProps {
  source: DataSource;
  /** Changes when the underlying file changes (reload, keep view state). */
  reloadKey: string | number;
  /** Known schema and row count (skip the extra `info` request). */
  columns?: ColumnInfo[];
  rowCount?: number | null;
  format?: string;
  memory?: ExplorerMemory;
  /** Extra content for the tab bar (left of the tabs). */
  leading?: ReactNode;
  /** Notes shown in the tab bar (e.g. row limits). */
  notice?: ReactNode;
}

const TABS: { id: ExplorerTab; label: string; icon: ReactNode }[] = [
  { id: "data", label: "Data", icon: <Table2 size={12} /> },
  { id: "profile", label: "Profile", icon: <ChartColumn size={12} /> },
  { id: "columns", label: "Columns", icon: <Columns3 size={12} /> },
];

export function DataExplorer({ source, reloadKey, columns, rowCount, format, memory, leading, notice }: DataExplorerProps) {
  const mem = useMemo(() => memory ?? newExplorerMemory(), [memory]);
  const [tab, setTabState] = useState<ExplorerTab>(mem.tab);
  const [visited, setVisited] = useState<Record<ExplorerTab, boolean>>({ data: true, profile: mem.tab === "profile", columns: mem.tab === "columns" });
  const [column, setColumnState] = useState<string | null>(mem.column);

  const setTab = useCallback(
    (t: ExplorerTab) => {
      mem.tab = t;
      setTabState(t);
      setVisited((v) => (v[t] ? v : { ...v, [t]: true }));
    },
    [mem],
  );
  const setColumn = useCallback(
    (name: string) => {
      mem.column = name;
      setColumnState(name);
    },
    [mem],
  );
  const inspect = useCallback(
    (name: string) => {
      setColumn(name);
      setTab("columns");
    },
    [setColumn, setTab],
  );

  const srcKey = JSON.stringify(source);
  const info = useRequest(columns ? null : `${srcKey}|${reloadKey}`, () => dataApi.info(source));
  const cols = columns ?? info.data?.columns;
  const rows = rowCount ?? info.data?.rowCount ?? null;

  const fetchPage: FetchPage = useCallback((q) => dataApi.rows(source, q), [source]);

  if (!cols) {
    if (info.error) return <ErrorState error={info.error} onRetry={info.reload} />;
    return <LoadingState />;
  }

  return (
    <div className="dx-fill">
      <div className="dx-tabs">
        {leading}
        <div className="segmented" role="tablist" aria-label="Data Explorer views">
          {TABS.map((t) => (
            <button
              key={t.id}
              role="tab"
              aria-selected={tab === t.id}
              className={tab === t.id ? "on" : undefined}
              onClick={() => setTab(t.id)}
              title={t.id === "data" ? "Browse rows" : t.id === "profile" ? "Dataset profile and column summary" : "Inspect one column"}
            >
              {t.icon}
              {t.label}
            </button>
          ))}
        </div>
        {notice}
        <span className="spacer" />
        <span className="dx-tabs-info">
          {rows != null ? `${fmtInt(rows)} rows` : "—"} × {fmtInt(cols.length)} columns
        </span>
      </div>
      <div className="dx-layers">
        <div className={`dx-layer${tab === "data" ? "" : " hidden"}`} role="tabpanel" aria-hidden={tab !== "data"}>
          <DataGrid columns={cols} fetchPage={fetchPage} reloadKey={reloadKey} totalRows={rows} viewState={mem.grid} onInspectColumn={inspect} />
        </div>
        {visited.profile && (
          <div className={`dx-layer${tab === "profile" ? "" : " hidden"}`} role="tabpanel" aria-hidden={tab !== "profile"}>
            <ProfileView source={source} reloadKey={reloadKey} active={tab === "profile"} format={format} onOpenColumn={inspect} />
          </div>
        )}
        {visited.columns && (
          <div className={`dx-layer${tab === "columns" ? "" : " hidden"}`} role="tabpanel" aria-hidden={tab !== "columns"}>
            <ColumnInspector source={source} reloadKey={reloadKey} active={tab === "columns"} columns={cols} column={column} onColumnChange={setColumn} />
          </div>
        )}
      </div>
    </div>
  );
}
