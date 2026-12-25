// Viewer for tabular data files (csv, tsv, parquet, feather, arrow, jsonl):
// a header with format/size/dimensions, then the Data Explorer.
import { useMemo, useState } from "react";
import { RefreshCw } from "lucide-react";
import { dataApi } from "../../../lib/dataApi";
import { PreviewToolbar, ToolbarButton } from "../PreviewToolbar";
import { useKept } from "../shared/useKept";
import type { PreviewProps } from "../types";
import { DataExplorer, newExplorerMemory } from "./DataExplorer";
import { ErrorState, LoadingState, Spinner, useRequest } from "./common";
import { fmtInt, formatBytes } from "./format";
import "./data.css";

export default function TableViewer({ path, version }: PreviewProps) {
  const [nonce, setNonce] = useState(0);
  const reloadKey = `${version}:${nonce}`;
  const desc = useRequest(`${path}|${reloadKey}`, () => dataApi.describe(path));
  const source = useMemo(() => ({ path }), [path]);
  const memory = useKept(path, newExplorerMemory);

  const d = desc.data;
  if (!d) {
    if (desc.error) return <ErrorState title="Could not open this file" error={desc.error} onRetry={desc.reload} />;
    return <LoadingState label="Reading file…" />;
  }
  if (d.kind !== "table") return <ErrorState error={`Unexpected ${d.kind} file`} />;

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
        <span className="dx-format" title="File format">
          {d.format.toUpperCase()}
        </span>
        <span className="dx-head-meta">
          <span>{formatBytes(d.size)}</span>
          <span className="dg-dot">·</span>
          <span>
            <b>{fmtInt(d.rowCount)}</b> rows × <b>{fmtInt(d.columns.length)}</b> columns
          </span>
        </span>
        <ToolbarButton title="Reload from disk" onClick={() => setNonce((n) => n + 1)}>
          <RefreshCw size={13} />
        </ToolbarButton>
      </PreviewToolbar>
      <DataExplorer source={source} reloadKey={reloadKey} columns={d.columns} rowCount={d.rowCount} format={d.format} memory={memory} />
    </>
  );
}
