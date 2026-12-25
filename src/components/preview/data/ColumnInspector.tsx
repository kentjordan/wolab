// "Columns" tab: pick a column and see its distribution in detail.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { dataApi, type ColumnDetail, type ColumnInfo, type DataSource } from "../../../lib/dataApi";
import { FrequencyBars, Histogram, TimeSeriesChart } from "./charts";
import { ErrorState, KindIcon, LoadingState, StatCard, TypeBadge, useRequest } from "./common";
import { cellText, fmtDateValue, fmtDuration, fmtInt, fmtNum, fmtPct, parseIsoUTC } from "./format";

const Q_LABELS: Record<string, string> = {
  "0": "Min",
  "0.01": "1%",
  "0.05": "5%",
  "0.25": "25% (Q1)",
  "0.5": "Median",
  "0.75": "75% (Q3)",
  "0.95": "95%",
  "0.99": "99%",
  "1": "Max",
};

function quantile(d: ColumnDetail, q: number): number | null | undefined {
  return d.quantiles?.find((x) => Math.abs(x.q - q) < 1e-9)?.value;
}

function NumericDetail({ d }: { d: ColumnDetail }) {
  const nonNull = d.rows - d.missing;
  const q1 = quantile(d, 0.25);
  const q3 = quantile(d, 0.75);
  return (
    <>
      <div className="ci-cards">
        <StatCard label="Rows" value={fmtInt(d.rows)} />
        <StatCard label="Missing" value={fmtInt(d.missing)} sub={fmtPct(d.rows ? (d.missing / d.rows) * 100 : 0)} warn={d.missing > 0} />
        <StatCard label="Unique" value={fmtInt(Math.min(d.unique, nonNull))} sub="approximate" />
        <StatCard label="Mean" value={fmtNum(d.mean)} />
        <StatCard label="Std dev" value={fmtNum(d.std)} />
        <StatCard label="Median" value={fmtNum(quantile(d, 0.5))} />
        <StatCard label="Min" value={fmtNum(quantile(d, 0))} />
        <StatCard label="Max" value={fmtNum(quantile(d, 1))} />
      </div>
      <div className="ci-panel">
        <div className="ci-panel-title">
          Distribution <span className="muted">{d.histogram?.length ? `${d.histogram.length} equal-width bins` : ""}</span>
        </div>
        <Histogram bins={d.histogram ?? []} bounds={d.outlierBounds} total={nonNull} height={230} />
      </div>
      <div className="ci-cols">
        <div className="ci-panel">
          <div className="ci-panel-title">Quantiles</div>
          <table className="ci-kv">
            <tbody>
              {(d.quantiles ?? []).map((q) => (
                <tr key={q.q} className={q.q === 0.5 ? "hl" : undefined}>
                  <td>{Q_LABELS[String(q.q)] ?? `${q.q * 100}%`}</td>
                  <td>{fmtNum(q.value)}</td>
                </tr>
              ))}
              {q1 != null && q3 != null && (
                <tr>
                  <td>IQR (Q3 − Q1)</td>
                  <td>{fmtNum(q3 - q1)}</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <div className="ci-panel">
          <div className="ci-panel-title">Outliers <span className="muted">1.5 × IQR rule</span></div>
          {d.outlierBounds ? (
            <>
              <table className="ci-kv">
                <tbody>
                  <tr>
                    <td>Lower fence</td>
                    <td>{fmtNum(d.outlierBounds[0])}</td>
                  </tr>
                  <tr>
                    <td>Upper fence</td>
                    <td>{fmtNum(d.outlierBounds[1])}</td>
                  </tr>
                  <tr className={d.outliers ? "hl" : undefined}>
                    <td>Outliers</td>
                    <td>
                      {fmtInt(d.outliers ?? 0)} ({fmtPct(nonNull ? ((d.outliers ?? 0) / nonNull) * 100 : 0)})
                    </td>
                  </tr>
                </tbody>
              </table>
              {d.outlierSamples?.length ? (
                <>
                  <div className="ci-note">Sample outlier values</div>
                  <div className="ci-samples">
                    {d.outlierSamples.map((v, i) => (
                      <span key={i} className="ci-sample">
                        {typeof v === "number" ? fmtNum(v) : cellText(v, "number")}
                      </span>
                    ))}
                  </div>
                </>
              ) : (
                <div className="ci-note">
                  <span className="dx-flag ok">No outliers</span>
                </div>
              )}
            </>
          ) : (
            <div className="ci-note">Not enough values to compute fences.</div>
          )}
        </div>
      </div>
      {d.frequencies?.length ? (
        <div className="ci-panel" style={{ marginTop: 12 }}>
          <div className="ci-panel-title">Value frequencies</div>
          <FrequencyBars items={d.frequencies} total={d.rows} />
        </div>
      ) : null}
    </>
  );
}

function CategoricalDetail({ d }: { d: ColumnDetail }) {
  const nonNull = d.rows - d.missing;
  const freq = d.frequencies ?? [];
  const top = freq.find((f) => f.value != null) ?? freq[0];
  const covered = freq.reduce((n, f) => n + f.count, 0);
  const unique = Math.min(d.unique, nonNull);
  return (
    <>
      <div className="ci-cards">
        <StatCard label="Rows" value={fmtInt(d.rows)} />
        <StatCard label="Missing" value={fmtInt(d.missing)} sub={fmtPct(d.rows ? (d.missing / d.rows) * 100 : 0)} warn={d.missing > 0} />
        <StatCard label="Unique" value={fmtInt(unique)} sub={nonNull ? `${fmtPct((unique / nonNull) * 100)} of non-null` : undefined} />
        {top && (
          <StatCard
            label="Most frequent"
            value={top.value == null ? "null" : top.value === "" ? "(empty)" : top.value}
            sub={`${fmtInt(top.count)} rows · ${fmtPct(d.rows ? (top.count / d.rows) * 100 : 0)}`}
            title={top.value ?? "null"}
          />
        )}
        {freq.length > 0 && <StatCard label={`Top ${freq.length} cover`} value={fmtPct(d.rows ? (covered / d.rows) * 100 : 0)} sub="of all rows" />}
      </div>
      <div className="ci-panel">
        <div className="ci-panel-title">
          Frequency distribution
          <span className="muted">{unique > freq.length ? `${freq.length} most frequent of ~${fmtInt(unique)} values` : `${freq.length} values`}</span>
        </div>
        {freq.length ? <FrequencyBars items={freq} total={d.rows} /> : <div className="ci-note">No values.</div>}
      </div>
    </>
  );
}

function DatetimeDetail({ d }: { d: ColumnDetail }) {
  const nonNull = d.rows - d.missing;
  const span = d.min && d.max ? parseIsoUTC(d.max) - parseIsoUTC(d.min) : null;
  const repeated = (d.frequencies ?? []).filter((f) => f.count > 1).slice(0, 10);
  return (
    <>
      <div className="ci-cards">
        <StatCard label="Rows" value={fmtInt(d.rows)} />
        <StatCard label="Missing" value={fmtInt(d.missing)} sub={fmtPct(d.rows ? (d.missing / d.rows) * 100 : 0)} warn={d.missing > 0} />
        <StatCard label="Unique" value={fmtInt(Math.min(d.unique, nonNull))} sub="approximate" />
        <StatCard label="Earliest" value={fmtDateValue(d.min)} title={d.min ?? undefined} small={fmtDateValue(d.min).length > 10} />
        <StatCard label="Latest" value={fmtDateValue(d.max)} title={d.max ?? undefined} small={fmtDateValue(d.max).length > 10} />
        <StatCard label="Span" value={span != null && Number.isFinite(span) ? fmtDuration(span) : "—"} />
        <StatCard label="Granularity" value={d.period ?? "—"} sub="period used below" />
        <StatCard
          label="Missing periods"
          value={d.missingPeriods == null ? "—" : fmtInt(d.missingPeriods)}
          sub={d.period ? `${d.period}s with no rows` : undefined}
          warn={!!d.missingPeriods}
        />
      </div>
      <div className="ci-panel">
        <div className="ci-panel-title">
          Rows per {d.period ?? "period"} <span className="muted">{d.series?.length ? `${fmtInt(d.series.length)} periods with data` : ""}</span>
        </div>
        {d.series?.length && d.period ? <TimeSeriesChart series={d.series} period={d.period} height={230} /> : <div className="ci-note">No values to plot.</div>}
      </div>
      {repeated.length > 0 && (
        <div className="ci-panel">
          <div className="ci-panel-title">Most repeated timestamps</div>
          <FrequencyBars items={repeated.map((f) => ({ ...f, value: f.value == null ? null : fmtDateValue(f.value) }))} total={d.rows} />
        </div>
      )}
    </>
  );
}

export function ColumnInspector({
  source,
  reloadKey,
  active,
  columns,
  column,
  onColumnChange,
}: {
  source: DataSource;
  reloadKey: string | number;
  active: boolean;
  columns: ColumnInfo[];
  column: string | null;
  onColumnChange: (name: string) => void;
}) {
  const [query, setQuery] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const cache = useRef(new Map<string, ColumnDetail>());
  const current = column && columns.some((c) => c.name === column) ? column : (columns[0]?.name ?? null);

  const srcKey = JSON.stringify(source);
  const key = current ? `${srcKey}|${reloadKey}|${current}` : null;
  const [load, setLoad] = useState<{ key: string; column: string } | null>(null);
  useEffect(() => {
    if (active && key && current) setLoad((l) => (l?.key === key ? l : { key, column: current }));
  }, [active, key, current]);
  // Drop cached details from before a file change.
  const lastReload = useRef(reloadKey);
  if (lastReload.current !== reloadKey) {
    lastReload.current = reloadKey;
    cache.current.clear();
  }
  const req = useRequest(load?.key ?? null, () => {
    const { key: k, column: name } = load!;
    const hit = cache.current.get(k);
    if (hit) return Promise.resolve(hit);
    return dataApi.column(source, name).then((d) => {
      cache.current.set(k, d);
      return d;
    });
  });

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? columns.filter((c) => c.name.toLowerCase().includes(q)) : columns;
  }, [columns, query]);

  useEffect(() => {
    listRef.current?.querySelector(".ci-item.on")?.scrollIntoView({ block: "nearest" });
  }, [current]);

  const onListKey = (e: ReactKeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const i = filtered.findIndex((c) => c.name === current);
    const next = filtered[Math.max(0, Math.min(filtered.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))];
    if (next) {
      onColumnChange(next.name);
      (listRef.current?.querySelector(`[data-col="${CSS.escape(next.name)}"]`) as HTMLElement | null)?.focus();
    }
  };

  const d = req.data && req.data.name === current ? req.data : undefined;
  const col = columns.find((c) => c.name === current);

  return (
    <div className="ci-root">
      <div className="ci-list">
        <div className="ci-list-search">
          <input className="text-input small" placeholder={`Filter ${columns.length} columns`} value={query} onChange={(e) => setQuery(e.target.value)} spellCheck={false} aria-label="Filter columns" />
        </div>
        <div className="ci-list-items" ref={listRef} role="listbox" aria-label="Columns" onKeyDown={onListKey}>
          {filtered.map((c) => (
            <button
              key={c.name}
              data-col={c.name}
              role="option"
              aria-selected={c.name === current}
              className={`ci-item${c.name === current ? " on" : ""}`}
              onClick={() => onColumnChange(c.name)}
              title={`${c.name} · ${c.type || c.kind}`}
            >
              <span className="ci-item-icon">
                <KindIcon kind={c.kind} size={12} />
              </span>
              <span className="ci-item-name">{c.name}</span>
            </button>
          ))}
          {!filtered.length && <div className="ci-note" style={{ padding: 8 }}>No matching columns.</div>}
        </div>
      </div>
      <div className="ci-detail">
        {col && (
          <div className="ci-title">
            <h3>{col.name}</h3>
            <TypeBadge column={col} showType />
            {req.loading && d && <span className="muted small">refreshing…</span>}
          </div>
        )}
        {!current ? (
          <div className="ci-note">This dataset has no columns.</div>
        ) : req.error ? (
          <ErrorState title={`Could not analyze ${current}`} error={req.error} onRetry={req.reload} />
        ) : !d ? (
          <LoadingState label={`Analyzing ${current}…`} />
        ) : d.kind === "number" ? (
          <NumericDetail d={d} />
        ) : d.kind === "datetime" ? (
          <DatetimeDetail d={d} />
        ) : (
          <CategoricalDetail d={d} />
        )}
      </div>
    </div>
  );
}
