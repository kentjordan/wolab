// "Profile" tab: dataset-level facts and a per-column summary table.
import { useEffect, useState } from "react";
import { TriangleExclamationPoint } from "lucide-react";
import { dataApi, type ColumnProfile, type DataSource } from "../../../lib/dataApi";
import { MiniFreqBar, MiniHistogram } from "./charts";
import { ErrorState, LoadingState, StatCard, TypeBadge, useRequest } from "./common";
import { fmtDateValue, fmtInt, fmtNum, fmtPct, formatBytes } from "./format";

function iqrBounds(p: ColumnProfile): [number, number] | undefined {
  if (p.q1 == null || p.q3 == null) return undefined;
  const iqr = p.q3 - p.q1;
  return [p.q1 - 1.5 * iqr, p.q3 + 1.5 * iqr];
}

function minMax(p: ColumnProfile, v: number | string | null | undefined): string {
  if (v == null) return "—";
  if (p.kind === "datetime" || typeof v === "string") return fmtDateValue(v);
  return fmtNum(v);
}

export function Flags({ flags }: { flags: string[] }) {
  if (!flags.length) return null;
  return (
    <div className="dx-flags">
      {flags.map((f) => (
        <span key={f} className="dx-flag">
          <TriangleExclamationPoint size={10} /> {f}
        </span>
      ))}
    </div>
  );
}

function ProfileRow({ p, rows, onOpen }: { p: ColumnProfile; rows: number; onOpen: () => void }) {
  const nonNull = Math.max(0, rows - p.missing);
  const unique = Math.min(p.unique, nonNull);
  const numeric = p.kind === "number";
  return (
    <tr
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen();
        }
      }}
      title={`Open ${p.name} in the Columns tab`}
    >
      <td>
        <div className="pf-name">
          <span className="pf-name-text">{p.name}</span>
          <TypeBadge column={p} />
        </div>
      </td>
      <td>
        {numeric && p.histogram?.length ? (
          <MiniHistogram bins={p.histogram} bounds={iqrBounds(p)} />
        ) : p.top?.length ? (
          <MiniFreqBar top={p.top} total={nonNull} />
        ) : (
          <span className="dim">—</span>
        )}
      </td>
      <td className="num">
        <div className="pf-missing">
          <span className={p.missing ? undefined : "dim"}>{fmtInt(p.missing)}</span>
          <span className="dim">{fmtPct(p.missingPct)}</span>
          <span className="pf-missing-bar" aria-hidden>
            <span style={{ width: `${Math.min(100, p.missingPct)}%` }} />
          </span>
        </div>
      </td>
      <td className="num" title="Approximate distinct count">
        {fmtInt(unique)}
      </td>
      <td className="num">{numeric ? fmtNum(p.mean) : <span className="dim">—</span>}</td>
      <td className="num">{numeric ? fmtNum(p.median) : <span className="dim">—</span>}</td>
      <td className="num">{numeric ? fmtNum(p.std) : <span className="dim">—</span>}</td>
      <td className={numeric ? "num" : undefined}>{numeric || p.kind === "datetime" ? minMax(p, p.min) : <span className="dim">—</span>}</td>
      <td className={numeric ? "num" : undefined}>{numeric || p.kind === "datetime" ? minMax(p, p.max) : <span className="dim">—</span>}</td>
      <td className="num">
        {numeric && p.outliers != null ? (
          <span className={p.outliers ? undefined : "dim"}>
            {fmtInt(p.outliers)} {p.outliers > 0 && <span className="dim">({fmtPct(nonNull ? (p.outliers / nonNull) * 100 : 0)})</span>}
          </span>
        ) : (
          <span className="dim">—</span>
        )}
      </td>
      <td>
        {p.top?.length ? (
          <div className="pf-top" title={p.top.map((t) => `${t.value}: ${fmtInt(t.count)}`).join("\n")}>
            {p.top.slice(0, 3).map((t, i) => (
              <span key={i}>
                {i > 0 && " · "}
                <b>{t.value === "" ? "(empty)" : t.value}</b> {fmtInt(t.count)}
              </span>
            ))}
          </div>
        ) : (
          <span className="dim">—</span>
        )}
      </td>
      <td>
        <Flags flags={p.flags} />
      </td>
    </tr>
  );
}

export function ProfileView({
  source,
  reloadKey,
  active,
  format,
  onOpenColumn,
}: {
  source: DataSource;
  reloadKey: string | number;
  active: boolean;
  format?: string;
  onOpenColumn: (name: string) => void;
}) {
  const key = `${JSON.stringify(source)}|${reloadKey}`;
  // Profiling scans the whole dataset: only (re)run it while the tab is visible.
  const [loadKey, setLoadKey] = useState<string | null>(null);
  useEffect(() => {
    if (active) setLoadKey(key);
  }, [active, key]);
  const req = useRequest(loadKey, () => dataApi.profile(source));

  if (!req.data) {
    if (req.error) return <ErrorState title="Could not profile this data" error={req.error} onRetry={req.reload} />;
    return <LoadingState label="Profiling dataset…" detail="Computing statistics for every column." />;
  }
  const p = req.data;
  const kinds = new Map<string, number>();
  for (const c of p.columnProfiles) kinds.set(c.kind, (kinds.get(c.kind) ?? 0) + 1);
  const kindText = [...kinds.entries()].map(([k, n]) => `${n} ${k}`).join(" · ");
  const flagged = p.columnProfiles.filter((c) => c.flags.length).length;

  return (
    <div className="pf-root">
      <div className="pf-cards">
        <StatCard label="Rows" value={fmtInt(p.rows)} />
        <StatCard label="Columns" value={fmtInt(p.columns)} sub={kindText} />
        <StatCard label="Missing cells" value={fmtInt(p.missingCells)} sub={`${fmtPct(p.missingPct, 2)} of all cells`} warn={p.missingCells > 0} />
        <StatCard
          label="Duplicate rows"
          value={p.duplicateRows == null ? "—" : fmtInt(p.duplicateRows)}
          sub={p.duplicateRows == null ? "could not be computed" : `${fmtPct(p.rows ? (p.duplicateRows / p.rows) * 100 : 0, 2)} of rows`}
          warn={!!p.duplicateRows}
        />
        <StatCard label="File size" value={formatBytes(p.size)} sub={format ? `${format.toUpperCase()} format` : undefined} />
        <StatCard label="Flagged columns" value={fmtInt(flagged)} sub={flagged ? "see flags below" : "no anomalies found"} warn={flagged > 0} />
      </div>
      <div className="pf-section-title">
        Column summary <span className="muted">— click a column to inspect it</span>
        {req.loading && <span className="muted">· refreshing…</span>}
      </div>
      <div className="pf-table-wrap">
        <table className="pf-table">
          <thead>
            <tr>
              <th>Column</th>
              <th>Distribution</th>
              <th className="num">Missing</th>
              <th className="num">Unique</th>
              <th className="num">Mean</th>
              <th className="num">Median</th>
              <th className="num">Std dev</th>
              <th>Min</th>
              <th>Max</th>
              <th className="num">Outliers</th>
              <th>Top values</th>
              <th>Flags</th>
            </tr>
          </thead>
          <tbody>
            {p.columnProfiles.map((c) => (
              <ProfileRow key={c.name} p={c} rows={p.rows} onOpen={() => onOpenColumn(c.name)} />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

