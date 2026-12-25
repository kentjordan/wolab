// Viewer for Excel workbooks (xlsx, xlsm, xls): a spreadsheet-style sheet
// view with formats, styles, merges and formulas, plus a "Table view" that
// opens the sheet in the Data Explorer for sorting, filtering and profiling.
import { useMemo, useState } from "react";
import { Grid3x3, RefreshCw, Table2 } from "lucide-react";
import { dataApi, type SheetInfo } from "../../../lib/dataApi";
import { PreviewMessage, PreviewToolbar, ToolbarButton, ToolbarSeparator } from "../PreviewToolbar";
import { useKept } from "../shared/useKept";
import type { PreviewProps } from "../types";
import { DataExplorer, newExplorerMemory, type ExplorerMemory } from "./DataExplorer";
import { newSheetMemory, SheetGrid, type SheetMemory } from "./SheetGrid";
import { ErrorState, LoadingState, Spinner, useRequest } from "./common";
import { fmtInt, formatBytes } from "./format";
import "./data.css";

type Mode = "sheet" | "table";

function memoFor<T>(map: Map<string, T>, key: string, make: () => T): T {
  let v = map.get(key);
  if (!v) {
    v = make();
    map.set(key, v);
  }
  return v;
}

export default function ExcelViewer({ path, version }: PreviewProps) {
  const [nonce, setNonce] = useState(0);
  const reloadKey = `${version}:${nonce}`;
  const desc = useRequest(`${path}|${reloadKey}`, () => dataApi.describe(path));
  const kept = useKept(path, () => ({
    sheet: null as string | null,
    mode: "sheet" as Mode,
    sheets: new Map<string, SheetMemory>(),
    tables: new Map<string, ExplorerMemory>(),
  }));
  const [active, setActive] = useState(kept.sheet);
  const [mode, setMode] = useState(kept.mode);
  const [tableVisited, setTableVisited] = useState<Record<string, boolean>>(() => (active && mode === "table" ? { [active]: true } : {}));

  const d = desc.data;
  const sheets: SheetInfo[] = d?.kind === "excel" ? d.sheets : [];
  const current = sheets.find((s) => s.name === active) ?? sheets[0];
  const source = useMemo(() => (current ? { path, sheet: current.name } : null), [path, current]);

  if (!d) {
    if (desc.error) return <ErrorState title="Could not open this workbook" error={desc.error} onRetry={desc.reload} />;
    return <LoadingState label="Reading workbook…" />;
  }
  if (d.kind !== "excel") return <ErrorState error={`Unexpected ${d.kind} file`} />;

  const show = (name: string | null, m: Mode) => {
    setActive(name);
    setMode(m);
    kept.sheet = name;
    kept.mode = m;
    if (name && m === "table") setTableVisited((v) => (v[name] ? v : { ...v, [name]: true }));
  };
  const switchMode = (m: Mode) => show(current?.name ?? null, m);
  const selectSheet = (name: string) => show(name, mode);

  return (
    <>
      <PreviewToolbar
        info={
          <span className="row gap">
            {desc.loading && <Spinner size={12} />}
            {current ? `${current.name}: ${fmtInt(current.rows)} rows × ${fmtInt(current.columns)} columns` : ""}
          </span>
        }
      >
        <span className="dx-format" title="File format">
          {d.format.toUpperCase()}
        </span>
        <span className="dx-head-meta">
          <span>{formatBytes(d.size)}</span>
          <span className="dg-dot">·</span>
          <span>
            {sheets.length} sheet{sheets.length === 1 ? "" : "s"}
          </span>
        </span>
        <ToolbarSeparator />
        <div className="segmented" role="tablist" aria-label="View mode">
          <button role="tab" aria-selected={mode === "sheet"} className={mode === "sheet" ? "on" : undefined} onClick={() => switchMode("sheet")} title="Spreadsheet view with formatting">
            <Grid3x3 size={12} /> Sheet
          </button>
          <button
            role="tab"
            aria-selected={mode === "table"}
            className={mode === "table" ? "on" : undefined}
            onClick={() => switchMode("table")}
            title="Open this sheet as a table to sort, filter and profile it"
          >
            <Table2 size={12} /> Table view
          </button>
        </div>
        <ToolbarButton title="Reload from disk" onClick={() => setNonce((n) => n + 1)}>
          <RefreshCw size={13} />
        </ToolbarButton>
      </PreviewToolbar>
      {!current ? (
        <PreviewMessage title="This workbook has no sheets" />
      ) : (
        <div className="dx-layers">
          {sheets.map((s) =>
            s.name === current.name ? (
              <div key={`sheet:${s.name}`} className={`dx-layer${mode === "sheet" ? "" : " hidden"}`}>
                <SheetGrid path={path} sheet={s} reloadKey={reloadKey} memory={memoFor(kept.sheets, s.name, newSheetMemory)} />
              </div>
            ) : null,
          )}
          {source && tableVisited[current.name] && (
            <div key={`table:${current.name}`} className={`dx-layer${mode === "table" ? "" : " hidden"}`}>
              <DataExplorer
                source={source}
                reloadKey={reloadKey}
                format={d.format}
                memory={memoFor(kept.tables, current.name, newExplorerMemory)}
                notice={
                  current.rows > 500_000 ? <span className="dx-notice">Table view reads the first 500,000 rows</span> : undefined
                }
              />
            </div>
          )}
        </div>
      )}
      <div className="xl-tabs" role="tablist" aria-label="Sheets">
        {sheets.map((s) => (
          <button
            key={s.name}
            role="tab"
            aria-selected={s.name === current?.name}
            className={`xl-tab${s.name === current?.name ? " on" : ""}`}
            onClick={() => selectSheet(s.name)}
            title={`${s.name} — ${fmtInt(s.rows)} rows × ${fmtInt(s.columns)} columns`}
          >
            {s.name}
            <span className="xl-tab-dims">
              {fmtInt(s.rows)}×{fmtInt(s.columns)}
            </span>
          </button>
        ))}
      </div>
    </>
  );
}
